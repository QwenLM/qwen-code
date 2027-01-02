# Web Shell Stale-Client Version Mismatch Reload Prompt

[English](2026-12-16-web-shell-client-version-reload-prompt.md) | [简体中文](2026-12-16-web-shell-client-version-reload-prompt.zh-CN.md)

## Status

Proposed / Implemented on `feat/web-shell-client-version-banner` (2026-12-16).

## Problem Statement

When a `qwen serve` daemon upgrades in place (for example `0.30.2` -> `0.30.3`),
only the browser tab that clicked **Update** in `UpdateControl` reloads itself.
Other already-open browser tabs and backgrounded mobile home-screen PWAs keep
executing the pre-upgrade JavaScript bundle in memory.

Because the sidebar version indicator reads `capabilities.qwenCodeVersion` from
the upgraded daemon, those stale tabs display the new daemon version while
still running old client code. Users can hit already-fixed client bugs (such as
the pre-`0.30.3` `modelServiceId` workspace session guard) while believing they
are on the new release.

## Current State

- `vite.config.ts` injects `__WEB_SHELL_VERSION__` from
  `packages/web-shell/package.json` at build time, but runtime code only uses it
  for `sw.js` cache naming and legacy transcript export URLs.
- `UpdateControl` polls `GET /daemon/update` every 60 seconds and only reloads
  when `restarting !== null` (the tab that initiated the restart). Idle polls on
  other tabs ignore `currentVersion` changes.
- `DaemonWorkspaceProvider` listens to `visibilitychange` and only triggers
  `availability.check(true)` when the connection state is `unavailable` or
  `auth-required`. A background tab or suspended iOS PWA that misses a fast
  daemon restart never re-fetches `/capabilities` on returning to the
  foreground.

## Goals

1. Detect when a daemon-served Web Shell page is running a stale frontend bundle
   relative to the connected same-origin daemon.
2. Surface a compact, dismissible reload banner with both the updated daemon
   version and the running page version so the mismatch is obvious.
3. Ensure backgrounded tabs and mobile PWAs discover daemon upgrades promptly
   when returning to the foreground or during existing idle update polls without
   adding extra background timers.
4. Avoid false positives in development (`vite dev`), unit tests, E2E/visual
   fixtures, Tauri Desktop shells, cross-origin remote daemons, library
   embedders, and Managed mode.
5. Preserve authentication safety: never offer a one-click reload when the page
   relies on a memory-only daemon token that would not survive reload.

## Scope Boundaries

- **In scope**:
  - Pure version-comparison and mismatch detection logic
    (`client-version-mismatch.ts`).
  - Compact top banner (`ClientVersionBanner.tsx`) and 5-locale component
    messages (`client-version-messages.ts`).
  - Throttled foreground conditional `GET /capabilities` re-sync in
    `DaemonWorkspaceProvider.tsx`.
  - Idle daemon-version-change notification from `UpdateControl.tsx` wired in
    `WebShellSidebar.tsx`.
- **Out of scope**:
  - Automatic silent page reload (would interrupt active drafts, reading, or
    approval dialogs).
  - Daemon API or `/capabilities` schema changes.
  - Desktop App (Tauri) native updater flow.

## Proposed Solution

### 1. Eligibility Gate

Mismatch detection only activates when all of the following hold:

- `StandaloneContext` is `true` (daemon-served HTML shell, not a third-party
  library embedder importing `@qwen-code/web-shell`).
- `!isDesktopShell()` (not inside packaged Tauri Desktop shell).
- `!managedMode` (not connected to Managed agent mode).
- `!developmentMode` (not running under `vite dev`; both detection tracks are
  disabled in development mode).
- `isPageOriginDaemon(baseUrl)` is `true` (reloading the current page actually
  fetches assets from the upgraded daemon rather than a different origin).

### 2. Two-Track Mismatch Detection

For an eligible same-origin daemon, `detectClientVersionMismatch` evaluates two
tracks against the normalized `daemonVersion` (preferring
`workspace.capabilities?.qwenCodeVersion`, falling back to
`connection.capabilities?.qwenCodeVersion`, ignoring empty strings and
non-version placeholders such as `unknown`):

1. **Runtime drift (`runtime_drift`)**: Record the first valid daemon version
   observed for the current daemon origin (`baselineDaemonVersion`). If a later
   capabilities update reports a different valid version (upgrade or rollback)
   and the baked `clientVersion` does not already equal `daemonVersion`, report
   a mismatch (`pageVersion = clientVersion ?? baselineDaemonVersion`) with
   neutral wording that covers both upgrade and rollback.
2. **Stale production bundle (`stale_bundle`)**: Read `__WEB_SHELL_VERSION__`. If both
   `daemonVersion` and `clientVersion` are valid SemVer 2.0.0 strings and
   `compareSemver(daemonVersion, clientVersion) > 0`, report a mismatch
   immediately on first load (catching pages restored from stale caches or
   opened after an upgrade). Older mock versions in E2E/preview suites (such as
   `0.0.0-e2e`, `0.24.4`, `0.29.9`) satisfy `compareSemver <= 0` and do not
   trigger false banners.

### 3. Freshness Signals Without Extra Timers

