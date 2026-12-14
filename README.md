# dsh-media-input-bridge

> **TEMPORARY COMPATIBILITY ONLY — UNINSTALL ONCE DSH SUPPORTS AUDIO/VIDEO INPUT NATIVELY.**
>
> This is a stopgap plugin for **DeepSeek Harness 0.3.0-rc.1**, not an official DSH extension. It intercepts DSH's `llm/stream` waterfall and sends media-bearing turns directly to an OpenAI-compatible endpoint. Future DSH releases may change the internals it relies on; when DSH adds native audio/video input, disable or remove this plugin and switch to the native feature.

## What it does

DSH 0.3.0-rc.1 only declares `text` and `image` input modalities. A file uploaded in the composer is stored as a durable `file` attachment and projected by the core to a path-handle text block for every provider, so audio/video never reaches the model as media. This plugin closes that gap temporarily:

- It listens to `llm/stream` and takes over a request **only when** the request contains a `file` block whose name has an audio/video extension **and** `provider`/`model` matches a configured target. All other requests pass through to the normal DSH adapter unchanged.
- For an intercepted turn it converts the complete request (text, images, uploaded text files, tools, tool history) to an OpenAI-compatible body:
  - **audio** — Responses: `{ "type": "input_audio", "audio_url": "data:audio/...;base64,..." }`; Chat Completions: `{ "type": "input_audio", "input_audio": { "data": "...", "format": "wav|mp3" } }`;
  - **video** — converted with `ffmpeg` into evenly sampled JPEG frames plus the audio track (WAV), then sent as images + audio. This is an approximation, **not native video input**;
  - **images / text / tools** — converted in the same request so the whole turn still leaves in one call.
- It keeps the model selection you already use, does not modify DSH core files, and does not store API keys.

## Install

Use DSH's plugin manager (recommended): open **Plugins** → **Add plugin** and choose this directory, or from a coding session call `plugin_manager` with `action: install_bundle` and the absolute path of this checked-out directory. Enable the bundle if it is not enabled automatically.

Manual alternative (not recommended; `plugin_manager` handles profile dependencies):

```sh
cd ~/.dsh/profiles/web
pnpm add /path/to/dsh-media-input-bridge
# then add "dsh-media-input-bridge" to dsh.profile.bundles in package.json
```

The bundle inserts one `media-input-bridge` row from `cordis.patch.yml`.

## Configure

Edit `cordis.patch.yml` (or override the row's `config` in your profile patch) so `targets` matches the **provider route id and model id** already configured in `llm-pi-ai`:

```yaml
- insert:
    - id: media-input-bridge
      name: dsh-media-input-bridge
      config:
        targets:
          - provider: dmx
            model: gpt-6.3-astra
            api: responses
            baseURL: https://www.dmxapi.cn/v1
            apiKeyEnv: DMX_API_KEY
          - provider: lmstudio
            model: gemma4-12b-qat-uncensored-hauhaucs-balanced@q4_k_m
            api: chat
            baseURL: http://127.0.0.1:1234/v1
            apiKeyEnv: LMSTUDIO_API_KEY
        video:
          maxFrames: 8
          frameHeight: 512
          includeAudio: true
          includeFrames: true
        maxMediaBytes: 41943040
```

The shipped example targets match the author's setup and are safe to edit.

- `provider` / `model` — must match the DSH model picker; omitting `model` matches every model on that provider.
- `api` — `responses` (`/responses`) or `chat` (`/chat/completions`). If omitted, the plugin tries to read `baseURL`, `api`, and `apiKeyEnv` from the existing `llm-pi-ai` provider profile in DSH settings. For DMXAPI's GPT series set `api: responses` explicitly (its Chat Completions bridge does not translate audio parts correctly).
- `baseURL` / `endpoint` / `apiKeyEnv` / `apiKey` / `headers` / `extra` — optional overrides. `apiKeyEnv` is resolved through DSH's credential service (falling back to the process environment); never commit real keys.
- `video.ffmpegPath` / `video.ffprobePath` — defaults `ffmpeg` / `ffprobe` on `PATH`.
- `video.maxFrames` (default 8), `video.frameHeight` (512), `video.includeAudio`, `video.includeFrames`.
- `maxMediaBytes` (default 40 MiB before base64 expansion). OpenAI Responses inline data URLs are capped around 50 MiB by the provider; trim/compress larger files first.

## Use

1. Select a model whose `provider`/`model` matches a configured target (for example `dmx/gpt-6.3-astra`).
2. Attach `.mp3` / `.wav` / `.m4a` / `.ogg` / `.webm` audio, or `.mp4` / `.m4v` / `.mov` / `.webm` / `.mkv` / `.avi` video with the normal composer upload, then send.
3. The plugin intercepts the turn and streams the provider's answer back through the normal DSH stream protocol (including function calls and usage).

Supported audio: `mp3`, `wav`, `m4a`, `ogg`, `webm` for Responses; only `wav`/`mp3` for Chat Completions. Video is always `ffmpeg` frames + audio. Images remain DSH-native `png`/`jpeg`/`webp`/`gif`.

Notes:

- Configured model support matters more than this plugin: e.g. Gemma 4 **26B-A4B and 31B have no audio encoder**; only 12B/E2B/E4B do. If the endpoint/model rejects a modality you get the provider's error.
- DSH rejects `input: [..., 'audio']` in `llm-pi-ai` config on 0.3.0-rc.1. You do **not** need to change that config for this plugin; the model can keep declaring `text`/`image` and the plugin still intercepts uploaded files before DSH's projection.

## Known limitations

- Only OpenAI-compatible endpoints (Responses / Chat Completions). No Anthropic/Gemini native protocols, Files API / `file_id` upload, or provider-native video API.
- Video is a **frames + audio approximation**, not real video understanding. Frame count/height affect quality and cost.
- For an intercepted turn the plugin builds the wire request itself, bypassing the pi-ai adapter's image budget/offload, replay state and reasoning replay. Reasoning blocks are not replayed in later history; images inside tool results degrade to text placeholders (`[image name]`).
- Media in history is re-sent on every turn (base64). The in-memory conversion cache is bounded to 24 attachments. Expect higher context usage and cost.
- Images are read from the durable attachment store with `readImage`; audio/video files are read with `readFileStream` and never leave the host except as the base64 body to the configured provider.
- This plugin depends on DSH 0.3.0-rc.1 internals (`llm/stream`, `file` blocks with `.name`, settings/credential lookup). Newer DSH releases may break it; check for a native feature first.

## Uninstall

**Do this as soon as DSH natively supports audio/video input.**

- In DSH's plugin manager disable or remove **Media input bridge (temporary)** / `dsh-media-input-bridge` (or call `plugin_manager` with `action: remove_bundle`).
- Manual: remove `dsh-media-input-bridge` from `dsh.profile.bundles` and `pnpm remove dsh-media-input-bridge` in the profile directory.

The plugin writes no user data and stores no secrets; removing it leaves only your own DSH uploads/attachments.

## Development

```sh
node --test test/
```

Requires Node >= 22. The ffmpeg test is skipped automatically when `ffmpeg`/`ffprobe` are unavailable. Tests cover request conversion, both SSE parsers, tool-call streaming, ffmpeg extraction, and the `llm/stream` intercept/pass-through path.

Source layout: `index.js` (plugin entry), `lib/convert.js` (DSH messages → provider body), `lib/media.js` (attachments + ffmpeg), `lib/stream.js` (SSE/JSON → DSH `StreamChunk`).

Upstream feature request draft: [`docs/ISSUE-dsh-native-media-input.md`](docs/ISSUE-dsh-native-media-input.md).

License: MIT.
