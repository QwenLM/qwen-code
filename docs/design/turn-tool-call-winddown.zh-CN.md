# 单轮工具调用预算软预警与撞限无工具收尾（Wind-Down）

[English](./turn-tool-call-winddown.md)

- **状态：** 草稿
- **影响范围：** `packages/core`、`packages/cli`、`packages/serve`

## 问题背景

当一轮接近 `model.maxToolCallsPerTurn`（默认 1,000）时，模型收不到剩余工具调用预算正在缩小的任何信号。在真实生产会话 `8ce79b0f-c1ad-4a8a-b021-83658514a600` 中，模型调研 34 分钟后，恰在准备进入落盘实施的第 1,000 次工具调用时被 `TURN_TOOL_CALL_CAP` / `loop_detected` 硬中断，原因有两点：

1. **过程无感知：** 第 800–999 次工具调用期间，系统没有注入剩余预算提醒，模型持续探索。
2. **终点无缓冲：** 超过上限时立即丢弃工具批次并以 `-32603` / `loop_detected` 报错结束，模型没有最后一次机会向用户总结 35 分钟的调研成果。

## 目标

- 在本轮累计工具调用数跨过软预算阈值后，于下一次工具结果轮注入一条简短 `<system-reminder>`，同时覆盖 Core `LlmClient` 路径与 ACP/daemon 会话路径。
- 撞限结束时先尝试 **1 次** 无工具（`tools: []`、`toolConfig: undefined`）的收尾模型请求，要求模型仅输出文本交接总结。
- 收尾请求不可重试、不可切换模型、不可触发压缩、禁止工具调用，并拦截空文本与工具尝试；任何失败都干净回退到 Slice 1 原有的 `TURN_TOOL_CALL_CAP` / `loop_detected` 错误契约。
- 收尾成功时，将总结作为本轮最终回复展示/记录，保留 `TURN_TOOL_CALL_CAP` 遥测，并显示“已达上限、已暂停并完成收尾总结、可发送新指令继续”的可见提示。
- 不破坏 Slice 1 已建立的契约（`DEFAULT_CAP`/`EXPLICIT_CAP`、`toolCallSummary`、Web Shell 快捷恢复按钮、`create_sub_session` 汇报）。

## 非目标

- 撞限后的自动重试或盲目重放原始 prompt（`loop_detected` 保持不可重试）。
- 修改 `model.maxToolCallsPerTurn` 语义或将其暴露到设置弹窗。
- 将收尾轮次扩展到子代理（`agent-core.ts`）、Hosted Harness 预准备请求恢复路径或 `packages/qwen`（见“风险与范围说明”）。

## 设计方案

### 1. 预算软预警（85% / 95%）

- `packages/core/src/services/turn-tool-call-cap.ts` 新增 `getTurnToolCallBudgetThresholds(limit)`：按 **85%** 与 **95%** 两个比例计算 `Math.floor(limit * ratio)`，仅保留满足 `0 < threshold < limit` 的阈值并去重：
  - `limit = 1000` → `[850, 950]`；`limit = 10` → `[8, 9]`。
  - 极小上限 `2..5` 仅产生一个阈值（`[1]`..`[4]`）；`limit = 1`、`<= 0` 或 `Infinity` 不产生预警，因此一次调用绝不会连续触发两条提醒。
- `formatTurnToolCallBudgetWarning(used, limit)` 生成简短的 `<system-reminder>`，包含 `used / limit`、剩余次数，以及“优先收敛到请求交付物（直接实施或总结已验证进展），避免继续探索式重复读取”的指引。
- `TurnToolCallBudgetWarnings` 维护已投递阈值与已提交阈值：
  - 每个阈值每轮只触发一次；单批跨过多个阈值时合并为一条提醒（使用最高跨越阈值）。
  - `TurnToolCallCap` 在 `Finished` 时 `commit`、在 `Retry` 时 `rollback`，与 Slice 1 的 `committed` 回滚语义一致：未提交尝试中投递的预警随该尝试回滚，已提交调用的预警保持不变。
  - `TurnToolCallCap.reset()` 同步清零预警状态。
