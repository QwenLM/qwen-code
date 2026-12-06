# 多副本后台扫描去重设计

[English](2026-12-03-managed-multi-replica-scan-dedup.md) | [简体中文](2026-12-03-managed-multi-replica-scan-dedup.zh-CN.md)

状态：已实现（2026-12-03）
关联 Issue：[#18945](https://github.com/QwenLM/qwen-code/issues/18945)

## 1. 背景与问题

当多个 `managed-agent-server` 控制面副本共享同一个 SQL 数据库时，两处后台扫描器的协调状态仍仅停留在进程内存中：

1. **`HostedCleanupRetryCoordinator`：** 每个副本每秒扫描 `ma_resource_ref`（`owner_kind = 'HOSTED_CLEANUP'`），仅靠进程内 `attempts` 映射节流退避。在 `N` 副本部署下，同一笔到期清理债务会被所有 `N` 个副本并发重试且各自维护独立退避计时，放大无效的 cleanup-only load 与 writer lease 抖动。
2. **`JdbcWakeRecoveryStore`：** `WakeRecovery.scan()` 已通过 `ma_session_head.wake_retry_at`（`FOR UPDATE`）对并发认领加锁，避免了同一 30 秒窗口内的并发冲突；但当未打戳（unstamped）的 Session 日志超过 `PROOF_PAGES`（32）个 revision 或包含未到期的延迟 `loop` 唤醒（`notBefore > now`）时，`pendingProofs` 仅保存在本机内存中。当下一个 30 秒认领落到另一副本（或副本重启后），该副本只能从 revision `0` 从头重扫，造成跨副本重复读取日志。

此外，对各服务本地 `Semaphore` 限流器（归档流式读取、Workspace 文件/上传 I/O、运行时技能导入、扩展包准备、产物下载、工具发布校验）进行了审计，确认其应保持进程本地化。

## 2. 目标与非目标

### 目标

- 新增 `ma_hosted_cleanup_retry` 表，以数据库时间在全集群副本间共享 `HostedCleanupRetryCoordinator` 的认领租约与指数退避阶梯（`10s -> 20s -> 40s -> 80s -> 160s -> 300s`），并采用无死锁的 InnoDB 认领 SQL。
- 新增 `ma_wake_recovery_proof` 表，持久化有界（`<= 256 KiB`）的 `JdbcWakeRecoveryStore` 部分/延迟证明检查点，使跨副本或重启后可直接续扫多页日志或复用未到期的延迟证明，同时保持普通短日志（`<= 32` revision、非延迟）零 SQL 写入开销。
- 在清理确认、证明完成/损坏/头推进以及 Session 退役时及时清理两张协调表，避免残留孤儿行。

### 非目标

- **不为本机 Pod I/O 限流器引入分布式信号量：** `ManagedExtensionArchiveStore`、`WorkspaceFileStore`、`WorkspaceFileUploadStore`、`ManagedRuntimeSkillImportService`、`ManagedExtensionPackageService`、`ToolPublicationController`、`ToolPublicationVerifier` 与 `ManagedArtifactService` 中的 `Semaphore` 用于保护单 JVM 的堆内存、文件描述符、临时磁盘与出向连接并发度；保持按 Pod 隔离可让水平扩容自然提升集群吞吐并约束单 Pod 资源上限。
- **不改变 `WakeRecovery` 认领周期与已打戳头（stamped head）语义：** `ma_session_head.wake_retry_at` 与封存时唤醒戳保持不变。
- **不将完整肯定/否定唤醒证明持久化到 SQL：** 仅持久化未完成（`scanned_revision < target_journal_revision`）或纯延迟证明；普通单次通过的证明仍严格基于已提交日志校验，并在完成时删除旧检查点。

## 3. 方案设计

### 3.1 共享 Hosted 清理重试租约（`ma_hosted_cleanup_retry`）

按 `(tenant_id, owner_ref)` 唯一存储每笔清理债务的租约与退避状态，并冗余 `session_id` 及其索引以支持退役有界清理：

- `claim_lease_until BIGINT UNSIGNED NOT NULL`：数据库纪元毫秒时间，未到期前所有副本均跳过扫描与认领。
- `failure_count INT UNSIGNED NOT NULL DEFAULT 0`：跨副本共享的连续失败次数（上限 8），驱动既有 `10s, 20s, 40s, 80s, 160s, 300s` 退避阶梯。

`JdbcHostedCleanupDebtStore` 核心逻辑：

1. **`findOwed(limit, afterCreate, afterOwnerKey)`：** 增加 `AND NOT EXISTS (SELECT 1 FROM ma_hosted_cleanup_retry c WHERE c.tenant_id = r.tenant_id AND c.owner_ref = r.owner_ref AND c.claim_lease_until > <SQL_NOW>)`，在 SQL 层直接跳过已租约或退避中的债务，不占用分页名额、不饿死后续到期债务。
2. **`claim(debt, leaseMillis)`（30 秒执行租约）：** 无死锁 InnoDB 路径：
   - 先无锁 `SELECT claim_lease_until, <SQL_NOW> FROM ma_hosted_cleanup_retry WHERE tenant_id = ? AND owner_ref = ?`。
   - 若不存在：执行 `INSERT IGNORE INTO ma_hosted_cleanup_retry (...) VALUES (..., <SQL_NOW> + ?, 0, <SQL_NOW>, <SQL_NOW>)` 并返回 `inserted == 1`（冷启动并发不触发 S 锁升 X 锁）。
   - 若存在且 `claim_lease_until > now`：直接返回 `false`（不加行锁）。
   - 若存在且 `claim_lease_until <= now`：执行单行条件 `UPDATE ... SET session_id = ?, claim_lease_until = <SQL_NOW> + ?, gmt_modified = <SQL_NOW> WHERE tenant_id = ? AND owner_ref = ? AND claim_lease_until <= <SQL_NOW>` 并返回 `updated == 1`。
3. **`recordAccepted(debt, delayMillis)`：** 仅更新已存在行（`claim_lease_until = <SQL_NOW> + delayMillis, failure_count = 0`）；若行已被并发确认删除，不重新插入孤儿行。
4. **`recordFailure(debt, initialDelayMillis, maxDelayMillis)`：** 对已存在行加 `FOR UPDATE`；若行已不存在则返回 `0`；否则递增 `failure_count = Math.min(current + 1, 8)`、计算 `delay = Math.min(maxDelayMillis, initialDelayMillis << Math.min(failures - 1, 5))`、更新 `claim_lease_until = <SQL_NOW> + delay` 并返回 `failures`。
5. **清理：** `HostedCleanupReferences.apply(...)` 在处理 `"confirmed"` 删除引用时同事务删除对应 `(tenant_id, owner_ref)` 行；`ManagedSessionRetirementStore.deleteOwnerBatch(...)` 按 `(tenant_id, session_id)` 有界清理残留行。

`HostedCleanupRetryCoordinator` 在工作线程中先调用 `store.claim(debt, 30_000)` 再执行 `harness.recheckRecoveryCleanup(...)`，将接受/失败结果写回 SQL，同时保留本地 `attempts` 与 SQL 失败次数同步作为瞬态数据库故障的二级保护。

### 3.2 共享唤醒恢复部分/延迟证明检查点（`ma_wake_recovery_proof`）

按 `(tenant_id, session_id)` 最多保存一行检查点：

- 围栏列：`workspace_id`、`target_journal_revision`、`target_committed_sequence`。
- 进度列：`scanned_revision`、`scanned_sequence`、`proof_json`（`{"pending":[...],"settled":[...],"deferredTurns":[...]}`）、`deferred_until`（可空 `BIGINT UNSIGNED`，非延迟时为 `NULL`）。

`JdbcWakeRecoveryStore` 核心语义：

1. **本地缓存未命中时回读 SQL：** 若 `pendingProofs` 未命中 `candidate`，读取 `ma_wake_recovery_proof`。若 `(workspace_id, target_journal_revision, target_committed_sequence)` 不匹配或内容损坏，删除过期行并从 revision `0` 重新开始（绝不误判已消费）。
2. **延迟到期失效：** 若 `proof.deferred && nowMillis.getAsLong() >= proof.deferredUntil`，删除 SQL 检查点并从 revision `0` 重新扫描，确保到期 `loop` 输入被正确计入。
3. **损坏处理：** 日志校验抛出 `corrupt()` 时先删除 `(tenant_id, session_id)` 检查点再抛出，确保后续扫描从 `0` 重试。
4. **完成清理：** 证明到达 `candidate.journalRevision()` 并得出 `Optional.of(true)` 或 `Optional.of(false)`（或 `recordPending(candidate, false)` 清除提示）时，删除已有检查点。普通单次完成的短日志全程零写入 `ma_wake_recovery_proof`。
5. **单调无死锁保存：** 仅在返回 `Optional.empty()`（部分或纯延迟证明）且非未推进的 SQL 命中时序列化 `proof_json`。若 UTF-8 长度超过 `262_144` 字节（256 KiB），跳过 SQL 写入（如存在旧行则删除）并回退至进程内缓存。否则先无锁探测存在性，不存在则 `INSERT IGNORE`，存在则按 `target_journal_revision < ? OR (target_journal_revision = ? AND scanned_revision <= ?)` 单调条件 `UPDATE`，防止慢副本倒退覆盖新进度。
6. **退役清理：** `ManagedSessionRetirementStore.deleteOwnerBatch(...)` 按 `(tenant_id, session_id)` 删除检查点。

## 4. 风险与缓解

- **多副本并发死锁风险：** 两张表的写入路径均避免对缺失行加锁（无锁探测 + `INSERT IGNORE` 无后续 X 锁升级；已存在行仅按唯一键单行条件更新），并在真实 MySQL 8.4 多线程并发测试中验证。
- **极端日志导致 JSON 膨胀：** 对 `proof_json` 施加 256 KiB 硬上限，超限时平滑退化为进程内续扫，不影响恢复正确性。
- **头推进或数据损坏后的脏检查点：** 所有检查点严格绑定 `(workspace_id, target_journal_revision, target_committed_sequence)`，在不匹配、损坏、完成或退役时立即删除。

## 5. 验证计划

- Schema 契约门禁：`ManagedSchemaTest`、`ManagedSchemaTimeContractTest`、`ManagedSchemaCatalogTest`、`ManagedSchemaMySqlIT`、`ManagedSchemaIdentityColumnsMySqlIT`。
- 清理重试测试：`HostedCleanupDebtStoreTest`、`HostedCleanupRetryCoordinatorTest`、`HostedCleanupRetentionTest`，以及真实 MySQL 8.4 并发认领/退避/确认测试（`CleanupDebtStoreMySqlIT`）。
- 唤醒恢复测试：`WakeRecoveryStoreTest`、`WakeRecoveryStampedHeadsTest`、`WakeRecoveryTest` 及 `WakeRecoveryMySqlIT`，覆盖跨副本部分证明续扫、跨副本延迟证明零重读复用、头推进作废与损坏清理。
- 在 `packages/managed-agent-server` Maven 全模块 reactor 运行 `ClassSizeRatchetTest`、`ModuleArchitectureTest`、Checkstyle 与 SpotBugs。
