# Built-in DingTalk OAuth 2.0 Login for `qwen serve`

> Languages: **English** | [中文](2026-12-19-serve-remote-oauth-dingtalk.zh-CN.md)
>
> Status: Implemented — Option B shipped in #21517 (`eacfefb029c2`, 2026-12-20) and follow-up #21546 (`050559097cea`, 2026-12-21); baseline audit verified against `5e03aefe1085` (2026-12-19)
>
> Related design: [Built-in Third-Party OAuth Login for `qwen serve`](2026-12-14-serve-remote-oauth.md)

## Problem Statement

`qwen serve` already supports built-in remote browser login for `github` and standard `oidc` providers (see [2026-12-14-serve-remote-oauth.md](2026-12-14-serve-remote-oauth.md)). Although that initial design listed DingTalk among OIDC examples, DingTalk Open Platform's native web QR/OAuth 2.0 login is **not standard OIDC**:

1. It provides no `/.well-known/openid-configuration` discovery document, no `id_token` JWT, and no JWKS endpoint.
2. Public DingTalk OAuth 2.0 documentation does not support PKCE (`code_challenge` / `code_verifier`).
3. The authorization callback passes the authorization code via `authCode` (and in some flows `code`) and may signal user cancellation with `error=deny`.
4. Token exchange uses a JSON `POST` to `/v1.0/oauth2/userAccessToken` with camelCase fields (`clientId`, `clientSecret`, `code`, `grantType`) rather than `application/x-www-form-urlencoded`.
5. User profile retrieval uses `GET /v1.0/contact/users/me` authenticated via the custom header `x-acs-dingtalk-access-token` rather than `Authorization: Bearer`.
6. The returned `email` field carries no `email_verified` state, so email-based allowlisting would violate the existing `email_verified === true` invariant.

Operators deploying `qwen serve` in Alibaba/enterprise environments where DingTalk is the primary identity and mobile client therefore cannot configure native DingTalk login via `type: "oidc"` without deploying an extra OIDC broker (such as Casdoor, Authing, or IDaaS).

## Current State & Consumer Audit

Verified against `5e03aefe1085` (by file and symbol rather than line numbers):

| Area                          | File & Symbol                                                                                                                                                                                                                                                                                                      | Current Constraint                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider types                | `packages/cli/src/serve/remote-oauth/types.ts` (`RemoteOAuthProviderType`, `RemoteOAuthProviderInput`, `ResolvedRemoteOAuthProvider`)                                                                                                                                                                              | Restricted to `'github' \| 'oidc'`.                                                                                                                            |
| Config validation             | `packages/cli/src/serve/remote-oauth/config.ts` (`resolveProvider`)                                                                                                                                                                                                                                                | Rejects any `type` other than `'github'` or `'oidc'`.                                                                                                          |
| Upstream protocol client      | `packages/cli/src/serve/remote-oauth/providers.ts` (`RemoteOAuthProviderClient.buildAuthorizationUrl`, `RemoteOAuthProviderClient.exchangeCodeAndVerify`)                                                                                                                                                          | Dispatches only `'github'` and `'oidc'`; both emit PKCE `code_challenge`.                                                                                      |
| Routes & config fingerprint   | `packages/cli/src/serve/remote-oauth/routes.ts` (`computeOAuthConfigFingerprint`, `registerRemoteOAuthPreAuthRoutes`)                                                                                                                                                                                              | Fingerprint handles only `'github'` vs `'oidc'`; callback reads only `req.query['code']` and maps only `error === 'access_denied'`.                            |
| Session persistence           | `packages/cli/src/serve/remote-oauth/session-store.ts` (`RemoteOAuthSessionStore.#loadFromDisk`)                                                                                                                                                                                                                   | Hardcodes `entry.providerType !== 'github' && entry.providerType !== 'oidc'`, silently dropping persisted sessions of any new provider type on daemon restart. |
| Module exports                | `packages/cli/src/serve/remote-oauth/index.ts`                                                                                                                                                                                                                                                                     | Exports only GitHub default base URLs and GitHub/OIDC resolved types.                                                                                          |
| Web Shell login gate          | `packages/web-shell/client/components/StandaloneAuth.tsx` (`PublicOAuthProvider`, `/auth/oauth/config` filter)                                                                                                                                                                                                     | Hardcodes `p.type === 'github' \|\| p.type === 'oidc'`, silently hiding login buttons for any new provider type.                                               |
| Web Shell 401 re-login banner | `packages/web-shell/client/components/DaemonConnectionBanner.tsx` (`BannerOAuthProvider`, `/auth/oauth/config` filter)                                                                                                                                                                                             | Hardcodes `'github' \|\| 'oidc'`, falling back to the bearer prompt when a DingTalk session expires or is revoked.                                             |
| Web Shell session card        | `packages/web-shell/client/components/OAuthSessionCard.tsx` (`OAuthSessionItem.providerType`)                                                                                                                                                                                                                      | Narrows `providerType` to `'github' \| 'oidc'`.                                                                                                                |
| Schema, CLI help & docs       | `packages/settings/src/config/serve-oauth-settings-schema.ts`, `packages/vscode-ide-companion/schemas/settings.schema.json`, `packages/cli/src/commands/serve.ts`, `packages/cli/src/serve/types.ts`, `docs/users/qwen-serve-security*.md`, `docs/users/qwen-serve-config*.md`, `docs/users/qwen-serve-remote*.md` | Describe built-in remote OAuth as GitHub / OIDC only.                                                                                                          |

