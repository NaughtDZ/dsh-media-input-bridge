import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { buildRequestBody, endpointUrl, hasMediaInput, normalizeApi } from '../lib/convert.js'
import { createMediaResolver } from '../lib/media.js'
import {
  BridgeError, emitChatJson, emitResponsesJson, httpError,
  parseChatStream, parseResponsesStream,
} from '../lib/stream.js'

const AUDIO_REF = { attachmentId: 'sha256:audio', name: 'clip.mp3', bytes: 5 }
const VIDEO_REF = { attachmentId: 'sha256:video', name: 'clip.mp4', bytes: 5 }
const PNG_REF = {
  attachmentId: 'sha256:image',
  mediaType: 'image/png',
  bytes: 3,
  width: 1,
  height: 1,
  name: 'pic.png',
}
const TEXT_REF = { attachmentId: 'sha256:text', name: 'notes.txt', bytes: 5 }

function fakeCtx() {
  return {
    attachments: {
      async readImage(ref) {
        return { ref, data: new Uint8Array([1, 2, 3, 4]) }
      },
      async *readFileStream(ref) {
        if (ref.attachmentId === 'sha256:audio') yield Buffer.from('audio-bytes')
        else if (ref.attachmentId === 'sha256:text') yield Buffer.from('hello')
        else yield Buffer.from([])
      },
      fileHostPath() {
        return undefined
      },
    },
    get() {
      return undefined
    },
  }
}

function stubResolver(calls = []) {
  return {
    async readAudio(ref) {
      calls.push(['audio', ref.attachmentId])
      return {
        mime: 'audio/mpeg',
        format: 'mp3',
        base64: Buffer.from('audio-bytes').toString('base64'),
        bytes: 11,
      }
    },
    async readVideo(ref) {
      calls.push(['video', ref.attachmentId])
      return {
        frames: [{ mime: 'image/jpeg', base64: 'FFD8' }],
        audio: { mime: 'audio/wav', format: 'wav', base64: 'UklGRg==', bytes: 8 },
      }
    },
  }
}

function sampleMessages() {
  return [
    { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'listen' },
        { type: 'file', attachment: AUDIO_REF },
        { type: 'image', attachment: PNG_REF },
        { type: 'file', attachment: TEXT_REF },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'ok' },
        { type: 'reasoning', text: 'hidden' },
        { type: 'tool-call', id: 'call_1', name: 'do', arguments: '{"x":1}' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'call_1',
      content: [{ type: 'text', text: 'result' }],
    },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ]
}

test('hasMediaInput and API/URL helpers', () => {
  assert.equal(hasMediaInput(sampleMessages()), true)
  assert.equal(hasMediaInput([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]), false)
  assert.equal(normalizeApi('openai-completions'), 'chat')
  assert.equal(normalizeApi('openai-responses'), 'responses')
  assert.equal(normalizeApi('anthropic-messages'), undefined)
  assert.equal(
    endpointUrl('https://www.dmxapi.cn/v1', undefined, 'responses'),
    'https://www.dmxapi.cn/v1/responses',
  )
  assert.equal(
    endpointUrl('http://127.0.0.1:1234/v1', undefined, 'chat'),
    'http://127.0.0.1:1234/v1/chat/completions',
  )
  assert.equal(
    endpointUrl('https://api.example.com', undefined, 'responses'),
    'https://api.example.com/v1/responses',
  )
})

