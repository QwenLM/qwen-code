# Provider 拒绝重复工具调用时的自动会话压缩

[English](2026-12-15-repetitive-tool-calls-auto-compaction.md) | [简体中文](2026-12-15-repetitive-tool-calls-auto-compaction.zh-CN.md)

- **状态**：已实现
- **日期**：2026-12-15
- **Issue**：[#20673](https://github.com/QwenLM/qwen-code/issues/20673)
- **关联**：[#5019](https://github.com/QwenLM/qwen-code/issues/5019)、[#18317](https://github.com/QwenLM/qwen-code/pull/18317)、[#21214](https://github.com/QwenLM/qwen-code/issues/21214)

## 问题背景

部分模型提供方（例如 DashScope）会在服务端执行重复工具调用守卫：当会话历史中跨轮次重复调用相同工具时，即便总 token 数远低于自动压缩阈值，请求仍会被拒绝并返回 `Repetitive tool calls detected in the conversation history`。

当一次轮询循环结束后（例如反复查询任务状态 `queued` -> `running` -> `done`），被拒绝的工具调用序列依然留在会话历史中。后续即便是简单的追问，在不触发任何新工具调用的情况下也会继续失败。虽然 #18317 已经增加了建议执行 `/compress` 的提示，但压缩摘要请求（`ChatCompressionService.compress`）本身会重新发送同一份历史，因而也可能被同一个服务端守卫拒绝。

## 目标

- 当 provider 因重复工具调用拒绝模型请求时，即便低于常规 token 阈值，也自动尝试一次响应式会话压缩。
- 仅针对 `isRepetitiveToolCallsError` 匹配到的 provider 错误触发（提示词或回复中引用该文案、成功的重复工具调用、或无关 API 错误均不得触发压缩）。
- 摘要前在工作副本中本地折叠已完成的工具调用/结果对，避免压缩请求再次触发同一服务端守卫，同时保留状态变化、错误信息、最新结果以及待处理的用户请求，并保持原始会话记录（transcript）完好无损。
- 原子地应用有效摘要，并在安全条件下至多仅重试一次待处理的模型请求，尊重取消信号和既有审批状态，绝不重放已完成的工具调用。
- 防止摘要失败、后续重试或针对同一未恢复历史的后台通知触发递归恢复；在失败或再次被拒时停止并给出可操作指引，同时保留会话供手动恢复。
- 在 CLI（交互式 Ink、OpenTUI 与 headless 模式）以及 daemon/ACP 客户端展示恢复状态。

## 范围边界

- **范围内**：
  - 在 `packages/core/src/utils/errorParsing.ts` 中复用 `isRepetitiveToolCallsError` 进行 provider 错误识别。
  - 在 `packages/core/src/services/compactionInputSlimming.ts` 中实现纯函数式的工作副本已完成工具调用/结果折叠。
  - 在 `packages/core/src/services/chatCompressionService.ts` 中扩展压缩服务（`repetitiveToolCalls` 选项、跳过缓存共享与尾操作保留、允许短历史的有效摘要，以及在手动/主动冷压缩被同样拒绝时提供一次折叠重试）。
  - 在 `packages/core/src/core/llm-chat.ts` 中接入一次性响应式压缩与防递归锁存器。
  - 在 `packages/core/src/core/turn.ts` 中扩展 `CompactionTriggerReason`（新增 `'repetitive_tool_calls'`），并在 CLI 与 ACP/daemon 客户端展示恢复状态。
- **范围外**：
  - 移除或修改客户端侧循环检测策略。
  - 修改服务端阈值或在未经摘要的情况下直接改写已存储历史。
  - 自动多轮压缩重试循环或重新执行已完成工具。

## 方案设计

### 1. Provider 错误识别

在 `packages/core/src/utils/errorParsing.ts` 中新增 `getRepetitiveToolCallsErrorInfo(error)`，底层复用既有 `isRepetitiveToolCallsError(message)`。该辅助函数沿 `.cause` 链最多遍历 5 层，且在每一层上逐一检测错误可能携带的全部消息字段——`message`、`error.message`、`response.data` 与 `response.data.error.message`——而不是取第一个非空字段即返回，因此形如 `Request failed with status code 400` 的通用顶层消息不会掩盖嵌套 provider 载荷中的拒绝文案；同时提取链上的 HTTP 状态码。在 `LlmChat.sendMessageStream` 中，仅对 provider 错误触发响应式路径（排除取消中止、`LlmRequestPreparationError`、`InvalidStreamError` 以及本地工具参数停滞错误）。

### 2. 摘要前的工作副本本地折叠

在 `packages/core/src/services/compactionInputSlimming.ts` 中新增 `foldCompletedToolCallsForCompaction(history)`，通过 `SlimOptions.foldCompletedToolCalls` 启用：

- 仅作用于工作副本，绝不修改 `LlmChat.history` 或 JSONL transcript。
- 将 `model` 消息中已完成的 `functionCall` 与后续 `user` 消息中匹配的 `functionResponse` 配对（有 `id` 时按 `id` 精确匹配，无 `id` 时按 `name` 先进先出匹配）。未配对的调用或结果保持原样。
- 在工作副本中将已完成的调用/结果对替换为纯文本摘要，确保压缩摘要请求不再包含重复的 `functionCall` 轮次。
- 在每个连续的工具执行段内，按实际执行顺序输出调用与模型叙述，且仅折叠**相邻**且规范化签名 `(name, stableArgs)` 相同的调用：
  - 将连续相同的非错误结果折叠为编号区间（例如 `#1-#2: queued`）。
  - 保留每次状态变化（例如 `queued` -> `running` -> `done`）、每条错误结果，并显式标注某个签名最新一次结果（`(latest)`）。
  - 保证最终结果不同的两段历史折叠后仍可区分：`A -> B -> A` 的写入序列不会与 `A -> A -> B` 折叠成相同文本。
  - 保留非工具文本内容，并保持待处理的用户请求原样不动。
- 合并工作副本中相邻的同角色消息，确保对所有 provider 均保持合法的角色交替。

### 3. 压缩服务支持

为 `CompressOptions`（`chatCompressionService.ts`）与 `TryCompressOptions`（`llm-chat.ts`）新增 `repetitiveToolCalls?: boolean`（以及 `sourceHistory?: Content[]`，以便在不修改 `this.history` 的前提下排除末尾已入栈的普通待处理用户消息）：

- 将 `triggerReason` 置为 `'repetitive_tool_calls'`。
- 跳过提示词缓存共享（`canShareCache = false`），避免将刚刚被拒的原始前缀原样重发。
- 跳过 `findRetainedCompactionTail`，避免原始重复工具调用残留在压缩后历史中，并从 `historyForCompose` 剔除孤立尾部 `functionCall`。
- 在冷压缩输入与 `reduceColdInput` 中启用 `foldCompletedToolCalls: true`，并在实际发生折叠时置 `coldInputReduced = true`，使 token 统计走可见历史差值路径。
- 在短轮询历史场景下，只要 `newTokenCount < budgetWindow`，允许有效摘要通过（不因 `newTokenCount > originalHistoryTokenCount` 被误判为膨胀失败）。
- 在 `runColdCompression` 的异常捕获分支中，若非响应式压缩（如用户手动执行 `/compress`）本身在未折叠前被 provider 以重复工具调用拒绝，则在工作副本折叠已完成调用并至多重试一次冷压缩请求。

### 4. 原子提交、安全一次性重试与防递归锁存器

在发布候选摘要、触发 `PostCompact` 或使待处理的记忆提取失效之前，估算包含保留的用户消息和恢复提醒的完整重试历史。将服务端提示词计数中原始可见历史以外的部分（如系统指令和工具定义）加到完整重试历史的估算值上。没有输出空间时拒绝重试。计算输出预算时，取最终历史估算值和首次请求按压缩差值调整后的估算值两者中的较大值。上次请求中较低的服务端计数不能降低该下限。计入实际恢复的启动上下文后，统一限制输出上限。

在 `LlmChat.sendMessageStream`（`packages/core/src/core/llm-chat.ts`）中：

- 捕获 provider 重复工具调用错误后：
  - 安全门控：`!exactRoute`、`!reactiveCompressionAttempted`、`!self.repetitiveToolCallsRecoveryBlocked`、`!params.config?.abortSignal?.aborted`，且本次尝试尚未向下游交付任何正文或工具调用（`!streamYieldedContentChunk && !streamYieldedFunctionCall && transportContinuationText.trim().length === 0`）。
  - 向摘要侧查询传递定向 `customInstructions`（`REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS`），要求摘要明确保留原始用户目标、最新已完成工具结果，以及触发拒绝的重复调用模式与未解决阻塞点。
  - 若 `currentUserContent` 是位于 `self.history` 末尾的普通用户请求（不含 `functionResponse`），通过 `sourceHistory` 仅压缩其前置历史，提交时在 `[summary, ack]` 之后保留 `currentUserContent` 的浅拷贝（保留 prompt 元数据）并附带独立的 `<system-reminder>`（`REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER`），说明服务端拒绝原因并提醒模型不要重复停滞模式（同时原子写入 `recordCompression`）。
  - 若 `currentUserContent` 携带 `functionResponse`，则将包含该已完成工具结果的完整历史一起折叠并摘要；原子提交后保留 `currentUserContent` 中的非工具片段，并在末尾用户消息上附带同一条 `<system-reminder>`（若压缩后历史以 `role: 'model'` 结尾，则追加简短的用户续行消息及该提醒），确保所有 provider 都收到以 `user` 结尾、带明确纠偏指引且不重放已完成工具的合法重试请求。
  - 发出 `StreamEventType.COMPRESSED`（桥接为 `LlmEventType.ChatCompressed`）和 `StreamEventType.RETRY`，随后仅重试待处理的模型请求一次。
- 流中途纯叙述文本跳过与下次发送前的一次性延迟压缩（`LlmChat` 上的 `pendingRepetitiveToolCallsCompaction`，#23738）：
  - 当 provider 在已流出叙述文本（`!safeRepetitiveRetry`）且未交付任何工具调用（`!streamYieldedFunctionCall`）的情况下于流中途拒绝时，保持就地重试门控不变以避免重复输出已流文本；在 `!exactRoute`、`!self.repetitiveToolCallsRecoveryBlocked`、`!reactiveCompressionAttempted` 且本次发送尚未因 `stalled_tool_calls` 或 `repetitive_tool_calls` 压缩的前提下，置位 `pendingRepetitiveToolCallsCompaction = true`。
  - 在下一次非 `exactRoute` 发送前（`userContent` 入栈及任何输出流出之前）消费该标记，按 `stalledTools: true` 预发送路径强制执行一次重复调用压缩（在工作副本折叠已完成工具调用而不额外插入合成续行 `user` 轮次）并传入 `REPETITIVE_TOOL_CALLS_SUMMARY_INSTRUCTIONS`，将 `compressionInfo.triggerReason` 标记为 `'repetitive_tool_calls'`。
  - 将 `REPETITIVE_TOOL_CALLS_RECOVERY_REMINDER` 去重附加到 `userContent`；若 `userContent` 携带 `functionResponse`，则移除已折叠进摘要的工具响应并保留非工具片段（无非工具片段时使用 `REPETITIVE_TOOL_CALLS_CONTINUATION_PROMPT`）连同恢复提醒，避免产生孤立工具结果或连续 `user` 轮次。提交与落盘前校验主模型窗口预算，且不将重复调用压缩失败计入 `hardRescueFailureCount`。
  - 在任意成功落盘的 `COMPRESSED`（含手动 `/compress`）、`clearHistory()` 或模型成功完成时清零；`exactRoute` 发送与普通 `setHistory(...)` 均保留该标记。若延迟压缩失败、NOOP、被 `PreCompact` 拦截、压缩后超出窗口，或压缩后的紧接发送再次因重复工具调用被拒，则锁存 `repetitiveToolCallsRecoveryBlocked = true` 且不再重武装延迟标记。
- 防递归锁存器（`LlmChat` 实例上的 `repetitiveToolCallsRecoveryBlocked`）：
  - 当响应式重复工具调用压缩失败/NOOP/抛错，或压缩后的单次重试再次因重复工具调用被拒时，置为 `true`。
  - 阻止针对同一未恢复历史的重试或后续后台通知不断触发递归压缩。
  - 仅在模型轮次成功完成、`clearHistory()` 被调用，或历史被非响应式压缩 / `setHistory(...)` 显式替换时清零。
- 失败或再次被拒时：
  - 保持 `self.history` 原样（压缩失败时）并以可操作指引包装错误，同时保留 `Repetitive tool calls detected in the conversation history` 关键文案与 HTTP 状态码，确保 `parseAndFormatApiError` 与 ACP 的 `repetitive_tool_calls` 错误分类只追加一次 `REPETITIVE_TOOL_CALLS_HINT` 且不重复包裹。

### 5. CLI 与 daemon 客户端的恢复状态展示

在 `packages/core/src/core/turn.ts` 的 `CompactionTriggerReason` 中新增 `'repetitive_tool_calls'`，并在以下界面统一展示恢复提示：

- 交互式 Ink CLI：`packages/cli/src/ui/hooks/use-llm-stream.ts`（`handleChatCompressionEvent`）。
- 交互式 OpenTUI CLI：`packages/cli/src/ui/opentui/event-adapter.ts`（`chat_compressed`）。
- ACP / daemon 客户端：`packages/cli/src/acp-integration/session/session-display-formatting.ts`（`formatCompressionDiagnostic`，由 `Session.ts` 在收到 `LlmEventType.ChatCompressed` 时发送）。
- Headless CLI：`packages/cli/src/nonInteractiveCli.ts`（文本模式下输出到 stderr）及 `packages/cli/src/nonInteractive/io/BaseJsonOutputAdapter.ts`（为 `repetitive_tool_calls` 发出 `chat_compressed` 系统消息）。

## 设计决策与取舍

- **复用 `LlmChat` + `ChatCompressionService` 的既有响应式压缩链路**，而非另建恢复循环：与上下文溢出和 HTTP 413 恢复共享发送锁、取消处理、PreCompact/PostCompact 钩子、JSONL 记录、token 计数溯源与事件桥接。
- **在工作副本中按执行顺序折叠全部已完成调用/结果对，且仅折叠相邻重复项**，而非在整段内按签名归并：同时覆盖连续轮询（`get_status` x N）与交错轮询（`get_status` + `sleep` x N），确保摘要请求中不含任何 `functionCall` 轮次，并保留决定该段最终状态的先后次序。
- **仅在 `repetitiveToolCalls` 路径放宽 token 膨胀拦截（同时受摘要模型窗口与主模型自身窗口约束）**：短轮询历史原始 token 数可能少于结构化 `<state_snapshot>`，若沿用严格缩减检查会导致低于阈值时的恢复失败。独立的压缩模型窗口可能远大于主模型，因此提交回主模型历史的摘要还需受主模型窗口约束。
- **采用按会话锁存的防递归策略，仅在模型成功、压缩真正落盘或显式重置历史后清零**：防止后台通知或重试向同一未恢复历史追加用户消息后反复绕过长度检查而陷入死循环。普通的 `setHistory` 历史替换不会清零，因为微压缩与托管轮次水合走的是同一路径，却并未移除被拒绝的调用序列。

## 约束与风险

- **对 provider 文案的依赖**：触发判定仍复用 `isRepetitiveToolCallsError` 匹配 DashScope 文案；若服务端修改文案，自动恢复不会触发并退回原始错误展示。
- **短历史摘要质量**：工作副本将原始工具调用折叠为纯文本后依赖摘要模型输出有效 `<state_snapshot>`；既有空摘要与截断守卫可防止无效摘要覆盖历史。
- **折叠粒度的权衡**：工作副本中折叠全部已完成工具调用仅影响发给摘要模型的临时输入（不影响原始 transcript），以此换取对相邻及交错重复守卫的免疫。仅折叠相邻重复项在交错轮询场景下比整段按签名归并占用更多摘要输入，但整段归并会让最终结果不同的两段历史折叠成完全相同的文本，因此优先保证执行顺序。

## 验证计划与验收标准

1. **本地折叠单元测试**（`compactionInputSlimming.test.ts`）：
   - 覆盖结果变化（`queued`、`running`、`done`）、错误结果、最新结果保留、待处理用户请求保留、输入数组零变更，以及折叠后不含 `functionCall`/`functionResponse`。
2. **压缩服务单元测试**（`chatCompressionService.test.ts`）：
   - 验证 `repetitiveToolCalls: true` 会跳过缓存共享与尾操作保留、先折叠已完成工具调用、允许短历史摘要成功，并验证手动 `/compress` 在摘要请求本身被拒时可通过一次折叠重试恢复。
3. **响应式恢复与合成回归测试**（`llm-chat.test.ts`）：
   - 模拟 provider 重复请求 `get_status({"job":"demo"})` 并依次返回 `queued`、`running`、`done`；让 mock 拒绝所有包含重复序列的请求（包括未折叠的摘要请求）；发送追问最新状态后验证会话恢复、报告 `done` 且从未重放已完成工具调用。
   - 验证提示词引用报错文案、成功的重复调用、无关 API 错误不触发压缩。
   - 验证压缩过程中的取消信号能干净中止且不破坏历史。
   - 验证压缩失败、PreCompact 钩子阻断或压缩后仍被拒时给出可操作指引、保留会话，并阻断后续重试或后台通知的递归恢复，直至成功一轮或手动 `/compress` / `/clear`。
4. **CLI 与 daemon 状态展示测试**：
   - 验证 `session-display-formatting.test.ts`、`use-llm-stream` / `event-adapter` 以及 `BaseJsonOutputAdapter` / `nonInteractiveCli` 的恢复状态输出。
5. **构建与类型检查**：
   - 执行 `npm run build && npm run typecheck` 及 `packages/core` 与 `packages/cli` 的定向 vitest 用例。
