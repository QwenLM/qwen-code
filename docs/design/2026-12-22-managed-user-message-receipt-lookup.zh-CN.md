# Managed 排队用户消息消费回执查询

[English](2026-12-22-managed-user-message-receipt-lookup.md) | [简体中文](2026-12-22-managed-user-message-receipt-lookup.zh-CN.md)

## 问题背景

`GET /v1/agents/sessions/{sessionId}/user-messages` 返回活跃队列快照，仅包含 `queued`、`claimed` 和 `recovery_blocked` 状态的消息。客户端提交补充消息并保存其 `messageId` 后断线，待重连时，已被 Turn 消费的消息与排队期间被撤回的消息都会从该活跃快照中消失。仅凭队列快照无法区分这两种结果，客户端可能重复提交已经执行过的指令。

## 现状

持久化表 `ma_user_message` 已在唯一键 `(tenant_id, session_id, message_id)` 下记录每条排队输入的完整生命周期：

- `sequence_number`（FIFO 队列序号）、`revision`（单调修订号；丢弃 `recovery_blocked` 领取记录时保持原修订号，以便晚到的持久化提交回执仍可匹配），
- `state`（`queued`、`claimed`、`recovery_blocked`、`withdrawn`、`consumed`），
- `turn_id`（被活跃 Turn 或后续 Turn 领取后写入），以及
- `consumed_sequence`（当对应 `<messageId>:<revision>` 的 `message.committed` 用户事件提交时，由 `JournalCommit` 事务内的 `JdbcManagedUserMessageStore.capture` 原子写入）。

无需新增数据库 Schema 迁移。

## 目标与范围边界

目标：

- 提供按会话 ID 和排队用户消息 ID 进行的只读、无副作用公开查询接口，使断线重连后的客户端能够区分消息已 `consumed`、已 `withdrawn`，还是仍需处理（`queued`、`claimed`、`recovery_blocked`）。
- 返回最新持久化状态、队列序号、消息修订号、已知的关联 Turn ID，以及消费后的提交事件序号，不返回消息正文（`input_json`）。
- 沿用现有租户隔离与会话读访问权限，支持会话关闭或归档后的回执查询，并隐藏不存在、跨租户、无权限或已删除的会话。
- 在 OpenAPI 中补齐接口与响应结构定义，并同步更新 `SurfaceRegistry`、`managed-surface.txt` 与能力对齐矩阵。

非目标：

- 改变 `GET /v1/agents/sessions/{sessionId}/user-messages` 的快照语义、`POST /v1/agents/sessions/{sessionId}/user-messages` 的入队/命令行为，或 `capture` 的消费判定逻辑。
- 在回执响应中返回消息文本或附件内容。
- 新增 WebShell UI 或 WebShell adapter 路由（未要求 WebShell 消费端变更）。

## 方案设计

### 公开路由与响应契约

在 `UserMessageController` 新增 `GET /v1/agents/sessions/{sessionId}/user-messages/{messageId}`（OpenAPI `operationId` 为 `getUserMessage`，`x-qwen-implementation-status: implemented`，OpenAPI `info.version` 升级至 `1.155.0`）。

响应：`200 OK`，响应头包含 `Cache-Control: no-store, private`，响应体为 `UserMessageReceipt` JSON：

```json
{
  "id": "umsg_...",
  "sequence": 1,
  "revision": 2,
  "state": "consumed",
  "turnId": "turn_...",
  "consumedSequence": 8
}
```

字段约束：

- `id`：稳定的排队消息 ID（`1..64` 个 Unicode 码点）。
- `sequence`：会话队列内的 FIFO 位置（`>= 1`）。
- `revision`：最新持久化修订号（`>= 1`）。
- `state`：枚举值 `queued`、`claimed`、`recovery_blocked`、`consumed`、`withdrawn`。
- `turnId`：关联的 Turn ID；若消息从未被领取则为 `null`。
- `consumedSequence`：当 `state == "consumed"` 时为提交日志事件序号（`>= 1`），否则为 `null`。

SQL 查询不读取 `input_json`，响应体不包含 `input` 或任何消息正文。

### 无副作用且与对账一致的只读查询

