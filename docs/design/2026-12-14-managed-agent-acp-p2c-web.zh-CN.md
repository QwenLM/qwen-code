# Managed Agent `/acp` P2-c-web 对齐：本地网关 WS 代理、SDK 子协议鉴权与 WebShell ACP 客户端对齐

[English](2026-12-14-managed-agent-acp-p2c-web.md) | [简体中文](2026-12-14-managed-agent-acp-p2c-web.zh-CN.md)

**状态**：已实现（本地已通过工作区构建、全仓库 typecheck、Prettier/Oxlint/ESLint、CLI/SDK/WebShell 单元测试以及针对 `SIGNED` 模式 `managed-agent-server` 的真实线协议联调；全量 CI 门禁待运行）
**日期**：2026-12-14
**跟踪 Issue**：[#19386](https://github.com/QwenLM/qwen-code/issues/19386)
**前置阶段**：P0（[#19391](https://github.com/QwenLM/qwen-code/pull/19391)）、P1（[#19396](https://github.com/QwenLM/qwen-code/pull/19396)）、P1 Follow-up（[#19480](https://github.com/QwenLM/qwen-code/pull/19480)）、P2-a（[#19543](https://github.com/QwenLM/qwen-code/pull/19543)）、P2-b 与 P2-c Server（[#20208](https://github.com/QwenLM/qwen-code/pull/20208)、[#20233](https://github.com/QwenLM/qwen-code/pull/20233)）

## 问题背景

Managed Agent Server 服务端可落地的 `/acp` 协议对齐工作（P0 至 P2-c Server）已全部合入 `main`。服务端现已支持浏览器单次票据 WebSocket 鉴权（`POST /api/agent/web-shell/v1/acp/ticket` + `GET /acp` `Sec-WebSocket-Protocol: qwen-ws, qwen-bearer.<ticket>`）、基于 `/acp` WebSocket 复用的会话级 `local-files` Client-MCP、会话级 `_qwen/notify` 通知、多模态 `session/prompt`、结构化用户问答（`AskUserQuestion`）、模型/审批模式切换、`plan`/`usage_update`/工具预览 `session/update` 帧，以及 17 个 `_qwen/*` 扩展方法。

但三个 TypeScript 消费端层仍落后于服务端能力：

1. **本地托管网关（`packages/cli/src/serve/`）**：`managed-local-web.ts`、`managed-web-serve.ts` 与双路径 `server.ts` 已代理 HTTP `/acp`（或 `/managed/acp`）和 `POST /api/agent/web-shell/v1/acp/ticket`，但在 WebSocket 升级路径上仅放行 Managed Web Terminal（`.../terminal`），会直接销毁其他所有升级连接，导致浏览器经由本地网关无法建立票据鉴权的 `/acp` WebSocket 连接。
2. **TypeScript SDK（`packages/sdk-typescript/src/daemon/`）**：
   - `AcpWsTransport` 在浏览器环境下丢弃凭据（`new WebSocket(this.wsUrl)` 不带子协议），不支持按连接动态签发单次票据子协议，且忽略非 JSON-RPC 的 `mcp_*` 帧。
   - `AcpEventDenormalizer` 在 `session/update` 中会透传外层 `params.sessionId`，但在 `_qwen/notify` 同时携带外层 `params.sessionId` 与不含 `sessionId` 的 `params.data` 对象时不会向 `event.data` 补齐 `sessionId`。
3. **WebShell `/acp` 客户端与会话组件（`packages/web-shell/client/components/managed/`）**：
   - `ManagedAcpClient` 仅支持 HTTP/SSE，未保留 `initialize` 能力声明及 `session/new` / `session/load` 的 `configOptions` / `models` / `modes`，忽略 `_qwen/notify`，仅支持纯文本 `session/prompt`，缺少模型/模式/会话操作 RPC 与结构化问答回复，也未提供 `/acp` WS 票据与 Client-MCP 帧收发能力。
   - `ManagedAcpConversation` 将全部 11 个 `ChatCapabilities` 开关硬编码为 `false`，丢弃了 `plan`、`usage_update`、`config_option_update`、`current_mode_update`、工具元数据与输出预览、`user_question` 问答卡及 `_qwen/notify` 通知。

## 目标

1. **CLI 网关 fail-closed 转发 Managed `/acp` WebSocket 升级**：在独立网关（`/acp`）与双路径 `qwen serve --managed`（`/managed/acp`）中将带单次票据的 `/acp` 升级转发至上游 Java `/acp`，仅透传 WebSocket 握手头（绝不转发 Cookie、`Authorization` 或网关 HMAC 头），非票据升级在网关层直接拒绝。
2. **TypeScript SDK 补齐浏览器子协议鉴权与 MCP 帧钩子**：向后兼容地扩展 `AcpWsTransport`，增加可选子协议提供器（`getProtocols`）和可选 Client-MCP 帧钩子（`onMcpFrame` / `sendMcpFrame`）；在 `AcpEventDenormalizer` 中补齐 `_qwen/notify` 的外层 `params.sessionId` 透传。
3. **WebShell `ManagedAcpClient` 与 `ManagedAcpConversation` 消费服务端能力**：
   - 增加可选的单次票据 WebSocket 传输并支持平滑回退至 HTTP/SSE（默认保持 HTTP/SSE 兼容，不破坏现有调用方与测试预期）。
   - 消费 `_qwen/notify`（`permission_resolved`、`session_closed`、`state_resync_required`、`stream_error`）、增强版 `session/update`（工具元数据与输出预览、`plan`、`config_option_update`、`current_mode_update`、`usage_update`）及 `user_question` 结构化问答。
   - 基于服务端宣告的能力和会话状态动态构建 `SessionChatController` 子控制器与 `capabilities`（`modelSelection`、`approvalSelection`、`contextUsage`、`usageStats`、`sessionOps` 与多模态附件）。
   - 在服务端宣告 `agentCapabilities._meta.qwen.clientMcpOverWs === true` 且处于 WS 模式时，暴露 `local-files` Client-MCP 帧收发能力。

## 范围边界

### 范围内

- `packages/cli/src/serve/managed-local-web.ts`、`managed-web-serve.ts`、`server.ts` 及单元测试。
- `packages/sdk-typescript/src/daemon/AcpWsTransport.ts`、`AcpEventDenormalizer.ts`、`transports.ts`（类型导出）、`scripts/build.js`（将 `MAX_TRANSPORTS_BROWSER_BUNDLE_BYTES` 从 48 KiB 调整至 56 KiB 以覆盖自然增长及子协议/MCP 传输扩展）及单元测试。
- `packages/web-shell/client/components/managed/managed-acp-client.ts`、`ManagedAcpConversation.tsx`、`ManagedAgentWebShell.tsx`（按需透传可选 transport 参数）及单元测试。
- 针对已合入 `managed-agent-server` 的真实本地线协议互操作验证。

### 范围外

- `ManagedSessionsPage` / `useManagedLocalFilesBridge` / `ManagedClientFilesBridge`：继续保持现有稳定的 `/api/agent/web-shell/v1/client-files/*` HTTP+SSE 中继路径，确保 REST 模式托管主页风险可控且与本次改动解耦。
- 已在 [2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.zh-CN.md](2026-12-13-managed-agent-acp-p2c-ws-ticket-mcp-notify.zh-CN.md) 中评估延后的服务端/Harness 能力（`session/fork`、`available_commands_update`、单工作区 `_qwen/workspace/*`、多 server Client-MCP）。

## 设计方案与关键决策

### 1. 本地网关 `/acp` WebSocket 升级转发（`packages/cli`）

- **路径与票据前置校验（`isManagedAcpUpgradeRequest`）**：
  - `managedOnly === true` 时严格匹配 `/acp`，`managedOnly === false` 时严格匹配 `/managed/acp`（拒绝携带非空 query string，防止参数走私）。
  - 要求非空 `Sec-WebSocket-Key` 以及包含 `qwen-bearer.<non-empty>` 令牌的 `Sec-WebSocket-Protocol` 头（与 Java 控制面 `PublicSurface.acpTicketUpgrade` 保持一致）。仅带 `Authorization: Bearer ...` 而无单次票据子协议的升级请求仍在网关层直接拒绝。
- **共享转发逻辑**：
  - 提炼 `forwardManagedWebSocketUpgrade(java, req, socket, head, tracked, upstreamPath?)`（保留 `forwardManagedTerminalUpgrade` 作为薄包装以维持向后兼容）。
  - 仅透传 `sec-websocket-key`、`sec-websocket-version`、`sec-websocket-protocol`、`sec-websocket-extensions`，绝不透传 `cookie`、`authorization` 或网关 HMAC 签名头。
  - 双路径 `qwen serve --managed` 下将 `/managed/acp` 重写为上游 `/acp`，同时把 `/acp` 留给本地 Daemon。
  - 双路径 `server.ts` 复用 `acp-http/index.ts` 已有的 `managedTerminalUpgrade` 入口，自动继承 loopback-only 主监听、Host 白名单与 CSWSH `Origin` 校验。

### 2. TypeScript SDK 对齐（`packages/sdk-typescript`）

- **`AcpWsTransport` 向后兼容扩展**：
  - 保持 `constructor(wsUrl: string, token?: string, restFetch?: typeof globalThis.fetch, options?: AcpWsTransportOptions)` 签名兼容。
  - `AcpWsTransportOptions`：
    - `getProtocols?: () => readonly string[] | Promise<readonly string[]>`：每次 `connect()` 建连前调用，支持浏览器及 Node 传入 `['qwen-ws', 'qwen-bearer.<ticket>']` 或 Daemon bearer 子协议，且每次重连可签发新的单次票据。
    - `onMcpFrame?: (frame: Record<string, unknown>) => void`：接收 `type` 以 `mcp_` 开头的非 JSON-RPC 帧（`mcp_registered`、`mcp_unregistered`、`mcp_message`、`mcp_error`）。
  - 新增 `sendMcpFrame(frame: Record<string, unknown>): boolean`，允许在已初始化的活跃 WS 上发送 `mcp_register` / `mcp_unregister` / `mcp_message` 帧，而不把文件系统或 MCP Server 逻辑耦合进 SDK 传输层。
- **`AcpEventDenormalizer`**：
  - 处理 `_qwen/notify` 时，若 `params.data` 为普通对象且不含 `sessionId`，而外层 `params.sessionId` 为非空字符串，则浅拷贝 `data` 并补入 `sessionId`，确保 `filterEventsBySession` 与 `AcpWsTransport.subscribeEvents` 按会话准确隔离通知。

### 3. WebShell `ManagedAcpClient` 与 `ManagedAcpConversation`（`packages/web-shell`）

- **`ManagedAcpClient` 传输模式**：
  - `transport?: 'http' | 'ws' | 'auto'`（默认为 `'http'`，保证现有调用方与断言精确 HTTP/SSE 请求序列的测试 100% 兼容；`'ws'` 强制走票据 WS；`'auto'` 在存在 `WebSocket` 时优先尝试票据 WS，若票据接口返回 404/405/5xx 或超时，或首次 WS 握手失败/超时，则回退到 HTTP/SSE）。
  - WS 模式流程：
    1. 通过客户端的 `fetch` / `getHeaders` / `credentials` 调用 `POST <baseUrl>/api/agent/web-shell/v1/acp/ticket` 签发单次票据；
    2. 建立 `new WebSocket(wsEndpoint, ['qwen-ws', `qwen-bearer.${ticket}`])`（支持注入 `webSocketFactory` 便于单测）；
    3. 在同一复用 socket 上发送 `initialize`（`protocolVersion: 1`、`clientCapabilities: { session: { notices: {} } }`）以及 `session/load` / `session/new`，统一分发 `session/update`、`session/request_permission`、`_qwen/notify`、JSON-RPC 响应与 `mcp_*` 帧。
- **会话状态、RPC 方法与 `_qwen/notify`**：
  - 解析并保存 `initialize` 能力（`loadSession`、`promptCapabilities.image`、`promptCapabilities.embeddedContext`、`_meta.qwen.methods`、`_meta.qwen.clientMcpOverWs`）及 `session/new` / `session/load` 返回的 `configOptions` / `models` / `modes`。
  - 新增类型化方法：
    - `prompt(input: string | ManagedAcpPromptBlock[])`（支持文本、`image` 与文本 `resource` 块）；
    - `respond(id, optionId?, answers?)`（同时支持普通审批与结构化 `answers` 数组）；
    - `setModel(modelId)`（`session/set_model`，会话流）；
    - `setMode(modeId)`（`session/set_mode`，会话流）；
    - `renameSession(title)`（`_qwen/session/update_metadata`，控制流）；
    - `sessionLifecycle(action: 'close' | 'archive' | 'unarchive' | 'delete')`（`session/close` / `_qwen/sessions/*`，控制流）；
    - `getContextUsage()`（`_qwen/session/context_usage`，控制流）；
    - `sendMcpFrame(frame)` 与 `onMcpFrame` 回调（仅在活跃 WS 且服务端宣告 `clientMcpOverWs` 时可用）。
  - 将 `_qwen/notify` 转发至 `onNotify(sessionId, notify)`，覆盖 `permission_resolved`、`session_closed`、`state_resync_required`、`stream_error`。
- **`ManagedAcpConversation` UI 与能力联动**：
  - `applyUpdate`：
    - `tool_call` / `tool_call_update`：保留 `kind`、更新后的 `title`、`_meta.toolName`，并从 `content` 块提取安全文本预览写入 `ToolGroupMessage`。
    - `plan`：将 `entries` 映射为 `PlanMessage`（`role: 'plan'`、`todos`）。
  - `session/request_permission`：
    - 识别 `toolCall._meta.qwenInteractionKind === 'user_question'`，将 `qwenQuestions` 映射为 `PermissionRequest.rawInput.questions` 放入 `pendingQuestions`，使 `ChatSurface` 内置的 `AskUserQuestion` 卡片可直接渲染并通过 `respondQuestion` 提交（取消时走 `respondApproval`）。
  - `_qwen/notify`：
    - `permission_resolved`：按 `requestId`（兼容 `permission-<requestId>` 与原始 `requestId`）立即清理对应的待审批或待问答卡片；
    - `state_resync_required`：触发幂等的会话重加载（`open(conversation, id)`）；
    - `session_closed`：清空运行态与待审批项并提示状态，避免盲目重连循环；
    - `stream_error`：向用户展示安全错误信息。
  - 动态 `SessionChatController` 能力与子控制器：
    - 服务端返回可用模型时启用 `modelSelection`（调用 `client.setModel`，并响应 `config_option_update`）；
    - 服务端返回可用审批模式时启用 `approvalSelection`（调用 `client.setMode`，并响应 `config_option_update` / `current_mode_update`）；
    - 服务端宣告 `_qwen/session/context_usage` 或收到 `usage_update` 时启用 `contextUsage` / `usageStats`（只读用量展示，`compress()` 返回 rejected）；
    - 服务端宣告 `_qwen/session/update_metadata` 或生命周期方法时启用 `sessionOps`；
    - 服务端宣告 `promptCapabilities.image` 或 `embeddedContext` 时放开 `composerProps.attachmentsEnabled`。

## 验收标准与验证计划

1. **CLI 网关（`packages/cli`）**：
   - `managed-local-web.test.ts` 与 `managed-web-serve.test.ts`：验证 standalone `/acp` 与双路径 `/managed/acp` → `/acp` WS 升级透传 `Sec-WebSocket-Protocol`、剥离 `Authorization`/Cookie、拒绝无 `qwen-bearer.*` 票据或携带 query 的升级，以及关停时清理已追踪 socket。
2. **TypeScript SDK（`packages/sdk-typescript`）**：
   - `AcpWsTransport.test.ts`：验证 `getProtocols`（浏览器与 Node 下同步及异步按次签发）以及 `onMcpFrame` / `sendMcpFrame`。
   - `AcpEventDenormalizer.test.ts`：验证 `_qwen/notify` 的 `sessionId` 透传（覆盖 `permission_resolved`、`session_closed`、`state_resync_required`、`stream_error`）。
3. **WebShell（`packages/web-shell`）**：
   - `managed-acp-client.ws-and-extensions.test.ts`（配合既有 `managed-acp-client.test.ts` 保障 HTTP/SSE 回归）：验证 WS 票据签发 → WS 握手（`qwen-ws, qwen-bearer.<ticket>`）→ `initialize` → RPC → `_qwen/notify` → `mcp_*` 帧、`'auto'` 回退 HTTP/SSE（404/503/工厂异常/超时）、加载期权限重放作用域、批量生命周期错误响应、多模态 prompt、结构化问答回复、`setModel` / `setMode` 与会话操作。
   - `ManagedAcpConversation.test.tsx`：验证 `plan`、工具元数据与预览、`user_question` 渲染及提交/取消、`_qwen/notify` 处理及动态能力开关（`modelSelection`、`approvalSelection`、`contextUsage`、`sessionOps`）。
   - 既有 `ManagedAgentWebShell.test.tsx` 保持全部通过。
4. **跨包构建、类型检查与真实服务端互操作**：
   - 仓库根目录执行 `npm run build && npm run typecheck`。
   - 启动本地 `managed-agent-server` 执行真实线协议互操作检查（`POST /api/agent/web-shell/v1/acp/ticket` → `AcpWsTransport`（`getProtocols`）→ `initialize`（`clientMcpOverWs`）→ `session/new` → `_qwen/notify`）。
