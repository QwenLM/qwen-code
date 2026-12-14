# MCP OAuth Callback Superseding, Cross-Process Refresh Lock, and Runtime Silent Refresh

[English](mcp-oauth-lock-and-runtime-refresh.md) | [简体中文](mcp-oauth-lock-and-runtime-refresh.zh-CN.md)

**Status:** Implemented (2026-12-14)

## Problem Statement

Remote MCP servers authenticated with OAuth 2.1 suffer from three runtime stability failures:

1. **Superseded callback hang and fixed port 7777 collisions**: Starting a new `MCPOAuthProvider.authenticate()` closes the previous `activeCallbackServer` and clears its timeout without rejecting the previous `callbackPromise`, leaving the superseded flow permanently pending. `server.on('error')` also leaves active module references populated, and `authenticate()` awaits `openBrowserSecurely()` before awaiting `callbackPromise`, exposing an `unhandledRejection` window when superseded. In addition, the callback server is hard-coded to `OAUTH_REDIRECT_PORT` (`7777`), so a second session or any port collision fails with `EADDRINUSE`.
2. **Unsynchronized refresh races and destructive failure cleanup**: `MCPOAuthProvider.getValidToken()` has neither in-process single-flight deduplication nor a cross-process lock. Concurrent sessions refreshing a rotating `refresh_token` race against each other, and any refresh error unconditionally calls `deleteCredentials(serverName)`, wiping freshly rotated tokens saved by a peer process or valid refresh tokens during transient 5xx/network outages.
3. **No runtime 401 refresh on long-lived transports**: `createTransport()` and `createTransportWithOAuth()` attach a one-shot static `Authorization: Bearer <token>` header to `requestInit.headers` on `StreamableHTTPClientTransport` and `SSEClientTransport`. Once the access token expires or is revoked mid-session, subsequent requests fail with HTTP 401 until the user reconnects manually.

## Goals

- Settle superseded callback flows immediately with zero `unhandledRejection`, clean up all active callback references on error, and wait for the previous listening socket to close before rebinding the same port.
- Bind the callback server before Dynamic Client Registration (DCR) and fall back to an ephemeral loopback port (`port: 0`) on `EADDRINUSE` when DCR is used and no explicit `redirectUri` or pre-registered `clientId` is configured; keep the bound `redirect_uri` identical across DCR, authorization URL, and token exchange, and always close the server on intermediate failures.
- Serialize concurrent token refreshes within a process and across processes using a zero-dependency Node `fs` file lock, double-check persisted credentials after acquiring the lock, preserve credentials on transient errors, and apply compare-before-delete on non-recoverable OAuth revocation errors.
- Wire a runtime silent-refresh `AuthProvider` into HTTP and SSE MCP transports so expired or revoked access tokens refresh transparently on request or HTTP 401 without ever launching a browser.

## Scope & Boundaries

**In scope:**

- `packages/core/src/mcp/oauth-file-lock.ts`: pure Node `fs` exclusive file lock under `<Storage.getGlobalQwenDir()>/mcp-oauth-locks/`.
- `packages/core/src/mcp/oauth-provider.ts`: callback superseding & cleanup, two-phase bind + dynamic port fallback, in-process deduplication, cross-process locking, structured error classification, and compare-before-delete.
- `packages/core/src/mcp/silent-oauth-client-provider.ts`: runtime silent-refresh `AuthProvider` and `credentialsBindToConfiguredUrl`.
- `packages/core/src/tools/mcp-client.ts`: minimal transport wiring in `createTransport()` and `createTransportWithOAuth()`.

**Out of scope / follow-up:**

- Remote SSH or mobile Web Shell browser callback proxying (tracked as an independent follow-up).
- Unrelated MCP modules (`stdio` stderr handling, `roots`, `getServerInstructions()`, `mcpJson.ts`, `mcp-client-manager.ts`).

## Design Decisions & Rationale

### 1. Pure Node `fs` Cross-Process Lock (`oauth-file-lock.ts`)

