# Inbox Agent 第二阶段：模式归纳、策略提案生命周期与 CAS 回滚（S10）

[English](inbox-agent-phase2-s10.md) | [简体中文](inbox-agent-phase2-s10.zh-CN.md)

2026-12-23 · 基于 S8 行为账本、S9 经验库、S11 确定性回放与第二阶段 SDK/UI 契约实现 [第二阶段](inbox-agent-phase2.zh-CN.md) 切片 S10。提供私有 `0600` 原子提案存储、带硬不扩权不变量的确定性模式挖掘、原子 CAS 采纳、一键回滚以及独立 HTTP 提案路由模块。`server.ts` / `daemon-agent.ts` 中的守护进程接线留给 V2-P2。

## 范围与边界

- **新增模块**：
  - `packages/serve/src/inbox/policy-proposals.ts` + `policy-proposal-rules.ts` + `policy-proposal-scope.ts` + `policy-proposals.test.ts` + `policy-proposals.lifecycle.test.ts` + `policy-proposals.review.test.ts`
  - `packages/serve/src/routes/inbox-agent-learning-proposals.ts` + `inbox-agent-learning-proposals.test.ts`
  - `docs/design/inbox-agent-phase2-s10.md` + `docs/design/inbox-agent-phase2-s10.zh-CN.md`
- **不改动模块**：`server.ts`、`daemon-agent.ts`、`case-store.ts` 与 `packages/settings/` 保持零修改。`policy.ts` 仅将零命中匹配改为返回 `mode: 'off'` 且 `allows() === false`；`packages/sdk-typescript/src/daemon/inbox-learning.ts` 仅在采纳请求类型中增加 `expectedReplayId`；`packages/web-shell/client/components/event-inbox/InboxLearningPanel.tsx` 仅在直接采纳时提交卡片当前显示的详细回放标识、重新核验候选回放、在回填、清空或待审编辑确认遇到冲突后清空缓存、在该冲突后保留编辑草稿、仅对 `pending` 提案显示决策按钮，并在新增误判风险时要求二次确认。
- **SDK 严格对齐**：提案与响应沿用 `learningValidators()` 在 `packages/sdk-typescript/src/daemon/inbox-learning.ts` 中定义的字段与类型约束（`DaemonInboxPolicyProposal`、`DaemonInboxProposalList`、`DaemonInboxMineProposalsResult`、`DaemonInboxProposalDecideResult`、`DaemonInboxProposalRollbackResult`），零多余字段。

## 私有原子存储与生命周期对账

`resolveInboxProposalsFilePath(auditFilePath)` 在守护进程私有收件箱目录（项目目录外）派生同级 `.proposals.json` 路径（将 `.audit.json` 替换为 `.proposals.json`，否则追加 `.proposals.json`）。

- **安全 fail-closed 存储**：读取使用 `openSyncNoFollow(..., { nonBlocking: true })`，校验常规文件、`nlink === 1`、有界大小（`<= 16 MiB`）、非空严格 schema（`{ version: 1, proposals }`）、无重复 ID，并在 POSIX 上校验属主 `uid === process.getuid()` 与权限 `mode & 0o077 === 0`。写入前通过 `lstatSync` 复核目标路径，创建 `0700` 父目录并以 `atomicWriteFileSync(..., { mode: 0o600, forceMode: true, noFollow: true })` 原子落盘。任意不安全或损坏存储均 fail-closed 返回 `503`，不污染内存状态。
- **Snooze 到期自动唤醒**：在读取、挖掘或决策前对账，将 `snoozed` 且 `snoozeUntil <= now` 的提案自动恢复为 `pending` 并清除 `snoozeUntil`。未到期的 `snoozed` 提案不可直接决策（返回 `409`）。
- **作用域变化自动 superseded**：以下情形会将受影响的 `pending`/`snoozed` 提案标记为 `superseded`：工作区失去可见性或移出 `settings.workspaceIds`、`targetPolicyId` 被删除/禁用/扩为多工作区、待审 `update_policy`/`tighten_policy` 提案保存的 `previousPolicy` 目标快照与当前目标内容不再一致、`create_policy` 的策略 ID 与既有策略冲突，或全局设置变化（`mode`、`allowCreate`、`useWorktree`、`archive: on_completion`、`executionModelServiceId` 或原有 `automatic` 授权撤销）导致草案不再满足不扩权或保留能力不变量。
- **工作区撤权立即可见性隔离**：当 `isWorkspaceVisible(workspaceId)` 为 `false` 时，`list()` 立即隐藏该工作区提案，`list({ workspaceId })` 返回 `403`，`get`/`decide`/`rollback` 返回 `404`。

