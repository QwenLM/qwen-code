# 空闲挂起的 Managed Session 手动上下文压缩

[English](2026-12-27-managed-idle-suspended-context-compression.md) | [简体中文](2026-12-27-managed-idle-suspended-context-compression.zh-CN.md)

状态：已实现待评审（#22652 对应 PR）。日期：2026-12-27。

## 1. 问题与现状

在正常 Turn 结算完成且 Hosted Harness 将空闲 Managed Session 挂起后，Harness 会
释放激活（`activation_phase = 'released'`）并封口日志写入头
（`ma_session_head.state = 'SEALED'`）。当启用
`qwen.managed-agent.wake-dispatch.enabled` 时，封口会在无待唤醒工作时写入
`wake_seal_revision = journal_revision`、`wake_head_revision = journal_revision`、
`is_wake_pending = 0`，随后释放放置归属（`ma_session.harness_placement_state = 'RELEASED'`）。
当未启用 `wake-dispatch` 时，日志头封口为 `wake_seal_revision IS NULL`、
`is_wake_pending = 0`、`wake_head_revision = journal_revision`，Harness 在本地移除
常驻实例并等待写入租约自然过期。在这两种配置下，`ma_session.status` 均保持
`ACTIVE`，`ma_session_head.recovery_status` 保持 `READY`，且
`SessionRecoveryService.inspect()` 已返回 `ready` 且 `nextTurnAllowed = true`。

但在当前实现中，对干净空闲挂起的 Session 执行手动上下文压缩会在三个环节失败：

1. **准入校验过于严格。**
   `AgentExecutionOperations.beginContextCompression(...)` 拒绝所有
   `state <> 'ACTIVE'` 的 `MANAGED_SESSION` 日志头，即使日志头是干净挂起且恢复视图
   已报告 `ready`，仍返回 `409 session_context_busy`。同时，原有准入未检查
   `ma_user_message` 排队消息和终端用户 Shell 持有锁（对常驻和挂起 Session 均未检查）。
2. **容量等待无界且缺少陈旧附着驱逐。**
   `ContextCompressionCoordinator.deliver(...)` 遇到 `HarnessClaimWait`
   （`harness_placement_released`）或本地准备失败时以 1 秒间隔无限重试，没有受
   `qwen.managed-agent.harness.claim-deadline` 约束，不会在超时后以可操作错误码
   （`hosted_harness_capacity_unavailable`）终止并撤回未认领 demand。此外，
   `QwenHostedHarnessConnector.prepareContextCompression(...)` 通过
   `reattachTakenOver` + `attachment` 附着，未使用被动加载语义，也未在收到
   `404 hosted_session_not_found` 时驱逐陈旧缓存并重试，因此在 `wake-dispatch`
   关闭且写入租约尚未过期时可能直接失败，或与 work-poll 认领加载发生冲突。
3. **执行前的放置/挂起切换竞态。**
   在准备阶段或真正进入 Harness 处理函数之前出现的瞬时
   `harness_placement_quiescing`、`harness_placement_changed`、
   `harness_owner_still_live`，以及中间件返回的 `409 hosted_session_closing` /
   `hosted_harness_quiescing` / `hosted_session_open_busy` / `workspace_busy` /
   `workspace_unavailable`，可能过早导致压缩失败，而不是在认领截止时间内安全等待
   切换完成。

因此，用户回到长期未活动而挂起的长对话时，必须先发送一条用户 Turn 唤醒 Session
才能压缩上下文，既消耗上下文窗口，又可能触发工具调用。

## 2. 目标与非目标

### 目标

- 在公共 API（`POST /v1/agents/sessions/{sessionId}/compress`）和 WebShell API
  （`POST /api/agent/web-shell/v1/sessions/compress`）上均允许对干净空闲挂起的
  Workspace Session 发起手动上下文压缩，且不创建新的用户 Turn。
- 通过现有的纯 Pull 认领需求机制按需获取 Hosted Harness poller，以被动方式重新附着
  Session 并完成压缩，最终结算为 `completed`（`compressed` 或 `noop`）或 `failed`，
  后续提示词可继续在同一 Session 上执行。
- 完整保留既有压缩契约：调用方读/操作权限校验、乐观 `expected_compaction_revision`
  版本校验、优先于可变状态校验的 actor 级同键幂等重放、与并发提示词或重复压缩请求
  的执行屏障互斥，以及未知发送结果时绝不盲目重发。
