# VS Code webview daemon proxy over `postMessage`

[English](./vscode-webview-daemon-proxy.md) | [简体中文](./vscode-webview-daemon-proxy.zh-CN.md)

## Problem

In browser-based VS Code environments (`code-server`, `openvscode-server`, GitHub Codespaces in the browser, `vscode.dev` tunnels), the companion extension host runs on the remote machine next to `qwen serve` (`127.0.0.1:<random-port>`), while the chat webview runs inside the user's remote browser.

Previously, `WebViewProvider.resolveWebviewDaemonBaseUrl()` required `vscode.env.asExternalUri()` to return a non-IPv6 loopback URL and failed closed otherwise (see [VS Code remote webview daemon URL](./vscode-remote-webview-daemon-url.md)):

- In `code-server`, `asExternalUri()` returns a relative proxy URI (`./proxy/{{port}}`) or a public HTTPS hostname, which either fails `new URL()` parsing or fails the loopback check.
- In browser Codespaces and similar hosts, `asExternalUri()` returns an HTTPS relay origin, which the loopback guard intentionally refuses.
- Relaxing the webview CSP `connect-src` to allow relay or public origins would expose the daemon bearer token carried in `webShellBootstrap` to non-loopback origins and break per-tab daemon isolation if a fixed port were shared across browser tabs.

## Goals & Non-Goals

### Goals

- Make the VS Code companion chat webview work in browser-based VS Code (`code-server`, `openvscode-server`, browser Codespaces) and in remotes whose `asExternalUri()` cannot produce a CSP-compatible loopback URL (including bracketed IPv6 literals).
- Keep the daemon loopback-only (`--hostname 127.0.0.1 --port 0`) and keep per-tab extension-host daemon isolation intact.
- Keep the webview CSP `connect-src` strictly loopback-only (`WebViewContent.ts` unchanged).
- Keep the daemon bearer token on the extension host — never send `runtime.token` to the webview in proxy mode.
- Preserve existing direct loopback paths for local desktop VS Code and desktop Remote-SSH / Dev Containers / WSL windows.

### Non-Goals

