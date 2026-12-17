# 干净空闲挂起 Managed Session 的审批策略变更

[English](2026-12-13-managed-idle-suspended-approval-change.md) | [简体中文](2026-12-13-managed-idle-suspended-approval-change.zh-CN.md)

状态：已实现待评审（#19420 对应 PR）。日期：2026-12-13。

## 1. 问题与现状

当正常 Turn 结算完成、Hosted Harness 将空闲的 Managed Session 挂起后，Harness 会释放
activation（`activation_phase = 'released'`）并 seal 自己的 journal writer
（`ma_session_head.state = 'SEALED'`）。当 `qwen.managed-agent.wake-dispatch.enabled`
开启时，seal 还会写入 `wake_seal_revision = journal_revision`，且无停靠 Turn 与后台持有标记；
当 `wake-dispatch` 关闭时，head 会以 `wake_seal_revision IS NULL`、`is_wake_pending = 0`、
`wake_head_revision = journal_revision` 保持 sealed。在这两种配置下，`ma_session.status`
都保持 `ACTIVE`，`ma_session_head.recovery_status` 保持 `READY`，且
`SessionRecoveryService.inspect()` 已经将该 Session 报告为 `ready`（`nextTurnAllowed = true`）。

但 `AgentSessionPolicies.changeSessionApproval(...)` 将 head 检查委托给了
`requirePolicyChange(session, live, actionParked)`。无论是 `live = true`（Harness 支持实时审批切换时的常规审批变更）还是 `live = false`（Plan 模式变更或不支持实时切换的 Harness），只要 `AgentActionParking.certificateMatches(...)` 为 `false`，`requirePolicyChange` 就会拒绝任何 `state <> 'ACTIVE'` 的 `MANAGED_SESSION` head：

- 空闲挂起的 Session 没有停靠的 Action，因此 `actionParked` 为 `false`。
- `requirePolicyChange` 随即以 `409 session_context_busy`（`"The Session requires settlement"`）拒绝该请求。
- 回到干净挂起 Session 的用户无法在发送新 prompt 前切换到请求审批（`default`）模式，必须先发一轮 Turn 恢复 Harness，违背了在发新消息前先收紧审批的初衷。

## 2. 目标与非目标

### 目标

- 允许对干净空闲挂起的 Managed Session 执行已授权的 `changeSessionApproval` 请求，且不启动新 Turn、不获取 writer、不修改 `ma_session_head`、`model_id`、`model_revision` 或历史对话。
- 复用现有 `SET_APPROVAL` 幂等回执、`approval_revision` CAS 与 `session.approval.changed` 公共事件将新的审批策略持久化到 `ma_session`，使读取立即可见，并在下次正常恢复及后续 Turn 快照中生效。
- 完整保留所有现有的鉴权、能力、tool profile、revision 校验，以及针对活跃执行、未完成 operation、未解决 recovery、后台持有与 Action 停靠 Session 的 fail-closed 保护。

### 非目标

- 不新增 HTTP/API 端点、不修改 OpenAPI 契约、不修改数据库 schema。
- 不修改 `changeSessionModel`（若后续需要模型切换对等能力，另行跟踪）。
- 不改动 Action 停靠审批变更路径（`AgentActionParking.certificateMatches` 与 `unparkForApprovalChange` 保持原有行为）。

## 3. 准入谓词

干净空闲挂起准入提取到独立的包内私有辅助类
`IdleSuspendedApprovalAdmission.matches(AgentSessionPolicies, SessionRecord)`，仅在
`AgentActionParking.certificateMatches(...)` 返回 `false` 时由
`AgentSessionPolicies.changeSessionApproval(...)` 调用。

该辅助方法在现有的 `ma_session ... FOR UPDATE` 事务锁保护下，仅当以下全部条件同时满足时返回 `true`：

