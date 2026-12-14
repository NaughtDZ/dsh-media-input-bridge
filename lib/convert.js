/**
 * DSH conversation messages → OpenAI-compatible request bodies.
 *
 * The plugin intercepts only requests that carry at least one uploaded
 * audio/video FileBlock; images, text, tools and tool history in that same
 * request are converted here too so the whole turn can leave through one
 * provider call.
 */

import {
  extensionOf, fileHandleText, isAudioName, isVideoName, resolveFileReadPath,
} from './media.js'

function blocksOf(message) {
  return Array.isArray(message?.content) ? message.content : []
}

export function hasMediaInput(messages) {
  for (const message of messages ?? []) {
    for (const block of blocksOf(message)) {
      if (block?.type === 'file'
        && (isAudioName(block.attachment?.name) || isVideoName(block.attachment?.name))) {
        return true
      }
    }
  }
  return false
}

function textOf(content) {
  return blocksOf({ content })
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

function toolText(content) {
  const parts = []
  for (const block of blocksOf({ content })) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block?.type === 'image') {
      parts.push(`[image ${block.attachment?.name ?? block.attachment?.attachmentId ?? ''}]`)
    } else if (block?.type === 'file') {
      parts.push(`[file ${block.attachment?.name ?? block.attachment?.attachmentId ?? ''}]`)
    }
  }
  return parts.join('\n')
}

async function convertUserParts(ctx, content, options, target, config, mediaResolver) {
  const parts = []
  for (const block of blocksOf({ content })) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text) {
        parts.push({ kind: 'text', text: block.text })
      }
      continue
    }
    if (block.type === 'image') {
      const ref = block.attachment
      if (block.offloaded) {
        parts.push({
          kind: 'text',
          text: `[Image ${ref?.name ?? ref?.attachmentId ?? ''} was offloaded from this request.]`,
        })
        continue
      }
      if (!ref || typeof ctx.attachments?.readImage !== 'function') {
        parts.push({ kind: 'text', text: `[Image ${ref?.name ?? ''} could not be read: attachment service unavailable.]` })
        continue
      }
      const stored = await ctx.attachments.readImage(ref, options.signal)
      parts.push({
        kind: 'image',
        mime: stored.ref.mediaType,
        base64: Buffer.from(stored.data).toString('base64'),
      })
      continue
    }
    if (block.type === 'file') {
      const ref = block.attachment
      const name = ref?.name ?? ''
      if (isAudioName(name)) {
        const audio = await mediaResolver.readAudio(ref, options.signal)
        parts.push({ kind: 'text', text: `[Audio attachment: ${name}]` })
        parts.push({ kind: 'audio', mime: audio.mime, format: audio.format, base64: audio.base64 })
      } else if (isVideoName(name)) {
        const video = await mediaResolver.readVideo(ref, options.signal)
        const audioNote = video.audio ? ' plus its extracted audio track' : ''
        parts.push({
          kind: 'text',
          text: `[Video attachment: ${name} — converted to ${video.frames.length} uniformly sampled frame(s)${audioNote}. `
            + 'This is a compatibility approximation made with ffmpeg, not native video input.]',
        })
        for (const frame of video.frames) {
          parts.push({ kind: 'image', mime: frame.mime, base64: frame.base64 })
        }
        if (video.audio) {
          parts.push({
            kind: 'audio',
            mime: video.audio.mime,
            format: video.audio.format,
            base64: video.audio.base64,
          })
        }
      } else {
        parts.push({
          kind: 'text',
          text: fileHandleText(ref, resolveFileReadPath(ctx, ref)),
        })
      }
      continue
    }
    // Reasoning/tool-only blocks do not belong in user input. Unknown
    // merge-extensible blocks are ignored, as the native pi-ai adapter does.
  }
  return parts
}

function protocolPart(part, api) {
  if (part.kind === 'text') {
    return api === 'responses'
      ? { type: 'input_text', text: part.text }
      : { type: 'text', text: part.text }
  }
  if (part.kind === 'image') {
    const url = `data:${part.mime};base64,${part.base64}`
    return api === 'responses'
      ? { type: 'input_image', image_url: url }
      : { type: 'image_url', image_url: { url } }
  }
  if (part.kind === 'audio') {
    if (api === 'responses') {
      return { type: 'input_audio', audio_url: `data:${part.mime};base64,${part.base64}` }
    }
    if (!['wav', 'mp3'].includes(part.format)) {
      throw new Error(
        `Chat Completions 的 input_audio 仅支持 wav/mp3，当前音频格式是 .${part.format}。`
        + ' 请把该 target 的 api 设为 responses，或先转成 wav/mp3。',
      )
    }
    return { type: 'input_audio', input_audio: { data: part.base64, format: part.format } }
  }
  return undefined
}

