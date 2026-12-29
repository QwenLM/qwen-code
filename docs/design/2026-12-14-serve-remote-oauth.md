# Built-in Third-Party OAuth Login for `qwen serve`

> Languages: **English** | [中文](2026-12-14-serve-remote-oauth.zh-CN.md)

## Problem Statement

Remote `qwen serve` deployments currently rely on static bearer tokens (`QWEN_SERVER_TOKEN` / `--token`, plus per-device pairing tokens) that browsers hold in `sessionStorage` and transmit in `Authorization` headers or `Sec-WebSocket-Protocol` subprotocols. For long-running remote daemons accessed from mobile or desktop browsers, static bearer tokens have three structural drawbacks:

1. **Long-lived static secret exposure**: a leaked token remains valid until daemon restart or manual rotation and carries no external MFA/Passkey gate.
2. **Script-readable browser credential**: storing a bearer token in `sessionStorage` exposes it to any same-origin script execution or malicious browser extension.
3. **No identity-backed session lifecycle**: operators want short-lived, revocable browser sessions tied to an explicit identity provider allowlist without manually copying tokens on mobile devices.

## Goals & Non-Goals

### Goals

- Support built-in third-party OAuth 2.0 login on `qwen serve` for:
  - **GitHub OAuth** (Authorization Code + PKCE S256, verified against immutable numeric user ID or optional login allowlist).
  - **Standard OIDC** (Discovery + Authorization Code + PKCE S256 + `nonce` + asymmetric JWKS ID Token signature verification, covering Google, Feishu, DingTalk, Authentik, Keycloak, Authing, etc.).
- Issue short-lived, revocable **`HttpOnly; SameSite=Lax`** browser session cookies (`__Host-qwen_session` over HTTPS, `qwen_session` for loopback HTTP development/testing) backed by SHA-256 hashed session records in the daemon.
- Preserve bearer-token authentication for CLI, SDK, and channel workers by default (`allowBearer: true`), while allowing operators to disable primary-listener bearer auth (`allowBearer: false`) when pure OAuth browser access is desired.
- Deliver an end-to-end Web Shell experience: OAuth login buttons on `StandaloneAuth`, collapsed/hidden bearer form depending on `allowBearer`, localized error handling, and an authenticated session management card (`OAuthSessionCard`) with sign-out and remote session revocation.
- Introduce **zero new third-party npm dependencies** (use Node.js built-in `fetch` and `node:crypto`).

### Non-Goals

- Proprietary non-standard consumer OAuth protocols (WeChat Open Platform, Alipay, Weibo). Operators wanting domestic QR login can connect standard OIDC providers (e.g., Feishu, DingTalk, or an OIDC broker such as Casdoor/Authing).
- Multi-tenant RBAC or per-user OS isolation. `qwen serve` remains a single-operator daemon running as one OS user; every allowlisted identity receives operator authority.
- Cross-origin credentialed CORS (`Access-Control-Allow-Credentials`). OAuth cookies are strictly same-origin to eliminate cross-site credential leakage.

## Architecture & Security Model

### 1. Configuration Surface & Operator-Only Trust Boundary

OAuth configuration lives under `serve.oauth` in operator-owned settings scopes (`user`, `system`, `system-defaults`) and can alternatively be loaded from a JSON file via `--oauth-config <path>` or `QWEN_SERVE_OAUTH_CONFIG` (CLI flag > env var > settings).

- `serve.oauth` is added to `WORKSPACE_RESTRICTED_SETTINGS` and `fast-path-settings.ts`'s `ignoredWorkspaceKeys`. A repository's `.qwen/settings.json` can never enable OAuth, point at an attacker-controlled `issuer`, or alter the identity allowlist.
- Secrets should be supplied via `clientSecretEnv` (referencing a variable in the daemon launch environment) rather than plaintext `clientSecret` on disk, though `clientSecret` is accepted for explicit JSON config files (`0600`).

#### Fail-Closed Boot Validation

