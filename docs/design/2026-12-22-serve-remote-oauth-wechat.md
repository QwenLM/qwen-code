# Built-in WeChat Open Platform Web QR OAuth Provider for `qwen serve`

> Languages: **English** | [中文](2026-12-22-serve-remote-oauth-wechat.zh-CN.md)
>
> Status: Accepted — Single end-to-end PR (baseline verified against `3e38189d6985`, 2026-12-22)
>
> Related designs: [Built-in Third-Party OAuth Login for Remote Web Shell](2026-12-18-serve-remote-oauth.md) · [Built-in DingTalk OAuth Provider for `qwen serve`](2026-12-19-serve-remote-oauth-dingtalk.md)

## Context & Motivation

`qwen serve` currently supports three built-in remote browser OAuth providers (`github`, `oidc`, and `dingtalk`), and Web Shell already renders any valid lowercase provider slug returned by `GET /auth/oauth/config` without UI-side hardcoded type filtering.

Operators deploying `qwen serve` for Chinese personal or team workflows frequently want **WeChat Open Platform Website App QR login** (`qrconnect`) so users can sign in by scanning a QR code with WeChat without maintaining a static bearer token or operating a separate OIDC bridge.

WeChat Open Platform Website App login is **not** standard OIDC and has five protocol differences that require a dedicated built-in `'wechat'` provider type rather than fitting into `type: "oidc"`:

1. **Non-standard authorization endpoint and query names**: Uses `GET https://open.weixin.qq.com/connect/qrconnect` with `appid` (not `client_id`), comma-separated `scope` (`snsapi_login`), no PKCE / `nonce`, and a mandatory `#wechat_redirect` URL fragment.
2. **Alphanumeric `state` constraint**: WeChat documents `state` as `a-zA-Z0-9` up to 128 bytes. `RemoteOAuthSessionStore.createTransaction` previously generated 32 random bytes encoded as `base64url` (43 chars containing `-` and `_`), which risks rejection on strict WeChat endpoints.
3. **User cancellation callback omits both `error` and `code`**: When a user declines authorization on WeChat, WeChat redirects to `redirect_uri?state=STATE` with neither `error` nor `code`. After validating `state` and the single-use transaction cookie, the callback handler must map absent/empty `code` on `'wechat'` to `access_denied` instead of `provider_error`.
4. **HTTP 200 JSON `errcode` responses and query-string credentials**: Both `GET /sns/oauth2/access_token` and `GET /sns/userinfo` accept credentials (`secret`, `access_token`) in query parameters and frequently return HTTP 200 (`text/plain` or `application/json`) carrying a non-zero `errcode` on error. The adapter must fail closed on any non-zero/non-numeric `errcode`, reject snapshot/virtual accounts (`is_snapshotuser`), and scrub secrets/tokens from all error messages and daemon logs.
5. **No email claim**: WeChat does not return email addresses; authorization must bind to an immutable WeChat identifier (`unionid`) in `allowedSubjects` and fail closed at boot if `allowedEmails` or `allowedLogins` is configured.

## Locked Design Decisions

1. **Identity subject (`allowedSubjects`) — strict `unionid` only**:
   - Every WeChat Open Platform Website App eligible for `qrconnect` belongs to a verified Open Platform account and returns an immutable `unionid`.
   - The adapter requires a non-empty `unionid` (cross-checking consistency when returned by both `/sns/oauth2/access_token` and `/sns/userinfo`) and fails closed with `provider_error` if `unionid` is missing, malformed, or mismatched.
   - No fallback to `openid` and no extra `subjectField` configuration knob, avoiding `unionid`/`openid` namespace confusion and keeping the configuration schema minimal.
2. **Custom endpoint overrides — expose optional `authBaseUrl` / `apiBaseUrl`**:
   - Symmetric with `dingtalk`, `'wechat'` accepts optional `authBaseUrl` (default `https://open.weixin.qq.com`) and `apiBaseUrl` (default `https://api.weixin.qq.com`) via `parseOptionalBaseUrl` (strictly requiring `https://` for non-loopback hosts; loopback `http://` allowed for local testing and private relays).
