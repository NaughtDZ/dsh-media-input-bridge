/**
 * OpenAI-compatible streaming responses → DSH StreamChunk async iterables.
 * Supports Chat Completions and Responses, including text, reasoning text and
 * streamed function calls.  Errors throw BridgeError; index.js turns them into
 * the terminal error/aborted finish chunk.
 */

export class BridgeError extends Error {
  constructor(message, { code = 'BRIDGE_ERROR', status } = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

export function classifyStatus(status) {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 413 || status === 422) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return 'BRIDGE_ERROR'
}

export function httpError(status, bodyText) {
  let message = bodyText || `HTTP ${status}`
  try {
    const parsed = JSON.parse(bodyText)
    const raw = parsed?.error?.message ?? parsed?.error ?? parsed?.message ?? message
    message = typeof raw === 'string' ? raw : JSON.stringify(raw)
  } catch {
    // keep the raw body text
  }
  message = String(message).replace(/\s+/g, ' ').trim().slice(0, 2000) || `HTTP ${status}`
  return new BridgeError(message, { code: classifyStatus(status), status })
}

export function errorFromProvider(error) {
  if (error instanceof BridgeError) return error
  if (typeof error === 'string') return new BridgeError(error)
  const message = error?.message ?? error?.error?.message ?? JSON.stringify(error ?? 'provider error')
  const status = Number.isInteger(error?.status) ? error.status : undefined
  return new BridgeError(String(message), {
    code: typeof error?.code === 'string' && error.code ? error.code : (status ? classifyStatus(status) : 'BRIDGE_ERROR'),
    ...(status !== undefined ? { status } : {}),
  })
}

export function failureFinish(error, signal) {
  if (signal?.aborted) {
    return {
      type: 'finish',
      reason: {
        kind: 'aborted',
        failure: { message: error?.message ?? 'aborted', code: 'ABORTED' },
      },
    }
  }
  const status = error?.status
  return {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        message: error?.message ?? String(error),
        code: error?.code ?? 'BRIDGE_ERROR',
        ...(status !== undefined ? { status } : {}),
      },
    },
  }
}

function usageFromChat(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const result = {
    inputTokens: Number(usage.prompt_tokens) || 0,
    outputTokens: Number(usage.completion_tokens) || 0,
  }
  if (Number.isFinite(usage.total_tokens)) result.totalTokens = usage.total_tokens
  const cached = usage.prompt_tokens_details?.cached_tokens
  if (Number.isFinite(cached) && cached > 0) result.cacheReadTokens = cached
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  if (Number.isFinite(reasoning) && reasoning > 0) result.reasoningTokens = reasoning
  return result
}

function usageFromResponses(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const result = {
    inputTokens: Number(usage.input_tokens) || 0,
    outputTokens: Number(usage.output_tokens) || 0,
  }
  if (Number.isFinite(usage.total_tokens)) result.totalTokens = usage.total_tokens
  const cached = usage.input_tokens_details?.cached_tokens
  if (Number.isFinite(cached) && cached > 0) result.cacheReadTokens = cached
  const reasoning = usage.output_tokens_details?.reasoning_tokens
  if (Number.isFinite(reasoning) && reasoning > 0) result.reasoningTokens = reasoning
  return result
}

function contentText(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  let text = ''
  for (const part of value) {
    if (typeof part === 'string') text += part
    else if (typeof part?.text === 'string') text += part.text
  }
  return text
}

function extractMessageText(item) {
  if (!item || typeof item !== 'object') return ''
  let text = ''
  for (const part of item.content ?? []) {
    if (typeof part?.text === 'string') text += part.text
  }
  return text
}

function extractReasoningText(item) {
  if (!item || typeof item !== 'object') return ''
  let text = ''
  for (const part of item.summary ?? []) {
    if (typeof part?.text === 'string') text += part.text
  }
  if (!text) {
    for (const part of item.content ?? []) {
      if (typeof part?.text === 'string') text += part.text
    }
  }
  return text
}

function toolArguments(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

/**
 * Yield the data payload of every Server-Sent Event in a fetch body.
 * @param {ReadableStream<Uint8Array>} body
 */
async function* sseData(body) {
  if (!body || typeof body.getReader !== 'function') {
    throw new BridgeError('响应没有可读取的流。')
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer)
        if (!match) break
        const raw = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const dataLines = []
        for (const line of raw.split(/\r?\n/)) {
          if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
        }
        if (dataLines.length > 0) yield dataLines.join('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      const dataLines = []
      for (const line of buffer.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
      }
      if (dataLines.length > 0) yield dataLines.join('\n')
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // ignore cancellation errors
    }
  }
}