- 对活跃或排队 Turn、待处理审批、未结算 Hook、冲突操作、未解决唤醒工作、已认证后台
  持有、Action 停靠封口、滞留 Runtime Session、未结清理债务以及不安全恢复状态继续
  以 `409 session_context_busy` 拒绝。
- 使用 `qwen.managed-agent.harness.claim-deadline`（默认 `120s`）限制容量等待时间，
  超时后以 `hosted_harness_capacity_unavailable` 终态失败并撤回未认领的认领需求。

### 非目标

- 不新增 HTTP 端点，不修改 OpenAPI 数据结构，不新增数据库表结构迁移。
- 不修改 WebShell UI 样式或交互路径；当 `capabilities.contextCompression` 为 `true`
  时，WebShell 已直接提供“压缩上下文”操作并通过 `/api/agent/web-shell/v1/operations/query`
  轮询结果。
- 不修改 `IdleSuspendedApprovalAdmission`（#19420）和 `changeSessionModel`。

## 3. 方案设计

### 3.1 准入判定（`ContextCompressionAdmission`）

将 `AgentExecutionOperations.beginContextCompression(...)` 中的空闲与安全恢复校验
抽离为包级私有辅助类 `ContextCompressionAdmission`，使 `AgentExecutionOperations`
保持在类行数棘轮上限之下。

在既有 `ma_session ... FOR UPDATE` 行锁内（位于读权限、actor 级幂等重放、OPERATOR
角色、功能与开关、`ACTIVE` 状态、存储迁移、Workspace 注册表/worktree 事实以及
`expected_compaction_revision` 校验之后），准入要求同时满足：

1. **不存在任何活跃或排队的控制面工作（适用于新创建、常驻与挂起所有 Session）：**
   - `!hasOpenOperation(tenantId, sessionId)`（覆盖阻塞中的配置安装、待处理
     `SESSION_COMMAND` 回执以及进行中的 `ma_operation`，含另一 `CONTEXT_COMPRESSION`、
     关闭/归档/删除、目录切换、审批响应和非停靠任务取消）
   - `!hasActiveTurn(tenantId, sessionId)`（`ACCEPTED`、`RUNNING`、`CANCELLING`）
   - `!hasDecidableAction(session)`（未过期的 `requested` Action）
   - `!UserShellAdmission.hasUserShellHold(jdbc, tenantId, sessionId, "")`
   - 不存在处于 `('queued', 'claimed', 'recovery_blocked')` 状态的 `ma_user_message`
   - 不存在 `record_kind = 'DOMAIN'`、`domain IN ('hook_execution', 'history_maintenance')`
     且 `settled_at IS NULL` 的 `ma_session_record`
   - 不存在 `status = 'RECOVERY_BLOCKED'` 的 `ma_turn`
2. **日志头恢复安全性（`ma_session_head` 中 `head_kind = 'MANAGED_SESSION'`）：**
   - **无日志头（`heads.isEmpty()`）：** 仅当 Session 从未附着过 Harness
     （`harnessBootId == null && harnessEventEpoch == null`）时放行；否则视为不安全
     恢复状态拒绝（`session_context_busy`）。
   - **单一 `state = 'ACTIVE'` 日志头：** 要求 `recovery_status = 'READY'` 且
     `phase = 'OPEN'`。
   - **单一 `state = 'SEALED'` 日志头：** 必须同时满足全部干净空闲挂起证明：
     - `recovery_status = 'READY'` 且 `phase = 'OPEN'`
     - `activation_phase = 'released'`
     - `journal_revision IS NOT NULL` 且
       `activation_head_revision = journal_revision`
     - `wake_seal_background = 0`
     - `wake_seal_parked_prompt_id IS NULL`、`wake_seal_parked_until IS NULL`、
       `wake_seal_parked_approval_revision IS NULL`、`wake_seal_parked_owner IS NULL`
     - 无未解决唤醒工作：`is_wake_pending = 0`、`wake_head_revision = journal_revision`、
       `wake_seal_revision IS NULL OR wake_seal_revision = journal_revision`，且
       `!JdbcRuntimeStageStore.hasWakeWorthyRow(...)`
     - 无滞留 Runtime Session（`ma_runtime_session.session_state <> 'RELEASED'`）
     - 无活跃或未结算后台领域工作（`ma_session_record` 中 `record_kind = 'DOMAIN'` 且
       `runtime_state IS NOT NULL` 或 `domain IN ('child_run', 'monitor_run') AND settled_at IS NULL`）
     - 无指向 `REFERENCED` 状态 `ma_resource` 的 `HOSTED_CLEANUP` 资源引用
   - **其他任意日志头状态或多条日志头：** 一律失败关闭（`409 session_context_busy`）。

