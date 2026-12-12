# ACP 流式文本/思考微批合并

[English](acp-stream-delta-coalescing.md) | [简体中文](acp-stream-delta-coalescing.zh-CN.md)

状态：已实现

## 问题背景

本机 `qwen serve` daemon（端口 `4170`，运行 `4.5h`）线上观测显示，`runtime.perf.pipe.inbound` 累计达到 **`1,079,210` 帧 / `627.8 MiB`**（均值约 `67` 帧/s，5 秒峰值 `717 KB/s`），叠加 4 个 `V8Worker` 累计 `958s` GC CPU 以及持续的 `21–47ms` 事件循环抖动。

生产侧根因位于 ACP 会话流式输出链路：`Session.ts`（`emitModelText`）→ `MessageEmitter.ts`（`emitMessage` / `emitAgentMessage` / `emitAgentThought`）。LLM 流式产出的每一个 1–4 字符微小 delta 都会立即独立序列化并发送一帧 `SessionNotification`（`agent_message_chunk` 或 `agent_thought_chunk`），全链路反复经历：

1. 子进程 `JSON.stringify` 与 stdio pipe 写入
2. Daemon 主线程 `readline` 与 `JSON.parse`
3. `BridgeClient.sessionUpdate` 分发与 `eventRing` 入环
4. SSE 扇出 `JSON.stringify` 与 TLS 写入

管道上绝大多数流量都是重复的 JSON-RPC 信封字段（`jsonrpc`、`method`、`params.sessionId`、`params.update.sessionUpdate`、`content.type`），仅包裹极少数正文字符。

## 目标

- 显著降低 LLM 文本与思考流式输出期间的 ACP 帧数、JSON 序列化总字节数以及序列化/反序列化 CPU 耗时。
- 保持 **0ms TTFT**（首 token 延迟）：新回复或任意边界后的首个文本/思考 chunk 立即发送，无微批等待延迟。
- 保证 **100% 严格因果顺序**：缓冲中的文本/思考块绝不会滞后于后续任何非合并更新（`tool_call`、`tool_call_update`、`plan`、`usage`、`usage_update`、`user_message_chunk`、hook/lifecycle/goal 更新等），绝不跨 `thought`↔`text` 切换、绝不跨不同 `_meta` / `subagentMeta` / `backgroundTurn` 上下文、绝不跨回合结束/取消/关闭串联或乱序。
- 杜绝定时器泄漏：所有定时器均调用 `.unref?.()`，并在 `flush()`、上限早刷、类型切换与 `dispose()` 时确定性清除。
- 保持 `Session.ts` 接线极简，严格遵守正交切片边界与文件行数棘轮。

## 范围与正交边界

范围内：

- `packages/cli/src/acp-integration/session/emitters/stream-delta-coalescer.ts`：有界微批合并器独立模块。
- `packages/cli/src/acp-integration/session/emitters/MessageEmitter.ts`：为 `agent_message_chunk` 与 `agent_thought_chunk` 接入合并器、非合并发射方法自动前置 flush，并暴露生命周期方法（`flush`、`flushBestEffort`、`runNonCoalesced`、`dispose`）。
- `packages/cli/src/acp-integration/session/SubAgentTracker.ts`：在其独立的 `MessageEmitter` 实例上显式关闭合并（`{ coalesce: false }`），因为其同级 `ToolCallEmitter` 直接调用 `ctx.sendUpdate` 且不经过 `SubAgentTracker.messageEmitter` 的顺序屏障，且现有 subagent 测试钉住了逐事件投递契约。
- `packages/cli/src/acp-integration/session/Session.ts`：仅在 `MessageEmitter` 构造、`sendUpdate` 前置 flush 挂钩、`backgroundTurnContext` 入队快照，以及流式循环/回合/取消/关闭/销毁边界做极简接线。
- 单元测试与本机同机 A/B 管道基准测试。

范围外（正交切片）：

- `packages/cli/src/acp-integration/acpAgent.ts`
- `packages/core/src/config/**`
- `packages/acp-bridge/**`
- Rust 原生扫描器 / helper crate

## 方案设计

### 1. 有界微批合并器（`StreamDeltaCoalescer`）

默认参数：

- `DEFAULT_STREAM_COALESCE_WINDOW_MS = 24`（从批次首块入队起算 `24ms` 固定时间窗；同批次后续追加不重置定时器，严格封顶尾延迟）。
- `DEFAULT_STREAM_COALESCE_MAX_BYTES = 4096`（通过 `Buffer.byteLength(text, 'utf8')` 度量的 `4 KiB` UTF-8 字节上限；达到或超过上限时立即刷出并清除定时器）。

### 2. 严格白名单可合并判定与流签名

一条 `SessionUpdate` 仅在同时满足以下条件时才允许合并：