## 确定性模式挖掘与 S11 回放评估

`mine({ workspaceIds? }) -> { created, skippedExisting }`：

1. **Fail-closed 前置检查**：`learning.enabled === false` 返回 `403`；请求的 `workspaceIds` 中任一工作区不在实时可见集合与 `settings.workspaceIds` 交集内返回 `403`，且不触发存储写入。
2. **确定性分组**：按工作区分页拉取 S8 可见样本，按 `(workspaceId, eventKind, sorted prSignals, sessionOwnership)`（码元序）分组，组内按 `(recordedAt asc, id asc)` 排序。
3. **纠正驱动优先**：当同一分组出现 `>= 2` 次 `humanAction` 属于 `{'reject', 'redirect', 'undo'}` 的样本时：
   - 对组内被 `>= 2` 次相关且未消费纠正命中的每条现有启用策略，单工作区策略按优先级依次尝试 `tighten_policy` 方案：（a）收窄多信号 `prSignals`，（b）在保留其他受支持动作前提下移除被拒动作/剧本，或（c）降级 `mode`（`undo`/`redirect` 将 `automatic -> assist`，`reject` 将 `automatic -> observe`，`assist -> observe`）。已被针对该策略的 `accepted` 或 `rolled_back` `tighten_policy`/`update_policy` 提案消费的证据纠正会被忽略，提议动作或剧本不属于当前目标策略的纠正也会被忽略；新的独立纠正仍会参与挖掘。工作区经验兜底同样排除已被任一关联策略消费的纠正。收紧草案会保留目标策略原有的 `allowedActions` 与 `allowedPlaybooks`（包括 `maintain_pr` 等运行时剧本），仅收窄作用域或模式，因此收窄信号不会静默丢失其余能力；只拒绝某个具体 `proposedPlaybook` 时仅移除该剧本，只要仍有可用剧本就保留 `dispatch_playbook`。模式上限按每个候选草案实际剩余的信号/动作/剧本重新计算。若收紧方案会把原先非空的有效动作交集变成空集，则跳过该方案：判断按真实动作适用条件进行，`dismiss_event` 仅适用于完成事件，`create_session` 仅在可行的刷新后状态清除 `behind` 并保留本地主信号、且会话策略/归属与默认运行时（未设置 `executionModelServiceId`）允许时可用，归档仅在规划器支持的事件类型（`pr_merged_cleanup`、`turn_completed`、`sub_session_completed`、`pr_attention`）且 `archive: on_completion` 时适用，样本检查仍要求 `agent_private` 归属与完成/合并清理，`complete_case`/`resume_session` 在没有完成/可恢复目标证据时绝不假定可用，剧本也必须适用于命中作用域——专用 PR 剧本仅在单一刷新后 PR 信号上适用（`failingCi` 上的 `investigate_pr_ci`、`changesRequested`/`unresolvedThreads` 上的 `address_pr_review`、`conflict` 上的 `resolve_pr_conflict`），`maintain_pr` 仅在全部刷新后 PR 信号均可行动时适用，规划器支持的运行时剧本按事件类型适用（`turn_errored`/`sub_session_failed` 上的 `retry_transient_error`、`sub_session_completed` 上的 `summarize_sub_session`）；策略规划器/执行器无法选择的 `post_merge_worktree_cleanup` 不计入可用。样本检查还把显式冷恢复样本（`proposedAction: resume_session`、`developer`/`agent_private` 归属且目标为 `existing_developer`/`agent_private`，或真实回填记录缺少该目标字段）上的 `resume_session` 视为可用，而这些恢复动作样本不把 `dispatch_playbook` 计为可用，与执行器 `resume_candidate` / `reuse` 的选择一致。每种收紧方案都会同时按当前实时设置/样本与规划设置/样本校验，并在规划基线中移除同目标待审正向更新，避免未采纳更新迫使选择不安全方案；已确定的收紧目标会在重规划轮次间累积，使大量被锁定更新目标也能收敛而不耗尽轮次上限。每条收紧候选在改变同批规划约束前还会按规划策略交集（含同批已生成且未忽略的收紧提案）以及候选仍命中的每条受影响实时 S11 可执行样本复核。策略提案会保留完整的纠正样本 ID 列表用于消费跟踪，即使经验展示证据上限为 `200`。每个候选先用 `assertDraftPolicyNoEscalation` 校验；不安全的方案按顺序跳过，全部不安全时生成限定该工作区的 `experience_candidate`。落盘前还会重复执行同一校验。已处于 `observe`/`off` 且无更窄收紧空间、跨多工作区共享策略，或无命中策略的纠正分组则生成限定该工作区的 `experience_candidate` 草案。
   - 同一分组已产出纠正提案时抑制正向策略挖掘。