## Goals & Non-Goals

### Goals

- Add native `type: "dingtalk"` support to `qwen serve` remote OAuth using DingTalk Open Platform OAuth 2.0 (`https://login.dingtalk.com/oauth2/auth`, `POST https://api.dingtalk.com/v1.0/oauth2/userAccessToken`, `GET https://api.dingtalk.com/v1.0/contact/users/me`).
- Preserve every existing remote OAuth security invariant: operator-only config scope, fail-closed boot validation, mandatory explicit user allowlist (`allowedSubjects` matched against immutable `unionId`), `HttpOnly; SameSite=Lax` session cookies, state + tx cookie CSRF binding, same-origin mutation CSRF and WS CSWSH checks, active WS/SSE disconnect on revocation, outbound proxy support, and zero new npm dependencies.
- Support optional organization pinning via `allowedCorpIds` (strict AND constraint on top of `allowedSubjects`) and optional login-page hint `corpId`.
- Unblock Web Shell UI (`StandaloneAuth`, `DaemonConnectionBanner`, `OAuthSessionCard`) by consolidating duplicated provider parsing so DingTalk (and future backend providers) render and re-authenticate cleanly without per-component allowlist drift.
- Leave clean, minimal extension seams (`isRemoteOAuthProviderType`, `extractCallbackCode`, `mapCallbackError`) that future non-OIDC providers (such as WeCom, WeChat Open Platform, Alipay, or Weibo) can reuse without introducing speculative abstractions.

### Non-Goals

- Implementing WeChat, Alipay, Weibo, or proprietary internal SSO (e.g., BUC) in this change; those remain separate follow-up designs if approved.
- Allowing organization-wide access via `allowedCorpIds` alone without an explicit `allowedSubjects` list. `qwen serve` remains a single-operator daemon where every authorized identity receives full host operator authority.
- Email-, phone-, or nickname-based allowlisting for DingTalk (`allowedEmails` / `allowedLogins` are explicitly rejected for `type: "dingtalk"`).
- DingTalk in-app JSAPI silent auto-login (`dd.runtime.permission.requestAuthCode`) or DingTalk channel bot integration (`packages/channels/dingtalk`).
- Enabling remote OAuth on the `managed-local` fused front door, `local-control`, or `remote-access` listeners.

## Proposed Design

### 1. Configuration Schema & Fail-Closed Validation

Extend `RemoteOAuthProviderType` in `packages/cli/src/serve/remote-oauth/types.ts`:

```ts
export const REMOTE_OAUTH_PROVIDER_TYPES = [
  'github',
  'oidc',
  'dingtalk',
] as const;

export type RemoteOAuthProviderType =
  (typeof REMOTE_OAUTH_PROVIDER_TYPES)[number];
```

Add `isRemoteOAuthProviderType(value: unknown): value is RemoteOAuthProviderType` and share it between `config.ts` and `session-store.ts` (`#loadFromDisk`) so persisted session validation cannot drift from config parsing.

Add `ResolvedDingTalkOAuthProvider` and optional input fields on `RemoteOAuthProviderInput`:

```json
{
  "enabled": true,
  "publicOrigin": "https://daemon.example.com",
  "allowBearer": true,
  "providers": [
    {
      "id": "dingtalk",
      "type": "dingtalk",
      "label": "DingTalk",
      "clientId": "dingxxxxxxxx",
      "clientSecretEnv": "QWEN_SERVE_DINGTALK_CLIENT_SECRET",
      "allowedSubjects": ["unionId_xxxxxxxx"],
      "allowedCorpIds": ["ding9f50xxxx"],
      "corpId": "ding9f50xxxx"
    }
  ]
}
```

