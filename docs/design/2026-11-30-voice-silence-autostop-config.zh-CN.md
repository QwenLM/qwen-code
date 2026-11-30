# 可配置的语音静音自动停止

[English](2026-11-30-voice-silence-autostop-config.md) | [简体中文](2026-11-30-voice-silence-autostop-config.zh-CN.md)

状态：已在本 PR 中实现。

## 问题

点按（tap）模式的语音听写会在持续静音后停止录音并提交提示词。静音判断是硬编码的：原生采集插件在振幅低于 int16 满幅 `0.03` 时不计为语音，并在持续 `2.0` 秒后触发停止（`packages/audio-capture/native/audio_capture.cc`）；SoX 回退实现通过 `silence` 效果参数镜像了相同的数值。两个值都是常量，用户无法调整或禁用。

真实录音表明该阈值对普通麦克风校准不当：回放听起来完全正常的语音，按帧测得的平均振幅可能低于 `0.03`，于是连续语音被归类为静音，录音在句子中间停止并提交被截断的提示词（[#18330](https://github.com/QwenLM/qwen-code/issues/18330)）。只调大时长无法解决这一变体——低于阈值的语音在任何时长下都是"静音"——因此阈值本身必须可调。

## 现状

- `packages/audio-capture/native/audio_capture.cc`：常量 `kSilenceThreshold` 与 `kSilenceDurationSecs`，JS 侧只读。
- `packages/cli/src/ui/voice/native-audio-recorder.ts`：每 200 ms 轮询 `backend.silenceDetected()`。
- `packages/cli/src/ui/voice/sox-recorder.ts`：固定的 `silence 1 0.1 3% 1 2.0 3%` 效果参数。
- `packages/cli/src/ui/hooks/use-voice-input.ts`：tap 模式启用 `silenceDetection` 并附带固定的 `onAutoStop`；hold 模式从不启用。
- 设置项目前只有 `general.voice.{enabled,mode,language,keytermsFile,refineTranscript}`。

## 目标

1. 静音自动停止时长可配置，`0` 作为总开关，完全禁用自动停止。
2. 静音振幅阈值可配置，使正常语音低于默认阈值的用户不再被中途截断。
3. 未设置新配置时行为与现在完全一致：默认 `2` 秒、振幅 `0.03`，原生与 SoX 两个后端相同。

## 范围边界

- 仅限 tap 模式。hold 模式从不自动停止，保持不变。
- Web Shell / 守护进程语音面不受影响：它不使用终端的静音检测路径。
- 不改动波形显示、按键绑定、状态文案或 `/voice` 命令。

## 提议方案

在现有 `general.voice` 对象下新增两个设置，遵循既有 schema 约定（`type`/`label`/`category`/`requiresRestart`/`default`/`minimum`/`maximum`/`description`/`showInDialog: false`）：

- `general.voice.silenceStopSeconds`（number，默认 `2`，范围 0–60）：tap 模式下持续静音多少秒后停止并提交。`0` 禁用自动停止（再点一次结束）。
- `general.voice.silenceThreshold`（number，默认 `0.03`，范围 0.001–1）：低于该满幅比例的输入计为静音，沿用 SoX `silence` 的百分比约定。

数据通路：

1. `packages/cli/src/services/voice-settings.ts`：`readVoiceSilenceStopSeconds` 与 `readVoiceSilenceThreshold` 在此边界校验用户输入，越界或非数值返回 `undefined`，含义为"使用录制器默认值"。
2. `packages/cli/src/ui/hooks/use-prompt-voice-input.ts` 读取两者并传给 `useVoiceInput`。
3. `packages/cli/src/ui/hooks/use-voice-input.ts` 通过 `VoiceRecorderStartOptions`（`silenceStopSeconds`、`silenceThreshold`）转发；tap 模式下 `silenceStopSeconds === 0` 时以 `silenceDetection: false` 启动录制器。
4. `packages/cli/src/ui/voice/native-audio-recorder.ts` 将两者转发给 `backend.startRecording`。
5. `packages/audio-capture/src/index.ts` 扩展 `AudioCaptureOptions`。
6. `packages/audio-capture/native/audio_capture.cc` 通过新的 `GetDoubleProperty` 辅助函数从启动参数读取 `silenceThreshold`/`silenceStopSeconds`，存入录制器状态，并在数据回调中使用它们取代常量。常量保留为默认值；越界值回退为默认。
7. `packages/cli/src/ui/voice/sox-recorder.ts` 依据参数构造 `silence` 效果参数（阈值转为百分比字符串，如 `0.02` → `"2%"`；`silenceStopSeconds: 0` 时省略该效果）。

## 设计决策与理由

- **每个量只有一个可调设置，不设单独的布尔开关。** `silenceStopSeconds: 0` 已表达"关闭"；再设一个 `enabled: false` 会与时长值互相矛盾，且平白扩大设置面。
- **阈值用满幅比例而非 dBFS。** 它与代码库既有的 SoX 百分比约定（`3%`）一致，让两个后端共用一个量纲，也避免给用户引入易错的单位换算。
- **默认值不变。** 现有用户行为完全一致；麦克风校准偏差的修复由用户按需开启。
- **校验在读取层完成，非法值视为"默认"，原生插件再兜底钳制。** 设置文件可能是手编 JSON，从文件到插件之间的每一层都把无意义值当作缺失处理，而不是在录音中途抛错。
- **JS 层禁用无需改插件；JS 层调参必须改插件。** 静音标志在原生插件内计算，可调的时长或阈值必须传入 `startRecording`。旧版插件经既有的回退读取器忽略新键。

## 约束

- `packages/cli/src/config/settingsSchema.ts` 属核心基础设施，改动遵循仓库的核心设施门槛，且只做增量。
- 生成的 `packages/vscode-ide-companion/schemas/settings.schema.json` 由构建再生成，从不手工编辑。
- `showInDialog: false` 与所有同级语音设置一致；设置对话框外观不变。

## 风险

- 用户设的阈值恰好等于其语音底噪时仍可能截断；文档说明了应继续调低。
- 时长很长时录音会逼近 10 MiB PCM 上限，届时原生插件置位静音标志并收尾；这是既有的溢出行为，未改动。
- `maximum: 60` 限制了病态时长，无需新增 UI。

## 验证计划

- 单元测试：原生录制器向插件转发调参；SoX 构造默认、自定义与禁用三种效果参数；hook 转发调参并在 `silenceStopSeconds: 0` 时解除检测；schema 测试保持原样。
- 原生插件经 `packages/audio-capture` 的 `npm run build:native` 编译通过。
- 全仓库构建再生成的设置 JSON schema 包含两个新键。
- 手动：将 `general.voice.silenceThreshold` 调到低于实测语音电平后录音，确认连续语音不再自动停止；设 `silenceStopSeconds: 0`，确认只能点按两次结束。

## 验收标准

- 未设新配置时，行为与之前逐字节一致（默认 `2` 秒 / `3%`，两个后端）。
- `silenceStopSeconds: 0` 在两个后端都禁用自动停止。
- 阈值低于用户语音电平时不再句中自动停止。
- 两个设置的越界输入均按"使用默认"处理。

## 未决问题

- 设置对话框将来是否展示这两个旋钮（`showInDialog`）——本次未开启，以与现有语音设置保持一致并保持本改动纯增量。
