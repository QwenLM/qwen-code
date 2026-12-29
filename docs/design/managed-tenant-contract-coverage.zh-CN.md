# S5.1 — Managed 租户契约覆盖盘点

[English](managed-tenant-contract-coverage.md) | [简体中文](managed-tenant-contract-coverage.zh-CN.md)

## 范围与证据

以 `e5895bae4708` 为快照，为 [S5 持续验证](2026-12-26-managed-multi-tenant-security.zh-CN.md) 盘点源码。下列样例区分响应检查、持久化状态和派发观察。它们来自独立夹具，不是一次端到端运行。本次盘点未运行测试，不改变行为、门禁或部署资格。

## 快照中的 CI 选择规则

- [Managed Agent Gate](../../.github/workflows/managed-agent-gate.yml#L241-L255) 调用 SDK Java。[分层规则](../../.github/scripts/managed-agent-gate-tier.sh#L34-L55) 对覆盖 Java 的 PR 事件选择 `fast`，面向 `main` 的合格批准可触发去重后的 `full`。服务端验证中，[自托管](../../.github/workflows/sdk-java.yml#L406-L412)和[托管](../../.github/workflows/sdk-java.yml#L571-L575)的 `fast` 只选择 `ClassSizeRatchetTest` 和 `ManagedSurfaceCaptureTest`，不包括下列契约。
- **J** — `full` 的 Managed Agent [单元/H2 任务](../../.github/workflows/sdk-java.yml#L1030-L1052)。[类选择器](../../.github/scripts/managed-agent-gate-unit-shards.mjs#L86-L106)能发现全部四个 J 类，分配到[两个分片](../../.github/workflows/sdk-java.yml#L1314-L1321)。**B** — `full` 的 Runtime Broker 套件，由上面的 `runtimebroker` 模式选择，不走 J 分片。默认 [Surefire](../../packages/managed-agent-server/verification/pom.xml#L227-L235) 排除 `fault-gate`。
- **T** — [工作区 CI](../../.github/workflows/ci.yml#L1744) 通过 [Vitest 主通道](../../.github/scripts/ci/run-unit-test-lanes.sh#L4-L15)运行 `serve` 和 `core`，不属于 Java 分层。各通道在具体 PR 上的选择和实际执行结果均未确认。

## 主干契约

### 身份、Workspace 与 Session

- **J · 身份。** [Issue13180SignedModeTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/Issue13180SignedModeTest.java#L75-L108) — `signedTrafficCreatesAndReadsBackWithinTheSignedTenant`：签名创建返回 202 和非空 ID；同租户读回 200 且含该 ID，另一签名租户得到 404。真实回环 HTTP 和 H2，使用测试签名密钥，关闭 Harness。读回不等于检查了派发。
- **J · 可见性。** [ManagedStatusApiTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedStatusApiTest.java#L365-L434) — `unauthorizedAndCrossTenantWorkspacesFailClosedWith404` 对不可见、其他租户及不存在的工作区均断言 404。`sessionsAndIncidentsQueryRespectOwnerOnlyRbacAndZeroLeakage` 检查读者可见共享会话，但看不到仅所有者可见的会话或其他租户会话。使用 Spring MockMvc、H2、预置角色和主体请求头，不经过签名入口。

### 资源授权

- **J · 投递。** [ManagedStatusApiTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedStatusApiTest.java#L437-L507) — `channelDeliveryRetryEnforcesRbacOwnerOnlyAndIdempotency` 沿用上述夹具。`READER` 得到 403；跨租户及他人私有投递得到 404。`OPERATOR` 重试共享会话的失败投递得到 `planned`，重放返回相同的 `resentDeliveryId`。检查的是响应，不是外部送达或数据库行数。
- **J · 消息字节。** [ManagedSessionStoreIntegrationTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedSessionStoreIntegrationTest.java#L626-L655) — `readsInlineResourcesInBatchOrderAndPreservesWriterScope`：MockMvc 返回请求指定的 ID 顺序及首条载荷。成功后 H2 两行的 `last_verified_at` 仍为空。换用另一写入者令牌得到 4xx，其他工作区得到 404。SQL 断言在这些拒绝之前。

### Harness 与连接器

- **T · 驻留。** [serve](../../packages/serve/src/hosted-harness-session.resident-scope.test.ts#L36-L101) — `checks %s before passive load at epoch %i`：模拟会话头或描述符变化后返回 409，不含 `clientId`。序列不变，夹具记录的日志打开数仍为一，未记录本地写入者停止。恢复原作用域后复用原客户端，未调用模型。使用 Supertest 和可记录调用的依赖，不是真实远端 Harness。
- **T · 冷加载。** [core](../../packages/core/src/managed-runtime/http-managed-session-store.settlement-recovery.test.ts#L352-L456) — `checks the cold genesis key before replay: %s`：身份匹配时恢复 `m-1`；租户、工作区或会话不符时，在 `GET restore` 和一页 `GET transactions` 后拒绝。两条路径均保持 `FakeSettlementStore` 快照不变。通过模拟 fetch 验证读取器，不验证 Java 持久化。
- **J · 连接器。** [QwenHostedHarnessConnectorTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/harness/QwenHostedHarnessConnectorTest.java#L2112-L2140) — `pooledSessionRejectsMismatchedRegistration`：仅一侧有注册信息、工作区 ID 不同或绑定租户不同，均抛出 `IllegalStateException`，`loadSession` 调用为零。真实连接器搭配模拟存储和客户端，交互断言仅针对该 SDK 方法。

### Writer 连续性

**J** — [ManagedSessionStoreIntegrationTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/ManagedSessionStoreIntegrationTest.java#L792-L978) — `fencesWritersAndReplaysExactTransactions`：A 封存后，B 恢复到第 2 代、修订号 1。两位写入者以第 1 代提交均返回 409，每次拒绝后重读确认日志头和历史不变。B 以第 2 代提交后修订号升至 2，首笔事务保留，追加字节符合预期。使用 MockMvc 和 H2，不是多进程故障切换。

### Provider 准入与排空

- **B · 准入。** [RuntimeBrokerStorageAdmissionTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/runtimebroker/RuntimeBrokerStorageAdmissionTest.java#L39-L69) — `preCreateBusyPreservesTheOriginalIdentityAcrossRetriesAndBrokerRestart`：反复返回 `workspace_busy` 时保持 `PROVISIONING`、代次和种子不变，无操作所有者或资源句柄，ensure 调用为零。放行后唯一一次 ensure 使用原种子；夹具仍返回 `workspace_migrating`，不是启动成功。使用 JDBC/H2 和测试供给器。
- **B · 排空。** [RuntimeExternalWorkspaceDrainTest](../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/runtimebroker/RuntimeExternalWorkspaceDrainTest.java#L76-L93) — `lostMandatoryAckNeverStopsAndRetryCommitsReceiptBeforeRetiredCleanup`：确认失败后无回执、无停止事件。重试记录 `ack → stop → cleanup`，状态为 `RELEASED`。H2 和模拟 Provider 事件只验证时序，不证明宿主终止或数据擦除。

## 独立的 S4 证据 — 不属于 `e5895bae4708` 快照

`git show 9a9482093f4f`（#22915）新增 `DeploymentEvidenceProviderTest.scratchExpiryDuringObservationDeniesReuseWithoutReplacingPlacement`：无证据时供给次数为零；观察期间到期则拒绝复用；续期后返回原租约 ID，供给总计一次。时钟、外部客户端和证明响应均为模拟。CI 执行未确认。矩阵见 `git show 9a9482093f4f:docs/design/managed-provider-regression.md`，范围见 [Provider 设计](2026-12-27-managed-provider-evidence.zh-CN.md)。上文未计入该用例或任何堆叠的 S4 变更。

## 最小后续验证（建议顺序）

1. **S5.2 · P0 — Workspace、Session 和资源授权。** 使用两个合成租户和同一工作区的两个角色。对允许操作、因角色或租户而拒绝的操作，比较前后的会话 ID 和持久化行数。投递重试成功只落一条计划，重放不增加计划，拒绝既不新增计划也不派发。在夹具边界统计调用。
2. **S5.3 · P0 — Harness 和 Runtime 生命周期。** 驻留复用、冷读、连接器加载和写入者替换使用同一组租户、工作区和会话标识。比较客户端数量、加载次数和日志头，只有当前写入者能推进历史。另行验证 Provider 排空：确认失败后不停止，重试按 `ack → stop → cleanup` 执行并进入 `RELEASED`。各夹具结果分开记录。
3. **S5.4 · P1 — CI 报告与门禁。** 在同一 SHA 下将所选测试名与 Vitest 和 Surefire 报告逐项对应。报告或结果缺失时标为未确认，不计为通过。待 S4 合入并更新盘点基线后再复用其矩阵。
4. **S5.5 · P1 — 真实部署及容量成本基线。** 认定部署资格前，需在真实部署中独立验证 Provider 生命周期。按活跃负载（并发活跃会话数和执行中的轮次数）而非租户数，测量资源用量、延迟和成本。这些测量尚属计划，本次盘点不包含压测结果。
