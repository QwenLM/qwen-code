# Web Shell 助手回复语音朗读（TTS）设计

[English](web-shell-read-aloud.md) | [简体中文](web-shell-read-aloud.zh-CN.md)

状态：已实现（`#17770`）

## 问题背景

Qwen Code Desktop 与 Web Shell 目前已支持语音输入（听写与 Live Voice），但尚无内置语音输出能力来朗读单条助手回复。在桌面端、手机或平板上阅读长篇结构化回答时，用户需要在每条助手消息上提供一键“朗读”按钮，并提供保护隐私的本地/离线语音引擎选项，避免将敏感回复文本上传至云端 TTS 服务。

## 目标与非目标

### 目标

- 在 Desktop 与 Web Shell 聊天界面的每条助手消息底部操作栏中提供一键 **朗读 / 停止朗读** 按钮。
- 默认开启隐私优先的 **仅使用本地/离线语音** 选项（`localOnly: true`），严格限制只使用设备本地语音（`SpeechSynthesisVoice.localService === true`），在无可用本地语音时采用 fail-closed 策略，绝不静默回退到云端在线语音。
- 在 **设置 → 界面 → 语音朗读**（`builtin:read-aloud`）中提供浏览器级配置项：本地/离线语音开关、语音选择（支持按消息语言自动匹配）及语速（`0.75×`–`2×`），持久化至 `localStorage`。
- 清理 Markdown 语法并按段落/句子切分长文本，避免 Chromium 与移动端浏览器在长句朗读时静默中断。
- 保持导出 HTML 对话文档不受影响（`--mode transcript` 构建零运行时 JS 与文案增量）。

### 非目标

- 在 Web Shell 产物中内置重型客户端神经 TTS 运行时（如 ONNX/WASM 版 Piper 或 Kokoro 模型权重）。
- 在 `qwen serve` 中新增云端 TTS HTTP 接口。未来如需扩展云端或外部本地 TTS 引擎，可复用同一朗读控制器抽象层。
- 终端 CLI/TUI 音频朗读。

## 方案设计

### 架构

所有语音朗读逻辑集中于 `packages/web-shell/client/read-aloud/`：

- `speech-text.ts`：纯函数工具，负责将 Markdown 转为易听文本（`extractSpeechText`）、按段落与句子边界切分朗读片段（`splitSpeechChunks`）、依据主要非拉丁文字检测语言提示（`detectSpeechLang`），以及严格遵循 `localOnly` 约束选择语音（`selectSpeechVoice`）。
- `read-aloud-controller.ts`：基于 `useSyncExternalStore` 的单例状态控制器，负责跨分屏单活播放协调、`localStorage` 持久化（`qwen-code-web-shell-read-aloud`）、异步 `voiceschanged` 语音发现、针对 Safari/iOS 用户手势限制的同步快速路径 `speechSynthesis.speak()`，以及 `pagehide`/`beforeunload` 清理。
- `ReadAloudButton.tsx`（及 `ReadAloudButton.transcript-stub.tsx`）：渲染在 `AssistantMessage.tsx` 底部操作栏（紧邻复制 / 复制 Markdown 按钮）。在浏览器不支持 `window.speechSynthesis` 或处于导出文档模式时自动隐藏；朗读中或显示提示时保持底部栏可见。播放以消息 id 标识而非行的挂载身份，虚拟化转录卸载行时朗读继续、行重新挂载时重新附着；消息被移除、会话关闭或切换以及 `pagehide`/`beforeunload` 时才取消。
- `ReadAloudSettingsRow.tsx`：渲染在 **设置 → 界面** 下的浏览器级设置项（`builtin:read-aloud`），支持按 `tts`、`speech` 及本地化文案搜索。
- `messages.ts`（及 `messages.transcript-stub.ts`）：提供全部 5 种 Web Shell 语言（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）的本地化文案，并在 `packages/web-shell/vite.lib.config.ts` 中于导出文档模式替换为 stub。

### 设计决策与权衡

1. **优先采用浏览器/WebView 原生 Web Speech API（`window.speechSynthesis`）而非内置 WASM TTS**：可在 Desktop（Tauri WebView）、桌面浏览器及移动端浏览器开箱即用，零额外依赖、零包体积膨胀。权衡点在于音质取决于操作系统已安装的语音包。
2. **默认 `localOnly: true` 且 fail-closed**：当开启仅本地语音但设备未报告任何 `localService === true` 语音时，控制器拒绝调用 `speechSynthesis.speak()` 并展示内联状态提示引导用户安装系统语音或在设置中调整，杜绝隐私文本被静默上传至在线语音服务。
3. **代码块处理**：当存在正文叙述时跳过围栏代码块，使技术长回复更适合收听且不在多语言文本中注入硬编码英文词；若整条消息仅为代码块，则回退朗读去围栏后的代码内容。

## 约束与风险

- **浏览器 `voiceschanged` 时序**：Chromium 在 `voiceschanged` 触发前 `getVoices()` 返回空数组。控制器在语音已就绪时同步调用 `speak()`（保留 Safari/iOS 点击手势上下文），仅在列表为空时等待最多 400 ms 的 `voiceschanged` 事件。
- **导出文档包体积预算**：`ReadAloudButton.tsx` 与 `read-aloud/messages.ts` 均已在 `vite.lib.config.ts` 中注册 transcript stub，确保 `packages/web-templates` 导出 HTML 包体积不增长。

## 验证计划与验收标准

- 单元测试（`speech-text.test.ts`、`read-aloud.test.tsx`）覆盖 Markdown 清理、长文本切分、语言脚本识别、本地语音 fail-closed 过滤、多消息单活切换、消息移除/会话关闭时的取消、`voiceschanged` 异步加载、设置持久化及 transcript stub。
- `i18n.test.ts` 校验 `en`、`zh-CN`、`zh-TW`、`ru`、`ar` 五种语言的键完整性。
- `settings.test.ts` 与 `SettingsMessage.dom.test.tsx` 覆盖 `builtin:read-aloud` 的可见性与排除逻辑。
- `build-artifact.test.ts` 与 `packages/web-templates` 导出 HTML 构建验证朗读代码与文案未泄漏到导出文档包中。
- 浏览器实测验证 Web Shell 中朗读按钮与设置项的渲染及交互行为。
