# 跨副本共享的 SQL Hosted Harness 能力合约

[English](2026-12-03-managed-harness-shared-contract.md) | [简体中文](2026-12-03-managed-harness-shared-contract.zh-CN.md)

状态：已在 `feat/managed-harness-shared-contract` 实现（基于 [#18948](https://github.com/QwenLM/qwen-code/pull/18948) 合并后的 `main`），2026-12-03。跟踪 [#18945](https://github.com/QwenLM/qwen-code/issues/18945) 第 7 项（pull 模式按副本锁死合约），并解除阻塞第 3 项（拆分多副本独立 `server` 与 `harness` Deployment）的 readiness 死锁。

## 1. 问题与现状

在 [#18948](https://github.com/QwenLM/qwen-code/pull/18948) 将 Hosted Harness 统一到纯 Pull 调度后，`HarnessPoolConnector` 仍把协商出的 Harness 能力合约（`features`、`titleProtocolVersion`、`lifecycleProtocolVersion`、`lifecycleV2Profiles`）仅保存在进程内存变量（`private volatile Contract contract`）中，且首个访问该副本的 poller 或通道协商一旦写入就终身锁死：

1. **扩缩容与副本替换时的 Readiness 死锁**：`awaitsContract()` 返回 `contract == null`，驱动 `harnessContract` 健康检查。当 `server` 与 `harness` 运行在独立的 Kubernetes Deployment 中并通过 ClusterIP Service（`publishNotReadyAddresses: false`）通信时，新启动的 `server` Pod 处于 `NotReady`，ClusterIP 不会向其转发 work-poll，导致新副本永久停留在 `NotReady`。
2. **Harness 滚动升级期间的跨副本脑裂**：当 `v1`（`C1`）与 `v2`（`C2`）在滚动升级期间并存时，副本 A 锁死 `C1` 并拒绝所有 `v2` poller 与通道（`503 harness_pool_unavailable`），而副本 B 锁死 `C2` 并拒绝所有 `v1` poller 与通道。
3. **升级收敛后的永久锁死**：即便所有 `v1` Harness 均已排空退出，副本 A 仍终身保持 `C1`，必须手动重启 Java 进程才能恢复。

## 2. 目标与非目标

### 目标

- 在 MySQL（`ma_harness_contract`）中按 `capability_digest` 持久化当前活跃的 Hosted Harness 能力合约，并以数据库时钟（`ManagedSchemaTime.SQL_NOW`）维护租约，使所有控制面副本观测到同一份合约。
- 允许新启动或重启的副本立即从 SQL 加载共享合约（启动时、周期维护扫描以及 `awaitsContract()` 按需触发），无需等待直接 poll 即可通过 `harnessContract` readiness 检查。
- 支持**零中断的向前兼容 Harness 滚动升级**（`v1` -> `v2`，满足 `C2 ⊇ C1`）：`v2` poller 立即在 `C1` 下承接新 claim 和通道请求（且不续租 `C1`），待所有 `v1` 排空退出且 `C1` 的 60 秒租约到期后，集群自动升格到 `C2`，无需重启 Java 副本。
- 保持严格的 fail-closed 安全边界：不满足当前活跃合约的弱化或不兼容 poller 永不降级集群合约，且不会收到任何 claim 或 reoffer。
- 支持有界回滚（`v2` -> `v1`）：当所有 `v2` 停止且活跃租约过期后自动切回 `C1`，无需重启 Java 副本。
- 通过单副本限频将稳态 SQL 开销控制在极低水平。

### 非目标

- 修改参考 Kubernetes Helm chart 模板或为内部 Service 配置 `publishNotReadyAddresses`（留在后续多副本 Helm chart PR 中完成）。
- 修改 Hosted Harness CLI（`packages/cli`）的 work-poll 协议或路由。
- 引入 V2+ Flyway 迁移（按 `packages/managed-agent-server/AGENTS.md` 约定直接修改 `V1__managed_schema.sql` 基线）。

## 3. 设计决策

| 决策                               | 选择                                                                                                                                                                                                                                                                                                                                                                        | 理由                                                                                                                                                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 存储结构                           | 在 `ma_harness_contract` 中按 `capability_digest` 存单行（`capability_digest`、`contract_hash`、`contract_json`、`lease_until`、`generation`、`gmt_create`、`gmt_modified`、代理主键 `id`）                                                                                                                                                                                 | 避免按 poller 频繁增删行与 GC，按能力摘要天然隔离，稳态 DB 开销仅为限频的单行主键读写。                                                                                                                                           |
| 规范哈希                           | 固定键序 JSON（`features`、`lifecycleProtocolVersion`、`lifecycleV2Profiles`、`titleProtocolVersion`）加字典序排序集合，用 `DigestUtils.sha256Hex` 计算摘要                                                                                                                                                                                                                 | 确保相同能力集合在不同副本或不同输入顺序下生成完全一致的 `contract_hash`。                                                                                                                                                        |
| 兼容判定                           | `HarnessContract.satisfies(required)`：`features.containsAll(required.features)`、`lifecycleV2Profiles.containsAll(required.lifecycleV2Profiles)`，且当 required 非 0 时 `titleProtocolVersion` 与 `lifecycleProtocolVersion` 相等                                                                                                                                          | 允许向前兼容的 `v2`（`C2 ⊇ C1`）在滚动升级重叠期立即在 `C1` 下提供服务实现零中断，同时继续拒绝弱化或不兼容的 poller。                                                                                                             |
| 续租与升格                         | `contractLeaseMillis = max(60_000, writerLeaseDuration + 15_000)`（在 `writer-lease-duration` 之上覆盖一个 15 秒续租节流窗口）。仅当 `contract_hash` 精确匹配时才续租 `lease_until`；当 `lease_until <= SQL_NOW` 时，下一个合法 poller 原子替换该行并递增 `generation`；已缓存的 holder 通道复用时同步复验 `agrees(contract)`，防止升格后继续把请求路由到不兼容的旧缓存通道 | 任何存活中的 `v1` poller（包括 `freeSlots = 0` 的排空阶段）即便受 15 秒续租节流影响，其 `C1` 租约仍晚于所有 `v1` 写租约到期；`C1` 过期后 `v2` 无感升格到 `C2`，缓存命中与缓存未命中副本保持完全一致的 fail-closed 边界。          |
| 无死锁 SQL 写路径                  | 先无锁检查行是否存在；冷启动时执行 `INSERT IGNORE`（冲突失败方在 MySQL/MariaDB 下通过 `FOR SHARE` 当前读、在 H2 下直接读取获胜行）；稳态续租与过期升格路径按 `capability_digest` 执行单行 `SELECT ... FOR UPDATE`                                                                                                                                                           | 既消除空表冷启动时的 InnoDB gap-lock 死锁，也消除二级唯一索引并发冷启动冲突时 S 锁升 X 锁的死锁，同时在稳态续期路径避免无谓消耗 `AUTO_INCREMENT`。                                                                                |
| 全 Harness 短暂中断 vs 0->1 冷启动 | 空表时返回 `null`（`awaitsContract() == true`）；已过期行仍返回最近一次合约（`live = false`），使 `awaitsContract()` 保持 `false`                                                                                                                                                                                                                                           | 保留新库冷启动的 P5 约束（Kubernetes 中由后续 PR A3 为内部 Service 配置 `publishNotReadyAddresses: true` 以让首个 poll 到达启动中的 Pod），同时避免所有 Harness 短暂重启导致 Java Pod 集体掉 `NotReady` 再次引发 ClusterIP 死锁。 |
| 单副本限频                         | 精确匹配时每副本至多每 `15_000 ms` 续租一次；合约不同时至多每 `5_000 ms` 探测一次升格；启动时和每 `5_000 ms` 维护周期同步一次；`contract == null` 时 `awaitsContract()` 按需同步限频 `1_000 ms`；`channel()` 遇到不匹配时先做一次不限频同步再决定是否返回 `503 harness_pool_unavailable`                                                                                    | 在几乎不增加 DB 负载的同时，保证跨副本快速就绪与及时收敛。                                                                                                                                                                        |

## 4. 下游消费者与边界

- `HarnessPlacementStore`（`contracts`）：新增 `HarnessContract`（含 `satisfies`）、`SharedContract`、`findContract(String capabilityDigest)` 与 `observeContract(String capabilityDigest, HarnessContract offered, long leaseMillis)`。
- `ManagedSchemaContract`（`contracts`）、`V1__managed_schema.sql`（`persistence`）、`ManagedSchemaTest` 与 `ManagedSchemaTimeContractTest`：登记 `ma_harness_contract` 及其业务唯一键与无符号毫秒时间戳列。
- `JdbcHarnessPlacementStore`（`persistence`）：基于 `ManagedSchemaTime.SQL_NOW`、规范 JSON 序列化、`DigestUtils.sha256Hex`、冷启动 `INSERT IGNORE` + `FOR SHARE` 与稳态单行 `SELECT ... FOR UPDATE` 实现 `findContract` 和 `observeContract`。
- `HarnessPoolConnector`（`adapters`）：在启动、维护周期、`awaitsContract()` / `channel()` 按需路径与限频 `recordHolderPoller()` 中从 `HarnessPlacementStore` 同步本地 `contract`；将 `agrees()` 与 `holderPoller()` 从 `.equals()` 改为 `.satisfies()`。瞬时 DB 故障时保留内存中最近一次有效合约而不清零。
- `HarnessConfiguration`、`HarnessWorkPoll`、`HarnessCoordinator`、`application.yml` 与 `packages/cli`：无需修改。

## 5. 验证计划

- **Schema 门禁（`ManagedSchemaTest`、`ManagedSchemaTimeContractTest`、`ManagedSchemaCatalogTest`）**：验证 `ma_harness_contract` DDL、业务唯一键、无符号毫秒时间戳列与表集合一致性。
- **Store 单元与 MySQL 8.4 集成测试（`HarnessPlacementStoreTest`、`HarnessPlacementMySqlIT`）**：
  - 空库下 `findContract` 返回 `null`。
  - 多线程并发冷启动 `observeContract` 在 MySQL 8.4 上收敛为单行（`generation = 1`）且无死锁。
  - 同哈希 poll 单调续租且不递增 `generation`；租约有效期内不同哈希 poll 既不覆盖也不延长 `lease_until`。
  - 过期行（`lease_until <= SQL_NOW`）仍可由 `findContract` 读出（`live = false`），同哈希续租保持 `generation` 不变，新哈希原子升格（`generation + 1`）。
  - 不同 `capability_digest` 作用域完全隔离。
- **多副本连接器测试（`HarnessPoolConnectorTest`）**：
  - 未收到任何直接 poll 的对端副本通过共享存储读取已协商合约，立即返回 `awaitsContract() == false` 与一致的 `supports*()`。
  - 向前兼容滚动升级（`C2 ⊃ C1`）：`C1` 存活期间，`v2` poller 在双副本上均可承接 claim、reoffer 与通道，同时双副本继续对外宣告 `C1`；`C1` 过期后 `v2` 升格存储为 `C2`（`generation = 2`），双副本同步收敛到 `C2`。
  - 弱化 poller（`C0` 缺少 `model-selection/1`）：被拒绝（`acceptsWorkPullClaims == false`、`acceptsWorkPullReoffers == false`、通道抛 `503`），`supportsModelSelection()` 保持 `true`。
  - 回滚（`C2` -> `C1`）：`C2` 存活期间拒绝 `v1`，`C2` 过期后 `v1` 原子接管（`generation = 3`），双副本收敛到 `C1`。
  - 全 poller 短暂掉线：存储行过期后 `awaitsContract()` 仍保持 `false`。
- **架构与静态检查**：所有 Maven 模块运行 `ClassSizeRatchetTest`、`ModuleArchitectureTest`、Checkstyle 与 SpotBugs。

## 6. 验收标准

- 共享同一数据库的多个 `HarnessPoolConnector` 副本即使只有一个副本收到 work-poll，也能收敛到同一份 `HarnessContract`。
- 向前兼容的 Harness 升级（`C2 ⊇ C1`）在重叠期间零 claim 中断，且在 `C1` 租约过期后自动全集群升格到 `C2`。
- 弱化或不兼容 poller 永不降级活跃合约，且不会收到任何 claim 或 reoffer。
- 所有 schema、单元、架构、Checkstyle 与 SpotBugs 检查在本地通过（MySQL 8.4 集成用例 `HarnessPlacementMySqlIT` 交由 CI 验证）。