function toProtocolContent(parts, api) {
  const hasMedia = parts.some(part => part.kind !== 'text')
  if (!hasMedia) {
    return parts.map(part => part.text).join('')
  }
  return parts.map(part => protocolPart(part, api)).filter(Boolean)
}

function toolCallId(block, index) {
  return block.id || `call_${index}`
}

/**
 * Build the provider wire body for one intercepted request.
 * @returns {Promise<object>} OpenAI-compatible JSON body.
 */
export async function buildRequestBody(ctx, options, target, config, mediaResolver) {
  const api = target.api
  const systemParts = []
  if (typeof options.system === 'string' && options.system.trim()) {
    systemParts.push(options.system)
  }
  const conversation = []

  for (const message of options.messages ?? []) {
    if (!message || typeof message !== 'object') continue
    if (message.role === 'system' || message.role === 'developer') {
      const text = textOf(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (message.role === 'user') {
      const parts = await convertUserParts(ctx, message.content, options, target, config, mediaResolver)
      conversation.push({ role: 'user', content: toProtocolContent(parts, api) })
      continue
    }
    if (message.role === 'assistant') {
      const blocks = blocksOf(message)
      const text = textOf(message.content)
      const calls = blocks.filter(block => block?.type === 'tool-call')
      if (api === 'chat') {
        const entry = { role: 'assistant', content: text || null }
        if (calls.length > 0) {
          entry.tool_calls = calls.map((block, index) => ({
            id: toolCallId(block, index),
            type: 'function',
            function: {
              name: block.name,
              arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
            },
          }))
        }
        if (entry.content !== null || calls.length > 0) conversation.push(entry)
      } else {
        if (text) conversation.push({ role: 'assistant', content: text })
        calls.forEach((block, index) => {
          conversation.push({
            type: 'function_call',
            call_id: toolCallId(block, index),
            name: block.name,
            arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
          })
        })
      }
      continue
    }
    if (message.role === 'tool') {
      const output = toolText(message.content)
      if (api === 'chat') {
        conversation.push({
          role: 'tool',
          tool_call_id: message.toolCallId,
          content: output || '(no output)',
        })
      } else {
        conversation.push({
          type: 'function_call_output',
          call_id: message.toolCallId,
          output,
        })
      }
    }
  }

  const systemText = systemParts.join('\n\n').trim()
  const tools = Array.isArray(options.tools) ? options.tools : []
  const body = { model: options.model, stream: true }
  if (api === 'chat') {
    const messages = []
    if (systemText) messages.push({ role: 'system', content: systemText })
    messages.push(...conversation)
    body.messages = messages
    if (tools.length > 0) {
      body.tools = tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    }
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
    if (options.reasoningEffort !== undefined && options.reasoningEffort !== '') {
      body.reasoning_effort = String(options.reasoningEffort)
    }
  } else {
    if (systemText) body.instructions = systemText
    body.input = conversation
    if (tools.length > 0) {
      body.tools = tools.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }))
    }
    if (options.maxTokens !== undefined) body.max_output_tokens = options.maxTokens
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.reasoningEffort !== undefined && options.reasoningEffort !== '') {
      body.reasoning = { effort: String(options.reasoningEffort) }
    }
  }
  if (target.extra && typeof target.extra === 'object') {
    Object.assign(body, target.extra)
  }
  return body
}

export function normalizeApi(value) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === 'openai-completions' || text === 'chat' || text === 'chat-completions') return 'chat'
  if (text === 'openai-responses' || text === 'responses') return 'responses'
  return undefined
}

export function endpointUrl(baseURL, endpoint, api) {
  if (endpoint && String(endpoint).trim()) return String(endpoint).trim()
  let base = String(baseURL ?? '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('目标 provider 没有 baseURL，无法发送音视频请求。')
  base = base.replace(/\/(chat\/completions|responses)$/i, '')
  const url = new URL(base)
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/v1'
  url.pathname = url.pathname.replace(/\/+$/, '') + (api === 'chat' ? '/chat/completions' : '/responses')
  url.search = ''
  url.hash = ''
  return url.toString()
}

export { extensionOf }
