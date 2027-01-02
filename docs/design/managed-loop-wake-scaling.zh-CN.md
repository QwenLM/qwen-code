# Managed Agent 自定步调 `/loop` 与唤醒恢复扩容

[English](managed-loop-wake-scaling.md) | [简体中文](managed-loop-wake-scaling.zh-CN.md)

状态：T5，基于 V31 本地实现，待发布验证。

## 问题与现状

T1–T4 已把固定周期 `/schedule` 与 `/loop` 自动化迁移到索引化发现、有界异步派发、背压、租户公平与可选虚拟分片（见 [容量基线](managed-automation-capacity-baseline.zh-CN.md)、[连续派发](managed-automation-continuous-dispatch.zh-CN.md)、[分片调度](managed-automation-sharded-scheduling.zh-CN.md)）。

而自定步调 `/loop` 唤醒（`loop_wakeup`，作为带 `source = "loop"` 和 `notBefore` 的延后 `input.accepted` 写入日志）以及其他所有唤醒恢复路径（`monitor`、`channel`、`child_agent`、`workflow`、`automation`、`session_message`、`pr_event`、`session_delegation` 及审批停靠恢复）仍共用单线程 `WakeRecovery` 扫描器与 V1 的 `idx_ma_head_wake` 索引。

在大规模部署下，存在四处明确的并发与可靠性瓶颈：

1. **`idx_ma_head_wake` 索引队头污染。**
   只要 `is_wake_pending = 1` 或 `wake_head_revision <> journal_revision`，生成列 `is_wake_scan_pending` 就为 `1`。任意活跃 Session 只要收过一次 wake 输入，`JournalCommit` 就会在其活跃期内把 `is_wake_pending` 锁存为 `1`，而 `wake_retry_at` 停在 `0`（或较早时间戳）。关闭或归档 Session 时只更新 `ma_session.status`，未清理 `ma_session_head` 上的 `is_wake_pending` 和 `wake_head_revision`；`HARNESS` 行同样停留在 `is_wake_scan_pending = 1, wake_retry_at = 0`。由于 `idx_ma_head_wake` 仅包含 `(is_wake_scan_pending, wake_retry_at, tenant_id, harness_session_id)`，每轮扫描到期盖章 `/loop`（`wake_retry_at = dueAt`）前都要先越过所有 `wake_retry_at = 0` 的活跃、已关闭和 `HARNESS` 行，并回表关联 `ma_session` 后再全部丢弃。
2. **崩溃未盖章的远期 `/loop` 每 30 秒反复抢占。**
   Harness 未经干净挂起盖章即崩溃时，如果日志中存在远期 `/loop` 唤醒，`JdbcWakeRecoveryStore.hasPendingInput` 虽然能证明全日志仅含延后输入并把 `deferred_until` 写入 `ma_wake_recovery_proof`，却从未把 `ma_session_head.wake_retry_at` 推进到 `deferredUntil`。结果每条崩溃远期 `/loop` 每 30 秒都会重新进入 `findPending`、在 `claim()` 里抢一次 `ma_session FOR UPDATE` 锁并消耗扫描页预算，直到 `notBefore` 到来。
3. **`WakeRecovery.scan()` 单线程同步阻塞。**
   `WakeRecovery` 硬编码每次拉取 `8` 条候选、固定 `2s` 延迟，在单条调度线程上逐个同步调用阻塞的 `harness.recoverForWake`。单个慢冷启或超时就会堵住本副本上其余所有到期 `/loop` 唤醒；同分钟批量到期时即便零开销冷启上限也只有 `4` 次/秒；并且按 `(wake_retry_at, tenant_id, harness_session_id)` 字典序扫描时，单个高并发租户会在突发期饿死其他租户。
4. **多副本突发抢锁冲突。**
   所有控制面副本按相同顺序拉取同一页前若干条候选，在 `claim()` 的 `ma_session FOR UPDATE` 上集中冲突。

### 真实 MySQL 8.4.6 基线（100,020 条 head）