4. **正向模式挖掘**：未产出纠正提案的分组中，没有信号的 `pr_attention` 分组会跳过以避免生成通配规则；其余分组统计受支持 `(action, playbook)` 的正向投票（`accept`、`manual_archive`、`defer` 以及 `redirect` 且 `selectedTargetKind === 'new_session'`），且只在样本符合 S11 可执行条件（`isReplayActionableEpisode`：排除活跃监听样本与硬阻断事件）且动作在当前会话设置与 S11 条件下适用时计入：`dismiss_event` 仅适用于 `turn_completed`/`sub_session_completed`；`archive_session` 仅在 `session.archive === 'on_completion'`、`agent_private` 归属且完成或合并清理时适用；`create_session` 仅适用于满足 `allowCreate`、`useWorktree`、策略与归属规则的可行动 PR 信号；`dispatch_playbook` 仅适用于 `agent_private` 归属的可行动 PR 信号。采纳收窄动作、剧本、信号、事件或模式的 `tighten_policy`/`update_policy` 后，只有当候选会恢复被移除的动作、剧本、信号、事件类型或模式时，才要求使用采纳时间之后记录的正向样本；每个主导动作选择都在自身截点窗口内计票（按该选择对应的截点重新计票并重算主导动作直至自洽，出现振荡环则放弃），截点判定先于支持数/同意率门槛，未受影响的分组保留历史投票。当 `supportCount >= learning.minPatternSupport`、`agreementRate >= learning.minAgreementRate` 且所有匹配启用策略的实际交集尚未在候选作用域内覆盖所需模式、动作与剧本时：
   - 仅当存在同工作区、精确匹配 `(eventKind, prSignals)` 的单工作区策略，或 `pr_attention` 下 `mode`/动作/剧本已完全一致仅需扩展 `prSignals`（杜绝跨信号扩权）时，按 ID 顺序尝试对匹配目标产出 `update_policy`；
   - 否则尝试生成 `create_policy`，其确定性 ID 为 `learned-<sha256-prefix>`；
   - 若创建/更新候选的提议动作、剧本或模式在全部匹配规划策略的交集下不生效（包括待审/暂缓策略提案以及同一批挖掘中已产出的非忽略候选），则跳过该候选；会检查候选实际命中的混合信号组合并尊重未覆盖信号触发的 `assist` 模式上限。已被忽略的候选不进入同批规划约束，互斥或交集无任何允许动作的分组不会产出规则提案。存在待审/暂缓或同批 `tighten_policy` 草案的目标策略会锁定，不再接受正向 `update_policy` 扩展；最终复核也会丢弃会反转已规划收紧的更新候选。若最终批次复核丢弃了某个创建/更新候选，会移除其规划影响重新规划直至保留集合稳定，使被过滤的草案不影响后续收紧选择，且相同输入重复挖掘得到相同提案集合。
