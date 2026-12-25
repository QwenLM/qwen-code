# Inbox Agent 第二阶段：基于冻结样本的确定性策略回放（S11）

[English](inbox-agent-phase2-s11.md) | [简体中文](inbox-agent-phase2-s11.zh-CN.md)

2026-12-23 · 本次增量在不应用候选策略的前提下，将它与当前配置对比。仅预览实时事件，无法判断某项改动是否会重复触发用户曾拒绝或撤销的动作。本次提供回放引擎与独立的 `POST /daemon/inbox/agent/learning/replay` 处理器。**守护进程尚未挂载该路由。**

## 范围与边界

- `packages/serve/src/inbox/policy-replay.ts` 与 `policy-replay.test.ts` 实现并验证纯内存对比。
- `packages/serve/src/routes/inbox-agent-learning-replay.ts` 与 `inbox-agent-learning-replay.test.ts` 定义并验证 HTTP 边界。挂载、账本读取、SDK 与界面接入另行完成。
- 回放不调用模型或 GitHub，不读取实时会话，不写文件，不消耗运行器预算，不修改 Settings。资格仅是基于历史证据的估计，不授予执行权限。真实执行仍需检查实时信任状态、目标可用性和容量。

## 输入与可复现性

`InboxReplayEpisode` 是独立于账本实现的只读样本投影。必填项为 `id`、`workspaceId`、`eventKind`、`prSignals`、`sessionOwnership`、`hadActiveWatch`、`humanAction` 与 `recordedAt`。还可传入 `proposedAction`、`proposedPlaybook`、`proposedMode`、`selectedTargetKind`、`outcome` 与 `policyIds`。历史策略 ID、自由文本和其他元数据不参与摘要计算。

`replayInboxPolicies` 先将 `authorizedWorkspaceIds` 与可选的 `workspaceIds` 过滤条件求交。剔除范围外的样本；指定时间窗口时，再剔除早于 `now - sinceDays * 86_400_000` 的样本。被排除的样本不影响明细、计数与摘要。

两份配置使用同一投影：信号去重排序，样本先按 `recordedAt` 再按 `id` 排序（相同时再比较 `workspaceId` 和规范投影），字符串比较不依赖语言环境，序列化时按对象键排序。`corpusDigest` 为语料的 SHA-256 十六进制摘要。报告 ID 为 `replay-` 加上对摘要、已排序的工作区范围及两份配置计算的哈希的前 16 个十六进制字符。时钟提供 `computedAt`，不额外参与 ID 计算。`computeInboxReplayCorpusDigest` 接收已完成范围过滤的语料。

## 匹配与护栏

主干的 `InboxFact` 最多携带一个匹配的 PR 信号。对 `pr_attention`，回放为每个不同的信号构造独立事实，将该样本的全部事实一起传给 `matchInboxPolicies`，**每份配置仅调用一次**。每个已知信号各自挂接匹配证据。这样动作与剧本按交集授权，模式取最严格值，覆盖不全时最高为 `assist`。缺失或未知的信号不带 PR 证据，不能授权执行。其他事件类型只需一个事实。多信号样本仍只计一次。

- 无策略命中时为 `off` 和 `unmatched`，不从空交集隐式获得授权。不同的非空指令导致 `conflict` 并阻止执行。未知事件、`permission_requested`、`question_asked`、`pr_ready_to_merge`、`daemon_issue` 与存在活跃监视的样本均不具备资格。
- `dismiss_event` 要求 `turn_completed` 或 `sub_session_completed`。`complete_case` 要求结果为 `completed`。`archive_session` 要求 `on_completion`、`agent_private`，并且为 `pr_merged_cleanup` 或结果为 `completed`。
- `create_session` 要求可行动且不含 `behind` 的 PR 提醒、`allowCreate: true`、`useWorktree: false`、未设置 `executionModelServiceId` 覆盖、策略非 `existing_only` 且归属为 `none`（`new_per_case` 时也允许 `developer`）。
- 只有**纯内存**模拟可在同样的 PR 信号限制下，为 `agent_private` 会话模拟 `dispatch_playbook` 派发 `diagnose_pr_readonly`。`INBOX_REPLAY_READONLY_PLAYBOOK_ID` 是协议字符串，不是已注册剧本。回放排除修改型剧本与 `resume_session`。不依赖生产诊断实现，不修改词表。
- 只有 `assist` 和 `automatic` 可允许执行。若候选允许执行而历史选择为 `reject`、`cancel`、`undo` 或 `none`，计为 `false_positive`。仅有 `defer` 或 `escalate_human` 不算执行。

## 报告语义

`InboxReplayReport` 分别统计命中、具备资格、动作精确匹配、冲突与误触发的样本数。`agreementRate` 为一致数除以命中数，保留四位小数（无命中时为零）。`estimatedHumanDelta` 为候选减基线的人工干预次数，仅自动执行免干预。`estimatedCallsSaved` 为基线减候选的规划机会数，包括被动选项。`modeShiftCounts` 报告 `toOff`、`toObserve`、`toAssist`、`toAutomatic` 和 `unchanged`；候选未命中或代理被关闭时转向 `off` 的样本计入 `toOff`，各桶之和始终等于 `sampleCount`。`redirect` 的 `agree` 表示候选不会重复原动作：仅当重定向到新会话且候选允许执行 `create_session` 时计为精确匹配；候选不允许任何执行时仍计为 `agree`，但不计入 `exactActionMatchCount`；若候选允许其他执行则计为 `disagree`。

汇总覆盖范围内全部样本。`samples` 最多包含 `MAX_INBOX_REPLAY_SAMPLES`（50）条。截断时依次优先保留 `false_positive`、`conflict`、`disagree`、`agree`、`unmatched`，组内保持语料顺序。

## HTTP 契约与后续接线

`registerInboxAgentLearningReplayRoutes(app, deps)` 是进程全局控制路由，按实时工作区授权过滤。在 `strictGate` 前设置 `Cache-Control: no-store`，并要求主监听器及其凭证。严格请求体为 `{settings, workspaceIds?, sinceDays?}`。`settings` 必须通过 `inboxAgentSettingsSchema`，包括注册剧本词表检查。`workspaceIds` 须包含 1–200 个不重复、非空白且无控制字符的 ID；`sinceDays` 为 1 到 365 的整数。

- `400`：请求体或配置非法，包括未注册剧本。在读取快照前拒绝。
- `401`：严格门禁拒绝。`403`：监听器或凭证不符，或候选配置、过滤条件越权。策略工作区 ID 必须在候选配置范围内。
- `503`：快照或回放不可用。`200`：返回报告，不原样返回存储的样本或配置。

后续接线必须通过 `InboxAgentLearningReplayDeps` 注入实时门禁、令牌及每次新取的 `InboxAgentLearningReplaySnapshot`，其中包含已授权工作区 ID、基线配置与样本。不得回退到其他工作区。策略提案可通过 `ReplayInboxPoliciesInput` 与 `InboxReplaySettings` 直接调用 `replayInboxPolicies`。

## 验收检查

在 `packages/serve` 运行 `npx vitest run src/inbox/ src/routes/inbox-agent`。信号换序或重复不得绕过第二条限制、改变摘要或重复计数。验证负向动作、冲突、部分覆盖、未知信号、工作区与时间过滤、明细截断。使用隔离的本地回环 Express 监听器，要求合格的 `create_session` 候选真实返回 `200`，报告含一次精确匹配与一次误触发；同时验证拒绝与故障响应，确认存储数据未变。这不代表已验证真实守护进程挂载。
