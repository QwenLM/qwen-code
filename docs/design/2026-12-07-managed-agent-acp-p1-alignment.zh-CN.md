# Managed Agent ACP 与 Daemon 对齐设计（P1：传输层、错误信封、`session/permission`、用量与 WebSocket）

[English](2026-12-07-managed-agent-acp-p1-alignment.md) | [简体中文](2026-12-07-managed-agent-acp-p1-alignment.zh-CN.md)

跟踪 Issue：[QwenLM/qwen-code#19386](https://github.com/QwenLM/qwen-code/issues/19386) · 前置设计：[P0 对齐设计](2026-12-07-managed-agent-acp-p0-alignment.zh-CN.md)（#19391） · [Managed Agent ACP v1](2026-12-01-managed-agent-acp-v1.zh-CN.md)

## 1. 背景与范围

P0 阶段已补齐 Managed Agent Server `/acp` 的核心标准方法、多模态输入、增强 `session/update` 帧与结构化提问。但在与 Daemon 兼容 SDK（`packages/sdk-typescript/src/daemon/` 中的 `AcpHttpTransport` 与 `AcpWsTransport`）联调时，仍存在五类传输层与互操作缺口：

1. **REST 与 JSON-RPC 错误信封混用及 HTTP 边界差异**：此前 `POST /acp` 的大量同步校验/状态错误直接抛出 `ManagedAgentException` 并回落到 MA 的 REST `ApiExceptionHandler`（返回 `{ error: { code, message, request_id } }` 而非标准 JSON-RPC 2.0 信封）；JSON-RPC 批量数组返回 `400` 而非 `501`；缺少 `Acp-Connection-Id` 返回 `404` 而非 `400`；`503` 缺少 `Retry-After`；1 MiB 的请求体上限会早于 `ManagedInputAttachments` 拦截合法的 8 MiB 图片/文本附件。
2. **先 POST 后 GET 竞态与强依赖 `Acp-Session-Id` 请求头**：`AcpHttpTransport` 会先通过 `POST /acp` 发送请求（并在 `params.sessionId` 携带会话 ID，不设 `Acp-Session-Id` 头），收到 `202` 后再异步打开 `GET /acp`；而此前 MA 会以 `409 acp_stream_required` 或 `400` 拒绝。
3. **缺少 `session/permission` 辅助 RPC**：`AcpHttpTransport` 将 `session/request_permission` 转为带 `_meta.qwen.requestId` 的 `permission_request` 事件，并通过控制流的 `session/permission` RPC 提交审批/提问投票。
4. **缺少 `usage_update` 会话更新**：MA 已通过 `ManagedSessionDiagnosticsService` 持久化了已提交的模型上下文用量（`inputTokens`、`contextWindowSize`），但 `/acp` 尚未将其投影为 ACP `usage_update` 帧。
5. **缺少 `/acp` WebSocket 升级传输（`ws://.../acp`）**：使用 `AcpWsTransport` 的客户端无法在 `/acp` 上通过单条 WebSocket 多路复用 JSON-RPC。

### 本期范围（P1）

1. **统一 JSON-RPC 2.0 错误信封与 HTTP 边界对齐**：
   - 所有 `POST /acp` 协议、校验与状态层的同步拒绝（`400`/`403`/`404`/`409`/`410`/`413`/`429`/`501`/`503`）统一返回带关联 `id` 和 `error.data.{code, httpStatus}` 的 JSON-RPC 2.0 错误体；异步 SSE 错误帧同样附带 `error.data.httpStatus`（来自 `SignatureAuthFilter` 与 `requireActorId` 的传输层鉴权拒绝仍保持 MA 标准 `401` 契约）。
   - 对 JSON-RPC 批量数组（`[...]`）返回 HTTP `501 Not Implemented`。
   - 非 `initialize` 的 `POST /acp` 缺少 `Acp-Connection-Id` 时返回 HTTP `400`（`acp_connection_required`），未知/过期/跨 Actor 连接保持 `404`（`acp_connection_not_found`）。
   - `503` 拒绝统一附带 `Retry-After: 5`。
   - `initialize` 将 `params.protocolVersion` 视为可选（缺省默认协商为协议版本 `1`，传入非整数仍返回 `400`），与 Daemon `dispatch.ts` 及 `AcpHttpTransport`/`AcpWsTransport` 保持一致。
   - 将 `/acp` 单消息体上限从 1 MiB 提升至 10 MiB 编码后 JSON 字节数（与 Daemon 10 MiB 上限及 MA 默认 `qwen.managed-agent.auth.max-signed-body-bytes` 对齐；签名模式下由 `SignatureAuthFilter` 先行按 `max-signed-body-bytes` 校验）。
2. **基于 SQL 的 pre-attach 缓冲与可选 `Acp-Session-Id` 请求头**：
   - 允许在 `GET /acp` 控制流建立前（`control_stream_gen == 0`）接收控制类 `POST /acp`，以及在 `GET /acp` 会话流建立前（`stream_gen == 0`）接收会话类 `POST /acp` 与 `session/prompt`（仍对未知会话返回 `404`，对已终态关闭会话返回 `410 acp_stream_closed`）。由于回复与事件均持久化在 SQL（`ma_acp_control_request`、`ma_acp_session_binding`、`ma_public_event`），无需内存 pre-attach 缓冲队列即可保持跨副本无状态。
   - 会话类 `POST /acp` 请求及 `session/cancel` 通知在未传 `Acp-Session-Id` 请求头时回退读取 `params.sessionId`（两者同时存在但不一致时仍返回 `400`）。WebSocket `/acp` 无 `Acp-Session-Id` 请求头，仅从 `params.sessionId`（或审批回复对应的活跃待决 Action）解析目标会话。
3. **`session/permission` 辅助 RPC**：
   - 经由控制流路由，接受 `{ requestId, sessionId?, outcome, answers? }`（同时支持权限审批与结构化提问 Action）；`sessionId` 优先取 `params.sessionId` 或请求头，缺失时遍历当前连接处于 `TRACKING` 状态的绑定查找归属会话，复用与标准 `session/request_permission` 应答相同的决策校验与 CAS 去重逻辑。
   - 成功返回 `{}`，失败返回兼容 Daemon 的 `data.httpStatus`（`400` 参数/选项非法、`403` 会话未绑定到当前连接、`404` Action 不存在或已结束、`409` 重复/已处理）。
4. **`usage_update` 投影**：
   - 在 `turn.completed` 时尽力查询 `ManagedSessionDiagnosticsService.context(...)`；当存在与当前结束 Turn 匹配且未过期的上下文用量（`inputTokens >= 0` 且 `contextWindowSize > 0`）时，在 `seq * 100 + 0` 发出 `{ sessionUpdate: "usage_update", used, size }`，其后在 `seq * 100 + 2` 发出 Prompt 终态回复；不可用时省略该帧，终态回复的槽位不变（`seq * 100 + 1` 见[单轮用量](2026-12-24-managed-turn-usage-and-duration.zh-CN.md)）。
5. **多路复用 `/acp` WebSocket 升级（`ws://.../acp`）**：
   - 在 `/acp` 注册 Spring WebSocket 处理器，与 HTTP/SSE 共存（`@GetMapping(value = "/acp", produces = MediaType.TEXT_EVENT_STREAM_VALUE, headers = "!Sec-WebSocket-Key")`），复用既有 `TenantContextFilter` 与 `SignatureAuthFilter` 鉴权。
   - 要求首帧必须为 `initialize`（30 秒超时，握手阶段受 128 全局 / 32 单租户的 pre-initialize 额度约束），复用 SQL 控制流与会话流泵将控制回复、会话事件及审批请求串行推送到同一 WebSocket 连接，并通过协议层 `Ping` 保活及时探测断连对端；拒绝二进制帧（关闭码 `1003`）；断连时关闭 SQL 连接并停止全部本地泵。

### 非本期范围 / 延后项

- **`available_commands_update`**：待 MA 提供公开斜杠命令注册表及命令/技能变更的公开事件后再补齐，避免在会话 SSE 建连时插入非事件驱动的合成帧破坏既有流序。
- **浏览器 ticket 模式的 `/acp` WebSocket 鉴权（`Sec-WebSocket-Protocol: qwen-bearer.*`）**：SDK/CLI/网关客户端可通过标准 HTTP 头完成升级鉴权；如后续 WebShell 切换至 WS `/acp`，可复用 `TerminalTicketStore` 模式单独补齐。
- **P2（`_qwen/*` 厂商扩展与基于 WS 的 Client-MCP）**：继续在 `#19386` 跟踪。

## 2. 架构与存储变更

### 2.1 SQL Schema（`V1__managed_schema.sql`）

- 原地扩展 `ck_ma_acp_control_request_method` 允许 `'session/permission'`（18 字符，在 `VARCHAR(32)` 内），不新增表或列。

### 2.2 SSE 与 WebSocket 共享 `FrameSink`

- 在 `ManagedAcpController` 中引入包级私有最小接口 `FrameSink`（`send(long id, JsonNode frame)` 与 `keepalive()`），使 `serveControlStream` 与 `serveSessionStream` 在 HTTP+SSE 与 WebSocket 之间 100% 复用 SQL 轮询、租约续期、代际围栏、事件投影与权限吊销逻辑。
- WebSocket 侧在单连接发送锁下串行写出 `TextMessage` 并通过 `keepalive()` 发送协议层 `PingMessage`，使半开/断网连接在心跳时即触发异常并释放 SQL 连接额度；控制流写出 `session/new`、`session/load`、`session/resume` 成功结果时自动为对应 `sessionId` 启动会话流泵，且在会话泵因瞬时异常退出后，下次派发会话方法时可从 `lastEmittedId` 自动重挂。

### 2.3 基于 SQL 的 Pre-Attach 缓冲

- 控制流：`control_stream_gen == 0` 时即允许写入 `ma_acp_control_request (stream_scope = 'CONTROL')`；后续 `GET /acp` 首次附着（`control_stream_gen: 0 -> 1`）即按 `id >= 1` 顺序冲刷已排队/已完成回复。未认领连接仍受 `UNCLAIMED_TTL`（2 分钟）/ `ACTIVE_TTL`（15 分钟）与 `MAX_CONTROL_REQUESTS`（256）约束。
- 会话流：`store.requireOpenBinding` 与 `store.reservePrompt` 校验 `stream_closed_at IS NULL` 而不强制 `stream_gen > 0`；未附着前提交的 `session/prompt` 与 `SESSION` 作用域 RPC 均持久化在 SQL 中，`GET /acp`（`Acp-Session-Id`）建连后立即按序投递。首次建连前携带 `Last-Event-ID` 仍返回 `410 acp_replay_expired`。

### 2.4 `session/permission` 路由与解析

- 新增 `ManagedAcpStore.listTrackingBindings(connectionHash)` 查询当前连接满足 `stream_closed_at IS NULL AND prompt_state = 'TRACKING' AND prompt_turn_id IS NOT NULL` 的绑定（总数受 `MAX_SESSIONS = 16` 限制）。
- 当请求显式携带 `sessionId` 时校验归属当前连接（未绑定返回 `403`）；未携带时扫描活跃绑定定位持有 `actionId = requestId` 的会话（未找到返回 `404`），统一走抽取后的 `applyActionDecision(...)` 逻辑。

## 3. 风险与约束

- **WebSocket 租户与 Actor 安全**：`/acp` 已由 `PublicSurface.covers("/acp")` 覆盖，升级请求先经过 `TenantContextFilter` 与 `SignatureAuthFilter`，握手拦截器再校验非空 `actorId`（缺失返回 `401`）。
- **Spring MVC 与 WebSocket 同路径共存**：`@GetMapping("/acp")` 增加 `headers = "!Sec-WebSocket-Key"` 后，SSE 请求（包括默认携带 `Upgrade: h2c` 的 JDK `HttpClient`）继续由 `ManagedAcpController` 处理，遵循 RFC 6455 携带 `Sec-WebSocket-Key` 的 WebSocket 升级请求落到 `ManagedAcpWebSocketHandler`，同时 `SurfaceRegistryGateTest` 看到的 `GET /acp` 路由保持不变。
- **单会话缓冲区隔离与 Pre-Init 限额**：`ManagedAcpWebSocketHandler` 在升级完成后按单个 ACP 会话调用 `session.setTextMessageSizeLimit(MAX_REQUEST_BYTES + 1)`，不修改共享的 `ServerContainer` 默认值，保持 `TerminalWebSocketConfig` 的 8 MiB 文本/二进制限制不受影响，并允许刚好超出 10 MiB 的文本帧进入处理器返回 JSON-RPC `413 acp_payload_too_large`（远超缓冲上限的帧仍由容器以 `1009` 关闭）。未初始化的升级连接受内存配额限制（全局 128 / 单租户 32，超限返回 `503` + `Retry-After: 5`），初始化后即释放并转由 SQL 连接额度约束。
- **诊断容错隔离**：`usage_update` 查询吞掉非吊销异常，确保诊断不可用或并发变更不会阻断 `turn.completed` 投递。

## 4. 验证计划与验收标准

- 在 `ManagedAcpStoreTest` 中补充 pre-attach `reservePrompt`/`requireOpenBinding`（`stream_gen == 0` 放行、已关闭返回 `410 acp_stream_closed`）与 `listTrackingBindings` 单测。
- 在 `ManagedAgentAcpIntegrationTest` 中覆盖：
  - `POST /acp` 统一 JSON-RPC 2.0 错误信封（缺连接头 `400`、未知连接 `404`、并发忙 `409`、批量数组 `501`、容量满 `503` + `Retry-After`）。
  - Pre-attach 缓冲：先 `POST session/new` 再开控制流 `GET /acp`；先无 `Acp-Session-Id` 头 `POST session/prompt` 与 `session/set_mode` 再开会话流 `GET /acp`，确认完整按序投递。
  - `session/permission` 辅助 RPC：权限审批与结构化提问（含显式 `sessionId`、省略 `sessionId`、未绑定 `403`、缺失 `404`、重复提交 `409`）。
  - `usage_update`：诊断上下文匹配完成 Turn 时在终态前下发，不可用时不改变终态槽位。
  - `/acp` WebSocket 端到端链路（`initialize`、`session/new`、`session/prompt`、权限交互、`session/permission`、`session/set_mode`、`session/close`、未初始化拒绝与断连清理）。
- 执行 `ManagedSchemaTest`、`ManagedSchemaTimeContractTest`、`ManagedAcpStoreTest`、`ManagedAgentAcpIntegrationTest`、`ManagedAgentAcpMultiNodeTest`、`ManagedAgentApiContractTest`、`SurfaceRegistryGateTest`、`TerminalWebSocketConfigTest`、`checkstyle:check` 与 `spotbugs:check`。
- 真实 MySQL（`ManagedAcpStoreMySqlIT`）、Hosted Harness（`HostedAcpIT`）与全量 `mvn verify` 留待 CI 门禁执行。

## 5. SDK 线上互操作与 P1 评审跟进加固

基于 TypeScript Daemon SDK（`AcpHttpTransport` 与 `AcpWsTransport`）直连 Managed Agent `/acp` 的实测验证，并结合 `#19396` 延后的评审跟进项，进一步补齐六项契约细节：

1. **`session/new`、`session/load`、`session/resume` 允许省略 `mcpServers`**：省略或传入 `null` 时等价于 `[]`（与 Daemon `/acp` 和 `DaemonClient` 一致），非数组或非空 `mcpServers` 仍返回 `400 acp_invalid_params`。
2. **`session/list` 支持 `workspaceCwd` 过滤别名**：同时兼容标准 `params.cwd` 与 SDK `GET /workspace/:cwd/sessions` 发送的 `params.workspaceCwd`；两者同时存在且不一致时返回 `400 acp_invalid_params`。
3. **无 `Last-Event-ID` 的单读者 SSE 接管**：在未携带 `Last-Event-ID` 打开 `GET /acp`（控制流或会话流）时，通过 CAS 原子递增 `control_stream_gen` / `stream_gen` 围栏旧写者，并从持久化的 `controlLastEmittedId` / `lastEmittedId` 游标继续投递，不再因前序流 30 秒租约尚未到期而误报 `409 acp_stream_open`；与 Daemon 的 `attachConnectionStream` / `attachSessionStream` 对齐，打通 `AcpHttpTransport` 后台 `sessionReplyPump` 释放后立即发起下一次会话 RPC 或 `subscribeEvents` 接管链路。
4. **同步 `session/permission` 豁免 `CONTROL` 单挂起门禁**：`session/permission` 投票跳过 `CONTROL` 单并发 `PENDING` 拦截（仍保留重复 RPC ID 校验与 `MAX_CONTROL_REQUESTS` 上限），避免未消费的 `session/load` 等无关 `PENDING` 控制请求阻塞权限审批导致 `409 acp_busy`。
5. **WebSocket 权限/提问应答帧触发断连会话泵重挂**：`ManagedAcpController.dispatchMessage` 为会话流方法、`session/permission` 以及直接 JSON-RPC 权限/提问应答帧返回解析后的目标 `sessionId`，使 `ManagedAcpWebSocketHandler` 在会话泵瞬时退出后，收到权限/提问应答帧时也能自动重挂会话泵并继续投递后续事件与终态回复。
6. **`AcpWsTransport` 规范化处理 `session/request_permission`**：将 `permissionRequestToEvent` 抽取至 `AcpEventDenormalizer` 供 `AcpHttpTransport` 与 `AcpWsTransport` 共享，并在 `AcpWsTransport` 中为 JSON-RPC 响应分支补齐 `typeof msg['method'] !== 'string'` 保护，确保 Daemon（数字 ID）与 Managed Agent（字符串 ID）下发的 `session/request_permission` 均正确发出标准 `permission_request` 事件。
