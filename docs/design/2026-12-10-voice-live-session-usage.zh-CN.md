# 会话「用量与耗时」面板计入语音和 Live 用量

[English](2026-12-10-voice-live-session-usage.md) | [简体中文](2026-12-10-voice-live-session-usage.zh-CN.md)

状态：提议（2026-12-10）

## 问题

Web Shell 的 **用量与耗时**（Usage & Time）面板读取 `GET /session/:id/stats`。
该路由向会话的 ACP 子进程取每会话的 UI 遥测；这份遥测由 agent loop 每次模型调用
时的 `logApiResponse` 写入，resume 时再从 transcript 里的 `ui_telemetry` 记录
重建。

有两类模型调用从未进入这条链路：

- **Live**：实时对话模型（默认 `qwen3.5-omni-plus-realtime`）运行在 daemon 进程
  （`serve/live/qwen-realtime-session.ts`），不在 coordinator 会话的子进程里。
- **语音听写**：输入框麦克风把音频推到 daemon 的 `/voice/stream` WebSocket，由
  daemon 调用 ASR 模型（`qwen3-asr-flash-realtime`，批量为 `qwen3-asr-flash`）。
  这个 socket 按工作区划分，不知道会话。

上游对这些调用都返回了用量，daemon 把它丢掉了。2026-12-10 在 DashScope（CN）
上实测：

| 调用          | 携带用量的事件                                                    | 字段                                                                                                                                                   |
| ------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Live 回复     | `response.done` → `response.usage`                                | `input_tokens`、`output_tokens`、`total_tokens`、`input_tokens_details.{text_tokens,audio_tokens}`、`output_tokens_details.{text_tokens,audio_tokens}` |
| Live 输入转写 | `conversation.item.input_audio_transcription.completed`           | 无（输入音频计在 `response.done` 里）                                                                                                                  |
| Realtime ASR  | `conversation.item.input_audio_transcription.completed` → `usage` | `input_tokens`、`output_tokens`、`total_tokens`、`duration`（秒）、details                                                                             |
| 批量 ASR      | chat-completions 响应体 → `usage`                                 | `prompt_tokens`、`completion_tokens`、`total_tokens`、`seconds`                                                                                        |

## 目标

- Live 实时回复计入 coordinator 会话的用量。
- 语音听写计入输入框当前所属的会话。
- 它们在 **按模型**（By model）下各占一行，计入总 token，resume 后仍在，并像其他
  API 调用一样进入 daemon 用量统计的账本。
- 输出速度和首 token 只统计文本生成调用。

## 非目标

- 还没有会话的空对话里的听写：用量丢弃。
- `paraformer` / `fun-asr` realtime 传输：上游按音频秒数计费，不返回 token。
- 仅 SDK 使用的 `POST /workspace/voice/transcribe` 路由，它不带会话。
- TUI 的语音听写。
- 新的面板分区或新文案；沿用现有的模型行。

## 设计

### 在会话子进程里记录

新增控制 ext method `qwen/control/session/model-usage`
（`SERVE_CONTROL_EXT_METHODS.sessionModelUsage`），把一条用量送到会话的 ACP
子进程：

```ts
interface SessionModelUsage {
  model: string; // 1..256 个字符
  source: 'live' | 'voice';
  inputTokens: number; // 非负整数
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  durationMs: number; // 0..86_400_000
}
```

子进程校验后，用它构造 `ApiResponseEvent`（`prompt_id` = `source`，
`response_id` = `<source>-<uuid>`），调用现有的 `logApiResponse`。这一次调用已经会：

- 把事件加进该会话的 UI 遥测（面板数据），
- 在 transcript 写一条 `ui_telemetry` 记录（resume 时回放），
- 在开启 usage statistics 时写入 `GET /usage/dashboard` 背后的 token 账本。

事件不带 `ttft_ms` / `generation_ms`，UI 遥测本来就会把它排除在首 token 和输出
速度之外；变化的只有请求数、token 数和 API 耗时。

bridge 新增 `recordSessionModelUsage(sessionId, usage)`，与
`appendSessionLiveTranscript` 一样只做转发。

### Live