单台 Linux 主机（JDK 21，MySQL 8.4.6 `READ-COMMITTED`，预热后 7 次 JDBC 查询中位耗时）实测数据集：50,000 条活跃 `ACTIVE` 会话（归属 20 个存活 boot）、30,000 条 `CLOSED` 会话、500 条 `HARNESS` 行、19,400 条未来到期 `SEALED` `/loop`、100 条当前到期 `SEALED` `/loop`（`tenant-0000` 占 90 条、`tenant-0999` 占 10 条），以及 20 条崩溃 `ACTIVE` 会话（租约过期、`NULL` 租约、失活 boot、换代 boot 各 5 条）：

| 查询（`LIMIT 16`）                                                        |                                                        基线（`main`） |        T5 优化后（最终 `JdbcWakeRecoveryStore` + V33） |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------: | -----------------------------------------------------: |
| `findPending(16)` 稳态（21 个存活 boot、5 万活跃、3 万已关闭）            |                                                           1,100.57 ms |                                   4.35 ms（快 253 倍） |
| `findPending(16)` 失活 + 换代 boot（换代 boot 上持 2,500 条新代次活跃行） |                                                           1,100.57 ms |     10.02 ms（快 110 倍；换代分支仅读 5 行、0.105 ms） |
| `findPendingPage(16)` 租户公平排除（跳过 `tenant-0000`）                  |                                                 被 `tenant-0000` 独占 |                      9.11 ms（直接命中 `tenant-0999`） |
| `SEALED` hinted=1 单分支                                                  |                     （扫 8 万+ 索引行、3 万次无效 `ma_session` 回表） |                          2.84 ms（仅读 16 行，无排序） |
| `ACTIVE` 租约 `NULL`/过期单分支                                           |                                               （混在 1,100.57 ms 内） |        2.63 ms（仅读 10 行，跳过全部 50,000 条活跃行） |
| 分批 `ma_harness_boot` 查询（稳态 / 失活+换代）                           | （三表 SQL JOIN 被优化器选为 `ma_session` 全表扫，耗时 897–1,151 ms） | 1.11 ms（0 条异常 boot）/ 0.99 ms + 0.11 ms 索引范围扫 |

对照实验还表明：只加索引不清已关闭会话标记会退化到 702.33 ms（优化器改走 `ma_session` 全表扫）；只清已关闭会话不加索引仍需 219.43 ms（仍需越过 50,000 条活跃行）。两项改动必须配合落地。

## 目标与范围

### 范围内

- 兼容迁移 `V33__compat_wake_recovery_indexes.sql`：对已处于终态（`CLOSED`、`ARCHIVED`、`DELETED` 或已退役）的 Session 清理 `is_wake_pending = 0, wake_head_revision = journal_revision`，并在 `ma_session_head` 上新增三条非唯一唤醒发现索引。
- 在 Session 进入 `CLOSED`、`ARCHIVED` 或 `DELETED` 终态时同步清理 `ma_session_head` 的 `is_wake_pending = 0, wake_head_revision = journal_revision`。
- 三分支索引化候选发现（`SEALED`、`ACTIVE` 租约 `NULL`/过期、分批 `ma_harness_boot` 失活/换代 `ACTIVE`），按全局 `(hinted DESC, wake_retry_at ASC, tenant_id ASC, harness_session_id ASC)` 游标分页，并支持在途去重与租户排除。
- 对崩溃未盖章且已证明仅含远期 `/loop` 的 head 执行带围栏的延后写回，把 `wake_retry_at` 推进到 `deferredUntil`，消除 30 秒反复抢锁风暴且不丢失并发到达的 `ma_runtime_stage` 或新写入者。
- `WakeRecovery` 升级为有界异步派发（`wakeRecoveryExecutor`）、抢锁前背压、在途去重、单轮多页连续排空、按租户公平切片与单租户空闲补满，以及按副本偏移打散页内抢锁顺序。
- 在 `qwen.managed-agent.wake-recovery.*` 下暴露可配置项并同步中英文配置参考文档。

### 范围外

