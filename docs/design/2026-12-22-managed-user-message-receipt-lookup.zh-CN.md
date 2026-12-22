# Managed 排队用户消息消费回执查询

[English](2026-12-22-managed-user-message-receipt-lookup.md) | [简体中文](2026-12-22-managed-user-message-receipt-lookup.zh-CN.md)

## 问题陈述

客户端通过 `POST /v1/agents/sessions/{sessionId}/user-messages` 提交补充消息并保存返回的消息 ID 后，若在 Turn 消费前断线，重连时调用 `GET /v1/agents/sessions/{sessionId}/user-messages` 只能看到仍处于活跃队列中的消息（`queued`、`claimed`、`recovery_blocked`）。无论是已被 Turn 提交消费的 `consumed` 消息，还是在排队期间被撤回、从 `recovery_blocked` 显式丢弃或随 Session 关闭退役的 `withdrawn` 消息，都会从队列快照中消失。

仅依赖队列快照的重连客户端无法区分“消息已执行”和“消息已被撤回”，可能重复提交已经执行过的指令。

## 现状

- `ma_user_message` 表已经持久化了 `message_id`、`sequence_number`、`revision`、`state`（`queued`、`claimed`、`recovery_blocked`、`withdrawn`、`consumed`）、`turn_id` 和 `consumed_sequence`，并建有唯一索引 `uk_ma_user_message_business_key (tenant_id, session_id, message_id)`。
- `JdbcManagedUserMessageStore.capture` 仅在日志提交包含匹配的用户 `message.committed` 事件（`messageId:revision` 且 `turn_id IS NOT NULL`）时，才会将 `claimed`、`recovery_blocked` 或已领取后被丢弃的 `withdrawn` 记录推进为 `consumed` 并写入 `consumed_sequence`。
- `JdbcManagedUserMessageStore.queryMessages` 仅返回 `queued`、`claimed`、`recovery_blocked` 记录，要求调用方在 `ACTIVE` Session 上具备 `OPERATOR` 执行权限，且在需要修复队列暂停或 `recovery_blocked` 状态时会开启写事务。

## 目标

- 提供按 Session ID 与排队用户消息 ID 只读查询消费回执的能力，使断线重连的客户端可准确识别 `queued`、`claimed`、`recovery_blocked`、`withdrawn` 与 `consumed` 状态。
- 返回消息标识、队列序号、最新持久化修订号、当前有效状态、已知关联的 Turn ID 以及消费后的提交事件序号，不返回消息正文。
- 严格复用现有租户隔离与 Session 可见性/读取权限规则，并保证读取完全无副作用（无写入、无队列对账变更、无行锁）。
- 保持原有队列快照接口、命令入队与日志消费捕获行为不变。

## 非目标与范围边界

- 不新增数据库表结构变更：直接复用现有 `ma_user_message` 和 `ma_turn` 列及唯一索引。
- 回执中不返回消息正文（`input`）。
- 不修改 `GET /v1/agents/sessions/{sessionId}/user-messages`、`POST /v1/agents/sessions/{sessionId}/user-messages`、WebShell `/user-messages/{query,command}` 以及 `JdbcManagedUserMessageStore.capture`。
- 不新增未被请求的 WebShell 适配路由，仅在公开 API 上提供只读回执查询。

## 方案设计

### 公开 HTTP 路由

- `GET /v1/agents/sessions/{sessionId}/user-messages/{messageId}`（`operationId: getUserMessage`）
- 返回 `200 OK`、响应头 `Cache-Control: no-store` 以及 `UserMessageReceipt` JSON 对象：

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

### 响应契约（`ManagedUserMessageStore.Receipt` / `UserMessageReceipt`）

| 字段               | 类型                                 | 含义                                                                                                                                          |
| ------------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | `string`                             | 稳定的排队用户消息标识（`ma_user_message.message_id`）。                                                                                      |
| `sequence`         | `integer`（`int64`，`>= 1`）         | 消息进入 Session 队列时分配的 FIFO 顺序号。                                                                                                   |
| `revision`         | `integer`（`int64`，`>= 1`）         | 消息记录当前的持久化修订号。                                                                                                                  |
| `state`            | `enum`                               | `queued`、`claimed`、`recovery_blocked`、`withdrawn`、`consumed` 之一。                                                                       |
| `turnId`           | `string \| null`                     | 领取后关联的 Turn ID（在 `claimed`、领取后阻塞的 `recovery_blocked`、领取后丢弃的 `withdrawn` 与 `consumed` 状态下保留）；未领取前为 `null`。 |
| `consumedSequence` | `integer \| null`（`int64`，`>= 1`） | 当 `state` 为 `consumed` 时对应的用户 `message.committed` 提交事件序号；其余状态均为 `null`。                                                 |

不包含 `input` 消息正文，且 OpenAPI schema 声明 `additionalProperties: false`。

### 状态推导与无副作用读取