Validation rules in `packages/cli/src/serve/remote-oauth/config.ts` (`resolveProvider`) when `input.type === 'dingtalk'`:

1. `clientId` and `clientSecret` / `clientSecretEnv`: identical fail-closed rules as `github` and `oidc` (non-empty, no ASCII control characters; `clientSecretEnv` preferred).
2. `label`: defaults to `'DingTalk'` (trimmed, max 64 chars).
3. `allowedSubjects`: **required and non-empty** array of non-empty strings (trimmed, case-sensitive DingTalk `unionId`). Boot fails if empty, even when `allowedCorpIds` is provided.
4. **Provider-exclusive keys are rejected symmetrically across all three types.** `rejectForeignProviderFields` drives off one `PROVIDER_EXCLUSIVE_FIELDS` table (`issuer`/`allowedEmails` → `oidc`; `allowedLogins`/`webBaseUrl` → `github`; `apiBaseUrl` → `github`/`dingtalk`; `authBaseUrl`/`allowedCorpIds`/`corpId` → `dingtalk`) and fails closed at boot whenever a key is present (including empty arrays) on a type that never reads it. So `dingtalk` rejects `allowedEmails`, `allowedLogins`, `issuer`, and `webBaseUrl`; `github` rejects `issuer` and `allowedEmails`; `oidc` rejects `allowedLogins`, `webBaseUrl`, and `apiBaseUrl`. DingTalk-specific notes preserve the `email_verified` rationale and point at `allowedSubjects` / `authBaseUrl`.
5. `allowedCorpIds`: optional array of non-empty strings without ASCII control characters (checked before trimming; case-sensitive DingTalk `corpId`). When non-empty, acts as an **AND** constraint: login succeeds only if `unionId` is in `allowedSubjects` **and** the `corpId` returned by `/v1.0/oauth2/userAccessToken` is in `allowedCorpIds`.
6. `corpId`: optional non-empty string without ASCII control characters (checked before trimming). Passed as a query parameter on the authorization redirect to pre-select an organization on DingTalk's login screen. It is purely a UI hint and never replaces `allowedCorpIds`. When `allowedCorpIds` is also configured, boot fails closed if `corpId` is not a member of `allowedCorpIds` (preventing a self-contradictory config that rejects every login). Symmetrically, `github` and `oidc` providers fail closed at boot if DingTalk-only fields (`allowedCorpIds` including empty arrays, `corpId`, `authBaseUrl`) are supplied.
7. `authBaseUrl` and `apiBaseUrl`: optional base URLs validated via shared `parseOptionalBaseUrl` (`parseBaseUrlStrict`; non-loopback hosts must use `https://`; no credentials, query, or hash; trailing slashes stripped). Defaults:
   - `DEFAULT_DINGTALK_AUTH_BASE_URL = 'https://login.dingtalk.com'`
   - `DEFAULT_DINGTALK_API_BASE_URL = 'https://api.dingtalk.com'`
8. `scopes`: optional string array (each raw entry checked for ASCII control characters before trimming or splitting on spaces). Normalized as:
   - Default `['openid']`.
   - Always ensure `'openid'` is included (prepend if absent, matching OIDC behavior).
   - When `allowedCorpIds.size > 0`, always ensure `'corpid'` is included so `/v1.0/oauth2/userAccessToken` returns `corpId`.

### 2. Protocol Flow

Protocol fields below were cross-checked against DingTalk Open Platform OAuth 2.0 documentation endpoints and production open-source implementations (`logto-io/logto` `connector-dingtalk-web`, `casdoor/casdoor` `idp/dingtalk.go`, `justauth/JustAuth` `AuthDingTalkV2Request`). Before enabling in production, verify callback parameters against a live DingTalk internal app (see Validation Plan).

#### Step 1: Authorization Redirect (`GET /auth/oauth/login/:providerId`)

