# 可选子会话首轮派发前准备握手设计

[English](2026-12-06-sub-session-prepare-handshake.md) | [简体中文](2026-12-06-sub-session-prepare-handshake.zh-CN.md)

## 背景

父会话调用 `create_sub_session` 时，守护进程会创建全新的 `childSessionId` 并立即派发首轮提示词，此时外部宿主客户端尚未得知 `childSessionId` 存在。对于需要按会话隔离注入运行时 MCP 服务（例如浏览器或桌面控制工具）的宿主而言，需要在首轮执行前提供确定性的准备窗口，同时对未显式开启的客户端保持零开销和行为不变。

## 设计方案

- **零开销按需开启**：仅当父会话的权威所有者通过 `POST /session/:id/sub-session-prepare`（或 ACP `_qwen/session/sub_session_prepare/enable`）显式注册时，才在子会话创建后、首轮派发前暂停。未注册调用方、复用跟进会话及 standalone 会话完全跳过握手。
- **握手状态机**：
  1. `createSubSessionLauncher` 创建 `childSessionId` 后调用 `subSessionPrepare.prepare(...)`。
  2. 协调器在父会话实时事件流上发布 `sub_session_prepare` 控制事件，包含 `{ sessionId, requestId, parentSessionId, childSessionId, workspaceCwd, parentWorkspaceCwd }`。
  3. 父会话所有者通过 `POST /session/:id/mcp/servers`（含 `/workspaces/:workspace/session/:id/mcp/servers` 或 ACP `_qwen/session/mcp/servers/add`）向 `childSessionId` 挂载会话级运行时 MCP 服务。HTTP 与 ACP 均校验调用方为 `childSessionId` 已注册客户端或 `parentSessionId` 权威所有者（支持跨工作区子会话）。
  4. 父会话所有者通过 `POST /session/:id/sub-session-prepare/:requestId`（或 ACP `_qwen/session/sub_session_prepare/ack`）提交 `action: 'ready'` 或 `action: 'abort'`。
  5. 收到 `ready` 后立即派发首轮；收到 `abort`、超时、客户端断开、事件流关闭、`unregister` 或工作区销毁时 fail-closed 并回滚新创建的 `childSessionId`。
- **回滚清理**：回滚关闭子会话时，`killSession` / `closeSession` 触发子进程侧 `sessionClose` -> `Config.shutdown()`，由子进程权威销毁该会话挂载的全部运行时 MCP 服务；若 `sessionClose` 被明确拒绝，则保持存活子会话及其 `Config` 不受影响。
- **空缺所有者重连回收**：原所有者断开时记录 `lastDepartedOwnerClientId`，允许重连的原所有者（或唯一重连客户端）在 `resumeSession` 时回收空缺所有权，同时绝不从仍在线的所有者手中抢占所有权。
  父会话的准备握手开关在断开后继续生效。每次新握手使用当前权威所有者并要求其事件流在线。已断开客户端的待处理握手会取消。
  daemon 为发送后续提示或完成通知而恢复会话时，其连接不占用所有权，客户端回收空缺所有权时也不把它计为观察者。
- **SDK 与双传输对齐**：`DaemonClient` 在 HTTP 与 ACP 传输上统一提供 `addSessionRuntimeMcpServer`、`removeSessionRuntimeMcpServer`、`enableSubSessionPrepare`、`disableSubSessionPrepare` 与 `acknowledgeSubSessionPrepare`。
