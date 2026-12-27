# Inbox Agent Copilot 规划器（切片 C2）：Layer 0 聚类与类型化动作规划

[English](inbox-agent-copilot-planner.md) | [简体中文](inbox-agent-copilot-planner.zh-CN.md)

## 状态

已实现（仅包含切片 C2 的核心规划器模块与单元测试；HTTP 路由接线、SDK 类型、执行端点与 Web Shell 界面不在本切片范围内）。

## 问题陈述

现有的只读收件箱分诊模块（`packages/cli/src/serve/inbox/triage.ts`）每次模型调用最多处理 24 条事件，且仅输出参考性的分组文案（`human | watch | info`）。在真实多工作区 daemon 负载下存在两个瓶颈：

1. **配额饥饿**：数百条常规 `pr_merged_cleanup` 事件、正在活跃处理的会话（`busy`/`waiting`/`watching`）、观察者角色 PR 通知（`review`/`verify`）以及同一 PR URL 在多会话间的重复绑定，会在真正需要处理的 `pr_attention` 或错误事件进入模型前就占满 24 条 LLM 窗口。
2. **缺少结构化动作提案**：用户仍需手动将分诊摘要转化为具体操作；而若直接由 LLM 生成自由文本提示词或 shell 命令，则会让目标会话暴露在提示词注入与不安全自动化风险之下。

## 目标与范围边界

### 目标

- 在进入 24 条模型批次上限*之前*，通过 **Layer 0**（`packages/cli/src/serve/inbox/cluster.ts`）对收件箱事件进行确定性去噪、活跃抑制与 PR URL 聚类。
- 基于**封闭动作目录**与**服务端受控 playbook 模板**（`packages/cli/src/serve/inbox/plan.ts`）生成严格类型化的动作提案，并实施本地 fail-closed 策略校验。
- 通过仅以校验后的正整数 PR 编号（`{ prNumber }` 或同会话合并 `{ prNumbers }`，上限 `MAX_PROMPT_PRS = 8`）参数化渲染服务端规范模板生成 `promptPreview`，在架构层面杜绝对目标会话的提示词注入。
- 保证全量事件覆盖不变量（`groups` 与 `actions` 恰好覆盖每个唯一输入事件 ID 一次），并在模型失败或返回非法输出时优雅降级。

### 非目标（切片 C2 范围之外）

- 执行动作（归档会话、向会话派发提示词或操作 git worktree）。
- 自动合并 PR、自动批准权限/提问，或生成自由形式 shell 命令。
- 修改 `events.ts`、`collector.ts`、`triage.ts`、`conversation.ts`、`routes/inbox-agent.ts`、`sdk-typescript` 或 `web-shell`。

## 方案设计

### 1. Layer 0 确定性去噪与聚类（`packages/cli/src/serve/inbox/cluster.ts`）

`clusterInboxEvents(events, evidenceByEventId)` 对去重后的事件（按最新 `occurredAt` 胜出；同时间戳下 `permission_requested` 与 `question_asked` 优先）执行四阶段确定性流水线：

