# Session Overview Per-Workspace Live-State Coordination and Polling Fix

[English](2026-12-10-session-overview-live-state-polling.md) | [简体中文](2026-12-10-session-overview-live-state-polling.zh-CN.md)

- **Date:** 2026-12-10
- **Status:** Implemented — merged in [#19877](https://github.com/QwenLM/qwen-code/pull/19877) (`bb4f5395556`) on 2026-12-11

## Problem Statement

Opening the Web Shell Session Overview (`SessionOverviewPanel`) currently degrades into aggressive full-catalog and diagnostic polling against `qwen serve` even when the daemon supports `workspace_session_live_state` and an active live-state channel already covers the visible workspaces:

1. **`manageLiveState={false}` forces unconditional fallback in `App.tsx`.** `App.tsx` always mounts `<SessionOverviewPanel manageLiveState={false} />`. Inside `SessionOverviewPanel`, `liveStateActive = manageLiveState && liveStateEnabled` is therefore always `false`. Even when `WebShellSidebar` or the sidebarless poller in `App.tsx` is already polling `workspace_session_live_state`, the overview still enables `useStatusReport({ autoLoad: true, detail: 'full' })` (triggering an immediate and every-10s `GET /daemon/status?detail=full`) and registers 3-second (`LIST_POLL_MS`) catalog poll timers on primary and secondary workspace queries.
2. **All-or-nothing live-state adoption breaks on production daemons with a `kind: 'live'` workspace.** `SessionOverviewPanel` previously adopted live-state only when `visibleWorkspaces.every((entry) => entry.trusted && entry.kind !== 'live')`. Production daemons that advertise the internal Conversations runtime (`kind: 'live'`) or any untrusted workspace force the entire overview — including every trusted ordinary workspace — back to 3s full-page catalog polling and 10s `detail=full` status polling. Moreover, `daemon-status.ts` explicitly excludes internal live-conversation runtimes (`item.internal !== true`) from `detail=full`, so polling `detail=full` for a `kind: 'live'` workspace yields nothing.
3. **Filtered sidebar leaves secondary overview workspaces uncovered.** When `sidebarOptions.enabled === true`, `App.tsx` passed `onLiveStateWorkspaceCwdsChange={undefined}` and disabled its app-level live-state poller entirely. If the user filtered the sidebar to a single workspace or to `standalone` (or if an embedder supplied custom `sessionContent`), the remaining trusted workspaces shown in the Session Overview had no live-state coverage and fell back to 3s full-list polling.
4. **Standalone session polling lacks availability gating and idle backoff.** `reloadStandalone` ran a full paginated `listStandaloneSessionsPage` walk every 3 seconds regardless of whether any standalone session was active or whether `useDaemonAvailability()` reported the daemon unavailable.
5. **Idle catalog poll timers still armed under live-state coverage.** `SessionCatalogStore.schedulePollFromNow` scheduled timers even when `isWorkspaceLiveStateEnabled(workspaceCwd)` was already `true`, only skipping inside `requestBackground`.

## Goals

- Eliminate redundant `GET /daemon/status?detail=full` and 3s full-catalog polls whenever visible non-`live` workspaces are covered by live-state (whether owned by `WebShellSidebar`, `App.tsx`, or standalone `SessionOverviewPanel`).
- Make live-state adoption and fallback strictly **per-workspace** instead of all-or-nothing, so a `kind: 'live'` workspace or an untrusted workspace never degrades trusted ordinary workspaces.
- Fill live-state coverage gaps seamlessly in `App.tsx` when the sidebar is enabled but only covers a subset of the overview's pollable workspaces, with zero duplicate live-state requests and zero handoff flicker.
- Gate standalone session polling on daemon availability, slow idle standalone polling from 3s to 15s (`STANDALONE_IDLE_POLL_MS`) while keeping 3s (`LIST_POLL_MS`) for active standalone sessions, and refresh immediately on daemon recovery or tab visibility return.
- Prevent `SessionCatalogStore` from arming idle poll timers for workspaces already retained by live-state.

## Non-Goals / Scope Boundaries

- Do not alter the Session Overview Back button contract (`AppRuntimeAndPanels.test.tsx` explicitly asserts `createNewSession` on Back in workspace context).
- Do not modify `WebShellSidebar.tsx` (preserving its file-size ratchet headroom).
- Do not change the `useWorkspaceSessionLiveState` option shape (preserving existing `AppComposer.test.tsx` strict assertions).
- Do not redesign mobile card layout, PR filters, or bulk action UX in this slice (tracked for subsequent slices).

## Proposed Solution

### 1. Reactive live-state coverage tracking in `SessionCatalogStore`

In `packages/web-shell/client/session-catalog/session-catalog-store.ts`:

- Add `getWorkspaceLiveStateUserCount(workspaceCwd: string): number` returning the current retain count from `liveStateWorkspaceUsers`.
- Add `subscribeWorkspaceLiveState(listener: () => void): () => void` and `getWorkspaceLiveStateVersion(): number`.
  - Notify listeners when `retainWorkspaceLiveState` adds a retainer (including `0 -> 1` and `1 -> 2` so gap-fillers release immediately when another owner takes over).
  - On `retainWorkspaceLiveState` `0 -> 1`, clear any armed poll timers and `nextPollAt` on catalog entries for that `workspaceCwd`, and remove any queued background poll job (`PRIORITY.poll`) without waiters (updating `loading` to `entry.runningRevision !== undefined`) while preserving queued initial loads (`PRIORITY.initial`) so newly mounted subscribers are never stranded empty.
  - On release, defer the coverage notification into `queueMicrotask` so same-commit React handoffs do not flicker; notify when count drops to `0` (after existing cleanup and `resetPollSchedule`) or when a multi-owner release settles.
  - Notify and increment version inside `dispose()`.
- Guard `schedulePollFromNow(entry)` at entry: if `isWorkspaceLiveStateEnabled(entry.query.workspaceCwd)` is `true`, clear `nextPollAt` and return without arming a timer.

### 2. Reactive hooks in `session-catalog-hooks.ts` and per-workspace polling in `useOtherWorkspaceSessions.ts`

- In `packages/web-shell/client/session-catalog/session-catalog-hooks.ts`:
  - Export `useWorkspaceLiveStateCoverage(client: DaemonClient)` backed by `useSyncExternalStore` over `subscribeWorkspaceLiveState` / `getWorkspaceLiveStateVersion`, returning `{ version, isEnabled, getUserCount }`.
  - In `useSessionCatalogQueries`, compute a stable per-query `pollMask` string from `pollQueries` when `pollIntervalMs !== undefined` and include `pollMask` in `subscribe` dependencies so dynamic per-workspace coverage changes re-subscribe cleanly without recreating subscriptions on unrelated renders.
- In `packages/web-shell/client/hooks/useOtherWorkspaceSessions.ts`:
  - Accept an optional third parameter `shouldPollWorkspace?: (workspaceCwd: string) => boolean` and forward it to `useSessionCatalogQueries`'s `pollQueries`.

### 3. Seamless gap-filling in `App.tsx` without touching `WebShellSidebar.tsx`

In `packages/web-shell/client/App.tsx` and the extracted pure helper `packages/web-shell/client/session-catalog/app-live-state-workspaces.ts`:

- Subscribe to `useWorkspaceLiveStateCoverage(workspace.client)`.
- Track the exact set of cwds currently retained by `App.tsx`'s own `useWorkspaceSessionLiveState` in a ref (`appRetainedLiveStateRef`) updated in a paired `useEffect` immediately after `useWorkspaceSessionLiveState`.
- Compute `appLiveStateWorkspaceCwds` via `resolveAppLiveStateWorkspaceCwds`:
  - When `!sidebarOptions.enabled`: keep the existing sidebarless target union (`splitPaneWorkspaces ∪ overviewLiveStateWorkspaceCwds ∪ activeSessionWorkspace`), and also handle legacy single-workspace daemons without `capabilities.workspaces` when `connection.workspaceCwd` is an absolute path in `targets`.
  - When `sidebarOptions.enabled`: include only `overviewLiveStateWorkspaceCwds` that are trusted non-`live` absolute-path workspaces (or legacy `connection.workspaceCwd` when `workspaces` is empty) **and** not covered by another live-state owner (`liveStateCoverage.getUserCount(cwd) <= selfCount`, where `selfCount` is `1` if `appRetainedLiveStateRef` currently holds `cwd` for the same client, else `0`).
- Always pass `onLiveStateWorkspaceCwdsChange={reportOverviewLiveStateWorkspaceCwds}` and `hostLiveStateWorkspaceCwds={appLiveStateEnabled ? appLiveStateWorkspaceCwds : undefined}` to `<SessionOverviewPanel />`.

Why this avoids oscillation and duplicate channels:

- When `WebShellSidebar` already covers `/wsA` (`userCount = 1`, `selfCount = 0`), `1 <= 0` is `false`, so `App.tsx` skips `/wsA` (zero duplicate requests).
- When `WebShellSidebar` omits `/wsB` (e.g., filtered to `/wsA`), `userCount = 0`, `selfCount = 0`, so `App.tsx` adopts `/wsB`. After commit, `userCount = 1`, `selfCount = 1`, and `1 <= 1` stays `true` (stable, no oscillation).
- When `WebShellSidebar` later switches back to `all` and retains `/wsB`, `userCount` becomes `2` while `selfCount` is `1`. `2 <= 1` becomes `false`, so `App.tsx` releases `/wsB` cleanly while `WebShellSidebar` keeps `userCount = 1`.

### 4. Per-workspace coverage, status gating, and standalone polling in `SessionOverviewPanel.tsx`

In `packages/web-shell/client/components/SessionOverviewPanel.tsx`:

- Unify live-state target selection into `pollableLiveStateWorkspaceCwds`:
  - Legacy single-workspace (`!workspaceCatalogAdvertised`): `legacyCwd ? [legacyCwd] : []`.
  - Multi-workspace (`workspaceCatalogAdvertised`): `visibleWorkspaces.filter((entry) => entry.trusted && entry.kind !== 'live' && isAbsolutePath(entry.cwd)).map((entry) => entry.cwd)`.
- Report `pollableLiveStateWorkspaceCwds` via `useLayoutEffect` (and clear to `[]` on unmount) so `App.tsx` computes `hostLiveStateWorkspaceCwds` synchronously before child `useEffect` hooks arm `useStatusReport` or catalog fallback polls — eliminating first-frame race fetches.
- When `manageLiveState` is `true` and `workspace_session_live_state` is supported, run `useWorkspaceSessionLiveState` for `pollableLiveStateWorkspaceCwds` even if a `kind: 'live'` or untrusted workspace is also present.
- Define per-workspace coverage:
  `isWorkspaceCoveredByLiveState(cwd)` is `true` when `(ownLiveStateActive && pollableSet.has(cwd)) || hostLiveStateSet.has(cwd) || liveStateCoverage.isEnabled(cwd)`.
- Apply per-workspace coverage to all three fallback paths:
  1. `useScopedSessions`: `pollIntervalMs: scopedCoveredByLiveState ? undefined : LIST_POLL_MS`.
  2. `useOtherWorkspaceSessions`: pass `shouldPollWorkspace = (cwd) => !isWorkspaceCoveredByLiveState(cwd)`.
  3. `useStatusReport({ autoLoad: needsFullStatusReport, detail: 'full' })` and its 10s interval: `needsFullStatusReport` is `true` only when `!visibleWorkspaces ? !scopedCoveredByLiveState : visibleWorkspaces.some((entry) => entry.kind !== 'live' && !isWorkspaceCoveredByLiveState(entry.cwd))`. When `needsFullStatusReport` is `true` in a mixed setup, filter `statusReport.full.sessions` to exclude already-covered workspaces so stale 10s status data cannot override fresher live-state flags.
- Standalone polling:
  - Gate `reloadStandalone` on `available` and `availability.getSnapshot() === 'available'`, ignoring `isDaemonUnavailableError` noise during disconnects.
  - Refresh immediately when `available` recovers or when `document` transitions from hidden to visible.
  - Separate initial/availability reload from the interval timer so switching between `LIST_POLL_MS` (3s when any standalone session is active or awaiting approval/question) and `STANDALONE_IDLE_POLL_MS` (15s when idle/empty) never cancels an in-flight walk or triggers a duplicate initial fetch.

## Constraints and Risks

- **Mocked live-state hooks in unit tests:** `SessionOverviewPanel.test.tsx` mocks `useWorkspaceSessionLiveState` (so `ownLiveStateActive` does not call `catalogStore.retainWorkspaceLiveState` in unit tests). Checking `ownLiveStateActive && pollableSet.has(cwd)` alongside `catalogStore` ensures both unit-mocked and real runtime paths behave identically.
- **No silent freeze when `manageLiveState={false}` without an active host poller:** If an embedder passes `manageLiveState={false}` without running any live-state poller (neither `WebShellSidebar` nor `hostLiveStateWorkspaceCwds`), `isWorkspaceCoveredByLiveState` returns `false` and the panel safely falls back to catalog and full-status polling.
- **File-size ratchets:** `App.tsx` is at 31,411 lines against its 31,414-line ceiling (3 lines of headroom); future work on `App.tsx` should extract helpers into dedicated modules. `WebShellSidebar.tsx` is intentionally untouched to preserve its ratchet ceiling, so filtered-sidebar gap-filling is handled at the `App.tsx` coordinator layer rather than by changing sidebar retention.

## Validation Plan & Acceptance Criteria

1. **Unit tests (`packages/web-shell`):**
   - `session-catalog-store.test.ts`: verify live-state coverage subscriptions (`0 -> 1`, `1 -> 2`, `2 -> 1`, `1 -> 0`, same-commit handoff, `dispose()`), `getWorkspaceLiveStateUserCount`, and that poll timers are cleared on retain and not armed by `schedulePollFromNow` while retained.
   - `useOtherWorkspaceSessions.test.tsx`: verify per-workspace `shouldPollWorkspace` filtering and dynamic re-subscription when coverage changes.
   - `SessionOverviewPanel.test.tsx`: verify per-workspace live-state adoption with mixed `kind: 'live'` / untrusted workspaces, `manageLiveState={false}` with real store coverage vs uncovered fallback, `hostLiveStateWorkspaceCwds` zero-race handoff, filtered `statusReport.full.sessions` preventing stale overwrite of covered workspaces, and standalone availability gating + 15s idle / 3s active adaptive polling + visibility refresh.
   - `AppComposer.test.tsx` & `AppRuntimeAndPanels.test.tsx`: verify `App.tsx` skips workspaces already covered by the sidebar, fills uncovered overview workspaces when the sidebar covers a narrower set, releases cleanly once the sidebar retains them, and preserves all existing sidebarless and Back-button contracts.
2. **Real daemon + browser E2E verification:** Run against a real `qwen serve` instance (multi-workspace + live/standalone) and observe HTTP access traffic while the Session Overview is open, confirming zero `GET /daemon/status?detail=full` and zero 3s full-list catalog polls for live-state-covered workspaces.
3. **Full build & static checks:** `npm run build`, `npm run typecheck`, ESLint (`--max-warnings=0`), oxlint, Prettier, and repo TS file-size ratchet check all pass.

## Verified Local Results

- **Unit tests (Node 22, rebased on `c9ed0b90d72`):** 9 test files, **649/649** passed (`app-live-state-workspaces.test.ts`, `session-catalog-store.test.ts`, `session-catalog-hooks.test.tsx`, `workspace-session-live-state.test.tsx`, `useOtherWorkspaceSessions.test.tsx`, `SessionOverviewPanel.test.tsx`, `AppComposer.test.tsx`, `AppRuntimeAndPanels.test.tsx`, `App.custom-sidebar.test.tsx`).
- **Real isolated multi-workspace `qwen serve` + Chromium A/B (2 trusted workspaces + Conversations runtime, desktop sidebar showing all workspaces, 20s steady-state window after 3s mount settle):**
  - `GET /daemon/status?detail=full` (mount + 20s steady): **3 → 0 (-100%)** (1 on mount + 2 in steady window before; 0 after)
  - Idle `SessionOverviewPanel` standalone polls (`GET /standalone/sessions?size=50&archiveState=active`): **6 → 1 (-83.3%)** (3s before → 15s idle backoff after)
  - Total daemon HTTP requests in 20s steady window: **28 → 16 (-42.9%)**
  - `POST /sessions/live-state`: **4 → 4** (single consolidated 5s batch channel, zero duplicate channels)
  - `SessionOverviewPanel` `size=1000` catalog polls: **0 → 0** in the all-workspaces sidebar case (previously suppressed late in `requestBackground` while still arming idle 3s timers; uncovered filtered-sidebar and mixed `kind: 'live'` / untrusted cases are covered by unit tests)
  - Browser `pageerror`: **0 → 0**
- **Static & build gates:** Full monorepo `npm run build` and `npm run typecheck`, `oxlint`, `eslint --max-warnings=0`, `prettier --check`, and `scripts/ts-file-size-ratchet.mjs` (0 violations on all touched files; `App.tsx` at 31,404 / 31,414 lines at this round's head; the 2 unrelated `origin/main` violations in `sessionService.ts` and `run-qwen-serve.ts` observed at this stage were fixed upstream by #19880).
- **Playwright smoke E2E (Chromium):** `compact overview distinguishes states and filters checkbox selection @smoke` and `details button supports keyboard and Escape restores focus without navigating @smoke` passed in isolated runs (full 14-test serial spec hit host load ~137 Vite cold-start timeouts and was not completed in full locally).

### Review Follow-Up Verification (Merged `origin/main` `7bdee4b1cb`)

- **Unit tests (Node 22):** 9 test files, **653/653** passed (adding coverage for queued `PRIORITY.poll` drop vs `PRIORITY.initial` preservation on retain, cross-workspace retain timer isolation, `DaemonUnavailableError` and mid-disconnect warning suppression, `isWaitingForPermission` and `isWaitingForUserQuestion` fast-cadence triggers, active-to-idle 15s decay, `hostLiveStateWorkspaceCwds` withdrawal to `undefined` and per-workspace isolation without store retainers, and synchronous `availability.getSnapshot()` gating).
- **Mutation verification:** **12/12** single-point mutants KILLED across all 8 review items, Verify M5/M8, and the `PRIORITY.initial` safeguard, with byte-identical SHA-256 restore checks.
- **Real isolated multi-workspace `qwen serve` + Chromium (4 live scenarios, 0 `pageerror`, 0 `console.error`):**
  - All workspaces (20s steady): `detail=full` = **0**, `size=1000` catalog polls = **0**, idle standalone = **1**, consolidated live-state = **4**, total steady requests = **16**.
  - Sidebar filtered to `ws-a` with Session Overview open (12s steady): `detail=full` = **0**, `size=1000` catalog polls = **0**, `ws-a` live-state = **3** (sidebar), `ws-b` live-state = **2** (`App.tsx` gap-filler, zero duplicate `ws-a`).
  - Sidebar switched back to All workspaces (10s steady): `detail=full` = **0**, live-state = **2** (clean handback to single consolidated batch channel).
  - Manual Refresh and tab visibility return: `detail=full` = **0** in both, immediate standalone refresh observed in both.
- **Static & build gates:** Full monorepo `npm run build` and `npm run typecheck`, `oxlint`, `eslint --max-warnings=0`, `prettier --check`, and `scripts/ts-file-size-ratchet.mjs` (4,105 production files, 0 violations; `App.tsx` at 31,406 / 31,414 lines) all passed.

### Round 3: Mount-Time Coverage Declaration (Merged `origin/main` `ba2942d2881`)

Review round 2 (R2-1, confirmed by a maintainer) showed the layout-phase report alone cannot prevent the mount-time request: `useDaemonResource` arms its fetch from a passive effect (`useDaemonResource.ts:99-102`), and React flushes the first commit's passive effects before the re-render that the report schedules. With the sidebar covering only a subset, one `GET /daemon/status?detail=full` still fired per overview open and its result was then discarded as covered.

- **Rejected alternative (measured):** holding the first auto-load for one commit (`handoffSettled`) does not fix it. A host that answers later than one commit still sees `autoLoad: true` on the second commit; the regression test written for exactly that sequence stayed red. Deferring until the host answers would instead freeze genuinely uncovered hosts, so the deferral was reverted.
- **Adopted fix:** `App.tsx` declares the overview's coverage itself. `resolveAppLiveStateWorkspaceCwds` takes `overviewOpen` (`activePanel === 'sessions'`) and `lockedWorkspaceCwd`, and derives the panel's pollable scope with the panel's own predicates (host lock, `primary || trusted`, `trusted`, `kind !== 'live'`, absolute path), unioned with the reported set. The host prop therefore covers the gap on the panel's **first commit**, so no request is armed. `activePanel` and `initialConnectionsSettingsCategory` are declared above the coordination block for this reason; behaviour with `overviewOpen: false` is unchanged.
- **Per-index poll reconciliation (P3):** `useSessionCatalogQueries` keeps `subscribe` independent of `pollMask` and reconciles only the indices whose poll bit flipped, so untouched workspaces keep their own poll schedule and refresh state instead of being torn down and re-fetched.
- **Doc parity (P3):** the stale line count in both language versions is now scoped to the round that measured it.

Verification at this round's head:

- **Unit tests (Node 22):** 9 files, **660/660** passed, adding: gap coverage declared on the panel's first commit; the genuinely uncovered workspace still arms exactly one load; the open-overview scope derivation (host lock, trust/kind/absolute filters, legacy cwd, closed overview); live/untrusted/relative exclusion in sidebarless mode; and untouched queries keeping their own poll schedule across a single bit flip.
- **Mutation verification:** **8/8** single-point mutants KILLED with byte-identical SHA-256 restores — App wiring, `overviewOpen` honoured, host lock, trust/kind/absolute filters, host coverage set, "unknown ≠ covered", full fan-out re-subscribe, and disabled reconciliation.
- **Real browser single-variable A/B** (same isolated multi-workspace `qwen serve` binary and fixture, recording started **before** the overview click; only the two R2-1 files differ):
  - Pre-fix build: `detail=full` at mount = **1** (defect reproduced).
  - This head: `detail=full` at mount and across the 12s window = **0**.
- **Real browser scenarios at this head (0 `pageerror`, 0 `console.error`):** all workspaces 20s steady (`detail=full` 0, steady `size=1000` polls 0, idle standalone 1, live-state 4, total 16); filtered sidebar + overview open (`detail=full` 0, mount `size=1000` loads 4 then **0** steady polls, `ws-a` live-state 4 from the sidebar, `ws-b` live-state 4 from the gap-filler); handback to all workspaces (`detail=full` 0, steady polls 0, consolidated channel); manual Refresh and visibility return (`detail=full` 0, standalone refreshed in both).
- **Static & build gates:** full monorepo `npm run build` and `npm run typecheck`, `oxlint`, `eslint --max-warnings=0`, `prettier --check`, `scripts/ts-file-size-ratchet.mjs` (4,105 files, 0 violations; `App.tsx` 31,411 / 31,414) all passed.
