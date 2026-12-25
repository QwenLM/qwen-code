# Remote OAuth Security Alerts & Structured Auth Logging

[English](2026-12-25-serve-oauth-security-alerts.md) | [简体中文](2026-12-25-serve-oauth-security-alerts.zh-CN.md)

- **Status**: Implemented
- **Date**: 2026-12-25
- **Scope**: `packages/serve`, `packages/sdk-typescript`, `packages/web-shell`

## Problem statement

When `qwen serve` is exposed over the public internet with built-in remote OAuth
(GitHub, OIDC, DingTalk, or WeChat), operators currently lack two essential
security feedback loops:

1. **Incomplete host-side security logs**: `packages/serve/src/remote-oauth/routes.ts`
   only logs failed OAuth callbacks via unstructured `daemonLog.warn`. Successful
   OAuth sign-ins, logouts (`POST /auth/oauth/logout`), individual revocations
   (`DELETE /auth/oauth/sessions/:id`), bulk revocations
   (`POST /auth/oauth/sessions/revoke-all`), and LRU `maxSessions` evictions are
   not logged in a structured form.
2. **No anomaly alerting in Web Shell**: Operators using Web Shell from a
   browser or phone cannot tell when an unauthorized external account attempted
   OAuth login (`not_authorized`), when the public OAuth/auth surface is being
   probed (`invalid_state` / unknown provider / HTTP 401 / Cookie CSRF 403 /
   CSWSH bursts), when an upstream identity provider errors out
   (`provider_error` / `session_unavailable`), or when active sessions are
   evicted or fail to tear down on revocation. Meanwhile, `OAuthSessionCard`
   omits `createdAt` and `lastSeenAt` even though `GET /auth/oauth/session`
   already returns both timestamps.

## Goals

- Emit structured `daemonLog` security records for the full remote OAuth
  lifecycle (sign-in success/failure, logout, individual/bulk revocation,
  `maxSessions` eviction, revoke-disconnect error, and alert acknowledgement)
  without logging secrets or raw cookies.
- Surface high-signal, bounded, PII-free OAuth security warnings through the
  existing `DaemonStatus.issues` pipeline (so the top-level Daemon health badge,
  `DaemonStatusDialog` global issues section, and Daemon inbox automatically
  reflect active warnings with **zero extra UI footprint when healthy**).
- Support both automatic sliding-window decay and operator acknowledgement
  (`POST /auth/oauth/alerts/ack`) so resolved incidents do not keep the status
  indicator yellow until daemon restart, while any new incident re-triggers
  immediately.
- Display the existing `createdAt` and `lastSeenAt` timestamps on each active
  session in `OAuthSessionCard`, and show a compact alert notice listing every
  active alert message with an acknowledge button in `OAuthSessionCard` only
  when mounted outside the full `DaemonStatusDialog` (avoiding duplicate
  warnings).

## Non-goals

- **No login history / audit feed page in Web Shell**: Routine self-logins carry
  low value for a single-operator daemon, in-memory history disappears on
  restart, and full compliance audit belongs to the reverse proxy and IdP.
- **No reverse-proxy IP parsing or geolocation**: `qwen serve` does not trust
  `X-Forwarded-For` / `X-Real-IP` by default; exposing loopback `remoteAddress`
  behind a reverse proxy would mislead operators.
- **No third-party PII in status or alert APIs**: Rejected external subjects,
  `unionId` values, emails, and raw user agents stay in host-side `0600`
  `daemonLog` files and are never returned by `/daemon/status`, OAuth alert
  snapshots, or the OAuth session list's alert data. Rejected-identity details
  (for example the provider login/subject in `not_authorized`) may appear only
  in that host-local `0600` daemon log for allowlist troubleshooting. Active
  OAuth session rows keep the pre-existing sanitized `userAgent` label returned
  by `/auth/oauth/session`.
- **No duplication of existing diagnostics**: `--rate-limit` (`rate_limit_hits`)
  and remote-access cross-origin diagnostics (`rejectedOrigins`) remain
  unchanged.
- **No bundling of `/web-shell/devices`**: Device registry metadata and
  persistence are tracked independently.

## Proposed design

### 1. Bounded in-memory monitor (`OAuthAlertMonitor`)

Added in `packages/serve/src/remote-oauth/alert-monitor.ts` and owned by
`RemoteOAuthRuntime` (shared between bootstrap and runtime status routes; not
instantiated when `serve.oauth` is disabled).

