# dsh-media-input-bridge（音视频输入桥）

> **⚠️ 仅限暂时兼容便利。DSH 原生支持音频/视频输入后，请立即停用并卸载本插件。**
>
> 这是面向 **DeepSeek Harness 0.3.0-rc.1** 的社区绕行插件，不是 DSH 正式扩展。它拦截 `llm/stream`，直接把带媒体的请求改发到 OpenAI 兼容端点；DSH 升级后内部接口可能变化。等上游支持音视频输入后，请改用原生功能并卸载本插件。

## 做什么

DSH 0.3.0-rc.1 只声明 `text` / `image` 两种输入模态。输入框上传的文件会存成持久化的 `file` 附件，而核心在请求组装时对所有 provider 都把它投影为“文件路径句柄”文本；音频/视频不会作为媒体到达模型。本插件临时补上这一步：

- 监听 `llm/stream`，**仅当**请求中含音频/视频扩展名的 `file` 块且 `provider`/`model` 命中配置的 target 时接管整个请求；其他请求原样交给 DSH 原生适配器。
- 接管的那一轮会把完整请求（文本、图片、普通文本附件、工具、工具历史）转换为 OpenAI 兼容格式：
  - **音频**：Responses 用 `{ "type": "input_audio", "audio_url": "data:audio/...;base64,..." }`；Chat Completions 用 `{ "type": "input_audio", "input_audio": { "data": "...", "format": "wav|mp3" } }`；
  - **视频**：用 `ffmpeg` 均匀抽取 JPEG 关键帧并抽取音轨（WAV），按多张图片 + 一段音频发送。这是近似方案，**不是原生视频输入**；
  - **图片/文本/工具**：一并转换，保证整轮只走一次 provider 调用。
- 不修改 DSH 核心、不改变你现有的模型选择、不保存 API 密钥。

## 安装

推荐用 DSH 的插件管理器：**插件（Plugins）→ 添加插件**，选择本目录；或在会话里调用 `plugin_manager` 的 `action: install_bundle`，`target` 填本目录的绝对路径，然后确认启用了该 Bundle。

手动方式（不推荐，`plugin_manager` 会处理 profile 依赖）：

```sh
cd ~/.dsh/profiles/web
pnpm add /path/to/dsh-media-input-bridge
# 然后在 package.json 的 dsh.profile.bundles 里加入 "dsh-media-input-bridge"
```

Bundle 会通过 `cordis.patch.yml` 插入一条 `media-input-bridge` 插件行。

## 配置

修改 `cordis.patch.yml`（或在 profile patch 里覆盖该行的 `config`），让 `targets` 与你在 `llm-pi-ai` 里已配置的 **provider 路由 id 和模型 id** 一致：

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

仓库自带示例 targets 对应作者环境，可直接改。

- `provider` / `model`：必须与 DSH 模型选择器里的名字一致；省略 `model` 表示匹配该 provider 下所有模型。
- `api`：`responses`（`/responses`）或 `chat`（`/chat/completions`）。省略时插件会尝试从 DSH 设置里的 `llm-pi-ai` provider 配置读取 `baseURL`、`api`、`apiKeyEnv`。DMXAPI 的 GPT 系列建议显式写 `api: responses`（它的 Chat Completions 桥不会正确转换音频字段）。
- `baseURL` / `endpoint` / `apiKeyEnv` / `apiKey` / `headers` / `extra`：可选覆盖。`apiKeyEnv` 通过 DSH 凭据服务解析（找不到再读进程环境变量），真实 key 不要写进仓库。
- `video.ffmpegPath` / `video.ffprobePath`：默认使用 `PATH` 里的 `ffmpeg` / `ffprobe`。
- `video.maxFrames`（默认 8）、`video.frameHeight`（512）、`video.includeAudio`、`video.includeFrames`。
- `maxMediaBytes`：默认 40 MiB（base64 膨胀前）。OpenAI Responses 的 inline data URL 上限约 50 MiB（不同中转可能更小），大文件请先裁剪/压缩。