在现有队列存储中，`AgentTurnExecution` 将 `ma_turn.status` 更新为 `COMPLETED`、`FAILED` 或 `CANCELLED` 时不会直接修改 `ma_user_message`；只有在队列快照查询或队列命令执行 `JdbcManagedUserMessageStore.reconcile` 时，未确认提交的 `claimed` 消息才会被持久化为 `recovery_blocked`。

为保证回执查询严格无副作用（不开启事务 `BEGIN`、不加 `FOR UPDATE` 锁、不插入 `ma_user_message_queue` 行、不递增 `queue_revision`、不执行任何 `UPDATE`），同时在 Turn 终态后无需先查快照就能准确反馈 `recovery_blocked`，`JdbcManagedUserMessageStore.getMessageReceipt` 执行单条只读 SQL，按业务唯一键左连接 `ma_turn`：

```sql
SELECT m.message_id, m.sequence_number, m.revision,
       CASE WHEN m.state = 'claimed' AND t.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
            THEN 'recovery_blocked' ELSE m.state END,
       m.turn_id, m.consumed_sequence
FROM ma_user_message m
LEFT JOIN ma_turn t
  ON t.tenant_id = m.tenant_id AND t.session_id = m.session_id AND t.turn_id = m.turn_id
WHERE m.tenant_id = ? AND m.session_id = ? AND m.message_id = ?
```

- 仅当匹配修订的 `message.committed` 用户事件已提交（写入 `state = 'consumed'` 与 `consumed_sequence`）时才返回 `state = "consumed"`。
- 关联 Turn 处于 `ACCEPTED`、`RUNNING`、`CANCELLING` 或 `RECOVERY_BLOCKED` 的 `claimed` 消息返回 `claimed` 且 `consumedSequence = null`。
- 关联 Turn 已达 `COMPLETED`、`FAILED` 或 `CANCELLED` 且尚未提交的 `claimed` 消息，直接以只读方式返回 `recovery_blocked`，与 `reconcile` 语义完全一致且不修改数据库。
- 丢弃 `recovery_blocked` 领取记录进入 `withdrawn` 后，若同修订的提交事件晚到，`capture` 会将其推进至 `consumed` 并写入 `consumed_sequence`，后续回执查询立即反映最新的 `consumed` 状态、原 `turnId` 和提交序号。

### 权限校验与错误语义

将该路由注册为 `SurfaceRegistry.PUBLIC_USER_MESSAGE_GET`，规则类为 `RuleClass.READER_ACTOR`，能力标识为 `Capability.USER_MESSAGE_GET`（在 `packages/cli/src/serve/capability-parity.ts` 中记入 `MANAGED_ONLY_REPORTED`）。

在 `UserMessagePolicy` 新增 `authorizeUserMessageRead(tenantId, actorId, sessionId)`，由 `ManagedUserMessagePolicy` 实现并在 `ManagedAgentService` 委托：

1. 租户过滤器（`TenantContextFilter`）拒绝缺失/非法租户（`400 invalid_tenant`）及跨租户主体（`403 actor_scope_mismatch`）。
2. 缺少或空白 actor 返回 `401 actor_required`。
3. 会话校验检查租户内存在性、拒绝 `DELETED` 墓碑、校验 `ownerOnly` 隐私约束，并对绑定 Workspace 的会话校验读权限（`workspaces.canRead`）——任一不满足均返回 `404 session_not_found`，不泄露跨租户或无权限会话的存在性。
4. `ACTIVE`、`CLOSING`、`CLOSED`、`ARCHIVED` 状态的会话均可读取，且不依赖实时 Harness 的 `supportsUserMessageQueue()` 或 `workspaceFilesAvailable`，确保会话关闭/归档或 Harness 重启期间重连客户端仍可查询回执。
5. `messageId` 合法性校验放在会话鉴权之后（空白或超过 `64` 个码点返回 `400 invalid_request`）。
6. 未知 `messageId`，或属于其他会话/其他租户的 `messageId`，返回 `404 user_message_not_found`。

## 设计决策与理由

