# 托管外部运行时：在绑定释放或退役时回收 Placement 槽位

[English](2026-12-02-managed-external-placement-slot-release.md) | [简体中文](2026-12-02-managed-external-placement-slot-release.zh-CN.md)

状态：已实现（本地已通过 H2 单元/契约测试、Checkstyle 与 SpotBugs；MySQL 8.4 集成门禁待 CI 验收），2026-12-02。用于解决外部运行时多副本追踪 issue（#18945）中的第 5 项。

## 1. 问题与现状

`ExternalRuntimeProvisioner`（及其子类 `ExternalWorkspaceProvisioner`）在两个进程内 Map 中保留每一个已准入的外部 placement（按 `RuntimeProvisionSeed` 索引的 `placements`，以及按 `(runtimeInstanceId, leaseId, epoch, token)` 索引的 `placementsByLease`），容量上限为 `MAX_PLACEMENTS = 1024`。

当前，保留条目仅在发生冲突或永久性置备/对账失败时才会被移除（`forgetPlacement`）。常规释放方法 `release(request, lease)` 刻意保持为 no-op，因为 `RuntimeBindingProvisioning` 在 CAS 失败或认证失败丢弃租约时也会调用它，而另一个胜出操作可能正在使用同一租约。由此导致三个问题：

1. **同副本退役泄漏槽位。** 当 `RuntimeDrainCoordinator`、`RuntimeProvisionLostRecovery` 或 `RuntimeBindingProvisioning.recoverBinding` 将绑定提交或观察为 `State.RELEASED` 时，它们会调用 `RuntimeBindingRegistry.forgetBinding(...)` 移除活跃绑定缓存，`ExternalWorkspaceProvisioner.stopDrained(...)` 也会停止 worker 并返回 `RuntimeDrainReceipt`，但两者都不会清理 `ExternalRuntimeProvisioner.placements` 中的对应条目。
2. **跨副本与带外 SQL 退役泄漏槽位。** 在共享同一份 SQL 目录的多副本部署中，副本 A 每次置备或通过 `reconcile` 冷接管绑定时都会保留 placement。当副本 B 将该绑定 drain 或恢复为 `RELEASED`，或 `ExternalWorkspaceRetirementService` / `ExternalRuntimeBindingSettlement` 直接在 SQL 中将其退役，或 `JdbcRuntimeRetention` 后续清理终态记录时，副本 A 不会收到任何本地回调，从而永久占着已退役槽位。
3. **容量耗尽阻塞新会话直至进程重启。** 一旦某个 Broker 进程在生命周期内累计接触过 1,024 个不同的外部 seed，后续对新 seed 的每一次 `reserveResource`、`ensureResource` 或 `reconcile` 都会返回可重试的 `503 runtime_external_capacity`，直到重启进程。

## 2. 目标与非目标

### 目标

- 当绑定在本副本持久进入终态（`RELEASED` 或 `FAILED`）或 worker 确认完成 drained stop（`stopDrained`）时，立即释放 `ExternalRuntimeProvisioner` 中的对应 placement 槽位。
- 在因容量不足拒绝新 seed（`503 runtime_external_capacity`）之前，自动回收已在其他副本或直接通过 SQL 退役、失败、被新代替代或被清理的 placement 槽位。
- 完整保留现有全部安全不变量：CAS 失败方调用 `release(request, lease)` 的安全性、活跃租约的 `isUsable` / `confirm` 语义、数据库读取失败时的 fail-closed 行为，以及 JDK 21 虚拟线程无载体固定（non-pinning）。

### 非目标

- **放开单副本 1,024 个同时活跃 placement 的上限。** `RuntimeBindingRegistry.requireUsableLease`、`RuntimeExecutionDispatcher`、`RuntimeExecutionReconciler` 与 `RuntimeBindingProvisioning` 均将 `!provisioner.isUsable(lease)` 视为 worker 失活并把 SQL 中的 `READY` 改写为 `LOST`。在本地 Broker 仍持有其租约时驱逐活跃绑定的 placement，会错误地将健康绑定标成 `LOST`。突破单副本 1,024 个并发活跃外部绑定需要把 `isUsable` 与有界 placement 缓存解耦，不在本次范围内。
- **在 `release(request, lease)` 中停止远端 worker 或新增 provider `release` HTTP 路由。** `ExternalRuntimeProvisioner.release(request, lease)` 仍保持 no-op。
- **数据库 Schema 变更、后台轮询清理线程或新增配置项。**

