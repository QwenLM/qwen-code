# Side Query 与 Client-Files Relay 事务与锁优化

[English](2026-12-16-managed-agent-side-query-client-files-tx-locks.md) | [简体中文](2026-12-16-managed-agent-side-query-client-files-tx-locks.zh-CN.md)

## 状态与范围

- **状态**：代码已实现并通过本地 H2 与静态门禁验证（9 组定向单测共 106 项、两组 Checkstyle、SpotBugs 与 Prettier 全绿）；真实 MySQL 8.4 集成门禁待 CI 验收。
- **日期**：2026-12-16（基线 `origin/main@23a95c196bad`）。
- **范围**：`packages/managed-agent-server/persistence`（`ManagedSideQueryStore`、`SideQueryConversation`、`SideQueryRequests`、`ClientFilesRelayStore`）与 `packages/managed-agent-server/verification`。
- **相关设计**：[Managed Agent 显式 `FOR UPDATE` 锁消减（续批）](2026-12-16-managed-agent-for-update-reduction.zh-CN.md)、[Managed Agent 锁优化方案（Batch 1–3）](2026-12-03-managed-agent-lock-reduction.zh-CN.md)。

## 问题背景

1. **`ManagedSideQueryStore.context()` 在会话投影已最新时仍无条件排他锁热点行**：
   - 受类级 `@Transactional` 影响，每次查询侧查上下文都会开启读写 `REPEATABLE READ` 事务，依次对 `ma_session`、`ma_session_head` 和 `ma_session_record (CONVERSATION)` 加排他 `FOR UPDATE` 锁，并在持锁期间执行 `SideQueryConversation.capture`。
   - 即使 `ma_session_head` 缺失，异常处理分支仍调用加 `FOR UPDATE` 的 `SideQueryConversation.state`（对不存在行产生 InnoDB 间隙锁）。
   - `admit()` 在自动 recap 分支中自调用 `context()`，在已经锁定并捕获 `source` 后再次重复锁 `ma_session`、`ma_session_head` 和 `ma_session_record`。
2. **`ManagedSideQueryStore.claimOf()` 与 `reconcileExpired()` 存在多余事务及跨 Session 多行锁风险**：
   - `claimOf()` 仅执行一条 `SELECT`，却落在类级读写 `@Transactional` 内。
   - `reconcileExpired()`（每实例每秒调度一次）即使无任何过期记录也会开启读写事务；存在跨多个 Session 的过期记录时，会在同一个事务里按无序顺序循环锁最多 32 个无关 `ma_session`。
3. **`ClientFilesRelayStore` 将高频轮询读与周期清扫全部包在类级读写事务中**：
   - `find`、`findBySession`、`queuedCount`、`queued`、`request`（每次 waiter 轮询与中继 tick 都会调用）每次单条 `SELECT` 均开启读写 `REPEATABLE READ` 事务。
   - 每 30 秒触发的清理任务（`expireBefore`、`closeExpiredBindings`、`deleteSettledBefore`）空扫时仍开读写事务，且 `closeExpiredBindings` 在单事务内串联最多 64 个无关 binding 的更新，而非各自独立原子 CAS 更新。

## 目标与非目标

### 目标

- 为 `ManagedSideQueryStore.context()` 增加免事务、无锁快路径：当 `CONVERSATION` 投影已与 `ma_session_head` 对齐（或 head 缺失）时直接返回；仅在首次初始化或落后于 `head.journal_revision` 时进入短写事务，并对 `ma_session_head` 使用 `FOR SHARE`。
- 消除 `ManagedSideQueryStore.admit()` 中对 `context()` 的冗余自调用，同时在 `admit()` 中保留 `ma_session_head` 的 `LockMode.UPDATE`，杜绝与后续 `ToolPublicationRetentionStore.read()` 发生 S→X 锁升级死锁。
- 为 `ManagedSideQueryStore.claimOf()` 与 `reconcileExpired()` 标注 `Propagation.SUPPORTS`，使每秒空扫零事务，且过期处理按单 Session 独立短事务执行并在持锁下复核过期条件。
- 为 `ClientFilesRelayStore` 的 5 个单语句轮询读标注 `Propagation.SUPPORTS, readOnly = true`，为 3 个周期性清扫方法标注 `Propagation.SUPPORTS`，在保持多语句写方法（`registerCapturingPrevious`、`restore`、`enqueueBounded`）事务语义不变的前提下消除轮询与空扫事务开销。
- 保持 `ManagedSideQueryStore` 行数低于 ratchet 上限并同步收紧 `class-size-ratchet.properties`。

### 非目标

- 不改动锁序契约（`ma_session -> ma_session_head -> ma_session_record`）、HTTP/API 契约、错误码或 V1 表结构。
- 不改动 `ClientFilesRelayStore.registerCapturingPrevious`、`restore`、`enqueueBounded` 的加锁契约（由 `ClientFilesRelayRegistrationMySqlIT` 守卫）。