- Reuse `sessionStore.createTransaction(provider.id, returnTo)` to generate 256-bit random `state` and bind it to the single-use `HttpOnly; SameSite=Lax` transaction cookie (`__Host-qwen_oauth_tx` on HTTPS, `qwen_oauth_tx` on loopback HTTP).
- `RemoteOAuthProviderClient.buildAuthorizationUrl` constructs `${provider.authBaseUrl}/oauth2/auth` with query parameters via `URL.searchParams.set`:
  - `response_type=code`
  - `client_id=<provider.clientId>`
  - `redirect_uri=<publicOrigin>/auth/oauth/callback/<encodeURIComponent(provider.id)>`
  - `scope=<provider.scopes.join(' ')>`
  - `state=<tx.state>`
  - `prompt=consent`
  - `corpId=<provider.corpId>` (only when configured)
- Omit `code_challenge`, `code_challenge_method`, and `nonce` because DingTalk does not support PKCE or OIDC ID tokens.

#### Step 2: Callback Handling (`GET /auth/oauth/callback/:providerId`)

Keep transaction verification and single-use consumption unchanged (`consumeTransaction` + `clearTxCookie`). Add two small provider-aware helpers in `packages/cli/src/serve/remote-oauth/routes.ts`:

- `mapCallbackError(provider, rawError)`: maps `rawError === 'access_denied'` (all providers) and `provider.type === 'dingtalk' && rawError === 'deny'` to `'access_denied'`; any other non-empty `error` maps to `'provider_error'`.
- `extractCallbackCode(provider, query)`: returns `{ ok: true; code }` or `{ ok: false; reason }` (the callback route logs `reason` and redirects with `provider_error` on `!ok`):
  - For `'github'` and `'oidc'`: validates single `query['code']` and returns `{ ok: true, code }` (rejecting duplicate `code` query parameters with `{ ok: false, reason }`).
  - For `'dingtalk'`: validates single `query['authCode']` and `query['code']`. If either is duplicated or both are non-empty and unequal, returns `{ ok: false, reason }` (fail-closed against parameter confusion). Otherwise returns `{ ok: true, code }` (`authCode` preferred over `code`).

#### Step 3: Token Exchange & User Profile Verification (`exchangeDingTalkCode` in `packages/cli/src/serve/remote-oauth/dingtalk.ts`, called from `RemoteOAuthProviderClient.exchangeCodeAndVerify`)

All outbound calls go through the existing `createOutboundFetch` (`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`) and `#fetchJson` (10s timeout, 1 MiB response cap, `redirect: 'error'`):

1. **Exchange authorization code for user access token**:
   - `POST ${provider.apiBaseUrl}/v1.0/oauth2/userAccessToken`
   - Headers: `Accept: application/json`, `Content-Type: application/json`, `User-Agent: qwen-code-daemon`
   - JSON body:
     ```json
     {
       "clientId": "<provider.clientId>",
       "clientSecret": "<provider.clientSecret>",
       "code": "<callbackCode>",
       "grantType": "authorization_code"
     }
     ```
   - Validate that `tokenPayload['accessToken']` is a non-empty string; otherwise throw `RemoteOAuthFlowError('provider_error', ...)`. Never log or persist `accessToken` or `refreshToken`.
2. **Optional organization check (`allowedCorpIds`)**:
   - If `provider.allowedCorpIds.size > 0`: require `typeof tokenPayload['corpId'] === 'string'` and `provider.allowedCorpIds.has(tokenPayload['corpId'].trim())`. If missing or not allowlisted, throw `RemoteOAuthFlowError('not_authorized', ...)` and log the received `corpId` (or `<missing>`) to `daemonLog.warn`.
3. **Fetch user identity**:
   - `GET ${provider.apiBaseUrl}/v1.0/contact/users/me`
   - Headers: `Accept: application/json`, `x-acs-dingtalk-access-token: <accessToken>`, `User-Agent: qwen-code-daemon`
   - Extract `unionId` (required non-empty trimmed string; missing -> `provider_error`), `nick` (optional trimmed string), and `visitor` (optional boolean).
4. **Authorization & visitor rejection**:
   - If `userPayload['visitor'] === true`, throw `RemoteOAuthFlowError('not_authorized', ...)`.
   - If `!provider.allowedSubjects.has(unionId)`, throw `RemoteOAuthFlowError('not_authorized', 'DingTalk user (unionId=...) is not in the allowlist for provider "..."')`. Logging `unionId` exclusively in server-side `daemonLog.warn` lets operators bootstrap their own `unionId` on first login without leaking anything to the browser redirect (`?oauth_error=not_authorized`).
5. **Identity output**:
   - Return `{ providerId: provider.id, providerType: 'dingtalk', subject: unionId, displayName: nick || unionId }`.
   - Do **not** populate `VerifiedOAuthIdentity.email` because DingTalk does not attest `email_verified`.

