# AUTO 审批统计

[English](auto-approval-stats.md) | [简体中文](auto-approval-stats.zh-CN.md)

## 问题与现状

S1 定义了 `AutoApprovalSnapshot`，其中包含稳定的审查 `id`、已应用的 `source` 与 `result`、总 `durationMs`，以及包含模型/状态/耗时和可选 token 计数的 classifier `stages`。S5 按会话聚合这些生命周期快照，统计 AUTO 审批成本、延迟和结果。现有模型 telemetry 不适合作为输入：classifier side query 可以在计时上归属于拥有它的工具，但普通会话模型请求不能计入 AUTO 审批工作。现有 token ledger 还会把缺失 usage 归一为零，这与 S1 对 unknown token 的语义冲突。

有会话 ID 时，`CoreToolScheduler`（通过 `AutoApprovalReviews` 回调）与 ACP `Session.runTool` 将发布的 AUTO 快照转发到 `uiTelemetryService.recordAutoApproval(sessionId, callId, snapshot)`。聚合结果通过 core telemetry API 查询，不在 `/stats` 中展示。由于 `AutoApprovalSnapshot` 不携带会话或工具调用身份，调用方在记录快照时必须显式提供归属。

## 目标

- 提供按会话归属、可查询的 AUTO 审查内存聚合。
- 按 `(sessionId, toolCallId, snapshot.id)` 只统计一次，并用最新快照覆盖旧帧。
- 统计审批成本和延迟，不把普通主模型或子代理请求混入 AUTO 统计。
- 保持缺失 token 为缺失，同时保留真实的零值。
- 处理 fast-path/no-model、classifier `fast`/`thinking`/`main`、`blocked`、`fallback`、`cancelled`、`unavailable`、不完整的 `reviewing` 帧、乱序记录、重复帧和跨会话隔离。

## 范围边界

包含：

- `packages/core/src/telemetry/**` 下由 telemetry 持有的新聚合与记录类型。
- 复用现有 `UiTelemetryService` 的会话/实时/reset/replay 边界，增加会话状态和查询方法。
- 聚合与服务生命周期行为的 core 测试。
- 本双语设计文档和 S5 测试计划。

排除：

- classifier 或 `autoMode` 决策逻辑的修改。
- SDK、CLI 展示、Web Shell、ACP transport、transcript 持久化、网络 telemetry、usage dashboard UI 或公开 usage-history record schema 的修改。
- 参数、用户输入、思维链、原始模型错误或 classifier 文本的存储。
- 把缺失 token 推断为零，或从通用 API 事件推导 AUTO 统计。

## 方案

### 记录边界

新增仅接受以下内容的 telemetry 记录方法：

- `sessionId`
- `toolCallId`
- `snapshot: AutoApprovalSnapshot`

`sessionId` 用于选择会话所属的 store，store 内部保留工具调用 ID 和快照。记录器拒绝空的归属标识和无效的快照身份/指标值。快照会复制到聚合状态中，因此调用方之后的对象变更不会改变已记录统计。不接受或保留请求 payload、模型响应文本、错误对象、工具参数或用户输入。

### 去重与覆盖

`UiTelemetryService` 按会话持有 map，再按 `toolCallId` 和 review `id` 建立键。终态快照不会被之后迟到的 `reviewing` 帧回退，因为生命周期帧可能乱序到达；除此之外同一键上的记录会覆盖已有记录。聚合从当前记录计算，因此 `reviewing` 帧可见，但终态快照到达后不会重复增加一个审查。重复快照对聚合而言是 no-op。同一工具调用和 review ID 在另一个会话中是独立记录。

### 聚合形状

查询返回防御性复制的会话快照，包含：

- `reviewCount`
- `fastPathCount`，统计 `fast-path:shell` 和 `fast-path:non-shell` 两种来源
- `noModelCount`，统计最新快照中 `stages` 为空数组的所有审查，不区分来源或结果
- `unavailableCount`，统计包含 `unavailable` 阶段或带有 `classifier_unavailable` / `consecutive_unavailable` 原因码的审查。熔断跳过分类器且无阶段的审查同时计入 `unavailableCount` 和 `noModelCount`。
- `classifierStageCounts`，统计存在于最新快照中的 `fast`、`thinking`、`main` stage
- `approved`、`reviewing`、`blocked`、`fallback`、`cancelled` 结果计数
- `totalDurationMs`，只累加存在且有效的审查 duration
- `input`/`output`/`total` token 可选总计；只累加提供了对应字段的快照；缺失值不会贡献零，聚合字段在没有任何快照提供时保持缺失
- `incompleteCount`，统计仍为 `reviewing` 或包含 running stage 的审查

聚合不包含每个审查的原始快照列表，也不包含错误或 prompt 内容。stage 状态为 `unavailable` 时计入 unavailable；snapshot result 为 `fallback` 时计入 fallback；其它 result/source 值仍可通过有界计数查询，但不凭空创造额外分类。

### 会话生命周期

`getAutoApprovalStatsForSession(sessionId)` 只读取该会话。`resetSession`、`removeSession`、`reset` 以及 replay 回滚会按照现有 `UiTelemetryService` 生命周期恢复对应 AUTO 状态。本切片只保留内存状态，不新增网络 reporter 或磁盘 schema。