与 `IdleSuspendedApprovalAdmission`（#19420，仅更新 `ma_session` 且保持日志头
封口不变，因此允许带延迟唤醒的盖戳封口）不同，上下文压缩会重新获取写入者并唤醒
Harness，因此在两种 `wake-dispatch` 模式下均严格要求 `is_wake_pending = 0` 且
`wake_head_revision = journal_revision`，确保所有未解决的唤醒工作均被阻断。

### 3.2 Harness 认领与被动重新附着

- `HarnessPoolConnector.prepareContextCompression(...)` 调用
  `select(tenant, session, true)`：对已释放或租约过期的 Session 记录认领需求，唤醒
  `HarnessWorkPoll`，并在虚拟线程上短暂等待 poller 认领（`claimLoad` 执行被动
  `/session/:id/load`）。
- `QwenHostedHarnessConnector.prepareContextCompression(...)` 与
  `readContextCompression(...)` 改用 `passiveAdmissionAttachment(tenantId, sessionId, false)`
  代替 `reattachTakenOver` + `attachment`。常驻 Session 直接复用缓存的
  `HarnessSessionRef`（零额外网络往返）；新认领或重开的挂起 Session 执行被动加载
  （`passiveManagedRuntimeRecovery = true`、`driveRuntimeRecovery = false`），可安全
  复用 work-poll 认领已打开的常驻实例（含启用 Hook 的 Session），且绝不会驱动任何 Turn。
- 若 `compressContext` 或 `readContextCompression` 收到明确的执行前
  `404 hosted_session_not_found`（例如 `wake-dispatch` 关闭时 Harness 已在本地卸载
  空闲实例而写入租约尚未过期），`QwenHostedHarnessConnector` 会驱逐陈旧缓存并抛出
  `HarnessAttachmentLostFailure`；`HarnessPoolConnector` 捕获后重新选择可用放置、
  被动重新附着并重试一次。

### 3.3 有界容量等待与需求撤回

- 在 `OperationRecord` 中新增由 `ma_operation.gmt_create` 填充的 `createdAt` 字段
  （保留默认 `0L` 的向后兼容构造器）。
- `ContextCompressionCoordinator` 从 `ManagedAgentSettings` 读取
  `qwen.managed-agent.harness.claim-deadline`（默认 `120s`，校验为正值）。
- 等待时长按错误类型计算：对 `HarnessClaimWait`，取 `operation.createdAt()` 与
  当前 Session 认领需求起始时间（`now - demandAgeMillis`）中较晚者起算（与
  `HarnessCoordinator.claimWaitLeft(...)` 一致），确保先前失败操作遗留的陈旧
  demand 不会缩短新压缩请求的等待窗口；对其他执行前等待
  （`HarnessAttachmentLostFailure`、放置归属等待码、瞬时 409 冲突与
  `404 hosted_session_not_found`）及无错误码的本地准备异常，直接从
  `operation.createdAt()` 起算。
- 对明确发生在执行前的容量、归属切换与挂起过渡等待（`HarnessClaimWait`、
  `HarnessAttachmentLostFailure`、`HarnessConflictCodes.isPoolOwnershipWait`
  中的放置归属等待码、`404 hosted_session_not_found`，以及 `409` 的
  `hosted_harness_quiescing` 与 `HarnessConflictCodes.isTransient`：
  `hosted_session_closing` / `hosted_session_open_busy` / `workspace_busy` /
  `workspace_unavailable` / `managed_session_writer_conflict` /
  `managed_session_writer_boot_lapsed`），在 `claimWaitLeft > 0` 时以有界延迟
  重试，超过截止时间后以 `FAILED` 终态失败（错误码
  `hosted_harness_capacity_unavailable`）。若慢速被动加载或提交期间派发租约过期，
  协调器会在重置或失败结算返回未命中时重新认领一次，仅当
  `claim_generation == 原代次 + 1`（证明期间没有其他副本认领）、未标记
  `context_compression_acceptance_unknown` 且 `evidence == null` 时才应用本次更新，
  既避免慢速被动加载卡死在 `RECOVERY_BLOCKED`，又防止过期尝试覆盖其他副本已提交的行。