- `TurnToolCallCap.takeBudgetWarning()` 在本轮未超上限时按阈值返回一次提醒文本。
- **Core 路径：** `LlmClient.sendMessageStream`（`packages/core/src/core/client.ts`）将预算提醒注入委托给同级聚焦模块 `packages/core/src/core/client-turn-tool-call-winddown.ts` 中的 `appendWarning`。它在组装包含至少一个 `functionResponse` 的 `SendMessageType.ToolResult` 请求时调用 `takeBudgetWarning()`，并把提醒追加在消息末尾（所有 functionResponse 与现有记忆提醒之后），保持 call/response 配对完整且不影响 prompt cache 前缀。
- **ACP 路径：** 正常共享循环的工具结果轮同样经过 `LlmClient`，自动获得同一注入。ACP 恢复提问 / 直接 `runToolCalls` 路径（`packages/cli/src/acp-integration/session/Session.ts`）委托给 `packages/cli/src/acp-integration/session/session-turn-tool-call-winddown.ts`：该模块以 `DaemonToolLoopState` 对象为键在 `WeakMap` 中维护 `TurnToolCallBudgetWarnings` 与待投递提醒；`recordDaemonToolCalls` 记录预警，恢复路径通过 `insertAfterFunctionResponses` 将待投递提醒插入 `functionResponses` 之后。新建 `DaemonToolLoopState`（`createDaemonToolLoopState`，含 `resetToolLoopState`）不带任何预警状态，符合重置清零契约。共享响应块辅助（`beginChannelDeliveryResponseBlock`、`appendChannelDeliveryResponseText`、`rewindChannelDeliveryResponseBlock`、`commitChannelDeliveryResponseBlock`）也位于该模块，用于让 `Session.ts` 保持在生产文件体积预算内。

### 2. 撞限无工具收尾轮次（Wind-Down）

#### 触发条件与适用范围

- `LlmClient` 在 `TurnToolCallCap.check(event)` 因 `ToolCallRequest` 触发（或收到已有的 `LoopDetected` 事件）时记录撞限；在发起新请求前先关闭当前响应流，释放 chat 发送锁。
- 仅在以下条件全部满足时尝试收尾：
  - 撞限由 `ToolCallRequest` 触发且 `loopType === TURN_TOOL_CALL_CAP`；
  - signal 存在且未中止；
  - 不属于重试 / Goal / 侧问等特殊限制路径（排除 `SendMessageType.Retry`、`SendMessageType.Goal`、`goalPermit`、`isConcurrentSideQuery`）；
  - 当前请求具备上下文窗口预算（在 `LlmChat` 内校验：不处于 hard 上下文层级且上下文窗口为有限正数）；
  - 当前请求本身不是收尾请求（收尾请求不携带工具并设置 `turnToolCallWindDown`）。
- 超限批次仍不执行：待执行调用被丢弃，收尾轮次清空调用方调用数组，并沿用 Slice 1 的 preparation / skipped tool UI 提示。

#### 无工具请求与约束