## 3. 设计方案

方案由两项精简互补的机制组成，不改数据库 Schema，也不引入后台线程。

### 3.1 绑定终态时立即释放本副本槽位

1. **在 `RuntimeProvisioner`（`contracts` 模块）增加契约钩子：**
   新增默认 no-op 方法：
   ```java
   /** Releases process-local placement state for a durably terminal binding; never stops a worker. */
   public default void forgetPlacement(RuntimeBindingRecord binding) {
   }
   ```
   - `ExternalRuntimeProvisioner.forgetPlacement(RuntimeBindingRecord)` 采取 fail-closed 守卫：忽略 `null`、活跃绑定（`binding.isActive()`）、无 `provisionSeed` 的绑定或 `provisionerKind` 不匹配的绑定。仅对终态绑定（`RELEASED` 或 `FAILED`）获取 `placements` 锁，在已存条目的 request 与 `binding.getRequest()` 一致时将其从 `placements` 与 `placementsByLease` 中移除。该方法绝不发起网络或 provider 调用。
   - `WorkspaceRuntimeProvisioner` 将 `forgetPlacement(binding)` 透传给委托 provisioner。
   - `RoutingRuntimeProvisioner` 对支持 kind 的终态绑定转发 `forgetPlacement(binding)`，并在委托 provisioner 不再认为该租约可用时从 `issued` 中移除 `binding.getLease()` 并回调 `leaseReleaser`。
2. **Broker 侧调用（`runtime-broker` 模块）：**
   - `RuntimeBindingRegistry.forgetBinding(RuntimeBindingRecord binding)` 从 `liveBindings` 移除 `binding.getBindingId()`，并在 `!binding.isActive()` 时调用 `provisioner.forgetPlacement(binding)`。
   - 所有终态路径统一传入终态 `RuntimeBindingRecord`：
     - `RuntimeDrainCoordinator.claimAndDrainBinding` 在 CAS 转 `State.RELEASED` 成功后立即调用，同时覆盖已处于 `RELEASED` 的快速路径（`drainResourceBindings`、`retireStorageBinding`、`drainBinding`）。
     - `RuntimeProvisionLostRecovery.reclaimLostBindingNow` 在 `recovered.getState() == State.RELEASED` 时调用。
     - `RuntimeBindingProvisioning.recoverBinding` 在 `recovered.getState() == State.RELEASED` 时调用。
     - `RuntimeBindingRegistry.requireReadySessionRecord` 在重读父绑定发现其已非活跃（`!parent.isActive()`）时调用。
3. **Drained stop 确认后释放（`runtime-external` 模块）：**
   - 在 `ExternalWorkspaceProvisioner.stopDrained(RuntimeBindingRecord)` 中，当已认证 worker 返回 `drained` 并构造出 `RuntimeDrainReceipt` 后，立即释放 `(binding.getRequest(), binding.getProvisionSeed())` 对应的本地 placement 条目。`stopDrained` 的重试路径直接通过 `validatedSavedBoot(binding)` 校验，不依赖 `placements` 中仍留有该条目。

### 3.2 容量打满时的跨副本与带外 SQL 回收

1. **在 `RuntimeBindingRepository`（`contracts` 与 `persistence` 模块）增加批量活跃查询：**
   新增默认方法：
   ```java
   public default Map<String, String> findActiveProvisionRequests(Collection<String> bindingIds)
   ```
   返回给定 `bindingIds` 中仍处于活跃状态（非 `RELEASED` 且非 `FAILED`，且 `provision_request_id` 非空）的 `bindingId -> provisionRequestId` 映射。
   - 默认实现按 ID 回退调用 `findById`，保证现有测试替身无需改动即可编译运行。
   - `JdbcRuntimeBindingRepository` 覆写该方法并委托给 `JdbcRepositorySupport` 中的只读分批查询辅助方法（每批 100 个 ID）：`SELECT binding_id, provision_request_id FROM ma_runtime_binding WHERE binding_id IN (?, ...) AND binding_state NOT IN ('RELEASED', 'FAILED') AND provision_request_id IS NOT NULL`。该查询直接命中唯一索引 `uk_ma_runtime_binding_business_key`，不加行锁，也不解密任何密文字段。
