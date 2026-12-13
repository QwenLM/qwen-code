# 跨副本 Side-Query 即时取消设计

[English](2026-12-03-managed-side-query-cross-replica-cancel.md) | [简体中文](2026-12-03-managed-side-query-cross-replica-cancel.zh-CN.md)

状态：已实现（2026-12-03）
关联 Issue：[#18945](https://github.com/QwenLM/qwen-code/issues/18945)

## 1. 背景与问题

`ManagedSideQueryService` 将已派发的 side-query（`btw` 与 `recap`）保存在进程内 `executions` 映射中，记录对应的 `SideQueryTarget` 与 `Claim`。当客户端的取消请求落到与派发副本不同的控制面副本（或派发副本已重启）时，SQL 会立即将记录状态围栏为 `state = 'cancelled'`，后续 Harness 回调会被拒绝，不会再写入结果；但由于接收取消请求的副本本地 `executions.get(queryId)` 为 `null`，不会立刻向 Hosted Harness 发送 `POST /side-queries/{queryId}/cancel`。Harness 侧的模型调用会继续运行，直到原派发副本的 1 秒 `reconcile()` 轮询发现终态（若该副本仍存活）或 Harness 触发下一次 Session Store 写入 / 截止时间。

## 2. 目标与非目标

### 目标

- 在不新增任何 SQL 表或列的前提下，让落在任意控制面副本上的 side-query 取消请求都能立即向持有该 Session 的活跃 Hosted Harness 转发 `POST /side-queries/{queryId}/cancel`。
- 保持 SQL 围栏作为取消语义的权威边界：claim 重建或 Harness 通信失败绝不能导致已经提交成功的 `cancel()` 请求报错。
- 若 Session 已迁移到其他 Harness 或持有者已失活，绝不触发新的 placement 认领、绝不等待新 poller，也不向错误的 Harness 发送取消请求。
- 保持单机未绑定（unbound）开发模式行为安全且不变。

### 非目标

- 不将原派发副本的 `reconcile()` 状态探活归属或 `SideQueryTarget` 生命周期迁移至 SQL。
- 不修改 SQL schema（`ma_side_query` 已持久化 `claim_instance_id`、`claim_boot_id`、`claim_generation`、`claim_token_hash`，且 `releaseInput()` 不会清除这四列）。
- 不支持未配置 `session-store.binding-key` 的单机未绑定模式跨副本重建 claim（未绑定模式使用随机 claim token；多副本部署均强制共享 binding key）。

## 3. 方案设计

### 3.1 确定性 Claim 重建（`ManagedSideQueries.claimOf`）

在配置了 `session-store.binding-key`（`WriterCredentialPolicy.isBound()`）时，`WriterCredentialPolicy.sideQueryClaim(tenantId, queryId, instanceId, bootId, generation)` 会通过 HMAC-SHA256 确定性地派生 claim token。`ma_side_query` 已经持久化了 `(claim_instance_id, claim_boot_id, claim_generation, claim_token_hash)`，且在 `cancel()` 写入 `state = 'cancelled'` 并执行 `releaseInput()` 后仍完整保留这四列。

在 `ManagedSideQueries` 新增默认方法 `default Claim claimOf(String tenant, String session, String queryId)`（默认返回 `null`，不破坏既有测试替身）。`ManagedSideQueryStore` 将 claim 签发、重建与校验统一委托给包内私有辅助类 `SideQueryClaims`：

1. 若 `!credentials.isBound()`，直接返回 `null`，不查询 SQL。
2. 按 `(tenant_id, session_id, query_id)` 读取 `ma_side_query` 的 `(claim_instance_id, claim_boot_id, claim_generation, claim_token_hash)`。
3. 若记录不存在或任意 claim 字段为空 / `generation <= 0`，返回 `null`。
4. 重新派生 `token = credentials.sideQueryClaim(tenant, queryId, instanceId, bootId, generation)`，并校验 `ManagedSchemaKeys.key(token)` 与持久化 `claim_token_hash` 一致；一致则返回 `new Claim(instanceId, bootId, generation, token)`，否则返回 `null`（防密钥轮换或异常记录）。

### 3.2 定向尽力取消（`HarnessConnector.cancelSideQuery`）

在 `HarnessConnector` 新增默认方法：

```java
default void cancelSideQuery(String tenantId, String sessionId, String queryId,
        String instanceId, String bootId, Map<String, Object> claim) {
}
```

- `SdkHarnessBoundary` 通过统一的 SDK 异常转换边界透传 `cancelSideQuery(...)`。
- `HarnessPoolConnector` 检查 `!closed && supportsSideQueries()`，通过 `placements.holder(tenant, session)` 查询当前持有者（强制校验租户边界、pull-held 状态、非 `RELEASED` 状态以及活跃状态），再核对 `Objects.equals(instanceId, placement.instanceId()) && Objects.equals(bootId, placement.bootId())` 后，通过该持有者对应的 `HarnessRequestChannel` 下发取消请求，不触发新认领也不等待。`HolderRequestCredentials` 已内置对 `POST /side-queries/{queryId}/cancel` 的凭证处理：入队 `ma_harness_request` 时剥离 `claim.token`，任意副本向目标 Harness 轮询投递时再按 `policy.sideQueryClaim(...)` 恢复。
- `QwenHostedHarnessConnector` 检查 `supportsSideQueries()`，确认所连接 Harness 的 `(instanceId, bootId)` 与目标一致（沿用 `prepareSideQuery` 的 `instanceId == null ? bootId : instanceId` 规则）后，调用 `selected.cancelSideQuery(queryId, claim)`。

### 3.3 异步跨副本派发（`ManagedSideQueryService.cancel`）

在 `ManagedSideQueryService.cancel(tenant, actor, session, query)` 中：

1. 先执行 `Query cancelled = queries.cancel(tenant, actor, session, query)` 提交 SQL 取消状态。
2. 若本地 `executions` 命中，沿用原有异步 `abort(execution)` 路径。
3. 否则当 `"cancelled".equals(cancelled.status())` 时，向 `managedAgentExecutor` 异步提交 `abortRemote(tenant, session, query)`（在 `RejectedExecutionException` 时同步回退）。
4. `abortRemote` 内调用 `queries.claimOf(tenant, session, query)`，非空时调用 `harness.cancelSideQuery(...)`，捕获所有 `RuntimeException` 以保证已提交的 HTTP 取消响应不受影响。

对于已处于 `completed`、`failed` 或 `interrupted` 终态的查询，不触发 `claimOf` 也不访问 Harness。

## 4. 风险与缓解

- **取消副本首次接触该持有者通道：** 若取消副本此前尚未直接收到过 `(instanceId, bootId)` 的轮询，`HarnessPoolConnector.channel(placement)` 会先通过 `ma_harness_request` 协商 `/capabilities`，再入队 `/side-queries/{queryId}/cancel`。由于 `abortRemote` 在虚拟线程执行器上异步运行，HTTP 取消接口可立即返回，不会被通道往返阻塞。
- **Session 已迁移或持有者已宕机：** `HarnessPoolConnector.cancelSideQuery` 仅在 Session 仍由精确匹配的 `(instanceId, bootId)` 活跃持有时才发送请求，避免向失活 poller 阻塞等待超时；SQL 围栏仍作为最终兜底。
- **未绑定模式 / 密钥不匹配：** `SideQueryClaims.reconstruct` 在未绑定或哈希校验不通过时返回 `null`，不会发送无效 claim。

## 5. 验证计划

- `ManagedSideQueryStoreTest`：验证绑定密钥模式下 `claimOf` 可在 claim 后及 `cancel()` 后重建完全一致的 claim，且在未 claim、未绑定模式、密钥不匹配及记录不存在时返回 `null`。
- `ManagedSideQueryServiceTest`：验证跨副本取消（本地无 `Execution`）在状态为 `"cancelled"` 时派发 `harness.cancelSideQuery(...)`，在 `"completed"` 或 `claimOf == null` 时跳过，验证 `RejectedExecutionException` 同步回退，以及 `claimOf`/传输异常不会影响 `cancel()` 正常返回。
- `HarnessPoolConnectorTest`：验证 `cancelSideQuery` 通过匹配 `(tenant, session, instanceId, bootId)` 的活跃 pull 持有者通道路由，且在持有者变更、失活或缺少 `side-query/1` 能力时安全空操作。
- 在 `packages/managed-agent-server` Maven 全模块 reactor 运行 `ClassSizeRatchetTest`、Checkstyle 与 SpotBugs。