- Uses `fs.open(lockPath, 'wx', 0o600)` (`O_CREAT | O_EXCL`) with JSON metadata `{ ownerId, pid, hostname, createdAt }` under `path.join(Storage.getGlobalQwenDir(), 'mcp-oauth-locks', 'refresh-<sha256(serverName).slice(0,16)>.lock')`, adding no npm dependencies.
- **Heartbeat & ownership safety**: Keeps the lock fresh with an unref'd `utimes` heartbeat (`staleMs / 3`, default `staleMs = 30_000`) and verifies both inode and `ownerId` before heartbeat updates or `unlink` on release so a displaced holder can never delete a newer holder's lock. Ownership has four answers — `owned`, `missing`, `changed`, `unknown` — and only a _positive_ mismatch retires the heartbeat: a transient `EMFILE`/`EIO`/`EACCES` on one tick must not freeze a live holder's mtime and let a contender reclaim it.
- **Race-free stale lock reclamation**: Reclaims locks past `staleMs` or left by a dead same-host PID (`ESRCH` after a 200 ms grace period) through an exclusive `.reclaim` gate that re-verifies inode, `mtimeMs`, and `ownerId` before unlinking, preventing ABA races. Fresh partially written files are never reclaimed early. The hostname and grace conjuncts are load-bearing: a PID that is dead _here_ says nothing about a foreign host, and a just-written lock gets a grace period before its PID is probed.
- **Crash-aware reclaim gate**: The gate carries `{ ownerId, pid, hostname, createdAt }` and is dropped when its owner is definitely dead on this host or when its mtime exceeds `min(staleMs, 1_000)`. It deliberately does **not** inherit the lock's 30 s TTL, which is twice a waiter's whole budget; a gate left by a killed contender would otherwise block recovery for that full TTL. Gate removal failures are logged rather than swallowed.
- **Release is retryable, not latched**: `release()` stops the heartbeat, then retries `unlink` on `EBUSY`/`EPERM`/`EACCES` (Windows indexers/antivirus) and only latches itself on success. On final failure it re-ages the file so the stale clock starts immediately instead of abandoning a live-PID lock for a full `staleMs`. Concurrent `release()` calls share one promise.
- **Bounded waiting**: Retries with capped exponential backoff (`20ms`–`150ms` + jitter) up to `waitMs` (default `15_000`) and throws `McpOAuthLockTimeoutError` (`code: 'ELOCKED'`).

### 2. Two-Phase Callback Bind, Superseding, and Dynamic Port Fallback (`oauth-provider.ts`)

- **Superseding & cleanup**: Tracks `activeCallbackServer`, `activeCallbackTimeout`, `activeCallbackReject`, and a serialized `pendingCallbackClose` promise. Starting a new flow clears all active references, synchronously rejects the previous flow, and waits for a real listening `http.Server` to finish closing before binding again (preventing same-port `EADDRINUSE` during libuv async fd close). `waitForCallback` attaches `.catch(() => {})` at creation to eliminate `unhandledRejection` during `DCR` or `openBrowserSecurely()`. `server.on('error')` clears active references via an ownership-checked `clearActiveCallback(server)`.
- **One liveness predicate**: The handle exposes `isActive()` (`!settled`), flipped by _every_ settle path — supersession, the 5-minute callback timeout, and a post-bind socket error. The authorization-URL/browser block is gated on it, so a flow already settled while DCR or metadata discovery was in flight never advertises a URL or opens a browser against a closed listener.
- **Dynamic port fallback**: Resolves the binding before DCR:
  - Explicit `config.redirectUri` on a **loopback** host (`localhost`, `*.localhost`, the whole `127.0.0.0/8` range, `::1`): listens on its exact port and pathname; never falls back on `EADDRINUSE`.
  - Explicit `config.redirectUri` on a **public** host: the documented remote/cloud deployment reverse-proxies that public path to `http://127.0.0.1:7777/oauth/callback`, so the local listener stays on `OAUTH_REDIRECT_PORT` and the public URI flows only into DCR, the authorization URL, and the token exchange. Honouring the public URI's own port would bind loopback `:443`/`:80` (`EACCES` unprivileged, or a wedged flow as root) and break that deployment.
  - No `redirectUri` and pre-registered `config.clientId`: listens on `7777`; fails with a clear `EADDRINUSE` diagnostic if occupied.
  - No `redirectUri` and no pre-registered `config.clientId` (DCR): tries `7777` first and falls back to `port: 0` on `EADDRINUSE` (RFC 8252 §7.3). The actual bound `http://localhost:<port>/oauth/callback` is carried through DCR, `buildAuthorizationUrl()`, and `exchangeCodeForToken()`.
- **Leak-free cleanup**: Wraps DCR, URL building, browser launch, and `await waitForCallback` in `try / finally { callbackServer.close(); }` so intermediate failures immediately close the listening port and clear the 5-minute timeout.