`JdbcManagedUserMessageStore.findMessageReceipt` 不开启事务，通过单条按唯一业务键关联 `ma_user_message` 与 `ma_turn` 的普通 `SELECT` 查询读取回执：

```sql
SELECT m.message_id, m.sequence_number, m.revision,
       CASE
           WHEN m.state = 'claimed' AND t.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
               THEN 'recovery_blocked'
           ELSE m.state
       END,
       m.turn_id, m.consumed_sequence
FROM ma_user_message m
LEFT JOIN ma_turn t
       ON t.tenant_id = m.tenant_id
      AND t.session_id = m.session_id
      AND t.turn_id = m.turn_id
WHERE m.tenant_id = ? AND m.session_id = ? AND m.message_id = ?
```

- **完全无副作用**：无 `FOR UPDATE`、无 `INSERT INTO ma_user_message_queue`、不更新 `ma_user_message` 或 `ma_user_message_queue`，也不开启事务。
- **恢复阻塞状态一致**：当某个 Turn 已到达 `COMPLETED`、`FAILED` 或 `CANCELLED` 但尚未提交已领取消息，且 `reconcile()` 还未写回 `recovery_blocked` 时，只读回执即可准确返回 `recovery_blocked` 而不改写数据库。
- **消费认定权威性**：仅由 `JdbcManagedUserMessageStore.capture` 推进的记录才返回 `state = "consumed"` 与非空 `consumedSequence`。仅被领取返回 `claimed` 且 `consumedSequence = null`。从 `recovery_blocked` 丢弃的已领取记录返回 `withdrawn` 并保留原修订号与 `turnId`，直到同一修订的晚到提交事件将其推进为 `consumed`。

### 鉴权与错误语义

在 `SurfaceRegistry` 中登记为 `PUBLIC_USER_MESSAGE_GET`，归属 `RuleClass.READER_ACTOR` 与 `Capability.USER_MESSAGE_GET`：

- `400 invalid_tenant`：缺少或非法 `X-Qwen-Tenant-Id` 请求头（`TenantContextFilter`）。
- `401 actor_required`：缺少已认证 actor（`authorizeUserMessageReceiptRead`）。
- `403 actor_scope_mismatch`：跨租户主体访问（`TenantContextFilter`）。
- `404 session_not_found`：Session 不存在、属于其他租户、处于 `DELETED` 状态、非所有者访问 `ownerOnly` Session，或对绑定 Workspace 的 Session 缺少 `READER` 权限。
- `404 user_message_not_found`：未知 `messageId`、空白或超长（`> 64` 码点）`messageId`，或属于其他 Session / 租户的 `messageId`。

## 设计决策与依据

1. **采用 `READER_ACTOR` 而非 `OPERATOR` + `ACTIVE` 门禁**：与会触发对账写入且面向活跃队列变更的 `GET /v1/agents/sessions/{sessionId}/user-messages` 不同，回执查询是无正文的只读元数据查询。要求已认证 actor 叠加 Session 读取权限（`requireVisibleSession`、`requireSessionVisibility` 及绑定 Workspace 的 `READER` 权限），既可保证租户隔离、私有会话隐藏和 Workspace 读取控制，也允许客户端在 Session 关闭/归档或 Harness 离线后继续查询历史消息回执。
2. **读时 `LEFT JOIN ma_turn` 替代写时 `reconcile()`**：在读取时执行对账写库会违背无副作用要求并在 `ma_session` 上加 `FOR UPDATE` 锁。按 `(tenant_id, session_id, turn_id)` 唯一键左连接 `ma_turn`，可在单次无锁查询中与 `reconcile()` 的终态 Turn 判定（`COMPLETED`、`FAILED`、`CANCELLED`）保持完全一致。
3. **沿用 `/user-messages` 资源族的驼峰命名**：`UserMessage`、`UserMessageSnapshot` 和 `UserMessageCommand` 均使用 `id`、`sequence`、`revision`、`state`、`turnId`。回执沿用相同字段名并新增 `consumedSequence`，避免同一路径下命名风格割裂。
4. **仅新增公开 API 路由**：避免引入未被请求的 WebShell 路由，保持接口面最小且聚焦需求。

## 约束与风险

- **MySQL 8.4 索引执行计划**：`ma_user_message` 与 `ma_turn` 的主键/唯一键列均为 `utf8mb4_bin` `VARCHAR`，唯一键 `(tenant_id, session_id, message_id)` 与 `(tenant_id, session_id, turn_id)` 保障左连接为单行等值查找，无范围扫描或间隙锁。
- **契约同步**：需同步更新 `managed-agent-public-api.openapi.json`（版本递增至 `1.155.0`）、`SurfaceRegistry`、`managed-surface.txt`、`packages/cli/src/serve/capability-parity.ts`（`MANAGED_ONLY_REPORTED`）与 `ManagedAgentApiContractTest`，确保全部契约门禁一致。运行 `npm run generate:managed-agent-api --workspace=packages/web-shell` 验证无 WebShell 类型漂移（新增路由仅属公开 API）。