2. **可选注入 `RuntimeBindingRepository`（`runtime-external` 模块）：**
   - 为 `ExternalRuntimeProvisioner` 与 `ExternalWorkspaceProvisioner` 增加接收可选可空 `RuntimeBindingRepository bindings` 的重载构造函数（保留所有现有构造函数并传入 `null`）。
   - `ExternalRuntimeProviderFactory.create(...)` 在 `dependencies.bindings()` 可用时注入该仓储（在测试传入 `RuntimeProviderDependencies.NONE` 或无仓储桩时回退为 `null`）。
3. **在 `ExternalRuntimeProvisioner.admitPlacement(...)` 中执行单飞（single-flight）回收：**
   - 正常快路径（`placements.size() < MAX_PLACEMENTS`、已准入 seed 或冲突）不执行任何数据库操作。
   - 仅当新 seed 命中 `placements.size() >= MAX_PLACEMENTS` 且 `bindings != null` 时，`admitPlacement` 先释放 `placements` 监视器，再调用 `reclaimRetiredPlacements(seenEpoch)`。
   - `reclaimRetiredPlacements` 通过 `ReentrantLock`（`reclaimLock`）与单调递增的 `reclaimEpoch` 合并同时触达上限的并发调用，避免惊群压垮数据库；而上一轮回收结束后新到达的请求会立刻执行新一轮扫描，不存在人为冷却期导致的陈旧拒绝。
   - 在 `synchronized (placements)` 之外，回收流程对当前保留的 placement 做快照，校验其 `bindingId`（`seed.getProvisionalRuntimeId()`），调用 `bindings.findActiveProvisionRequests(bindingIds)`。
   - 若仓储读取抛出任意 `RuntimeException`，立即保守中止本轮回收，不驱逐任何条目。
   - 否则重新进入 `synchronized (placements)`，将快照中 `(bindingId, provisionRequestId)` 不在活跃映射中的条目从 `placements` 与 `placementsByLease` 移除（前提是当前映射仍对应相同的 `seed` 与 `request`）。
   - 随后 `admitPlacement` 重新获取 `synchronized (placements)`，复查关闭状态、seed 复用、所有权冲突及当前容量：若已腾出槽位则准入新 seed，若 1,024 个条目仍全部活跃则返回可重试的 `503 runtime_external_capacity`。

## 4. 设计决策与取舍

- **为何不在 `release(request, lease)` 中回收？**
  `release(request, lease)` 会在 CAS 败北或认证失败时被调用，而并发胜出方可能仍持有同一租约。维持 `release(request, lease)` 为 no-op 可严格守住 `ExternalRuntimeProvisionerTest.restoresOriginalHandleWithoutProvisioningOrStoppingWorker` 所验证的不变量。
- **为何不对活跃 placement 做 LRU 驱逐？**
  Broker 各执行路径均把 `!provisioner.isUsable(lease)` 视为 worker 失活并将 SQL 状态改为 `LOST`。驱逐活跃 placement 会破坏跨副本的健康绑定。只有持久终态（`RELEASED` / `FAILED`）、已被新代替换或已被保留策略清理的绑定才可安全移除。
- **为何选择按需单飞回收而非定时后台线程？**
  按需回收零后台线程、空闲期零数据库查询、测试与线上行为即时且确定；即使满载触发一次全量扫描也最多执行 11 次轻量唯一索引查询（`ceil(1024 / 100)`），并由 `reclaimLock` + `reclaimEpoch` 防止真正满载时的并发查询风暴。
- **为何同时匹配 `binding_id` 与 `provision_request_id`？**
  在 `JdbcRuntimeBindingRepository.findOrCreate` 中，每个持久绑定都由 `RuntimeProvisionSeed.create(bindingId, generation)` 生成，`provisionalRuntimeId == bindingId` 且 `provisionRequestId == bindingId + ":" + generation`。双字段匹配可确保仅在精确匹配的持久化代仍活跃时才保留条目。

## 5. 约束、失败语义与风险