### 3. Config Fingerprint & Session Persistence

- Update `computeOAuthConfigFingerprint` in `packages/cli/src/serve/remote-oauth/routes.ts` to include a dedicated `dingtalk` branch hashing `clientId`, `authBaseUrl`, `apiBaseUrl`, sorted `scopes`, sorted `allowedSubjects`, and sorted `allowedCorpIds` (excluding the cosmetic `label` and UI-only `corpId` hint). Changing the OAuth app `clientId`, tightening `allowedSubjects` / `allowedCorpIds`, changing the scope set, or changing endpoints invalidates persisted sessions on restart, whereas reordering the same scope set or changing only `corpId` preserves them. For upgrades from pre-normalization persisted stores, `createRemoteOAuthRuntime` also computes the exact legacy fingerprint for the current config (unsorted `scopes` + `corpId`) and passes it via `legacyConfigFingerprints`; when an on-disk store matches that exact legacy fingerprint, `RemoteOAuthSessionStore.#loadFromDisk` preserves all valid sessions (including co-located GitHub and OIDC sessions) and rewrites the file in place with the canonical fingerprint before any request is served.
  - **Upgrade caveat (exact-match by design):** the legacy candidate is derived from the _current_ config, so the migration only fires when the upgrade changes nothing that the legacy fingerprint covered. Combining the upgrade with an edit that the canonical fingerprint deliberately ignores — reordering the same `scopes` set, or changing/removing the UI-only `corpId` hint — makes the old file match neither candidate, so **all** co-located sessions (GitHub and OIDC included) are dropped and every browser must sign in again. Operators who want zero re-login should upgrade with the config unchanged first, let the store rewrite to the canonical fingerprint, and only then apply cosmetic scope-order or `corpId` edits.
- Update `RemoteOAuthSessionStore.#loadFromDisk` in `packages/cli/src/serve/remote-oauth/session-store.ts` to validate `isRemoteOAuthProviderType(entry.providerType)` instead of hardcoding `'github'` and `'oidc'`.

### 4. Route Ownership & Security Boundaries

This design introduces **zero new HTTP routes**. All existing OAuth endpoints keep their exact ownership classification:

- **Process-global, `primary` listener only** (404 / disabled on `local-control` and `remote-access`):
  - Pre-auth: `GET /auth/oauth/config`, `GET /auth/oauth/login/:providerId`, `GET /auth/oauth/callback/:providerId`
  - Authenticated: `GET /auth/oauth/session`, `POST /auth/oauth/logout`, `DELETE /auth/oauth/sessions/:id`, `POST /auth/oauth/sessions/revoke-all`
- All existing boundaries remain untouched: workspace `.qwen/settings.json` ignores `serve.oauth`; `managed-local` front door rejects OAuth; Cookie CSRF, WS CSWSH, active WS/SSE disconnect on revoke, and bootstrap rate limiting apply identically to DingTalk sessions.

### 5. Web Shell Integration

`StandaloneAuth.tsx` and `DaemonConnectionBanner.tsx` currently duplicate `/auth/oauth/config` response validation and reject any `provider.type` other than `'github'` or `'oidc'`. Neither component branches on `provider.type` at runtime: `StandaloneAuth` renders `provider.label` per provider and uses `provider.id` to navigate to `/auth/oauth/login/<provider.id>`, while `DaemonConnectionBanner` renders a single generic localized re-login button that navigates via `provider.id` when exactly one provider is configured and calls `onReload()` when multiple providers are present.

- Extract a shared helper `parsePublicOAuthProviders(raw: unknown): PublicOAuthProvider[]` in `packages/web-shell/client/utils/oauth-login-url.ts` (keeping the utility module small and single-purpose).
- Validate each item has a non-empty slug `id` (`/^[a-z0-9][a-z0-9_-]{0,31}$/`), a non-empty slug `type` (`/^[a-z0-9][a-z0-9_-]{0,31}$/`), and a non-empty string `label`.
- Type `PublicOAuthProvider.type` and `OAuthSessionItem.providerType` as `'github' | 'oidc' | 'dingtalk' | (string & {})` (settled in Resolved Decisions item 3).
- Update `StandaloneAuth.tsx`, `DaemonConnectionBanner.tsx`, and `OAuthSessionCard.tsx` to consume the shared type/helper.

## Design Decisions & Rationale