5. **真实 S11 回放**：每条候选提案均真实调用 `replayInboxPolicies` 在冻结工作区样本上评估（零模型调用、零副作用），将完整 `InboxReplayReport` 写入 `replaySummary`。S11 与 SDK 均要求 `modeShiftCounts.toOff` 必填，用非负安全整数统计转为 `off` 的样本数，实测的 `0` 有效。S10 尚无已发布的旧格式：快照缺少该计数时加载失败并返回 `503`，不补零，也不向 SDK 返回无效响应。非法计数和未知字段同样会使快照校验失败。
6. **可选无工具文案润色**：`polishRationale` 仅接收深拷贝只读入参并只返回文案字符串；输出经控制字符清除、凭据脱敏与 `<= 512` Unicode 码点截断，异常或空串时降级回确定性说明，模型绝无法修改策略结构与权限。
7. **落盘前复验与去重**：规划去重前先将证据样本已不存在的 `pending`/`snoozed` 经验提案转为 `superseded`，按当前实时样本复核 `pending`/`snoozed` 的创建/更新/收紧提案（证据样本必须仍存在）并在失效时转为 `superseded`，避免不可采纳的草案固定规划基线或阻塞其他分组（样本读取失败直接以 `503` 向上传递且不修改提案状态，包括暂缓到期时间），同时让证据失效的 `dismissed` 经验提案不再压制候选；等待可选润色完成后按实时提案与证据重建忽略指纹集（覆盖润色期间刚被忽略的提案），重新校验实时配置、`learning.enabled` 与不扩权不变量，并在工作区待审/暂缓提案集合于润色期间发生变化时按最新提案与样本重新规划（有界重试，持续竞争时 fail-closed 返回空结果）。丢弃证据样本 ID 已不存在（例如润色期间被清空）的候选；经验候选优先保留实时命中条目中仍有效的证据，并用新有效证据补齐剩余 `200` 个名额（已满且无变化按重复跳过）。去重按工作区、稳定分组/纠正内容与证据匹配实时经验条目，并按规范语义指纹与 `pending`/`snoozed` 或仍有效的 `dismissed` 提案去重并累加 `skippedExisting`。若旧的 `pending`/`snoozed` 经验提案已不能覆盖实时命中条目证据，而新候选可完整覆盖实时证据，则替换旧提案使用户可重新确认；覆盖比较会同时忽略实时条目与旧提案中已清空的证据 ID。当候选与实时条目已完全相同（重复合并）时，仍会把同指纹的过时 `pending`/`snoozed` 提案标记为 `superseded`，即使本轮没有创建新提案也会持久化该状态变化。经验指导语只包含稳定分组与纠正内容而不写入可变计数，因此同类反馈增长会更新同一条经验而非新建；经验指纹纳入稳定指导语（会话归属、目标策略标识、纠正内容），使忽略建议只压制同一分组。

## 硬不扩权不变量

`assertDraftPolicyNoEscalation` 在提案落盘前以及采纳 `draftPolicy` 或 `editedPolicy` 前强制执行，违例一律抛 `403`：

