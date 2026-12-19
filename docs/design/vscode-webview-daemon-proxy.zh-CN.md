# 基于 `postMessage` 的 VS Code webview daemon 代理

[English](./vscode-webview-daemon-proxy.md) | [简体中文](./vscode-webview-daemon-proxy.zh-CN.md)

## 问题

在浏览器形态的 VS Code 环境（`code-server`、`openvscode-server`、浏览器版 GitHub Codespaces、`vscode.dev` tunnel）中，companion 的扩展宿主运行在远端机器上并与 `qwen serve`（`127.0.0.1:<随机端口>`）同机，而聊天 webview 运行在用户的远端浏览器里。

此前，`WebViewProvider.resolveWebviewDaemonBaseUrl()` 要求 `vscode.env.asExternalUri()` 返回非 IPv6 的 loopback 地址，否则 fail closed（见 [VS Code 远程窗口的 webview daemon 地址](./vscode-remote-webview-daemon-url.zh-CN.md)）：

- 在 `code-server` 中，`asExternalUri()` 返回相对代理路径（`./proxy/{{port}}`）或公网 HTTPS 主机名，要么在 `new URL()` 处解析失败，要么被 loopback 校验拒绝。
- 在浏览器版 Codespaces 等宿主中，`asExternalUri()` 返回 HTTPS relay origin，同样会被 loopback 守卫有意拒绝。
- 若直接放宽 webview CSP 的 `connect-src` 以允许 relay 或公网 origin，会把 `webShellBootstrap` 携带的 daemon bearer token 暴露到非 loopback origin；而固定端口并在多个浏览器标签页间共享还会破坏每标签页独立的 daemon 隔离。

## 目标与非目标

### 目标

- 让 VS Code companion 聊天 webview 在浏览器版 VS Code（`code-server`、`openvscode-server`、浏览器版 Codespaces）以及 `asExternalUri()` 无法返回 CSP 兼容 loopback 地址的远程环境（含带方括号的 IPv6 字面量）中正常工作。
- 保持 daemon 仅绑定 loopback（`--hostname 127.0.0.1 --port 0`），并保持每标签页扩展宿主独立的 daemon 隔离。
- 保持 webview CSP 的 `connect-src` 严格仅限 loopback（不修改 `WebViewContent.ts`）。
- 将 daemon bearer token 留在扩展宿主侧——代理模式下绝不把 `runtime.token` 发给 webview。
- 保持本地桌面版 VS Code 与桌面版 Remote-SSH / Dev Containers / WSL 的直连 loopback 路径不变。

### 非目标

- 暴露公网 `qwen.ide.daemonUrl` 设置或在 webview CSP 中放行非 loopback 的 `connect-src` origin。
- 代理原始 WebSocket 传输（例如独立 Web Shell 的浏览器本地文件桥或语音 WebSocket），VS Code companion 聊天界面不依赖它们。
- 改动 daemon 的 loopback Host 请求头白名单（`packages/cli/src/serve/auth.ts`）。

## 设计

### 连接模式选择

`WebViewProvider.resolveWebviewDaemonConnection(baseUrl)` 在每次 `webShellReady` bootstrap 时选择 `direct` 或 `host-proxy`：

1. 若 `vscode.env.uiKind === vscode.UIKind.Web`，直接选择 `host-proxy`，不调用 `asExternalUri()`。
2. 否则若 `!vscode.env.remoteName`，选择 `direct` 并沿用原始 loopback `baseUrl`（本地桌面版 VS Code，行为不变）。
3. 否则（桌面远程窗口），调用 `vscode.env.asExternalUri(vscode.Uri.parse(baseUrl))`。若解析结果为合法的非 IPv6 loopback 地址，则选择 `direct`（保留既有的 `probePreAuthHostGateRejection` 检查）；若 `asExternalUri()` 抛错或返回非绝对 URI、非 loopback relay origin 或带方括号的 IPv6 字面量，则回退到 `host-proxy`。

在 `host-proxy` 模式下：

- `WebViewProvider` 在 `WebviewDaemonProxy` 中将该 webview 绑定到 `{ baseUrl: runtime.baseUrl, token: runtime.token }`。
- `webShellBootstrap` 省略 `token`，发送 `baseUrl: 'http://qwen-daemon.invalid'`（RFC 2606 不可路由哨兵 origin）以及 `daemonTransport: 'host-proxy'`。

### `postMessage` HTTP/SSE 中转协议

`@qwen-code/sdk/daemon`（`DaemonClient`、`RestSseTransport`、`RestSseMultiplexer`）与 `@qwen-code/web-shell`（`DaemonWorkspaceProvider`、`DaemonAvailability`、`createDaemonRestRequest`）发起的所有 daemon HTTP 请求与 SSE 流都已支持可插拔的 `fetch: typeof globalThis.fetch`。

协议消息定义（`packages/vscode-ide-companion/src/webview/daemonProxyProtocol.ts`）：

- **Webview → 扩展宿主**：
  - `daemonProxyRequest`：`{ requestId, method, url, headers?, body?: { encoding: 'utf8' | 'base64', data }, keepalive? }`
  - `daemonProxyAbort`：`{ requestId }`
- **扩展宿主 → Webview**：
  - `daemonProxyResponse`：`{ requestId, status, statusText, headers, hasBody }`（收到响应头即刻发送，确保 SSE 流无需等待 EOF 即可建立）
  - `daemonProxyChunk`：`{ requestId, chunkBase64 }`（单片上限 256 KiB，采用 base64 编码，保证二进制载荷及跨 TCP 分片截断的多字节 UTF-8 字符在 `code-server` 等纯 JSON WebSocket 通道上无损传输）
  - `daemonProxyEnd`：`{ requestId }`
  - `daemonProxyError`：`{ requestId, name, message }`