- `LlmClient.runTurnToolCallCapWindDown(promptId, stop, signal, modelOverride)` 是可复用包装方法，供 Core 撞限分支与 ACP `Session` 恢复路径共用，其实现位于 `packages/core/src/core/client-turn-tool-call-winddown.ts`。它通过 `formatTurnToolCallCapWindDownRequest(stop)` 构造用户指令，只要求输出简洁文本交接总结（已完成的修改/验证、关键确认结论、剩余工作与阻塞/下一步建议），并明确禁止调用工具。
- 发起 1 次 `Turn.run`，携带 `turnToolCallWindDown: true`、`throwErrors: true`、`requestConfig: { tools: [], toolConfig: undefined }`。
- `LlmChat.sendMessageStream`（`packages/core/src/core/llm-chat.ts`）通过 `packages/core/src/core/llm-chat-turn-tool-call-winddown.ts` 的状态与守卫辅助处理 `turnToolCallWindDown`：
  - 跳过 stalled-tool 观察与压缩，将压缩状态强制为 `NOOP`；若缺少上下文窗口预算则在写入历史前拒绝请求。
  - 复用 `withoutTools()`（`tools: []`、`toolConfig: undefined`），传入 `singleAttempt`（禁止流建立重试），并直接抛出首个错误（不重试、不切换模型、不触发响应式压缩）。
  - 通过 `attemptsTool()` / XML 工具调用守卫拦截工具尝试；拒绝空可见文本（包括仅有 thought 的响应）；抑制流式分片输出，仅在校验通过后输出一个聚合答案分片与携带 usage 的延迟 finish 分片。
  - 若请求未成功提交，在 `finally` 中回滚收尾用户消息（及可能产生的部分模型条目）；`LlmClient` 另以历史长度快照兜底非 `LlmChat` 实现。
- `client-turn-tool-call-winddown.ts` 的校验器（`run`）只接受 `Content`、`Thought`、`Citation`、`Finished` 事件，要求存在非空白 `Content`，并将工具请求、错误、取消、重试、模型回退或空文本一律视为失败。

#### 成功与回退语义

- **成功：** 收尾事件回放到正常事件流（内容正常展示/记录，`Finished` 设置结束原因与 usage）。`LlmClient` 发出同时带有全部 Slice 1 `LoopStopDetail` 字段与 `turnToolCallCapWindDown: true` 的 `LoopDetected` 事件；撞限时记录的 `TURN_TOOL_CALL_CAP` 遥测保持不变；交互以 `ok` 结束并正常返回 turn。`LoopStopDetail.turnToolCallCapWindDown` 仅存在于实时事件，不落盘为 turn 错误。
- **回退：** 若收尾不可用、抛错、尝试工具或未产出文本，则不输出任何收尾事件，`LlmClient` 原样发出原 `LoopDetected` 值，完整保留 Slice 1 的 `loopReason`、`toolCallCount`、`toolCallLimit`、`toolCallSummary`、`loop_detected` 错误码与 `turn_result` 错误语义。
- 优雅标记复用既有停止事件，因此各消费端在执行已产出工具调用前仍会先停止，再把该停止视为“已暂停的完成态”：
  - **ACP `Session`：** `#runSharedRound` 通过 `session-turn-tool-call-winddown.ts` 的 `finishGracefulSharedRound` 将优雅 `loop_detected` 视为正常轮次结果：清空 `functionCalls`/`toolRequests` 确保跳过批次不执行；通过 `emitNotice` 发出 `formatTurnToolCallCapWindDownNotice` 可见提示；返回 usage/响应块且 `stoppedOnItsOwn: false`；prompt 以 `stopReason: 'end_turn'` 结束；`turn_result` 记录为 `completed` 且 `resultText` 为总结文本（不再是 `loop_detected` 错误，因此不影响 Web Shell 快捷恢复错误卡片与 `isRetryableTurnErrorKind`）。ACP 恢复路径在 `#preserveStoppedToolRun` 之后调用 `runRestoreTurnToolCallCapWindDown`（复用同一 `LlmClient.runTurnToolCallCapWindDown` 请求），保证 skipped call/response 配对在历史中保持完整。
  - **TUI（Ink/OpenTUI）：** 格式化器展示暂停提示而非循环错误；`mod-session` 不再把该 mod turn 标为失败；TUI 跳过 mod 错误收尾；`loopDetectedRef` 仍阻止已产出工具调用被调度。
  - **Headless CLI：** 优雅停止不进入循环错误状态；输出提示（TEXT 写 stderr，JSON/STREAM_JSON 发出 `turn_tool_call_cap_winddown` 系统消息）；将本轮 stop reason 改写为 `completed`，跳过工具执行，并以 `is_error: false`、`terminal_reason: 'completed'` 成功退出。
  - **Hosted Harness（本地客户端正常路径）：** 优雅停止不再转换为 `HostedLoopDetectedError`；总结文本/parts 成为 turn 输出，跳过调用不执行。