| Decision                                  | Choice                                                                                                             | Rationale & Trade-offs                                                                                                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary identity key                      | `unionId` only (`allowedSubjects`)                                                                                 | Stable across apps under the same developer/organization; DingTalk recommends `unionId` over `openId`. `email` has no `email_verified` flag and `nick`/`mobile` are mutable.                                                        |
| Organization allowlist (`allowedCorpIds`) | Optional AND filter on top of `allowedSubjects`                                                                    | Preserves `qwen serve`'s single-operator threat model while letting enterprise operators bind logins to a specific company org (preventing personal DingTalk orgs).                                                                 |
| No PKCE on DingTalk                       | Omit `code_challenge`, rely on confidential `clientSecret` + `state` + `HttpOnly` tx cookie + HTTPS `publicOrigin` | DingTalk Open Platform does not document PKCE support; sending unsupported params risks upstream rejection or false security assumptions. Confidential client secret + tx cookie prevents code injection and unauthorized exchange. |
| Callback parameter compatibility          | Accept `authCode` or `code` for `dingtalk`; fail-closed on conflicting pair                                        | DingTalk v2 callbacks document `authCode`, while some integrations/flows pass `code`. Rejecting mismatched pairs prevents parameter-smuggling ambiguity.                                                                            |
| `prompt=consent`                          | Always send `prompt=consent`                                                                                       | Matches DingTalk's documented OAuth 2.0 web login flow and ensures explicit user confirmation before issuing a host-authority session cookie.                                                                                       |
| Web Shell `type` filter                   | Shared slug-validated helper instead of per-component `'github' \| 'oidc'` checks                                  | Eliminates duplicated filter logic and prevents silent UI disappearance whenever a new backend provider type is added.                                                                                                              |
| Extension model                           | Direct `provider.type` branch + two tiny route helpers, no generic plugin framework                                | Follows repository "Simplicity First" principle: minimum code for DingTalk while leaving obvious seams for future WeCom/WeChat/Alipay adapters.                                                                                     |

## Constraints & Risks

1. **Public HTTPS callback registration**: DingTalk Open Platform requires registering the exact callback domain/URL (`<publicOrigin>/auth/oauth/callback/<providerId>`) in the DingTalk developer console. Pure private IP addresses generally cannot be registered; operators need an HTTPS domain reachable by the user's browser (including internal DNS + valid TLS or reverse proxy).
2. **Permission prerequisite**: Calling `GET /v1.0/contact/users/me` requires the DingTalk app to have personal contact read permission (`Contact.User.Read` / "通讯录个人信息读权限") enabled; misconfiguration surfaces as HTTP 403 -> `provider_error` with detail in `daemonLog.warn`.
3. **No asymmetric ID token**: Like the existing GitHub provider, DingTalk identity verification trusts direct TLS communication with `apiBaseUrl` (`redirect: 'error'`, no redirect following) rather than signed JWT verification.
4. **Live DingTalk protocol check**: Public DingTalk docs are SPA-rendered; exact field spellings (`authCode` vs `code`, `error=deny`, `corpId` under `scope=openid corpid`) were cross-verified against open-source production connectors and remain an operator-environment smoke check against a real DingTalk internal app.

## Slice Proposal

The work naturally divides into two small, independently verifiable slices (or can be combined into a single end-to-end PR — measured Option B production diff is ~520 added / ~410 net lines across CLI, Web Shell, settings, and VS Code schema):

