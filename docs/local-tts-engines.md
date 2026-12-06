# 本地朗读引擎（VoiceStudio / audio.cpp）

本仓库在原有 winSapi / Edge / 云端 TTS 之外，新增两个**完全离线**的朗读引擎，用于接入本机自建的语音克隆服务。

| 引擎 ID | 名称 | 默认地址 | 说明 |
|---|---|---|---|
| `voiceStudio` | VoiceStudio | `http://127.0.0.1:3900` | 走 VoiceStudio 的 OpenAI 兼容接口，音色为在 VoiceStudio 里克隆/设计的音色 |
| `audiocpp` | 本地模型库 | `http://127.0.0.1:18999` | 走 audio.cpp 服务，一个进程按需加载多个 GGUF TTS 模型 |

两个引擎仅在 Windows 下出现在设置页（需要本机可执行文件）。

## 一、VoiceStudio

1. 安装 VoiceStudio，在其中克隆一个音色（参考音频 + 参考文本要对应）。
2. 保持 VoiceStudio 运行，或把程序路径填进设置：
   - 设置 → 语音朗读 → 服务商选 **VoiceStudio**
   - 无需 API 密钥；音色下拉会自动列出 VoiceStudio 的全部音色
3. 配置项（`VoiceReadEngineConfig`）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `voiceStudioBaseUrl` | `http://127.0.0.1:3900` | 服务地址 |
| `voiceStudioAppPath` | `C:\Program Files\VoiceStudio\VoiceStudio.exe` | 未在线时用于自动拉起 |

合成走 `POST /v1/audio/speech`（`response_format: "wav"`），长文本按句末标点切段后串行合成、WAV 拼接。

> VoiceStudio 改名音色后，彩读无需重启：音色列表每次进入设置页都会重新拉取。

## 二、audio.cpp

1. 准备 `audiocpp_server` 可执行文件和 GGUF 模型（每台机器路径不同）。
2. 首次在设置里选「本地模型库」并点连接测试时，会在 `%APPDATA%\colortxt\audiocpp-tts.json` 生成配置模板，按下面填写：

```json
{
  "engineExe": "D:\\models\\audiocpp_server.exe",
  "baseUrl": "http://127.0.0.1:18999",
  "port": 18999,
  "models": [
    {
      "id": "qwen3-tts-0.6b",
      "family": "qwen3_tts",
      "label": "Qwen3-TTS 0.6B",
      "path": "D:\\models\\qwen3_tts_0.6b_q8.gguf",
      "size": "0.6B"
    }
  ],
  "voiceRef": "",
  "referenceText": "",
  "defaultModel": "",
  "ffmpegPath": ""
}
```

| 字段 | 说明 |
|---|---|
| `engineExe` | `audiocpp_server` 路径；服务未在线时自动拉起 |
| `models[].family` | audio.cpp 的模型族标识 |
| `models[].path` | GGUF 文件绝对路径 |
| `voiceRef` | 参考音频路径（音色克隆），留空用模型默认音色 |
| `referenceText` | 参考音频对应的文本，可提高克隆相似度 |
| `ffmpegPath` | 可选；用于按语速做 `atempo`（无 ffmpeg 时忽略语速微调） |

服务启动时会据此生成 `audiocpp-engine.json` 并传给 `audiocpp_server --config`。

也可用 `VoiceReadEngineConfig.audiocppConfigPath` 指向别的配置文件。

## 三、构建与分发

```bash
npm install
npm run build     # electron-vite build + electron-builder
```

换机器时需要准备的只有：

1. VoiceStudio 或 audio.cpp 服务本身；
2. `audiocpp-tts.json`（若用 audio.cpp）里的**路径**改成新机器上的实际路径；
3. 音色 id（VoiceStudio 会自动列出，无需手填）。

## 四、实现位置

| 文件 | 作用 |
|---|---|
| `src/main/voiceRead/providers/voiceStudioProvider.ts` | VoiceStudio 合成 / 音色 / 健康检查 |
| `src/main/voiceRead/providers/audiocppProvider.ts` | audio.cpp 合成 / 模型列表 / 健康检查 |
| `src/main/voiceRead/providerRegistry.ts` | 注册到 PROVIDERS |
| `src/shared/voiceReadEngines.ts` | 引擎 id、元数据、平台可用性 |
| `src/shared/voiceReadEngineDefaults.ts` | **默认音色条目（新增引擎必须在此登记，否则引擎表初始化会抛错白屏）** |
| `src/shared/voiceReadEngineConfig.ts` | 地址 / 路径配置字段 |
| `src/renderer/src/services/voiceRead/localVoiceCatalog.ts` | 本地引擎音色目录（按引擎分别缓存） |
| `src/renderer/src/utils/voiceReadVoiceGroups.ts` | 音色下拉、默认音色、显示名 |
| `src/renderer/src/components/SettingsVoiceReadPanel.vue` | 设置页提示与目录拉取 |

> 重要：往 `ENGINE_LIST_BASE` 增加引擎时，必须同时往 `VOICE_READ_ENGINE_DEFAULTS` 添加同 id 的条目。`ENGINE_LIST` 初始化会对每个引擎读取默认音色，缺条目会在模块顶层抛 `Cannot read properties of undefined`，导致整个渲染层白屏。