- **为何采用 `READER_ACTOR` 而非 `OPERATOR`（`authorizeUserMessages`）？** `authorizeUserMessages` 用于活跃队列管理，强制要求 `ACTIVE` 状态、`OPERATOR` 角色、Workspace 提交前置条件及实时 Harness 队列能力。回执查询不返回未提交消息正文、不产生写操作，且必须在会话关闭/归档、Workspace 排空或 Harness 重启后依然可用，与现有只读会话子资源路由（`GET /artifacts/{artifactId}`、`GET /turn-timeline`、`GET /turn-timings`、`GET /operations/{operationId}`）保持一致。
- **为何通过只读 `LEFT JOIN ma_turn` 推导 `recovery_blocked`？** 若仅查 `ma_user_message`，客户端在 Turn 失败或未消费即完成后直接查询回执会看到陈旧的 `claimed` 状态，直到其他请求触发 `reconcile()`；若在读路径执行 `reconcile()` 则违背无副作用要求并引入行锁。基于 `uk_ma_turn_business_key` 的 `LEFT JOIN` 以 `const` + `eq_ref` 索引访问实现了零写入且与 `queryMessages` 语义一致。
- **为何新增 `USER_MESSAGE_GET` 能力标识？** `SurfaceRegistryGateTest.capabilityTwinsShareOneRuleClass()` 要求同一能力下的路由共享同一 `RuleClass`。`USER_MESSAGE_QUERY` 属于 `OPERATOR`，而回执查询属于 `READER_ACTOR`，且传统 `qwen serve` 并无对应接口。

## 约束与风险

- **无 Schema 变更**：复用 `ma_user_message`、`ma_turn` 及其现有唯一索引（`uk_ma_user_message_business_key`、`uk_ma_turn_business_key`）。
- **保持原队列快照与入队语义不变**：`GET /v1/agents/sessions/{sessionId}/user-messages` 与 `POST /v1/agents/sessions/{sessionId}/user-messages` 的响应与行为完全不变。
- **语义边界说明**：`consumedSequence` 为 `capture()` 记录的持久化 Managed 日志事件序号，对应提交事件流而非临时增量 ID。

## 验证计划与验收标准

- 单元与存储测试（`ManagedUserMessageStoreTest`、`ManagedMemorySessionPrivacyTest`）：
  - 覆盖 `queued`、`claimed`、`recovery_blocked`（含未对账终态 Turn 与上下文不匹配）、编辑后消费、`withdrawn`（排队撤回与关闭回收）、丢弃受阻领取后晚到提交（匹配与不匹配修订号）以及 `startNext` 后续 Turn 消费。
  - 通过 `StoreLockTrace` 和 `AnnotationTransactionAttributeSource` 锁定无副作用契约（无事务、无 `FOR UPDATE`、不建队列行、不改状态）。
  - 覆盖 `400 invalid_request`、`401 actor_required`、`404 session_not_found`（缺失、已删除、跨租户、无权限、`ownerOnly`）、`404 user_message_not_found`（未知、跨会话、跨租户）以及 `CLOSED`/`ARCHIVED` 会话读取。
- 公开接口与契约测试（`UserMessageReceiptApiTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`ManagedSurfaceCaptureTest`、`SurfaceAdmissionAcceptanceTest`、`ModuleArchitectureTest`、`ClassSizeRatchetTest`）：
  - 通过 MockMvc 端到端覆盖公开 API 下的 `consumed` 与 `withdrawn` 两种结果，并验证 `GET /v1/agents/sessions/{sessionId}/user-messages` 保持原有活跃快照语义。
  - 校验 `Receipt` 与 OpenAPI `UserMessageReceipt` Schema 一致，并验证 `SurfaceRegistry`、`managed-surface.txt` 与 `capability-parity.test.ts` 保持同步。
- MySQL 8.4 集成测试（`ManagedUserMessageMySqlIT`）：
  - 在真实 MySQL 8.4 上运行继承的存储测试，并通过 `EXPLAIN` 断言使用 `uk_ma_user_message_business_key` 和 `uk_ma_turn_business_key` 索引，无全表扫描。
- 静态与 TypeScript 检查：`mvn checkstyle:check checkstyle:check@runtime-broker-checkstyle`、`mvn compile spotbugs:check`、`npm run build`、`npm run typecheck`、`oxlint`/`eslint`、`prettier --check`、`npm run generate:managed-agent-api --workspace=packages/web-shell` 与 `packages/cli/src/serve/capability-parity.test.ts`。

## 状态

已在本地完成实现及定向验证，覆盖 Java H2 测试、真实 MySQL 8.4 集成测试（`ManagedUserMessageMySqlIT`）、Checkstyle/SpotBugs、根目录 TypeScript 构建与类型检查以及能力对齐测试；完整 CI 门禁待 PR 执行。
