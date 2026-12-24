# Managed Agent 显式 `FOR UPDATE` 锁消减（续批）

[English](2026-12-16-managed-agent-for-update-reduction.md) | [简体中文](2026-12-16-managed-agent-for-update-reduction.zh-CN.md)

## 状态与范围

- **状态**：代码已实现并通过本地 H2 单测与静态门禁（12 组定向单测共 257 项、两组 Checkstyle、SpotBugs、`ClassSizeRatchetTest` 与 `ModuleArchitectureTest` 全绿）；真实 MySQL 8.4 集成门禁待 CI 验收（本机 Homebrew `mysqld` 因缺少 `libprotobuf-lite` 动态库不可启动）。
- **日期**：2026-12-16（基线 `origin/main@d863a12870db`）。
- **范围**：`packages/managed-agent-server/persistence` 与 `packages/managed-agent-server/verification`。
- **相关设计**：[Managed Agent 锁优化方案（Batch 1–3）](2026-12-03-managed-agent-lock-reduction.zh-CN.md)、[Managed Agent 锁清单](2026-11-12-managed-agent-lock-inventory.zh-CN.md)、[剩余锁优化](2026-11-05-managed-remaining-lock-optimization.zh-CN.md)。

## 问题背景

在 Batch 1–3 锁优化（`#19102`–`#19140`）合入后，基于 `origin/main@d863a12870db` 对剩余 221 处字面 `FOR UPDATE` 做全量核查，发现一批在 Batch 3 之后新增或当时遗漏的只读当前读与重复锁点，仍在不修改目标行的情况下持有排他锁或排他间隙锁：

1. **已锁 `ma_session` 事务内的重复 `FOR UPDATE` 查询**：
   - `AgentSessionPolicies.requireMcpManagementIdle` 再次执行 `SELECT is_plan_enabled FROM ma_session ... FOR UPDATE`，而其全部 4 个调用方（`requireMcpManagement`、`requireMcpSettingsCommit`、`requireExtensionManagement`、`requireConfigurationCommit`）均已通过 `AgentStoreRows.requireSessionForUpdate` 锁住同一行 `ma_session`，且 `ManagedSchemaProjection.SESSION` 已包含 `is_plan_enabled`。
   - `ManagedExtensionAgentLaunch.require` 再次执行 `SELECT COALESCE(selected_approval_mode, approval_mode), approval_revision FROM ma_session ... FOR UPDATE`，而其唯一调用方 `ChildSessionAdmissions.insertChildSession` 已用同一投影锁住父 `ma_session`。
2. **纯只读当前读围栏仍使用排他 `FOR UPDATE`**：
   - `ManagedConfigStore.blocked` / `requireOpen`（覆盖 10 处只读准入/授权/恢复/校验调用点）对 `ma_session_record (domain='config_install')` 统一使用 `FOR UPDATE`。
   - `ManagedExtensionAgentLaunch.requireRuntimeOwner` 仅校验父 Runtime Binding 就绪状态，却对 `ma_runtime_binding JOIN ma_runtime_slot` 加排他 `FOR UPDATE`。
   - `AgentSessionPolicies` 在 bootstrap 校验与 MCP/扩展空闲校验中对 `ma_turn`、`ma_session_record`、`ma_operation`、`ma_request_receipt` 使用排他 `FOR UPDATE`。
   - `ExternalWorkspaceRetirementService.requireIdle` 中 `ma_session_head`、`ma_turn`、`ma_session_record` 仍保留 `FOR UPDATE`（而相邻查询已在 Batch 3 降至 `FOR SHARE`），且调用的 `JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement` 也对 `ma_session_head` 与 `ma_session_journal_tx` 加了 `FOR UPDATE`。
   - `JdbcSessionResourceObjects.replayAllocation` 与 `findAllocation` 在写竞争后的只读回放/状态复核路径（`allocate` 捕 `DuplicateKeyException`、`finalize` 遇 `updated == 0`）仍使用 `FOR UPDATE`。
3. **Side Query 暂存资源时的空行间隙锁**：
   - `ManagedSideQueryStore.stage` 在插入新资源前先执行 `SELECT ... FROM ma_resource ... FOR UPDATE`，在正常新增路径上对不存在的行施加 InnoDB 排他间隙锁。

## 目标与非目标

### 目标

- 通过 `AgentStoreRows.requireSessionPolicyForUpdate` 复用已投影字段，消除两处重复的 `ma_session ... FOR UPDATE` 往返查询。
- 在严格避免同事务 S→X 锁升级死锁的前提下，将上述纯只读当前读围栏降至 MySQL `FOR SHARE`（经 `JdbcLockClauses` 在 H2 回退 `FOR UPDATE`）。
- 将 `ManagedSideQueryStore.stage` 改为无锁探测 + `DuplicateKeyException` 捕获 + `FOR SHARE` 当前读校验，消除空行 `ma_resource` 间隙锁。
- 保持类行数低于并下调 `class-size-ratchet.properties` 上限。

### 非目标

- 不改动锁序契约（`ma_session -> ma_event_stream -> ma_turn`、`ma_tenant_guard -> root -> head`）、HTTP/API 契约或 V1 DDL。
- 不改动 `JdbcHostedCleanupDebtStore.recordFailure`（冷路径失败退避，因需返回 `int failures` 仍需读表，改 SQL 指数表达式既不省往返也不降争抢）。
- 不为 `ManagedAcpStore.assignControlRequestEventId` 增加前置读（`ManagedAcpController` 所有调用点均已判断 `emittedEventId != null` 短路，前置读反而在正常分配路径多一次查询）。
- 不改动锁清单中单独跟踪的租户级 `runtime_placement` 守卫与 `ma_session_head` lifecycle claim 镜像。