## 验证计划

- **存储与公开 API 测试（`ManagedUserMessageReceiptTest`、`ManagedUserMessageStoreTest`）**：覆盖 `queued`、编辑后 `consumed`、`claimed`（不视为已消费）、`recovery_blocked`（`reconcile()` 前后及上下文失配阻塞）、`withdrawn`（排队期撤回、领取后丢弃与 Session 关闭退役）、撤回后同一修订提交晚到（及忽略不匹配修订）、无副作用验证（`StoreLockTrace` 且无 `@Transactional`）、`Cache-Control: no-store`、无 `input` 字段、`400`/`401`/`403`/`404`、未知/跨 Session/跨租户 ID、Workspace `READER`/陌生人/`ownerOnly` 权限、已关闭/归档可读与已删除隐藏、Harness 离线可读，以及既有 `GET /user-messages` 快照语义不变。
- **契约与准入门禁（`ManagedAgentApiContractTest`、`SurfaceAdmissionAcceptanceTest`、`SurfaceRegistryGateTest`、`ManagedSurfaceCaptureTest`）**：覆盖 `200`（`consumed` 与 `withdrawn`）、`400`、`401`、`403` 与 `404` 响应的 OpenAPI Schema 校验、`Receipt -> UserMessageReceipt` 记录与 Schema 一一对应、路由登记以及 `managed-surface.txt` 一致性。
- **MySQL 8.4 集成测试（`ManagedUserMessageMySqlIT`）**：在真实 MySQL 8.4 上验证 `ma_user_message` 与 `ma_turn` 双表唯一索引 `EXPLAIN` 执行计划、无副作用 `recovery_blocked` 推导、撤回后晚到提交与跨会话/跨租户隔离，同时保持既有队列并发测试通过。
- **静态检查与 TypeScript 验证**：Maven 双 Checkstyle、SpotBugs、`ModuleArchitectureTest`、`ClassSizeRatchetTest`、根目录 `npm run build`、`npm run typecheck`、`capability-parity.test.ts` 以及 `generate:managed-agent-api`。

## 验收标准

- 有权限的调用方在断线重连后仍可按 ID 查询单条排队消息回执，包括已离开活跃队列的 `consumed` 与 `withdrawn` 记录。
- 仅在消息提交后认定为 `consumed` 并准确返回实际 `turnId` 与 `consumedSequence`；覆盖已领取、恢复受阻、编辑后消费及撤回后同修订提交晚到。
- 查询严格无副作用，沿用现有租户、Session 可见性与 Workspace 读取权限规则，覆盖未知 ID、跨 Session 与跨租户查询。
- 补齐 OpenAPI（`managed-agent-public-api.openapi.json`）、`SurfaceRegistry`、`managed-surface.txt` 与 `capability-parity.ts`（并确认 WebShell 类型生成无漂移），在公开接口测试中验证消费与撤回两种结果，同时保持原队列快照语义不变。

## 状态

已在本地完成实现并通过聚焦门禁验证：

- **Java H2 与契约测试**：`ManagedUserMessageReceiptTest`（4/4）、`ManagedUserMessageStoreTest`（35/35）、`ManagedAgentApiContractTest`（27/27）、`SurfaceRegistryGateTest`（4/4）、`ManagedSurfaceCaptureTest`（1/1）、`ModuleArchitectureTest`（1/1）与 `ClassSizeRatchetTest`（1/1）全部通过。`SurfaceAdmissionAcceptanceTest` 中 `PUBLIC_USER_MESSAGE_GET` 全部探针通过（`596/597`，唯一失败为 `main` 基线已存在的 `POST /internal/managed-session-store/v1/sessions/{sessionId}/transactions:commit-batch` 探针）。
- **Java 静态检查**：全部 16 个模块的双 Checkstyle 检查均通过（0 违例），全部 15 个生产模块 SpotBugs 检查均通过（0 问题）。
- **MySQL 8.4 集成测试**：`ManagedUserMessageMySqlIT` 已在 MySQL 8.4.11 上通过验证（首轮通过 39 个继承与既有测试，修复测试事务边界后通过 `receiptLookupUsesUniqueIndexesWithoutMutatingAndReflectsAllStates`，验证了双表唯一索引 `EXPLAIN`、无副作用 `recovery_blocked` 推导、撤回后晚到提交以及跨会话/跨租户隔离）。
- **TypeScript 与 OpenAPI 消费方**：根目录 `npm run build`、`npm run typecheck`、`packages/cli/src/serve/capability-parity.test.ts`（274/274）以及 `npm run generate:managed-agent-api --workspace=packages/web-shell`（无 WebShell 漂移）均已通过。
- **待 CI 验证**：完整 PR CI 门禁（含全量 MySQL 集成与 Hosted profile）待 CI 运行确认。