test('buildRequestBody: Responses audio_url, image, text file handle, tools and history', async () => {
  const options = {
    provider: 'dmx',
    model: 'gpt-6.3-astra',
    messages: sampleMessages(),
    tools: [{ name: 'do', description: 'Do it', parameters: { type: 'object' } }],
    maxTokens: 4096,
    reasoningEffort: 'low',
  }
  const target = { api: 'responses', baseURL: 'https://www.dmxapi.cn/v1' }
  const body = await buildRequestBody(
    fakeCtx(), options, target,
    { maxMediaBytes: 40 * 1024 * 1024, video: {} }, stubResolver(),
  )
  assert.equal(body.model, 'gpt-6.3-astra')
  assert.equal(body.instructions, 'system prompt')
  assert.equal(body.max_output_tokens, 4096)
  assert.deepEqual(body.reasoning, { effort: 'low' })
  assert.deepEqual(body.tools, [{
    type: 'function', name: 'do', description: 'Do it', parameters: { type: 'object' },
  }])
  const user = body.input[0]
  assert.equal(user.role, 'user')
  const parts = user.content
  assert.deepEqual(parts[0], { type: 'input_text', text: 'listen' })
  assert.deepEqual(parts[1], { type: 'input_text', text: '[Audio attachment: clip.mp3]' })
  assert.equal(parts[2].type, 'input_audio')
  assert.match(parts[2].audio_url, /^data:audio\/mpeg;base64,/)
  assert.equal(
    Buffer.from(parts[2].audio_url.split(',')[1], 'base64').toString(),
    'audio-bytes',
  )
  assert.deepEqual(parts[3], { type: 'input_image', image_url: 'data:image/png;base64,AQIDBA==' })
  assert.equal(parts[4].type, 'input_text')
  assert.match(parts[4].text, /File "notes\.txt"/)
  assert.deepEqual(body.input[1], { role: 'assistant', content: 'ok' })
  assert.deepEqual(body.input[2], {
    type: 'function_call', call_id: 'call_1', name: 'do', arguments: '{"x":1}',
  })
  assert.deepEqual(body.input[3], {
    type: 'function_call_output', call_id: 'call_1', output: 'result',
  })
  assert.deepEqual(body.input[4], { role: 'user', content: 'again' })
})

test('buildRequestBody: Chat Completions input_audio, image_url and tool_calls', async () => {
  const options = {
    provider: 'lmstudio',
    model: 'gemma4-12b',
    messages: sampleMessages(),
    tools: [{ name: 'do', description: 'Do it', parameters: { type: 'object' } }],
    maxTokens: 2048,
    temperature: 0.2,
    stop: ['STOP'],
    reasoningEffort: 'none',
  }
  const body = await buildRequestBody(
    fakeCtx(), options, { api: 'chat', baseURL: 'http://127.0.0.1:1234/v1' },
    { maxMediaBytes: 40 * 1024 * 1024, video: {} }, stubResolver(),
  )
  assert.equal(body.max_tokens, 2048)
  assert.equal(body.temperature, 0.2)
  assert.deepEqual(body.stop, ['STOP'])
  assert.equal(body.reasoning_effort, 'none')
  assert.deepEqual(body.tools[0], {
    type: 'function',
    function: { name: 'do', description: 'Do it', parameters: { type: 'object' } },
  })
  assert.deepEqual(body.messages[0], { role: 'system', content: 'system prompt' })
  const user = body.messages[1]
  assert.equal(user.role, 'user')
  const parts = user.content
  assert.deepEqual(parts[0], { type: 'text', text: 'listen' })
  assert.deepEqual(parts[2], {
    type: 'input_audio',
    input_audio: {
      data: Buffer.from('audio-bytes').toString('base64'),
      format: 'mp3',
    },
  })
  assert.deepEqual(parts[3], {
    type: 'image_url', image_url: { url: 'data:image/png;base64,AQIDBA==' },
  })
  const assistant = body.messages[2]
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.content, 'ok')
  assert.deepEqual(assistant.tool_calls, [{
    id: 'call_1',
    type: 'function',
    function: { name: 'do', arguments: '{"x":1}' },
  }])
  assert.deepEqual(body.messages[3], {
    role: 'tool', tool_call_id: 'call_1', content: 'result',
  })
  assert.deepEqual(body.messages[4], { role: 'user', content: 'again' })
})