1. **身份核验与唯一 PR 匹配**：仅当 `evidence.workspaceId === event.workspaceId && evidence.sessionId === event.sessionId` 时采信 `evidenceByEventId` 中的证据。关联 PR 证据（`matchEventPrEvidence`）要求在 `evidence.prs` 中存在唯一的 `(eventId, version)` 匹配项。
2. **L0 确定性清理归档分离（`autoCleanEvents`）**：将满足以下全部条件的 `pr_merged_cleanup` 事件分离出来：具备受信任且通过校验的证据、`state === 'idle'`、`watching === false`（watch 探测失败或未知时同样按已监视 fail-closed）、同一会话不存在未合并的非观察者 Open PR（`!sessionHasOpenPr(evidence)`）、存在唯一 PR 匹配且 `pr.status !== 'human'` 且满足 `pr.signal === 'merged'`（或旧式 `pr.signal === undefined && pr.status === 'clear'`），以及 `!hasWorktree || worktreeRemoved === true`。仍带有未清理活跃 worktree（`hasWorktree && !worktreeRemoved`）的已合并 PR **不会**进入自动清理，而是留在 `modelCandidates` 中，以便规划器在会话无 Open PR 时提出 `post_merge_worktree_cleanup`。
3. **活跃与观察者抑制（`suppressedEvents`）**：对满足 `evidence.state === 'busy' || evidence.state === 'waiting'`、满足 `effectiveWatching(event, evidence, pr) === true`（`pr_attention` 优先使用 PR 级 `pr.watching`，其余事件使用会话级 `evidence.watching`）、同会话仍存在未合并非观察者 Open PR 的 `pr_merged_cleanup`（`'Session has open pull request'`），或唯一匹配 PR 的 `role === 'review' || role === 'verify'` 的 `pr_attention` 事件进行抑制。硬阻塞项（`permission_requested`、`question_asked`、`pr_ready_to_merge`、`daemon_issue`、未知事件类型、缺证据、`evidence.state === 'human'`、缺少唯一 PR 证据的 `pr_*` 事件，或 `pr.status === 'human'` 的 `pr_merged_cleanup`）**永不**被抑制。
4. **PR URL 聚类（`clusters`、`clusteredDuplicates`、`modelCandidates`）**：
   - `canonicalPrUrlKey(url)` 大小写不敏感地归一化主机与路径，去除查询串、片段、尾斜杠以及 `/files`、`/commits`、`.diff`、`.patch` 后缀，严格线性时间 $O(n)$，不使用可能导致灾难性回溯的正则。
   - 剩余可聚类事件（排除 `permission_requested`、`question_asked` 与 `evidence.state === 'human'`）按归一化 PR URL 归组为 `InboxPrCluster`，记录 `clusterId = sha256(canonicalUrl)`，并区分 `ownerEventIds` 与 `observerEventIds`。
   - 每个 PR 聚类仅保留优先级最高的 1 个代表进入 `modelCandidates`（排序：已证实人工阻塞项 > 有证据的 `pr_attention` 且 `create` > `other` > 观察者 > 信号严重度 > 有证据的错误/清理/完成事件 > 缺证据或未知类型兜底 > 更新的 `occurredAt` > 字典序 `id`），确保缺证据项不会把有证据的可执行事件挤出 24 条 LLM 槽位，且同一 PR 在多会话间的重复绑定只消耗 1 个槽位。
   - `stats: InboxPlanStats` 满足精确划分不变量：`totalEvents === autoCleanCandidates + suppressedActiveCount + clusteredCount + modelCandidates.length`。

### 2. 类型化动作目录与 Fail-Closed 规划器（`packages/cli/src/serve/inbox/plan.ts`）

#### 封闭动作目录

- `InboxActionKind`：`'archive_session' | 'dispatch_playbook' | 'escalate_human' | 'defer'`
- `InboxPlaybookId`：
  - `'resolve_pr_conflict'`
  - `'investigate_pr_ci'`
  - `'address_pr_review'`
  - `'post_merge_worktree_cleanup'`
  - `'retry_transient_error'`
  - `'summarize_sub_session'`
- `renderPlaybookPrompt(playbookId, ctx?)`：服务端持有的规范模板查表。仅允许传入经校验的正安全整数（`prNumber` 或最多 `MAX_PROMPT_PRS = 8` 个去重 `prNumbers`）；任何不可信文本（`summary`、`title`、`tailExcerpt`、`failingChecks`、模型文案）均不参与插值。
- `computeActionId(input)`：对规范 JSON 元组 `[kind, workspaceId ?? null, sessionId ?? null, eventId, eventVersion, playbookId ?? null]` 计算确定性 `sha256` 十六进制摘要（当同会话合并产出 `> 1` 个 PR 的多 PR 动作时，追加排序后的 `prNumbers` 数组，避免陈旧的单 PR 批准命中扩展后的多 PR 候选）。

#### 规划流水线（`planInboxActions`）

1. **有界受信任探测**：仅在 `workspaceId && trustedWorkspaceIds?.has(workspaceId) && sessionId` 时调用 `inspect`，单次请求内按 `(workspaceId, sessionId)` 复用一份快照。返回快照经 Zod 校验（`title` 限制 `<= 200` 字符、`tailExcerpt <= 600` 字符、`prs <= 24` 项、`failingChecks <= 10` 项），剔除多余字段（如原始转录）并强制核验身份一致。
2. **确定性 L0 动作**：
   - `autoCleanEvents` 直接生成 `kind: 'archive_session', risk: 'low', executable: true`，归入 `'info'` 分组 `"Ready to archive merged sessions"`。
   - `suppressedEvents` 直接生成 `kind: 'defer', risk: 'low', executable: false`，归入 `'watch'` 分组。
   - 若 `modelCandidates` 为空且未传入 `question`，`planInboxActions` 跳过 `run` 调用并返回简洁的确定性摘要；若传入了非空 `question`，仍调用一次 `run` 回答问题，同时完整保留 L0 动作。