1. **唯一的干净 sealed head**（`ma_session_head` 满足
   `tenant_id = ? AND session_id = ? AND head_kind = 'MANAGED_SESSION'`）：
   - `state = 'SEALED'`
   - `recovery_status = 'READY'`
   - `activation_phase = 'released'`
   - `journal_revision IS NOT NULL`
   - `activation_head_revision IS NOT NULL AND activation_head_revision = journal_revision`
     （activation 投影已追平，未滞后）
   - `wake_seal_background = 0`（无认证的后台持有工作）
   - `wake_seal_parked_prompt_id IS NULL`、`wake_seal_parked_until IS NULL`、
     `wake_seal_parked_approval_revision IS NULL` 且
     `wake_seal_parked_owner IS NULL`（非 Action 停靠 seal）
2. **当前 sealed revision 的 wake 证明**（与 `SessionRecoveryService.inspect()` 一致）：
   - `wakeProven`：`is_wake_pending = 0` 且
     `wake_head_revision IS NOT NULL AND wake_head_revision = journal_revision`，**或**
   - `sealStamped`：`wake_seal_revision IS NOT NULL AND wake_seal_revision = journal_revision`。
3. **无活跃或未结算的控制面工作**（即便 `live = true` 也全部强制检查）：
   - `!hasActiveTurn(tenantId, sessionId)`（不存在 `ACCEPTED`、`RUNNING` 或 `CANCELLING` 状态的 `ma_turn`）
   - `!hasDecidableAction(session)`（不存在未过期的 `requested` Action）
   - `!hasOpenOperation(tenantId, sessionId)`（无 `ManagedConfigStore.blocked`、无 `PENDING` 状态的 `SESSION_COMMAND` 回执、无未完成 `ma_operation`）
   - `!hasRetainedRuntimeSession(tenantId, sessionId)`（无 `session_state <> 'RELEASED'` 的 `ma_runtime_session`）
   - `!UserShellAdmission.hasUserShellHold(jdbc, tenantId, sessionId, "")`
   - `!JdbcRuntimeStageStore.hasWakeWorthyRow(jdbc, ManagedSessionStore.sessionScopeKey(tenantId, sessionId))`
   - 不存在 `record_kind = 'DOMAIN' AND runtime_state IS NOT NULL` 的 `ma_session_record`
   - 不存在指向 `REFERENCED` 状态 `ma_resource` 的 `owner_kind = 'HOSTED_CLEANUP'` `ma_resource_ref`
   - 不存在状态为 `('queued', 'claimed', 'recovery_blocked')` 的 `ma_user_message`

当 `IdleSuspendedApprovalAdmission.matches(...)` 返回 `true` 时，`requirePolicyChange` 仍会完整执行所有共享前置检查：`requirePublicChildImmutable`、`WorkspaceMigrationAdmission.requireOpenForAdmission`、`requireSessionStatus(ACTIVE)`、`requireCwdChangeRegistryFacts`、未完成 operation 检查以及 `ma_turn` 的 `RECOVERY_BLOCKED`/`CANCELLING` 保护，仅通过其 `sealedHeadAdmitted` 参数放宽 head 的 `state <> 'ACTIVE'` 条件，继续保留 `recovery_status <> 'READY'` 拒绝。

## 4. 与 `wake_seal_parked_*` 及 `activation_phase` 的交互

- **Action 停靠 seal 保持完全隔离。** 只要任意 `wake_seal_parked_*` 列非空，`IdleSuspendedApprovalAdmission.matches(...)` 就会返回 `false`。因此，不匹配的 Action 停靠证书（例如过期的 `wake_seal_parked_approval_revision`、第二个活跃 Turn 或外来 `requested` Action）永远不会绕过 `AgentActionParking.certificateMatches(...)` 进入空闲挂起分支。
- **不影响 `wake_seal_parked_approval_revision`。** 干净空闲挂起 head 的 `wake_seal_parked_approval_revision` 始终为 `NULL`。在空闲挂起 Session 上提交 `changeSessionApproval` 后，`AgentActionParking.unparkForApprovalChange` 命中 0 条 Turn 行和 0 条 `wake_seal_parked_owner = 'wake'` head 行，因此 `ma_session_head` 完全不被修改，也不会触发 wake 或启动新 Turn。
- **Activation 阶段围栏。** activation 仍处于 `active` 或 `NULL` 的裸 seal，以及 `activation_head_revision` 落后于 `journal_revision` 的 seal，仍以 `409 session_context_busy` 拒绝。
- **恢复后权威回读。** 当 Harness 随后通过 `acquireWriter` 恢复 Session（将 `ma_session_head.state` 切回 `ACTIVE` 并清空 `wake_seal_*`）并受理下一轮 Turn 时，权威 Session 读取（`queryWebShellSessionApproval`、`getWebShellSession`、`findApprovalSelections`）以及新 Turn 的不可变审批快照（`findTurnApprovalSelection`）都会读到 `ma_session` 中持久化后的 `selected_approval_mode` 与 `approval_revision`。

