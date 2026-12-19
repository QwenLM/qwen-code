# Turn 级关键路径延迟归因与里程碑追踪

[English](turn-critical-path-timing.md) | [简体中文](turn-critical-path-timing.zh-CN.md)

状态：**S1–S5 已实现**（`turn-critical-path.ts`、`turn-timing-tracker.ts`、`turn-timing-tool-hooks.ts`、`telemetry/turn-timing.ts`、`retry-wait.ts`、`llm-chat.ts`、`turn.ts`、`coreToolScheduler.ts`、`client.ts`、`sdk.ts`、`daemon-tracing.ts`、`acp-bridge`、`Session.ts`、`nonInteractiveCli.ts`、`use-llm-stream.ts`、`live-session.ts`、`daemon-metrics-ring.ts`、`daemon-status.ts`、`routes/daemon-status.ts`、`server.ts`、`run-qwen-serve.ts`）；**S6** 可选单会话持久化/统计增强保持按需延后。

## 1. 问题背景与现状

当一次用户提示词跨越多个模型轮次、重试退避、自动压缩、自动权限评审、人工确认以及并发工具批次而耗时数十秒时，Qwen Code 现有埋点无法准确回答**究竟是哪一环卡在了本轮墙钟的关键路径上**：

1. **OTel 交互与工具 Span（`packages/core/src/telemetry/session-tracing.ts`）** 已梳理出覆盖 TUI、Headless、ACP、Hosted Harness 的逻辑 Turn 边界（`startInteractionSpan`、`endInteractionSpan`、`withInteractionSpan`、`startToolBlockedOnUserSpan`），但在 OTel SDK 未初始化时直接短路（`if (!isTelemetrySdkInitialized()) return`），使用墙钟 `Date.now()`，未区分 `compaction` / `retryBackoff` / `autoReview`，且 ACP `Session.ts` 未接入 `startToolBlockedOnUserSpan`。
2. **ACP `UsageHistory`（`packages/core/src/telemetry/usage-history.ts` → `acpAgent.ts` → Web Shell `UsageTimeline.tsx`）** 仅在 ACP 会话内存态中以 `Date.now()` 记录最多 200 条原始重叠 `model` / `tool` / `agent` / `wait` 区间。它只按分钟统计重试和压缩次数而无区间，缺少 `autoReview`，来自 `logToolCall` 的 `tool` 区间混入了审批等待，且不计算独占关键路径拆解，也无法聚合进 daemon 级指标。
3. **单请求与单工具遥测（`loggingContentGenerator.ts`、`tool-duration.ts`、`tool-lifecycle.ts`）** 逐次请求/逐个工具记录耗时与嵌套 API 重叠；并发工具直接求和会重复计算墙钟时长；分类器侧查从工具耗时中扣除却未归类为 `autoReview`；退避睡眠（`retry.ts`、`llm-chat.ts`）落在 `api_response.duration_ms` 之外。
4. **存在两套独立的工具执行引擎**：CLI/TUI/Headless 走 `CoreToolScheduler`（`packages/core/src/core/coreToolScheduler.ts`），而 ACP/Daemon/Web Shell 直接在 `Session.runToolCallsUntracked`（`packages/cli/src/acp-integration/session/Session.ts`）中执行工具。只耦合在 `CoreToolScheduler` 的工具归因会让 daemon 主力路径完全失明。
5. **存在真实的并发重叠拓扑**：两套引擎都将工具批切分为多个串行子批并在子批内受限并发执行，且 `experimental.streamingToolDispatch`（`packages/core/src/event-bus/streaming-tool-dispatch.ts`）会在模型 `sampling` 流式输出途中提前并行执行只读工具。

## 2. 目标与非目标

### 目标

1. 提供极简、零外部依赖的持久化关键路径内核（`CriticalPath`）与引擎无关的工具批句柄（`ToolBatchTiming` / `ToolCallTiming`），将单轮墙钟独占拆解到 8 个叶子类别：`sampling`、`retryBackoff`、`compaction`、`autoReview`、`userWait`、`tools`、`overhead`、`unknown`。
2. 保持数据诚实性：缺失测量或无法归因的回合产出显式 `incomplete` 报告及有界 `IncompleteReason` 枚举，绝不伪造 0ms 读数。
3. 追踪 4 个固定、单调的 Turn 级里程碑（`ttftMs` / `firstModelOutput`、`firstVisibleTextMs`、`firstToolStartMs`、`turnEnd`）。
4. 运行期归因独立于 OTel SDK 初始化状态，全程统一使用单调时钟 `performance.now()`，并让 `CoreToolScheduler` 与 ACP `Session.ts` 复用同一套工具句柄。
5. 通过 `PromptResponse._meta['qwen.turnTiming']` 跨进程透出给 daemon 聚合指标，不改动 SSE `turn_complete` 帧，也不破坏既有 JSONL 与遥测契约。

