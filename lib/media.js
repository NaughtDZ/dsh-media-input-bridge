/**
 * Reading durable DSH attachments and turning uploaded audio/video files into
 * provider-ready base64 payloads.  Video is approximated with ffmpeg: evenly
 * sampled JPEG frames plus its audio track.  Nothing here imports a DSH
 * package, so the module is trivially unit-testable with plain Node.
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'

export const AUDIO_FORMATS = new Map([
  ['mp3', { mime: 'audio/mpeg', format: 'mp3' }],
  ['wav', { mime: 'audio/wav', format: 'wav' }],
  ['m4a', { mime: 'audio/mp4', format: 'm4a' }],
  ['ogg', { mime: 'audio/ogg', format: 'ogg' }],
  ['webm', { mime: 'audio/webm', format: 'webm' }],
])

export const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi'])

export function extensionOf(name) {
  return extname(String(name ?? '')).toLowerCase().replace(/^\./, '')
}

export function isAudioName(name) {
  return AUDIO_FORMATS.has(extensionOf(name))
}

export function isVideoName(name) {
  return VIDEO_EXTENSIONS.has(extensionOf(name))
}

export function fileHandleText(ref, readonlyPath) {
  const digest = String(ref.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8)
  const identity = `File ${JSON.stringify(ref.name)} (${ref.bytes} bytes, sha256:${digest})`
  if (readonlyPath === undefined) {
    return `[${identity} was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.]`
  }
  return `[${identity}: verbatim read-only copy saved at ${JSON.stringify(readonlyPath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]`
}

export function resolveFileReadPath(ctx, ref) {
  try {
    const hostPath = ctx.attachments?.fileHostPath?.(ref)
    if (!hostPath) return undefined
    const fs = typeof ctx.get === 'function' ? ctx.get('fs') : undefined
    if (fs && typeof fs.processPathFromHostPath === 'function') {
      return fs.processPathFromHostPath(hostPath)
    }
    return hostPath
  } catch {
    return undefined
  }
}

async function readAttachmentBytes(attachments, ref, signal) {
  if (!attachments || typeof attachments.readFileStream !== 'function') {
    throw new Error('当前 DSH 附件服务不支持读取原始文件（readFileStream 缺失）。')
  }
  const chunks = []
  let total = 0
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    const buffer = Buffer.from(chunk)
    total += buffer.length
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, total)
}

function runCapture(command, args, { signal, maxBytes }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    const stdout = []
    const stderr = []
    let outBytes = 0
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    const onAbort = () => {
      try { child.kill() } catch { /* ignore */ }
      finish(reject, signal.reason ?? new Error('已取消'))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length
      if (maxBytes && outBytes > maxBytes) {
        try { child.kill() } catch { /* ignore */ }
        finish(reject, new Error(`${command} 输出超过 ${maxBytes} 字节上限`))
        return
      }
      stdout.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.reduce((sum, part) => sum + part.length, 0) < 64 * 1024) stderr.push(chunk)
    })
    child.on('error', (error) => {
      if (error?.code === 'ENOENT') {
        finish(reject, new Error(`找不到可执行文件 ${command}；请安装 ffmpeg/ffprobe，或在配置里设置 video.ffmpegPath / video.ffprobePath。`))
      } else {
        finish(reject, error)
      }
    })
    child.on('close', (code) => {
      if (code === 0) {
        finish(resolve, Buffer.concat(stdout))
      } else {
        const message = Buffer.concat(stderr).toString('utf8').trim()
        finish(reject, new Error(`${command} 退出码 ${code}${message ? '：' + message.slice(0, 800) : ''}`))
      }
    })
  })
}

async function probeDuration(ffprobePath, input, signal) {
  try {
    const out = await runCapture(
      ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', input],
      { signal, maxBytes: 1024 * 1024 },
    )
    const value = Number.parseFloat(out.toString('utf8').trim().split(/\r?\n/).pop() ?? '')
    return Number.isFinite(value) && value > 0 ? value : Number.NaN
  } catch (error) {
    if (signal?.aborted) throw error
    return Number.NaN
  }
}

async function probeHasAudio(ffprobePath, input, signal) {
  try {
    const out = await runCapture(
      ffprobePath,
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', input],
      { signal, maxBytes: 1024 * 1024 },
    )
    return out.toString('utf8').toLowerCase().includes('audio')
  } catch (error) {
    if (signal?.aborted) throw error
    return false
  }
}