| Slice                                                    | Scope                                                                                                                                                                                                                                                                                                                                                                                 | Primary Files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Dependencies                                                                     | Verification                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1: Web Shell OAuth provider decoupling**              | Extract shared `parsePublicOAuthProviders` helper; remove hardcoded `'github' \| 'oidc'` runtime filters in `StandaloneAuth` and `DaemonConnectionBanner`; widen `OAuthSessionCard` type; add unit tests covering `dingtalk` login button, 401 re-login banner, and session card rendering.                                                                                           | `packages/web-shell/client/utils/oauth-login-url.ts`, `packages/web-shell/client/components/StandaloneAuth.tsx`, `packages/web-shell/client/components/DaemonConnectionBanner.tsx`, `packages/web-shell/client/components/OAuthSessionCard.tsx`, collocated `.test.tsx` files                                                                                                                                                                                                                                                   | None (directly off `origin/main`)                                                | Web Shell vitest suites (`oauth-login-url.test.ts`, `StandaloneAuth.oauth.test.tsx`, `OAuthSessionCard.test.tsx`, `DaemonConnectionBanner.test.tsx`) + `npm run build && npm run typecheck`                                                                   |
| **S2: `qwen serve` built-in `dingtalk` provider + docs** | Add `'dingtalk'` provider type, config resolution & fail-closed guards, authorization URL + JSON token exchange + `contact/users/me` verification, callback `authCode`/`code` & `deny` handling, config fingerprint & disk session recovery, proxy compatibility, settings schema/CLI descriptions, bilingual user docs, unit tests, and real isolated `qwen serve` E2E verification. | `packages/cli/src/serve/remote-oauth/{types,config,dingtalk,providers,routes,session-store,index}.ts`, `packages/cli/src/serve/remote-oauth/dingtalk{,.validation,.field-symmetry}.test.ts`, `packages/cli/src/serve/remote-oauth/dingtalk.test-helpers.ts`, `packages/cli/src/commands/serve.ts`, `packages/cli/src/serve/types.ts`, `packages/settings/src/config/serve-oauth-settings-schema.ts`, `packages/vscode-ide-companion/schemas/settings.schema.json`, `docs/users/qwen-serve-{security,config,remote}{,.zh-CN}.md` | Independent of S1 at code level; combines with S1 for end-to-end browser sign-in | `packages/cli/src/serve/remote-oauth/*.test.ts`, `process-env-guard.test.ts`, `run-qwen-serve.oauth-boot.test.ts`, real isolated `qwen serve` + local fake DingTalk server E2E rig (including restart persistence, revocation disconnect, and outbound proxy) |

### Delivery Options

- **Option A (Two parallel PRs: S1 + S2)**: Keeps Web Shell UI and CLI backend reviews cleanly separated and allows parallel sub-session execution. Note: full browser E2E screenshot verification requires both S1 and S2 together.
- **Option B (Single end-to-end PR: S1 + S2 combined)**: Measured initial production diff is ~520 added / ~410 net lines and lets one PR ship and verify the complete browser-to-daemon DingTalk login flow with before/after screenshots.

## Validation Plan & Acceptance Criteria

### Automated Tests

1. **Config & fail-closed validation** (`dingtalk.test.ts`, `dingtalk.validation.test.ts`, `dingtalk.field-symmetry.test.ts`, `config-and-store.test.ts`, `run-qwen-serve.oauth-boot.test.ts`):
   - Accepts valid `dingtalk` config (`clientSecretEnv`, default `label: 'DingTalk'`, literal default URLs, `scopes: ['openid']`, auto-adding `'corpid'` when `allowedCorpIds` is set).
   - Rejects empty `allowedSubjects` (including at `runQwenServe` boot and when `allowedCorpIds` is set), rejects every provider-exclusive key on the types that never read it (`dingtalk`: `allowedEmails`/`allowedLogins`/`issuer`/`webBaseUrl`; `github`: `issuer`/`allowedEmails`/`allowedCorpIds`/`corpId`/`authBaseUrl`; `oidc`: `allowedLogins`/`webBaseUrl`/`apiBaseUrl`/`allowedCorpIds`/`corpId`/`authBaseUrl`), rejects `corpId` outside `allowedCorpIds`, rejects non-loopback `http://` for `authBaseUrl`/`apiBaseUrl`, and rejects control chars or invalid types in `corpId`, `allowedCorpIds`, and `scopes`.
   - Positive controls pin that each provider still accepts the exclusive keys it _does_ consume (`github`: `allowedLogins`/`webBaseUrl`/`apiBaseUrl`; `oidc`: `issuer`/`allowedEmails`; `dingtalk`: `authBaseUrl`/`apiBaseUrl`/`allowedCorpIds`/`corpId`).
   - Persisted `dingtalk` session survives daemon restart when fingerprint matches (including scope reordering or cosmetic `corpId` hint edits), drops unknown persisted `providerType` entries, and is invalidated when `clientId`, `allowedSubjects`, `allowedCorpIds`, `scopes`, `authBaseUrl`, or `apiBaseUrl` changes.
   - Legacy-format store upgrade preserves GitHub/OIDC/DingTalk sessions **and** rewrites the on-disk fingerprint during load — asserted immediately after constructing the runtime and before any `verifyCookieHeader` call, because that path itself persists on first touch and would otherwise mask a missing load-time rewrite.