### 非目标

- 不搬 Codex 的外部谓词/监视器注册框架（`turn-milestones::Watch<P>`）或 Guardian 并发子 turn 区间并集（`ReviewExecution`）。
- 不新增 SSE 事件类型，不修改既有 `api_response` / `tool_call` / `request_lifecycle` / `tool_lifecycle` / `UsageHistory.executionSpans` 语义，也不把既有字段从 `Date.now()` 改写为单调时钟。
- 不新增独立能力开关注册体系，不在流式热路径上为每个 chunk 创建 OTel Span。
- 不将子代理、后台记忆提取/巩固或内部 `side-query:*` 混入父用户回合的关键路径。
- 本系列不新建 Web Shell 图表或 SQLite 查询索引。

## 3. 总体架构设计

### 3.1 纯逻辑关键路径内核（S1 — 已实现）

位置：`packages/core/src/core/turn-critical-path.ts`。

- **持久化依赖链（`CriticalPath = CriticalPathNode | null`）**：每个节点以单调毫秒保存 `{ prev, kind, start, end, origin, depth }`，fork 分支零拷贝共享前缀引用。
- **核心原语**：
  - `recordWork(path, start, end, kind, maxDepth = 4096)`：将 `start` 夹紧至 `Math.max(path.end, start)`，忽略空区间、倒退区间与非有限值；深度超过 `maxDepth` 时折叠为覆盖 `[origin, end]` 的单个 `unknown` 节点（`depth: 1`），保证超长回合内存有界。
  - `latestPath(a, b)`：返回结束更晚的分支（相等保留 `a`）。
  - `joinCriticalPath(path, start, end, dependency, tailKind = 'tools')`：取 `latestPath(dependency, path)` 并将 `[Math.max(picked.end, start), end]` 记作 `tailKind`；当 `dependency === undefined` 时将 `[start, end]` 诚实记为 `unknown`。
  - `computeCriticalPathDurations(path, start, end)`：自尾节点迭代前扫，按 `[start, end]` 精确裁剪并将未覆盖空隙归入 `overhead`。8 个叶子类别先按浮点毫秒累加、末尾统一 `Math.trunc` 截断，严格保证 `leafSum <= durationMs` 且 `durationMs - leafSum <= 7`。
- **引擎无关工具批句柄（`ToolBatchTiming` 与 `ToolCallTiming`）**：
  - 每次调用从批次前缀（或自定义子批/流式预分发前缀）启动，将批内并发槽排队间隙 `[Math.max(prefix.end, batchStartedAt), startedAt]` 归为 `'tools'`，同时保留批前框架间隙 `[prefix.end, batchStartedAt]` 归入 `'overhead'`。
  - 嵌套等待严格遵守 **`userWait > autoReview > tools`** 优先级，通过幂等关闭器（`beginUserWait()`、`beginAutoReview()`）收口。
  - 串行子批屏障与流式预分发认领在子批开始时实时读取 `batch.snapshotLatestPath()`（`SchedulerTurnTimingAdapter.onSubBatchStart()` 与 `AcpToolBatchTimingHelper.beginSubBatch()` 统一采用实时快照模型），通过 `joinDependency(waitStart, waitEnd, dependency)` 衔接前置依赖。
  - `markExecutionStart()` 每批次仅触发一次 `onFirstToolExecutionStart`。
  - `finish()` 幂等且自动关闭残留括号；只要存在未完成调用或调用了 `markIncomplete(reason)`，`complete()` 即返回 `{ complete: false, reasons }`。

### 3.2 Turn 追踪器与生命周期接线（S2 — 已实现）

- 按 `promptId` 建立独立于 `isTelemetrySdkInitialized()` 的 `TurnTimingTracker` 注册表，配备 30 分钟 TTL 清理与 shutdown 收口（`endAllTurnTimings()`）。
- **Host-owned 表面**（ACP `Session.ts` 主 prompt 与 cron prompt）在 `withInteractionSpan` 同层通过 `startTurnTiming(promptId, { ownerKind: 'host' })` 与 `settleTurnTimingPromise(...)` 统一管理整条提示词。
- **Client-owned 表面**（`LlmClient.sendMessageStream`、`nonInteractiveCli.ts`、`use-llm-stream.ts`、`live-session.ts`）在无宿主 tracker 时于 `startsInteraction` 开启，并在 OTel 的 `if (!interactionOwner) return` 守卫**之前**无条件收口。
- 不在 `runAgentLoop` 内创建或结束 tracker，因为 ACP 和 TUI 会按 `maxRounds: 1` 逐轮调用它。
- 入口守卫排除 `isInternalPromptId(promptId)` 与活跃子代理上下文（`subagentIdentityContext.getStore()`）。

