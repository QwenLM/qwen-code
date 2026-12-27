# Managed Agent `/acp` P2-b 对齐：非阻塞异步控制流完成、旁路查询、用户 Shell 与工作区文件扩展

[English](2026-12-13-managed-agent-acp-p2b-async-and-files.md) | [简体中文](2026-12-13-managed-agent-acp-p2b-async-and-files.zh-CN.md)

**状态**：已实现（已在本地通过 H2、一次性 MySQL 8.4.13、Checkstyle、SpotBugs 与 OpenAPI 契约检查；完整 CI 门禁待运行）
**日期**：2026-12-13
**跟踪 Issue**：[#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**前置阶段**：P0（[#19391](https://github.com/QwenLM/qwen-code/pull/19391)）、P1（[#19396](https://github.com/QwenLM/qwen-code/pull/19396)）、P1 Follow-up / SDK 互操作（[#19480](https://github.com/QwenLM/qwen-code/pull/19480)）、P2-a（[#19543](https://github.com/QwenLM/qwen-code/pull/19543)）

## 问题陈述

在 P2-a（#19543）合入后，Managed Agent Server 的 `/acp` 端点已支持在 `initialize` 中宣告 `agentCapabilities._meta.qwen.methods`，并实现了 12 个同步 SQL-backed `_qwen/*` 会话与健康检查扩展。但在高层 Daemon SDK 能力通过 `/acp` 贯通之前，仍存在两个结构性缺口：

1. **`ma_acp_control_request` 存在队头阻塞**：`serveControlStream` 当前严格按 `row.id` 顺序输出 `CONTROL` 响应（`row.id * 1_000_000 + 999_999`），遇到第一个 `PENDING` 行即中断等待，对非 `session/permission` 请求施加单 pending 门禁，并在 `ADMITTING_STALE_MILLIS = 15s` 后判定超时。长耗时控制流 RPC——特别是大模型旁路查询（`_qwen/session/btw`、`_qwen/session/recap`，最长 300 秒）与直接用户 Shell 命令（`_qwen/session/shell`，最长 55 秒执行 + 30 秒回收）——如果直接走该 FIFO 路径，会阻塞同一连接上的所有其他控制 RPC，并触发 15 秒陈旧超时。
2. **已有后端服务的 `_qwen/*` 能力尚未桥接**：Managed Agent Server 已具备持久化的 `ManagedSideQueryService`（`btw` / `recap`）、可选的 `WorkspaceUserShellService`（启用 Runtime Broker 时的 `!cmd` 用户 Shell）以及 `WorkspaceFileStore`（只读工作区目录列表与 UTF-8 文本读取），但尚未暴露到 `/acp`。

## 目标

1. 在 ACP 控制流上引入**无状态、多副本、非阻塞乱序完成**机制，同时保证同步响应、乱序异步响应与多帧 `session/load` 历史回放之间的 SSE `Last-Event-ID` 严格单调递增。
2. 将 **3 个异步会话扩展** 桥接到 `/acp`（同时支持 HTTP/SSE 与 WebSocket）：`_qwen/session/btw`、`_qwen/session/recap` 以及按能力条件宣告的 `_qwen/session/shell`。
3. 将 **2 个只读工作区文件扩展** 桥接到 `/acp`（同时支持 HTTP/SSE 与 WebSocket）：基于 Managed Agent 虚拟工作区路径格式（`/workspaces/<workspaceId>[/<rel>]`）的 `_qwen/file/list` 与 `_qwen/file/read`。
4. 完整保留 Managed Agent 原有的鉴权边界、租户/Actor 隔离、幂等语义与多副本故障接管能力。

## 范围边界

### 本次范围（P2-b）

| 方法                  | 模式 | 请求头策略（`Acp-Session-Id`） | 底层 MA 服务                                                        | 能力宣告 |
| --------------------- | ---- | ------------------------------ | ------------------------------------------------------------------- | -------- |
| `_qwen/session/btw`   | 异步 | 可选（与参数交叉校验）         | `ManagedSideQueryService`（`kind = "btw"`，`trigger = "manual"`）   | 始终宣告 |
| `_qwen/session/recap` | 异步 | 可选（与参数交叉校验）         | `ManagedSideQueryService`（`kind = "recap"`，`trigger = "manual"`） | 始终宣告 |
| `_qwen/session/shell` | 异步 | 可选（与参数交叉校验）         | 可选 `WorkspaceUserShellService`（要求连接已打开会话绑定）          | 条件宣告 |
| `_qwen/file/list`     | 同步 | 禁止携带                       | `WorkspaceFileStore.query`                                          | 始终宣告 |
| `_qwen/file/read`     | 同步 | 禁止携带                       | `WorkspaceFileStore.read`                                           | 始终宣告 |

### 非本次范围（延后至 P2-c / 后续阶段）

- **Client-MCP / client-files 传输收敛**（在 `/acp` WS 上多路复用 `mcp_register` / `mcp_message` / `mcp_unregister`）及 **WebShell `ManagedAcpConversation`** 能力开关启用。
- **写操作与扩展文件接口**（`_qwen/file/read_bytes`、`_qwen/file/stat`、`_qwen/file/glob`、`_qwen/file/write`、`_qwen/file/edit`）：`WorkspaceFileStore` 当前仅支持只读目录查询（最多 50 项）与有界 UTF-8 文本读取（最大 24 KiB），不伪造写操作或二进制文件接口。
- **单工作区 Daemon 方法**（`_qwen/workspace/{mcp,skills,memory,agents,trust,permissions,voice,auth}`）：Managed Agent `/acp` 为多工作区端点，其 MCP/Skills 属于会话作用域、Memory/AgentDefinition 属于租户作用域，需后续配合工作区限定挂载或显式作用域约定桥接。
- **`session/fork`**、**`available_commands_update`**、**浏览器 Ticket 模式 WS 鉴权**与 **`_qwen/notify`**。

## 设计方案与关键决策

### 1. 控制流单调乱序交付（`control_event_seq` + `emitted_event_id`）

此前控制流 SSE 帧 ID 直接由自增主键推导（`row.id * CONTROL_STRIDE + CONTROL_REPLY_SLOT`），这强迫输出顺序与插入 `id` 顺序一致——如果行 `N+1` 先于行 `N` 输出，`Last-Event-ID` 会越过行 `N`，导致行 `N` 永远无法交付。

P2-b 在不新增表的前提下，将输出顺序与插入顺序解耦：

- **`ma_acp_connection.control_event_seq`**（`BIGINT UNSIGNED NOT NULL DEFAULT 0`）：单调块序号，仅在为 `CONTROL` 行分配输出槽位时递增。
- **`ma_acp_control_request.emitted_event_id`**（`BIGINT UNSIGNED`，复用既有可空列）：现同时服务于 `CONTROL` 与 `SESSION` 作用域。对于 `CONTROL` 行，其 `emitted_event_id` 设为 `seq * CONTROL_STRIDE + CONTROL_REPLY_SLOT`；对于 `session/load`，回放帧占用 `[emitted_event_id - CONTROL_REPLY_SLOT .. emitted_event_id - 1]`，终态回复占用 `emitted_event_id`。
- **`ma_acp_control_request.external_ref`**（`VARCHAR(128)`，可空）与 **`deadline_at`**（`BIGINT UNSIGNED`，可空）：为异步 `CONTROL` 行持久化外部操作 ID（即 `ManagedSideQuery` 的 `queryId`）与基于数据库时钟的超时截止时间，使任意接管控制流的副本均可无状态恢复轮询。
- **原子化、带代际栅栏的槽位分配（`assignControlRequestEventId`）**：在短事务内锁定 `ma_acp_connection`（`SELECT ... FOR UPDATE`），校验 `control_stream_gen == generation`、`closed_at IS NULL` 且 `expires_at > NOW`，确认 `ma_acp_control_request.emitted_event_id IS NULL` 后递增 `control_event_seq` 并写入 `emitted_event_id`。先锁 `ma_acp_connection` 再改 `ma_acp_control_request` 的加锁顺序与 `closeConnectionByHash` / `sweepExpired` 一致，避免 InnoDB 死锁与旧写入者竞态。
- **控制流查询与排序（`listControlRequestsForStream`）**：筛选 `emitted_event_id IS NULL OR emitted_event_id > cursorId` 的 `CONTROL` 行，按 `CASE WHEN emitted_event_id IS NULL THEN 1 ELSE 0 END ASC, emitted_event_id ASC, id ASC` 排序。已分配槽位的行优先按原输出顺序重放（包括中断的 `session/load` 断点续传）；未分配但已终态的行在输出时分配严格递增的槽位；仍在执行中的异步 `PENDING` 行仅轮询状态并跳过，不阻塞后续已完成请求。
- **续传校验与清理**：
  - `maxControlEmittedId` 采用 `max(control_last_emitted_id, control_event_seq * CONTROL_STRIDE + CONTROL_REPLY_SLOT)`，既允许 `session/load` 回放中途续传，又对越界未来游标继续返回 `410 acp_replay_expired`。
  - `pruneDeliveredControlRequests` 仅清理 `emitted_event_id IS NOT NULL AND emitted_event_id <= control_last_emitted_id` 且超出最近 64 条保留窗口的已终态 `CONTROL` 行，确保未完成的异步请求绝不会被误删。

### 2. 异步控制请求并发策略

- 同步 `CONTROL` 请求保持单 pending 门禁（排除 `session/permission` 与异步方法），因此进行中的 `btw`、`recap` 或 `shell` 不会阻塞 `_qwen/health`、`session/list`、`session/new`、`session/load`、`session/permission` 等请求。
- 异步 `CONTROL` 方法（`_qwen/session/btw`、`_qwen/session/recap`、`_qwen/session/shell`）共享独立的每连接并发上限（`MAX_CONCURRENT_ASYNC_CONTROL = 8`，超限返回 `409 acp_busy`），并继续遵守未完成 JSON-RPC `id` 唯一性（`409 acp_request_pending`）与每连接 256 行总上限。

### 3. 方法规范

#### `_qwen/session/btw` 与 `_qwen/session/recap`

- **参数校验**：通过 `params.sessionId` / 可选匹配 `Acp-Session-Id` 解析 `sessionId`。`_qwen/session/btw` 要求 `params.question` 为非空白字符串且原始长度 `<= 4096`（与 Daemon `BTW_MAX_INPUT_LENGTH` 及 MA `SideQueryRequests` 对齐）。
- **准入与推进**：预留异步 `CONTROL` 行，并在 `POST /acp` 期间同步调用 `ManagedSideQueryService.create(tenantId, actorId, sessionId, new Create(kind, "manual", question, reservation.requestKey(), null, null))`：
  - 若 `create` 抛出 `ManagedAgentException`（如 `404`、`403`、`409 side_query_active`、`409 explicit_model_config_required`、`503 side_query_unavailable`），立即标记该控制行 `FAILED` 并通过控制流返回对应错误信封。
  - 若返回的 `Query` 已处于终态（例如命中缓存的 `recap` 复用），立即完成该控制行。
  - 否则调用 `attachAsyncControlRef(rowId, query.queryId(), query.deadlineAt() + 15_000)` 持久化 `queryId` 与截止时间，由任意副本上的 `serveControlStream` 轮询 `sideQueries.get(...)` 直至终态。
- **终态映射**：
  - `_qwen/session/recap`：
    - `completed` + `success` → `{ "sessionId": sessionId, "recap": query.text() }`
    - `completed` + `insufficient_context` 或 `failed` → `{ "sessionId": sessionId, "recap": null }`（对齐 Daemon `DaemonSessionRecapResult` 的尽力而为语义）
    - `cancelled` → JSON-RPC 错误 `409 side_query_cancelled`
    - `interrupted` → JSON-RPC 错误（过期返回 `504 side_query_expired`，其余返回 `503 side_query_interrupted`）
  - `_qwen/session/btw`：
    - `completed` + `success` → `{ "sessionId": sessionId, "answer": query.text() }`
    - `completed` + `insufficient_context` → `{ "sessionId": sessionId, "answer": null }`
    - `failed` → JSON-RPC 错误 `502`（携带 `query.errorCode()` 或 `side_query_failed`）
    - `cancelled` → JSON-RPC 错误 `409 side_query_cancelled`
    - `interrupted` → JSON-RPC 错误（过期返回 `504 side_query_expired`，其余返回 `503 side_query_interrupted`）
  - 轮询 `sideQueries.get(...)` 期间若遇到 `401`/`403`/`404`，仅将当前异步请求标记失败，不误杀整条控制流。

#### `_qwen/session/shell`

- **条件能力宣告**：`ManagedAcpFrames.initializeResult(boolean shellEnabled)` 仅在 `WorkspaceUserShellService` Bean 存在（即 `qwen.managed-agent.runtime-broker.enabled=true`）时将 `_qwen/session/shell` 加入 `agentCapabilities._meta.qwen.methods`，与 Daemon 的 `advertisedQwenVendorMethods(sessionShellCommandEnabled)` 保持一致。
- **禁用拒绝**：当 `WorkspaceUserShellService` 不存在时，`POST /acp` 同步返回 HTTP `403`、错误码 `session_shell_disabled`（对齐 Daemon `SessionShellDisabledError`）。
- **鉴权与校验**：要求连接已持有目标会话的打开绑定（`store.requireOpenBinding(connection.hash(), sessionId)`，对齐 Daemon 绑定客户端约束），并校验 `params.command` 非空、`<= 8192` 字符且不含 NUL 字符。
- **异步执行**：预留带 `deadline_at = now + 95_000` 毫秒的异步 `CONTROL` 行，并在 `managedAgentExecutor` 上异步调用 `userShell.execute(tenantId, actorId, sessionId, command)`。完成后映射为 Daemon `DaemonShellCommandResult`：`{ "exitCode": result.exitCode(), "output": result.output(), "aborted": result.aborted() || result.timedOut() }`；异常时记录 `FAILED` 并唤醒控制流。

#### `_qwen/file/list` 与 `_qwen/file/read`

- **请求头策略**：连接级控制方法，携带 `Acp-Session-Id` 头时同步拒绝（`400 acp_invalid_params`）。
- **虚拟路径解析**：`params.path` 必须采用 `/workspaces/<workspaceId>[/<rel>]` 格式（禁止反斜杠与 `.`/`..` 工作区段）。`_qwen/file/list` 规范化尾部斜杠（映射到根目录 `"."` 或相对子目录）；`_qwen/file/read` 要求非根目录的相对文件路径（`!= "."`）。
- **`_qwen/file/list`**：调用 `workspaceFiles.query(tenantId, actorId, workspaceId, ".", directory, "", null)`，映射为 `{ "path": rawPath, "entries": [{ "name", "kind", "ignored": false }], "truncated": result.truncated() }`。
- **`_qwen/file/read`**：
  - 校验可选参数 `maxBytes`（`1..10_485_760`）、`line`（`>= 1`）、`limit`（`1..2000`）及 `cursor`（非空且 `<= 256` 字符、`line:<正整数>` 格式，且与 `line` 互斥），对齐 Daemon `dispatch.ts` 与 `workspace-file-system.ts`。
  - 调用 `workspaceFiles.read(tenantId, actorId, workspaceId, ".", filePath, null)`（复用 `workspaceFilesEnabled`、读授权、路径 containment 与 SHA-256 校验）。
  - 在 Java 侧完成行区间与 UTF-8 码点安全的字节截断，识别 BOM 与 CRLF/LF 行尾，返回 Daemon `DaemonWorkspaceFile` 结构（`kind: "file"`、`path`、`content`、`encoding: "utf-8"`、`bom`、`lineEnding`、`sizeBytes`、`returnedBytes`、`truncated`、`hash: { algorithm: "sha256", value }`、`matchedIgnore: null`、`originalLineCount`、`nextCursor`、`hasMore`）。

### 4. SQL Schema 与 OpenAPI 契约

- 按 `packages/managed-agent-server/AGENTS.md` 的预发布基线策略原地更新 `V1__managed_schema.sql`：
  - 在 `ma_acp_connection` 增加 `control_event_seq BIGINT UNSIGNED NOT NULL DEFAULT 0`。
  - 在 `ma_acp_control_request` 增加 `external_ref VARCHAR(128)` 与 `deadline_at BIGINT UNSIGNED`，更新 `emitted_event_id` 注释，并将 5 个新 `_qwen/*` 方法加入 `ck_ma_acp_control_request_method`。
  - 在 `ManagedSchemaTimeContractTest` 中登记 `ma_acp_control_request.deadline_at`（时间戳列总数 `118 -> 119`）。
- 更新 `managed-agent-public-api.openapi.json` 的 `/acp` `post` 描述，并将 `info.version` 从 `1.141.0` 递增至 `1.142.0`。

## 约束与风险

- **鉴权一致性**：旁路查询复用 `ManagedSideQueryStore` 的 Actor/会话授权；用户 Shell 同时校验 ACP 会话绑定与 `WorkspaceTerminalRelayService.admitUserShell`；工作区文件复用 `WorkspaceFileStore` 的读授权与存储类型/路径边界校验。
- **并发有界**：单连接异步 `CONTROL` 并发上限为 8，并共享 256 行的 `ma_acp_control_request` 总容量限制。
- **超时无回归**：同步 `CONTROL` 请求（`deadline_at IS NULL`）继续按 `gmt_modified` 应用 15 秒陈旧超时；异步 `CONTROL` 请求使用显式 `deadline_at`（若准入节点在写入 `external_ref` / `deadline_at` 前崩溃，则回退到 15 秒陈旧超时）。
- **错误脱敏**：`errorFrame` 中将 `504` 超时消息与 `501`/`503` 一并保留为安全提示，其余 `>= 500` 错误仍返回通用脱敏消息。

## 验证计划与验收标准

1. **Schema 与契约检查**：
   - `ManagedSchemaTest`、`ManagedSchemaTimeContractTest`（119 个时间戳列）、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest` 及 `node scripts/check-contract-version.js`（`1.142.0` > `1.141.0`）。
   - `npm run generate:managed-agent-api --workspace=packages/web-shell` 无意外生成变更。
2. **Store 单元测试与 MySQL 并发测试**：
   - `ManagedAcpStoreTest`：覆盖 `assignControlRequestEventId` 单调分配与代际栅栏、`listControlRequestsForStream` 乱序重放顺序、异步并发上限（8）与同步单 pending 门禁隔离、`attachAsyncControlRef`、未终态异步行免清理，以及 H2 CHECK 约束下的全部 17 个 `QWEN_VENDOR_METHODS`。
   - `ManagedAcpStoreMySqlIT`：覆盖 InnoDB 下的并发 `assignControlRequestEventId` 与全部 17 个 `QWEN_VENDOR_METHODS`（若本地 MySQL 8.4 可在预算内运行则本地验证，否则交由 CI `mysql-integration` 门禁）。
3. **集成测试（`ManagedAgentAcpP2bIntegrationTest` + 更新 `ManagedAgentAcpIntegrationTest`）**：
   - `initialize` 在 Shell 禁用时宣告 16 个方法、在 `WorkspaceUserShellService` 启用时宣告 17 个方法（含 `_qwen/session/shell`），覆盖 HTTP 与 WebSocket。
   - 非阻塞乱序完成：慢速异步 `_qwen/session/btw` 执行期间 `_qwen/health` 与 `_qwen/session/heartbeat` 立即返回，随后 `btw` 完成并获得严格递增 SSE `id`，且 `Last-Event-ID` 断点续传无丢帧、无重复。
   - `_qwen/session/btw` 与 `_qwen/session/recap`：参数校验（`question` 非空且 `<= 4096`）、异步成功、缓存 recap 复用、`insufficient_context` → `null`、`recap` `failed` → `null`、`btw` `failed` → JSON-RPC 错误、`cancelled`/`interrupted` 错误映射，以及跨副本接管时基于 `external_ref` 恢复轮询。
   - `_qwen/session/shell`：禁用返回 `403 session_shell_disabled`；绑定会话执行返回 `{ exitCode, output, aborted }`、`timedOut` 映射为 `aborted: true`、未绑定会话拒绝及 WebSocket 分发。
   - `_qwen/file/list` 与 `_qwen/file/read`：目录列表、完整读取、`line`/`limit`/`cursor`/`maxBytes` 分片与 UTF-8 边界安全、`cursor` 与 `line` 互斥、非法路径/请求头返回 `400`、未授权/禁用错误透传。
4. **代码质量**：
   - Maven `checkstyle:check` 与 `spotbugs:check` 零告警；设计文档与 OpenAPI JSON 通过 Prettier 格式化检查。