- `sessionUpdate` 为 `'agent_message_chunk'` 或 `'agent_thought_chunk'`。
- `content` 为仅包含 `{ type: 'text', text: string }` 的纯文本块（不含 `annotations` 等扩展键）。
- `update` 顶层除 `sessionUpdate`、`content` 与可选 `_meta` 外无其他未知键。
- `_meta` 为 `undefined`（零分配快路径：签名即 `sessionUpdate`），或为普通对象且所有值不为 `undefined` 的键全部落在流归属白名单内：
  - `parentToolCallId`
  - `subagentType`
  - `agent`
  - `backgroundTurn`
  - `timestamp`

任何白名单之外的 `_meta` 键（如 `qwenDiscreteMessage`、`usage`、`goalStatus`、`goalState`、`stopHookLoop`、`source`、`visionBridgeNotice`、`sessionArtifacts`、`qwenAgentMessage`、`qwenTranscript` 等）或非 JSON 可序列化值均 fail-closed 判为不可合并。白名单内的 `_meta` 对象按键名排序规范化序列化，确保键顺序不同但语义相同的元数据生成一致签名，而任意字段值差异均生成不同签名并触发隔离 flush。

### 3. 状态机与零 await-gap 保序

所有状态转移均在异步投递 I/O 之前**同步原子完成**，实际 `deliver(update)` 调用全部串行挂入严格 FIFO 的 Promise 链（`tail`）：

1. **新段首块（`activeStreamKey === null`）**：
   - 同步置 `activeStreamKey = key` 并立即派发。
   - 当 `tail === null` 时，在调用栈上同步直接调用 `deliver(update)`（**0ms TTFT**，零多余微任务切换）。
2. **连续同类块（`activeStreamKey === key`）**：
   - 将 `text` 推入待发送数组并累加 UTF-8 字节数。
   - 若 `pending.bytes >= maxBytes`，同步清除定时器、取出批次并立即派发（保持 `activeStreamKey = key`，避免每次刷出后退化为额外多发一帧单 token）。
   - 否则若无活跃定时器，则启动 `24ms` `.unref?.()` 定时器并立即返回已兑现 Promise。
3. **流签名切换（`activeStreamKey !== null && activeStreamKey !== key`，例如 `thought` ↔ `text`、不同 `subagentMeta`、不同 `backgroundTurn`、不同 `timestamp`）**：
   - 同步清除定时器、取出旧批次、切换 `activeStreamKey = key`，先将旧批次排入 FIFO 链，再将新首块挂在旧批次成功兑现之后；若旧批次刷出失败，错误直接透传给当前调用方且不越序发送新首块。
4. **不可合并帧或显式 `flush()`**：
   - 同步清除定时器、重置 `activeStreamKey = null`、取出待发送批次排入 FIFO `tail`，并等待本批次及所有在途发送完成。
   - `runAfterFlush(fn)` / `runNonCoalesced(fn)`：在刷出完成后严格顺序执行非合并投递，并通过 O(1) 活跃计数与空闲屏障跟踪在途非合并调用，确保后续流式块绝不超车仍在途的非合并帧，同时连续空闲非合并帧依然 0 微任务同步直通、互不串联阻塞。
5. **`dispose()`**：
   - 同步标记已销毁、清除定时器、丢弃未发缓冲并重置状态。此后 `enqueue` / `flush` 均为 no-op，绝不再挂起新定时器。

### 4. 错误透传且无未处理拒绝

- 前台派发（首块直发、达到 `maxBytes` 早刷、签名切换刷出、显式 `flush()`）直接返回投递 Promise，错误原样透传给调用方。
- 后台定时器触发的刷出挂载拒绝处理器，避免触发 Node `UnhandledPromiseRejection`；错误暂存为 `pendingError`，并在下一次 `flush()` 或非合并边界取出重抛后清空，不会永久毒化后续正常发送。
- 并发 `flush()` 调用方共享同一个在途 flush Promise，确保任一并发调用方都能一致观察到刷出失败，不会在刷出失败时抢跑发送后续非合并更新。

### 5. `Session.ts` 极简接线与 `backgroundTurnContext` 隔离

- `Session` 构造 `MessageEmitter` 时注入：
  - `deliver: (update) => this.#sendUpdateDirect(update, true)`：绕过 `Session.sendUpdate` 前置 flush 挂钩（彻底杜绝重入死锁），并在延迟刷出时跳过重复读取当前 `backgroundTurnContext`。
  - `getContextMeta`：在**入队瞬间**检查 `backgroundTurnContext.getStore()` 若对本会话处于 `active`，立即快照 `{ backgroundTurn: { ...execution.turn } }`。从而确保缓冲块既不会因回合 `finally` 将 `active` 置为 `false` 而丢失 `backgroundTurn`，也不会在被定时器或其他上下文触发 flush 时错贴上其他回合的 `backgroundTurn`。