| Issue / alert code           | Trigger sources                                                                                                                                                                                                              | Window | Threshold                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------- |
| `oauth_unauthorized_attempt` | Callback fails with `not_authorized` (authenticated at IdP but not in allowlist)                                                                                                                                             | 24h    | `>= 1`                                                     |
| `oauth_probe_spike`          | OAuth callback/route probes (`invalid_state`, missing/conflicting callback params, unknown provider) **or** primary-listener auth rejections (HTTP 401 on non-health routes, Cookie CSRF 403, WS host/origin/auth rejection) | 15m    | `>= 5` OAuth probes **or** `>= 20` primary auth rejections |
| `oauth_provider_error`       | Upstream IdP failures (`provider_error`, `session_unavailable`, or login authorization URL creation failure). Excludes user-initiated `access_denied`.                                                                       | 24h    | `>= 1`                                                     |
| `oauth_session_evicted`      | Passive session loss: LRU eviction when hitting `maxSessions`, or failure of an active WS/SSE revocation disconnect listener. Excludes operator-initiated logout/revocation.                                                 | 24h    | `>= 1`                                                     |

#### Memory bounds and acknowledgement semantics

- Each counter retains at most `MAX_RETAINED_TIMESTAMPS = 512` recent
  timestamps within its sliding window. Under flood conditions, oldest entries
  are dropped and `capped: true` is marked (rendered as `512+`), guaranteeing
  constant O(1) memory; as old entries expire below the cap, `capped` clears
  and the counter decays cleanly to zero once the window elapses.
- Only configured provider IDs are recorded in `providers` (capped at the
  configured set; unknown route params from probes are never echoed).
- Calling `acknowledge(code)` clears the active sliding window(s) for that code
  and records the latest `acknowledgedAt` timestamp; calling `acknowledge()`
  without a code clears all four alert codes. Any subsequent event immediately
  accumulates again (even within the same millisecond) and re-triggers once its
  threshold is met.
- Primary-listener HTTP/WS rejection signals flow through an optional
  `recordAuthRejection()` hook on `BrowserSessionAuthenticator` /
  `ListenerScopedCredentials`. `CredentialStore` forwards only
  `listener.kind === 'primary'` rejections, preserving listener isolation and
  incurring zero work when OAuth is disabled. Unauthenticated `GET`/`HEAD`
  liveness probes on `/health` are excluded from HTTP 401 rejection counting so
  ordinary health checks do not pin deployments in a warning state.

### 2. Route ownership and API contract

