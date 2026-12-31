# Managed ACP WebShell 宿主接线：默认自动 WebSocket、`local-files` Client-MCP over WS 及 P2-c-web 体验收尾

[English](2026-12-14-managed-acp-webshell-ws-local-files.md) | [简体中文](2026-12-14-managed-acp-webshell-ws-local-files.zh-CN.md)

**状态**：已实现（本地已通过 `@qwen-code/web-shell` 构建、全仓库 `typecheck`、`oxlint`/`eslint`、Prettier 及 WebShell 与 CLI 单元测试）
**日期**：2026-12-14
**跟踪 Issue**：[#20525](https://github.com/QwenLM/qwen-code/issues/20525)
**前置依赖**：P2-c Server（[#20233](https://github.com/QwenLM/qwen-code/pull/20233)）、P2-c-web（[#20393](https://github.com/QwenLM/qwen-code/pull/20393)）、父跟踪 Issue [#19386](https://github.com/QwenLM/qwen-code/issues/19386)

## 问题陈述

[#20393](https://github.com/QwenLM/qwen-code/pull/20393) 合入后，CLI 本地托管网关、TypeScript SDK 以及 WebShell 的 `ManagedAcpClient` / `ManagedAcpConversation` 均已支持单次票据 WebSocket 鉴权、`_qwen/notify`、增强 `session/update`、结构化问答及 `mcp_*` 帧收发钩子。但在默认用户路径上仍存在 6 个具体缺口：

1. **WebShell 宿主仍默认走 HTTP/SSE**：`ManagedAgentWebShell` 仅透传 `acpTransport` 而未设默认值，`ManagedAcpClient` 默认保持 `'http'`。挂载 `<ManagedAgentWebShell acpConversationCwd="..." />` 的浏览器宿主在未显式传参时不会尝试单次票据 `/acp` WebSocket 升级。
2. **浏览器 `local-files` Client-MCP 尚未接到 `/acp` WebSocket**：尽管 `ManagedAcpClient` 已暴露 `sendMcpFrame` / `onMcpFrame` 且服务端会宣告 `agentCapabilities._meta.qwen.clientMcpOverWs: true`，但 `ManagedAcpConversation` 既未在活跃 `/acp` WebSocket 上创建 Client-MCP 桥，也未渲染本地文件连接入口。
3. **全新会话在首条消息前隐藏附件入口**：`ManagedAcpConversation` 从 `acpCapabilities` 推导 `attachmentsEnabled`，而 `acpCapabilities` 要等 `open()` 完成后才赋值。新建空会话（`sessionId === undefined`）在发出第一条纯文本消息前看不到附件按钮。
4. **审批模式选择器丢失显示名**：`parseManagedAcpConfigState` 为模型保留了 `{ modelId, label }`，却把模式压平成原始 ID 数组（`string[]`），导致界面显示 `auto-edit` 而非服务端返回的 `Auto Edit`。
5. **附件拒绝错误文案硬编码英文**：`ManagedAcpConversation` 中的 3 条附件校验提示未走 `useI18n()`。
6. **双路径 `/managed/acp` WebSocket 注册缺少 `createServeApp` 级单测**：`managed-local-web.test.ts` 中的现有用例自建临时 HTTP 服务器并直接调用 `isManagedAcpUpgradeRequest` / `forwardManagedAcpUpgrade`，未覆盖 `packages/cli/src/serve/server.ts` 中 `createServeApp` → `mountAcpHttp` → `managedTerminalUpgrade` 的真实注册链路。

## 目标

1. 让 `ManagedAgentWebShell` 将 `acpTransport` 默认为 `'auto'`（优先单次票据 WebSocket，遇到 404/405/5xx 或握手超时自动回退 HTTP/SSE），同时保持底层 `ManagedAcpClient` 默认 `'http'` 以向后兼容低层调用方。
2. 在 `ManagedAcpConversation` 中复用现有目录授权、`LocalFilesMcpServer`、`useManagedLocalFilesBridge` 与 `LocalFilesPanel`，通过独立的无框架 `ManagedAcpClientFilesBridge` 将浏览器 `local-files` Client-MCP 接到活跃的 `/acp` WebSocket。
3. 在全新 Managed ACP 会话首条消息前探测服务端能力，同时不长期占用空闲 SQL 连接、也不与真实会话 `open()` 竞态。
4. 在 `parseManagedAcpConfigState` 中保留审批模式显示名，并在 `ManagedAcpConversation` 中渲染人类可读标签。
5. 将 `ManagedAcpConversation` 的附件拒绝提示完整接入全部 5 个 WebShell 语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）。
6. 在 `managed-local-web.test.ts` 中通过 `createServeApp` 与 `app.locals.acpHandle.attachServer(server)` 验证双路径 `/managed/acp` WebSocket 升级注册钩子。

## 范围边界

### 本次范围内

- `packages/web-shell/client/local-files/managed-acp-client-files-bridge.ts` 及单元测试。
- `packages/web-shell/client/local-files/useManagedLocalFilesBridge.ts`（支持可选自定义桥工厂、`connectionKey` 拆除触发，以及更换桥前串行等待旧桥断开）。
- `packages/web-shell/client/components/managed/ManagedAcpLocalFilesControl.tsx`（复用 `LocalFilesPanel`、`Popover` 与 `useWebShellPortalRoot()` 的紧凑弹出入口）。
- `packages/web-shell/client/components/managed/managed-acp-client.ts`（新增 `ManagedAcpModeOption`、`modeOptions`、`getActiveTransport()`、`subscribeMcpFrames()`、`probeCapabilities()`）。
- `packages/web-shell/client/components/managed/ManagedAcpConversation.tsx`（全新会话能力探测、模式显示名渲染、附件错误国际化、异步读文件期间的 `submitting` 重入保护，以及在 WS + `clientMcpOverWs` 就绪时挂载 `ManagedAcpLocalFilesControl`）。
- `packages/web-shell/client/ManagedAgentWebShell.tsx`（`acpTransport = 'auto'` 默认值）及测试。
- `packages/web-shell/client/i18n.tsx`、`i18n-zh-cn.ts`、`i18n-zh-tw.ts`、`i18n-ru-part1.ts` 与 `i18n/ar-interactive.ts`（新增 3 个 `managed.acp.attachments.*` 词条）。
- `packages/cli/src/serve/managed-local-web.test.ts`（`createServeApp` 双路径 `/managed/acp` 升级注册钩子测试）。

### 本次范围外

- REST 模式 `ManagedSessionsPage` / `ManagedLocalFilesControl` 的 HTTP+SSE 中继路径（保持不变）。
- 跟踪在 [#20526](https://github.com/QwenLM/qwen-code/issues/20526) 的后端/Harness 延后能力（`session/fork`、`available_commands_update`、`_qwen/session/agent_trace`）。
- 修改 `ManagedAcpClient` 自身默认的 `transport`（保持 `'http'` 以确保既有底层 HTTP/SSE 单测和调用方不受破坏）。

## 方案与设计决策

### 1. 宿主默认启用 `acpTransport = 'auto'`

- `ManagedAgentWebShell` 将 `acpTransport` 默认设为 `'auto'` 并传给 `ManagedAcpConversation`。
- 当服务端开放 `POST /api/agent/web-shell/v1/acp/ticket` 且接受单次票据 `/acp` WebSocket 升级时，浏览器自动建立单连接复用 WebSocket；当服务端或网关不支持票据 WS（404/405/5xx）或握手失败/超时时，`ManagedAcpClient` 自动平滑回退到 HTTP/SSE。
- 需要显式使用 HTTP/SSE 的调用方仍可传入 `acpTransport="http"`。

### 2. 浏览器 `local-files` Client-MCP over `/acp` WebSocket

- **`ManagedAcpClient` 传输通道能力**：
  - 新增 `getActiveTransport(): 'http' | 'ws' | undefined`，返回当前未中止连接的实际传输模式。
  - 新增 `subscribeMcpFrames(listener: (frame: RpcObject) => void): () => void`，内部维护订阅 `Set` 并与构造函数 `onMcpFrame` 并存，使 UI 桥组件可以自由订阅与退订而不必重建 `ManagedAcpClient`。
- **无框架 `ManagedAcpClientFilesBridge`（`packages/web-shell/client/local-files/managed-acp-client-files-bridge.ts`）**：
  - 实现与 `ManagedClientFilesBridge` 相同的最小传输接口（`onState`、`connect`、`disconnect`），使 `useManagedLocalFilesBridge` 可统一驱动两种传输，完全避免重复实现目录授权、IndexedDB 持久化、手势选目录、`isSameEntry` 重选保护与 `pagehide` 清理逻辑。
  - **注册与并发发现**：在发送 `{ type: 'mcp_register', server: 'local-files', sessionId }` **之前** 先订阅 `mcp_*` 帧；在 `connecting`（Harness 发现期 `initialize` / `tools/list`）与 `connected`（工具调用期 `tools/call`）两阶段均直接交由 `LocalFilesMcpServer.handle()` 处理 `mcp_message` 并回发 `{ type: 'mcp_message', id, server: 'local-files', payload }`（对 `handle()` 返回 `undefined` 的 JSON-RPC 通知不回包）；收到 `{ type: 'mcp_registered', server: 'local-files', toolCount }` 后转入 `connected`。
  - **有界注册超时**：若在 30 秒内（测试可注入）未收到 `mcp_registered` 或 `mcp_error`，转入 `failed`（`code: 'register_timeout'`）并尽力发送 `mcp_unregister`。
  - **错误分级**：连接建立后收到的单请求回复错误（`client_files_payload_too_large`、`client_files_invalid`、`invalid_id`、`invalid_payload`）不拆除活跃绑定（与 `ManagedAcpClientFilesBridge.java` 语义一致）；连接或绑定级错误（`session_closed`、`closed`、`not_wired`、`register_failed` 等）则拆除桥并转入 `failed`。
  - **更换目录时的有序注销（防服务端竞态）**：`ManagedAcpClientFilesBridge.java` 将 `mcp_unregister` 和 `mcp_register` 均投递到异步 `managedAgentExecutor` 执行。因此 `ManagedAcpClientFilesBridge.disconnect()` 同步发送 `mcp_unregister` 后等待 `mcp_unregistered`（或 `mcp_error`、或 2 秒有界超时；若 `sendMcpFrame` 返回 `false` 则立即完成），同时 `useManagedLocalFilesBridge` 在连接替换桥前先 `await` 旧桥 `disconnect()` 并复查 `stale()`。
- **UI 接线（`ManagedAcpLocalFilesControl.tsx` + `ManagedAcpConversation.tsx`）**：
  - `ManagedAcpConversation` 通过 React state 持有 `activeClient`（避免 render 期读 ref）、`activeTransport` 以及单调递增的 `mcpConnectionSeq`（在 WS 会话就绪时更新，在 `open()`、`onDisconnect`、`session_closed` 及会话重置时清理/递增）。
  - 当 `activeTransport === 'ws' && acpCapabilities?.clientMcpOverWs === true && opened && !closedReason` 时，在 `composerFooter` 中渲染 `<ManagedAcpLocalFilesControl>`，复用 `Popover`、`LocalFilesPanel`、`useWebShellPortalRoot()` 与 `requestToast`。
  - 将 `connectionKey={mcpConnectionSeq}` 传入 `useManagedLocalFilesBridge`，确保底层 `/acp` WebSocket 断开、重连、关闭或切换会话时立即拆除旧桥。

### 3. 全新会话能力探测

- 新增 `ManagedAcpClient.probeCapabilities(signal?: AbortSignal): Promise<ManagedAcpCapabilities>`：
  - 完全独立于 `this.connection`（使用独立 `AbortController` 与超时），绝不干扰或误删真实会话连接。
  - 在 `'http'` 与 `'auto'` 模式下：发送一次 `POST /acp` `initialize`，解析 `agentCapabilities` 后立即尽力发送 `DELETE /acp` 释放探测连接 ID，不在空输入框期间占用 SQL 连接槽（服务端 HTTP 与 WS `initialize` 共用同一 `ManagedAcpController.initializeResult()`）。
  - 在显式 `'ws'` 模式下：签发单次票据并建立短生命周期 WebSocket，完成 `initialize` 解析后以关闭码 `1000` 关闭。
- 在 `ManagedAcpConversation` 中：
  - 当端点标识（`baseUrl`、`credentials`、`cwd`、`transport`）变化时清空旧 `acpCapabilities`。
  - 当以全新会话挂载（`!props.sessionId && !props.hostSessionOnly`）且尚未获取能力时执行一次 `probeCapabilities(probeAbort.signal)`，仅在组件仍存活且未被真实会话能力覆盖时写入状态；探测失败静默忽略，不在空输入框弹出错误横幅。
  - 在 `submit()` 中增加覆盖异步 `readPromptFileText` 的 `conversation.submitting` 保护，防止读文件期间双击重复提交。

### 4. 模式显示名、附件文案国际化与双路径网关测试

- **`parseManagedAcpConfigState`**：保留 `modes: readonly string[]` 以兼容 `ApprovalSelectionController` 与既有调用方，同时新增 `modeOptions: readonly ManagedAcpModeOption[]`（`{ modeId, label }`），优先取 `configOptions` 中的 `name` 或 `modes.availableModes` 中的 `name`/`label`（缺省回退 `modeId`）。`ManagedAcpConversation` 的审批模式 `<select>` 展示 `option.label`。
- **附件错误国际化**：在现有 5 个交互语言包（`en`、`zh-CN`、`zh-TW`、`ru`、`ar`）中新增 `managed.acp.attachments.imageUnsupported`、`managed.acp.attachments.fileUnsupported` 与 `managed.acp.attachments.fileNotUtf8`（无需新增 transcript stub），并在 `ManagedAcpConversation` 中通过 `useI18n()` 读取。
- **双路径 `/managed/acp` `createServeApp` 测试**：在 `packages/cli/src/serve/managed-local-web.test.ts` 中对 `createServeApp` 创建的真实服务器调用 `app.locals.acpHandle.attachServer(server)`，验证带票据 `/managed/acp` → `/acp` WebSocket 转发、鉴权头/Cookie 剥离、拒绝无票据/带查询串/跨源升级，以及本地 Daemon `/acp` 路径隔离。

## 约束与风险

- **WS 断开不残留假连接态**：将 `ManagedAcpLocalFilesControl` 的展示与 `useManagedLocalFilesBridge` 的 `connectionKey` 绑定到活跃 WS 会话状态，确保底层 `/acp` 断连后立即重置本地文件状态，不残留绿色“已连接”指示。
- **不泄漏探测连接**：HTTP 能力探测在 `finally` 中尽力执行 `DELETE /acp`，WS 能力探测在 `finally` 中以关闭码 `1000` 关闭连接。
- **无多语言缺项或繁体用字回退**：5 个语言包同步补齐 3 个词条且 `zh-TW` 不含简体专用字，由 `i18n.test.ts` 校验。
- **大测试文件策略**：新增的 `ManagedAcpConversation` 测试独立写入同级文件 `ManagedAcpConversation.ws-and-local-files.test.tsx`，确保单个测试文件远低于 1,000 行。

## 验证计划与验收标准

1. `packages/web-shell/client/local-files/managed-acp-client-files-bridge.test.ts`：覆盖注册与发现期并发 `mcp_message` 往返、稳态 `tools/call`、通知不回包、单请求与致命 `mcp_error` 分级、注册超时、以及替换前有序 `mcp_unregister` → `mcp_unregistered`。
2. `packages/web-shell/client/local-files/useManagedLocalFilesBridge.test.tsx`：既有 HTTP+SSE 套件全绿，新增注入 `createBridge`、`connectionKey` 拆除以及替换前串行等待旧桥断开用例。
3. `packages/web-shell/client/components/managed/managed-acp-client.ws-and-extensions.test.ts` 与 `managed-acp-client.test.ts`：覆盖 `probeCapabilities`（HTTP + `DELETE` 清理、WS `1000` 关闭、abort 隔离）、`modeOptions` 标签解析、`getActiveTransport()` 与 `subscribeMcpFrames()`。
4. `packages/web-shell/client/components/managed/ManagedAcpConversation.ws-and-local-files.test.tsx` 与 `ManagedAcpConversation.test.tsx`：覆盖全新会话能力探测启用首条消息附件、审批模式显示名、中英文附件错误提示、以及 `ManagedAcpLocalFilesControl` 端到端连接/工具调用/断开/WS 断连清理。
5. `packages/web-shell/client/ManagedAgentWebShell.test.tsx`：既有 HTTP 用例显式传 `acpTransport="http"` 保持全绿，新增用例验证默认 `'auto'` 先尝试 WS 票据鉴权并在 404 时自动回退 HTTP/SSE。
6. `packages/web-shell/client/i18n.test.ts`：多语言完整度及 `zh-TW` 字形门禁通过。
7. `packages/cli/src/serve/managed-local-web.test.ts`：经由真实 `createServeApp` + `app.locals.acpHandle.attachServer(server)` 验证双路径 `/managed/acp` WebSocket 升级转发与安全拦截。
8. 根目录 `npm run build && npm run typecheck && npm run lint` 及 `prettier --check` 零报错。