1. **工作区严格绑定**：`draftPolicy` 必须通过 `inboxAgentSettingsSchema` 策略校验，`draftPolicy.workspaceIds` 严格等于 `[proposal.workspaceId]`，且 `proposal.workspaceId` 同时可见并属于当前全局 `currentSettings.workspaceIds`。
2. **模式上限约束**：`draftPolicy.mode` 不得高于当前全局 `currentSettings.mode`。逐事件、逐 `pr_attention` 信号核对同工作区已有授权。每个作用域都必须有匹配规则，且所有匹配的启用规则均须允许 `automatic` 及提议的全部动作和剧本，否则 `draftPolicy.mode` 最高为 `'assist'`。限定信号的规则不能授权不限定信号的草案。对 `tighten_policy`，`draftPolicy` 绝不允许提高 `mode` 或扩大 `allowedActions`、`allowedPlaybooks`、`eventKinds` 或 `prSignals`。替换或停用目标策略时，也不得因移除该规则的覆盖范围，而通过与其他已启用策略的交集解锁更高的有效模式、额外的动作或剧本，或解除原先阻止执行的指令冲突；该比较按实际匹配语义覆盖每个目标作用域以及运行时待处理 `pr_attention` 信号的非空组合及其可行刷新态。
3. **零命中语义**：没有任何启用策略匹配时，`matchInboxPolicies` 返回 `mode: 'off'` 且 `allows() === false`，使预览、S11 回放、规划器与提案检查一致，不再回退到 `assist` 或空数组放行动作。
4. **生产能力集合求交**：对 `create_policy` 与 `update_policy`，`allowedActions` 仅允许 `defer`、`escalate_human`、`dismiss_event`、`archive_session`（后者仅在 `session.archive === 'on_completion'` 时允许），以及仅在 `session.allowCreate === true && session.useWorktree === false && executionModelServiceId === undefined` 时允许的 `create_session`。`allowedPlaybooks` 取 Settings 的 `INBOX_AGENT_PLAYBOOK_IDS` 与 S11 模拟标识 `diagnose_pr_readonly` 的交集。当前交集为空，拒绝所有创建/更新 `dispatch_playbook` 提案（包括空剧本列表）；未来只有显式注册并指定该只读剧本时才可提议派发。对创建/更新严禁 `resume_session`、`complete_case` 及全部修改型/未支持剧本（`maintain_pr`、`investigate_pr_ci`、`address_pr_review`、`resolve_pr_conflict`、`post_merge_worktree_cleanup`、`retry_transient_error`、`summarize_sub_session`）。`tighten_policy` 可保留目标策略原有的 `allowedActions` 与 `allowedPlaybooks`（包括 `maintain_pr` 等运行时剧本），但不得扩张；启用且非 `off` 的收紧草案不得保留当前设置已不再支持的设置相关动作（`create_session`/`archive_session`），停用态与 `off` 模式仍可保留原有动作。启用的策略草案必须至少保留一个允许动作。创建/更新草案还须确保提议的动作、剧本与模式在候选实际命中的每个相关作用域（含混合 `pr_attention` 信号组合；通配策略覆盖全部信号组合，同时尊重未覆盖信号触发的 `assist` 上限）下，经全部匹配策略交集后仍然生效且至少保留一个有效动作，否则拒绝；并且至少有一个动作静态适用于命中的事件作用域（例如 PR 事件不能只保留 `dismiss_event`；`session.strategy === 'existing_only'` 时即使采纳时历史为空也拒绝 `create_session`），不得让任何匹配的合成作用域中原本可用的动作集合变为不可用，必需动作/剧本必须在匹配的 S11 可执行样本（排除活跃监视样本）上保持适用，在挖掘、润色后提交与采纳时都检查；每个必需动作还必须满足与样本数量无关的静态会话约束（例如历史为空时 `existing_only` 仍拒绝 `create_session`），扩展 `prSignals` 的更新还必须为每个新增信号范围保留匹配可执行样本上的可用动作，直接与编辑后的创建/更新采纳都会按实时样本复核动作可用性。同一请求内复用同一份实时样本快照覆盖直接采纳与编辑采纳；策略提案要求全部 `evidenceEpisodeIds` 仍在工作区存在（清空后在回放刷新后仍返回 `409`），创建/更新草案缺少可用实时样本时返回 `403`。手工新建规则也会按受影响的既有实时样本校验（不要求存在匹配历史），修改前有效交集中已有的 `complete_case` 计为可用；已有目标策略保留的 `complete_case` 在收紧时计为可用，但继续禁止新授予该动作。默认运行时管理要求 `create_session` 必须为 `session.strategy === 'new_per_case'`，因为默认 PR 证据总带有现存的开发者会话；同一管理运行时条件贯穿预览、确认（`decide` 选项）、停用/编辑比较与回滚预览/确认，而独立 S10 直接采纳保留模拟语义。信号匹配按本地记录信号与刷新快照的并集计算，动作与剧本可用性按可行的刷新后信号状态（包括仅在本地主信号仍可保留时 `behind` 在刷新中消失、无信号通过态、原样保留态与单信号刷新态）评估，`archive_session` 与 `complete_case` 仅在通过/干净刷新态可用。可用性按会话选择结果（创建、复用、恢复、通用）分别比较，因此仅在复用态可执行的剧本不能掩护未绑定 PR 上 `create_session` 的丢失；停用、收紧、重叠与回滚共用该模型，创建/更新规则不得使任何原先可用的命中信号作用域变为不可用。专用 PR 剧本仅适用于可行的单信号刷新状态。收紧草案若会把原先对当前事件/信号/会话设置可用的动作集合降为空集，也将被拒绝（包含混合信号命中 `behind` 的阻断、专用 PR 剧本仅限单一匹配信号、`maintain_pr` 仅在全部刷新后 PR 信号均可行动时适用、规划器运行时剧本 `retry_transient_error`/`summarize_sub_session` 且排除无法选择的 `post_merge_worktree_cleanup`、会话归属/完成条件与规划器归档事件类型及 `archive: on_completion`（`pr_merged_cleanup`、`turn_completed`、`sub_session_completed`、`pr_attention`）），同时检查合成作用域与受影响的实时样本；启用收紧后的规则必须在全部匹配规则的有效交集下至少保留一个可用作用域（除非目标规则在收紧前就已处处不可用），显式停用与 `off` 仍可放行；采纳时执行同样的复核。通用能力判断在 `existing_only` 下排除活动的 `create_session`，同时保留显式停用/关闭与旧空动作快照的兼容性。整批规划完成后还会按最终规划交集以及相对原始目标新增的动作/剧本复核创建/更新候选，丢弃被后续收紧草案破坏所需模式/动作的候选。