- **JDK 21 虚拟线程安全：** `reclaimRetiredPlacements` 中的全部 JDBC 查询均在 `synchronized (placements)` 之外、由 `ReentrantLock` 保护执行，既不固定虚拟线程载体，也不阻塞 `isUsable(lease)` 热路径。
- **瞬态数据库故障：** 若 `findActiveProvisionRequests` 抛异常，不移除任何条目，调用方收到原有的可重试 `503 runtime_external_capacity`。
- **直接单测中的未持久化合成 seed：** 现有单元测试使用不含 `RuntimeBindingRepository` 的构造函数（`bindings == null`），行为完全不变。注入 `RuntimeBindingRepository` 时，真实 Broker 路径总是在 `reserveResource` / `ensureResource` / `reconcile` 之前通过 `findOrCreate` 持久化绑定行；后续被 `JdbcRuntimeRetention` 物理删除的终态行自然不在活跃集合中并会被正确回收。
- **类大小棘轮（Class-size ratchet）：** 批量 SQL 查询放在 `JdbcRepositorySupport` 中，确保 `JdbcRuntimeBindingRepository` 远低于 1,973 行上限，`RuntimeBrokerService` 不受影响（保持在 1,909 行上限内）。
- **剩余边界：** 单个 Broker 副本仍限制最多同时保留 1,024 个**活跃**外部 placement；单副本超过 1,024 个并发活跃外部绑定需要后续将 `isUsable` 与进程内 placement 缓存解耦。

## 6. 验证计划与验收标准

### 验证计划

- **单元测试与 H2 验证：**
  - `ExternalRuntimeProvisionerTest`：
    - 验证 `forgetPlacement` 会释放 `RELEASED`/`FAILED` 绑定槽位，拒绝活跃状态（`PROVISIONING`/`READY`/`DRAINING`/`LOST`/`RECOVERY_BLOCKED`/`OPERATOR_RECOVERY`）绑定，且保持 `release(request, lease)` 的 no-op 语义。
    - 验证满容量（1,024）时 `reserveResource`、`ensureResource` 与 `reconcile` 均可通过 `RuntimeBindingRepository` 回收已退役/失败/被删除的绑定；当 1,024 个绑定全部活跃时仍返回 `503 runtime_external_capacity`。
    - 验证回收期间仓储异常时 fail-closed，不误删活跃 placement。
  - `ExternalWorkspaceProvisionerTest`：
    - 验证 `stopDrained` 在返回有效 `RuntimeDrainReceipt` 时释放本地 placement 槽位，并在满容量下允许立即复用。
  - 多副本 H2 集成测试（两个共享同一 `JdbcRuntimeBindingRepository` 的 `RuntimeBrokerService` / `ExternalRuntimeProvisioner` 实例）：
    - 副本 A 通过置备/冷接管填满容量；副本 B 将其中绑定 drain/退役为 `RELEASED`（以及带外 SQL 退役将另一条置为 `RELEASED`）；副本 A 无需重启即可自动回收这些槽位并准入新绑定。
  - `JdbcRepositoryContract`（H2 上为 `JdbcRepositoryTest`，MySQL 8.4 上为 `JdbcRuntimeBrokerMySqlIT` / `ManagedAgentMySqlIT`）与 `JdbcRepositorySupportTest`：
    - 覆盖活跃状态、`RELEASED`、`FAILED`、缺失 ID 以及超过 100 个 ID 的分批查询。
  - `RoutingRuntimeProvisionerTest`、`WorkspaceRuntimeTest`、`RuntimeExternalWorkspaceDrainTest`、`ExternalWorkspaceFactoryTest`、`ClassSizeRatchetTest`、`ModuleArchitectureTest`。
- **静态检查：** 在受影响模块运行 `checkstyle:check` 与 `spotbugs:check`。
- **MySQL 8.4 集成测试：** `JdbcRuntimeBrokerMySqlIT` 覆盖 `JdbcRuntimeBindingRepository` 的 MySQL 8.4 执行路径（若本地预算内有 MySQL 8.4 则运行，否则明确标注交由 CI 验收）。

### 验收标准

- 本副本上已释放或已退役的绑定会立即释放 `ExternalRuntimeProvisioner` 的 placement 槽位，不调用外部 provider，也不破坏 `release(request, lease)` 对 CAS 败北方的安全不变量。
- 在其他副本退役、通过 `ExternalWorkspaceRetirementService` / SQL 结算退役、或被 retention 清理的绑定，在达到容量上限时会自动回收，且绝不驱逐任何活跃绑定。
- `packages/managed-agent-server/docs/runtime-broker.md` 同步更新为新的 placement 槽位回收语义。
- 所有针对性单测/H2 测试、`ClassSizeRatchetTest`、`ModuleArchitectureTest`、Checkstyle 与 SpotBugs 均全部通过。