- `Session.sendUpdate(update)` 通过 `this.messageEmitter.runNonCoalesced(() => this.#sendUpdateDirect(update))` 委托发送，天然为所有 `tool_call`、`tool_call_update`、`plan`、`usage`、`usage_update`、`user_message_chunk`、生命周期事件、hook 通知以及直接 `session.sendUpdate` 调用建立双向 FIFO 顺序屏障。
- 生命周期 flush/dispose 挂钩：
  - `LlmEventType.Finished` 与 `LlmEventType.HookSystemMessage`（非 stop-reason 离散消息）立即刷出尾块并重置流边界，确保后续回复保持 0ms TTFT 且绝不与离散 hook 消息粘连。
  - 回合 `finally` 块（`prompt`、cron、后台通知）与 `cancelPendingPrompt` 调用 `flushBestEffort()`。
  - `Session.dispose()` 调用 `this.messageEmitter.dispose()`。

## 设计决策与理由

1. **`_meta` 采用白名单而非黑名单**：后续向 `agent_message_chunk` 新增的任何特殊 `_meta` 标记（卡片、通知、离散消息）均自动绕过合并并形成顺序屏障，不会因漏配黑名单而误拼接。
2. **定时刷出或达到 `maxBytes` 后保持 `activeStreamKey`**：若每 `24ms` 刷出后都重置为首块直发，每个窗口将发出两帧（1 帧单 token + 1 帧合并块），帧数几乎翻倍。仅在真实边界（非合并帧、流切换、显式 flush）重置才能兼得 0ms TTFT 与最高稳态压缩率。
3. **同步状态转移 + FIFO Promise 链**：消除 `thought`↔`text` 切换后连续同步 `void emitModelText(...)` 之间的 await-gap 竞态，避免乱序或重复首块。
4. **`SubAgentTracker` 显式关闭合并**：`SubAgentTracker` 持有独立 `MessageEmitter` 且同级 `ToolCallEmitter` 直调 `ctx.sendUpdate`。在其独立实例上关闭合并可保全 subagent 文本/工具顺序与既有测试契约，同时不扩大本切片范围。

## 约束与风险

- **连续流期间的尾延迟**：首块 0ms 直发后，连续 burst 中的后续 token 最多等待 `24ms`（或满 `4 KiB` / 遇到下一边界 / 流结束即刷出）。该窗口低于人眼卡顿感知阈值（60fps 下约 1.5 帧），且在 `Finished` 或任意工具/用量/计划事件到来时立即刷出。
- **`Session.ts` 行数棘轮**：`scripts/ts-file-size-ratchet.json` 对 `Session.ts` 设定了 `21,979` 行上限。核心逻辑全部落在 `stream-delta-coalescer.ts` 与 `MessageEmitter.ts`，`Session.ts` 净增严格控制在 20 行以内。
- **`finally` 刷出的错误语义**：回合 `finally` 块使用 `flushBestEffort()`，确保传输异常不会打断关键状态清理（`releasePendingSend`、`resolveCompletion`、队列排空）；显式 `flush()` 与 `sendUpdate()` 仍完整透传错误。

## 验证计划与验收标准

- **单元测试**（`stream-delta-coalescer.test.ts` + 既有 `MessageEmitter.test.ts`、`SubAgentTracker.test.ts` 与 `Session` 套件）：
  - 首块 0ms 立即发送（覆盖 `agent_message_chunk` 与 `agent_thought_chunk`）。
  - 连续同类 chunk 在 `24ms` 窗口内合并为单帧；定时器调用 `.unref()` 且刷出后清除。
  - `4 KiB`（`4096` UTF-8 字节）边界：`4095` 字节保持缓冲，`4096` 字节不等定时器立即早刷。
  - `thought` ↔ `text` 切换自动 flush 且严格保序。
  - 不同 `subagentMeta`（`parentToolCallId`、`subagentType`、`agent`）、不同 `timestamp`、不同 `backgroundTurn` 以及不可合并 `_meta`（`qwenDiscreteMessage`、`usage`、`goalStatus`、`source` 等）不误合并且严格保序。
  - 非文本更新（`tool_call`、`tool_call_update`、`plan`、`usage`、`user_message_chunk`）前严格保序 flush，包括前置异步发送仍在途的场景。
  - 显式 `flush()`、取消/中止与 `dispose()` 均清除定时器且零泄漏，销毁后不再发射。
  - 直发、上限早刷、签名切换刷出、显式 `flush()`、后台定时器刷出的失败透传。
  - `Session` 级集成：`backgroundTurnContext` 入队快照与 `Session.sendUpdate` 前置 flush 保序。
- **本机同机 A/B 实测对比**：通过 `MessageEmitter` → `JSON.stringify` → `JSON.parse` 管道回放 1,000 token 流式响应（交替先后顺序消除缓存偏置），将帧数、总 JSON 字节数、序列化+反序列化 CPU 耗时与 TTFT 写入 PR 描述。
- **仓库门禁**：`npm run build`、`npm run typecheck`、定向 Vitest 单测、变更文件 ESLint + Prettier、`node scripts/ts-file-size-ratchet.mjs` 以及 `.github/scripts/check-test-file-size.mjs`。