`qwen-realtime-session.ts` 新增 `onUsage` 回调。每个带 `response.usage` 的
`response.done`——无论 completed、cancelled 还是 stale，上游都已计费——都上报
解析后的用量，以及距该回复 `response.created` 的时间。Live coordinator 通过
bridge 转给 coordinator 会话，尽力而为：失败只记日志，不影响通话。上游换
`event_id` 重发终帧时，同一个 response ID 也只累计一次。已有完成回复后，缺少
response ID 的非 VAD 终帧遵循既有 stale 事件判重，不重复计费也不提前结束当前活动回复；匿名 VAD cancellation
仍按原有语义上报。新输入 commit 启用 active-response fallback 后，只有匿名
`completed` 终帧可以承接该活动回复；匿名 `cancelled`、`incomplete` 或其他非
`completed` 终帧会在 usage、计时或生命周期归属变更前按 `stale_response`
忽略，避免迟到的取消终帧占用下一轮用量并吞掉输出。没有任何 owner 的匿名完成
仍按 `invalid_response` 处理。

本地取消或被取代的回复可能在没有上游 `response.done` 的情况下完成。
`finalizeCancelledResponse` 释放相应的 `responseStartedAt` 条目，避免省略终帧
让计时状态在整条连接生命周期内累积。之后仍能通过明确 response ID 收到合
法终帧用量时，token 仍会上报；由于本地已完成该回复，时长沿用原有未知起点
的 `durationMs: 0` 兜底。此本地清理不改变匿名歧义旧帧拒绝策略、合法匿名活
动 `completed` 承接和 VAD 语义。

### 语音听写

- Web Shell 输入框已经知道自己的会话 id（`sessionKey`）。有会话时，`stop` 控制
  消息变为 `{ "type": "stop", "sessionId": "<id>" }`。
- realtime ASR 从 `transcription.completed` 上报用量；批量转写上报
  chat-completions 的 `usage`。两者都经 `onUsage` 回调交给 `voice-ws.ts`。
- `voice-ws.ts` 发出 `final` 后，把用量记到 `stop` 指定的会话上，`durationMs`
  从 `stop` 量到拿到转写结果。没有会话 id、没有用量，或该会话不在本工作区的
  bridge 里 → 不记录。这个 socket 现有的认证本就允许向该工作区的任意会话发
  prompt，在这里指定会话不会多给权限。

会话空闲时，可以打开「用量与耗时」查看听写用量。输入框下方的用量摘要会在下次
常规刷新时读到新总量，例如开始新一轮对话或切回页面时。

### 用量解析

一个 helper 同时解析两种上游格式（`input_tokens`/`output_tokens` 与
`prompt_tokens`/`completion_tokens`；缓存 token 取自
`input_tokens_details.cached_tokens` 或 `prompt_tokens_details.cached_tokens`），
数字缺失或非法时返回空。

### 文件大小 ratchet

`session-control-plane.ts` 和 `server.ts` 已经顶到（或离上限不足三行）各自的
上限。新逻辑放在新模块；这两个文件只加转发和依赖接线，所需行数在同一文件内
腾出。

## 风险

- **Live 让 API 耗时变多。** Live 回复的时间是模型时间（response created →
  done），本就是真实的 API 时间，所以耗时板把它算在 API 下。
- **面板总数包含音频 token。** 这正是想要的含义：它们是计费 token。
- **来自客户端的不可信值**：只有会话 id；用量数字由上游经 daemon 给出。

## 验证

- 单元测试：用量解析；realtime `response.done` → `onUsage`（completed、cancelled、
  缺用量），包括改变事件 ID 的重复终帧与缺少 ID 的 stale completed；ASR realtime
  和批量的 `onUsage`；`voice-ws` 在 `stop` 带会话 id 时
  记录、不带时跳过；子进程 ext method 的校验及记录后的会话指标；bridge 转发。
- E2E（`.qwen/e2e-tests/voice-live-usage/`）：真实 daemon 和真实 key；向会话听写
  并进行一轮 Live，然后读 `GET /session/:id/stats` 和面板；重启 daemon，resume
  后检查这些行。

## 验收标准

- 一轮 Live 之后，coordinator 会话的用量与耗时面板在按模型下列出实时模型及其
  token 数，总数包含它们。
- 向已有会话听写后，该会话面板出现 ASR 模型。
- 这些调用不改变输出速度和首 token。
- daemon 重启、会话 resume 后这些行仍在。
- 空对话里听写不记录，也不报错。
