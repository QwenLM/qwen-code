# Web Shell Live Preview Click-to-Inspect and Runtime Diagnostics Bridge

[English](web-shell-live-preview-inspector.md) | [简体中文](web-shell-live-preview-inspector.zh-CN.md)

- **Status**: Accepted — Phase 1 & Phase 2 implemented (tracks [#16209](https://github.com/QwenLM/qwen-code/issues/16209))
- **Prerequisites**: [Web Shell live development preview](web-shell-live-preview.md), Desktop live preview navigation allowlist ([#21395](https://github.com/QwenLM/qwen-code/issues/21395) / [#21397](https://github.com/QwenLM/qwen-code/pull/21397), merged)

## Problem statement and current state

The **Web Preview** tab renders live development servers (such as `http://localhost:3000`) inside a cross-origin sandboxed `srcDoc` wrapper (`packages/web-shell/client/components/preview/WebPreviewPanel.tsx` and `web-preview.ts`). That isolation prevents the previewed page from accessing the Web Shell or daemon origin, but it also makes the preview display-only:

1. **No click-to-inspect bridge.** Users cannot click a UI element inside Web Preview and send its CSS selector, DOM subtree, or visual bounds directly to the active conversation composer (e.g., _"Fix the alignment on this button"_).
2. **No runtime diagnostics from the preview.** JavaScript exceptions, `console.error` output, and failed network requests inside the previewed page are invisible to the Web Shell and the agent unless the user copies them manually or switches to an external Chrome session with Browser Use / CDP.
3. **Manual external browser friction.** Relying on external browser automation or screenshots for simple UI layout tweaks adds context cost and workflow friction compared to inspecting directly inside the preview panel.

`web-shell-live-preview.md` explicitly left element annotations and runtime inspection to a follow-up increment requiring a controlled page bridge and owning-session composer routing.

## Goals

- Let users toggle **Inspect** mode in the **Web Preview** toolbar, hover to highlight elements, and click an element to attach its structured metadata (CSS selector, tag/accessible role, text snippet, bounding box, trimmed outer HTML, and current preview URL) into the owning session's composer.
- Capture runtime JS errors (`window.onerror`, `unhandledrejection`) and `console.error` / `console.warn` entries inside the previewed app in a bounded ring buffer, surface an error count badge in the preview toolbar, and let the user send selected or recent diagnostics to the agent in one click.
- Work consistently across both `qwen serve` Web Shell (regular browsers) and Qwen Code Desktop (Tauri 2 on macOS, Linux, and Windows) without bundling a separate browser engine.
- Preserve the security boundary between the previewed application and the daemon-served Web Shell.

## Non-goals

- Bundling Chromium, Electron, or Playwright into Qwen Code Desktop.
- Replacing Browser Use (`packages/browser-use`) or CDP automation for autonomous multi-step browser driving.
- Intercepting or inspecting arbitrary third-party public websites over the internet by default.
- Automatically mutating user source code or silently injecting runtime diagnostics into agent prompts without an explicit user action.

## Options considered and design decision

| Option                                                                   | Summary                                                                                                                                                                                                                                                                                                          | Pros                                                                                                                                                             | Cons                                                                                                                                                                                | Verdict                                                        |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **A. Separate-origin local preview proxy + opt-in bridge (Recommended)** | `qwen serve` runs an ephemeral loopback reverse proxy on a separate origin (reusing the `mcp-app-sandbox.ts` isolation pattern) that forwards HTTP + WebSocket/HMR to the user's local dev server and injects a lightweight inspector/diagnostics script into `text/html` responses when bridge mode is enabled. | Works identically in Web Shell and Desktop; zero extra binary weight; zero user app config; strong origin isolation from daemon; supports Vite/Next/Webpack HMR. | Local dev servers only by default (SSRF guard); HTML rewriting must handle CSP/nonce/compression cleanly; `*.localhost` DNS may need a loopback port fallback on locked-down hosts. | **Adopt for MVP**                                              |
| **B. Programmatic browser engine / CDP bridge**                          | Drive the preview through an embedded or managed browser engine over CDP / `cua-driver`.                                                                                                                                                                                                                         | No HTML rewriting; full DevTools protocol (DOM, CSS, full network).                                                                                              | Tauri 2 uses OS webviews (WKWebView / WebKitGTK / WebView2), not Chromium; shipping Chromium duplicates Desktop size and does not help browser `qwen serve`.                        | **Defer** (keep Browser Use / CDP for autonomous verification) |
| **C. Require a snippet in the user's app**                               | Ask users to add a `<script>` or Vite plugin to their project.                                                                                                                                                                                                                                                   | No proxy needed.                                                                                                                                                 | Fails zero-setup goal; breaks across frameworks and non-Vite apps.                                                                                                                  | **Reject as primary path**                                     |

**Decision:** Adopt **Option A**. Keep the existing direct iframe path untouched when the user opens a non-loopback URL or keeps Inspector mode off, and activate the separate-origin local proxy bridge when the user enables **Inspect** or **Capture Diagnostics** for a loopback development URL.

## Proposed architecture

```mermaid
flowchart LR
  User["User in WebPreviewPanel"] -->|"1. Toggle Inspect / Diagnostics"| Shell["Web Shell (http://127.0.0.1:daemonPort)"]
  Shell -->|"2. POST /api/preview-bridge/sessions (auth)"| Daemon["qwen serve daemon"]
  Daemon -->|"3. Mint isolated proxy origin + nonce"| Proxy["Ephemeral Preview Proxy (127.0.0.1:proxyPort)"]
  Shell -->|"4. Register proxy origin (Desktop only)"| Desktop["Desktop set_web_preview_origin"]
  Shell -->|"5. Mount iframe to proxy origin"| Frame["Sandboxed Preview Frame"]
  Frame <-->|"HTTP + WS/HMR"| Proxy
  Proxy <-->|"Loopback upstream"| DevServer["Local Dev Server (localhost:3000)"]
  Frame -->|"6. postMessage (origin + nonce)"| Shell
  Shell -->|"7. Insert tag/context into owning composer"| Composer["Session Composer"]
```

### 1. Daemon route ownership and lifecycle

Per repository daemon-route conventions, the new endpoints are classified as:

- **`POST /api/preview-bridge/sessions`** (authenticated, `selected-runtime` / `live-session-owner` scoped):
  - Validates the requested `targetUrl` (must be `http:` or `https:`, no credentials, and **loopback-only** by default: `localhost`, `127.0.0.1`, `[::1]`; rejects the daemon's own port across all loopback aliases).
  - Lazily starts a per-bridge ephemeral loopback HTTP/WebSocket proxy server bound strictly to `127.0.0.1:0` and addressed via `http://localhost:<proxyPort>` (avoiding `*.localhost` DNS failures on Linux/corporate setups while staying both a distinct origin from `127.0.0.1:<daemonPort>` and outside Desktop's `http://127.0.0.1:*` remote capability glob).
  - Mints a random `bridgeId`, a 128-bit `nonce`, and returns `{ bridgeId, proxyUrl, proxyOrigin, nonce, expiresAt }`.
- **`DELETE /api/preview-bridge/sessions/:bridgeId`** (authenticated, same scope):
  - Immediately revokes the bridge entry and closes any open proxied WebSocket connections for that `bridgeId`.
- **Automatic cleanup:**
  - Cap active bridges at 16 per daemon process (LRU eviction of expired/oldest idle entries).
  - Idle TTL (e.g., 30 minutes without HTTP/WS traffic or heartbeat) plus full teardown on daemon shutdown (`server.close()` + `closeAllConnections()`).

### 2. Proxy forwarding and HTML bridge injection

- **HTTP passthrough:**
  - Forwards method, path, query, safe request headers, and request body to the registered loopback `targetUrl`.
  - Strips `Origin` / `Host` mismatch hazards cleanly (`Host` rewritten to upstream host; `Origin` rewritten when matching the proxy origin so Vite/Next/Webpack dev servers accept the request).
  - Never forwards daemon `Authorization` headers or Web Shell cookies.
  - Strips `X-Frame-Options` and `frame-ancestors` only on responses served by the ephemeral loopback preview proxy (so dev servers that set `X-Frame-Options: SAMEORIGIN` can still render inside the preview panel), while setting `Origin-Agent-Cluster: ?1`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on HTML documents.
- **WebSocket / HMR passthrough:**
  - Handles HTTP `Upgrade: websocket` on the proxy server and pipes frames bidirectionally to the upstream dev server so Vite HMR, Next.js Fast Refresh, and webpack-dev-server live reload continue to work.
- **Controlled HTML injection:**
  - Only when `Content-Type` is `text/html` (decompressing gzip/br/deflate if needed, or requesting `Accept-Encoding: identity` from loopback upstream for simplicity and low CPU overhead — loopback bandwidth makes `identity` the simplest, bug-free default).
  - Injects a single `<script data-qwen-preview-bridge>` snippet right before `</head>` (or at the start of `<body>` / document end as fallback), embedding only `hostOrigin` (the exact authenticated Web Shell origin) and `nonce`.
  - If the upstream response includes a `Content-Security-Policy` header with `script-src`, appends the injected script's hash or relaxes only for that exact script nonce without stripping other directives.

### 3. Bridge `postMessage` protocol

Every message in both directions MUST include `{ channel: 'qwen-preview-bridge', nonce, type, payload }`. Both the injected script and `WebPreviewPanel` verify `event.origin` (exact match to `hostOrigin` / `proxyOrigin`), `event.source`, `channel`, and `nonce`.

- **Host -> Bridge:**
  - `set-inspect-mode`: `{ enabled: boolean }` — toggles pointer capture, hover highlight overlay, and click interception.
- **Bridge -> Host:**
  - `bridge-ready`: `{ href: string, title: string }` — confirms the bridge mounted and reports the current route.
  - `inspect-mode-changed`: `{ enabled: false }` — the page cancelled inspection (Escape inside the frame). Only the host toolbar can start inspection, so the host drops any other value.
  - `navigation-changed`: `{ href: string, title: string }` — emitted on `popstate` / `hashchange` / History API patches so the preview panel can display the current path.
  - `element-picked`:
    ```ts
    interface PickedElementPayload {
      url: string;
      selector: string; // stable CSS selector (prefer data-testid/id, fallback nth-of-type path)
      tagName: string;
      role?: string;
      accessibleName?: string;
      textPreview: string; // trimmed, <= 200 chars
      outerHtmlSnippet: string; // trimmed, <= 1500 chars, sensitive inputs masked
      bounds: { x: number; y: number; width: number; height: number };
      viewport: { width: number; height: number };
      reactComponentHint?: string; // optional best-effort dev-mode fiber name
    }
    ```
  - `diagnostic-event`:
    ```ts
    interface PreviewDiagnosticEvent {
      id: string;
      kind:
        | 'console-error'
        | 'console-warn'
        | 'runtime-error'
        | 'unhandled-rejection'
        | 'network-error';
      timestamp: number;
      message: string; // trimmed, <= 1000 chars
      stack?: string; // trimmed, <= 2000 chars
      sourceUrl?: string;
      status?: number; // for network-error (Phase 3)
    }
    ```
    - The host owns the ring buffer, capped at **50 entries** to bound memory and prompt size; the injected script forwards each diagnostic as it happens and keeps no buffer of its own, and clearing the drawer is a host-side action.
    - Password/hidden input values (`<input type="password">`, `data-sensitive`, etc.) are masked before emitting `outerHtmlSnippet`.

### 4. Web Shell UI and composer integration

- **Toolbar controls in `WebPreviewPanel.tsx`:**
  - Add an **Inspect element** toggle button (crosshair/pointer icon) next to Refresh and Desktop/Mobile viewport toggles. Enabled when the current URL is a supported loopback dev server (disabled with an explanatory tooltip for non-loopback URLs unless remote proxy opt-in is enabled).
  - Add a **Console / Errors** button with an error badge count (shown when bridge mode is active). Clicking opens a compact drawer/popover listing recent captured diagnostics with **Send to chat** and **Clear** actions.
  - Add a **Stop capture** button while bridge mode is active. Clicking it exits Inspect mode, closes the diagnostics drawer, revokes the bridge session via `DELETE /api/preview-bridge/sessions/:bridgeId`, and restores the direct `srcDoc` preview. Refresh also mints a fresh session so an idle-evicted proxy is never reloaded.
- **Routing to the owning session's composer:**
  - Pass an `onInsertPreviewContext?: (context: PreviewComposerContext) => void` callback from `App.tsx` through `ArtifactPanel.tsx` to `WebPreviewPanel.tsx`, gated on the same `workspaceContextActive && !dialogOpen && mainView === 'chat'` and `tab.workspaceCwd === workspaceCwd` guard used by `onReferenceFile` (`packages/web-shell/client/App.tsx`).
  - When the user clicks an element (or clicks **Send errors to chat**), insert a compact, removable inline composer tag/context chip (or structured markdown context block) and focus the composer so the user can immediately type _"Fix the alignment on this element"_ and send.
  - Picking an element automatically exits Inspect mode (single-shot pick by default; holding `Shift` keeps Inspect mode active for multi-element selection).

### 5. Desktop Shell compatibility

- Because `#21397` already lets `WebPreviewPanel` register its active preview iframe origin via `set_web_preview_origin(id, url)`, **no new Desktop Rust commands or capability grants are required**:
  - `WebPreviewPanel` registers `proxyOrigin` (`http://localhost:<proxyPort>`) before mounting the bridge iframe and clears it on tab unmount or when returning to direct mode.
  - When bridge mode is active, `WebPreviewPanel` mounts a direct sandboxed `<iframe src={bridge.proxyUrl} sandbox="allow-scripts allow-same-origin allow-forms" referrerpolicy="no-referrer" />` (without the script-free `srcDoc` wrapper) so `window.parent` inside the proxied document is `WebPreviewPanel` and `postMessage` origin/source checks work cleanly; when bridge mode is off, direct mode retains the existing `srcDoc` wrapper unchanged.

## Security and isolation constraints

1. **SSRF prevention:** The preview proxy accepts **loopback targets only** (`localhost`, `127.0.0.1`, `[::1]`) and explicitly refuses the daemon's own listening port across all loopback aliases (matching `parseWebPreviewUrl` and Desktop's `preview_origin_of`). Arbitrary LAN/cloud metadata IPs (`169.254.169.254`, private RFC1918 ranges) are rejected.
2. **Origin and cookie isolation:** Proxied documents are served from an ephemeral bridge origin (`http://localhost:<proxyPort>`) with `Origin-Agent-Cluster: ?1`, never from the daemon's own origin (`http://127.0.0.1:<daemonPort>`), so a previewed app cannot read Web Shell `localStorage` or call the token-authenticated daemon APIs. Cookies are scoped by host rather than port, so the bridge origin alone does not isolate them: the proxy drops the `Cookie` header entirely on both the HTTP and the WebSocket path. A previewed app therefore never sees a Web Shell session cookie, and cannot keep a login of its own across a proxied reload either.
3. **Frame sandboxing:** Both modes keep `sandbox="allow-scripts allow-same-origin allow-forms"` (no `allow-top-navigation`, no `allow-popups`) and `referrerpolicy="no-referrer"`. Direct mode stays inside the script-free `srcDoc` wrapper whose CSP pins `frame-src ${url.origin}`; bridge mode mounts `<iframe src={proxyUrl}>` directly (see §5) so `window.parent` messaging works, relying on the Web Shell page CSP (`frame-src http: https: blob:`).
4. **Authenticated bridge control:** `POST`/`DELETE /api/preview-bridge/sessions` require the existing daemon bearer token and reject unauthenticated requests. The `postMessage` bridge requires both exact `event.origin` matching and the per-bridge random `nonce`.
5. **Sensitive data scrubbing:** Mask `<input type="password">` and `<input type="hidden">` values plus any `[data-sensitive]` subtree, and truncate DOM/console payloads before they enter the composer. Both the HTML snippet and the text preview are derived from the scrubbed clone; if an element cannot be cloned and scrubbed, the snippet is omitted instead of being sent unscrubbed.

## Rollout phases

- **Phase 1 — Local Proxy + Click-to-Inspect:**
  - Daemon `preview-bridge` module (loopback HTTP + WebSocket/HMR proxy, bridge session registry, HTML script injection).
  - In-page hover highlight + element picker + `postMessage` bridge.
  - `WebPreviewPanel` Inspect toggle + owning-session composer insertion.
- **Phase 2 — Runtime Console & Error Diagnostics:**
  - Capture `console.error`, `console.warn`, `window.onerror`, and `unhandledrejection` into a 50-entry ring buffer.
  - Toolbar error badge, diagnostics popover, and one-click "Send to chat".
- **Phase 3 — Failed Network Requests & Route Display (optional follow-up):**
  - Lightweight `fetch` / `XMLHttpRequest` error capture (status >= 400 or network failure, URL + method + status only, no request/response bodies by default).
  - Live route display in the address bar synced via `navigation-changed`.

## Validation plan and acceptance criteria

### Automated tests

- **Daemon unit tests** (`packages/cli/src/serve/preview-bridge.test.ts`):
  - Rejects non-loopback URLs, cloud metadata IPs, credentials in URL, and the daemon's own port (including loopback aliases).
  - Verifies HTML injection preserves non-HTML assets (JS/CSS/JSON/images) untouched, authorizes the injected script through `script-src` and `script-src-elem`, strips `frame-ancestors`, and forwards WebSocket upgrades.
  - Verifies idle-TTL eviction (an actively used HMR bridge survives), the 16-session cap including concurrent creation, `DELETE` revocation, upstream cookie isolation, and cancellation of in-flight upstream requests.
  - Not covered yet: teardown of every remaining bridge when the daemon closes.
- **Web Shell unit tests** (`packages/web-shell/client/components/preview/`):
  - Rejects `postMessage` events with wrong `origin`, wrong `source`, or wrong `nonce`, and payloads that do not match the declared shape.
  - Verifies the Inspect toggle lifecycle (toolbar starts it, Escape in the host or in the frame cancels it, a proxied page can never start it), element pick -> composer callback routing, the 50-entry diagnostics cap, and Desktop `set_web_preview_origin` registration of the direct preview origin.
  - Not covered yet: registration of the proxy origin against a real Desktop runtime (no Tauri runtime in CI; the same effect produces both URLs).
- **Browser E2E tests** (planned, not part of this change):
  - Spin up a real local Vite/HTTP dev server with HMR and intentional runtime errors.
  - Verify clicking Inspect highlights and picks an element into the composer with accurate selector and bounds.
  - Verify runtime `console.error` / uncaught throw increments the badge and inserts into the composer on click.
  - Verify hostile redirect / cross-origin `postMessage` forgery is blocked.

### Acceptance criteria

- Users in both `qwen serve` Web Shell and Qwen Code Desktop can open `http://localhost:<port>`, click **Inspect**, select an element, and immediately prompt the agent about that element with zero external Chrome setup.
- Vite HMR continues working while the preview bridge is active.
- Leaving Inspect off incurs zero proxy overhead and preserves existing direct iframe behavior.
- All security invariants (loopback-only SSRF guard, bridge origin and cookie isolation, nonce/origin-checked `postMessage`, daemon-port rejection, the 16-bridge cap) are pinned by unit tests.

## Resolved design decisions

1. **Default mode for loopback URLs:** Lazy opt-in when the user toggles **Inspect** or **Diagnostics** — zero overhead when off, keeping existing direct iframe behavior untouched by default.
2. **Isolated proxy origin shape:** Per-bridge ephemeral loopback listener bound to `127.0.0.1:0` and addressed as `http://localhost:<proxyPort>` — works reliably across macOS, Linux, and Windows without `*.localhost` DNS issues while staying isolated from `http://127.0.0.1:<daemonPort>`.
3. **Composer payload UX:** Inserts a compact, directly editable structured context block into the owning session's composer via `editorRef.current?.insertText(...)` and focuses the composer immediately.
4. **Upstream target allowlist:** Strictly loopback targets only (`localhost`, `127.*`, `[::1]`) in Phase 1–2 to keep the SSRF boundary airtight.

## Remaining follow-up work

- Phase 3 optional follow-up: lightweight failed `fetch` / `XMLHttpRequest` capture (URL + method + status only) and explicit user-confirmed opt-in for private LAN dev servers if needed.