3. **有界多批模型规划（每批 `<= 24` 条，最多 `10` 批 / `240` 条候选）**：将 `modelCandidates` 按每批最多 24 条切分（`MODEL_BATCH_LIMIT = 24`、`MAX_MODEL_BATCHES = 10`），以不可信数据隔离框架封装 JSON（单批提示词上限 96 KiB 字节；回复上限 64,000 字符），要求返回严格 JSON `{ answer, groups, proposals }`。出现未知键、批次外 ID 或重复 ID 时安全拒绝该批回复，同时保留其他有效批次与全部 L0 动作；跨批相同 `(disposition, title, reason)` 分组自动合并。
4. **本地 fail-closed 策略执行与同会话动作合并**：
   - 硬阻塞项始终强制 `disposition: 'human'` 与 `kind: 'escalate_human', risk: 'high', executable: false`。
   - 模型返回的 `dispatch_playbook` 仅在目标会话属于受信任工作区、处于 `idle` 且 `watching === false`，且 playbook 与事件类型及 PR/worktree 前提严格匹配时才接受为 `risk: 'medium', executable: true`：
     - `resolve_pr_conflict` / `investigate_pr_ci` / `address_pr_review`：仅限 `pr_attention`，且具备唯一 PR 匹配、`role !== 'review' && role !== 'verify'`、`signal !== 'merged' && signal !== 'mergeReady'`。
     - `post_merge_worktree_cleanup`：仅限 `pr_merged_cleanup`，且具备唯一 PR 匹配（`status !== 'human'`、`signal` 为空或 `'merged'`）及 `hasWorktree === true && !worktreeRemoved`。
     - `retry_transient_error`：仅限 `turn_errored` 或 `sub_session_failed`。
     - `summarize_sub_session`：仅限 `sub_session_completed`。
   - `promptPreview` 始终由服务端 `renderPlaybookPrompt(...)` 生成；模型回复若私自携带 `promptPreview` 字段会被 `z.strictObject` 拒绝。
   - 模型返回的 `archive_session` 仅在会话 `idle`、`watching === false`、无未清理活跃 worktree，且事件类型为 `pr_merged_cleanup`、`turn_completed` 或 `sub_session_completed` 时才接受为 `risk: 'low', executable: true`。
   - **同会话动作合并**：对同一 `(workspaceId, sessionId)` 的可执行动作做确定性合并，避免批量批准撞上执行器按目标互斥锁：同一会话同时存在 `dispatch_playbook` 与 `archive_session` 时由 `dispatch_playbook` 胜出并延后归档（同时将同会话先前已延后的重复归档原因统一改写为 `'Session has a queued playbook action'`；被延后的 L0 归档同步从 `"Ready to archive merged sessions"` 分组移入 `'watch'` 延后分组，并将 `autoCleanCandidates` 缩减为实际保留的可执行归档数，但不虚增 `suppressedActiveCount`）；同一会话重复 `archive_session` 仅保留首条，其余延后；同一会话多条 PR 命中相同 `playbookId` 时将校验后的正整数 PR 号（最多 8 个）合并进单次 `renderPlaybookPrompt(playbookId, { prNumbers })` 派发，按排序后的 `prNumbers` 重算 `actionId`，并附带内部 `mergedEvents` 使执行器在 `/execute` 时逐一复核所有被合并兄弟事件版本（任一变化即返回 `skipped_stale`），同时在执行幂等键中纳入 `promptText` 与排序后的 `mergedEvents` 引用防止扩展提示词或兄弟证据变更后被静默去重，并延后兄弟项（对合并后的多 PR 动作即 `prNumbers.length > 1`，HTTP 路由省略 PR 级 `watchKey` 使执行器按整会话 fail-closed 检查 PR watch，单 PR 动作仍保留 PR 级 `watchKey`，且 REST 响应始终剥离内部 `prNumbers` 与 `mergedEvents` 字段）；同一会话命中不同 `playbookId` 时保留高优先级动作，其余延后。跨批去重后的回答按 4,000 字符 schema 上限拼接（仅在多批拼接超过 4,000 字符时加显式 `…` 截断标记，并在追加前丢弃末尾孤立 UTF-16 高位代理）。
   - 被策略拒绝、缺失、畸形或超出 240 条上限的候选项一律确定性回退为 `escalate_human`（`risk: 'high', executable: false`）。当任一批次报错或存在被拒/缺失输出时，返回 `incomplete: true` 与安全回退摘要，同时保留全部 L0 动作且绝不泄露原始异常信息。
   - 聚类折叠的重复事件在满足最低处置等级时附着到其代表事件所在分组，否则落入独立回退分组，并生成 `defer`（非阻塞项）或 `escalate_human`（阻塞项），保证全部唯一事件 ID 精确覆盖一次。