- 修改 `WakeRecoveryStore.Candidate` 记录结构或改变 `wake-recovery.scan-delay` 占位符的纯数字毫秒解析规则。
- 在 `ma_session_head` 上新增 `shard_id` 列或引入新的成员租约表。
- 修改 Harness 侧 `/loop` 执行语义、公共 API 或 RocketMQ 唤醒通道。
- T4 `deliveryBacklog` 按租户聚合优化（留待 T4.1 单独处理）。

## 设计方案

### 1. 兼容迁移（`V33__compat_wake_recovery_indexes.sql`）与终态清理

`V33__compat_wake_recovery_indexes.sql` 保持 V1 到 V31 不可变，且严格满足兼容迁移规则（`V<n>__compat_<description>.sql`）：不增表、不增列、不增 `UNIQUE` 键或 `CHECK` 约束，因此 V30 与 V31 旧版本在滚动升级或回滚时无需迁移即可直接启动。

- **历史回填**：仅对 `head_kind = 'MANAGED_SESSION'` 且对应 `ma_session` 已进入永久终态（`status IN ('CLOSED', 'ARCHIVED', 'DELETED') OR retired_at IS NOT NULL`）的记录清零 `is_wake_pending = 0, wake_head_revision = journal_revision`。`CLOSING`、`IMPORTING` 与 `ACTIVE` 行保持不动。
- **持续清理**：在 `AgentLifecycleOperations`（`CLOSE` 完成、`ARCHIVE` 准入与完成）、`WorkspaceCreationStore`（孤儿会话关闭）、`JdbcSessionImportStore`（导入失败退休）以及 `ToolPublicationRetentionStore`（`DELETE` 清理 `is_wake_pending = 0` 时一并同步 `wake_head_revision = journal_revision`）中，沿用既有 `ma_session -> ma_session_head` 加锁顺序清理唤醒标记。
- **`ma_session_head` 三条非唯一索引**（每条键宽均低于 1.2 KB，远低于 InnoDB 3,072 B 上限）：
  - `idx_ma_head_wake_state (head_kind, is_wake_scan_pending, compacted_through_revision, is_wake_pending, state, wake_retry_at, tenant_id, harness_session_id)`
  - `idx_ma_head_wake_active_lease (head_kind, is_wake_scan_pending, compacted_through_revision, is_wake_pending, state, writer_lease_until, wake_retry_at, tenant_id, harness_session_id)`
  - `idx_ma_head_wake_writer (head_kind, is_wake_scan_pending, compacted_through_revision, is_wake_pending, state, writer_id, writer_boot_epoch, wake_retry_at, tenant_id, harness_session_id)`

### 2. 三分支索引发现与游标分页（`WakeRecoveryQueries`）

`WakeRecoveryStore` 保持 `Candidate` 不变，新增 `WakeCursor(boolean hinted, long wakeRetryAt, String tenantId, String sessionId)`、`PendingPage(List<Candidate> candidates, WakeCursor nextCursor)`、`SuspectBoot(String bootId, long leaseEpoch, long leaseUntil)` 与 `suspectBoots()`。每个扫描 tick 只读取一次可疑 boot 快照，并传给每次 `findPendingPage` 调用；简单实现默认无异常 boot。

在每个优先级层（先 `hinted = true`，不足 `limit` 时再查 `hinted = false`），`WakeRecoveryQueries` 执行三条窄索引查询并在 Java 中按 `(wake_retry_at, tenant_id, harness_session_id)` 归并去重后截断到 `limit`：