## 原子 CAS 采纳与一键回滚

- **`decide(id, { settingsRevision, choice, editedPolicy?, expectedReplayId?, snoozeDays? })`**：
  - 采纳请求必须携带 `expectedReplayId`；`experience_candidate` 采纳会将其与提案已保存的 `replaySummary` 标识核对。
  - 对账后校验提案可见性（缺失或不可见返回 `404`）与 `pending` 状态（已处理、已 `superseded` 或未到期 `snoozed` 返回 `409`）。
  - 策略类提案 `choice: 'accept'` 校验 `editedPolicy`（结构非法 `400`、越权 `403`、目标 ID 不一致 `400`/`409`），调用 `settingsService.update({ revision: settingsRevision, settings: nextSettings })` 原子提交（修订号冲突返回 `409` 且提案保持 `pending`），在提案中记录 `previousPolicy`（`null` 表示 `create_policy`，`update_policy`/`tighten_policy` 保存旧策略副本；挖出的待审目标也会保存该快照，使后续目标修改将其标记为 `superseded` 且不影响无关设置编辑），落盘 `status: 'accepted'` 并返回 `{ proposal, settingsView }`。每次策略采纳请求都必须携带 `expectedReplayId`：直接采纳使用提案展示的 `replaySummary` 标识，携带 `editedPolicy` 的采纳使用候选回放报告标识。直接采纳与编辑采纳都会加载当前工作区样本，在回放比对前通过同一套按样本的非扩权校验核对当前会话策略下的动作可用性；服务端随后针对当前设置与工作区样本，对实际候选重新执行 S11 回放，并将确定性标识与 `expectedReplayId` 比较，任何不一致都会保持提案 `pending` 并返回 `409`。策略类提案还要求全部 `evidenceEpisodeIds` 仍在工作区存在（清空后在回放刷新后仍返回 `409`）。直接采纳时，待审提案会更新为最新 `replaySummary` 与当前 `settingsRevision`，迫使另一个未刷新的页面先重新读取确认；编辑采纳不会覆盖提案原保存报告。成功采纳后会持久化新计算的报告到 `replaySummary`。Web Shell 直接采纳时提交卡片当前显示的详细回放标识，确认期间锁定所有策略编辑输入并在草稿版本变化时中止提交，未选择任何动作时禁用确认，在回填、清空或待审编辑确认遇到 `409` 冲突后使已缓存回放失效，冲突刷新后为任意仍待审提案保留编辑草稿（被其他工作区/状态筛选隐藏的草稿也会保留，除非刷新范围确认其已失效），非待审提案隐藏编辑器，确认编辑时重新拉取并核对当前候选回放，将其标识作为 `expectedReplayId` 发送，仅对 `pending` 提案显示决策按钮，并在出现误判警示时要求再次确认。若配置已提交但提案落盘失败，尽力执行补偿回退后再返回 `503`。
  - 以 `choice: 'accept'` 采纳 `experience_candidate` 时拒绝携带 `editedPolicy`（`400`），校验工作区授权（`403`）、`settingsRevision`（`409`），并确认提案引用的所有证据样本仍然存在（已清空返回 `409`），随后对实时经验库条目幂等处理：工作区、内容与证据完全一致时直接将提案标记为 `accepted` 且不写入；内容一致但证据更新时按原 ID 更新该条目并保留实时状态；否则通过 `experienceStore.upsert(...)` 新建条目。若实时命中条目仍持有提案未包含的有效证据，则返回 `409` 而非覆盖较新的证据。随后更新为 `status: 'accepted'` 并返回 `{ proposal }`。若提案落盘失败，则使用合法的 `upsert` 入参（ID、工作区、作用域、标题、指导语、证据、状态）恢复被更新条目，或通过 `delete` 尽力移除新建经验。两份文件不共享事务。
  - `choice: 'dismiss'` 校验 `settingsRevision`（`409`）并落盘 `status: 'dismissed'`。
  - `choice: 'snooze'` 校验 `settingsRevision`（`409`）与 `snoozeDays`（`1..30`，默认 `7`），落盘 `status: 'snoozed'` 与 `snoozeUntil`。