- 提交前有明确错误码的本地拒绝（如 `harness_pool_unavailable`、`unsupported_feature`
  等 `ManagedAgentException`，以及 `HostedHarnessRecoveryDeclinedException`，含
  附着丢失后重新选择/准备阶段经 `HarnessSdkValues.runtime` 归一化并由
  `HarnessPreparationFailure` 包装、经 `SdkHarnessBoundary` 原样透传的拒绝）会立即以
  各自错误码进入 `FAILED` 终态。提交前其他无错误码的非 4xx 本地准备异常（含重准备期间
  经 `HarnessPreparationFailure` 包装的原始 SDK 5xx 或传输异常）在 `claimDeadline`
  内重试，超期后以 `FAILED` 终态失败并记录操作级终态错误码
  `context_compression_unavailable`（区别于 Harness 路由上表示可重试的瞬时 HTTP 503）。
- `submission.submit()` 之后发生的未知投递异常（超时、传输异常、5xx、进程崩溃）仍进入
  `RECOVERY_BLOCKED`（`context_compression_acceptance_unknown`），绝不盲目重发，仅
  依赖原生 `history_maintenance` 证据和解。
- 当 `AgentExecutionOperations.settleContextCompression(...)` 结算受理前
  （`JAVA_DURABLE` 或 `HARNESS_SUBMITTED`）或 `hosted_harness_capacity_unavailable`
  失败时，先按 `ma_session -> ma_operation` 锁序锁定 `ma_session`，且仅在受租约栅栏
  保护的更新成功落定后调用 `JdbcHarnessPlacementStore.withdrawDemand(...)` 撤回
  未认领 demand，避免 poller 为已失败的压缩唤醒 Session。

## 4. 并发与锁序

- `beginContextCompression`、`insertTurnCommand`、`JdbcManagedUserMessageStore`
  和 `JournalWriterLifecycle` 均先获取 `ma_session ... FOR UPDATE` 行锁。对同一干净
  挂起 Session 并发发起提示词与压缩时会在 `ma_session` 上严格串行：先胜出者写入对应
  屏障（`ma_turn` 或 `ma_operation`），后到达者收到 `409 session_context_busy`。
- `settleContextCompression` 在写入压缩完成公共事件以及提交前失败撤回 demand 时均先锁
  `ma_session` 再更新 `ma_operation`，避免与准入或空闲检查形成锁序反转。

## 5. 设计决策与理由

1. **复用 `qwen.managed-agent.harness.claim-deadline` 与
   `hosted_harness_capacity_unavailable`。**
   手动压缩与 Turn 派发共享同一套纯 Pull Harness 认领槽位，复用现有截止配置与错误码
   可避免引入额外配置项，并保持运维扩容契约一致。
2. **对封口日志头严格要求 `is_wake_pending = 0`（严于 #19420）。**
   审批变更（#19420）仅修改 `ma_session` 而不唤醒 Session；上下文压缩会重新获取写入者
   并唤醒 Harness，因此阻断所有待唤醒状态（无论是否盖戳）可避免与到期或延迟唤醒工作竞争。
3. **压缩路径使用被动附着（`passiveAdmissionAttachment`）。**
   手动压缩不得触发已恢复 Turn 的执行。被动附着既能直接复用 work-poll 认领加载出的
   常驻实例（含启用 Hook 的 Session），也能在冷开挂起 Session 时保持惰性不驱动 Turn。
4. **抽离包级私有辅助类 `ContextCompressionAdmission`。**
   `AgentExecutionOperations` 此前已达 890 行棘轮上限，抽离后既降低了原类行数，又将
   准入 SQL 与安全判定独立集中，便于审计。

## 6. 约束与风险

- **风险：将未知发送结果误判为执行前拒绝。** 缓解措施：仅在没有原生
  `history_maintenance` 记录且异常类型为明确的执行前等待/拒绝（`HarnessClaimWait`、
  `HarnessAttachmentLostFailure`、放置归属等待码、瞬时 409 / `hosted_harness_quiescing`
  / 实例未找到 `404`，以及未编码的提交前准备异常，含经 `HarnessSdkValues.runtime`
  归一化、`HarnessPreparationFailure` 包装并由 `SdkHarnessBoundary` 保留的重选/重准备
  异常）时才重置准备重试；提交前有编码的本地拒绝直接以各自错误码终态失败，而真正发出
  压缩请求后的传输/超时/5xx 异常仍保持 `RECOVERY_BLOCKED`
  （`context_compression_acceptance_unknown`）。