3. **Delivery shape — single end-to-end PR**:
   - Because Web Shell OAuth UI is already decoupled by slug, the entire WeChat provider fits cleanly in one focused PR spanning `packages/cli`, `packages/settings`, `packages/vscode-ide-companion`, a 1-line TypeScript literal hint in `packages/web-shell`, bilingual design/user docs, unit tests, mutation witnesses, and real bundled `dist/cli.js serve` E2E verification.

## Detailed Design

### 1. Configuration Schema & Fail-Closed Validation

- Extend `REMOTE_OAUTH_PROVIDER_TYPES` in `packages/cli/src/serve/remote-oauth/types.ts` to `['github', 'oidc', 'dingtalk', 'wechat'] as const` and add `ResolvedWeChatOAuthProvider`:
  ```ts
  export interface ResolvedWeChatOAuthProvider {
    id: string;
    type: 'wechat';
    label: string;
    clientId: string;
    clientSecret: string;
    authBaseUrl: string;
    apiBaseUrl: string;
    scopes: string[];
    allowedSubjects: Set<string>;
  }
  ```
- Export `DEFAULT_WECHAT_AUTH_BASE_URL = 'https://open.weixin.qq.com'` and `DEFAULT_WECHAT_API_BASE_URL = 'https://api.weixin.qq.com'` from `config.ts` and `index.ts`.
- Default `label`: `'WeChat'`.
- **Provider-exclusive field symmetry** (`PROVIDER_EXCLUSIVE_FIELDS` in `config.ts`):
  - `apiBaseUrl` owners: `['github', 'dingtalk', 'wechat']`
  - `authBaseUrl` owners: `['dingtalk', 'wechat']`
  - All other provider-exclusive fields (`issuer`, `allowedEmails`, `allowedLogins`, `webBaseUrl`, `allowedCorpIds`, `corpId`) are rejected on `'wechat'` via the presence check (`input[field] !== undefined`, catching empty/falsy/null scalars alike).
  - Targeted rejection notes:
    - `wechat.allowedEmails`: explains WeChat does not provide verified email addresses and directs operators to `allowedSubjects` (`unionid`).
    - `wechat.allowedLogins`: directs operators to immutable `unionid` values in `allowedSubjects`.
    - `wechat.webBaseUrl`: directs operators to `authBaseUrl`.
- **Required allowlist**: `allowedSubjects` must be non-empty on `'wechat'`; boot fails closed otherwise.
- **Scopes normalization**:
  - Defaults to `['snsapi_login']`.
  - When configured, `parseStringList(input.scopes, ..., { rejectControlChars: true })` validates pre-trim ASCII control characters and non-empty strings, splits each entry on whitespace or commas (`/[\s,]+/`), rejects entries with no valid scope tokens (e.g. `','`), prepends `'snsapi_login'`, and deduplicates.

### 2. Alphanumeric Transaction `state`

- In `packages/cli/src/serve/remote-oauth/session-store.ts`, `createTransaction()` generates `state` with `randomBytes(32).toString('hex')` (64 lowercase ASCII hex characters, strictly matching `^[a-zA-Z0-9]{1,128}$` while preserving full 256-bit cryptographic entropy across all providers).

### 3. Protocol Flow (`packages/cli/src/serve/remote-oauth/wechat.ts`)

1. **Authorization URL (`buildWeChatAuthorizationUrl`)**:
   - Base: `${provider.authBaseUrl}/connect/qrconnect`
   - Query params: `appid`, `redirect_uri`, `response_type=code`, `scope` (`provider.scopes.join(',')`), `state`
   - Fragment: `#wechat_redirect`
   - Omits `code_challenge`, `code_challenge_method`, and `nonce`.
