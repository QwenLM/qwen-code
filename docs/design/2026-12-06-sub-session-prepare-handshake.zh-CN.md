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
- **回滚清理**：`SessionEntry` 记录通过 `addSessionRuntimeMcpServer` 挂载的运行时 MCP 服务，在 `closeSessionImpl` 与 `killSession` 中待 `notifyAgentSessionClose` 成功后执行有界尽力移除（`sessionMcpRuntimeRemove`），既避免回滚后泄漏宿主侧 MCP 服务，也确保 `sessionClose` 被明确拒绝时不会破坏仍在运行的会话。
- **空缺所有者重连回收**：原所有者断开时记录 `lastDepartedOwnerClientId`，允许重连的原所有者（或唯一重连客户端）在 `resumeSession` 时回收空缺所有权，同时绝不从仍在线的所有者手中抢占所有权。
- **SDK 与双传输对齐**：`DaemonClient` 在 HTTP 与 ACP 传输上统一提供 `addSessionRuntimeMcpServer`、`removeSessionRuntimeMcpServer`、`enableSubSessionPrepare`、`disableSubSessionPrepare` 与 `acknowledgeSubSessionPrepare`。