## 设计决策与理由

- **扩展 `UiTelemetryService`，而不是通用模型 metrics。** 它已经负责会话 bucket、live/replayed 边界、reset 和 replay 回滚。将 AUTO 审批放在独立字段中可以防止 classifier usage 增加普通模型计数。
- **要求显式提供会话与工具调用归属。** S1 快照有意不包含会话和工具 ID。通过 prompt ID 或全局状态推断会在跨会话和并发调用时产生错误归属。
- **最新可用快照胜出，并保护终态。** 生命周期帧是进度更新，而不是独立审批。按稳定 review ID 替换可以避免重复统计 duration 和 token，同时终态结果不能被迟到的 `reviewing` 帧回退。
- **token 总计保持可选。** 真实零值被保留；unknown 字段从聚合中省略，而不是转换成零。
- **不持久化聚合结果。** transcript 中已有的快照可供展示，但 S5 不在重启后从 transcript 或 usage 历史重建统计。usage 记录缺少审查标识，并会将未知 token 数归一为零。

## 受影响文件

- `packages/core/src/telemetry/auto-approval-stats.ts` — 记录校验与聚合计算。
- `packages/core/src/telemetry/uiTelemetry.ts` — 会话状态、查询以及 reset/replay 生命周期接入。
- `packages/core/src/telemetry/index.ts` — core telemetry 导出。
- `packages/core/src/telemetry/auto-approval-stats.test.ts` — 聚焦聚合测试。
- `packages/core/src/core/coreToolScheduler.ts` — 提供活跃会话 ID，缺失时从配置读取。
- `packages/core/src/core/openaiContentGenerator/converter.ts` — 缺失的 OpenAI token 字段保持缺失，不再默认为零（通用 usage 上报的唯一变化）。
- `packages/core/src/core/baseLlmClient.ts` 和 `packages/core/src/utils/sideQuery.ts` — 向审查回调传递 side query 响应的模型/用量；通用 usage 上报不变。
- `packages/core/src/permissions/auto-approval.ts` — `AutoApprovalReviews` 在创建审查时确定归属，传给 `onSnapshot(request, snapshot, sessionId)`。
- `packages/core/src/permissions/auto-approval.test.ts` — 验证同一审查的所有帧都归属于创建审查时捕获的会话。
- `packages/core/src/core/coreToolScheduler.auto-approval.test.ts` — 验证调度器在会话切换时的记录归属。
- `packages/cli/src/acp-integration/session/Session.ts` — ACP 在创建审查时独立捕获会话 ID。
- `packages/cli/src/acp-integration/__tests__/acp-agent-mocks.ts` 和 `packages/cli/src/acp-integration/session/session-todo.test.ts` — ACP telemetry mock 与记录测试。

## 约束与风险

- 会话内没有条数上限或单条淘汰。每个不同的 `(toolCallId, snapshot.id)` 保留一份快照及阶段数组副本，直到 `resetSession`、`removeSession` 或 `reset`。更新会替换该副本；长会话内存占用随不同审查数线性增长。回放回滚时恢复原会话桶。
- 聚合不会把 `approved` 解释为执行成功；之后的权限门禁（例如确认时的模式切换或一次性人工确认）和工具执行状态都不属于快照契约。
- unknown token 可能使聚合中的单个 token 总计不能与普通 usage 总计直接比较；这是有意的语义，并已在文档中说明。

## 验证计划

- 在根目录运行 `npm run build && npm run typecheck` 后，在 `packages/core` 运行 `npx vitest run src/telemetry/auto-approval-stats.test.ts src/telemetry/uiTelemetry.test.ts src/core/coreToolScheduler.auto-approval.test.ts src/permissions/auto-approval.test.ts`。确认 `getAutoApprovalStatsForSession(sessionId)` 对重复帧只计一次，重置会清除目标会话的统计。
- 在 `packages/cli` 运行 `npx vitest run src/acp-integration/session/session-todo.test.ts`。确认 ACP 按归属会话和调用 ID 记录这次 Auto 审查，且不发送工具审批更新。
- 实现后完整检查 diff 两遍，包括 scheduler 和 ACP 记录回调。

## 验收标准

- 会话查询能为 fast-path/no-model、classifier fast/thinking/main、blocked、fallback、cancelled 和 unavailable 报告正确的计数与耗时。
- 同一 review 的重复和乱序帧不重复计数；最新快照提供 duration、stage、result 和 token。
- 两个会话即使 tool-call/review ID 相同也保持隔离。
- reviewing/running 帧会标记为 incomplete，之后的终态帧会覆盖它们。
- 缺失 token 仍然缺失；显式零 token 仍然为零。
- 通用 API/model telemetry 永远不会贡献到 AUTO 审批统计。通用 usage 上报仅有一处变化：缺失的 OpenAI token 字段保持缺失，不再默认为零（显式零值及与非零 total 并存的占位零值保持原有语义）。
- 聚焦 core 测试、typecheck、格式化和 build 通过；不增加网络上报或 UI。

## 待决问题

- 历史 dashboard 展示需要怎样的持久化和 replay 契约？