1. **`SEALED` 分支**：走 `idx_ma_head_wake_state` 范围扫描 `state = 'SEALED' AND wake_retry_at <= NOW`。
2. **`ACTIVE` 租约 `NULL`/过期分支**：走 `idx_ma_head_wake_active_lease` 范围扫描 `state = 'ACTIVE' AND (writer_lease_until IS NULL OR writer_lease_until <= NOW) AND wake_retry_at <= NOW`。
3. **`ACTIVE` 失活/换代 boot 分支（分批 boot 查询）**：
   - 从 `ma_harness_boot` 读取全部 `lease_until <= NOW` 或 `lease_epoch > 1` 的可疑 boot，按每批最多 64 个全部处理完，绝不截断。
   - 每批走 `idx_ma_head_wake_writer` 以 `writer_id = ? AND (writer_boot_epoch <> ? OR capturedLeaseUntil <= NOW)` 加 `NOT bootLive(h)` 查询 `ma_session_head`。当前代次的存活会话会被索引范围直接跳过；若 boot 在可疑发现与 head 查询之间刚好过期（捕获的租约时间已过去），仍会匹配任意代次的 head。
   - **Boot 清理不变量**：`JdbcHarnessBootLeaseStore.sweep` 在 `lease_until <= NOW - MAX_LEASE_MILLIS` 之后才会删除 boot 行，届时该 boot 下所有会话的 `writer_lease_until <= NOW` 必然成立，已由分支 2 兜底。因此仍持有未来写者租约的 head 不会被已清理的 boot 行漏掉，任意数量的失活或换代 boot 都会被分批完整覆盖。

游标翻页使用展开比较式 `(h.wake_retry_at > ? OR (h.wake_retry_at = ? AND (h.tenant_id > ? OR (h.tenant_id = ? AND h.harness_session_id > ?))))`，避免 MySQL 8.4 对行值比较做物化；`SEALED` 分支可直接按有序键集定位，范围分支则在各自索引范围之后应用游标，不扫描前序行。

### 3. 崩溃未盖章 `/loop` 的带围栏延后写回

`JdbcWakeRecoveryStore.hasPendingInput(candidate)` 继续保持不对 `ma_session_head` 产生副作用。当其证明到 `candidate.journalRevision()` 的完整日志仅包含未到期 `/loop` 输入时，内存缓存的证明已携带 `proof.deferredUntil`。

- `store.deferredUntil(candidate)` 以 O(1) 返回该已证明的 `deferredUntil`（若证明仅局部完成、已结清、已到期或非延后，则返回 `0`）。
- `WakeRecovery` 随后调用 `store.deferUntil(candidate, deferAt)`：在事务内先锁 `ma_session FOR UPDATE`（与 `claim` 及 `JdbcRuntimeStageStore.stageBatch` 锁序一致），确认不存在可唤醒的 `ma_runtime_stage` 记录后，对 `ma_session_head` 执行带围栏更新 `is_wake_pending = TRUE, wake_retry_at = ?`（条件为 `journal_revision = candidate.journalRevision()`、`compacted_through_revision = 0`、`wake_seal_revision IS NULL OR wake_seal_revision <> journal_revision`、`wakeAtMillis > SQL_NOW`（防止应用时钟滞后于数据库时钟时出现紧密自旋）且 `UNOWNED`）。
- 若在 `deferAt` 之前发生并发 `acquireWriter`（`LEAST(wake_retry_at, now + RETRY_MS)`）、`JdbcRuntimeStageStore.stageBatch` 或 `AgentActionParking.unparkForApprovalChange`，都会立即把 `wake_retry_at` 拉回当前时间，不会丢失唤醒。

### 4. 有界异步派发、背压、租户公平与突发打散

`WakeRecovery` 新增独立线程池 `wakeRecoveryExecutor`（`ThreadPoolTaskExecutor`，前缀 `wake-recovery-worker-`），由 `qwen.managed-agent.wake-recovery.*` 控制：

| 配置项              | 默认值 | 约束           | 作用                                                                                                                                   |
| ------------------- | ------ | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `threads`           | `4`    | `>= 1`         | 并发唤醒恢复工作线程数                                                                                                                 |
| `queue-capacity`    | `64`   | `>= 1`         | 有界排队容量（单副本在途上限 `threads + queueCapacity`）                                                                               |
| `page-size`         | `16`   | `>= 1`         | 每页拉取候选条数                                                                                                                       |
| `pages-per-scan`    | `4`    | `>= 1`         | 有空余槽位时单轮扫描最多连续排空页数                                                                                                   |
| `claim-retry-delay` | `30s`  | `0 < d <= 30s` | `claim()` 写入 `wake_retry_at` 的持久化重试间隔；上限 30 秒，使写者获取时的 `LEAST(wake_retry_at, now + 30s)` 不会降低抢占已写入的延迟 |