### 3.3 模型、压缩、重试与工具埋点（S3–S4 — 已实现）

- **`llm-chat.ts`（S3 — 已实现）**：两处 `tryCompress`（请求前与 reactive）包 `compaction`，并在所有模型流式请求的唯一汇合点 `makeApiCallAndProcessStream`（覆盖主尝试、`MAX_TOKENS` 续写、模型回退与 prepared resume）包 `sampling`，跳过 forked chat。压缩侧查共用主 `promptId`，外层 `compaction` 括号吞掉内部请求并屏蔽过早里程碑，避免污染 `sampling` 或误触 Turn `ttftMs`；`UserPromptSubmit`、memory recall 与 `Stop` hook 落在括号外，自然归入 `overhead`。
- **`turn.ts` `Turn.run` + `retry-wait.ts`（S3 — 已实现）**：在 `chat.sendMessageStream` / `sendPreparedMessageStream` 返回的流迭代器外挂载支持嵌套组合的 `bindRetryWaitObserver`，使 `retry.ts:observedDelay`（HTTP 与内容重试）及 `llm-chat.ts:delay`（流中断重试）自动从 `sampling`（及独立流退避）中切出 `retryBackoff`，并在 resolve、abort、`skipDelay` 时同步关闭。`Turn.run` 在首个非空 `Thought` / `Content` / `ToolCallPreparation` / `ToolCallRequest` latch `firstModelOutput`（`ttftMs`），在首个非空 `Content` latch `firstVisibleTextMs`。
- **双工具引擎（S4 — 已实现）**：通过兄弟模块 `turn-timing-tool-hooks.ts` 为 `CoreToolScheduler` 提供 `SchedulerTurnTimingAdapter`（严格控制 `coreToolScheduler.ts` 净增行数，并在批内仍有任意兄弟处于 `awaiting_approval` 阻塞执行期间将已 `scheduled` 兄弟保持在 `userWait`），为 ACP `Session.runToolCallsUntracked`（`batches` + `runBounded` + `evaluateAutoMode` + `#requestPermissionQueued` + 执行起点）提供 `AcpToolBatchTimingHelper` / `wrapToolAutoReview` / `wrapToolUserWait`。两条路径共用 `TurnTimingTracker.beginToolBatch()` 与 `ToolBatchTiming`，在真正进入执行时 latch `firstToolStartMs`，出现并发 Code Mode 嵌套调用时标 `code_mode_nested_concurrency`，认领流式预分发执行时标 `streaming_dispatch_unattributed`。

### 3.4 透出契约（S5 已实现；S6 可选）

- **OTel 指标（S5 — 已实现）**：`packages/core/src/telemetry/turn-timing.ts` 在共享 meter 上注册 `qwen-code.turn.critical_path.capture`（按 `status` / `outcome` / 主 `reason` 计数的 Counter）、`qwen-code.turn.critical_path.duration`（Histogram）、`qwen-code.turn.critical_path.component`（按 8 叶子类别分的 Histogram）、`qwen-code.turn.milestone`（按里程碑名分的 Histogram），由 `sdk.ts` 随 `initializeMetrics` 初始化（零 `sdk.ts` 反向依赖），`TurnTimingTracker` 在每次终态结算时自动上报。
- **Daemon 指标（S5 — 已实现）**：`acp-bridge` 仅在接入 `telemetry.metrics?.turnTiming` 时向 `PromptRequest._meta` 写入 `qwen.includeTurnTiming: true`（并剥离外部伪造值）；ACP `Session.ts` 仅在收到该 opt-in 标记时于 `PromptResponse._meta['qwen.turnTiming']` 附带紧凑有界摘要，保持第三方 ACP 客户端及直接调用 `Session.prompt()` 的单测零变动。`broadcastTurnComplete` 继续按白名单挑字段，保证 SSE `turn_complete` 帧字节不变，同时桥接层经 `parseTurnTimingMeta` 严格校验后喂给 `DaemonMetricsRing.recordTurnTiming()`，在 `GET /daemon/status` 的 `runtime.metrics.turnTiming` 透出。
- **可选单会话消费方（S6 — 延后）**：在 `UsageHistory.turns[]`（`GET /session/:id/stats`）追加可选有界 `criticalPath`，及/或在 `TurnResultRecordPayload` 追加可选并经校验的 `timing`。