2. **Callback Handling (`routes.ts`)**:
   - Existing transaction CSRF verification (`state` + single-use `HttpOnly` tx cookie) runs first; invalid/missing state or cookie still collapses to `invalid_state`.
   - Explicit `error` query param keeps existing behavior (`access_denied` → `access_denied`, duplicate or other errors → `provider_error`).
   - Duplicate `code` params continue to fail closed as `provider_error`.
   - When `error` is absent and `code` is absent/empty after valid transaction verification: `'wechat'` redirects with `oauth_error=access_denied` (WeChat user cancellation); `'github'`, `'oidc'`, and `'dingtalk'` retain `provider_error`.
   - `authCode` remains DingTalk-only and is ignored on `'wechat'`.
3. **Token Exchange (`GET <apiBaseUrl>/sns/oauth2/access_token`)**:
   - Query params: `appid`, `secret`, `code`, `grant_type=authorization_code`; headers: `Accept: application/json`, `User-Agent: qwen-code-daemon`.
   - Fails closed on non-OK HTTP status, non-JSON body, or WeChat `errcode !== undefined && errcode !== 0` (including non-numeric or string `"0"`).
   - Rejects `is_snapshotuser` when present and not `0` / `false` with `not_authorized`.
   - Requires non-empty string `access_token` and `openid`; if `unionid` is present, requires non-empty string.
4. **User Profile (`GET <apiBaseUrl>/sns/userinfo`)**:
   - Query params: `access_token`, `openid`, `lang=zh_CN`; headers: `Accept: application/json`, `User-Agent: qwen-code-daemon`.
   - Fails closed on HTTP error, non-JSON body, `errcode !== undefined && errcode !== 0`, or non-zero `is_snapshotuser`.
   - If `openid` is present in the profile payload, it must be a non-empty string matching `tokenOpenId` (otherwise `provider_error`).
   - If `unionid` is present in the profile payload, it must be a non-empty string; if both token and profile return `unionid`, they must match (otherwise `provider_error`).
   - Resolves `unionId = userUnionId || tokenUnionId`; missing `unionId` fails closed with `provider_error`.
   - Allowlist check: `provider.allowedSubjects.has(unionId)`; if rejected, throws `not_authorized` with `unionid=${unionId}` logged server-side for operator allowlist discovery (never sent to the browser).
   - Returns `{ providerId, providerType: 'wechat', subject: unionId, displayName: nickname || unionId }` without `email`.
5. **Credential Redaction**:
   - Because WeChat mandates `secret` and `access_token` in GET query strings, any thrown error from the token or userinfo requests passes through `redactWeChatSecrets`, replacing both query-parameter assignments (`secret=...`, `access_token=...`) and literal / `encodeURIComponent` / form-encoded forms of `clientSecret` and `accessToken` with `[REDACTED]` before throwing or logging.

### 4. Session Persistence & Config Fingerprint

- `session-store.ts` already validates persisted records with `isRemoteOAuthProviderType(entry.providerType)`, so `'wechat'` sessions persist and restore automatically.
- `computeOAuthConfigFingerprint` in `routes.ts` hashes `id`, `type`, `clientId`, `authBaseUrl`, `apiBaseUrl`, sorted `scopes`, and sorted `allowedSubjects` for `'wechat'`, excluding cosmetic `label`. Existing `github`, `oidc`, and `dingtalk` fingerprints remain byte-for-byte unchanged (no legacy migration needed).

### 5. Web Shell, Schema, CLI Help & User Documentation

- **Web Shell**: Runtime parsing in `parsePublicOAuthProviders` already admits `'wechat'` by valid slug (`OAUTH_SLUG_RE`). Add `'wechat'` to the TypeScript union `PublicOAuthProviderType` in `packages/web-shell/client/utils/oauth-login-url.ts` and extend `oauth-login-url.test.ts`.
- **CLI Help & Settings Schema**: Update `--oauth-config` help in `packages/cli/src/commands/serve.ts`, JSDoc in `packages/cli/src/serve/types.ts`, `packages/settings/src/config/serve-oauth-settings-schema.ts`, and regenerate `packages/vscode-ide-companion/schemas/settings.schema.json`.
- **User Docs**: Update `docs/users/qwen-serve-{security,config,remote}{,.zh-CN.md}` (including heading anchors across all incoming links) with WeChat Open Platform configuration example, prerequisites (verified Open Platform Website App, callback domain registration, `unionid` allowlist discovery), and security notes.

