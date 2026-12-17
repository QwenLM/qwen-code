# Managed Agent `/acp` P2-c 对齐：浏览器 WebSocket Ticket 鉴权、`local-files` Client-MCP 多路复用与会话级 `_qwen/notify`

[English](2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.md) | [简体中文](2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.zh-CN.md)

**状态**：已实现（已在本地通过 H2、临时 MySQL 8.4.13、Checkstyle、SpotBugs、WebShell 类型生成/类型检查与 OpenAPI 契约检查；完整 CI 门禁待验证）
**日期**：2026-12-13
**跟踪 Issue**：[#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**前置阶段**：P0（[#19391](https://github.com/QwenLM/qwen-code/pull/19391)）、P1（[#19396](https://github.com/QwenLM/qwen-code/pull/19396)）、P1 SDK 互操作跟进（[#19480](https://github.com/QwenLM/qwen-code/pull/19480)）、P2-a（[#19543](https://github.com/QwenLM/qwen-code/pull/19543)）、P2-b（[#20208](https://github.com/QwenLM/qwen-code/pull/20208)）

## 问题陈述

在 P2-b（#20208）合入后，Managed Agent Server 的 `/acp` 端点已同时支持 HTTP/SSE 与 WebSocket 上的非阻塞异步控制流完成以及 17 个 `_qwen/*` 厂商扩展方法。目前服务端仍有三项底层能力已经就绪的协议缺口，以及若干需要明确架构评估的剩余 Daemon 能力：

1. **浏览器无法直接建立 `/acp` WebSocket 连接**：`/acp` 受 `SignatureAuthFilter`（`SIGNED` 模式下）与 `TenantContextFilter`（要求 `X-Qwen-Tenant-Id` 与已认证 actor 主体）保护，且 `ManagedAcpWebSocketHandler` 未实现 `SubProtocolCapable`。由于浏览器 `WebSocket` API 无法自定义鉴权请求头，浏览器客户端无法直接升级到 `ws(s)://.../acp`——尽管 Managed Agent Server 已为托管 Web Terminal 实现了基于 SQL 的一次性 bearer 子协议票据模式（`TerminalTicketStore` / `TerminalTicketController` / `TerminalRelayHandler`）。
2. **`local-files` Client-MCP 尚未多路复用至 `/acp` WebSocket**：Daemon 在 `/acp` WebSocket 上多路复用 `local-files` Client-MCP（`mcp_register` / `mcp_registered` / `mcp_unregister` / `mcp_unregistered` / `mcp_message` / `mcp_error`），而 Managed Agent Server 仅通过专有的 `/api/agent/web-shell/v1/client-files/*` HTTP+SSE 中继暴露该能力——尽管 `ClientFilesRelayService`、`ma_client_files_*` 与 `HostedClientFilesSession` 已完整承载相同的会话级 `local-files` 中继。
3. **会话级 `_qwen/notify` 信号被静默丢弃**：当前 Managed Agent `/acp` 会话流静默丢弃已终态（resolved/cancelled/expired）的 `action.updated` 事件，在 `stream.reconciled` 和 `ReplayCursorExpired` 时直接关闭流而不发送 `state_resync_required`，忽略 `session.closed` / `session.archived` / `session.deleted` 生命周期事件，并在非吊销瞬态流异常时未发送 `stream_error` 即结束流。

## 目标

1. 为 `GET /acp` WebSocket 升级提供**浏览器安全的一次性 Ticket 鉴权**（`POST /api/agent/web-shell/v1/acp/ticket` + `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>`），同时完全保留现有的 Header 鉴权 `/acp` HTTP/SSE 与 WebSocket 路径。
2. 基于现有 `ClientFilesRelayService`，在 `ManagedAcpWebSocketHandler` 上桥接**会话级 `local-files` Client-MCP 多路复用**，与 Daemon 的帧格式及无死锁离线队列发现机制保持一致，并在启用时条件宣告 `agentCapabilities._meta.qwen.clientMcpOverWs: true`。
3. 在 `/acp` 会话流（HTTP SSE 与 WebSocket）上发射**会话级 `_qwen/notify` 通知**（`permission_resolved`、`session_closed`、`state_resync_required`、`stream_error`），并严格保持 `Last-Event-ID` 单调续传不变量。
4. 为 P2-c 其余项（`session/fork`、`available_commands_update`、`_qwen/workspace/*`、多 Server Client-MCP 以及 WebShell/SDK TypeScript 侧对齐）记录基于代码事实的清晰评估与延后结论。

## 范围边界

### 本次范围（P2-c 服务端）

| 能力                                      | 入口 / 协议帧                                                                                                                         | 底层 MA 服务 / 模式                                                                           | 宣告 / 门控                                                                                                |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 浏览器 `/acp` WS Ticket 鉴权              | `POST /api/agent/web-shell/v1/acp/ticket` + `GET /acp` WS 升级携带 `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>`            | 新增 `AcpTicketStore`（`ma_acp_ticket`），对齐 `TerminalTicketStore` + `TerminalRelayHandler` | 常驻挂载（`RuleClass.ACP_ACTOR`）                                                                          |
| `/acp` WS 上复用 `local-files` Client-MCP | 非 JSON-RPC WS 帧：`mcp_register`、`mcp_unregister`、`mcp_message` → `mcp_registered`、`mcp_unregistered`、`mcp_message`、`mcp_error` | 复用现有 `ClientFilesRelayService`（`server = "local-files"`，会话级）                        | `qwen.managed-agent.client-files.enabled=true` 时宣告 `agentCapabilities._meta.qwen.clientMcpOverWs: true` |
| 会话级 `_qwen/notify` 通知                | `/acp` 会话流上的 JSON-RPC 通知 `_qwen/notify`（`permission_resolved`、`session_closed`、`state_resync_required`、`stream_error`）    | 复用现有 `ma_public_event` + `SessionEventHub` + `serveSessionStream`                         | 会话流常驻生效                                                                                             |

### 不在本次范围及正式评估结论

1. **WebShell `ManagedAcpConversation` / `ManagedAcpClient`、`managed-local-web.ts` WS 代理以及 TypeScript SDK（`AcpWsTransport`、`AcpEventDenormalizer`）对齐**：拆分为独立的 TypeScript 后续 PR（`P2-c-web`），避免 Java 服务端与前端/SDK 的评审与 CI 相互耦合。
2. **`session/fork`**：**延后至独立的后端 + Hosted Harness 专项。** Managed Agent Server 目前没有任何会话分支或日志包克隆原语（`ma_session.parent_session_id` 仅用于子 Agent 委派，`ma_session_worktree` 仅管理 Git worktree），且 `packages/acp-bridge` 也显式对 managed 引擎会话抛出 `ManagedSessionBranchUnsupportedError`。
3. **`available_commands_update`**：**延后至 Hosted Harness 与 MA 公共投影提供斜杠命令注册表。** Hosted Harness 与 `ma_*` 表目前均无斜杠命令注册表或目录变更公共事件（`ManagedSkillCatalogService` 仅暴露技能列表，不包含 CLI 斜杠命令）。
4. **`_qwen/workspace/*`（Daemon 共 42 个方法）**：**因作用域模型根本不同而延后。** Daemon 将 `/acp` 绑定到单个本地 CLI 工作区挂载点，提供工作区级 MCP/技能/权限/子 Agent、目录信任、语音配置、OAuth 设备流、会话分组以及自动记忆异步通道（`remember`/`forget`/`dream`）。而 Managed Agent `/acp` 是多工作区端点，MCP/技能/权限为会话级、Agent 定义为租户级、目录信任由工作区 RBAC（`ma_workspace_access`）替代，且无语音、设备流、会话分组或自动记忆通道服务。
5. **通用多 Server / 工作区级 Client-MCP**（非 `local-files` 名称或省略 `sessionId`）：**延后。** `ma_client_files_binding` 约束 `UNIQUE(tenant_id, session_id)`，`ClientFilesRelayService` 固定 `SERVER_ID = "local-files"`，`HostedClientFilesSession` 每会话仅维护一个 MCP 客户端且无工作区级扇出。其他 Server 名称或省略 `sessionId` 将返回明确的 `mcp_error` 拒绝（`invalid_server_name` / `invalid_session_id`）。

## 方案与设计决策

### 1. 浏览器 `/acp` WebSocket 一次性 Ticket 鉴权

完整对齐托管 Web Terminal 的 SQL 一次性票据架构（`TerminalTicketStore` + `TerminalRelayHandshakeInterceptor` + `TerminalRelayHandler`）：

- **Schema（`V1__managed_schema.sql` 新增 `ma_acp_ticket`）**：
  - 列定义：`ticket_hash CHAR(64) NOT NULL`（唯一 SHA-256 十六进制摘要）、`tenant_id VARCHAR(36) NOT NULL`、`actor_id VARCHAR(256) NOT NULL`（与 `ma_acp_connection.actor_id` 宽度一致）、`expires_at BIGINT UNSIGNED NOT NULL`、`gmt_create BIGINT UNSIGNED NOT NULL`、自增主键 `id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY`，以及过期索引 `idx_ma_acp_ticket_expiry (expires_at)`。
  - 明文票据绝不落盘；过期时间严格使用数据库时钟（`ManagedSchemaTime.SQL_NOW`）。
- **票据存储（`AcpTicketStore`）**：
  - 30 秒 TTL，32 字节安全随机 base64url（无填充），仅存储 SHA-256 哈希。
  - 有界活跃票据配额（全局 `MAX_LIVE_TICKETS = 1024`，单租户 `MAX_LIVE_TICKETS_PER_TENANT = 256`），超限时返回 `503 acp_ticket_capacity`，签发前清理已过期记录。
  - 一次性原子消费（先 `SELECT` 不可变准入记录，再执行 `DELETE FROM ma_acp_ticket WHERE ticket_hash = ? AND expires_at > NOW`，仅当删除行数等于 `1` 时消费成功）。
- **票据签发接口（`AcpTicketController`）**：
  - `POST /api/agent/web-shell/v1/acp/ticket`，位于已认证 WebShell 平面（`RuleClass.ACP_ACTOR`，`Capability.MANAGED_ACP`）。
  - 校验已认证 actor（缺失时返回 `401 actor_required`），签发绑定 `(tenantId, actorId)` 的票据，并返回 `200`、`Cache-Control: no-store, private` 以及 `{ ticket, expiresInSeconds }`。
- **Fail-Closed 过滤器放行谓词（`PublicSurface.acpTicketUpgrade`）**：
  - `SignatureAuthFilter` 与 `TenantContextFilter` 仅在以下条件**全部**成立时对 `GET /acp` 放行：
    1. HTTP 方法为 `GET` 且规范化路径为 `/acp`。
    2. `Sec-WebSocket-Key` 头非空。
    3. `Upgrade` 头为 `websocket`（大小写不敏感）。
    4. `Connection` 头包含 `upgrade` 标记（大小写不敏感）。
    5. `Sec-WebSocket-Protocol` 包含至少一个以 `qwen-bearer.` 为前缀的协议项。
  - 普通 `GET /acp` SSE 流（无 `Sec-WebSocket-Key`）、`POST /acp`、`DELETE /acp` 以及不带 `qwen-bearer.` 的 WS 升级继续完整走 `SignatureAuthFilter` 与 `TenantContextFilter`。
- **握手与子协议协商（`ManagedAcpWebSocketHandler`）**：
  - `ManagedAcpWebSocketHandler` 实现 `SubProtocolCapable`，返回 `List.of("qwen-ws")`。浏览器携带 `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>` 升级时，服务端仅回显 `Sec-WebSocket-Protocol: qwen-ws`，绝不回显密钥票据；未携带 `Sec-WebSocket-Protocol` 的非浏览器 Header 鉴权客户端不受影响。
  - 当 `PublicSurface.acpTicketUpgrade(http)` 为真时，`AcpHandshakeInterceptor` **仅**通过消费单个合法的 `qwen-bearer.<ticket>` 完成认证（空值、超长、重复 `qwen-bearer.`、过期或已消费票据一律返回 `401 Unauthorized`，绝不回退读取 HTTP Header）。
  - 解析出的 `TenantContext` 同时写入请求属性 `TENANT_ATTRIBUTE`，确保 `afterHandshake` 在握手异常时对 Header 与 Ticket 两条路径都能正确释放 pre-init 槽位。

### 2. `/acp` WebSocket 上多路复用 `local-files` Client-MCP

通过独立协作者 `ManagedAcpClientFilesBridge` 接入 `ManagedAcpWebSocketHandler`：

- **能力宣告**：`ManagedAcpFrames.initializeResult(shellEnabled, clientMcpOverWs)` 在 `qwen.managed-agent.client-files.enabled=true` 时写入 `agentCapabilities._meta.qwen.clientMcpOverWs = true`（未启用时省略，保持现有 `initialize` 载荷不变）。
- **帧拦截**：在消息大小检查与 JSON 解析之后、JSON-RPC `validFrame` 校验之前，`ManagedAcpWebSocketHandler` 拦截不含 `"jsonrpc"` 字段且 `"type"` 为 `"mcp_register"`、`"mcp_unregister"` 或 `"mcp_message"` 的 JSON 对象帧：
  - `initialize` 完成之前：回复 `{ "type": "mcp_error", "code": "not_initialized", ... }` 且不主动关闭连接。
  - `client-files.enabled=false` 时：`mcp_register` / `mcp_unregister` 回复 `{ "type": "mcp_error", "code": "not_wired", ... }`；`mcp_message` 静默忽略。
- **会话级 `local-files` 校验与并发约束**：
  - `mcp_register` 要求 `server = "local-files"`（否则返回 `invalid_server_name`）及非空 `sessionId`（≤ 128 字符，否则返回 `invalid_session_id`），同一连接上重复注册或正在注册时返回 `already_registered`，离线队列并发派发上限为 `8`（超出返回 `too_many_inflight`）。
  - `mcp_register` 与 `mcp_unregister` 派发至 `managedAgentExecutor` 异步执行，而 `mcp_message` 在 WebSocket 读线程内联处理，避免工具发现期间的 `mcp_message` 回复被在途 `mcp_register` 阻塞造成死锁。
- **无死锁发现与稳态下行泵**：
  - `ClientFilesRelayService.register(tenant, actor, sessionId, relayConnId)` 会先落库 `ma_client_files_binding`，再同步调用 `harness.clientFilesOperation("register")`；该调用期间 Hosted Harness 会回调 `POST /internal/managed-client-files/v1/sessions/{sessionId}/mcp` 发送 MCP `initialize` 与 `tools/list`。
  - 因此在调用 `register()` 之前，`ManagedAcpClientFilesBridge` 先生成唯一连接标识（`acp-ws-<uuid>`）并启动下行虚拟线程：先轮询 `status(tenant, actor, sessionId, relayConnId)` 获取已提交且属于自己的 `generation`，随即通过 `requests(tenant, actor, sessionId, generation)` 将待处理请求以 `{ "type": "mcp_message", "id", "server": "local-files", "payload" }` 帧推送至 WebSocket。
  - 客户端回传的 `{ "type": "mcp_message", "id", "payload" }` 内联调用 `clientFiles.respond(...)`，立即唤醒 `ClientFilesRelayService` 等待者。
  - 注册返回后复查连接是否已关闭或注销（若已关闭则通过带连接标识栅栏的 `unregister` 回滚）；失败时仅回滚本次尝试令牌，避免陈旧失败误删更新的注册。
  - 下行泵检测到绑定关闭/轮换/权限吊销时，若此前已完成注册且连接仍打开，发送 `{ "type": "mcp_error", "server": "local-files", "code": "session_closed", ... }`（对齐 Daemon）后退出。
  - `mcp_unregister` 保持幂等并返回 `{ "type": "mcp_unregistered", "server" }`；WebSocket 断开清理时通过带连接标识栅栏的 `unregister` 释放当前注册。

### 3. 会话级 `_qwen/notify` 通知

- **帧构造（`ManagedAcpFrames`）**：
  - `notify(kind, data)`：`{ "jsonrpc": "2.0", "method": "_qwen/notify", "params": { "kind": kind, "data": data } }`。
  - `notifyStreamError(sessionId, error)`：`{ "jsonrpc": "2.0", "method": "_qwen/notify", "params": { "kind": "stream_error", "sessionId": sessionId, "error": error } }`。
- **带序号会话事件（携带确定性 SSE `id: seq * SESSION_STRIDE`，支持 `Last-Event-ID` 断点续传）**：
  - `action.updated` 且非空 `state != "requested"`：维持原有 `presentedActions` / `removeAnsweredAction` 清理逻辑，并发射 `_qwen/notify`（`kind = "permission_resolved"`，`data = { requestId, sessionId, state }`）。
  - `session.closed`、`session.archived`、`session.deleted`：在 `handleSessionEvent` 中发射 `_qwen/notify`（`kind = "session_closed"`，`data = { sessionId, reason }`，`reason` 分别为 `closed` / `archived` / `deleted`）。由于 `sessions.publicEvents` 已鉴权返回该批事件且 `session.deleted` 会导致后续 `getPublicSession` 返回 404，发送 `session.deleted` 帧时不重复因 `requireReadable` 中断，由下一轮循环自然关闭。
- **合成终态 / 错误通知（通过 `FrameSink.sendSynthetic` 输出无 SSE `id:` 行的 `data:` 帧，不推进 `Last-Event-ID`）**：
  - `stream.reconciled` 与 `ReplayCursorExpired`：在关闭会话流前尽力发射 `_qwen/notify`（`kind = "state_resync_required"`，`data = { sessionId, reason }`，`reason` 为 `stream_reconciled` 或 `replay_cursor_expired`）。
  - `serveSessionStream` 捕获非吊销 `ManagedAgentException` 或未预期 `RuntimeException`：尽力发射 `_qwen/notify`（`kind = "stream_error"`，5xx 使用通用安全提示，绝不泄露内部错误细节）。

## 验收标准与验证计划

1. **Ticket 鉴权与安全边界**：
   - `AcpTicketStoreTest`（H2）+ `AcpTicketStoreMySqlIT`（真实 MySQL 8.4）：仅存哈希、数据库时钟 30 s TTL、并发一次性消费（多线程仅 1 个成功）、全局及单租户配额 `503`。
   - `SignatureAuthFilterTest` 与 `TenantContextFilterTest`：携带 `qwen-bearer.<ticket>` 的 `GET /acp` WS 升级放行；普通 `GET /acp` SSE、`POST /acp`、`DELETE /acp` 与 `POST /api/agent/web-shell/v1/acp/ticket` 保持完整鉴权。
   - `ManagedAgentAcpP2cIntegrationTest`：端到端签发 → Ticket WS 升级（回显 `qwen-ws`，不回显 `qwen-bearer.*`）→ `initialize` 与 RPC 调用、重放票据返回 `401`、重复/非法 bearer 返回 `401`、原有 Header WS 路径无回归。
2. **`/acp` WS Client-MCP**：
   - 启用 `client-files.enabled=true` 的端到端 WS 测试：`initialize` 宣告 `clientMcpOverWs: true`；`mcp_register` 触发并发发现 `mcp_message` → 客户端内联应答 → `mcp_registered { server: "local-files", toolCount }` → 运行时工具调用往返 → `mcp_unregister` → `mcp_unregistered`；WS 断开自动清理；非法 Server 名、缺少 `sessionId`、初始化前发送、重复注册及禁用时 `not_wired` 均返回预期 `mcp_error`。
3. **会话级 `_qwen/notify`**：
   - HTTP SSE 与 WS 端到端测试覆盖 `permission_resolved`（含 `Last-Event-ID` 断点续传去重）、`session_closed`（`closed`/`archived`/`deleted`）、`state_resync_required`（`stream.reconciled` 与 `ReplayCursorExpired` 无 SSE `id:` 行）以及 `stream_error`（安全错误消息、无 SSE `id:` 行）。
4. **契约与门禁**：
   - `ManagedSchemaTest`、`ManagedSchemaTimeContractTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`ManagedSurfaceCaptureTest`、`SurfaceAdmissionAcceptanceTest`、OpenAPI 版本递增（`1.142.0 -> 1.143.0`）、重新生成 `packages/web-shell/client/components/managed/generated/managed-agent-api.ts`、Checkstyle、SpotBugs、Prettier 以及真实 MySQL 8.4 集成测试。