- Exposing a public `qwen.ide.daemonUrl` setting or allowing non-loopback `connect-src` origins in the webview CSP.
- Proxying raw WebSocket transports (such as standalone Web Shell's browser-local file bridge or voice WebSocket), which are not required for the VS Code companion chat surface.
- Changing the daemon's loopback Host-header allowlist (`packages/cli/src/serve/auth.ts`).

## Design

### Connection selection

`WebViewProvider.resolveWebviewDaemonConnection(baseUrl)` chooses between `direct` and `host-proxy` per `webShellReady` bootstrap:

1. If `vscode.env.uiKind === vscode.UIKind.Web`, choose `host-proxy` immediately without calling `asExternalUri()`.
2. Otherwise, if `!vscode.env.remoteName`, choose `direct` with the raw loopback `baseUrl` (local desktop VS Code, unchanged).
3. Otherwise (remote desktop window), call `vscode.env.asExternalUri(vscode.Uri.parse(baseUrl))`. If it resolves to a valid non-IPv6 loopback URL, choose `direct` (preserving the existing `probePreAuthHostGateRejection` check). If `asExternalUri()` rejects or returns a non-absolute URI, a non-loopback relay origin, or a bracketed IPv6 literal, fall back to `host-proxy`.

In `host-proxy` mode:

- `WebViewProvider` binds the webview in `WebviewDaemonProxy` to `{ baseUrl: runtime.baseUrl, token: runtime.token }`.
- `webShellBootstrap` omits `token` and sends `baseUrl: 'http://qwen-daemon.invalid'` (an RFC 2606 non-routable sentinel origin) alongside `daemonTransport: 'host-proxy'`.

### `postMessage` HTTP/SSE relay protocol

All daemon HTTP requests and SSE streams used by `@qwen-code/sdk/daemon` (`DaemonClient`, `RestSseTransport`, `RestSseMultiplexer`) and `@qwen-code/web-shell` (`DaemonWorkspaceProvider`, `DaemonAvailability`, `createDaemonRestRequest`) already go through a pluggable `fetch: typeof globalThis.fetch`.

Protocol messages (`packages/vscode-ide-companion/src/webview/daemonProxyProtocol.ts`):

- **Webview → Host**:
  - `daemonProxyRequest`: `{ requestId, method, url, headers?, body?: { encoding: 'utf8' | 'base64', data }, keepalive? }`
  - `daemonProxyAbort`: `{ requestId }`
- **Host → Webview**:
  - `daemonProxyResponse`: `{ requestId, status, statusText, headers, hasBody }` (sent immediately upon receiving response headers so SSE streams open without waiting for EOF)
  - `daemonProxyChunk`: `{ requestId, chunkBase64 }` (streamed in chunks up to 256 KiB, base64-encoded so binary payloads and UTF-8 characters split across TCP chunks survive JSON-only WebSocket bridges such as `code-server`)
  - `daemonProxyEnd`: `{ requestId }`
  - `daemonProxyError`: `{ requestId, name, message }`

### Webview and Web Shell wiring

- `@qwen-code/web-shell` adds an optional `fetch?: typeof globalThis.fetch` prop to `WebShellWithProvidersProps` and `DaemonWorkspaceProviderProps`, forwarding it to `DaemonClient`, `DaemonAvailability`, `contextValue.restFetch`, and `createDaemonWorkspaceActions` (including out-of-band subscription requests).
- `EmbeddedApp` creates a `createWebviewDaemonProxyFetch(vscode)` instance whenever `runtime.daemonTransport === 'host-proxy'` and passes its `fetch` to both its own `DaemonClient` and `<WebShellWithProviders>`. A `bootstrapGeneration` counter ensures a fresh `fetch` reference is minted on re-bootstrap even though `baseUrl` and `token` stay constant in proxy mode, while staying stable across session switches.
- Null-body HTTP statuses (`101`, `204`, `205`, `304`) and `HEAD` construct `new Response(null, ...)` to comply with the Fetch specification.
- `AbortSignal` aborts and `ReadableStream.cancel()` propagate `daemonProxyAbort` back to the extension host so aborted requests and closed SSE streams release their upstream HTTP sockets immediately.

## Security & Lifecycle Constraints

- **Token isolation**: `runtime.token` is never sent in `webShellBootstrap` in proxy mode. `WebviewDaemonProxy` strips client-supplied `Authorization`, `Host`, `Cookie`, `Origin`, `Referer`, and hop-by-hop headers, then injects `Authorization: Bearer <runtime.token>` on the host.
- **No SSRF**: `WebviewDaemonProxy.bind()` accepts only loopback targets (`isLoopbackHostname`). Every `daemonProxyRequest` URL must parse with exact origin `http://qwen-daemon.invalid` and a single-slash pathname; only `pathname + search` is re-anchored onto the bound loopback `baseUrl`. Outbound requests pass `redirect: 'manual'` so redirects cannot leave loopback or leak the bearer header.
- **No child-iframe spoofing**: `createWebviewDaemonProxyFetch` ignores any `MessageEvent` whose `event.origin` differs from the webview's own origin, blocking sandboxed MCP App (daemon loopback origin) and artifact preview (opaque origin) iframes from forging daemon responses. Comparing `event.source` with `window.parent` is not usable: VS Code's webview preload reassigns `window.parent` to the content window, so host messages never match it.
- **Bounded resources & cleanup**: Each webview binding caps concurrent in-flight requests at `128`. Re-bootstrapping (`webShellReady`), daemon exit/supersede, sidebar disposal, panel disposal, and provider disposal all unbind the webview and abort every in-flight host request and SSE stream. Requests marked `keepalive` (session detach issued during page hide) are the exception: they exist precisely because the webview is going away, so unbind lets them complete upstream within a bounded 5 s grace period, and the webview-side transport `dispose()` settles only the local promise without sending `daemonProxyAbort`.

## Risks & Trade-offs

- Proxying HTTP/SSE over `postMessage` adds JSON + base64 serialization overhead per chunk. Direct loopback remains the default for local desktop and desktop remote windows (when `asExternalUri` yields a usable loopback URL), so desktop latency is unaffected.
- WebSocket-only Web Shell features (notably voice capture WebSocket and browser-local file bridge) are not proxied by this HTTP/SSE relay; the chat panel, sessions, history, models, settings, artifacts, and subscription flows all use HTTP/SSE and work through the proxy.

## Verification

- **End-to-end protocol & SDK test** (`webviewDaemonProxy.test.ts`): connects a real `DaemonClient` → `createWebviewDaemonProxyFetch` → JSON round-trip `postMessage` bridge (`JSON.parse(JSON.stringify(...))`) → `WebviewDaemonProxy` → real loopback `node:http` server enforcing `Authorization: Bearer <secret>`. Covers `/health`, `/capabilities`, `304`/`204` null-body responses, binary upload/download, multi-chunk SSE with split multi-byte UTF-8 characters and custom headers, SSE abort socket teardown, SSRF/origin rejection, non-parent iframe spoofing rejection, and host unbind cleanup, including bounded `keepalive` teardown delivery across an actual unbind and across webview transport disposal.
- **Host selection & wiring tests** (`WebViewProvider.test.ts`): covers `UIKind.Web`, relay origins (`codespaces`), empty and relative `asExternalUri` results (`""`, `"./proxy/4101"`), bracketed IPv6 fallback, `daemonProxyRequest` forwarding, daemon-exit unbinding, and unchanged local / Remote-SSH direct paths.
- **Webview & Web Shell tests** (`EmbeddedApp.test.tsx`, `DaemonWorkspaceProvider.test.tsx`): verifies `fetch` forwarding into `WebShellWithProviders`, `DaemonClient`, `DaemonAvailability`, `restFetch`, subscription actions, and proxy refresh on re-bootstrap.
- **Live browser IDE validation**: end-to-end testing in a live `code-server` instance over HTTPS requires a browser-hosted VS Code server not present in headless CI and should be confirmed manually against a live `code-server` deployment.