test('buildRequestBody: video becomes frames + audio and unsupported chat audio is refused', async () => {
  const options = {
    provider: 'dmx',
    model: 'gpt-6.3-astra',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'watch' },
        { type: 'file', attachment: VIDEO_REF },
      ],
    }],
  }
  const body = await buildRequestBody(
    fakeCtx(), options, { api: 'responses' },
    { maxMediaBytes: 40 * 1024 * 1024, video: {} }, stubResolver(),
  )
  const parts = body.input[0].content
  assert.match(parts[1].text, /Video attachment: clip\.mp4/)
  assert.deepEqual(parts[2], { type: 'input_image', image_url: 'data:image/jpeg;base64,FFD8' })
  assert.equal(parts[3].type, 'input_audio')
  assert.match(parts[3].audio_url, /^data:audio\/wav;base64,/)

  const m4aResolver = {
    async readAudio() {
      return { mime: 'audio/mp4', format: 'm4a', base64: 'AAAA', bytes: 3 }
    },
    async readVideo() {
      throw new Error('not used')
    },
  }
  await assert.rejects(
    buildRequestBody(
      fakeCtx(),
      {
        provider: 'lmstudio',
        model: 'gemma4-12b',
        messages: [{
          role: 'user',
          content: [{ type: 'file', attachment: { attachmentId: 'a', name: 'x.m4a', bytes: 3 } }],
        }],
      },
      { api: 'chat' },
      { maxMediaBytes: 40 * 1024 * 1024, video: {} },
      m4aResolver,
    ),
    /Chat Completions/,
  )
})