`qwen.managed-agent.wake-recovery.scan-delay`（`2s`）维持 `@Scheduled` 占位符不变，确保原有纯数字按毫秒解析的行为完全兼容。

每轮扫描流程：

1. 若 `!harness.isAvailable()` 立即返回；否则每个 tick 只读取一次可疑 boot 快照并传给每次 `findPendingPage` 调用。抓取循环在 `reserved >= maxInFlight` 时也会停止。
2. **抢锁前背压**：在把任务提交给执行器之前先预占执行槽位、`(tenantId, sessionId)` 在途键与租户在途计数；工作线程开始执行时才调用 `store.claim(candidate, claimRetryDelayMs)` 做 SQL 抢占，若抢占已被其他副本或终态转换夺走则立即返回并释放。提交被拒时立即释放，工作线程结束时在 `finally` 释放。槽位耗尽时绝不派发任务，既避免饱和副本无谓推迟未认领行，也避免长时间排队的旧任务重新加载其他副本已完成的 Session。
3. **租户公平与单租户满载**：所有合法的 `pages-per-scan`（包括 `1`）都启用公平切片。公平阶段每个租户最多持有 `Math.max(1, threads)` 个在途唤醒；达到上限后加入 `saturatedTenants`，下一页从 `cursor = null` 起排除饱和租户，保证同一轮扫描即可发现并唤醒其他租户的到期 `/loop`。若排除后返回 0 行（无其他租户等待），立即切入非受限补满阶段，让单一高负载租户仍可用满全部 `threads + queueCapacity` 槽位。公平重查与补满抓取合计最多额外执行 2 次抓取（`maxFetches = pagesPerScan + 2`）。
4. **多副本突发打散**：生产 `@Autowired` 构造器分配非零副本偏移种子，多副本面对同一页到期 `/loop` 候选时从不同起点环形遍历抢锁，无需新增成员表即可显著降低同步到期突发时的 `FOR UPDATE` 冲突。旧 4 参构造器保留同步内联 `Runnable::run` 与 `0` 偏移，保证既有单测确定性。

### 5. 低基数运行指标与 Harness 容量拒绝短退避（T5.1）

为在不引入新配置项与高基数标签的前提下暴露扩容关键路径状态，`WakeRecovery` 复用既有的 `ManagedMetrics.recordRecovery("wake", outcome)`（由 `MicrometerManagedMetrics` 导出为 `managed.turn.recovery{kind="wake", outcome=...}`，严格只包含低基数标签，绝不传入 tenant、session 或 turn ID）：

| `outcome`          | 触发条件                                                                         |
| ------------------ | -------------------------------------------------------------------------------- |
| `ok`               | 既有：`harness.recoverForWake` 恢复成功                                          |
| `deferred`         | 既有：`harness.recoverForWake` 失败，等待后续重试                                |
| `backpressure`     | 扫描因达到 `threads + queueCapacity` 在途上限或执行器拒绝提交而提前停止/跳过抢占 |
| `fair_yield`       | 某租户触达单租户公平切片，扫描触发让渡并切到排除饱和租户的下一页                 |
| `deferred_loop`    | 崩溃未盖章的远期 `/loop` 通过 `deferUntil` 带围栏成功推迟至 `notBefore`          |
| `capacity_backoff` | 工作线程命中 Harness 瞬时容量/不可用拒绝，或扫描命中退避窗口而跳过抢占           |

#### 副本级短退避窗口

当 `harness.recoverForWake` 因 Harness 饱和、冷启限流或瞬时不可用被拒时，若同轮继续把剩余 64 条到期会话全部抢占，只会把它们无谓推迟 30 秒。`WakeRecovery` 维护轻量无锁的副本级冷却截止时间（`AtomicLong capacityBackoffUntilMillis`），窗口时长由既有重试配置推导为 `Math.min(claimRetryMs, 5_000L)`，不新增配置开关：