## 5. 并发与锁顺序

`changeSessionApproval` 首先通过 `storeRows.requireSessionForUpdate` 获取 `ma_session ... FOR UPDATE` 排他行锁。`JournalWriterLifecycle.acquireWriter`、`JournalWriterLifecycle.sealWriter`、`AgentActionParking.parkTurnForAction`、Turn 受理（`insertTurnCommand`）以及生命周期操作均按先锁 `ma_session`、再读写 `ma_session_head` 的顺序执行。`IdleSuspendedApprovalAdmission.matches` 在已持有的 `ma_session` 锁内仅执行只读查询，不引入任何新的写锁或锁序边。

## 6. 设计决策与权衡

1. **在干净空闲挂起 Session 上允许所有已授权、受支持的审批策略变更（而非额外发明“仅限收紧”的规则）。**
   处于 ACTIVE 空闲状态的 Session 以及 Action 停靠的 `SEALED` Session 都允许在不区分方向的情况下切换为任意受支持的审批模式。在 `default`、`auto-edit`、`auto`、`yolo`、`planMode` 与 `permissionRules` 组合下并不存在全序的“收紧”定义，OpenAPI 契约中也没有对应方向拒绝的错误码。在干净空闲挂起 Session 上开放所有合法审批变更，既恢复了与 ACTIVE 空闲 Session 的完全对称性，也直接解决了切换至请求审批（`default`）的核心诉求。
   _维护者权衡_：如果后续策略决策倾向于将空闲挂起态的修改严格限制为 `default`（或排除 `planMode` / `permissionRules`），可在 `IdleSuspendedApprovalAdmission.matches` 中以极小的守卫补齐。
2. **同时支持 wake-stamped 与 wake-proven 两种干净挂起形态。**
   `qwen.managed-agent.wake-dispatch.enabled` 默认关闭，此时正常空闲挂起执行不带 `wake_seal_revision` 戳的 seal，但仍保持 `is_wake_pending = 0` 且 `wake_head_revision = journal_revision`。采用 `wakeProven || sealStamped` 与 `SessionRecoveryService.inspect()` 保持一致，在两种部署模式下都能工作，同时对未结算或滞后的 seal 保持 fail-closed。
3. **保持 `changeSessionModel` 在范围之外。**
   #19420 明确聚焦审批选择并要求不改变已选模型。保持 `changeSessionModel` 不变可将改动面降到最低；若后续需要模型选择对等能力，可单独提单跟进。
4. **提取独立包内私有辅助类。**
   `AgentSessionPolicies` 当前行数已达到类大小棘轮上限（`797` 行）。将准入谓词放在 `IdleSuspendedApprovalAdmission` 中既能让 `AgentSessionPolicies` 满足棘轮约束，也让准入 SQL 与守卫逻辑独立清晰、便于评审。

## 7. 约束与风险

- **风险：对未结算 sealed head 放行过宽。** 通过完整对齐 `SessionRecoveryService.inspect()` 与 `UserShellAdmission` 的持久化证明条件，并显式拒绝 `wake_seal_background = 1`、任意非空 `wake_seal_parked_*`、未释放 runtime Session、未完成 operation 及待唤醒的 runtime stage 行来缓解。
- **风险：对活跃 Session 引入额外查询。** 先读 `ma_session_head`，在 head 不存在或 `state <> 'SEALED'` 时立即返回 `false`；且当 `actionParked` 已为 `true` 时直接短路跳过。
- **约束：MySQL 8.4 验证。** 本地通过 H2 覆盖完整准入与拒绝矩阵；真实 MySQL 8.4 行为由 CI 的 `mysql-integration` 与 Hosted profile 验证。

## 8. 验证计划与验收标准