## 使用

1. 选择 `provider`/`model` 命中 targets 的模型（例如 `dmx/gpt-6.3-astra`）。
2. 照常在输入框上传 `.mp3` / `.wav` / `.m4a` / `.ogg` / `.webm` 音频，或 `.mp4` / `.m4v` / `.mov` / `.webm` / `.mkv` / `.avi` 视频，然后发送。
3. 插件会接管这一轮，并把 provider 的回答按 DSH 流协议返回（包含工具调用与 usage）。

音频支持：Responses 可用 `mp3`、`wav`、`m4a`、`ogg`、`webm`；Chat Completions 仅 `wav`/`mp3`。视频一律通过 `ffmpeg` 抽帧 + 抽音轨。图片保持 DSH 原生的 `png`/`jpeg`/`webp`/`gif`。

注意：

- 是否真的能收要看模型自身。比如 Gemma 4 的 **26B-A4B 和 31B 没有音频编码器**，只有 12B/E2B/E4B 有；端点/模型不支持某模态时会返回 provider 的报错。
- DSH 0.3.0-rc.1 会拒绝在 `llm-pi-ai` 配置里写 `input: [..., 'audio']`。使用本插件**不需要**改那个配置；模型仍可声明 `text`/`image`，插件会在 DSH 投影前拦截上传的文件。

## 已知限制

- 只支持 OpenAI 兼容端点（Responses / Chat Completions）；不支持 Anthropic/Gemini 原生协议、Files API / `file_id` 上传、provider 原生视频接口。
- 视频是**关键帧 + 音轨的近似**，不是真正的视频理解；帧数和高度影响效果与费用。
- 被接管的这一轮由插件自己构造请求，绕过了 pi-ai 适配器的图片预算/卸载、重放状态、思考重放等逻辑：后续历史不会重放 reasoning 块；工具结果里的图片会退化为文本占位（`[image 名称]`）。
- 历史中的媒体每轮都会随请求重发（base64）；内存转换缓存最多 24 个附件。上下文占用与费用会增加。
- 图片通过 `readImage` 从持久化附件库读取；音频/视频通过 `readFileStream` 读取，除了发给已配置的 provider 的 base64 请求体之外不会离开本机。
- 插件依赖 DSH 0.3.0-rc.1 的内部接口（`llm/stream`、带 `.name` 的 `file` 块、设置/凭据查询）；新版 DSH 可能失效，请优先检查是否已原生支持。

## 卸载

**一旦 DSH 原生支持音频/视频输入，请立刻卸载。**

- 在 DSH 插件管理页停用或移除 **音视频输入桥（临时兼容）** / `dsh-media-input-bridge`（或调用 `plugin_manager` 的 `action: remove_bundle`）。
- 手动：从 `dsh.profile.bundles` 删掉 `dsh-media-input-bridge`，并在 profile 目录执行 `pnpm remove dsh-media-input-bridge`。

插件不写用户数据、不存密钥；卸载后只会留下你自己的 DSH 上传/附件。

## 开发与测试

```sh
node --test test/
```

需要 Node >= 22；系统没有 `ffmpeg`/`ffprobe` 时，抽帧测试自动跳过。测试覆盖请求转换、两种 SSE 解析、工具调用流式输出、ffmpeg 抽帧，以及 `llm/stream` 拦截/放行。

代码结构：`index.js`（插件入口）、`lib/convert.js`（DSH 消息 → provider 请求体）、`lib/media.js`（附件读取 + ffmpeg）、`lib/stream.js`（SSE/JSON → DSH `StreamChunk`）。

给上游的原生支持 issue 草稿：[`docs/ISSUE-dsh-native-media-input.md`](docs/ISSUE-dsh-native-media-input.md)。

协议：MIT。