| Route                         | Auth & Gate                                         | Ownership                                                                          | Behavior                                                                                                                                                                               |
| ----------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth/oauth/session`     | Authenticated (`bearerAuth`)                        | Process-global (`primary` listener only; 404 elsewhere)                            | Existing response plus optional `alerts?: OAuthSecurityAlertsSnapshot` when OAuth is enabled.                                                                                          |
| `POST /auth/oauth/alerts/ack` | Authenticated (`bearerAuth` + `strictMutationGate`) | Process-global (`primary` listener only; 404 elsewhere; `Cache-Control: no-store`) | Optional JSON body `{ code?: OAuthAlertCode }`. Invalid JSON fields or an unknown `code` return `400 { error, code: 'invalid_alert_code' }`. Returns `200 { acknowledgedAt, alerts }`. |

Only an omitted body or `{}` clears all categories. Unknown fields return
`400`, and a nonempty body skipped by the JSON parser returns `415`.
Both leave the alerts and `acknowledgedAt` unchanged.

### 3. `DaemonStatus` integration

- `DaemonStatusIssue['code']` adds the four codes above.
- `pushRuntimeIssues` (used by `detail=health`, `detail=summary`, `detail=full`,
  and Daemon inbox) appends `getOAuthSecurityIssues?.() ?? []`.
- Bootstrap `/daemon/status` also appends `remoteOAuth?.alertMonitor.toDaemonIssues()`
  so probes or rejections during the cold-start window are visible.
- When `remoteOAuth` is not configured, no OAuth alert issues are emitted.
- With OAuth enabled, live summary and full reports include
  `security.canAcknowledgeOAuthAlerts`. All listeners report the same issues.
  Only the primary listener advertises acknowledgement.

### 4. Structured `daemonLog` coverage

- When the primary HTTP/WS rejection count reaches 20 in 15 minutes, the
  runtime logs one `oauth.probe_spike` warning with `count` and `windowMs`.
  Further rejections above the threshold do not repeat the warning.
- Untrusted callback error parameters and thrown provider error messages are
  passed through the package's shared `sanitizeForStderr` character set
  (C0/C1/DEL plus Unicode line-separator, zero-width, and bidi controls),
  collapsed to single spaces, and length-bounded before interpolation into a
  `daemonLog.warn` message, so they cannot forge extra log lines. Rejected
  identity details remain host-log-only (see non-goals).
- `registerRemoteOAuthPreAuthRoutes` logs:
  - `oauth.login.succeeded` (`info`): `providerId`, `providerType`, `sessionId`, `subject`.
  - `oauth.login.cancelled` (`info`): `providerId`, `providerType`, `code: 'access_denied'`.
  - `oauth.login.failed` (`warn`): `providerId` (only when valid/bounded), `providerType`, `code`, `reason`.
- `registerRemoteOAuthSessionRoutes` (now receives optional `daemonLog`) logs:
  - `oauth.session.logout` (`info`): `sessionId`, `providerId`.
  - `oauth.session.revoked` (`info`): `sessionId`, `actor`, `selfRevoke`.
  - `oauth.sessions.revoked_all` (`info`): `revoked`, `includeCurrent`, `actor`.
  - `oauth.alerts.acknowledged` (`info`): `scope`, `actor`, `acknowledgedAt`.
- `RemoteOAuthSessionStore` emits eviction/disconnect callbacks logged as
  `oauth.session.evicted` (`warn`) and `oauth.session.revoke_disconnect_failed`
  (`warn`).

### 5. Web Shell UI integration

- **Zero footprint when healthy**: No new navigation items, tabs, or persistent
  banners.
- **`DaemonStatusDialog`**:
  - Adds the 4 OAuth alert codes to `SUMMARY_REDERIVED_ISSUE_CODES` so polling
    replaces or clears them cleanly.
  - Maps all 4 codes in `daemon-issue-navigation.ts` to
    `{ tab: 'diagnostics', section: 'logs' }` (reusing `daemon.issue.action.logs`)
    so operators can jump straight to the daemon log path and log health card.
  - When the connection supports acknowledgement, the inline button sends
    `{ code: issue.code }` to `POST /auth/oauth/alerts/ack` and refreshes status.
    Secondary connections keep the log link and direct users to the primary connection.
  - Passes `showAlerts={false}` to `<OAuthSessionCard />` in the Overview tab
    so warnings shown in the top Issues card are never duplicated.
- **`OAuthSessionCard`**:
  - Adds `createdAt` (`oauthSession.signedInAt`) and `lastSeenAt`
    (`oauthSession.lastSeenAt`) alongside `expiresAt` on each active session
    row.
  - When `showAlerts !== false` (e.g. `Settings -> Connections`) and
    `alerts.alerts.length > 0`, renders a compact warning strip that lists
    every active alert message with natural wrapping (no hover-only `title`
    truncation) plus an inline Acknowledge button; renders zero DOM when there
    are no active alerts.
  - The button acknowledges each displayed code separately and refreshes
    the snapshot once if any request succeeds. A new category arriving after
    the card loaded stays visible. If the refresh fails temporarily, only
    failed codes remain available to retry.
- **Bundle budget**: All new i18n keys live in `oauth-session-messages.ts`
  across all 6 locales (`en`, `ja`, `zh-CN`, `zh-TW`, `ru`, `ar`), which is
  already paired in `TRANSCRIPT_STUBS` (`0` bytes added to HTML export).

## Constraints and risks

- **In-memory alert state resets on daemon restart**: By design, alert counters
  track the current daemon lifecycle while host-side `daemonLog` provides the
  durable record across restarts. Alert messages explicitly refer operators to
  the daemon log for full details.
- **Threshold calibration**: Normal browser refreshes during sign-in or stale
  tabs reconnecting produce a handful of 401s or a single `invalid_state`. The
  5 / 20 thresholds within a 15-minute window avoid false alarms while catching
  automated scanning.
- **No external input reflected into issue messages**: Unknown provider path
  segments and user-supplied query values are never interpolated into alert
  messages.

## Validation plan & acceptance criteria

Verify that an unseen category survives acknowledgement, invalid inputs preserve
the snapshot, secondary connections offer only log navigation, and a burst of
WebSocket rejections produces one threshold warning in the daemon log.

1. Unit tests for `OAuthAlertMonitor`: thresholds, sliding window expiry,
   bounded 512-entry flood cap with clean decay, per-code and all-code
   acknowledgement, re-triggering after acknowledgement, and PII exclusion.
2. Unit tests for `remote-oauth` routes, `session-store` eviction/disconnect
   callbacks, `bearerAuth` / WS upgrade rejection forwarding (primary-only),
   `POST /auth/oauth/alerts/ack` auth/CSRF/listener/validation gates,
   structured `daemonLog` entries, and `daemon-status` issue wiring.
3. Web Shell unit tests for `daemon-issue-navigation`, `OAuthSessionCard`
   (6-locale keys, `createdAt`/`lastSeenAt`, compact alert banner + ack,
   zero DOM when healthy or `showAlerts={false}`), and `DaemonStatusDialog`
   (rendering OAuth alerts, navigating to logs, inline ack clearing the issue).
4. Full build (`npm run build`), typecheck (`npm run typecheck`), lint, and
   isolated local `qwen serve` + fake OAuth provider E2E verification covering:
   healthy zero-issue baseline -> `not_authorized` / `provider_error` / probe
   spike -> `/daemon/status?detail=health` warning + `daemonLog` verification ->
   `POST /auth/oauth/alerts/ack` clearing -> new incident re-triggering.
