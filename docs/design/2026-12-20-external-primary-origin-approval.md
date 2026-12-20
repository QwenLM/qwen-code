# One-Click Cross-Origin Approval for Externally Configured `qwen serve`

[English](2026-12-20-external-primary-origin-approval.md) | [简体中文](2026-12-20-external-primary-origin-approval.zh-CN.md)

## Problem

When `qwen serve` starts with a non-loopback `--hostname` (for example `--hostname 0.0.0.0 --require-auth`), another Web Shell page that connects across origins receives `403 cors_origin_denied`. Before this change:

1. The source Web Shell (`packages/web-shell/client/components/StandaloneAuth.tsx`) told the operator to add the page origin under "Settings → Connections → Advanced connection settings → Additional page origins".
2. On an externally configured primary listener, `packages/cli/src/serve/routes/remote-access.ts` set `canManage: false`, so `packages/web-shell/client/components/RemoteAccessSettingsCard.tsx` hid the entire Advanced connection settings block.
3. `allowOriginCors` in `packages/cli/src/serve/auth.ts` recorded blocked origins only for the runtime `remote-access` listener, not for an externally configured `primary` listener.
4. Even when the runtime `remote-access` listener was active, the blocked origins list sat inside the collapsed `<details>` block instead of being immediately visible.

Operators had to edit startup scripts (`--allow-origin`) and restart the daemon, interrupting active sessions.

## Design

### 1. Operator-owned persistent setting: `serve.allowedOrigins`

- `packages/settings/src/config/settingsSchema.ts` adds `serve.allowedOrigins` (`string[]`, default `[]`, `requiresRestart: false`, `showInDialog: false`).
- `packages/settings/src/config/settingsUtils.ts` adds `{ section: 'serve', key: 'allowedOrigins' }` to `WORKSPACE_RESTRICTED_SETTINGS`.
- `packages/cli/src/serve/fast-path-settings.ts` reads `serve.allowedOrigins` only from operator-owned scopes (`system-defaults`, `user`, `system`) and reports workspace attempts in `ignoredWorkspaceKeys`.
- `packages/cli/src/serve/run-qwen-serve.ts` validates persisted entries with `parsePersistedAllowedOrigins` (exact `http:` / `https:` origins only, max 32, no paths, query, userinfo, or wildcards) and loads them only when `!isLoopbackBind(opts.hostname)` and either a bearer token or remote OAuth is configured. Plain loopback daemons and unauthenticated binds never apply persisted remote origins.

### 2. Live primary origin approval without restart

- `packages/cli/src/serve/primary-origin-approval.ts` provides shared `exactOrigins`, `RejectedOriginTracker` (max 8 entries, 30-minute TTL, canonical `http:`/`https:` origins only), `persistUserAllowedOrigins`, and `PrimaryOriginApprovalManager`.
- `packages/cli/src/serve/auth.ts` extends `MutableOriginAllowlist` with atomic group replacement (`set(key, origins, { webSocket })`) and `allowsExplicit(origin, { webSocket })` (always excluding `*` for WebSocket CSWSH protection). `allowOriginCors` adds `onPrimaryRejectedOrigin`.
- `packages/cli/src/serve/acp-http/index.ts` accepts `MutableOriginAllowlist` in `allowedOrigins` so approved origins immediately pass WebSocket upgrades as well as REST and SSE.
- `packages/cli/src/serve/server.ts` creates `PrimaryOriginApprovalManager` only when `!isLoopbackBind(opts.hostname) && authConfigured`, wires `onPrimaryRejectedOrigin` into `allowOriginCors`, shares `originAllowlist` with `mountAcpHttp`, and passes `primaryOrigins` into `mountLazyRemoteAccessRoutes`.
- `packages/cli/src/serve/routes/remote-access.ts` keeps `canManage` unchanged for enable/disable/token actions and introduces `canManageExternalOrigins` (`externallyConfigured && primaryOrigins !== undefined && listener.kind === 'primary' && requestWasAuthenticated(req)`):
  - `GET /remote-access`: returns `{ active: false, canManage: false, canManageOrigins: true, externallyConfigured: true, origins, staticOrigins, rejectedOrigins }` for authenticated external primary operators. Unauthorized and secondary-listener callers keep the trimmed `{ active, canManage: false, externallyConfigured }` payload.
  - `POST /remote-access/origins`: validates exact origins, persists to user `settings.json` before mutating memory (refusing to overwrite malformed user settings), updates REST and WebSocket allowlists immediately without disconnecting active sessions, and prunes newly allowed entries from `rejectedOrigins`. Startup `--allow-origin` entries stay read-only in `staticOrigins`.
  - `POST /remote-access/dismiss-rejected-origin`: removes one entry from `rejectedOrigins` without modifying allowed origins, supported for both live `remote-access` and external primary modes.

### 3. Web Shell approval UX and deep-link

- `packages/web-shell/client/components/RemoteAccessSettingsCard.tsx`:
  - Lifts blocked page origins out of `<details>` to the top of the card whenever `rejectedOrigins` is non-empty, with one-click **Allow** and **Dismiss** buttons.
  - Uses server-committed `status.origins` when clicking **Allow** so unsaved drafts in the Advanced textarea are never accidentally submitted.
  - Enables blocked-origin approval and the Advanced origins editor (without the port field or remote-access toggle switch) when `externallyConfigured && canManageOrigins`, displaying startup `--allow-origin` values as read-only.
- `packages/web-shell/client/components/StandaloneAuth.tsx`:
  - Links `origin-denied` and `cross-origin-blocked` failures directly to `${baseUrl}/settings?category=Connections` with clear action text (`Open target connection settings` / `打开目标连接设置`).
  - Keeps `network-or-cert` and `allowed-probe-failed` linked to `${baseUrl}`.
- `packages/web-shell/client/components/remote-access-approval-messages.ts` provides all five Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) and is excluded from `--mode transcript` builds so export-renderer bundle size does not grow.

## Security and Compatibility Constraints

- Workspace `.qwen/settings.json` files cannot set `serve.allowedOrigins`.
- Unauthenticated daemons and secondary listeners (`local-control`, `remote-access`) cannot view or mutate primary origins.
- Wildcard `*` and loopback port wildcards remain CLI-flag-only (`--allow-origin`) and are rejected by `exactOrigins` and `parsePersistedAllowedOrigins`.
- Existing `enable` / `disable` / `reveal` / `reset-token` routes remain blocked on externally configured primary daemons.
- Malformed user `settings.json` files are never overwritten; persistence fails cleanly without mutating the in-memory allowlist.

## Acceptance Criteria

1. A cross-origin browser request blocked by an authenticated `--hostname 0.0.0.0` daemon appears at the top of Settings → Connections on the target daemon within one poll cycle or on page open.
2. Clicking **Allow** persists the origin to user `serve.allowedOrigins`, immediately admits cross-origin REST, SSE, and WebSocket traffic without restarting or dropping active sessions, and survives a daemon restart.
3. Clicking **Dismiss** removes the pending blocked origin without allowing it.
4. Clicking the action button on a CORS-blocked `StandaloneAuth` screen opens `${baseUrl}/settings?category=Connections` directly.
5. Workspace settings, unauthenticated callers, and secondary-listener credentials cannot view or change primary allowed origins.