## 4. 约束、不变量与风险

1. **单调时钟唯一真相**：所有时长与里程碑只使用 `performance.now()`（测试可注入），绝不与 `Date.now()` 混减。
2. **独占归因**：并发兄弟工具绝不重复加总；流式预分发中早于模型流结束的工具对关键路径贡献 `0 ms`。
3. **括号优先级**：`compaction` 吸收内部 `sampling` / `retryBackoff`；工具分支内严格遵循 `userWait > autoReview > tools`。
4. **诚实降级**：缺失起点、未完成工具批、强制 teardown、未接通流式预分发、Code Mode 并发嵌套一律产出 `status: 'incomplete'` 与明确原因，绝不伪造 0ms。
5. **已知边界**：
   - `for await (chunk of stream)` 内部同步消费方背压会计入 `sampling`；有意不在每个 chunk 反复切进出括号以维持热路径零显著开销。
   - 以 JSON-RPC error 抛错结束的 ACP prompt 不携带 `PromptResponse._meta`，此类回合仍在子进程侧记录 OTel/本地遥测，但不经 `_meta` 进入 `DaemonMetricsRing`。

## 5. 切片计划与验收标准

| 切片             | 范围                                                                          | 主要文件                                                                                                                                                                                             | 验证口径                                                                                                                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1（已实现）** | 纯 `CriticalPath` + `ToolBatchTiming` 内核与双语设计文档                      | `packages/core/src/core/turn-critical-path.ts`、`turn-critical-path.test.ts`、`docs/design/turn-critical-path-timing.{md,zh-CN.md}`                                                                  | 单元测试覆盖 8 类别拆解、重叠夹紧、子窗口裁剪、共享前缀、流式隐藏与拖尾、缺依赖 `unknown`、`maxDepth` 折叠、截断误差上界、并发批取最晚支、`userWait > autoReview > tools`、串行子批屏障、并发槽排队间隙、里程碑 latch、幂等性与不完整报告；通过 `npm run build && npm run typecheck`。 |
| **S2（已实现）** | 独立于 OTel 的 `TurnTimingTracker` 注册表与 Turn 生命周期接线                 | `turn-timing-tracker.ts`、`sdk.ts`、`client.ts`、`Session.ts`、`nonInteractiveCli.ts`、`use-llm-stream.ts`、`live-session.ts`                                                                        | 在 OTel 关闭下验证 ACP/Headless/TUI 完整闭环、单次冻结幂等、`maxRounds: 1` 多轮归并、子代理与内部提示隔离、TTL 清理。                                                                                                                                                                  |
| **S3（已实现）** | `sampling`、`compaction`、`retryBackoff` 与模型里程碑                         | `turn-timing-tracker.ts`、`retry-wait.ts`、`llm-chat.ts`、`turn.ts`                                                                                                                                  | 假流测试覆盖正常采样、HTTP/内容/流中断重试、abort/`skipDelay` 同步关闭、请求前与 reactive 压缩不污染 `sampling` 与 `ttftMs`。                                                                                                                                                          |
| **S4（已实现）** | 双工具引擎接线（`CoreToolScheduler` + ACP `Session.ts`）与 `firstToolStartMs` | `turn-timing-tracker.ts`、`turn-timing-tool-hooks.ts`、`coreToolScheduler.ts`、`Session.ts`                                                                                                          | 双引擎测试覆盖并发工具拖尾、分区屏障、`autoReview`、`userWait`、Code Mode 不完整标记、流式预分发标记、既有耗时指标零回归。                                                                                                                                                             |
| **S5（已实现）** | OTel 指标与 ACP `_meta` → `acp-bridge` → `DaemonMetricsRing`                  | `telemetry/turn-timing.ts`、`daemon-tracing.ts`、`Session.ts`、`session-control-plane.ts`、`run-qwen-serve.ts`、`daemon-metrics-ring.ts`、`daemon-status.ts`、`routes/daemon-status.ts`、`server.ts` | mock meter 断言、SSE `turn_complete` 不变契约测试、`_meta` 非法载荷拒绝测试、`DaemonMetricsRing` 窗口聚合与 `/daemon/status` 接线测试。                                                                                                                                                |
| **S6（可选）**   | `UsageHistory.turns[]` 与/或 `turn_result.timing`                             | `usage-history.ts`、`chatRecordingService.ts`、`Session.ts`                                                                                                                                          | Schema 校验、旧记录兼容性、managed sink 透传测试。                                                                                                                                                                                                                                     |
