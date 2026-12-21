# Managed Agent `/acp` P2-a 对齐设计：核心 `_qwen/*` 会话扩展与能力宣告

[English](2026-12-08-managed-agent-acp-p2-session-extensions.md) | [简体中文](2026-12-08-managed-agent-acp-p2-session-extensions.zh-CN.md)

**状态**：已实现（本地已完成 H2 集成测试、Checkstyle、SpotBugs、OpenAPI 契约检查与 TypeScript SDK 单元测试；MySQL 8.4 待 CI 门禁验证）
**日期**：2026-12-08
**跟踪 Issue**：[#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**前置工作**：P0（[#19391](https://github.com/QwenLM/qwen-code/pull/19391)）、P1（[#19396](https://github.com/QwenLM/qwen-code/pull/19396)）、P1 跟进与 SDK 互操作（[#19480](https://github.com/QwenLM/qwen-code/pull/19480)）

## 问题陈述

在完成 P0、P1 与 #19480 后，Managed Agent Server 的 `/acp` 接口已经支持标准 ACP v1 生命周期、多模态 Prompt、权限审批与结构化提问、用量遥测、基于 SQL 的预附着缓冲以及多路复用 WebSocket 传输。但目前它尚未实现 Daemon 的任何 `_qwen/*` 厂商扩展方法（为 **0** 个），也未在 `initialize` 响应中通过 `_meta.qwen.methods` 宣告扩展能力。

与此同时，`@qwen-code/sdk` 中的 `DaemonClient` 已通过 `acpRouteTable.ts` 将高频会话治理与观测接口（`health`、`heartbeat`、`detach`、`updateSessionMetadata`、批量 `archive`/`unarchive`/`delete`、`sessionContext`、`sessionContextUsage`、`listSessionArtifacts`、`sessionTasks`、`sessionTaskCancel`）映射到控制流 `_qwen/*` JSON-RPC 方法；而 Managed Agent Server 后端也已经具备这些能力对应的持久化 Service（`ManagedAgentService`、`SessionLifecycleService`、`ManagedSessionDiagnosticsService`、`ManagedArtifactService`、`ManagedTaskService`、`ManagedTaskCancelService`）。

## 目标

1. 在 `initialize` 的 `agentCapabilities._meta.qwen.methods` 中宣告当前已实现的 `_qwen/*` 方法列表，并与分发逻辑共用同一份权威常量。
2. 将 **12 个同步、由 SQL 支撑的会话与健康 `_qwen/*` 方法** 桥接到 `/acp` 控制流投递通道（同时覆盖 HTTP/SSE 与 WebSocket），不重复造业务逻辑，也不削弱 Managed Agent 的租户隔离、Actor 鉴权与持久化不变量。
3. 复用 `ma_acp_control_request` 与确定性请求幂等键，保持完全无状态的多副本持久化与断线可重放语义。
4. 保持报文格式与 Daemon `/acp` 及 TypeScript SDK `DaemonClient`（`AcpHttpTransport` 与 `AcpWsTransport`）一致。

## 范围边界

### 本阶段包含（P2-a）

以下 12 个方法全部通过 **控制流（连接流）** 返回响应，与 Daemon 的 `CONN_ROUTED_METHODS` 及 `AcpHttpTransport` 的 `SESSION_STREAM_REPLY_METHODS` 划分完全一致：

| 方法                            | `Acp-Session-Id` 请求头规则 | 复用 MA Service                                                                             | 返回结果形状                                                                                                         |
| ------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `_qwen/health`                  | 禁止携带                    | 连接认证门禁                                                                                | `{ "status": "ok" }`                                                                                                 |
| `_qwen/session/heartbeat`       | 可选（携带时交叉校验）      | `ManagedAcpStore.requireOpenBinding` + `ManagedAgentService.requireReadableSession`         | `{ "sessionId", "lastSeenAt" }`                                                                                      |
| `_qwen/session/detach`          | 可选（携带时交叉校验）      | `ManagedAcpStore.closeSessionBinding`（不关闭底层 Session）                                 | `{ "ok": true }`                                                                                                     |
| `_qwen/session/update_metadata` | 可选（携带时交叉校验）      | `ManagedAgentService.renameSession`（空操作时 `getPublicSessionMetadata`）                  | `{ "displayName"? }`                                                                                                 |
| `_qwen/sessions/archive`        | 禁止携带                    | `SessionLifecycleService.admitPublic(..., ARCHIVE)`                                         | `{ "archived", "alreadyArchived", "resolvedConflicts", "notFound", "errors" }`                                       |
| `_qwen/sessions/unarchive`      | 禁止携带                    | `ManagedAgentService.unarchiveSession`                                                      | `{ "unarchived", "alreadyActive", "resolvedConflicts", "notFound", "errors" }`                                       |
| `_qwen/sessions/delete`         | 禁止携带                    | `SessionLifecycleService.admitPublic(..., DELETE)`                                          | `{ "removed", "notFound", "errors" }`                                                                                |
| `_qwen/session/context`         | 可选（携带时交叉校验）      | `ManagedAgentService.getPublicSessionMetadata` + `loadConfigOptions`                        | `DaemonSessionContextStatus`（`v: 1`、`sessionId`、`workspaceCwd`、`state`）                                         |
| `_qwen/session/context_usage`   | 可选（携带时交叉校验）      | `ManagedAgentService.getPublicSessionMetadata` + `ManagedSessionDiagnosticsService.context` | `DaemonSessionContextUsageStatus`（`v: 1`、`sessionId`、`workspaceCwd`、`workspaceRoot?`、`usage`、`formattedText`） |
| `_qwen/session/artifacts`       | 可选（携带时交叉校验）      | `ManagedAgentService.getPublicSessionMetadata` + `ManagedArtifactService.page`              | `DaemonSessionArtifactsEnvelope`（`v: 1`、`sessionId`、`artifacts`、`generatedAt`、`limits`）                        |
| `_qwen/session/tasks`           | 可选（携带时交叉校验）      | `ManagedTaskService.listPublicTasks` + `ManagedAgentService.getPublicSessionMetadata`       | `DaemonSessionTasksStatus`（`v: 1`、`sessionId`、`now`、`tasks`）                                                    |
| `_qwen/session/tasks/cancel`    | 可选（携带时交叉校验）      | `ManagedTaskCancelService.cancelPublic`                                                     | `{ "cancelled": boolean }`                                                                                           |

### 明确延后至 P2-b

- **`_qwen/session/btw` 与 `_qwen/session/recap`**：`ManagedSideQueryService.create` 会在 Hosted Harness 上异步执行（超时上限 300 秒）。由于当前 `ma_acp_control_request` 要求按 `id` 严格 FIFO 投递且存在 `ADMITTING_STALE_MILLIS = 15s` 与单待决控制门，若将长耗时 LLM 旁路查询直接放进 `ma_acp_control_request`，会队头阻塞同一连接上的所有后续控制请求。这两个方法将在 P2-b 结合独立的非阻塞异步完成槽位实现。
- **`_qwen/session/artifacts/add` 与 `_qwen/session/artifacts/remove`**：Managed Agent 的产物由工具执行持久化产生且只读，因此不伪造写入/删除接口。
- **工作区/文件/MCP/记忆/Agent 定义类 `_qwen/workspace/*`、`_qwen/file/*` 及 WebSocket Client-MCP 多路复用**：规划在 P2-b，以控制单个 PR 的审查体量。

## 设计方案与关键决策

### 1. `initialize` 能力宣告

`ManagedAcpFrames.initializeResult()` 在 `agentCapabilities` 下新增 `_meta.qwen.methods`，直接读取与分发逻辑共用的权威排序列表 `ManagedAcpFrames.QWEN_VENDOR_METHODS`：

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "configOptions": true,
    "promptCapabilities": { "image": true, "embeddedContext": true },
    "sessionCapabilities": { "list": {}, "resume": {} },
    "_meta": {
      "qwen": {
        "methods": [
          "_qwen/health",
          "_qwen/session/artifacts",
          "_qwen/session/context",
          "_qwen/session/context_usage",
          "_qwen/session/detach",
          "_qwen/session/heartbeat",
          "_qwen/session/tasks",
          "_qwen/session/tasks/cancel",
          "_qwen/session/update_metadata",
          "_qwen/sessions/archive",
          "_qwen/sessions/delete",
          "_qwen/sessions/unarchive"
        ]
      }
    }
  }
}
```

设计上刻意**不在** `initializeResult()` 中放入 `connectionId`，避免 WebSocket 连接向外部泄露其内部私有的连接标识；HTTP `POST /acp` `initialize` 已通过响应头 `Acp-Connection-Id` 返回连接 ID。

### 2. 统一控制请求辅助方法与流路由

- 在 `ManagedAcpController` 中新增 `runControlRequest(Connection, String rpcIdJson, String method, String sessionId, ControlRequestAction)`（与 `runSessionRequest` 对称），统一负责在 `ma_acp_control_request` 中预留 `CONTROL` 作用域行、将 `ControlReservation` 传给同步动作、落盘 `COMPLETED`（若该行已被其他节点裁决则记录告警）或带安全错误码的 `FAILED`，并在 `finally` 唤醒 `signalControl(connection.hash())`。
- `serveControlStream` 与 `deliverSessionRequests` 改按 `gmt_modified`（而非 `gmt_create`）判定待决请求是否超时；新增 `ManagedAcpStore.touchControlRequest(long id)` 在 `state = 'PENDING'` 时刷新 `gmt_modified` 并在行已终态时返回 `false`。批量操作（`archive`、`unarchive`、`delete`）在每项执行前调用 `touchControlRequest`，既避免健康多会话批处理误触 15 秒超时，又确保若已被其他节点超时裁决则立即停止后续变更。
- 连接级方法（`_qwen/health`、`_qwen/sessions/*`）若携带 `Acp-Session-Id` 头则以 `400 acp_invalid_params` 拒绝。
- 会话级 `_qwen/session/*` 方法接受 `params.sessionId`（允许携带一致的 `Acp-Session-Id` 头，或在缺省 `params.sessionId` 时回退到该头；超过 64 字符的 Session ID 直接同步返回 `400 acp_invalid_params`），但应答仍一律走控制流。
- `_qwen/session/detach` 仅调用 `store.closeSessionBinding(connection.hash(), targetSessionId)` 而不触发 `SessionLifecycleService`；`deliverControlReply` 对 `_qwen/session/detach` 也会调用 `sink.onSessionClosed(row.sessionId())`，确保 WebSocket 干净停止该会话泵。在 TypeScript SDK 侧，`acpRouteTable.ts` 为 `POST /session/:id/detach` 配置 `responseStatus: 204`，`AcpHttpTransport` 与 `AcpWsTransport` 在成功时合成空体 HTTP `204`（`synthesizeResponse(204, null)`），从而让 `DaemonClient.detachSession()` 在两种 ACP 传输下均可正常完成。

### 3. 线协议兼容细节

- **`_qwen/session/update_metadata`**：Daemon `dispatch.ts` 预期 `{ sessionId, metadata: { displayName } }`，而 SDK `acpRouteTable.ts` 当前发送平铺的 `{ sessionId, displayName }`。Managed Agent `/acp` 同时兼容两种形状（若 `metadata` 非对象、两处同时传入且不一致、或传入不支持的 `pr` 字段，则返回 `400 acp_invalid_params`）。传入 `displayName` 时委托给 `sessions.renameSession(...)`（事务落盘、校验 `OPERATOR` 与提交/创建权限、产出 `session.updated` 并投射为 `session_info_update`、以 `reservation.requestKey()` 保证幂等）；省略 `displayName` 时仅校验读权限并返回当前 `{ displayName }`（标题为空时返回 `{}`）。
- **`_qwen/sessions/{archive,unarchive,delete}`**：校验 `sessionIds` 为 1..100 个不超过 64 字符的非空字符串数组（按原顺序去重），校验可选布尔参数 `resolveConflicts` 与 `requireIdle`，在每项处理前通过 `store.touchControlRequest(reservation.id())` 刷新保活并在已被裁决时立即中止，按 `(reservation.requestKey(), sessionId)` 生成确定性每项 UUID 幂等键。
  - `archive`：不可读/已删除 → `notFound`；已处于 `archived` → `alreadyArchived`；`requireIdle == true` 且存在活跃 Turn（`current.activeTurn() != null`）→ `errors`；其余调用 `lifecycle.admitPublic(..., ARCHIVE)` 并关闭当前连接上对应的 ACP 绑定。Managed Agent 要求归档前会话已处于 `CLOSED`，活跃会话会如实进入 `errors` 返回 `session_state_conflict`，不会在背后静默强关活跃执行。
  - `unarchive`：不可读/已删除 → `notFound`；`active` 或 `closed` → `alreadyActive`；其余调用 `sessions.unarchiveSession(...)`。
  - `delete`：不可读/已删除 → `notFound`；`requireIdle == true` 且存在活跃 Turn（`current.activeTurn() != null`）→ `errors`；其余调用 `lifecycle.admitPublic(..., DELETE)` 并关闭当前连接上对应的 ACP 绑定。
- **`_qwen/session/context`**：调用 `sessions.getPublicSessionMetadata` 并复用 `loadConfigOptions` 与 `ManagedAcpFrames.attachSessionState`，组装 `state: { configOptions, models, modes }` 与虚拟 `workspaceCwd`。
- **`_qwen/session/context_usage`**：调用 `sessions.getPublicSessionMetadata` 与 `diagnostics.context`，将 `ManagedModelDiagnostics` 的分类计数（`systemPrompt`、`builtinTools`、`mcpTools`、`instructionFiles`、`memoryFiles`、`skills`、`startupContext`、`messages`）、`cachedTokens`、`thresholds.auto`（计算 `autocompactBuffer`）、`freeSpace` 与 `unattributed` 映射到 `DaemonSessionContextUsageStatus`。五个逐项明细数组（`builtinTools`、`mcpTools`、`instructionFiles`、`memoryFiles`、`skills`）仅在 `detail == true` 时填充（否则返回空数组且 `showDetails: false`）。当诊断尚为 `not_recorded` 或 `unsupported` 时，返回带 `isEstimated: true` 的合法零值结构与说明文本 `formattedText`。
- **`_qwen/session/artifacts`**：先调用 `sessions.getPublicSessionMetadata`，再调用 `artifacts.page(tenant, sessionId, null, 100)`。若会话可读且未处于删除中，因部署未启用产物能力而抛出的 `404 artifact_not_found` 会映射为空的 `DaemonSessionArtifactsEnvelope`（`artifacts: []`）。已存储的工具结果产物按 `DaemonSessionArtifact` 映射（`kind: "other"`、`storage: "managed"`、`source: "tool"`、`status: "available"|"missing"`、`retention: "restorable"`、`clientRetained: false`、`managedId: id`、ISO-8601 `createdAt`/`updatedAt`）。
- **`_qwen/session/tasks` 与 `_qwen/session/tasks/cancel`**：
  - `tasks`：调用 `tasks.listPublicTasks(tenantId, actorId, sessionId, null, 100)`，将 MA 任务类型（`child_agent` → `agent`、`background_shell` → `shell`、`monitor` → `monitor`）与状态投射为 `DaemonSessionTasksStatus`：对于 `agent`，`waiting` 映射为 `paused`，`recovery_blocked` 映射为 `paused` 并附带 `resumeBlockedReason: "recovery_blocked"` 与 `error: "recovery_blocked"`，`degraded` 映射为 `running` 并附带 `error: "degraded"`；对于 `shell`/`monitor`，`degraded` 与 `recovery_blocked` 映射为 `running` 并在 `error` 中保留原始 MA 状态；`pending|running` 映射为 `running`，终态一一对应（`completed`、`failed`、`cancelled`）。
  - `tasks/cancel`：校验 `taskId`、可选 `kind`（`agent|shell|monitor|workflow|cron`）及可选 `source`（`cron|wakeup`，仅当 `kind == "cron"` 时合法）。`kind == "cron"` 在校验读权限后返回 `{ "cancelled": false }`；其余委托给 `taskCancels.cancelPublic(...)`：准入成功返回 `{ "cancelled": true }`，`409 task_action_unavailable`（已终态）返回 `{ "cancelled": false }`，`403`/`404` 及其他 `409` 以带 `data.{code, httpStatus}` 的 JSON-RPC 错误返回。

### 4. SQL Schema 与 OpenAPI 契约

- 遵循 `packages/managed-agent-server/AGENTS.md` 规范，直接原地更新 `V1__managed_schema.sql`（不新增 V2 迁移）：将 `ma_acp_control_request.method` 从 `VARCHAR(32)` 放宽至 `VARCHAR(64)`，并扩展 `ck_ma_acp_control_request_method` 以包含全部 12 个 P2-a `_qwen/*` 方法及既有 11 个方法。
- 更新 `managed-agent-public-api.openapi.json` 中 `/acp` `post` 的描述以覆盖 `_meta.qwen.methods` 与 12 个 `_qwen/*` 控制流扩展，并将 `info.version` 从 `1.138.0` 递增至 `1.139.0`。

## 约束与风险

- **鉴权一致性**：所有 `_qwen/*` 方法均委托给既有 Managed Agent Service 边界（`requireReadableSession`、`renameSession`、`admitPublic`、`unarchiveSession`、`diagnostics.context`、`artifacts.page`、`listPublicTasks`、`cancelPublic`），完整保留租户隔离、Actor 授权与无权限会话的 404 不可见性。
- **数据库约束一致性**：H2（MySQL 兼容模式）与真实 MySQL 8.4 都会强校验 `ck_ma_acp_control_request_method`，`CASE method WHEN ... THEN <len> ... END = CHAR_LENGTH(method)` 中的每个长度必须精确匹配。
- **`detach` 无误关副作用**：`_qwen/session/detach` 绝不能调用 `SessionLifecycleService.admitPublic(..., CLOSE)`。

## 验证计划与验收标准

1. **单元测试与契约检查**：
   - `ManagedAcpStoreTest`：验证 `_qwen/*` 控制请求（含超过 25 字符的方法名如 `_qwen/session/update_metadata`）的预留、完成落盘以及 `touchControlRequest` 对 `gmt_modified` 的刷新与终态栅栏。
   - `ManagedAgentApiContractTest` 与 `SurfaceRegistryGateTest`：验证更新后的 OpenAPI 契约（`1.139.0`）与路由一一对应门禁。
   - `node scripts/check-contract-version.js`：验证契约版本号相对 `main` 唯一递增。
   - TypeScript SDK 单元测试（`acpRouteTable.test.ts`、`AcpHttpTransport.test.ts`、`AcpWsTransport.test.ts`）：验证 `POST /session/:id/detach` 合成空体 HTTP `204`，确保 `DaemonClient.detachSession()` 在 HTTP 与 WebSocket 两种 ACP 传输下均可正常完成。
2. **H2 集成测试（`ManagedAgentAcpIntegrationTest`）**：
   - HTTP 与 WebSocket 的 `initialize` 均宣告与 12 个实现方法完全一致的 `agentCapabilities._meta.qwen.methods`，且 WS 不泄露 `connectionId`。
   - `_qwen/health`、`_qwen/session/heartbeat`（已绑定/未绑定/权限回收）、`_qwen/session/detach`（仅关闭 ACP 绑定、不关闭底层会话、停止 WS 会话泵）。
   - `_qwen/session/update_metadata`（嵌套 `metadata.displayName` 与平铺 `displayName`、冲突拒绝、不支持的 `pr` 拒绝、空操作读取）。
   - `_qwen/sessions/archive`、`_qwen/sessions/unarchive`、`_qwen/sessions/delete`（混合批量：成功、`alreadyArchived`/`alreadyActive`、`notFound`、`errors`、复用 `activeTurn` 的 `requireIdle` 拒绝、每项独立幂等键、空数组/超 100 项/超 64 字符 `sessionIds` 校验、归档/删除时清理 ACP 绑定、长批次逐项保活与中途裁决即停）。
   - `_qwen/session/context` 与 `_qwen/session/context_usage`（已记录的 breakdown 与 `detail: true`/`false` 明细门控，以及带 `isEstimated: true` 的 `not_recorded` 回退）。
   - `_qwen/session/artifacts`（产物映射与未启用时的空列表回退）。
   - `_qwen/session/tasks` 与 `_qwen/session/tasks/cancel`（agent/shell/monitor 投射含 `waiting`/`recovery_blocked`/`degraded` 状态、取消准入返回 `true`、`task_action_unavailable` 返回 `false`、`cron` 返回 `false` 且无权限时返回 `404`、`403`/`404` 错误透传）。
   - WebSocket 多路复用通道分发 `_qwen/*` 方法。
3. **代码质量门禁**：
   - 全模块 Maven `checkstyle:check` 与 `spotbugs:check` 零告警通过。
4. **MySQL 验证**：
   - 通过 `ManagedAcpStoreMySqlIT` 验证 `V1__managed_schema.sql` 约束更新（本地预算内如具备 MySQL 8.4 则先跑，并由 CI `mysql-integration` 门禁覆盖）。