- **`rollback(id, { settingsRevision })`**：
  - 仅允许对已 `accepted` 的策略类提案回滚（`400` 表示 `experience_candidate`，`409` 表示非 `accepted`，`404` 表示未知或不可见）。
  - 当前目标必须与采纳时实际写入的 `draftPolicy` 完整一致（包括操作员编辑）。即便提供最新修订号，目标已删除、已修改或 ID 被其他规则挪用也返回 `409`，不改写配置和该提案。
  - 构造 `restoredSettings` 时以 `settingsService.current()` 最新配置为基座，仅移除 `targetPolicyId`（`previousPolicy === null`）或恢复 `previousPolicy`，完整保留期间其他并发修改的无关策略与全局配置。
  - 通过 `settingsService.update({ revision: settingsRevision, settings: restoredSettings })` 执行 CAS 提交（冲突返回 `409` 且不改变 `accepted` 状态），落盘 `status: 'rolled_back'` 并返回 `{ proposal, settingsView }`。

## HTTP 路由契约与 V2-P2 接线接口

`registerInboxAgentLearningProposalRoutes(app, deps)` 注册 4 个进程全局控制面端点（全部先设 `Cache-Control: no-store`，再经过 `strictGate` 与 `createPrimaryRuntimeCredentialGate(deps.runtimeToken)`）：

- `GET /daemon/inbox/agent/learning/proposals`（`?workspaceId=&status=`）
- `POST /daemon/inbox/agent/learning/proposals/mine`
- `POST /daemon/inbox/agent/learning/proposals/:id/decide`
- `POST /daemon/inbox/agent/learning/proposals/:id/rollback`

错误语义：`400` 非法参数/未知字段/不支持回滚的提案类型、`401` `strictGate` 拒绝、`403` 非主凭证/学习关闭/越权工作区/违反不扩权不变量、`404` 未知或不可见提案、`409` 过期 `settingsRevision` 或非法状态流转、`503` 依赖或存储异常（统一脱敏返回 `{ error: 'Inbox learning proposals unavailable' }`）。

### 面向 S12 与 V2-P2 的导出接线入口