function chatFinishReason(finishReason, hasTools) {
  if (finishReason === 'length') return { kind: 'max-tokens' }
  if (hasTools || finishReason === 'tool_calls' || finishReason === 'function_call') {
    return { kind: 'tool-calls' }
  }
  return { kind: 'stop' }
}

/** Parse a Chat Completions SSE body. */
export async function* parseChatStream(body) {
  let nextIndex = 0
  const textState = { index: -1, started: false, closed: false, text: '' }
  let reasoningState
  const toolStates = new Map()
  let usage
  let finishReason = null

  for await (const data of sseData(body)) {
    if (data.trim() === '[DONE]') break
    let chunk
    try {
      chunk = JSON.parse(data)
    } catch {
      continue
    }
    if (chunk?.error) throw errorFromProvider(chunk.error)
    if (chunk?.usage) usage = usageFromChat(chunk.usage)
    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined
    if (!choice) continue
    const delta = choice.delta ?? {}

    const reasoningPiece = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : (typeof delta.reasoning === 'string' ? delta.reasoning : '')
    if (reasoningPiece) {
      if (!reasoningState) {
        reasoningState = { index: nextIndex++, started: true, closed: false, text: '' }
        yield { type: 'block-start', index: reasoningState.index, blockType: 'reasoning' }
      }
      reasoningState.text += reasoningPiece
      yield { type: 'reasoning-delta', index: reasoningState.index, text: reasoningPiece }
    }

    const text = contentText(delta.content)
    if (text) {
      if (!textState.started) {
        textState.started = true
        textState.index = nextIndex++
        yield { type: 'block-start', index: textState.index, blockType: 'text' }
      }
      textState.text += text
      yield { type: 'text-delta', index: textState.index, text }
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        if (!call || typeof call !== 'object') continue
        const key = Number.isInteger(call.index) ? call.index : toolStates.size
        let state = toolStates.get(key)
        if (!state) {
          state = {
            index: nextIndex++,
            started: true,
            closed: false,
            id: call.id || `call_${key}`,
            name: '',
            args: '',
          }
          toolStates.set(key, state)
          yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
        }
        if (call.id) state.id = call.id
        if (call.function?.name) state.name = call.function.name
        const argumentsDelta = typeof call.function?.arguments === 'string'
          ? call.function.arguments
          : ''
        if (argumentsDelta) {
          state.args += argumentsDelta
          yield {
            type: 'tool-call-delta',
            index: state.index,
            id: state.id,
            ...(state.name ? { name: state.name } : {}),
            argumentsDelta,
          }
        }
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
  }

  const closers = []
  if (textState.started && !textState.closed) {
    closers.push({
      index: textState.index,
      chunk: {
        type: 'block-end',
        index: textState.index,
        block: { type: 'text', text: textState.text },
      },
    })
  }
  if (reasoningState && !reasoningState.closed) {
    closers.push({
      index: reasoningState.index,
      chunk: {
        type: 'block-end',
        index: reasoningState.index,
        block: { type: 'reasoning', text: reasoningState.text },
      },
    })
  }
  for (const state of toolStates.values()) {
    closers.push({
      index: state.index,
      chunk: {
        type: 'block-end',
        index: state.index,
        block: {
          type: 'tool-call',
          id: state.id,
          name: state.name,
          arguments: state.args,
        },
      },
    })
  }
  closers.sort((left, right) => left.index - right.index)
  for (const entry of closers) yield entry.chunk
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason: chatFinishReason(finishReason, toolStates.size > 0) }
}

function responseItemKey(event, item) {
  if (Number.isInteger(event?.output_index)) return `i:${event.output_index}`
  if (event?.item_id) return `id:${event.item_id}`
  if (item?.id) return `id:${item.id}`
  return 'i:0'
}