### 3. Single-Flight Refresh, Lock Double-Check, and Compare-Before-Delete (`oauth-provider.ts`)

- **In-process deduplication**: Module-level `inFlightRefreshes` map keyed by `${Storage.getMcpOAuthTokensPath()}\0${serverName}` coalesces concurrent refreshes across distinct `MCPOAuthProvider` instances. The entry carries the failure classification as well, so a coalesced caller receives the same `'transient'` / `'revoked'` answer as the initiator instead of escalating an outage to interactive re-authentication.
- **Cross-process lock & double-check**: Inside `withMcpOAuthRefreshLock(serverName, ...)`, re-reads credentials from storage; if another process already rotated and persisted a valid token (not expired and not equal to `forceRefreshIfTokenMatches`), returns it directly without hitting the token endpoint.
- **Error classification & compare-before-delete**: Parses both JSON (RFC 6749 §5.2) and `application/x-www-form-urlencoded` error payloads into `OAuthTokenRefreshError`. Only HTTP `400`/`401` with `error` in `{invalid_grant, invalid_client, unauthorized_client}` is treated as non-recoverable. Transient errors (`5xx`, network failures, timeouts, non-revocation errors) never delete credentials. On non-recoverable errors, storage is re-read and compared against the **whole generation** the attempt started from — `refreshToken` **and** `accessToken` **and** `expiresAt`. The refresh token alone is not enough: a non-rotating IdP keeps it unchanged, so a peer's freshly refreshed credential would otherwise read as "untouched" and be wiped. If the generation changed and the stored token is usable, it is preserved and returned.
- **Degrades instead of rejecting**: `getValidToken()` promises a token or `null`. Lock contention _and_ lock-infrastructure failures (`EACCES`/`EROFS`/`ENOTDIR` on the lock directory, `EMFILE`) are logged and degraded to a live re-read, then `null` — never rethrown, because the rejected promise is what `inFlightRefreshes` stores and every coalesced caller would inherit it, surfacing a raw filesystem error inside the SDK's per-request `token()`.
- **Failure classification for callers**: `GetValidTokenOptions.onRefreshFailure` reports `'transient'` versus `'revoked'` so a runtime caller can distinguish "retry later" from "re-authenticate". `GetValidTokenOptions.credentials` accepts an already-loaded snapshot so a per-request caller reads the store (on macOS, the keychain) once instead of twice; the post-lock re-read stays a live read. `GetValidTokenOptions.lock` exposes lock tuning so contention handling is testable.

### 4. Runtime Silent Refresh Provider (`silent-oauth-client-provider.ts` & `mcp-client.ts`)

- Implements `@modelcontextprotocol/client` v2's `AuthProvider` (`token()` + `onUnauthorized(ctx)`) together with `tokens()` and `redirectToAuthorization()`, intentionally omitting `clientInformation()` so v2 transports do not wrap it with `adaptOAuthProvider()` (which would bypass our file lock, URL-binding check, and persisted `tokenUrl` via SDK-internal `auth()`).
- `tokens()` enforces `credentialsBindToConfiguredUrl()` (fail-closed) before delegating to `MCPOAuthProvider.getValidToken()`.
- `onUnauthorized(ctx)` invokes `getValidToken(..., { forceRefreshIfTokenMatches: rejectedToken })` to recover from server-side revocation or clock skew and calls `onAuthRecovered()` to clear any transient `setMcpOAuthRequirement` flag set by the Streamable HTTP compatibility fetch wrapper.
- **Bounded stale-sibling absorption**: after a refresh produces the token that is current, the _first_ further 401 is absorbed without forcing another rotation (`lastRefreshedTo` + `sawUnauthorizedSinceRefresh`); a second 401 for that same token escalates to a forced refresh. Without this, an N-request burst that all used the old token costs up to N−1 redundant refreshes and rotations, because the SDK's retry overwrites the single "last issued" scalar before a sibling's delayed 401 arrives.
- **Transient outage stays retryable**: when the refresh failed transiently, the provider throws `McpOAuthRefreshUnavailableError` (`retryable`), leaves the requirement marker cleared, and preserves credentials — it does not tell the user to re-run interactive authorization against an endpoint that is merely down. A transient failure already observed by `tokens()` for the same stored token short-circuits the 401 path so one outage costs one token POST, not two.
- `redirectToAuthorization()` never launches a browser; it invokes `onAuthRequired(wwwAuthenticate)` (marking `setMcpOAuthRequirement`) and throws `McpOAuthReauthRequiredError`.
- `createTransport()` and `createTransportWithOAuth()` attach `authProvider: SilentMcpOAuthClientProvider` on both `StreamableHTTPClientTransport` and `SSEClientTransport`, strip any stale static `Authorization` header from `requestInit.headers` while preserving other custom headers and compatibility `fetch`, and keep `requestInit.redirect = 'manual'` active for `agentPluginV1` servers.