test('parseChatStream: text, reasoning, streamed tool call, usage and finish', async () => {
  const events = [
    { choices: [{ delta: { reasoning_content: 'think' } }] },
    { choices: [{ delta: { content: 'Hel' } }] },
    { choices: [{ delta: { content: 'lo' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'do', arguments: '{"x"' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }] },
    {
      choices: [{ delta: {}, finish_reason: 'tool_calls' }],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        prompt_tokens_details: { cached_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    },
  ]
  const sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n'
  const response = new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  const chunks = []
  for await (const chunk of parseChatStream(response.body)) chunks.push(chunk)

  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'reasoning' })
  assert.deepEqual(chunks[1], { type: 'reasoning-delta', index: 0, text: 'think' })
  assert.deepEqual(chunks[2], { type: 'block-start', index: 1, blockType: 'text' })
  assert.deepEqual(chunks[3], { type: 'text-delta', index: 1, text: 'Hel' })
  assert.deepEqual(chunks[4], { type: 'text-delta', index: 1, text: 'lo' })
  assert.deepEqual(chunks[5], { type: 'block-start', index: 2, blockType: 'tool-call' })
  assert.deepEqual(chunks[6], {
    type: 'tool-call-delta', index: 2, id: 'call_1', name: 'do', argumentsDelta: '{"x"',
  })
  assert.deepEqual(chunks[7], {
    type: 'tool-call-delta', index: 2, id: 'call_1', name: 'do', argumentsDelta: ':1}',
  })
  assert.deepEqual(chunks[8], { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think' } })
  assert.deepEqual(chunks[9], { type: 'block-end', index: 1, block: { type: 'text', text: 'Hello' } })
  assert.deepEqual(chunks[10], {
    type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_1', name: 'do', arguments: '{"x":1}' },
  })
  assert.deepEqual(chunks[11], {
    type: 'usage',
    usage: {
      inputTokens: 10, outputTokens: 5, totalTokens: 15,
      cacheReadTokens: 2, reasoningTokens: 3,
    },
  })
  assert.deepEqual(chunks[12], { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('parseResponsesStream: text + function_call + usage', async () => {
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm1', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'Hi' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'm1', content: [{ type: 'output_text', text: 'Hi' }] } },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc1', call_id: 'call_2', name: 'lookup', arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc1', delta: '{"q":"x"}' },
    { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc1', call_id: 'call_2', name: 'lookup', arguments: '{"q":"x"}' } },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [
          { type: 'message', id: 'm1', content: [{ type: 'output_text', text: 'Hi' }] },
          { type: 'function_call', id: 'fc1', call_id: 'call_2', name: 'lookup', arguments: '{"q":"x"}' },
        ],
        usage: {
          input_tokens: 20, output_tokens: 6, total_tokens: 26,
          input_tokens_details: { cached_tokens: 4 },
          output_tokens_details: { reasoning_tokens: 2 },
        },
      },
    },
  ]
  const sse = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  const response = new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  const chunks = []
  for await (const chunk of parseResponsesStream(response.body)) chunks.push(chunk)

  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'text' })
  assert.deepEqual(chunks[1], { type: 'text-delta', index: 0, text: 'Hi' })
  assert.deepEqual(chunks[2], { type: 'block-end', index: 0, block: { type: 'text', text: 'Hi' } })
  assert.deepEqual(chunks[3], { type: 'block-start', index: 1, blockType: 'tool-call' })
  assert.deepEqual(chunks[4], {
    type: 'tool-call-delta', index: 1, id: 'call_2', name: 'lookup', argumentsDelta: '{"q":"x"}',
  })
  assert.deepEqual(chunks[5], {
    type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_2', name: 'lookup', arguments: '{"q":"x"}' },
  })
  assert.deepEqual(chunks[6], {
    type: 'usage',
    usage: {
      inputTokens: 20, outputTokens: 6, totalTokens: 26,
      cacheReadTokens: 4, reasoningTokens: 2,
    },
  })
  assert.deepEqual(chunks[7], { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('non-stream fallbacks and HTTP error mapping', () => {
  const chat = [...emitChatJson({
    choices: [{ message: { content: 'hello', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
  })]
  assert.deepEqual(chat.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  assert.equal(chat[0].type, 'block-start')

  const responses = [...emitResponsesJson({
    status: 'completed',
    output: [
      { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
    ],
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  })]
  assert.deepEqual(responses.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })

  const error = httpError(400, JSON.stringify({ error: { message: 'bad audio' } }))
  assert.ok(error instanceof BridgeError)
  assert.equal(error.code, 'INVALID_REQUEST')
  assert.equal(error.status, 400)
  assert.equal(error.message, 'bad audio')
})

test('resolveMedia: reads durable file bytes and caches by attachment id', async () => {
  const ctx = fakeCtx()
  let reads = 0
  ctx.attachments.readFileStream = async function* () {
    reads += 1
    yield Buffer.from('audio-bytes')
  }
  const resolver = createMediaResolver(ctx, {
    maxMediaBytes: 1024 * 1024,
    video: {
      ffmpegPath: 'ffmpeg',
      ffprobePath: 'ffprobe',
      maxFrames: 2,
      frameHeight: 64,
      includeAudio: true,
      includeFrames: true,
    },
  })
  const first = await resolver.readAudio(AUDIO_REF, undefined)
  const second = await resolver.readAudio(AUDIO_REF, undefined)
  assert.equal(first.format, 'mp3')
  assert.equal(first.mime, 'audio/mpeg')
  assert.equal(first.base64, Buffer.from('audio-bytes').toString('base64'))
  assert.equal(second, first)
  assert.equal(reads, 1)
})

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
  && spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0

test('resolveMedia: ffmpeg extracts video frames and audio', { skip: !hasFfmpeg }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-media-test-'))
  try {
    const videoPath = join(dir, 'test.mp4')
    const made = spawnSync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      videoPath,
    ], { stdio: 'ignore' })
    if (made.status !== 0) {
      // Build without libx264: try a widely available MPEG-4 encoder.
      const retry = spawnSync('ffmpeg', [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', videoPath,
      ], { stdio: 'ignore' })
      assert.equal(retry.status, 0, 'ffmpeg could not create a test video')
    }
    const bytes = await readFile(videoPath)
    const ctx = fakeCtx()
    const ref = { attachmentId: 'sha256:realvideo', name: 'test.mp4', bytes: bytes.length }
    ctx.attachments.readFileStream = async function* () {
      yield bytes
    }
    const resolver = createMediaResolver(ctx, {
      maxMediaBytes: 40 * 1024 * 1024,
      video: {
        ffmpegPath: 'ffmpeg',
        ffprobePath: 'ffprobe',
        maxFrames: 3,
        frameHeight: 64,
        includeAudio: true,
        includeFrames: true,
      },
    })
    const video = await resolver.readVideo(ref, undefined)
    assert.ok(video.frames.length >= 1 && video.frames.length <= 3)
    assert.equal(video.frames[0].mime, 'image/jpeg')
    assert.equal(Buffer.from(video.frames[0].base64, 'base64').subarray(0, 2).toString('hex'), 'ffd8')
    assert.ok(video.audio)
    assert.equal(video.audio.mime, 'audio/wav')
    assert.equal(video.audio.format, 'wav')
    assert.equal(Buffer.from(video.audio.base64, 'base64').subarray(0, 4).toString(), 'RIFF')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('plugin apply intercepts media requests and leaves plain requests to next()', async () => {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', content: [] } })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, item_id: 'm', delta: 'heard' })}\n\n`)
      res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', id: 'm', content: [{ type: 'output_text', text: 'heard' }] }], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } })}\n\n`)
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const listeners = new Map()
  const ctx = {
    attachments: fakeCtx().attachments,
    get(name) {
      if (name === 'settings') {
        return {
          describe() {
            return [{
              value: {
                providers: {
                  dmx: {
                    baseURL: `http://127.0.0.1:${port}/v1`,
                    api: 'openai-completions',
                    apiKeyEnv: 'TEST_MEDIA_KEY',
                    models: [{ id: 'gpt-6.3-astra' }],
                  },
                },
              },
            }]
          },
        }
      }
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            return { value: `credential-for-${ref}` }
          },
        }
      }
      return undefined
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
    logger() {
      return { info() {}, warn() {} }
    },
  }
  const previous = process.env.TEST_MEDIA_KEY
  process.env.TEST_MEDIA_KEY = 'env-key'
  try {
    apply(ctx, {
      targets: [{ provider: 'dmx', model: 'gpt-6.3-astra', api: 'responses' }],
      video: { maxFrames: 2, frameHeight: 64 },
    })
    const listener = listeners.get('llm/stream')
    assert.equal(typeof listener, 'function')

    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: 'listen' },
        { type: 'file', attachment: AUDIO_REF },
      ],
    }]
    const options = {
      provider: 'dmx',
      model: 'gpt-6.3-astra',
      messages,
      signal: new AbortController().signal,
    }
    const next = async function* () {
      throw new Error('next() should not be called for an intercepted media request')
    }
    const chunks = []
    for await (const chunk of listener(options, next)) chunks.push(chunk)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/v1/responses')
    assert.equal(requests[0].headers.authorization, 'Bearer credential-for-TEST_MEDIA_KEY')
    assert.match(requests[0].headers['user-agent'], /dsh-media-input-bridge/)
    const parts = requests[0].body.input[0].content
    assert.equal(parts[1].type, 'input_text')
    assert.equal(parts[2].type, 'input_audio')
    assert.match(parts[2].audio_url, /^data:audio\/mpeg;base64,/)
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'heard' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'heard' } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])

    const plainOptions = {
      provider: 'dmx',
      model: 'gpt-6.3-astra',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }],
      signal: new AbortController().signal,
    }
    const plainChunks = []
    for await (const chunk of listener(plainOptions, async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } }
    })) plainChunks.push(chunk)
    assert.deepEqual(plainChunks, [{ type: 'finish', reason: { kind: 'stop' } }])
    assert.equal(requests.length, 1)
  } finally {
    if (previous === undefined) delete process.env.TEST_MEDIA_KEY
    else process.env.TEST_MEDIA_KEY = previous
    await new Promise(resolve => server.close(resolve))
  }
})