async function transcodeVideo(bytes, name, videoConfig, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-media-bridge-'))
  try {
    const input = join(dir, 'input.' + (extensionOf(name) || 'mp4'))
    await writeFile(input, bytes)
    const frames = []
    if (videoConfig.includeFrames !== false && videoConfig.maxFrames > 0) {
      const duration = await probeDuration(videoConfig.ffprobePath, input, signal)
      const count = Number.isFinite(duration)
        ? Math.max(1, Math.min(videoConfig.maxFrames, Math.ceil(duration)))
        : videoConfig.maxFrames
      const times = Number.isFinite(duration)
        ? Array.from({ length: count }, (_, index) => ((index + 0.5) * duration) / count)
        : Array.from({ length: count }, (_, index) => index)
      for (const time of times) {
        try {
          const frame = await runCapture(
            videoConfig.ffmpegPath,
            [
              '-v', 'error', '-nostdin', '-ss', time.toFixed(3), '-i', input,
              '-frames:v', '1', '-an', '-vf', `scale=-2:${videoConfig.frameHeight}`,
              '-q:v', '3', '-f', 'image2', '-vcodec', 'mjpeg', 'pipe:1',
            ],
            { signal, maxBytes: 20 * 1024 * 1024 },
          )
          if (frame.length > 0) {
            frames.push({ mime: 'image/jpeg', base64: frame.toString('base64') })
          }
        } catch (error) {
          if (signal?.aborted) throw error
          // A timestamp past the end of a container can fail; skip that frame.
        }
      }
    }

    let audio = null
    if (videoConfig.includeAudio !== false) {
      if (await probeHasAudio(videoConfig.ffprobePath, input, signal)) {
        const wavPath = join(dir, 'audio.wav')
        await runCapture(
          videoConfig.ffmpegPath,
          [
            '-v', 'error', '-nostdin', '-y', '-i', input,
            '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
          ],
          { signal, maxBytes: 8 * 1024 * 1024 },
        )
        const wav = await readFile(wavPath)
        if (wav.length > 0) {
          audio = {
            mime: 'audio/wav',
            format: 'wav',
            base64: wav.toString('base64'),
            bytes: wav.length,
          }
        }
      }
    }

    if (frames.length === 0 && audio === null) {
      throw new Error('ffmpeg 未能从视频提取关键帧或音频。')
    }
    return { frames, audio }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * A per-plugin media resolver.  Raw conversions are cached by attachment id so
 * later turns of the same conversation do not re-run ffmpeg for old videos.
 */
export function createMediaResolver(ctx, config) {
  const cache = new Map()
  const maxCacheEntries = 24

  function remember(key, value) {
    if (cache.size >= maxCacheEntries) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
  }

  async function readAudio(ref, signal) {
    const key = `audio:${ref.attachmentId}`
    if (cache.has(key)) return cache.get(key)
    const extension = extensionOf(ref.name)
    const format = AUDIO_FORMATS.get(extension)
    if (!format) {
      throw new Error(
        `不支持的音频格式 ".${extension}"（支持：${[...AUDIO_FORMATS.keys()].join('、')}）。`,
      )
    }
    const bytes = await readAttachmentBytes(ctx.attachments, ref, signal)
    if (bytes.length > config.maxMediaBytes) {
      throw new Error(
        `音频 "${ref.name}" 有 ${(bytes.length / 1048576).toFixed(1)} MB，超过配置上限 `
        + `${(config.maxMediaBytes / 1048576).toFixed(1)} MB；请先裁剪或压缩。`,
      )
    }
    const value = {
      ...format,
      base64: bytes.toString('base64'),
      bytes: bytes.length,
    }
    remember(key, value)
    return value
  }

  async function readVideo(ref, signal) {
    const key = `video:${ref.attachmentId}`
    if (cache.has(key)) return cache.get(key)
    const bytes = await readAttachmentBytes(ctx.attachments, ref, signal)
    if (bytes.length > config.maxMediaBytes) {
      throw new Error(
        `视频 "${ref.name}" 有 ${(bytes.length / 1048576).toFixed(1)} MB，超过配置上限 `
        + `${(config.maxMediaBytes / 1048576).toFixed(1)} MB；请先裁剪或压缩。`,
      )
    }
    const value = await transcodeVideo(bytes, ref.name, config.video, signal)
    remember(key, value)
    return value
  }

  return { readAudio, readVideo }
}
