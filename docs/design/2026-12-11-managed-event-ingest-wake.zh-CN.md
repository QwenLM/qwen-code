# Hosted Harness 事件推送即时唤醒设计

[English](2026-12-11-managed-event-ingest-wake.md) | [简体中文](2026-12-11-managed-event-ingest-wake.zh-CN.md)

**状态：** 已实现（PR 待 CI 验收）  
**日期：** 2026-12-11  
**跟踪议题：** `#19188`、`#19734` 以及 [Hosted Harness 文本增量合并](2026-12-06-managed-harness-text-delta-coalescing.zh-CN.md) 第 9 节的后续工作

## 问题背景

`startHostedEventIngest` 当前以固定 `250ms` 轮询周期（`DEFAULT_INTERVAL_MS`）将
Hosted Harness 已提交的私密日志事件推送到 Managed Agent 控制面。尽管 Harness
在收到每条消息的首段文本增量（`HostedTextDeltaStream`）以及 Turn 终态结算
（`turn.settled`）时会立即提交日志，但推送协程仍需等待最长 `250ms` 的下一次定
时器触发才读取并发送：

- **首字延迟（TTFT）：** 如文本增量合并设计第 9 节所述，立即提交的首个
  assistant 文本增量平均仍需等待约 125 ms（最长 250 ms）才会在下一次推送周期对
  客户端可见。
- **Turn 结束与取消延迟：** `#19188` 的实测表明，`turn.settled` 提交后平均仍需
  等待 206 ms（p50）/ 294 ms（p95）才进入周期推送，白白拖慢 Turn 完成、取消以
  及下一轮 Turn 就绪，却并不会减少任何 SQL 或 HTTP 请求（终态推送终究要发）。

## 目标

- 消除每条 assistant 消息首个文本增量提交后平均约 125 ms 的 TTFT 轮询等待。
- 消除 Turn 结算或取消事件（`turn_result` / `turn.settled`）提交后约 200–250 ms
  的尾部轮询等待。
- 保持后续连续文本增量原有的 `250ms` 批量推送节奏，不增加流式输出期间的 HTTP
  推送 QPS 与控制面 MySQL 写入量。
- 维持严格单飞顺序（不并发发出重叠的 ingest HTTP 请求），并完整保留瞬态失败时
  的指数退避行为。

## 非目标

- 不修改 `DEFAULT_INTERVAL_MS`（`250ms`）或 `DELTA_WINDOW_MS`（`200ms`）。
- 不在每条续写文本增量上唤醒事件推送。
- 不修改 HTTP ingest 协议或控制面服务端代码。

## 方案设计

### 1. `HostedEventIngest.wake()`（`packages/cli/src/serve/hosted-harness-session/event-ingest.ts`）

在 `HostedEventIngest` 接口中新增 `wake(): void`：

- **已停止或已暂停（`stopped || paused`）**：直接返回空操作。
- **在途态（`inFlight` 执行中）**：标记 `wakePending = true`（包括退避重试正在
  在途执行的情况）。当在途 `tick()` 无错误且无退避地完成（`!failed`）且未停止/
  暂停时，在 `.finally()` 中清零 `wakePending` 并以 `0ms` 延迟调度下一轮
  `tick()`，而非等待 `intervalMs`；若在途请求失败或退避，则清零 `wakePending`
  并继续按指数退避等待。在 `tick()` 入口即重置 `wakePending = false`，确保在
  `await batch()` 或 `await send()` 期间到达的唤醒不会丢失。
- **退避等待态（`!inFlight && backingOff`）**：直接返回空操作。传输错误、
  `5xx`、并发争用耗尽、`managed_event_ingest_not_ready` 或 `batch()` 异常触发
  的指数退避绝不会被 `wake()` 绕过。
- **空闲态（`!inFlight && !backingOff`）**：取消待触发的 `250ms` 定时器并立即
  调用 `tick()`。

### 2. 首增量回调（`packages/cli/src/serve/hosted-text-deltas.ts`）

在 `HostedTextDeltaStream` 构造函数中增加可选参数 `onFirstDelta?: () => void`。
在 `commit(text)` 中先记录 `const isFirst = this.firstSequence === undefined`，
再赋值 `this.firstSequence ??= receipt.firstSequence`，仅当 `isFirst` 为 true 时
调用 `this.onFirstDelta?.()`：

- 每条 assistant 消息仅在首次提交 `message.delta` 时触发一次。
- 后续合并增量以及超长首增量按 `DELTA_MAX_BYTES` 拆分出的额外分片均不再触发。
- 日志提交抛错时不触发。
- 在 `takeMessageId()`（例如工具轮次之后的新消息）或 `retract()`（例如模型重试）
  重置 `firstSequence` 后自动重新生效。

### 3. 调用点接入

- **首段文本增量**：`turn.ts` 与 `takeover-routes.ts` 构造 `HostedTextDeltaStream`
  时传入 `() => session.eventIngests?.get(promptId)?.wake()`。
- **Turn 结算与取消**：在 `turn.ts`、`takeover-routes.ts`、`turn-cancellation.ts`
  与 `wake-recovery.ts` 的每一处 `turn_result` 日志写入成功后立即调用
  `session.eventIngests?.get(promptId)?.wake()`。紧跟终态写入后唤醒可让终态推送
  与后续清理并发进行。

## 设计决策与理由

1. **仅在首增量与终态结算时唤醒，而非每条增量都唤醒**：续写增量本身已按 `200ms`
   合并并随 `250ms` 推送周期批量发送；若每次续写都唤醒，反而会放大 HTTP 推送频
   次与控制面 MySQL 写入量，且无体感收益。
2. **严格尊重活动退避状态**：通过 `backingOff` 守卫，确保控制面抖动期间即使发生
   Turn 结算也不会绕过指数退避或形成忙等循环。
3. **在途完成后通过 `schedule(0)` 续推**：避免递归栈增长，保持严格单飞顺序，同
   时在当前批次完成后的下一个事件循环刻度立即发送刚落盘的首增量或终态事件。

## 约束与风险

- **无推送器时安全空操作**：在非 ingest 模式或推送器已停止/暂停后，
  `session.eventIngests?.get(promptId)?.wake()` 自动成为空操作。
- **稳态流式输出无额外 HTTP 请求**：仅把首增量和终态结算的推送时机提前最多
  `250ms`。

## 验证计划与验收标准

- `packages/cli/src/serve/hosted-harness-session/event-ingest.test.ts`：
  - 空闲态调用 `wake()` 在 `250ms` 周期到达前立即推送新提交事件。
  - 在途态调用 `wake()` 会合并并在当前请求成功后立即续推，不产生并发重叠请求。
  - 退避态（请求失败在途或退避定时器等待中）调用 `wake()` 不绕过指数退避，且重
    试成功后恢复即时唤醒能力。
  - `pause()` 或 `stop()` 后调用 `wake()` 为空操作。
- `packages/cli/src/serve/hosted-text-deltas.test.ts`：
  - `onFirstDelta` 在每条消息首个增量提交后仅触发一次，忽略续写增量与超长首增
    量后续分片，提交失败时不触发，并在 `takeMessageId()` 与 `retract()` 后重新生
    效。
- 既有 Hosted Harness session、turn、takeover、cancellation 测试集以及
  `npm run build`、`npm run typecheck`、ESLint 与 Prettier 全部通过。