## Risks & Mitigations

1. **Query-string credential exposure in logs/errors**: Mitigated by `redactWeChatSecrets` covering query regex and literal/URL-encoded values on all outbound WeChat requests, plus unit tests asserting neither `clientSecret` nor `accessToken` appears in errors or daemon warning logs.
2. **HTTP 200 error payloads with `text/plain`**: `#fetchJson` parses JSON regardless of `Content-Type`; `assertWeChatOk` explicitly checks `errcode !== undefined && errcode !== 0` on both endpoints.
3. **Real WeChat Open Platform smoke check**: Public WeChat Open Platform login requires an enterprise-verified Website App and ICP-filed callback domain; exact wire format (`qrconnect`, `#wechat_redirect`, `appid`/`secret`, `snsapi_login`, `errcode`, `unionid`) is verified against official WeChat Open Platform specs and isolated local fake WeChat servers, while live tenant smoke testing remains an operator-environment check.

## Validation Plan & Acceptance Criteria

1. **Unit tests** (`wechat.test.ts`, `wechat.test-helpers.ts`, `dingtalk.field-symmetry.test.ts`, `run-qwen-serve.oauth-boot.test.ts`, `oauth-login-url.test.ts`):
   - Valid `wechat` config resolution (defaults, `clientSecretEnv`, custom `authBaseUrl`/`apiBaseUrl`, comma/whitespace `scopes` normalization, `snsapi_login` prepending).
   - Fail-closed rejection: empty `allowedSubjects` (including `runQwenServe` boot), non-loopback `http://` base URLs, control chars / delimiter-only `scopes`, all foreign exclusive fields (`issuer`, `allowedEmails`, `allowedLogins`, `webBaseUrl`, `allowedCorpIds`, `corpId`, including falsy/null scalars) plus positive controls for all 4 types.
   - Protocol & route behavior: authorization URL parameters + `#wechat_redirect` + 64-char hex `state` (`^[0-9a-f]{64}$`) + no PKCE/nonce; callback missing `code` → `access_denied` on `wechat` vs `provider_error` on `github`/`dingtalk`; duplicate `code` → `provider_error`; `text/plain` 200 JSON with `errcode` non-zero or string `"0"` → `provider_error`; `is_snapshotuser: 1` → `not_authorized`; `unionid` missing/blank/mismatch and `openid` mismatch → `provider_error`; unlisted `unionid` → `not_authorized` with server-side `unionid` log; `nickname` fallback to `unionid`; secret/access_token redaction in error & log output; session persistence across restart, label-edit preservation, fingerprint invalidation on `clientId`/`allowedSubjects`/`scopes`/`authBaseUrl`/`apiBaseUrl` changes; `HTTPS_PROXY` routing.
2. **Build, typecheck, schema sync, lint & ratchet**:
   - `npm run generate:settings-schema` clean; `npm run build`, `npm run typecheck`, `npm run bundle`, `oxlint`, `eslint`, `prettier --check`, `scripts/ts-file-size-ratchet.mjs --base origin/main`.
3. **Mutation witnesses**:
   - Targeted mutations against `wechat.ts`, `config.ts`, `routes.ts`, and `session-store.ts` (all KILLED, byte-exact restore).
4. **Real local environment verification**:
   - Freshly bundled `dist/cli.js serve` in isolated `HOME`/runtime with a local fake WeChat Open Platform server: real Web Shell login button rendering (`GET /auth/oauth/config`), full `qrconnect` login + callback + session API, restart persistence, user cancel (`?state=...` without `code` → `access_denied`), `errcode` 40029 failure, `is_snapshotuser: 1` rejection, and fail-closed boot checks.