## 设计决策与依据

- **先探测再聚类**：L0 自动归档、活跃抑制与 PR URL 聚类都依赖实时会话状态（`idle`/`busy`/`waiting`/`watching`、`hasWorktree` 以及匹配 PR 的 `url`/`role`/`signal`）。由于 `inspect` 是本地 daemon 状态读取且按 `(workspaceId, sessionId)` 缓存，在聚类前对去重事件探测一次即可在不消耗任何 LLM token 的情况下吸收数百条清理事件。
- **描述性字段截断、超限 `prs` 拒绝**：通过 Zod transform 将 `title`（`200`）、`tailExcerpt`（`600`）与 `failingChecks`（`10`）有界化，避免冗长的真实会话被误判缺证据；同时对 `prs` 维持与 `triage.ts` 一致的 `.max(24)` 拒绝策略，避免静默丢弃匹配 PR 项。
- **动作契约不含自由文本提示词**：将参考性展示文案（`title`/`reason`）与可执行的目标会话输入（由 `renderPlaybookPrompt` 生成的 `promptPreview`）彻底解耦，即使恶意 PR 评论污染了规划模型文案，也无法跨会话注入指令。

## 约束与风险

- **参考文案仍属不可信文本**：`answer`、分组 `title`/`reason` 与动作 `title`/`reason` 由模型生成，下游 UI 必须始终按纯文本渲染，不得作为 HTML 或可执行指令解释。
- **执行时刻快照新鲜度**：切片 C2 仅产出绑定到 `(eventId, eventVersion, actionId)` 的*提案*动作。后续执行端点切片在执行任何 `executable: true` 动作前，必须重新核验工作区信任、会话存活/空闲状态、事件版本新鲜度及用户显式确认。
- **取消语义**：调用方必须传入绑定到 HTTP 请求与模型调用的 `AbortSignal`；`planInboxActions` 在入口、每次 `inspect` 后以及 `run` 后都会检查取消状态。

## 验证计划与验收标准

通过同目录单元测试 `packages/cli/src/serve/inbox/cluster.test.ts` 与 `packages/cli/src/serve/inbox/plan.test.ts`（并回归运行 `packages/cli/src/serve/inbox/triage.test.ts`）验证：

- PR URL 归一化覆盖大小写、尾斜杠、后缀、查询串、片段与对抗性长输入的线性时间表现。
- 去重规则与 L0 分类（干净归档 vs 活跃 worktree vs 活跃/监听/观察者抑制 vs 不可抑制的硬阻塞项）。
- 500 事件真实规模测试：400 条无 worktree 的 `pr_merged_cleanup` + 50 条多会话重复 PR 绑定 + 20 条归属 `pr_attention` + 阻塞项 + 活跃抑制项，验证全部 400 条 L0 清理成为可执行 `archive_session`、重复绑定经聚类折叠、归属 `pr_attention` 不被挤出 24 条 LLM 批次，且全部 500 个唯一事件 ID 在 `groups` 与 `actions` 中均恰好出现一次。
- 对抗性模型回复试图将 `permission_requested`、`question_asked`、`pr_ready_to_merge`、`daemon_issue`、非受信任工作区、`watching` 会话、`review`/`verify` 角色 PR、不匹配 playbook 或含活跃 worktree 的归档降级/提权时，全部 fail-closed 拦截。
- `tailExcerpt`、`title`、`summary` 与模型 `reason` 中的提示词注入载荷不会进入 `promptPreview`，`inspect` 与模型回复中的多余字段均被剥离或拒绝。
- 模型抛错与畸形 JSON 优雅降级为 `incomplete: true`，保留全部 L0 归档动作且不泄露原始错误信息。
- 在开始前、`inspect` 期间与 `run` 期间均正确响应 `AbortSignal` 取消。

## 后续集成说明

- 下游 HTTP 路由接线（`routes/inbox-agent.ts`）可提供更丰富的 `InboxSessionEvidence` 探测器（补充 `hasWorktree`、`worktreeRemoved`、`watching`、`title`、`tailExcerpt` 与结构化 `prs` 字段），并调用 `planInboxActions` 替代或并列于 `triageInbox`。
- 下游执行路由必须在执行时刻重新核验 `actionId`、`(eventId, eventVersion)`（含 `mergedEvents` 中全部合并兄弟事件）、工作区信任及会话实时条件，并直接调用 `renderPlaybookPrompt(playbookId, { prNumber } | { prNumbers })`（上限 `MAX_PROMPT_PRS = 8`）生成实际派发内容，而不信任任何客户端回传的提示词文本。