- `packages/serve/src/inbox/policy-proposals.ts`：`createInboxPolicyProposalService`、`resolveInboxProposalsFilePath`、`assertDraftPolicyNoEscalation`、`sanitizeProposalText`、`InboxProposalError` 及导出的 schema 与类型（`InboxPolicyProposal`、`InboxPolicyProposalService`、`InboxPolicyProposalServiceDeps`、`InboxProposalRationalePolisher`）。
- `packages/serve/src/routes/inbox-agent-learning-proposals.ts`：`INBOX_AGENT_LEARNING_PROPOSALS_ROUTE_BASE`、`registerInboxAgentLearningProposalRoutes`、`InboxAgentLearningProposalRouteDeps`。

## 验证

单元测试与 HTTP 路由测试覆盖 `0600`/`O_NOFOLLOW`/硬链接/损坏文件 fail-closed 存储、纠正驱动 `tighten_policy` 与 `experience_candidate` 挖掘、收紧保留原能力与特定剧本拒绝、超过展示上限的完整纠正证据消费、收紧动作/交集不回归、作用域可用性与模式重算、按原始目标差集复核最终批次候选、固定点重新规划与重载幂等性、两种分组顺序下的同批收紧规划、已消费纠正与动作相关性过滤、正向 `create_policy`/`update_policy` 阈值、按动作窗口的截点收敛与门槛顺序、共享 S11 适用条件闸门（活跃监听与硬阻断）、仅针对被恢复动作/剧本/信号/事件类型/模式的新正向证据要求、无信号 PR 挖掘抑制、混合信号交集冲突抑制与修复、通配作用域守卫、`complete_case`/`resume_session` 与混合 `behind`/归档归属收紧守卫、`behind` 刷新消失时停用/收紧/回滚统一守卫、新建重叠规则的实时样本检查、执行模型在挖掘/校验/回放中的创建拦截、失效待审策略提案 superseded、清空证据拒绝、关闭归档后的收紧拒绝、规划器支持的非 PR 运行时剧本、混合信号单一可执行剧本对齐、不可选 `post_merge_worktree_cleanup`/非规划器归档事件类型拒绝、待审/同批收紧目标锁定与润色竞争重规划、新样本使旧创建/更新/收紧提案失效后的 superseded 与重新降级、样本读取失败保留暂缓状态、新收紧使旧扩展提案 superseded、排除目标后的 fallback 续跑、创建/更新合成作用域不回归、`existing_only` 静态 `create_session` 拒绝与清空历史、润色后及采纳时新增必需动作的样本适用性、冷会话 `resume_session` 可见性（含无目标字段的真实回填记录）、必需动作排除活跃监视样本、清空历史后的逐动作静态校验、新增信号范围支持校验、当前加计划样本的收紧方案校验与同目标更新基线排除、多目标收紧重规划收敛、会话选择上下文比较、管理默认运行时回滚/停用/编辑一致性、有效交集收紧范围校验、直接/编辑采纳样本校验一致性、编辑后创建/更新适用性拒绝、忽略候选规划隔离与经验兜底已消费证据过滤、润色后实时重建忽略集合、`dismissed` 持久去重、含已清空 ID 与重复条目持久化的过时经验提案 superseded 与旧提案替换、过时忽略清理、经验实时状态保留与更新证据冲突检查、200 条证据保留/补齐、稳定增长经验采纳与分组级忽略、经验采纳证据复核、异步润色后的实时证据复核与落盘失败补偿、真实 S11 `replaySummary` 确定性、润色回调脱敏与隔离、全量不扩权 `403` 不变量、snooze 到期唤醒、作用域变更 `superseded`、工作区撤权可见性隔离、CAS `409` 冲突保态、保留并发修改的一键回滚、确认期间锁定编辑器、空动作界面阻止、直接采纳使用当前显示回放及跨工作区冲突草稿保留，以及通过真实 `@qwen-code/sdk/daemon` `DaemonClient` + `createInboxLearningClient` 的端到端响应校验。守护进程挂载与集成验证留待 V2-P2 完成。