### 验证计划

- 在 `ManagedApprovalChangeTest` 中新增针对性 H2 Spring Boot 回归测试：
  1. 两次 Turn 结算后的 wake-stamped 干净空闲挂起（`wake_seal_revision = journal_revision`），分别覆盖 `is_wake_pending = 0` 与 wake-dispatch 开启时 `is_wake_pending = 1` 的盖章形态（后者使 `sealStamped` 成为决定性析取）：在 `liveSupported = true` 与 `liveSupported = false` 下从 `yolo` 切回 `default` 均成功，递增 `approval_revision`，保持 `model_id` / `model_revision` 不变，保持 `ma_session_head` 为 `SEALED` 且不被改动，支持幂等重放，并在恢复后（`acquireWriter` + 权威回读 + 下一轮 Turn 审批快照）保持生效。其中“不被改动”是在准入改动之前对整行做快照、并在恢复步骤之前完成比对，因为 `acquireWriter` 会把 head 置回 `ACTIVE` 并清空 `wake_seal_*`。
  2. wake-proven 干净空闲挂起（`wake_seal_revision IS NULL`、`is_wake_pending = 0`、`wake_head_revision = journal_revision`）：切回 `default` 同样满足上述不变量。
  3. 空闲挂起态下仍保持现有鉴权（`session_operation_forbidden`、`session_not_found`）、过期 revision（`approval_selection_conflict`）与已关闭 Session（`session_state_conflict`）拒绝行为。已关闭 Session 的形态会先 seal head，因此钉住了 sealed head × `CLOSED`；该拒绝来自无条件执行的 `requireSessionStatus(session.status(), "ACTIVE")` 守卫（它在放宽后的 head 检查之前运行），而不是来自准入谓词。
  4. `SEALED` head 的所有 fail-closed 拒绝形态均不写回执且不改变审批配置。以下形态均返回 `session_context_busy`：未释放 activation（`activation_phase = 'active'`）、滞后的 activation 投影、非 `READY` 的 recovery 状态、`wake_seal_background = 1`、未证明的 pending wake（`is_wake_pending = 1` 且 stamp 为空或过期）、`wake_seal_parked_approval_revision` 与 `wake_seal_parked_owner` 各自单独存在、`wake_seal_parked_prompt_id` 与 `wake_seal_parked_until` 成对存在、不匹配的 Action 停靠证书、未释放 runtime Session、terminal user-shell 持有、未完成 operation、活跃 domain `runtime_state`、`REFERENCED` `HOSTED_CLEANUP`、待唤醒 `ma_runtime_stage` 行、排队中的 `ma_user_message`，以及 `RECOVERY_BLOCKED` Turn。有两种形态返回不同且正确的错误码：当 `liveSupported = false` 时，活跃 Turn 或可决策 Action 返回既有的 `turn_active` 屏障，该检查在 head 结算查询之前执行。
  5. 干净空闲挂起态下的 `changeSessionModel` 仍被拒绝（不在本次范围内）。
- 架构与代码风格门禁：`ClassSizeRatchetTest`、`ManagedStoreDecompositionTest`、`checkstyle:check`。
- CI 门禁：完整的 `packages/managed-agent-server` 单测/H2、SpotBugs 及 MySQL 8.4 profile。

### 验收标准

- 在干净空闲挂起的 Session 上，已授权的 `default`（请求审批）切换无需先发送 prompt 即可保存成功，不启动 Turn，且不改变 `model_id`、`model_revision` 或历史对话。
- 恢复前后的权威回读以及下一轮已受理 Turn 的审批快照均体现保存后的审批模式与 revision。
- 所有未结算、未认证、recovery 阻塞、后台持有或不匹配 Action 停靠的 sealed head 均保持 fail-closed，返回 `409 session_context_busy` 且不写回执；但更早执行的无条件守卫优先返回时除外：非 `ACTIVE` 的 Session 返回 `session_state_conflict`，以及在不支持实时审批选择时，活跃 Turn 或可决策 Action 返回 `turn_active`。
- `ClassSizeRatchetTest`、`ManagedStoreDecompositionTest`、`ManagedApprovalChangeTest` 与 Checkstyle 全部零违规通过。