- **瞬时容量/不可用拒绝判定**：
  - 触发全局短退避：
    - 直接瞬时 Harness 失败类型：`HarnessCapacityFailure`、`HarnessTransportFailure`（含 HTTP 执行器饱和与启动期 pre-contract 404）以及 `HarnessGenerationFailure`（boot 换代/重启）；
    - HTTP `503`/`429` 的 `ManagedAgentException`（显式排除 `HarnessClaimWait`，因平台线程在 pull 模式下登记拉取需求必然抛出该信号而非过载），以及可重试且 HTTP `503`/`429` 的 `RuntimeBrokerException`；
    - `HarnessHttpFailure` 与 `HarnessSessionRefusedFailure`（含嵌套于 `HarnessMutationUnknownFailure` 等 cause 链）满足 HTTP `503`/`429`、显式过载码 `hosted_session_open_busy` / `hosted_harness_quiescing`，或 `managed_session_open_failed` 且 `reason=tenant_guard_contended`（瞬时存储租户守卫争用，与既有加载就绪重试语义一致）；
    - 由 `HarnessMutationUnknownFailure` 包装的非 JSON 传输 `IOException` cause（如加载超时或连接重置）。
  - 绝不触发全局退避：单会话业务、数据或冲突错误，包括 HTTP `400`、`404`、普通 `409`（含 `hosted_session_closing` 与 `managed_session_writer_conflict`）、HTTP `500`、不可重试的 `RuntimeBrokerException`、`HarnessClaimWait`、普通 `managed_session_open_failed`（写入围栏或历史损坏）、`HarnessProtocolFailure` 与 JSON 解析失败（含 Jackson `JsonProcessingException`）以及普通 `IllegalStateException`。
- **冷却行为**：
  - 工作线程命中瞬时容量/不可用拒绝时，通过 `accumulateAndGet(now + backoffMs, Math::max)` 推进冷却截止时刻并上报 `capacity_backoff`。
  - 处于 `now < capacityBackoffUntilMillis` 期间时，`scan()` 入口立即返回且不发起 SQL 发现查询，已在页内循环中的扫描在下一个守卫检查处停止，并上报 `capacity_backoff`；冷却期间出队的排队工作线程同样跳过 SQL 抢占并释放槽位，不写入 `wake_retry_at`。在拒绝被观察到之前已经完成抢占并进入 `recoverForWake` 的候选仍会完成该次尝试并记为 `deferred`；守卫观察到冷却标志后不再派发或抢占。
  - 只要任意工作线程完成一次 `harness.recoverForWake`（`ok`），立即将 `capacityBackoffUntilMillis` 清零以恢复全速；否则冷却到期后自动恢复探测。

## 发布与风险

- **迁移说明**：`V33__compat_wake_recovery_indexes.sql` 会在 `ma_session_head` 上建三条索引并清理终态行标记，大库建议在低峰窗口执行；迁移完成后 V30 与 V31 旧副本仍可兼容运行或回滚。
- **已知权衡**：
  - 三条新增索引会增加 `ma_session_head` 写入开销，但相对日志提交本身处于可控范围。
  - 页内偏移打散可降低同步突发时的 `claim()` 锁竞争，但多副本仍共享发现查询而未对 `ma_session_head` 做静态分片；后续如需更大规模发现分流，可在 T5 之上继续叠加而不推翻本方案。
  - 租户公平切片作用于单副本在途预算，不是集群级租户硬配额。
  - 容量退避窗口作用于单副本且上限固定为 `min(claimRetryDelay, 5s)`，不增加新配置项；多 Harness 池下若个别节点瞬时拒绝，其他在途成功回复会立刻清零冷却窗口。
  - 失活/换代 boot 分支会分批扫描全部可疑 boot（`lease_until <= NOW` 或 `lease_epoch > 1`，绝不截断），因此每个优先级层的成本随可疑 boot 数量线性增长。在 MySQL 8.4.6 上构造 1,070 个可疑 boot（70 个失活 + 1,000 个换代存活）、50,000 条 epoch-2 活跃 head 与 7 条可检出的滞留 head 时，完整 `findPending(16)` 一遍实测 239 ms；按 tick 读取的快照使每轮只读一次 `ma_harness_boot`，但分批 `ma_session_head` 查询仍会在每次取页时重复执行（且每次取页最多评估两个优先级层），因此一轮的 boot 分支成本最高为 `maxFetches` × 单次遍历成本——按默认配置 `maxFetches = pagesPerScan + 2 = 6`、1,070 个可疑 boot 时约 1.4 秒。失活 boot 行会在 `MAX_LEASE_MILLIS` 清理窗口后退出可疑集合，而换代后的存活 boot 行会持续留在其中。

