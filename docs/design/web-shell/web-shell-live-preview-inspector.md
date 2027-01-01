# Web Shell Live Preview Click-to-Inspect and Runtime Diagnostics Bridge

[English](web-shell-live-preview-inspector.md) | [简体中文](web-shell-live-preview-inspector.zh-CN.md)

- **Status**: Accepted — Phase 1 & Phase 2 implemented (tracks [#16209](https://github.com/QwenLM/qwen-code/issues/16209))
- **Prerequisites**: [Web Shell live development preview](web-shell-live-preview.md), Desktop live preview navigation allowlist ([#21395](https://github.com/QwenLM/qwen-code/issues/21395) / [#21397](https://github.com/QwenLM/qwen-code/pull/21397), merged)

## Scope and decision

The default preview uses a script-free `srcDoc` wrapper. The same-origin policy prevents the shell from reading the embedded app's DOM or console. Inspect and Console therefore opt into an isolated loopback proxy that injects a small script into the app's HTML. This works without changes to the app, a debugging browser, or privileged access from the parent page.

The bridge supports local development servers only. Console output is grouped by sanitized summary across capture rounds, and an opt-in request diagnostics control can record same-origin fetch HTTP 400–599 failures; see [preview diagnostics](../web-preview-diagnostics.md) and [request diagnostics](../web-preview-request-diagnostics.md). It does not automate browser actions or send messages on the user's behalf.

## Session lifecycle

- The daemon owns a process-wide registry behind its existing authentication gate. `POST /api/preview-bridge/sessions` accepts `targetUrl` and `hostOrigin` and returns `bridgeId`, `proxyUrl`, `proxyOrigin`, a random 128-bit `nonce`, and `expiresAt`. No workspace files or session history are needed.
- Each listener binds to `127.0.0.1:0`. The frame uses `http://localhost:<port>` to stay on a separate origin outside Desktop's privileged `127.0.0.1` pattern. Desktop registers the active preview URL before mounting the frame.
- Only Inspect or Console starts capture. Changing targets, stopping capture, refreshing or unmounting releases the old session via `DELETE /api/preview-bridge/sessions/:bridgeId`. Refresh creates a new session if capture remains enabled. An abandoned creation closes its listener.
- The daemon retains at most 16 registered bridges, evicting the least recently active one at capacity. HTTP traffic and WebSocket frames extend the 30-minute idle timeout. Revocation and daemon shutdown close sockets and in-flight upstream requests.

## Forwarding and isolation

- Accept HTTP(S) loopback targets only. Reject credentials, trailing-dot hostnames, port zero and the daemon's own port across loopback aliases. Keep the path, query and fragment on the proxy origin even when the path starts with two slashes.
- Forward HTTP and WebSocket upgrades for hot reload. Rewrite Host, Origin, Referer and matching redirects. Strip Authorization, Proxy-Authorization and Cookie upstream. Cookies are shared across ports on a host, so a previewed app cannot rely on cookie-based login across proxied reloads. Local HTTPS upstreams may use self-signed certificates.
- Request identity encoding for GET and HEAD. Inject only into uncompressed HTML up to 4 MiB, after leading head metadata and before application scripts. Stream other responses unchanged. Remove frame restrictions on the proxy response and authorize the injected script by hash in applicable CSP script directives. Use `no-store` for rewritten HTML.
- Direct mode pins the inner frame's origin with CSP. Capture mode uses the proxy URL as the iframe source so the script can talk to its parent. Both app frames use `no-referrer` and `sandbox="allow-scripts allow-same-origin allow-forms"`.

## Messages and user actions

The shell checks the sending frame, exact origin, channel, nonce and payload fields. A page can read its injected script, so even a well-formed message cannot start inspection. The toolbar sends `set-inspect-mode` when the frame reports `bridge-ready` and when the mode changes.

- Inspect highlights the hovered element. Clicking inserts the route, selector, tag, optional role and accessible name, bounds, text and HTML into the owning composer's editable draft. Shift keeps inspection active. Escape in the host or frame cancels it. Ignore picks outside inspection.
- Scrub password and hidden inputs and sensitive subtrees before extracting text (200 characters) or HTML (1,500). Omit snippets if cloning fails. Map proxy navigation back to the target for external links and accept only HTTP(S).
- Console captures warnings, errors, uncaught exceptions and unhandled rejections. Limit messages to 1,000 characters and stacks to 2,000, then group repeated events into up to 50 groups per round with counts and the latest stack, masking common credentials and URL parameters before storage. The drawer exposes round and severity filters, expandable stacks and explicit repair drafts for one group or up to 15 matching groups (12,000-character cap); drafts are fail-closed structured envelopes with fixed kind, count, stable group id and at most the first sanitized stack frame location (trimmed to 120 characters) rather than page-authored message text, are marked as untrusted data, and are never submitted automatically. A separate default-off request diagnostics control observes same-origin fetch failures over a dedicated MessagePort and reports only status, method, elapsed time and masked path depth; see the linked design docs for bounds and reset behavior.

## Verification

Automated tests cover target rejection, CSP and injection order, HTTP and HMR forwarding, cookie removal, idle eviction, concurrent capacity, cancellation, redaction, message validation, composer routing and Desktop registration with a stub. For end-to-end acceptance, use a local development app in Web Shell and Desktop. Verify direct mode creates no proxy, hot reload survives inspection, picks and errors reach only the intended draft, and stopping restores direct preview. Real Desktop registration and a live Vite reload need runtime checks beyond the unit tests.