When OAuth is enabled (`enabled: true`), `runQwenServe` refuses to start if any invariant fails:

1. `publicOrigin` must be a canonical origin (`scheme://host[:port]`, no path/query/hash/userinfo). Any non-loopback `publicOrigin` **must** use `https:`. Redirect URIs are always derived from `publicOrigin` — never from request `Host` or forwarded headers.
2. At least one valid provider (`github` or `oidc`) with unique slug `id`, `clientId`, and resolved `clientSecret` must be configured.
3. **Explicit authorization allowlist is mandatory** (AuthN ≠ AuthZ):
   - GitHub providers require non-empty `allowedSubjects` (immutable numeric GitHub user IDs) and/or `allowedLogins`.
   - OIDC providers require non-empty `allowedSubjects` (`sub`) and/or `allowedEmails`. Email matching **strictly requires `email_verified === true`**.
   - A provider with an empty allowlist fails boot immediately.
4. OIDC `issuer` must be `https:` (loopback `http:` is permitted only for local development/testing).
5. Session TTL bounds: `sessionTtlSeconds` (`300..2592000`, default `86400`), `sessionIdleTtlSeconds` (`300..sessionTtlSeconds`, default `28800`), `maxSessions` (`1..256`, default `32`).

### 2. Protocol & Cryptographic Verification

- **Transaction binding (Login CSRF defense)**:
  - `GET /auth/oauth/login/:providerId` creates a 256-bit random `state`, PKCE `code_verifier` (S256), and OIDC `nonce`, stored in a bounded in-memory map (max 64 entries, 10-minute TTL).
  - The daemon sets a short-lived binding cookie (`__Host-qwen_oauth_tx` on HTTPS, `qwen_oauth_tx` on loopback HTTP; `HttpOnly; SameSite=Lax; Path=/`).
  - `GET /auth/oauth/callback/:providerId` requires `state` in the query string to match the binding cookie digest, consumes the transaction once (deleting it immediately), and clears the binding cookie.
  - Optional `returnTo` is validated to be a safe same-origin relative path (`/[^/\\]...`); invalid values fall back to `/`.
- **GitHub OAuth**:
  - Exchanges `code` + `code_verifier` at `${webBaseUrl}/login/oauth/access_token`, then fetches `${apiBaseUrl}/user`.
  - Extracts immutable `String(user.id)` and `user.login`, checks allowlist, never stores the provider access token.
- **Standard OIDC**:
  - Fetches `${issuer}/.well-known/openid-configuration` (10s timeout, 1 MiB cap, verifies `discovery.issuer === normalizedIssuer`).
  - Exchanges `code` + `code_verifier` at `token_endpoint`.
  - Verifies `id_token` signature using `node:crypto` against `jwks_uri` (rejects `alg: "none"` and symmetric `HS*`, allows asymmetric `RS*`/`PS*`/`ES*`/`EdDSA`, retries JWKS fetch once on unknown `kid`).
  - Validates `iss`, `aud` (and `azp` for multi-audience tokens), `exp`/`nbf` (±60s clock skew), `nonce`, and non-empty `sub`.
  - Only consults `userinfo_endpoint` when `allowedEmails` is configured, `email_verified` is not explicitly `false`, and at least one of `email`/`email_verified` is absent from `id_token` (requiring `userinfo.sub === idToken.sub` and `email_verified === true`).

### 3. Session Storage & Cookie Lifecycle

- Each browser session receives a 256-bit random opaque cookie value. The daemon stores only its SHA-256 digest (`sessionHash`), an opaque public `id` (`sha256(token).slice(0, 16)`), identity metadata (`providerId`, `providerType`, `subject`, `displayName`), timestamps (`createdAt`, `lastSeenAt`, `expiresAt`, `idleExpiresAt`), and a sanitized User-Agent label.
- Sessions are persisted atomically (mode `0600`) to `$RUNTIME_DIR/daemon/oauth-sessions.json` (hashes only, never raw cookies) so daemon restarts preserve active phone sessions while remaining unreadable to other local users and non-reversible even if the hash file is disclosed. The file stores a fingerprint of `publicOrigin` and each provider's identity/allowlist configuration; a file whose fingerprint does not match the current configuration is ignored, so allowlist changes, provider/client changes, or another daemon sharing the runtime directory cannot reuse those sessions. Idle-touch writes are throttled (60s).
- Exceeding `maxSessions` evicts the least-recently-used session.