function responseFinishReason(response, hasTools) {
  const detail = String(response?.incomplete_details?.reason ?? '')
  if (detail.includes('max_output_tokens') || detail.includes('max_tokens')) {
    return { kind: 'max-tokens' }
  }
  if (hasTools) return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/** Parse a Responses API SSE body. */
export async function* parseResponsesStream(body) {
  let nextIndex = 0
  const states = new Map()
  let usage
  let response

  function ensure(key, type) {
    let state = states.get(key)
    if (!state) {
      state = {
        index: nextIndex++,
        type,
        started: false,
        closed: false,
        text: '',
        id: '',
        name: '',
        args: '',
      }
      states.set(key, state)
    }
    return state
  }

  function start(state) {
    if (state.started) return undefined
    state.started = true
    return { type: 'block-start', index: state.index, blockType: state.type }
  }

  function close(state, item) {
    if (state.closed) return undefined
    state.closed = true
    if (!state.started) return undefined
    if (state.type === 'tool-call') {
      return {
        type: 'block-end',
        index: state.index,
        block: { type: 'tool-call', id: state.id, name: state.name, arguments: state.args },
      }
    }
    if (state.type === 'reasoning') {
      return {
        type: 'block-end',
        index: state.index,
        block: { type: 'reasoning', text: state.text },
      }
    }
    return {
      type: 'block-end',
      index: state.index,
      block: { type: 'text', text: state.text },
    }
  }

  for await (const data of sseData(body)) {
    if (!data.trim()) continue
    let event
    try {
      event = JSON.parse(data)
    } catch {
      continue
    }
    const type = event?.type
    if (type === 'error') throw errorFromProvider(event.error ?? event)
    if (type === 'response.failed') {
      throw errorFromProvider(event.response?.error ?? event)
    }

    if (type === 'response.output_item.added') {
      const item = event.item ?? {}
      const key = responseItemKey(event, item)
      const state = ensure(
        key,
        item.type === 'function_call' ? 'tool-call' : (item.type === 'reasoning' ? 'reasoning' : 'text'),
      )
      if (item.type === 'function_call') {
        state.id = item.call_id || item.id || ''
        state.name = item.name || ''
        const chunk = start(state)
        if (chunk) yield chunk
      }
      continue
    }

    if (type === 'response.output_text.delta') {
      const key = responseItemKey(event, undefined)
      const state = ensure(key, 'text')
      const chunk = start(state)
      if (chunk) yield chunk
      const piece = typeof event.delta === 'string' ? event.delta : ''
      if (piece) {
        state.text += piece
        yield { type: 'text-delta', index: state.index, text: piece }
      }
      continue
    }

    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const key = responseItemKey(event, undefined)
      const state = ensure(key, 'reasoning')
      const chunk = start(state)
      if (chunk) yield chunk
      const piece = typeof event.delta === 'string' ? event.delta : ''
      if (piece) {
        state.text += piece
        yield { type: 'reasoning-delta', index: state.index, text: piece }
      }
      continue
    }

    if (type === 'response.function_call_arguments.delta') {
      const key = responseItemKey(event, undefined)
      const state = ensure(key, 'tool-call')
      const chunk = start(state)
      if (chunk) yield chunk
      const piece = typeof event.delta === 'string' ? event.delta : ''
      if (piece) {
        state.args += piece
        yield {
          type: 'tool-call-delta',
          index: state.index,
          id: state.id,
          ...(state.name ? { name: state.name } : {}),
          argumentsDelta: piece,
        }
      }
      continue
    }

    if (type === 'response.output_item.done') {
      const item = event.item ?? {}
      const key = responseItemKey(event, item)
      const state = ensure(
        key,
        item.type === 'function_call' ? 'tool-call' : (item.type === 'reasoning' ? 'reasoning' : 'text'),
      )
      if (item.type === 'function_call') {
        if (item.call_id) state.id = item.call_id
        else if (item.id && !state.id) state.id = item.id
        if (item.name) state.name = item.name
        if (!state.args) state.args = toolArguments(item.arguments)
        const chunk = start(state)
        if (chunk) yield chunk
        const end = close(state, item)
        if (end) yield end
      } else if (item.type === 'reasoning') {
        const finalText = extractReasoningText(item)
        if (!state.text && finalText) state.text = finalText
        if (state.started) {
          const end = close(state, item)
          if (end) yield end
        } else {
          state.closed = true
        }
      } else {
        const finalText = extractMessageText(item)
        if (!state.text && finalText) {
          const chunk = start(state)
          if (chunk) yield chunk
          state.text = finalText
          yield { type: 'text-delta', index: state.index, text: finalText }
        }
        const end = close(state, item)
        if (end) yield end
      }
      continue
    }

    if (type === 'response.completed' || type === 'response.incomplete') {
      response = event.response
      if (!response) continue
      const output = Array.isArray(response.output) ? response.output : []
      for (let index = 0; index < output.length; index++) {
        const item = output[index]
        if (!item || typeof item !== 'object') continue
        const key = `i:${index}`
        const claimedKey = [...states.keys()].find(existing => existing === key)
        const state = claimedKey
          ? states.get(key)
          : ensure(key, item.type === 'function_call' ? 'tool-call' : (item.type === 'reasoning' ? 'reasoning' : 'text'))
        if (!claimedKey) {
          if (item.type === 'function_call') {
            state.id = item.call_id || item.id || ''
            state.name = item.name || ''
            state.args = toolArguments(item.arguments)
            const chunk = start(state)
            if (chunk) yield chunk
            const end = close(state, item)
            if (end) yield end
          } else if (item.type === 'reasoning') {
            const text = extractReasoningText(item)
            if (text) {
              state.started = true
              state.text = text
              yield { type: 'block-start', index: state.index, blockType: 'reasoning' }
              yield { type: 'reasoning-delta', index: state.index, text }
              const end = close(state, item)
              if (end) yield end
            } else {
              state.closed = true
            }
          } else {
            const text = extractMessageText(item)
            if (text) {
              state.started = true
              state.text = text
              yield { type: 'block-start', index: state.index, blockType: 'text' }
              yield { type: 'text-delta', index: state.index, text }
              const end = close(state, item)
              if (end) yield end
            } else {
              state.closed = true
            }
          }
        } else if (!state.closed) {
          if (state.type === 'tool-call' && item.type === 'function_call') {
            if (item.call_id) state.id = item.call_id
            if (item.name) state.name = item.name
            if (!state.args) state.args = toolArguments(item.arguments)
          } else if (state.type === 'reasoning') {
            const text = extractReasoningText(item)
            if (!state.text && text) state.text = text
          } else {
            const text = extractMessageText(item)
            if (!state.text && text) state.text = text
          }
          const end = close(state, item)
          if (end) yield end
        }
      }
      usage = usageFromResponses(response.usage)
    }
  }

  const open = [...states.values()]
    .filter(state => state.started && !state.closed)
    .sort((left, right) => left.index - right.index)
  for (const state of open) {
    const end = close(state, undefined)
    if (end) yield end
  }
  if (usage) yield { type: 'usage', usage }
  const hasTools = [...states.values()].some(state => state.type === 'tool-call' && state.started)
  yield { type: 'finish', reason: responseFinishReason(response, hasTools) }
}

