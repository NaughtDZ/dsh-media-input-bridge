/**
 * dsh-media-input-bridge
 *
 * Temporary DeepSeek Harness (0.3.0-rc.1) compatibility plugin: intercepts the
 * `llm/stream` waterfall for requests containing uploaded audio/video
 * FileBlocks and re-sends the whole request through the selected provider's
 * OpenAI-compatible endpoint with native audio parts (audio_url / input_audio)
 * or ffmpeg-extracted video frames + audio.
 *
 * Requests without such files pass through to the normal DSH adapter untouched.
 * Uninstall this plugin once DSH supports audio/video input natively.
 */

import { buildRequestBody, endpointUrl, hasMediaInput, normalizeApi } from './lib/convert.js'
import { createMediaResolver } from './lib/media.js'
import {
  BridgeError,
  emitChatJson,
  emitResponsesJson,
  errorFromProvider,
  failureFinish,
  httpError,
  parseChatStream,
  parseResponsesStream,
} from './lib/stream.js'

export const name = 'media-input-bridge'
export const inject = ['attachments']

const VERSION = '0.1.0'

function numberOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const video = source.video && typeof source.video === 'object' ? source.video : {}
  const maxMediaBytes = numberOr(source.maxMediaBytes, 40 * 1024 * 1024)
  return {
    targets: Array.isArray(source.targets)
      ? source.targets.filter(target => target && typeof target === 'object')
      : [],
    maxMediaBytes: maxMediaBytes > 0 ? maxMediaBytes : 40 * 1024 * 1024,
    video: {
      ffmpegPath: String(video.ffmpegPath || 'ffmpeg'),
      ffprobePath: String(video.ffprobePath || 'ffprobe'),
      maxFrames: Math.max(0, Math.trunc(numberOr(video.maxFrames, 8))),
      frameHeight: Math.max(64, Math.trunc(numberOr(video.frameHeight, 512))),
      includeAudio: video.includeAudio !== false,
      includeFrames: video.includeFrames !== false,
    },
  }
}

/**
 * Best-effort discovery of the existing provider profile configured in
 * `llm-pi-ai` (same baseURL / apiKeyEnv / api the user already uses).  Explicit
 * `targets` in this plugin's config always win and are the only required path.
 */
function discoverProviderProfile(ctx, providerId, modelId) {
  try {
    const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined
    if (!settings || typeof settings.describe !== 'function') return undefined
    for (const descriptor of settings.describe()) {
      const value = descriptor?.value
      if (!value || typeof value !== 'object') continue
      const providers = value.providers
      if (!providers || typeof providers !== 'object') continue
      const profile = providers[providerId]
      if (!profile || typeof profile !== 'object') continue
      const models = Array.isArray(profile.models) ? profile.models : []
      const model = models.find(entry => entry && entry.id === modelId)
      return { profile, model }
    }
  } catch {
    // settings unavailable: explicit targets still work
  }
  return undefined
}

async function resolveApiKey(ctx, envName) {
  const name = typeof envName === 'string' ? envName.trim() : ''
  if (!name) return ''
  try {
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
    const resolved = await credentials?.resolve?.(name)
    if (resolved && typeof resolved.value === 'string' && resolved.value) return resolved.value
  } catch {
    // fall through to the process environment
  }
  return process.env[name] ?? ''
}

async function resolveTarget(ctx, options, config) {
  const explicit = config.targets.find(target =>
    target.provider === options.provider
    && (!target.model || target.model === options.model))
  const discovered = discoverProviderProfile(ctx, options.provider, options.model)
  if (!explicit && !discovered) return undefined

  const profile = discovered?.profile
  const modelProfile = discovered?.model
  const api = normalizeApi(explicit?.api ?? modelProfile?.api ?? profile?.api)
  if (!api) return undefined
  const baseURL = explicit?.baseURL ?? profile?.baseURL
  const endpoint = explicit?.endpoint
  if (!endpoint && !baseURL) return undefined
  const apiKeyEnv = explicit?.apiKeyEnv ?? profile?.apiKeyEnv
  const apiKey = explicit?.apiKey ?? await resolveApiKey(ctx, apiKeyEnv)
  const headers = explicit?.headers ?? profile?.headers
  return {
    provider: options.provider,
    model: options.model,
    api,
    baseURL,
    endpoint,
    apiKey,
    headers: headers && typeof headers === 'object' ? headers : undefined,
    extra: explicit?.extra && typeof explicit.extra === 'object' ? explicit.extra : undefined,
  }
}

function attributionHeaders() {
  return {
    'user-agent': `deepseek-harness (+https://github.com/deepseek-ai/deepseek-harness) dsh-media-input-bridge/${VERSION}`,
  }
}

async function* handleMediaRequest(ctx, options, target, config, mediaResolver) {
  try {
    const body = await buildRequestBody(ctx, options, target, config, mediaResolver)
    const url = endpointUrl(target.baseURL, target.endpoint, target.api)
    const headers = {
      ...attributionHeaders(),
      'content-type': 'application/json',
      accept: 'text/event-stream',
    }
    if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`
    if (target.headers) {
      for (const [name, value] of Object.entries(target.headers)) {
        if (typeof value === 'string') headers[name.toLowerCase()] = value
      }
    }

    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      throw new BridgeError(`请求失败：${error?.message ?? String(error)}`, { code: 'TRANSPORT' })
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw httpError(response.status, text)
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    if (contentType.includes('text/event-stream') && response.body) {
      if (target.api === 'chat') yield* parseChatStream(response.body)
      else yield* parseResponsesStream(response.body)
      return
    }
    const raw = await response.text()
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new BridgeError('服务端返回的不是 JSON 或 SSE：' + raw.slice(0, 300))
    }
    if (parsed?.error) throw errorFromProvider(parsed.error)
    if (target.api === 'chat') yield* emitChatJson(parsed)
    else yield* emitResponsesJson(parsed)
  } catch (error) {
    yield failureFinish(error, options.signal)
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const mediaResolver = createMediaResolver(ctx, config)
  let logger
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger(name) : undefined
  } catch {
    logger = undefined
  }
  try {
    logger?.info?.(
      '临时音视频输入桥已启用（v%s）：targets=%d，视频=%s 帧/高度 %d，ffmpeg=%s',
      VERSION,
      config.targets.length,
      String(config.video.maxFrames),
      config.video.frameHeight,
      config.video.ffmpegPath,
    )
  } catch {
    // logging is optional
  }

  ctx.on('llm/stream', async function* (options, next) {
    if (!hasMediaInput(options?.messages)) {
      yield* next()
      return
    }
    let target
    try {
      target = await resolveTarget(ctx, options, config)
    } catch (error) {
      logger?.warn?.('解析音视频 target 失败：%s', error?.message ?? String(error))
      target = undefined
    }
    if (!target) {
      yield* next()
      return
    }
    try {
      logger?.info?.('拦截 %s/%s 的音视频请求（api=%s）', options.provider, options.model, target.api)
    } catch {
      // logging is optional
    }
    yield* handleMediaRequest(ctx, options, target, config, mediaResolver)
  })
}
