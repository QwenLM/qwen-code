# Managed Agent 锁优化方案（Batch 1–3）

[English](2026-12-03-managed-agent-lock-reduction.md) | [简体中文](2026-12-03-managed-agent-lock-reduction.zh-CN.md)

## 状态与范围

- **状态**：已实施 —— Batch 1–3 及后续加固已分别合入 `#19102`（`d775674d632`）、`#19103`（`b630844e150`）、`#19104`（`0e76d723e1f`）与 `#19140`（`380535ad424`），追踪 Issue [`QwenLM/qwen-code#19075`](https://github.com/QwenLM/qwen-code/issues/19075) 已关闭。
- **日期**：2026-12-03。
- **后续**：`#20047` 让空的用户消息 claim 不再开启事务，见[最后一节](#后续空的用户消息-claim-不再开启事务20047)。
- **后续**：`#20962` 第 1 类去掉只会增加语句的事务和重复读，见[后续：单语句写入与队列重复读](#后续单语句写入与队列重复读20962)。
- **后续**：`#20962` 候选 1 让 Harness 事件写入不再锁 Session 行，见[后续：Harness 事件写入不再锁 Session 行](#后续harness-事件写入不再锁-session-行20962-候选-1)。
- **范围**：`packages/managed-agent-server`（`contracts`、`persistence`、`control-plane`、`runtime-broker`、`runtime-local`、`runtime-ssh`、`adapters`、`server`、`verification`），覆盖 MySQL/H2 SQL 行锁、间隙锁、租户守卫锁以及 Java 内存同步/并发锁。
- **相关设计**：[锁盘点](2026-11-12-managed-agent-lock-inventory.zh-CN.md)、[锁作用域](2026-11-04-managed-lock-scope.zh-CN.md)、[其余锁优化](2026-11-05-managed-remaining-lock-optimization.zh-CN.md)、[binding control 租户守卫](2026-11-06-managed-binding-control-tenant-guards.zh-CN.md)、[publication 租户守卫](2026-11-04-managed-publication-tenant-guards.zh-CN.md)、`#19063`（无监听器的 pull 模式 Hosted Harness）及 `#19074`（并发 Session 写入切 `READ_COMMITTED` 与死锁受害者重试）。

## 基于 `main` 的审计对账

在将 #19075 拆分为 PR 落地前，我们结合 #19075 上的 Triage 评审意见，把初版全量审计的每一项发现与当前 `main`（`c7d73149246`）逐一核对：

1. **在 `main` 上已解决（从本次范围剔除）**：
   - `JdbcRuntimeStageStore.stageBatch` 已通过 `lockSessionAndHead` 固定按 `ma_session` → `ma_session_head` 加锁，不再存在 AB-BA 倒序。
   - `ToolPublicationAdmissionStore.commitReceipt` 已按 `placement` →（带 guard 时）`tenant` → `root` → `publication` 顺序加锁（符合 `publication-tenant-guards` C2）。
   - `#19063`（pull 模式 Hosted Harness）已移除 `JdbcHarnessPlacementStore` 的 push `assign`/`quiesce`/`takeover`，以及 `HarnessPoolConnector` 中的服务发现/HTTP 轮询器。
   - `#19074` 已将剩余并发 Session 写入切至 `READ_COMMITTED` 并补充死锁重试。
2. **确认保留并分三批落地的问题**：
   - JDK 21 虚拟线程下的载波线程钉扎（`HarnessPoolConnector`、`SshConnectionManager`、`SessionWorktreeService`、`ManagedLoopSkill`、`MacOsHostIdentity`、`TerminalRelayHandler` 中跨 I/O 或等待的 `synchronized`）、`LocalRuntimeStore.LOCKS` 无界静态锁泄漏、`RuntimeBrokerService`/`RuntimeExecutionReconciler`/`SharedDispatchWait` 中的无意义空转 `context.lock()`，以及 `@Transactional` 与方法级 `synchronized` 叠加的 `JdbcManagedUserMessageStore.retireClosed`。
   - OSS 对象存储读写被包在数据库事务与行锁内部（`JdbcSessionResourceObjects` + `ManagedSessionStoreController`、`ManagedSideQueryStore`）。
   - 缺少复合覆盖索引导致的全租户 `FOR UPDATE` 扫描（`ma_session(tenant_id, parent_session_id, parent_child_run_id)`、`ma_session(tenant_id, workspace_id, session_id)`、`ma_runtime_binding(tenant_id, workspace_id, binding_state, binding_id)`），以及未带上主索引前缀列 `scope_ref` 的 `ma_tool_result_publication`/`ma_operation` 锁查询。
   - 同事务内重复加锁、非 CSI 路径多余的 `output_publication` 租户守卫（`ToolPublicationRetentionStore.put` 及 GC/collection collector）、销毁/回收路径上对空表的 `FOR UPDATE` 间隙锁、只读围栏/父行校验误用排他 `FOR UPDATE`、隐式依赖 `isActualTransactionActive()` 的加锁辅助方法、`AgentStoreRows.requireSessionForUpdate` 提前排他锁住 `ma_event_stream`，以及可改造成单条 CAS 的先查锁再更新路径。

## 目标与非目标

### 目标

- 消除连接器、SSH、worktree、中继和唤醒校验热路径上由 `synchronized` 引发的 JDK 21 虚拟线程载波钉扎与静态锁泄漏。
- 将对象存储与外部网络 I/O 移出数据库事务与行锁范围。
- 在收窄或降级大范围 `FOR UPDATE` 扫描前先补齐 `V1__managed_schema.sql` 覆盖索引（包含 Triage 指出的 `ma_session`/`ma_runtime_binding` `(tenant_id, workspace_id)` 索引）。
- 在确保不触发 S→X 锁升级死锁的前提下，将只读 SQL 围栏/父行锁从排他 `FOR UPDATE` 降级为 MySQL `FOR SHARE`（H2 回退 `FOR UPDATE`）。
- 在保持 `REPEATABLE READ` 下 `ReadView` 语义正确的前提下，将单行状态迁移、心跳租约、存在性探测与幂等插入改为乐观 CAS `UPDATE`、`SKIP LOCKED` 或先无锁探测后捕获 `DuplicateKeyException`。
- 按三个可独立评审、可独立回滚的 PR 推进，并保持现有锁序门禁契约稳定。

### 非目标

- 不改动核心架构不变量：`findOrCreate`/`compareAndSet`/`lockBindingControl(root=false)`/`JdbcRuntimeRetention.visit` 上的 `runtime_placement` 守卫、`lockDrainRoot`（`UPDATE`）、以及 CSI `output_publication` 与 retention root 串行保护。
- 不修改错误码、HTTP 状态契约或对外/内部传输协议字段。

## 三批拆分设计

### Batch 1 — Java 锁清理、读路径修复与零契约风险 SQL 去重

**仅改动 `persistence`、`control-plane`、`runtime-broker`、`runtime-local`、`runtime-ssh`、`adapters` 代码（不改表结构或锁契约）**：

1. **AB-BA 锁序与误加写锁的只读路径修复**：
   - `JdbcChildWorkspaceStore.requestFinish`：改为先锁 `ma_operation` 再锁 `ma_workspace`，与 `transition`/`retry` 保持一致。
   - `ToolPublicationAdmissionStore.commitReceipt`：移除同事务下重复嵌套的 `require` 与 `lockTenant` 调用。
   - `WorkspaceCreationStore.directories()`：改用只读 `verifiedRoot` 查询，不再拿排他行锁。
2. **重复/空转 SQL 锁消除（不改门禁契约）**：
   - `LocalStorageOwners.requireNonOverlapping`：由于前一步 `WorkspaceStorageKindGuard.lockDomain("local-storage-host/" + hostId)` 已串行化主机写入，去掉全 host 跨租户 `ma_storage_owner ... FOR UPDATE` 扫描。
   - Collector 重复 `lockTenant` 去重（`ToolPublicationCollector`、`SessionResourceCollectionCollector`、`ManagedProjectionResourceCollector`），以及无锁化/收窄的 `authenticateEventIngest`、`listStagedDeliveries`、`findActive`、`retry`/`admit` 查询。
   - 合并单事务内对同一行 `ma_session` / `ma_tool_execution` / `ma_operation` / `ma_storage` 的重复 `FOR UPDATE`（`JdbcHarnessPlacementStore.lockEligible`/`recordDemand`、`JdbcToolExecutionRepository.claimValidatedDispatch`、`JdbcRuntimeStageStore`、`AgentExecutionOperations`、`AgentLifecycleOperations`、`AgentTurnExecution`、`AgentMessageProjection`、`AgentSessionPolicies`、`JdbcRuntimeBindingRepository`、`ExternalWorkspaceRetirementService`、`JournalFencing`）。
   - `JdbcManagedUserMessageStore.retireClosed` 使用 `@Transactional(isolation = READ_COMMITTED)` 并移除冗余的方法级 `synchronized` 锁。
3. **Java 锁与虚拟线程钉扎优化**：
   - `HarnessPoolConnector`：`channelLocks` 由按 owner 缓存 `Object` + `synchronized` 改为带引用计数的 `ChannelLock(ReentrantLock)`，消除协商阻塞时的载波钉扎并及时回收映射条目。
   - `SshConnectionManager`：改用 `ConcurrentHashMap.compute` 做轻量池查找与淘汰，避免在 SSH 拨号 I/O 期间持有粗粒度锁。
   - `LocalRuntimeStore`：以有界 `ConcurrentHashMap.newKeySet()` 与无锁协调替代无界静态 `Map<Path, ReentrantLock>` 泄漏。
   - `JdbcWakeRecoveryStore`：`hasPendingInput` 仅围绕内存 `LinkedHashMap` 读写加短暂 `ReentrantLock`，在访问 DB checkpoint 与 pack 解析（`canResume`）前解锁。
   - `TerminalRelayHandler`、`SessionWorktreeService`、`ManagedLoopSkill`、`MacOsHostIdentity`、`HarnessRequestChannel`、`SessionEventHub`、`RuntimeExecutionDispatcher`：将跨 I/O 或锁链的 `synchronized` 替换为 `ReentrantLock`、无锁 `Atomic*`/`ConcurrentHashMap` 或会话级细粒度锁，并清理 `RuntimeBrokerService`、`RuntimeExecutionReconciler`、`SharedDispatchWait`、`RuntimeBindingRegistry` 中的无效空转 `context.lock()`。

### Batch 2 — 将 OSS I/O 移出 DB 锁、补齐索引及降低发布/GC 争抢

1. **OSS 对象存储 I/O 移出数据库事务**：
   - `JdbcSessionResourceObjects` + `ManagedSessionStoreController`：移除 `upload` 及控制器端点（`uploadResource`、`uploadResourceJson`、`finalizeResource`）上的 `@Transactional`，使 OSS `putIfAbsent` 与全流读 SHA-256 校验在连接 #1 之外完成；元数据 `allocate` 与状态翻转 `finalizeTx`（`ALLOCATED` → `PUBLISHED`）保留短 `ISOLATION_READ_COMMITTED` 事务。
   - `ManagedSideQueryStore`：拆出短事务获取或回放回执，将外部 artifact 字节流读取移至事务与行锁外执行。
2. **在 `V1__managed_schema.sql` 补齐覆盖索引**：
   - `ma_session`：新增 `idx_ma_session_parent_child_run (tenant_id, parent_session_id, parent_child_run_id)` 与 `idx_ma_session_workspace (tenant_id, workspace_id, session_id)`。
   - `ma_runtime_binding`：新增 `idx_ma_runtime_workspace (tenant_id, workspace_id, binding_state, binding_id)`。
3. **主键/前缀键点锁、移除非 CSI 发布路径 `output_publication` 守卫与空表间隙锁**：
   - `JdbcManagedToolResultStore` 与 `ToolPublicationDataStore`：在 `ma_output_capture` 与 `ma_tool_result_publication` 锁查询中补齐前缀列 `scope_ref`（`ToolPublicationDataStore.scope(...)`），消除全表锁扫描。
   - `ToolPublicationRetentionStore.put` 及 collector（`ToolPublicationCollector`、`SessionResourceCollectionCollector`）：非 CSI 路径移除多余的 `ma_tenant_guard('output_publication')` 租户锁（依赖 `READ_COMMITTED` 行锁与 `scope_ref` 唯一键）。
   - `ManagedSessionRetirementStore` 与 `SessionResourceCollectionCollector`：清理 17 处对空范围的 `FOR UPDATE` 间隙预查，直接执行条件 `DELETE` / `UPDATE`。

### Batch 3 — `FOR SHARE` 降级、显式 `LockMode`、流锁延迟与乐观 CAS 改造

1. **共享 H2/MySQL `JdbcLockClauses` 与安全 `FOR SHARE` 降级**：
   - 新增 `JdbcLockClauses`（`LockMode.NONE` / `SHARE` / `UPDATE`），采用无锁 `volatile WeakReference<DataSource>` 单槽快路径 + `WeakHashMap<DataSource, Boolean>` 缓存产品名探测：MySQL 输出 `" FOR SHARE"`，H2 回退 `" FOR UPDATE"`。
   - 对事务内后续不会修改同行的只读围栏/父行降级为 `FOR SHARE`：
     - `ExecutionAdmissionPlacement.lockEntry`（`ma_session` 根 `SHARE`，`lockDrainRoot` 维持 `UPDATE`）；新增 `freeForSession` + `lockSessionEntry` 让 `JdbcRuntimeBindingRepository.admitSession` 在存在 `ma_session` 根时跳过租户级 `runtime_placement`。
     - `JdbcRuntimeBindingRepository`（`admitSession`、`admitExecution`、`authorizeDispatch`）与 `JdbcRuntimeSessionRepository.findByIdForUpdate`（`SHARE`）。
     - `RuntimeAdmissionFences.requirePhysicalStorageAdmission`（将两次 `ma_storage` 查询合并为一次 `FOR SHARE`，`ma_storage_owner` 与 `requireHarnessAdmission` 用 `FOR SHARE`，保留 `localStorageOwnerKey` 为 `FOR UPDATE`）。
     - `WorkspaceMigrationAdmission`（将 `requireOpen` 两次 `ma_storage` 查询合并为 1 次，只读准入调用方切至 `*ForAdmission`，后续会写存储表的路径保留 `requireOpen`）。
     - `JdbcManagedWorkspaceRegistry`、`JdbcManagedAgentDefinitionStore.latestForUpdate`、`JdbcManagedExtensionRecordStore.reconcileNeverStartedVerdict`、`ExternalWorkspaceRetirementService`、`ExternalRuntimeBindingSettlement`、`JdbcExternalWorkspaceOwnership` 与 `WorkspaceProfileLifecycleVerifier`（同时为 `ma_output_capture` 补齐 `scope_ref`，而后续会被 `retire()` 更新或修改的 `ma_operation`、`ma_storage_owner`、`requireSoleMember` 与 capture 行保持 `FOR UPDATE` 以杜绝 S→X 锁升级死锁）。
2. **隐式事务辅助方法显式 `LockMode` 与重复锁消除**：
   - 为 `JdbcSshWorkspaceStore.physicalKey`、`LocalStorageOwners.key` 和 `StorageOwnerMembership.membersAllowed` 增加显式 `LockMode` 重载（保留原隐式事务默认 `UPDATE` 重载以兼容 `StorageRowLockOrderMySqlIT`）。
   - 合并 `JdbcWorkspaceExecutionStore.storageKey` 为单次 `ma_storage` 读取，已锁/只读路径（`directoryAdmits`、`canStopDrained`）传 `LockMode.NONE`；合并 `JdbcSshWorkspaceStore.fail` 为单条条件 `CASE WHEN result_json IS NOT NULL` `UPDATE`；在 `JdbcWorkspaceExecutionStore.release` 中将 `is_rewind_pending = FALSE` 合入 `UPDATE`。
   - `RuntimeBindingSessionRelease`：`external == true` 时跳过外层重复 `lockPlacementDomain`（`lockOwner` 内已加锁），在锁定 `ma_storage_owner` 后传 `LockMode.NONE`，并移除 `clearStoppedMember` 的多余 `FOR UPDATE`。
3. **`AgentStoreRows` 延迟 `ma_event_stream` 锁**：
   - 将 `requireSessionForUpdate`（只锁 `ma_session`，无锁读取 `ma_event_stream`）与 `requireSessionWithStreamForUpdate`（同时锁 `ma_session` 与 `ma_event_stream`）分离；仅实际变更流或依赖 `["root","stream","turn"]` 契约的路径调用 `requireSessionWithStreamForUpdate`（`requireSessionTurnForUpdate`、`AgentSessionCommands.beginSessionMutation`、`AgentMessageProjection.advanceReplayFloor`/`materializeNextBatch`），避免其余 30+ 调用点预锁 `ma_event_stream`。
4. **乐观 CAS `UPDATE`、`SKIP LOCKED` 与先探测再插入**：
   - 单条条件 `UPDATE` CAS（去掉前置 `SELECT FOR UPDATE`）：`JdbcRuntimeSessionRepository.compareAndSet`（0 行时无锁查区分终态重激活异常）、`JdbcToolExecutionRepository`（`compareAndSet` 非授权路径、`renewDispatch`、`requestCancel`、`settlePrepared`）、`JdbcToolExecutionObservations`、`JdbcRuntimeStageStore.claimBindingPuller` / `renewBindingPuller` 及 `JdbcHarnessPlacementStore.recordDemand`。
   - `READ_COMMITTED` + `FOR UPDATE SKIP LOCKED`：`JdbcHarnessRequestStore.sweep` 与 `JdbcManagedUserMessageStore.startNext`；`JdbcManagedUserMessageStore.queryMessages` 新增无锁读快路径 `tryReadSnapshot`。
   - 先无锁探测 + 捕获 `DuplicateKeyException` 后按 `FOR SHARE` 当前读（H2 回退 `FOR UPDATE`）核对校验（保证 MySQL `REPEATABLE READ` 下不读陈旧 `ReadView` 且避免并发只读校验互斥）：`JournalStoreRows.storedResource`、`JournalResourceReads.readResource`、`JournalWriterLifecycle.releaseOwnership`、`JournalResourceWrites`（`publishAgentResource`、`publishToolResult`、`insertResource`）、`WorkspaceEvidenceResources.publish` 及 `ManagedReceipts.find` 探测点（`ExternalStorageRegistrationStore`、`ExternalWorkspaceMaterializationStore`、`AgentLifecycleOperations.unarchiveWorkspaceSession`）。

## 保留契约与显式跳过点

- **`JdbcRuntimeRetention.visit`**：保留 `runtime_placement`（`CleanupRetentionMySqlIT` 门禁要求），并保留 `executions`/`sessions` 上的 `FOR UPDATE`（因为外层 `candidate()` 先开启了 `REPEATABLE READ` 快照）。
- **`JdbcWakeRecoveryStore.claim`**：保留阻塞式 `FOR UPDATE`（`WakeRecoveryMySqlIT` 依赖阻塞等待而非 `SKIP LOCKED`）。
- **`JournalWriterLifecycle.hasLiveWriter`**：保留 `FOR UPDATE`（`WorkspaceSessionCloseMySqlIT` 要求 `close` 检查活跃 writer 时必须等待尚未提交的 `renewWriter` 续约事务后再评估租约是否过期）。
- **`WorkspaceFileUploadStore.admitOnce`**：前置无锁读固定了 `REPEATABLE READ` `ReadView`，后续 `FOR UPDATE` 必须保留。
- **`JdbcToolExecutionRepository.authorizeDispatch` 与 `RuntimeDispatchAdmissionTest`**：`authorizing == true` 保持 `FOR UPDATE`，且 `LockMode.SHARE` 在 H2 上回退 `FOR UPDATE`，完整保留 `timeout == 10` 的 3 次 `FOR UPDATE` 门禁断言。
- **杜绝 S→X 锁升级**：所有 `FOR SHARE` 点均已追溯同事务调用链，凡同事务后续会执行 `UPDATE`/`DELETE` 的行（如 `requireDrainMembers`、`requireSoleMember`、`localStorageOwnerKey`、`lockDrainRoot`、`admitSession` 中的 `ma_runtime_session` 及 `DELETE` 路径上的 capture/operation 行）均维持 `FOR UPDATE`。

## 风险与回滚方案

- **MySQL 8.4 `REPEATABLE READ` / `FOR SHARE` 实库行为**：H2 无原生 `FOR SHARE` 语法，本地验证时共享锁回退为 `FOR UPDATE`；MySQL 8.4 并发抢锁、`SKIP LOCKED` 与 `EXPLAIN` 索引使用通过 CI `mysql-integration` 验证；`claimBindingPuller` 与 `renewBindingPuller` 等单行 CAS `UPDATE` 依赖 Connector/J 默认 found-rows 语义。
- **独立拆分与回滚**：
  - PR 1（`Batch 1 + 设计文档`）不改表结构与锁契约；
  - PR 2（`Batch 2`）隔离索引、OSS I/O 移出与 collector/publication 缩锁；
  - PR 3（`Batch 3`）隔离 `FOR SHARE` 降级、显式 `LockMode`、`ma_event_stream` 延迟与 CAS 改造；
  - 任意批次均可在不影响其他批次语义边界的前提下单独回滚。

## 验证计划与门禁测试矩阵

| 批次 | 核心单测与架构门禁（H2 / Mockito）                                                                                                                                                                                                                                                                                                                                                                                               | MySQL 集成门禁（CI `mysql-integration`）                                                                                                                                            |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全部 | `ClassSizeRatchetTest`、`ManagedStoreDecompositionTest`、`ManagedSchemaTest`、Checkstyle、SpotBugs                                                                                                                                                                                                                                                                                                                               | 全量 `mysql-integration` 与 `ManagedSqlPerformanceMySqlIT`                                                                                                                          |
| PR 1 | `HarnessPoolConnectorTest`、`HarnessPlacementStoreTest`、`LocalRuntimeStoreTest`、`SshConnectionManagerTest`、`TerminalRelayHandlerTest`、`SessionEventHubTest`、`ManagedUserMessageStoreTest`、`RuntimeBrokerServiceTest`                                                                                                                                                                                                       | `WakeRecoveryMySqlIT`、`ManagedUserMessageMySqlIT`、`ManagedSessionConcurrencyMySqlIT`                                                                                              |
| PR 2 | `SessionResourceObjectsTest`、`ManagedSideQueryStoreTest`、`ManagedSessionStoreControllerTest`、`ToolPublicationCollectorTest`、`ToolPublicationStoreTest`、`ManagedSessionRetirementStoreTest`                                                                                                                                                                                                                                  | `ManagedSchemaTest`、`ManagedSessionGuardConvoyIT`、`O4MySqlGate`、publication 与 GC MySQL ITs                                                                                      |
| PR 3 | `AgentLockContractTest`、`JournalLockContractTest`、`RuntimeDispatchAdmissionTest`、`ExecutionControlTenantGuardsTest`、`JdbcPhysicalStorageReleaseTest`、`HostedCleanupRetentionTest`、`WorkspaceCreationAdmissionLockTest`、`WorkspaceMigrationAdmissionTest`、`ExternalWorkspaceOwnershipTest`、`ExternalWorkspaceRetirementServiceTest`、`WorkspaceProfileLifecycleTest`、`RuntimeStageStoreTest`、`HarnessRequestStoreTest` | `StorageRowLockOrderMySqlIT`、`AgentLockContractTest`、`CleanupRetentionMySqlIT`、`HostedCleanupRetentionMySqlIT`、`JdbcRuntimeBrokerMySqlIT`、`ManagedSessionStoreIntegrationTest` |

验收标准：

- 全 14 个 Maven 模块通过编译，Checkstyle 与 SpotBugs 为 0 违规，且 `ClassSizeRatchetTest`、`ManagedStoreDecompositionTest`、`ManagedSchemaTest` 全绿。
- 上表全部纯 Java 单元测试本地通过；`mysql-integration` 套件及依赖已构建 `packages/core/dist` JS 产物的 `ManagedSessionStoreIntegrationTest.acceptsClientBuiltCensusAfterTheDefinitionIsCommitted` 在合并前于 GitHub Actions CI 全绿通过。

## 后续：空的用户消息 claim 不再开启事务（`#20047`）

以前用户消息 claim 路由对 Harness 的每次 claim 都要开启 `READ_COMMITTED` 事务、锁住 Session 根和 head、完成写者授权，最后才发现没有可 claim 的消息。而一个 Hosted Turn 里几乎每次 claim 都是空的。

- **哪些读取不再开启事务。** 路由本身不带 `@Transactional`。它先执行只读授权路由自 `#19926` 起使用的免锁普通授权快照，并在其中额外读取 Session 状态以及是否存在处于可 claim 状态的消息。当 Session 为 `ACTIVE` 且没有可 claim 的消息时，路由直接用这一条自动提交语句返回空列表。Harness 工作轮询的两项读取（`findPendingBoots`、`hasPendingUnaddressed`）使用 `SUPPORTS`，自身不会开启事务。
- **哪些仍然加锁。** 其他所有 claim 都调用 `JdbcManagedUserMessageStore.claimAuthorized`，由它开启 `READ_COMMITTED` 事务并在事务内执行写者授权，因此授权拿到的 Session 锁仍然覆盖整个 claim。
- **拒绝一致性。** 快速路径的拒绝与加锁路径完全一致：在考虑队列条件之前，同一套快照检查依次校验凭证、placement、v2 生命周期声明、配置阻塞、head 作用域和写者围栏。Session 不存在或不是 `ACTIVE` 时会落回加锁路径，拒绝行为不变。
- **为什么用快照回答空是安全的。** Session 为 `ACTIVE` 且没有 queued 或 claimed 消息时，加锁的 claim 同样返回空，且没有副作用。快照之后才可见的消息，换成在它之前刚执行完的加锁 claim 也同样看不到；它仍然留在 SQL 队列里，之后会被 claim，或者像以前一样作为下一个 Turn 启动。可 claim 的状态集合是同一个共享常量，因此快照和加锁 claim 对哪些消息算数的判断一致。
- **取舍。** 空 claim 不再为尚未登记的 Session 根做 publication 保留登记，与 `#19926` 的取舍相同。非空 claim 和 journal commit 仍会登记。
- **由以下测试钉住。** `JournalLockContractTest.emptyClaimCheckReadsOneStatementWithoutATransaction` 以及同一类中的拒绝遍历；`JournalLockContractMySqlIT.readOnlyAuthorizationApprovalAndEmptyClaimCheckDoNotWaitOnLockedSessionHeadOrConfigRows`；直接调用 `claimAuthorized` 的 `ManagedUserMessageMySqlIT.authorizedEmptyClaimKeepsSessionRowLockedAgainstConcurrentSubmit`；以及 `ManagedSessionStoreControllerTest`，它检查落回加锁 claim、原样返回 claim 到的消息，并确认路由没有事务属性。

## 后续：单语句写入与队列重复读（`#20962`）

[`#20962`](https://github.com/QwenLM/qwen-code/issues/20962) 按是否需要压测来论证，把每轮 Turn 剩余的锁优化候选分了类。本节落地其中不需要压测的那一类：每项改动涉及的行、锁和结果都不变，只是少发语句。

- **单语句写入改为自动提交。** `renewTurn`、`releaseTurnLease`、`markSubmissionAttempted`、Harness 请求的 `reply` 以及分发器的 `attempted` 都只执行一条按唯一键命中的 UPDATE。自动提交的单条语句本身就是原子的，事务只会多出 `SET autocommit` 和 `COMMIT` 往返；标了 READ COMMITTED 的，还要多出切换隔离级别和切回来的两条，因为服务端默认是 REPEATABLE READ。每条 UPDATE 都按唯一键等值命中自己的行，行锁只在语句执行期间持有，所以不会出现 `#18793` 那种相邻 Session 的范围锁问题。`claimTurn` 保留事务：它的 UPDATE 带 `NOT EXISTS` 子查询，之后还要读回被 claim 的行。
- **用户消息查询只为 reconcile 开事务。** 它的免锁快路径原本在 READ COMMITTED 事务里逐条读取最新提交的数据，这与自动提交读取的结果相同，所以现在不再开事务。只有锁 Session 行、reconcile 并生成快照的回退路径才开启 READ COMMITTED 事务。
- **队列命令只读一次 Session 行。** 命令的加锁读同时取回 `context_revision` 和 `tool_profile`；这两列只有持锁者能改，所以之后再读得到的值相同。队列快照用一条语句读取 `is_paused` 和 `queue_revision`。快照的所有调用方都持有 Session 行锁，而所有队列写入方都先锁这一行。
- **由以下测试钉住。** `ManagedStoreDecompositionTest`（三个 facade 入口没有事务属性）；`AgentLockContractTest.singleRowCasDoesNotAcquirePublicSessionOrStream`（renew、release、submission 都是一条自动提交的 UPDATE，没有 `BEGIN`）；`ManagedSessionConcurrencyMySqlIT.adjacentSessionsClaimTurnsWithoutRangeLocksOrDeadlocks`（相邻 Session 上并发的 renew 和 release 现在不开事务，不持有范围锁，也没有死锁）；`ManagedUserMessageStoreTest.queueQueriesOpenATransactionOnlyToReconcile` 与 `queueCommandsLockTheirSessionBeforeReconcilingTurns`（只读一次 Session 行，就是加锁的那次）。

## 后续：Harness 事件写入不再锁 Session 行（`#20962` 候选 1）

**状态：已实施。一个 MySQL 竞争测试覆盖普通批次与 retract、消息投影的并发。取消和失败按 Session → Turn → 事件流加锁，journal 提交与普通批次不共用任何一行；这三者依靠审计和契约测试。前后对比压测尚未进行。** 下文关于 `updatedAt` 的决定于 2026-12-17 作出。审计基于 `main` 的 `d05f710ba2`。

### 问题

每个 Harness 事件批次（`AgentTurnExecution.recordHarnessEvents`）都先锁 Session 行（`ma_session ... FOR UPDATE`）。批次要追加公开事件时，再锁 Session 事件流行（`ma_event_stream`，流类型 `SESSION`），然后锁 Turn 行。它还会每批写一次 Session 行：`harness_event_epoch`、`harness_last_event_id`、`gmt_modified` 和 `version + 1`。

这次写入本身很便宜。在 `#20962` 基于 `93a7bbdb7732` 的压测中，W1 在 200 个 Session 时执行了 71,943 次这种更新，对应 2,557 个 Turn，约每个 Turn 28 次。它们占 MySQL 语句总时间 2,192 秒中的 40 秒（1.8%）。代价在于锁。事件写入要排在所有持有 Session 行的事务后面，例如 journal 提交、Session 命令和生命周期操作；它们也要排在事件写入后面。W5 从另一个连接以 `FOR UPDATE` 持有 Session 行，被锁的 Session 出现了约 5 秒的流式停顿。W3 在同一 Session 上工作重叠时也出现停顿。

### 现状

- **事件写入需要 Session 行做什么。** 它不从这一行读任何东西：`last_sequence` 来自事件流行。锁这一行的唯一原因就是每批的写入。
  - 它写入的 epoch 总是等于 Turn 的 epoch，因为事件写入会拒绝与 Turn 不同的事件 epoch。admission（`recordAdmission`）会同时设置这两行的 epoch。
- **谁读这次写入改动的列。**
  - `gmt_modified` 就是公开 Session 的 `updatedAt`。服务端从不按它排序或过滤 Session；Session 列表按 `gmt_create` 排序。Web Shell 把它显示为相对时间，概览面板可以按它排序。侧边栏按 `recencyAt ?? updatedAt` 排序，而 Managed API 不返回 `recencyAt`，所以 Hosted Session 按 `updatedAt` 排序。
  - 没有客户端用 Session 的 `version` 检测变化。
  - Session 级的 `harness_last_event_id` 只被复制进工作区迁移的源快照。所有事件游标读取方用的都是 Turn 上的值。
  - Session 级的 `harness_event_epoch` 在恢复 admission 时被比较，Session 恢复会检查它是否存在。事件写入从不改变它。
- **序号分配。** `AgentEventJournal.appendEvents` 和 `appendEvent` 都先锁事件流行，再读 `last_sequence`。事件写入不再锁 Session 行，不会导致序号被重复分配。
- **加锁顺序。**
  - `AgentStoreRows.requireSessionTurnForUpdate(…, true)` 按 Session → 事件流 → Turn 加锁。它的调用方是事件写入、`retractContinuationOutput` 和 `retractHarnessTurnOutput`。
  - 取消（`insertCancelCommand`）、失败（`settleFailedTurn`、`failWorktreeInitialTurns`）和 admission（`recordAdmission`）按 Session → Turn → 事件流加锁：先更新 Turn，再追加事件。
  - 这两种顺序今天都安全，只是因为这些路径都先拿 Session 行。
- **不持有 Session 行就持有事件流行的路径。** 消息投影（`materializeNextBatch`）以 READ COMMITTED 运行，它访问 `ma_turn` 的是一致性读子查询。唤醒认领（`claimWake`）只更新事件流行。回放下限推进（`advanceReplayFloor`）拿 Session 和事件流，读 `ma_turn` 时不加锁。它们都不会在事件流之后锁 Turn。
- **journal 提交。** 它锁 Session 行和 head，读 `ma_turn` 时不加锁，也不碰 Session 事件流。事件写入不再锁 Session 行之后，两者不再共用任何一行。
- **动作挂起。** 为动作挂起 Turn（`AgentActionParking.parkTurnForAction`）按 Session → head → Turn 加锁。决定后解除挂起（`unparkActionTurns`，由 `JdbcManagedActionStore.admit` 调用）在 Session 之后以 `FOR UPDATE` 锁住该 Session 被挂起的 Turn。两者都不碰事件流。
- **没有路径先锁 Turn 再锁 Session 行。** 静态扫描标出的单语句 Turn 更新，在子查询里读的是别的表。
- **结束 Turn 的路径。**
  - `completeHarnessTurn` 在事件写入中处理终止事件。
  - 服务端在 `cancelBeforeAdmission`、`failWorktreeInitialTurns` 和 `settleFailedTurn`（也经由 `failTurn` 和 `failRecoveryBlockedTurn` 调用）中结束 Turn。这三条路径持有 Session 行，但今天都不写它。
  - 取消请求只把 Turn 改为 `CANCELLING`。

### 决定：`updatedAt` 在 Turn 开始和结束时刷新

| 方案                           | 每个 Turn 写 Session 的次数 | 事件写入能否去掉 Session 行锁                                                                 | 可见影响                                           |
| ------------------------------ | --------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| (a) 每批都刷新（现状）         | 约 28 次                    | 不能：每批都写这一行                                                                          | 无                                                 |
| (b) 限频                       | 取决于窗口                  | 不能完全去掉：仍会周期性地写，而且在 REPEATABLE READ 下，即使什么都没改的条件 UPDATE 也会锁行 | `updatedAt` 最多滞后一个窗口                       |
| (c) 只在 Turn 开始和结束时刷新 | 约 2 次                     | 能                                                                                            | 长 Turn 运行期间，`updatedAt` 停在 Turn 开始的时间 |

方案 (c) 于 2026-12-17 选定。Turn 运行期间，Web Shell 显示的是距 Turn 开始的时间，Hosted 侧边栏按这个时间而不是最新输出给 Session 排序。为 Managed Session 在读取时从活动 Turn 的最新事件计算 `recencyAt`，留待以后再定。

### 改动

1. **统一加锁顺序：Session → Turn → Session 事件流。** `requireSessionTurnForUpdate(…, true)` 先锁 Session 行，再锁 Turn，然后在锁住事件流的同时重新读取已持有的 Session 行，所以它返回的事件流计数来自事件流锁之下。这会改变两条 retract 路径和事件写入的终止批次。它们都先持有 Session 行，所以调换下面两行的顺序是安全的。正是统一的顺序让事件写入可以不拿 Session 行。
2. **事件写入。**
   - 包含终止事件的批次保留 Session 行，按 Session → Turn → 事件流加锁。它写一次 Session 行：`gmt_modified`、`version + 1` 和 `harness_last_event_id`。批次是否带终止事件，事件写入在加任何锁之前就能从事件本身得知。重放的终止事件会不必要地拿 Session 行，但无害。
   - 其他批次先锁 Turn，追加公开事件时再锁事件流（`AgentStoreRows.requireIngestTurnForUpdate`）。它们不读也不写 Session 行。
   - Session 事件流缺失时，仍以 `Session stream is unavailable.` 失败。
3. **Turn 结束。** 追加 Turn 的终止事件时，会在 Session 行上写 `gmt_modified` 和 `version + 1`。批量路径（`appendEvents`）同时写 `harness_last_event_id`；单事件路径（`appendEvent`）覆盖服务端结束 Turn 的路径（`cancelBeforeAdmission`、`failWorktreeInitialTurns`、`settleFailedTurn`）。每个写 Turn 终止事件的调用方都已持有 Session 行。删除操作的 Session 级终止事件不带 Turn，不计在内。
4. **Turn 开始不变。** `recordAdmission` 和 `recordRecoveryAdmission` 保留对 Session 的写入。
5. 不改 schema、协议和公开 API 的结构。

### 风险

- **死锁。** 如果某条路径不持有 Session 行就先锁事件流再锁 Turn，就会死锁。审计没有发现这样的路径。共享的辅助方法为它的调用方固定了顺序，其余由下面的 MySQL 竞争测试检查。
- **`updatedAt` 的含义。** 它现在反映 Session 的变更以及 Turn 的开始和结束，而不是流式输出。这是选择方案 (c) 时接受的。
- **Session 的 `version`。** 它递增的次数少得多。没有任何使用方依赖每批递增。
- **工作区迁移快照。** 其中的 Session `harness_last_event_id` 在 Turn 内可能滞后。没有任何代码读取它。
- **事件写入不再获得的排序。** 生命周期完成、删除和归档今天并不通过 Session 行阻止事件写入，因为事件写入不读 Session 状态。事件写入只在 Turn 的分发持有者、租约和 epoch 都匹配时才接受批次，所以要停止某个 Turn 的事件写入，就必须改动 Turn 行，而事件写入仍会锁 Turn 行。

### 验证计划与验收标准

- **H2 和单元测试。**
  - 非终止批次不改变 Session 的 `gmt_modified` 和 `version`。
  - admission、终止批次和每条服务端结束 Turn 的路径都会改变它们。
  - 终止批次只写一次 Session 行。
- **MySQL 集成测试。**
  - 另一个连接以 `FOR UPDATE` 持有 Session 行时，非终止批次能完成，终止批次会等待。
  - 非终止的事件写入与同一 Session 上的 retract、取消、服务端失败、journal 提交和消息投影并发运行。InnoDB 死锁计数不变，Session 事件流的序号保持连续且唯一。
  - 现有的 Session 并发、用户消息和 Hosted 测试套件保持通过。
- **前后对比压测**，放在下一次实验环境运行中。
  - W1：每个 Turn 的 Session 更新降到约 2 次，每个 Turn 的语句数相应减少。
  - W3 和 W5：另一个连接持有 Session 行时，非终止批次的流式停顿消失。
  - 适用 `#20962` 中候选 1 的决策规则。

- **由以下测试钉住。** `AgentLockContractTest`：`pairedEntriesKeepTheirExecutedOrder`（retract 路径和终止批次按 Session、Turn、事件流的顺序加锁）、`ordinaryBatchLocksItsTurnThenTheStreamWithoutTheSessionRow` 和 `aTurnsEndMovesTheSessionOnce`。`RecoverySettlementStoreMySqlIT.ordinaryBatchesDoNotWaitForAHeldSessionRowButTheTurnsEndDoes`，以及 `ordinaryBatchesRaceRetractionAndProjectionWithoutDeadlocks`：retract 的辅助方法若先锁事件流再锁 Turn，这个测试就会死锁。`ManagedAgentEventSequenceConcurrencyTest` 及其 MySQL 子类：在 Turn 行上等待过的批次仍追加在已提交序号之后，事件流缺失时错误不变。

### 待定问题

- 为 Managed Session 在读取时计算 `recencyAt`，让长时间运行的 Turn 按最新输出排序（暂缓）。
- 是否在 OpenAPI 契约中说明 `updatedAt` 的含义。那是契约文件改动，需要重新生成 Web Shell 类型。

## 后续：重新获取 writer 不再拿租户锁（`#20962` 候选 2）

**状态：已实现。MySQL 竞争测试覆盖了重新获取与 Session 退役的双向竞争，以及与外部工作区成员管理的竞争；W4 复测仍待进行。**[审计](https://github.com/QwenLM/qwen-code/issues/20962#issuecomment-7900115797)基于 `main` 的 `a4ec243455`。

### 问题

每次 `writers:acquire` 都会锁住租户的 placement 和 publication 两行 guard，直到提交。同一租户里大量 idle 释放的 Session 同时被唤醒时，都会排在这两行上。2026-12-18 的实验室复测中，W4 单租户 acquire p99 是同 K 多租户对照组的 5.9–10.6 倍，而 W4 的输入全部是 SEALED head。

### 决定

当获取写权不带生命周期授权、Session 已有 `MANAGED_SESSION` head、并且 Session 的存储不是 EXTERNAL 或 EPHEMERAL 时，跳过两把租户锁。其余获取保持原样，在 Session 根之前拿租户锁。

- **为什么能在加锁前判断 head。**没有任何路径会删除 head 行；`head_kind` 只会从 `HARNESS` 变成 `MANAGED_SESSION`，而且只在 `acquire` 内部发生。
- **为什么租户锁原来的理由已不成立。**事务运行在 READ COMMITTED，drain 检查不加间隙锁，也不需要在等锁之后才建立快照。没有 head 的获取继续拿 publication 锁，因为它仍是与进行中删除之间唯一的排序点。
- **不拿租户锁时由什么排序。**生命周期操作、退役和删除在读写 writer 归属之前，都会先锁 Session 根或 head。迁移 fence 是 `ma_storage` 别名行上的一列，获取写权会对这一行加共享锁；存储维护会写获取写权加共享锁的 owner 行；外部工作区退役会对每个成员的 Session 行加共享锁。
- **为什么外部存储继续拿租户锁。**外部工作区的执行成员管理（`JdbcWorkspaceExecutionStore.external`）先拿 placement，再给 `ma_storage_owner` 行加排他锁，然后给 Session 行加共享锁。不拿租户锁的获取写权会持有 Session 行、再给同一 owner 行加共享锁，两者在同一 Session 上会死锁。LOCAL 存储和无存储的 Session 没有发现这样的路径。

### 风险

- **审计遗漏了更深的加锁顺序倒置。**由下面的 MySQL 竞争测试和 W4 复测中的死锁计数兜底。
- **排在退役后面的顺序。**排队的重新获取和排队的退役现在都在 Session 根上等待，而不是在租户锁上。无论谁先，提交的都是一个串行结果：已退役的 Session 拒绝 writer，或者存活的 writer 让退役被拒绝。
- **加锁前读取存储类型之后存储类型发生变化**，最坏情况是一个由 InnoDB 检测出的死锁；排序靠的是行锁，而不是租户锁。

### 验证与验收

- **固定测试。**`WriterReacquisitionGuardsMySqlIT` 中的 `reacquisitionQueuedBehindARetirementIsRefused`、`retirementQueuedBehindAReacquisitionSeesTheWriter` 和 `externalStorageReacquisitionWaitsForMembershipInsteadOfDeadlocking`；最后一条在去掉存储类型排除条件后会在 owner 行上死锁。`ManagedSessionGuardConvoyIT.heldTenantGuardsDoNotWedgeUnrelatedSessions`：两把租户锁被持有时，重新获取能完成，首次获取仍返回 `tenant_guard_contended`。`writerAcquisitionOrdersPlacementBeforeTheDrainFence` 现在用首次获取来跑持有 placement 的那一步。
- **W4 复测，待进行。**单租户和 K 租户冷唤醒，K = 20、50、100、200：acquire p99 比值低于 2 倍门槛，死锁和 `tenant_guard_contended` 都为 0，并记录每个 Session 的存储类型。