## 设计决策与理由

1. **`ManagedSideQueryStore.context()` 无锁快路径 + 惰性投影慢路径**：
   - `SideQueryConversation.tryFastPrefix` 无锁读取 `ma_session_head` 与 `ma_session_record (CONVERSATION)`。当 `mainInputBoundary` 已初始化且 `projected == head.journal_revision`（`revision > 0` 时同时核对 `lastCommitDigest` 与 `acceptedTurns`）时直接返回 `Prefix`，零事务、零行锁。
   - 仅当未初始化或落后于 `head.journal_revision` 时，通过 `TransactionTemplate` 开启短写事务，按 `ma_session (FOR UPDATE)` → `ma_session_head (FOR SHARE)`（`context()` 不写 head 且不申请读租约）→ `ma_session_record (CONVERSATION) (FOR UPDATE)` 推进并落库投影。
2. **保障 `ManagedSideQueryStore.admit()` 不发生 S→X 锁升级**：
   - `admit()` 后续调用 `ToolPublicationRetentionStore.read()`，其内部 `lockSessionHead` 会对 `ma_session_head` 加 `FOR UPDATE`。因此 `admit()` 调用 `SideQueryConversation.captureHead` 时保持 `LockMode.UPDATE`，杜绝同事务 S→X 升级。
   - 用直接计算 `automaticEligible(source, latestRecap(...))` 替代 `admit()` 内对 `context()` 的自调用，省去重复的 session / head / conversation 加锁与模型配置查询。
3. **`ManagedSideQueryStore.reconcileExpired()` 单 Session 短事务与并发复核**：
   - 候选扫描在 `Propagation.SUPPORTS` 下无锁执行并按 `(tenant_id, session_id, query_id)` 排序；无候选时直接返回 0，零事务。
   - 每条候选通过独立 `TransactionTemplate`（`expireOne`）处理，单事务至多锁一个 `ma_session`，并在持锁下重新校验过期条件，防止与刚提交 `publishInput`（`is_input_ready = 1`）的合法查询竞态误杀。
4. **`ClientFilesRelayStore` 保留类级 `@Transactional` 并对读/清扫覆盖 `Propagation.SUPPORTS`**：
   - 保留类级 `@Transactional` 可确保所有多语句写方法（`registerCapturingPrevious`、`restore`、`enqueueBounded` 及后续新增写方法）默认受事务保护，无需逐一重复标注。
   - 对 5 个单语句读方法覆盖 `Propagation.SUPPORTS, readOnly = true`、对 3 个周期清扫方法覆盖 `Propagation.SUPPORTS`，可消除生产独立调用下的全部 `BEGIN`/`COMMIT` 往返，同时在测试套用外层事务时仍自动加入事务。
5. **高内聚拆分以遵守类行数 Ratchet**：
   - 将 `verifyPrefix` 移入 `SideQueryConversation`、将 `verifyInputClosure` 移入 `SideQueryRequests`，使 `ManagedSideQueryStore` 从 `796` 行降至 `776` 行，并同步下调 ratchet 上限至 `776`。

## 约束与风险

- **MySQL 8.4 实库并发行为**：本地测试通过 JDBC 代理校验 MySQL `FOR SHARE` SQL 生成、并通过真实 Spring AOP `TransactionInterceptor` 代理计数验证事务开启次数，但真实 InnoDB 并发锁兼容性仍依赖 CI `-Pmysql-integration` 门禁。
- **兼容带外层事务的测试调用**：采用 `Propagation.SUPPORTS`（而非 `NOT_SUPPORTED`），确保生产独立调用不开事务，而现有用 `tx(...)` 包裹 store 调用的单测保持兼容。

## 验证计划与验收标准

- **本地 Java 单测与静态检查（已通过）**：
  - `SideQueryAndClientFilesTxLockTest`（5）、`ManagedSideQueryStoreTest`（13）、`ManagedSideQueryServiceTest`（15）、`ClientFilesRelayStoreTest`（23）、`ClientFilesRelayServiceTest`（40）、`ManagedClientFilesRetirementTest`（1）、`ExplicitLockReductionTest`（7）、`ClassSizeRatchetTest`（1）、`ModuleArchitectureTest`（1）—— 共 106 项测试，0 失败，0 错误。
  - 全部两组 Checkstyle（`checkstyle:check` 与 `checkstyle:check@runtime-broker-checkstyle`）0 违规；SpotBugs（`persistence`）0 告警、0 错误。
  - 双语设计文档 Prettier 格式校验通过。
- **必需的 CI MySQL 8.4 门禁（待 CI 验收）**（`-Pmysql-integration`）：
  - `ManagedSideQueryStoreMySqlIT`、`ClientFilesRelayRegistrationMySqlIT` 及全量 `mysql-integration` 套件。
- 最终验收需等待 CI MySQL 8.4 门禁全部通过。