2. **Protocol & route tests** (`dingtalk.test.ts`, `dingtalk.validation.test.ts` sharing `dingtalk.test-helpers.ts`, `routes-and-providers.test.ts`):
   - Authorization redirect targets `${authBaseUrl}/oauth2/auth` with `response_type=code`, `prompt=consent`, `scope`, `state`, optional `corpId` (omitted when unconfigured), and **no** `code_challenge` or `nonce`.
   - Callback succeeds with `authCode` alone, `code` alone, and matching `authCode === code`; fails closed (`provider_error`) on conflicting `authCode !== code` or duplicate `code`/`authCode`/`error` query parameters (covered for both DingTalk and GitHub); maps DingTalk `error=deny` and `error=access_denied` to `access_denied` while scoping `deny` to DingTalk only.
   - Token exchange sends JSON `POST /v1.0/oauth2/userAccessToken` and calls `GET /v1.0/contact/users/me` with `x-acs-dingtalk-access-token`, `Accept: application/json`, and `User-Agent: qwen-code-daemon`; verifies `unionId` allowlist, `allowedCorpIds` AND gate (plus server-side warning logs), `visitor: true` rejection, non-2xx upstream failures, and whitespace-only field guards.
   - Outbound `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` routing works for DingTalk token and userinfo requests, and `process-env-guard.test.ts` stays green.
3. **Web Shell tests** (`oauth-login-url.test.ts`, `StandaloneAuth.oauth.test.tsx`, `DaemonConnectionBanner.test.tsx`, `OAuthSessionCard.test.tsx`):
   - `StandaloneAuth` renders the DingTalk button from `/auth/oauth/config` and navigates to `/auth/oauth/login/dingtalk?returnTo=...` on click.
   - `DaemonConnectionBanner` recognizes DingTalk OAuth sessions on 401 and offers one-click re-login.
   - `OAuthSessionCard` displays and revokes active `dingtalk` sessions with compile-time `OAuthSessionItem` typing.
4. **Real isolated daemon E2E**:
   - Launch bundled `dist/cli.js serve` against a local mock DingTalk server; verify login -> `HttpOnly` cookie -> REST/SSE/WS access -> daemon restart cookie persistence -> session revocation closing live WS/SSE -> browser screenshot evidence.
5. **Live DingTalk smoke check (operator manual)**:
   - Verify once with a real DingTalk enterprise internal app (`Contact.User.Read` enabled, callback registered) to confirm live callback query parameters and `unionId` / `corpId` retrieval.

### Acceptance Criteria

1. `qwen serve` fails closed at boot for invalid or empty-allowlist `dingtalk` configs and rejects `allowedEmails`/`allowedLogins` on `dingtalk` (verified in `run-qwen-serve.oauth-boot.test.ts` and `dingtalk*.test.ts`).
2. Workspace `.qwen/settings.json` remains unable to configure or alter `dingtalk` OAuth.
3. Full DingTalk login flow issues an `HttpOnly; SameSite=Lax` session cookie, persists across daemon restart, honors CSRF/CSWSH walls, and disconnects live WS/SSE on revocation.
4. Unauthorized `unionId`, mismatched/missing `corpId` (when `allowedCorpIds` is configured), `visitor: true`, conflicting `authCode`/`code`, invalid `state`/tx cookie, and replayed codes are all rejected.
5. Web Shell login screen, 401 re-login banner, and Daemon Status session card all work end-to-end with `type: "dingtalk"`.
6. Bilingual user docs (`qwen-serve-security*.md`, `qwen-serve-config*.md`, `qwen-serve-remote*.md`), settings schema, and CLI help are updated in sync; zero new npm dependencies are added.

## Resolved Decisions

1. **Organization allowlist (`allowedCorpIds`)**: Approved — `allowedCorpIds` is strictly an **AND** constraint on top of required `allowedSubjects` (never admitting an entire company without listing `unionId`s).
2. **Custom endpoints (`authBaseUrl` / `apiBaseUrl`)**: Approved — expose optional `authBaseUrl` and `apiBaseUrl` (defaulting to public DingTalk URLs, `https://` required for non-loopback) to support Exclusive DingTalk / private deployments and local integration testing.
3. **Web Shell provider `type` validation**: Approved — validate `type` as a generic slug (`/^[a-z0-9][a-z0-9_-]{0,31}$/`) in the shared `parsePublicOAuthProviders` helper so future backend provider types work without per-component frontend allowlist churn.
4. **Delivery shape**: Approved — **Option B** (combine S1 Web Shell and S2 CLI into one end-to-end PR).