## 设计决策与理由

1. **单次锁定读取 Session 策略字段（`AgentStoreRows.LockedSessionPolicy`）**：
   - `AgentStoreRows.requireSessionPolicyForUpdate` 复用现有 `SELECT ManagedSchemaProjection.SESSION ... FROM ma_session ... FOR UPDATE`，直接从已锁行读取 `is_plan_enabled`、`selected_approval_mode` / `approval_mode` 与 `approval_revision`。
   - 既消除了两次重复加锁查询，又避免改为无锁普通 `SELECT` 时在 `REPEATABLE READ` 下读到旧 `ReadView` 快照的风险。5 参数重载 `ManagedExtensionAgentLaunch.require` 透传 `null` 策略字段给 7 参数方法，使回退 `FOR SHARE` 查询仍在原校验位置执行（保持 `session_config_recovery_required` 等前置拒绝优先级不变）。
2. **杜绝同事务 S→X 锁升级死锁**：
   - **`ManagedConfigStore`**：全部 10 处调用统一使用 `JdbcLockClauses.share(jdbc)`。唯一写入 `domain='config_install'` 的路径（`JournalCommit` 内的 `ManagedMcpSettingsProjection.project`）从不调用 `ManagedConfigStore`，因此不存在同事务 S→X 锁升级风险。
   - **`ExternalWorkspaceRetirementService` + `JdbcWorkspaceLifecycleStore`**：将 `ExternalWorkspaceRetirementService.requireIdle` 中的 `ma_session_head` 降至 `FOR SHARE` 时，必须同步将 `JdbcWorkspaceLifecycleStore.requireIdleJournalForRetirement`（及其退休场景下的 `ma_session_journal_tx` 兜底扫描）改为 `LockMode.SHARE`，防止同一 `ma_session_head` 行发生 S→X 升级；其余 close/delete/archive 生命周期调用方继续保持 `LockMode.UPDATE`。`requireIdle` 中的 `ma_operation` 因 `retire()` 后续会写入 `WORKSPACE_RETIREMENT` 操作，维持 `FOR UPDATE`。
   - **`AgentSessionPolicies`**：`requireMcpManagement` 与 `requireExtensionManagement` 运行在只读准入事务内，而 `requireConfigurationCommit` / `requireMcpSettingsCommit`（位于 `JournalCommit` 内）仅写 `ma_session_record` 的 `domain='config_install'`，不修改 `ma_turn`、`ma_operation`、`ma_request_receipt`、`domain='child_run'` 或 `record_kind='ACTION'`，且外层已按 `ma_session FOR UPDATE` 串行。
   - **`JdbcSessionResourceObjects` 与 `ManagedExtensionAgentLaunch.requireRuntimeOwner`**：后续均不修改所读行。
3. **无间隙锁的 `ManagedSideQueryStore.stage`**：
   - 先无锁探测 `ma_resource`，校验配额后直接插入 `ma_resource` 与 `ma_resource_ref`。
   - 若资源已存在或命中并发 `DuplicateKeyException`，再通过 `FOR SHARE` 当前读核对 `ma_resource_ref` 与 `ma_resource` 的归属、摘要和类型，保证 `REPEATABLE READ` 下可见并发已提交行且保持 `409 side_query_resource_conflict` 语义一致。

## 约束与风险

- **MySQL 8.4 `FOR SHARE` 与 InnoDB 间隙锁实库行为**：H2 不支持原生 `FOR SHARE`，会经 `JdbcLockClauses` 回退为 `FOR UPDATE`。本地通过 `MySqlEmulatingDataSource` 验证 MySQL SQL 生成并执行完整 H2 行为回归，但真实 InnoDB 锁兼容与零死锁仍依赖 CI MySQL 8.4 门禁（`mysql-integration`）。
- **Ratchet 纪律**：已在 `verification/src/test/resources/class-size-ratchet.properties` 中将 `AgentSessionPolicies` 上限从 `797` 下调至 `793`，将 `ManagedSideQueryStore` 上限从 `798` 下调至 `796`。

## 验证计划与验收标准

- **本地 Java 单测与静态检查（已通过）**：
  - `ExplicitLockReductionTest`（7 项）、`ClassSizeRatchetTest`（1 项）、`ModuleArchitectureTest`（1 项）、`AgentLockContractTest`、`JournalLockContractTest`、`ManagedExtensionAgentLaunchTest`、`ManagedSubagentApprovalModeTest`、`ManagedExtensionConfigurationAdmissionTest`、`ManagedSideQueryStoreTest`、`ExternalWorkspaceRetirementServiceTest`、`WorkspaceLifecycleStoreTest`、`SessionOssStorageTest` — 共 257 项测试，0 失败，0 错误。
  - 全部两组 Checkstyle（`mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle`）— 14 个模块 0 违规。
  - SpotBugs（`mvn -pl persistence -am compile spotbugs:check`）— 0 告警，0 错误。
- **必需的 CI MySQL 8.4 门禁（待 CI 验收）**（`-Pmysql-integration`）：
  - `ManagedSideQueryStoreMySqlIT`、`SessionOssStorageMySqlIT`、`WorkspaceLifecycleMySqlIT`、`AgentLockContractMySqlIT`、`JournalLockContractMySqlIT` 及全量 `mysql-integration` 套件。
- 最终验收需等待 CI MySQL 8.4 门禁全部通过。