## 验收标准

1. **V31 → V33 兼容与回填**：在 H2 和 MySQL 上升级含数据的 V31 库，`CLOSED`/`ARCHIVED`/`DELETED`/已退役会话的 `is_wake_scan_pending` 清零，活跃的到期与远期 `/loop` 保持完好，并通过 `ManagedSchemaCompatibleMigrationTest` 与 `ManagedLocalH2CrossVersionUpgradeSmokeTest`。
2. **终态清理**：关闭、归档或删除活跃会话后，`ma_session_head.is_wake_scan_pending` 立即变为 `0`。
3. **三分支发现一致性**：`SEALED`、`ACTIVE` 租约过期/`NULL`、`ACTIVE` 失活 boot、`ACTIVE` 换代 boot 均按 `(hinted DESC, wake_retry_at ASC, tenant_id ASC, harness_session_id ASC)` 正确返回（即使可疑 boot 超过 64 个），同时跳过所有活跃会话（含换代 boot 新代次会话）；跨页游标不漏行、不重复；单轮多页扫描只读取一次可疑 boot 快照。
4. **崩溃远期 `/loop` 延后写回**：未盖章远期 `/loop` 完成证明后把 `wake_retry_at` 推进到 `notBefore`，到期前不再按认领重试间隔反复抢锁；若并发出现可唤醒 `ma_runtime_stage` 或新写入者则拒绝延后；到期后正常唤醒。
5. **异步并发、背压与公平性**：单个阻塞的 `recoverForWake` 不阻塞同轮其他到期 `/loop`；抢锁量永不超过 `threads + queueCapacity`；高并发租户不饿死其他租户；单租户突发仍能打满线程池；MySQL 8.4 多并发扫描器下每条到期会话仅被成功抢占一次。
6. **低基数唤醒指标与容量退避（T5.1）**：`WakeRecovery` 通过 `managed.turn.recovery{kind="wake", outcome=...}` 上报 `backpressure`、`fair_yield`、`deferred_loop`、`capacity_backoff` 且不含高基数标签，既有 `ok`/`deferred` 语义保持不变；瞬时容量/不可用拒绝（含 `HarnessCapacityFailure`、`HarnessTransportFailure`、`HarnessGenerationFailure`、HTTP `503`/`429`、冷启 `hosted_session_open_busy`、节点排空及 `tenant_guard_contended`）触发 `min(claimRetryMs, 5_000)` 毫秒副本冷却并阻止后续派发与抢占（观察冷却标志前已抢占或在途的候选仍可完成该次尝试，冷却期间出队的任务跳过抢占）；非容量错误（含 `HarnessClaimWait`、`400`/`404`/普通 `409`、普通 `managed_session_open_failed`、协议/JSON 解析失败及普通 `IllegalStateException`）不触发全局冷却；单次工作线程成功立刻清除冷却；冷却到期后自动恢复探测。
7. **配置与门禁**：新配置项启动校验、配置参考文档 `--check`、双套 Checkstyle、`ModuleArchitectureTest`、`ClassSizeRatchetTest`、Flyway 唯一性与迁移不可变性检查全部通过。