- **风险：H2 与 MySQL 锁行为差异。** 缓解措施：通过 `ManagedContextCompressionMySqlIT`
  在真实 MySQL 8.4 上运行压缩操作、并发互斥和回填测试，并由 CI Hosted 套件覆盖完整进程路径。

## 7. 验证计划与验收标准

### 验证计划

- **持久层与 MySQL 8.4（`ManagedContextCompressionOperationTest` /
  `ManagedContextCompressionMySqlIT`）：**
  - 覆盖带唤醒戳与唤醒已证明两种干净空闲挂起准入，验证权限、版本校验、同键重放、
    执行屏障，以及唤醒后重试（同键重放、陈旧版本冲突、使用新版本再次压缩）。
  - 覆盖常驻 `ACTIVE` 日志头准入以及对排队消息、用户 Shell 持有、非 `READY`、非 `OPEN`
    状态的拒绝。
  - 参数化验证 `SEALED` 日志头全量失败关闭矩阵（未释放激活、激活投影滞后、非 `READY`、
    非 `OPEN`、`wake_seal_background`、盖戳/未盖戳 `is_wake_pending = 1`、唤醒投影滞后、
    陈旧唤醒戳、`wake_seal_parked_*`、滞留 Runtime Session、用户 Shell 持有、待唤醒暂存行、
    活跃领域 `runtime_state`、未结算 child/monitor/hook、未结清理债务、排队/已认领/阻塞
    用户消息、活跃/恢复阻塞 Turn、可决断 Action、已附着但缺少日志头）。
  - 验证提交前失败撤回未认领 demand。
  - 在真实 MySQL 8.4 上并发验证干净挂起 Session 的 Turn 与压缩互斥（有且仅有一个成功
    `accepted`，另一个返回 `session_context_busy`）。
- **协调器与 Harness 适配器（`ContextCompressionCoordinatorTest`、
  `HarnessPoolContextCompressionTest`、
  `QwenHostedVanishedAttachmentReproductionTest`）：**
  - 验证 `HarnessClaimWait` 在 `claimDeadline` 内重试，达到或超过 `claimDeadline` 后以
    `hosted_harness_capacity_unavailable` 失败，且陈旧历史 demand 不缩短新压缩等待窗口。
  - 验证瞬时放置/挂起切换码及 `404 hosted_session_not_found` 在截止时间内重试并在
    超时后失败；提交后未知结果绝不重发。
  - 验证 `HarnessPoolConnector` + `QwenHostedHarnessConnector` 被动附着以及收到
    `404 hosted_session_not_found` 后驱逐缓存并重新附着重试。
- **公共与 WebShell API（`IdleSuspendedContextCompressionApiTest`）：**
  - 验证 `/v1/agents/sessions/{id}/compress` 与
    `/api/agent/web-shell/v1/sessions/compress` 均允许干净空闲挂起 Session 压缩，
    以 `compressed` 或 `noop` 结算，后续 Turn 继续同一 Session，拒绝真正忙碌的挂起
    Session（`409 session_context_busy`），并验证容量超时后的 demand 撤回与恢复重试。
- **架构、静态检查与文档校验：**
  - `ClassSizeRatchetTest`、`ManagedStoreDecompositionTest`、`ModuleArchitectureTest`、
    两项 Checkstyle 校验、SpotBugs、`generate-managed-agent-configuration-reference.mjs --check`
    以及 `npm run test:scripts:unit`。

### 验收标准

- 公共 API 与 WebShell 在干净空闲挂起后均允许执行手动上下文压缩，按需获取 Harness，
  容量可用时以 `compressed` 或 `noop` 完成，且下一条提示词继续在同一 Session 中运行。
- 既有权限校验、乐观版本校验、actor 级同键重放，以及与并发提示词或重复压缩请求的互斥
  契约保持不变。
- 活跃或排队 Turn、待处理审批、未结算 Hook、冲突操作、未解决唤醒工作、后台持有及不安全
  恢复状态继续返回 `409 session_context_busy`。
- 当无法获取 Harness 容量时，压缩操作在 `qwen.managed-agent.harness.claim-deadline`
  内以 `hosted_harness_capacity_unavailable` 失败，且不遗留未认领 demand。