### Webview 与 Web Shell 接线

- `@qwen-code/web-shell` 在 `WebShellWithProvidersProps` 与 `DaemonWorkspaceProviderProps` 新增可选 `fetch?: typeof globalThis.fetch`，透传给 `DaemonClient`、`DaemonAvailability`、`contextValue.restFetch` 以及 `createDaemonWorkspaceActions`（包含独立生命周期的订阅请求）。
- `EmbeddedApp` 在 `runtime.daemonTransport === 'host-proxy'` 时创建 `createWebviewDaemonProxyFetch(vscode)`，并将该 `fetch` 同时传给自身的 `DaemonClient` 与 `<WebShellWithProviders>`。通过 `bootstrapGeneration` 计数确保代理模式下重新 bootstrap 时（尽管 `baseUrl` 和 `token` 不变）重建新的 `fetch` 实例并触发 `DaemonWorkspaceProvider` 重建客户端，同时切换会话时不重复销毁连接。
- 对空响应体状态码（`101`、`204`、`205`、`304`）与 `HEAD` 请求构造 `new Response(null, ...)`，符合 Fetch 规范。
- `AbortSignal` 取消与 `ReadableStream.cancel()` 均会向扩展宿主发送 `daemonProxyAbort`，立即中止上游请求并释放 SSE HTTP 连接。

## 安全与生命周期约束

- **Token 隔离**：代理模式下 `runtime.token` 绝不出现在 `webShellBootstrap` 中。`WebviewDaemonProxy` 会剥离客户端传入的 `Authorization`、`Host`、`Cookie`、`Origin`、`Referer` 及逐跳头，再由宿主侧注入 `Authorization: Bearer <runtime.token>`。
- **防 SSRF**：`WebviewDaemonProxy.bind()` 只接受 loopback 目标（`isLoopbackHostname`）。每条 `daemonProxyRequest` 的 URL 必须精确匹配哨兵 origin `http://qwen-daemon.invalid` 且 pathname 以单斜杠开头；宿主只提取 `pathname + search` 拼接到已绑定的 loopback `baseUrl`。出站请求强制使用 `redirect: 'manual'`，防止重定向跳离 loopback 或泄漏 bearer 头。
- **防子 iframe 伪造**：`createWebviewDaemonProxyFetch` 丢弃所有 `event.origin` 与 webview 自身 origin 不一致的 `MessageEvent`，防止沙箱化的 MCP App（daemon loopback origin）与 artifact 预览（opaque origin）iframe 伪造 daemon 响应。不能改用 `event.source` 与 `window.parent` 比较：VS Code 的 webview preload 会把 `window.parent` 重新指向内容窗口自身，宿主消息永远匹配不上。
- **资源上限与清理**：每个 webview 绑定最多允许 `128` 个并发在途请求。重新 bootstrap（`webShellReady`）、daemon 退出或被替换、侧边栏销毁、面板销毁及 provider 销毁时，均会解绑该 webview 并中止所有在途宿主请求与 SSE 流。标记为 `keepalive` 的请求（页面隐藏时发出的会话 detach）是例外：它们本就是因 webview 即将销毁才发出的，因此解绑时不会中止，而是允许其在宿主侧于 5 秒宽限上限内完成；webview 侧传输 `dispose()` 也只结算本地 promise，不发送 `daemonProxyAbort`。

## 风险与权衡

- 通过 `postMessage` 中转 HTTP/SSE 会为每个数据分片带来 JSON + base64 序列化开销。本地桌面版及可获得可用 loopback 转发地址的桌面远程窗口仍默认走直连路径，桌面端延迟不受影响。
- 仅依赖 WebSocket 的 Web Shell 特性（如语音采集 WebSocket 与浏览器本地文件桥）不在此 HTTP/SSE 代理范围内；聊天面板、会话管理、历史记录、模型切换、设置、artifact 预览和订阅流程均走 HTTP/SSE，均可经代理正常工作。

## 验证

- **端到端协议与 SDK 测试**（`webviewDaemonProxy.test.ts`）：串联真实 `DaemonClient` → `createWebviewDaemonProxyFetch` → JSON 往返 `postMessage` 桥（`JSON.parse(JSON.stringify(...))`）→ `WebviewDaemonProxy` → 强制校验 `Authorization: Bearer <secret>` 的真实 loopback `node:http` 服务。覆盖 `/health`、`/capabilities`、`304`/`204` 空响应体、二进制上传下载、含跨分片多字节 UTF-8 字符与自定义响应头的分块 SSE、SSE 取消断开服务端连接、SSRF/非法 origin 拒绝、非父 frame 伪造拒绝以及宿主解绑清理，并覆盖 `keepalive` 拆卸请求在真实解绑与 webview 传输销毁两种场景下于上限内送达。
- **宿主选择与接线测试**（`WebViewProvider.test.ts`）：覆盖 `UIKind.Web`、relay origin（`codespaces`）、空值与相对路径 `asExternalUri`（`""`、`./proxy/4101`）、带方括号 IPv6 回退、`daemonProxyRequest` 转发、daemon 退出解绑，以及本地 / Remote-SSH 直连路径保持不变。
- **Webview 与 Web Shell 测试**（`EmbeddedApp.test.tsx`、`DaemonWorkspaceProvider.test.tsx`）：验证 `fetch` 透传到 `WebShellWithProviders`、`DaemonClient`、`DaemonAvailability`、`restFetch`、订阅操作以及重新 bootstrap 时的代理重建。
- **真实浏览器 IDE 验证**：HTTPS 下的真实 `code-server` 端到端体验需要浏览器托管的 VS Code 服务环境，无头 CI 无法覆盖，需在真实 `code-server` 部署中手工确认。