## Constraints & Risks

- **File lock location**: Derived from `Storage.getGlobalQwenDir()`; tests must isolate `QWEN_HOME` to avoid touching `~/.qwen`.
- **Rotating refresh tokens with external writers**: Compare-before-delete protects against an external writer rotating credentials during a failed refresh, while the file lock prevents races among Qwen Code processes sharing the same `QWEN_HOME`.
- **Transport 401 retry limit**: `@modelcontextprotocol/client` v2 retries a 401 once after `onUnauthorized()` resolves; if the newly refreshed token is still rejected with 401, the transport surfaces `SdkHttpError` (`401`) without looping.
- **Deliberate trade-off — one request of escalation latency**: `AuthProvider.onUnauthorized` receives no identity for the token the failing request used, so a delayed sibling 401 and a genuine rejection of the freshly refreshed token are indistinguishable at that entry point. Absorbing the first one is what removes the per-sibling rotation storm; the cost is that when the _refreshed_ token is itself revoked, that one call fails on the transport's own retry and the clear re-authentication requirement surfaces on the next call. Both behaviours are pinned by tests.
- **Public redirectUri requires a reverse proxy**: Qwen Code does not terminate TLS. A public `redirectUri` is only usable when its callback path is proxied to the local listener port, as documented in the user and developer MCP guides.

## Validation Plan & Acceptance Criteria

- **Callback superseding & error cleanup**: Two concurrent `authenticate()` calls on the same port reject the first immediately during a suspended `openBrowserSecurely()` with zero `unhandledRejection`, while the second succeeds; `server.on('error')` clears the 5-minute timeout and active state immediately.
- **Dynamic port fallback**: With port `7777` occupied, DCR `authenticate()` binds an ephemeral port and uses the identical `redirect_uri` in DCR, authorize URL, and token exchange; DCR HTTP 500 closes and releases the bound port; pre-registered `clientId` or explicit `redirectUri` refuses fallback and surfaces a clear `EADDRINUSE` error.
- **Refresh concurrency & credential safety**: In-process dual-instance and cross-process dual-OS-process `getValidToken()` against a rotating-token server trigger exactly 1 token-endpoint request; peer rotation before `invalid_grant` preserves the new credentials; HTTP 503, network failure, and non-revocation `invalid_request` preserve credentials; uncontested `invalid_grant` / `invalid_client` / `unauthorized_client` delete credentials.
- **Runtime 401 end-to-end**: Against real local Streamable HTTP and SSE MCP servers + mock OAuth token server, initial `tools/call` succeeds with `tok-1`, revoking `tok-1` transparently refreshes to `tok-2` on 401 with 0 browser launches and clears `mcpServerRequiresOAuth`; revoking `refresh_token` then spends no extra rotation on the absorbed call and escalates on the next call to `McpOAuthReauthRequiredError` with `mcpServerRequiresOAuth` marked and 0 browser launches. A 503 token endpoint instead yields a retryable error with the marker left unset and credentials intact.
- **Public reverse-proxy binding**: A public `https://…/oauth/callback` keeps the local listener on `OAUTH_REDIRECT_PORT` while the public URI appears in DCR and the authorization URL; an explicit loopback port is still honoured.
- **Guard-level mutation witnesses**: Each hardening guard above is pinned by a test that goes red when that guard alone is removed or loosened (loopback port condition, whole-generation compare, heartbeat `unknown`, release retry, gate TTL, exclusive gate election, hostname and grace conjuncts, `clearActiveCallback` ownership, `isActive`, lock-failure degradation, lock-timeout degradation, snapshot reuse, stale-sibling absorption, transient classification, full-endpoint binding, trailing-slash normalization, and the agent-plugin redirect conjunct).
- **Repository gates**: `npm run build`, `npm run typecheck`, ESLint, `scripts/tests/ts-file-size-ratchet.test.js`, diff-scoped test file size gate, and all MCP unit/E2E tests pass.