### 4. Route Ownership & Middleware Integration

All new routes are **process-global** and scoped exclusively to the **`primary` listener** (never exposed on `local-control` or `remote-access` secondary listeners):

| Route                                  | Auth Phase             | Scope / Ownership        | Purpose                                                                                                                                       |
| -------------------------------------- | ---------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth/oauth/config`               | Pre-auth               | Process-global (primary) | Public discovery `{ enabled, allowBearer, providers: [{ id, type, label }] }` (`Cache-Control: no-store`). No secrets or allowlists returned. |
| `GET /auth/oauth/login/:providerId`    | Pre-auth               | Process-global (primary) | Starts authorization flow, sets tx cookie, 302 to IdP.                                                                                        |
| `GET /auth/oauth/callback/:providerId` | Pre-auth               | Process-global (primary) | Validates state/tx/code/identity/allowlist, sets session cookie, 302 to `returnTo` or `/?oauth_error=<code>`.                                 |
| `GET /auth/oauth/session`              | Authenticated          | Process-global (primary) | Returns current auth method, current OAuth session summary, and active session list (without cookie secrets).                                 |
| `POST /auth/oauth/logout`              | Authenticated          | Process-global (primary) | Revokes current OAuth session (if cookie-authenticated) and clears session cookie (`204`).                                                    |
| `DELETE /auth/oauth/sessions/:id`      | Authenticated (strict) | Process-global (primary) | Revokes a specific browser session by public `id`.                                                                                            |
| `POST /auth/oauth/sessions/revoke-all` | Authenticated (strict) | Process-global (primary) | Revokes all other (or all, with `includeCurrent: true`) browser sessions.                                                                     |

#### Gate & CSRF / CSWSH Invariants

1. **`CredentialStore` & `bearerAuth` (`packages/cli/src/serve/auth.ts`)**:
   - When remote OAuth is enabled, `credentials.isOpen(primary)` is always `false`.
   - Requests carrying an `Authorization` header are evaluated strictly as bearer requests (respecting `allowBearer`); they do not silently fall back to cookies.
   - Requests without an `Authorization` header on the `primary` listener are checked via `credentials.verifyBrowserSession(req.headers.cookie, listener)`.
   - **Cookie CSRF guard**: Any cookie-authenticated non-safe method (`POST`, `PUT`, `PATCH`, `DELETE`) must carry an `Origin` matching the direct listener origin or `publicOrigin` (or `Sec-Fetch-Site: same-origin` when `Origin` is absent). Cross-origin requests (even from `--allow-origin` allowlisted origins) are rejected with `403`.
   - Valid OAuth cookie requests stamp `AUTHENTICATED_REQUEST = true`, granting full compatibility with `requestHasOperatorAuthority` and `mutationGate({ strict: true })`.
   - When `allowBearer` is `false`, the Web Shell pairing invitation and exchange routes are not mounted, so the daemon never mints device credentials that the primary listener would reject; the `/web-shell/devices` list and revoke routes remain mounted and accept OAuth cookie sessions.
2. **Same-Origin Middleware (`packages/cli/src/serve/server/self-origin.ts`)**:
   - `installRemoteSelfOriginMiddleware` accepts `credentials` and `trustedBrowserOrigin` (`publicOrigin`) so same-origin browser mutations behind a TLS-terminating proxy or direct HTTPS pass the CORS wall while preserving verified origin context for the Cookie CSRF guard.
3. **WebSocket Upgrade (`packages/cli/src/serve/acp-http/index.ts`)**:
   - Allows `Origin === publicOrigin` alongside existing loopback/allowlist/direct-primary origin checks.
   - On `primary` listener upgrades without a bearer subprotocol/header, validates the browser session cookie **only when a verified same-origin `Origin` header is present** (strict CSWSH defense).
4. **Cold-Start Bootstrap (`packages/cli/src/serve/run-qwen-serve.ts`)**:
   - `createDelegatingServeApp` treats `/auth/oauth/config`, `/auth/oauth/login/*`, and `/auth/oauth/callback/*` as pre-auth routes and shares the same OAuth session authenticator across `bootstrapApp` and `runtimeApp`.
   - During the bootstrap phase, OAuth login/callback routes mount the configured rate limiter when rate limiting is enabled, so login-initiation churn is throttled before the runtime app is ready.
   - The bootstrap pre-auth limiter stays active while `bootstrapApp` remains the fallback after a recoverable runtime startup failure; it is disposed only during terminal server shutdown, with the runtime app's limiter disposed on per-runtime teardown.

### 5. Web Shell Integration

- **`StandaloneAuth.tsx`**:
  - On same-origin targets, queries `GET /auth/oauth/config` and parses/scrubs `?oauth_error=<code>` from the URL.
  - When OAuth is enabled, displays provider sign-in buttons (`Sign in with <Label>`) as the primary action, performing a top-level navigation to `/auth/oauth/login/<id>?returnTo=...`.
  - When `allowBearer` is `true`, keeps the bearer token form available behind an explicit toggle (`Sign in with bearer token`); when `allowBearer` is `false`, hides the bearer input on the same-origin OAuth screen.
  - Localized across all 5 Web Shell languages (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).
  - Transient `/auth/oauth/config` responses (`429`/`5xx`/network errors) clear the request latch so the next gate probe can retry; definitive answers (not configured / no providers) stay latched.
- **`OAuthSessionCard.tsx` (mounted in `DaemonStatusDialog.tsx`)**:
  - Fetches `GET /auth/oauth/session`. Renders nothing when OAuth is not enabled (zero clutter for non-OAuth daemons).
  - Snapshot loads are sequenced by request generation so a slower earlier response cannot overwrite a newer post-action refresh.
  - Shows signed-in provider, account identity, active browser sessions, individual revoke, "Sign out other devices", and "Sign out" (which posts `/auth/oauth/logout` and reloads back to `StandaloneAuth`).
  - All new UI strings added across all 5 Web Shell i18n catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

## Acceptance Criteria

1. Boot fails closed when OAuth is enabled without a valid HTTPS non-loopback `publicOrigin`, without providers, without `clientSecret`, or without an identity allowlist.
2. Workspace `.qwen/settings.json` attempting to set `serve.oauth` is ignored and reported in `ignoredWorkspaceKeys`.
3. Full GitHub OAuth flow (PKCE + state + tx cookie + numeric ID allowlist) and full OIDC flow (Discovery + PKCE + nonce + RS256 JWKS verification + `sub`/`email_verified` allowlist) issue an `HttpOnly` session cookie that authenticates REST, SSE, and WebSocket upgrades without any bearer token.
4. Unauthorized subjects, unverified OIDC emails, mismatched `state`/tx cookie, replayed `code`, forged/unsigned JWTs, cross-site Cookie POSTs (CSRF), and cross-site Cookie WebSocket upgrades (CSWSH) are all rejected.
5. `allowBearer: false` rejects static bearer tokens on the primary listener while OAuth cookies continue working; `allowBearer: true` allows both cleanly.
6. Logout and remote session revocation immediately invalidate the session cookie for subsequent REST and WebSocket requests, and persisted session hashes survive daemon restart without exposing plaintext cookies.
7. Web Shell renders OAuth sign-in buttons, handles `?oauth_error=`, respects `allowBearer`, and lets signed-in users inspect sessions and sign out across all 5 locales.
8. Real isolated `qwen serve` process + local fake GitHub & OIDC JWKS providers verify the full flow end-to-end.
