# Issue draft for deepseek-ai/deepseek-harness

Title: `Feature request: native audio/video input (content blocks, model modalities, adapter/provider support)`

> Paste the Markdown below into a new issue on
> https://github.com/deepseek-ai/deepseek-harness/issues

---

## Summary

DSH 0.3.0-rc.1 accepts file uploads, but audio and video files are never sent to a model as media. They stay `file` blocks in the session log and request assembly projects every `file` block to a read-only path-handle text block for every provider. As a result, models that genuinely support audio input (e.g. GPT-6.3 Astra, Gemma 4 12B/E2B/E4B) cannot use that capability in DSH.

Please add first-class **audio and video input** support to DSH: content blocks, durable attachments, model capability declarations, composer UI, adapter serialization, and compaction/token-meter handling.

## Reproduction / current behaviour (0.3.0-rc.1)

1. Configure an OpenAI-compatible provider/model that accepts audio, e.g. a `llm-pi-ai` row for `gpt-6.3-astra` (Responses API) or a local Gemma 4 12B through LM Studio/llama.cpp.
2. Upload an `.mp3`/`.wav` in the Web composer and send a prompt asking about the recording.
3. Inspect the provider request (or a local proxy): the uploaded audio does not appear as an audio part; the model only receives a text like
   `[File "<name>" (<n> bytes, sha256:...): verbatim read-only copy saved at <path>. Read that path with your file tools when its contents are needed; ...]`
   and has to run tools on the binary file. Many providers/models cannot decode it that way at all.

Code evidence in this checkout:

- `ModelModalityMap` only defines `text` and `image` — `packages/llm/llm/src/types.ts:238-244`.
- `ContentBlockMap` has no audio/video blocks — `packages/llm/llm/src/types.ts:144-152`.
- Every `file` block is unconditionally projected to handle text at the final adapter boundary — `packages/llm/llm/src/index.ts:1095-1099`, `packages/llm/llm/src/content.ts:146-188`.
- The pi-ai adapter's user-content conversion only handles `text` and `image` and silently drops other merge-extensible blocks — `packages/llm/llm-pi-ai/src/context.ts:67-97`.
- The pi-ai config modality vocabulary accepts only `text`/`image`; writing `input: ['audio']` is rejected today (see `packages/llm/llm-pi-ai/tests/config.spec.ts:62-63` and `packages/llm/llm/tests/...` modality checks).
- The only audio-related shipped feature is the experimental voice-input bundle, which records a microphone and sends the **transcript as text**; the recording itself never enters a model request (`docs/subsystems/voice-input.zh.md:19`). Read-aloud is output only.

## Expected behaviour (proposal)

1. **Vocabulary / capability**
   - Add `'audio'` and `'video'` to `ModelModalityMap` (and a matching `AudioBlock` / `VideoBlock` to `ContentBlockMap`), gated by adapter, UI, compaction and durable replay support.
   - Allow `input: [text, image, audio, video]` in `llm-pi-ai` (and other adapters as available); do not reject providers/models that declare audio/video.
2. **Attachments / UI**
   - Accept audio (at least mp3, wav, m4a, ogg, webm) and video (mp4/mov/webm/mkv, or a documented subset) in the composer, with previews/chips and size limits.
   - Store durable audio/video attachments (media type, bytes, duration/dimensions when cheaply known) and keep them through session history, fork/resume and export.
   - Gate/cue uploads by the selected model's declared modalities; give a clear error instead of silently degrading to a path handle when the model does not accept the modality.
3. **Adapter serialization**
   - Responses API: audio as `{ "type": "input_audio", "audio_url": "data:audio/...;base64,..." }` (or a files `file_id` when supported); images already use `input_image`.
   - Chat Completions: `{ "type": "input_audio", "input_audio": { "data": "<base64>", "format": "wav|mp3" } }` when the route supports it.
   - Video: native provider mechanisms where available (e.g. OpenAI GPT-6.3 `video_read` tool with an uploaded video file reference, Gemini inline video); otherwise document a configurable frame+audio fallback rather than pretending it is native video.
   - Keep the existing `file`/path-handle projection for ordinary documents, and keep a fallback path for models without audio/video input.
4. **History / compaction / metering**
   - Deterministic replay and token estimates for media blocks; define compaction/offload policy for old images/audio/video (analogous to `compaction-image-offload`) so long sessions do not re-send base64 media forever.
   - Provider-specific size limits (inline base64 vs Files API) with clear errors.

## Why not just upload a file and let the model use tools?

That works only for text/code documents (and requires a capable tool). A model that supports audio natively (e.g. GPT-6.3 Astra, Gemma 4 12B) loses its acoustics when it only receives a path handle, and a tool cannot make an audio-only model hear a binary MIDI/recording properly. Audio is also not a transcript: tone, timing, music and speaker emotion are lost by ASR.

## Notes / provider quirks found while testing 0.3.0-rc.1

- DMXAPI's `/v1/chat/completions` bridge for `gpt-6.3-astra` rejects chat-style audio with `400 Missing required parameter: 'input[0].content[1].audio_url'`; the same request via `/v1/responses` with `input_audio.audio_url` succeeds. A native implementation should at least let users select/route Responses for GPT-6 models rather than relying on chat bridge quirks.
- Gemma 4 audio is only on E2B/E4B/12B models; 26B-A4B and 31B have no audio encoder. Capability declarations per exact model (not per provider) are important.
- Because requests with media must be handled before DSH's `projectFilesToText`, an external workaround has to bypass the normal adapter path for those turns (losing pi-ai image budget/replay handling). Native support at the request-assembly/content-block layer would avoid that.

## Temporary workaround

I built a temporary community plugin for 0.3.0-rc.1 to use audio/video now (it intercepts `llm/stream` and re-sends media-bearing turns through an OpenAI-compatible endpoint; video is frames+audio via ffmpeg):
https://github.com/NaughtDZ/dsh-media-input-bridge

It is explicitly a stopgap; the README says to uninstall it once DSH supports audio/video natively. I would be happy to test a native implementation or help with protocol details.

## Environment

- DSH 0.3.0-rc.1 (`@deepseek-ai/dsh`), Windows 11, Web profile, Node 26
- Providers: DMXAPI `gpt-6.3-astra` (Responses/Chat Completions via `llm-pi-ai`), LM Studio `gemma4-12b` (OpenAI-completions)