- **Foreground conditional refresh**: In `DaemonWorkspaceProvider.tsx`, track
  when `capabilities` last synced and whether the document was hidden. When
  `visibilitychange` transitions from `hidden` to `visible` while
  `availability` is `available` and at least `30_000 ms` have elapsed since the
  last sync, issue a passive `client.capabilities()` request (which already uses
  `If-None-Match` / `304 Not Modified`). A passive request is skipped while an
  explicit `refreshCapabilities` is in flight, and any superseded passive
  response is discarded via generation checks so explicit refresh always wins;
  passive errors do not flip workspace `status` to `'error'`.
- **Idle `UpdateControl` sync**: When `UpdateControl` is not restarting and its
  existing 60-second `daemonUpdateStatus()` poll observes a `currentVersion`
  different from the last known version, it invokes an optional
  `onDaemonVersionChanged` callback (once per observed version), which
  `WebShellSidebar` wires to `workspace.refreshCapabilities()`.

### 4. Banner UI & Auth-Safe Reload

`ClientVersionBanner` mounts next to `DaemonConnectionBanner` in `App.tsx`:

- Hidden whenever `availability !== 'available'` so offline and reload banners
  never stack.
- Single compact horizontal strip (`py-1.5 text-xs`) on desktop and responsive
  wrap with `>= 44px` (`min-h-11 sm:min-h-7`) tap targets on mobile.
- Computes
  `canReload = !(workspace?.token || getDaemonToken(baseUrl)) || hasReloadSurvivableDaemonToken()`.
  When reload-safe, displays a **Reload** button calling
  `window.location.reload()`. When the page holds a memory-only token that
  cannot survive reload, omits the button and shows a short instruction to
  reopen via the access link.
- Dismiss button (`×`) hides the banner for the currently observed
  `(daemonOrigin, daemonVersion)` pair; a subsequent upgrade to a newer version
  re-displays the banner.
- Localized in `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` via component-local
  `client-version-messages.ts` so the transcript export bundle byte budget is
  unaffected.

## Design Decisions and Rationale

- **Component-local messages instead of shared `i18n.tsx`**: Adding keys to the
  shared catalog requires transcript stubs to avoid growing the exported HTML
  bundle in `packages/web-templates`. A dedicated `client-version-messages.ts`
  module typed with `satisfies Record<WebShellLanguage, ...>` guarantees 5-locale
  completeness at compile time with zero impact on transcript exports.
- **Passive foreground refresh separate from `refreshCapabilities()`**:
  `refreshCapabilities()` intentionally sets `status = 'error'` on failure for
  explicit mutations. Keeping the visibility-triggered sync passive prevents
  transient wake-from-sleep network errors from tearing down a healthy view.
- **No silent auto-reload**: Unsolicited reloads discard unsent composer drafts
  and disrupt active reading or approvals.

## Constraints and Risks

- If a daemon restarts without changing `qwenCodeVersion` (for example a local
  rebuilt dev binary with the same version string), version-based detection does
  not trigger.
- In production bundles where `packages/web-shell/package.json` is kept in sync
  with `packages/cli/package.json` at release time, `stale_bundle` reliably
  detects any upgrade to a strictly higher SemVer.

## Validation Plan

1. Unit tests (`vitest`) for:
   - `client-version-mismatch.test.ts`: SemVer ordering (core + prerelease),
     placeholder filtering, all eligibility gates including `developmentMode`,
     Track 1 upgrade/rollback, Track 2 stale bundle vs E2E older versions, and
     client-already-matches suppression.
   - `client-version-messages.test.ts`: 5-locale parity and `zh-TW`
     no-Simplified-only-glyph check.
   - `ClientVersionBanner.test.tsx`: rendering in EN and ZH-CN, Reload action,
     memory-only token fallback, dismissal scoped to version, re-appearance on
     subsequent version bump, suppression while offline / desktop / remote /
     non-standalone / managed.
   - `UpdateControl.test.tsx`: `onDaemonVersionChanged` fires once per idle
     version change, does not fire during active restart even when polled and
     rendered versions differ, and resets dedupe after `currentVersion` catches
     up.
   - `capabilities-foreground-refresh.test.tsx`: throttled conditional refresh
     on `hidden -> visible`, visible-only event does not fetch, passive failure
     non-clobbering, explicit `refreshCapabilities` in-flight skips passive and
     wins over passive responses.
2. Build, typecheck, ESLint, and Prettier across `packages/web-shell` and
   dependent packages.
3. Real-environment verification: build production `packages/web-shell` served
   via `vite preview` / real headless Chromium with a mock/real daemon scenario
   upgrading `qwenCodeVersion` from `0.30.2` to `0.30.3`, verifying the banner
   appears on desktop and mobile (390px) viewports with `>= 44px` mobile tap
   targets and triggers a clean reload.

## Acceptance Criteria

- [ ] Already-open same-origin Web Shell tabs show `ClientVersionBanner` after
      the daemon upgrades and capabilities sync (via outage recovery, foreground
      `visibilitychange`, or idle `UpdateControl` poll).
- [ ] Stale production bundles opened against a strictly newer same-origin
      daemon show `ClientVersionBanner` immediately on initial capabilities load.
- [ ] No banner appears in `vite dev`, unit tests, E2E older-version fixtures,
      Desktop shell, cross-origin remote daemon mode, library embedders, or
      Managed mode.
- [ ] One-click Reload is suppressed when auth relies on a non-reload-survivable
      in-memory token.
- [ ] All 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) are complete and
      verified by unit tests.