/** Non-stream Chat Completions JSON fallback. */
export function* emitChatJson(chunk) {
  let nextIndex = 0
  const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined
  const message = choice?.message ?? {}
  const text = contentText(message.content)
  if (text) {
    const index = nextIndex++
    yield { type: 'block-start', index, blockType: 'text' }
    yield { type: 'text-delta', index, text }
    yield { type: 'block-end', index, block: { type: 'text', text } }
  }
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  for (const [position, call] of calls.entries()) {
    const index = nextIndex++
    const id = call.id || `call_${position}`
    const name = call.function?.name || ''
    const args = toolArguments(call.function?.arguments)
    yield { type: 'block-start', index, blockType: 'tool-call' }
    if (args) yield { type: 'tool-call-delta', index, id, ...(name ? { name } : {}), argumentsDelta: args }
    yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } }
  }
  const usage = usageFromChat(chunk?.usage)
  if (usage) yield { type: 'usage', usage }
  yield { type: 'finish', reason: chatFinishReason(choice?.finish_reason, calls.length > 0) }
}

/** Non-stream Responses JSON fallback. */
export function* emitResponsesJson(response) {
  let nextIndex = 0
  const output = Array.isArray(response?.output) ? response.output : []
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'function_call') {
      const index = nextIndex++
      const id = item.call_id || item.id || ''
      const args = toolArguments(item.arguments)
      yield { type: 'block-start', index, blockType: 'tool-call' }
      if (args) yield { type: 'tool-call-delta', index, id, ...(item.name ? { name: item.name } : {}), argumentsDelta: args }
      yield { type: 'block-end', index, block: { type: 'tool-call', id, name: item.name || '', arguments: args } }
    } else if (item.type === 'reasoning') {
      const text = extractReasoningText(item)
      if (text) {
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'reasoning' }
        yield { type: 'reasoning-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'reasoning', text } }
      }
    } else {
      const text = extractMessageText(item)
      if (text) {
        const index = nextIndex++
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text }
        yield { type: 'block-end', index, block: { type: 'text', text } }
      }
    }
  }
  const usage = usageFromResponses(response?.usage)
  if (usage) yield { type: 'usage', usage }
  const hasTools = output.some(item => item?.type === 'function_call')
  yield { type: 'finish', reason: responseFinishReason(response, hasTools) }
}