## 关键决策与权衡

- **85% / 95% 阈值 + 向下取整 + 去重：** 与生产示例（`850 / 1000`，剩余 150 次）一致，给出两次收敛机会，同时避免极小上限（`1..5`）一次触发两条提醒。
- **复用既有 `LoopDetected` 停止事件并附加仅实时标记：** 所有消费端本就据此在执行工具前停止；标记可区分“成功暂停并总结”和错误，同时无需新增并行协议变体。
- **在 `LlmChat` 内复用 stalled-tool 的 `StalledToolError` 哨兵：** 它已内置单次尝试、不切换模型、不压缩、分片抑制、工具尝试与空文本守卫；收尾模式只新增模式标记、历史回滚与结束原因延迟输出。
- **回退与 Slice 1 字节级一致：** 失败时发出完全相同的 `LoopDetected` 值与错误负载，保证既有恢复卡片、遥测与测试继续有效。

## 风险与范围说明

- **子代理 `agent-core.ts`：** 子代理在自己的 `Turn` 循环上直接使用 `TurnToolCallCap`，撞限仍以 `loop_detected` 结束；本切片未为其启用软预警与收尾轮次。
- **Hosted Harness 预准备请求恢复：** 正常本地客户端路径支持优雅停止，但预准备请求恢复计数（`countPreparedHostedToolCall`）仍只上报错误态上限停止，不发起收尾请求。
- **`packages/qwen` 对等性：** `packages/qwen` 尚未实现 `maxToolCallsPerTurn`；`turnToolCallCapWindDown` 与软预警字段均为可选增量，对未提供方优雅降级。
- **连续 user 消息：** 撞限丢弃模型响应后，收尾指令可能紧随上一条 user/tool-result 消息；现有各 provider 转换器会合并/处理连续 user 消息，且收尾失败会回滚该指令。

## 验收标准

1. 在有限正数上限下，工具结果轮在跨过 85% / 95% 阈值时最多各收到一条 `<system-reminder>`，包含 `used / limit` 与剩余次数，并在 Core 与 ACP 路径都位于 `functionResponse` 之后；极小上限（`1..5`）阈值去重，`0`/`Infinity` 不触发；`TurnToolCallCap.reset()` 与新建 `DaemonToolLoopState` 都会清零预警状态；provider 重试回滚可恢复未提交预警状态。
2. 当工具批次跨过上限时，超限批次仍被跳过；仅在可触发、未中止、非重试/Goal/侧问且具备上下文预算的请求上尝试 1 次无工具（`tools: []`、`toolConfig: undefined`）收尾请求，且该请求不可重试、不可切换模型、不可触发压缩。
3. 收尾成功时展示/记录总结，保留 `TURN_TOOL_CALL_CAP` 遥测并在停止事件上标记 `turnToolCallCapWindDown: true`，展示暂停并已总结的提示；Core、ACP/Web Shell bridge、TUI 与 headless 均以 `end_turn` / `completed` 语义收尾，且任何跳过的工具调用都不执行。
4. 收尾返回空文本、尝试工具（结构化或 XML）、出错或缺少上下文预算时回滚历史，并回退到与 Slice 1 完全一致的 `TURN_TOOL_CALL_CAP` / `loop_detected` 错误负载与 `turn_result` 错误契约。
5. Slice 1 契约（`DEFAULT_CAP`/`EXPLICIT_CAP`、`toolCallSummary`、Web Shell 快捷恢复按钮、`create_sub_session`）保持通过；`npm run build`、`npm run typecheck`、受影响包定向 vitest、oxlint、eslint 与 prettier 检查全部通过。
