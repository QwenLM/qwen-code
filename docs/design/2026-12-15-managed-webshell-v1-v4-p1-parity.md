# Managed Web Shell V1–V4 Cross-Mode P1 Parity

[English](2026-12-15-managed-webshell-v1-v4-p1-parity.md) | [简体中文](2026-12-15-managed-webshell-v1-v4-p1-parity.zh-CN.md)

Status: Proposed (implementing in branch `fix/managed-webshell-v1-v4-p1-parity-3fe1f3`)
Date: 2026-12-15

## Problem Statement

After shared sidebar (`sidebar-core`) and shared right-panel (`RightPanelShell`)
slices S1–S8 landed on `main`, cross-mode acceptance checks V1–V4 against Daemon,
Unified Web Shell (Managed mode), and Standalone `ManagedAgentWebShell` surfaced
four clusters of high-frequency daily P1 parity gaps:

1. **V3 Trajectory data completeness & lifecycle bugs**:
   - Managed trajectory shows `—` for elapsed time, active time, model time,
     request count, and tokens (`input → output`), and the overview strip reports
     that timings have no start timestamps (`trajectory.noStart`).
   - Tool calls with only a `title` (no explicit `name`/`toolName`) fail to pair
     executor-measured duration.
   - Live tool overlays can stay stuck in the running state when a turn settles
     without an immediately available activity measurement.
   - Background turn settlement pulls readers viewing an older history page back
     to the latest page.
   - Switching back to Daemon mode leaves the Managed trajectory SSE stream and
     transcript refreshes active in the hidden keep-alive page.

2. **V1 Sidebar parity**:
   - Search dialog in unified mode treats Managed results as an opaque DOM slot,
     causing conflicting "No sessions found" empty states, broken keyboard
     navigation (`ArrowDown`/`Enter`), and missed matches on workspace names
     (affecting both unified and standalone search).
   - Archived view search and workspace filters ignore Managed archived sessions.
   - Sidebar workspace filter omits Managed workspaces and leaks unfiltered
     Managed workspaces when filtering by a local workspace.
   - Unified mobile sidebar renders a desktop `DropdownMenu` instead of the
     mobile action-sheet `Drawer` for Managed sessions because the portaled
     Managed subtree does not receive `ManagedSheetContext`.
   - Managed session `Rename` disappears from the sidebar menu whenever the
     unified shell is viewing a Daemon session (`interactive === false`).

3. **V2 Right panel & terminal parity**:
   - Managed terminal opens as a standalone modal `Dialog` that remains visible
     over Daemon views after switching modes, and unconditionally sends
     `{ type: 'release' }` on unmount, killing live PTYs on session/tab switch.
   - Docked Managed right panel is hardcoded to `420px`, lacks drag-to-resize,
     lacks docked fullscreen toggle + `Escape` exit, and loses width/open state
     across closes and reloads.
   - Transcript-only sessions (without `artifacts` or `diagnostics` capabilities)
     hide the right-panel entry, making the Trajectory panel unreachable.

4. **V4 Usage & context parity**:
   - Clicking the Managed composer footer usage readout opens the legacy
     `ManagedDiagnosticsPanel` modal instead of the shared right-panel
     `Usage & Time` tab.
   - Switching away from a Managed session or back to Daemon mode leaves
     `ComposerUsageStats` and hidden right-panel tabs (`ManagedUsageTab`,
     `ManagedContextUsagePanel`, `ManagedTrajectoryView`) polling in the
     background.
   - Managed output speed omits `totalOutputSpeedDurationMs` and falls back to
     legacy generation-only throughput (`outputTokens / generationMs`), diverging
     by ~60% from Daemon effective output speed (`outputTokens / (ttftMs + generationMs)`)
     and disabling the Effective/Generation trend toggle.

## Scope Boundaries

Out of scope for this slice (owned by parallel dogfooding slices):

- Stop button / `Esc` cancellation, approval/question 0px layout, and mobile
  keyboard / double `.chatPane` lift in `ManagedSessionsPage.tsx` (P1-4).
- Local-to-Managed workspace one-click import (P2-1).
- Mission control / PR fleet aggregation (P3-2).
- Fork to Managed (P3-3).
- Persisted `managed-hosted-model-usage-v2` storage schema changes (all fixes
  preserve backward-compatible wire and persistence contracts).

## Proposed Solution

### 1. V3 Trajectory Completeness & Lifecycle

- **Recorded tool start timestamps**: Read `item.requestedAt` from
  `diagnostics.listActivity({ kind: 'tools' })` (falling back to the earliest
  recorded transcript `event.at` for that `callId` when `requestedAt` is absent)
  and attach `startedAt` onto tool timing frames so `summarizeTrajectory` and
  `buildTimeline` compute real `elapsedMs`, `activeMs`, and timeline bars.
- **Title-only tool pairing**: When a transcript tool item carries only `title`
  (no distinct `name`/`toolName`), apply the authoritative `toolName` from the
  matched activity invocation onto the projected tool frame so `buildTrajectory`
  pairs its `durationMs` cleanly.
- **Model requests and token aggregation from `session-stats/query`**:
  Extract `managed-trajectory-stats.ts` to read `diagnostics.getStatistics`
  alongside transcript pages:
  - Project recorded `statistics.recent[]` samples with `source === 'main'`
    into standard `request` timing frames (`startedAt = Math.max(0, sample.at - sample.durationMs)`,
    `durationMs`, `ttftMs`, `model` resolved via `statistics.models`, `status`),
    attaching per-row usage only when the session has a single main request with
    both prompt and candidate token counts known. Samples are partitioned across
    loaded pages by start time: an older page owns `[pageMin, newerPageMinAt)`
    using the next newer page's earliest timed event cached from the prior read,
    the newest page owns `[pageMin, +inf)`, and a cold history page without a
    cached newer bound falls back to `[pageMin, pageMax]`, so boundary requests
    are neither dropped into timestamp gaps nor duplicated across pages.
  - Pass a verified session-level `summarySupplement` (real `tokens` with
    input/output/cached totals and reporting counts derived from `usageKnown`,
    `mainRequestMs`, `requestCount`, and `requestFailures` from `sources.main`
    / `totals`) when the current window
    covers the full session (`mode === 'latest' && !truncated`), and set
    `requestRecordsAvailable` to `true` whenever `statistics` is available
    (`schemaVersion === 1`).
- **Live settlement, history preservation, and visibility gating**:
  - In `createManagedTrajectoryLiveFeed`, track every observed started call on
    turn settlement: emit measured `phase: 'ended'` frames when activity
    duration is present, and signal `onTurnSettled({ resetLiveOverlays: true })`
    when any started call settles without an activity measurement so
    `ManagedTrajectoryView` resets the live store without fabricating durations
    or leaving overlays stuck in running state.
  - In `TrajectoryPanel`, ignore automatic `refreshRevision` reloads while
    `windowMode === 'history'`.
  - Gate `ManagedTrajectoryView` live subscriptions and refreshes on `active`.

### 2. V1 Sidebar Alignment

- **Unified search results & workspace-name matching**:
  - Update `ManagedWorkspaceNavigation` search filtering to match workspace
    labels (`name`, `cwdRelative`, `workspaceId`) in addition to session titles
    and IDs, expanding matching workspaces in both unified and standalone modes.
  - Surface structured Managed navigation metadata from `ManagedSessionsPage`
    to `App` / `WebShellSidebar` via `managed-sidebar-bridge.ts`, rendering
    matching Managed sessions as first-class `role="option"` items inside
    `SessionSearchDialog`'s listbox with full `ArrowUp`/`ArrowDown`/`Enter`
    navigation, accurate combined empty-state checks, and close-on-select.
- **Archived view filtering**:
  - Pass `searchQuery`, `workspaceFilter`, and resolved workspace names into
    `ManagedArchivedSessions`; filter Managed archived rows strictly by query
    and workspace (`all` or `managed:<workspaceId>`, hiding when a local
    workspace is selected) and include Managed archived workspaces in
    `archivedWorkspaceOptions`.
- **Sidebar workspace filter**:
  - Add Managed workspaces (`managed:<workspaceId>`) to `SessionSortMenu`
    workspace options. Selecting a local workspace hides Managed workspaces;
    selecting a Managed workspace hides local workspaces and filters
    `ManagedWorkspaceNavigation` to that workspace.
- **Mobile action sheet**:
  - Provide `ManagedSheetContext.Provider` inside `ManagedSessionsPage` driven
    by the host's mobile action-sheet state (matching `useTouchSidebarActions`),
    so portaled unified mobile rows open the action-sheet `Drawer` instead of a
    desktop `DropdownMenu`.
- **Managed Rename availability**:
  - Gate `useManagedSessionRename` on `provider.renameSession` and per-session
    capabilities rather than `interactive`, so sidebar rows retain the `Rename`
    action even while viewing a Daemon session; `SessionRenameDialog` portals to
    `useWebShellPortalRoot()` and commits via `/api/agent/web-shell/v1/sessions/rename`.

### 3. V2 Right Panel & Terminal Alignment

- **Terminal as a right-panel contribution with detach vs. explicit release**:
  - Add an `embedded` mode and explicit-release hook to `ManagedTerminalPanel`.
    Passive unmount (mode switch, session switch, drawer close, tab switch) only
    closes the WebSocket (detach) and never sends `{ type: 'release' }`,
    preserving running PTYs across revisits with the same `terminalId`.
  - Register `terminal` as a contribution in `ManagedRightPanel`. Explicit
    closure of the Terminal tab sends `{ type: 'release' }` and clears the
    cached `terminalId` for that session.
  - Header Terminal button toggles/focuses the right-panel `terminal` tab rather
    than mounting an unguarded fullscreen modal dialog.
- **Docked resize, fullscreen, and persistence**:
  - Extract `use-managed-right-panel-layout.ts` providing `320px` minimum width,
    `500px` default width, dynamic max width respecting a `500px` minimum chat
    pane, `role="separator"` pointer & keyboard resize handle, `localStorage`
    width persistence, docked fullscreen toggle with `Escape` exit (and automatic
    exit when `!interactive`), and LRU-20 per-session open/tab restoration across
    close/reopen and page reload.
- **Transcript-only trajectory reachability**:
  - Include `typeof provider.getTranscript === 'function'` and terminal
    capability in `rightPanelAvailable`, remove the effect that cleared
    `outputTarget` when `artifacts`/`diagnostics` were absent, and fall back to
    the first available contribution when opening the panel without an explicit
    tab kind.

### 4. V4 Usage, Polling, and Output Speed Alignment

- **Composer footer usage entry**:
  - Point `ComposerUsageStats` `onOpen` to `openRightPanel({ sessionId, kind: 'usage' })`
    so the footer opens the shared `Usage & Time` right-panel tab instead of the
    legacy diagnostics modal.
- **Stop polling when inactive**:
  - Pass `active={interactive}` to `ComposerUsageStats` (clearing timers and
    aborting in-flight fetches when inactive).
  - Pass `active: interactive && isActive` from `ManagedRightPanel` to every
    contribution (`ManagedUsageTab`, `ManagedContextUsagePanel`,
    `ManagedTrajectoryView`), halting all polling and live streams immediately
    when switching sessions, tabs, or back to Daemon mode.
- **Unified effective output speed formula**:
  - In `managed-usage-stats.ts`, align Managed output speed with Daemon
    (`uiTelemetry.ts` / `tokenUsageTotals.ts`):
    1. When `!statistics.samplesTruncated`, aggregate `totalOutputSpeedTokens`
       and `totalOutputSpeedDurationMs` directly from `statistics.recent[]` using
       the exact Daemon rule (`outputTokens > 0`, `ttftMs + generationMs`), per
       model and overall.
    2. When `samplesTruncated` is true (or `recent` is empty) and a bucket has
       aligned `ttftCount > 0 && ttftCount === generationCount` with positive
       `throughputOutputTokens` and `totalGenerationMs`, compute
       `totalOutputSpeedTokens = throughputOutputTokens` and
       `totalOutputSpeedDurationMs = totalTtftMs + totalGenerationMs`.
    3. Only leave `totalOutputSpeedDurationMs` undefined (legacy generation-only
       fallback) when truncated buckets have misaligned `ttftCount !== generationCount`.
  - Align the speed display inside `ManagedDiagnosticsPanel` with the same rule.

## Constraints & Risks

- **File-size ratchet**: `App.tsx` (>31k lines), `WebShellSidebar.tsx` (>11k
  lines), and `ManagedSessionsPage.tsx` (>4k lines) must stay well within
  `ts-file-size-ratchet` budgets by placing new state/mapping logic in dedicated
  modules (`managed-trajectory-stats.ts`, `use-managed-right-panel-layout.ts`,
  `managed-sidebar-bridge.ts`).
- **React 18/19 & portal scoping**: Any new/updated Radix/portal primitives must
  preserve `React.forwardRef` and `useWebShellPortalRoot()`.
- **Localization**: Any added user-visible strings must be added to every
  translated catalog (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).
- **Existing tests & backward compatibility**: Standalone `<ManagedTerminalPanel>`
  callers and existing trajectory/usage/right-panel tests must remain green or
  be updated deliberately where prior tests pinned the old legacy behavior.

## Validation Plan & Acceptance Criteria

1. **Build & static checks**: `npm run build`, `npm run typecheck`,
   `scripts/ts-file-size-ratchet.mjs`, and targeted ESLint checks pass.
2. **Unit tests (Node 22)**: New and existing targeted Vitest suites cover:
   - V3: tool `startedAt` + title-only pairing + `recent[]` request injection +
     session-level token/model-time supplement + live settlement without
     measurements + history-page stability + inactive SSE teardown.
   - V1: workspace-name search, unified listbox search with keyboard navigation
     and empty-state consistency, archived search + workspace filter isolation,
     sidebar workspace filter inclusion & isolation, mobile action-sheet context,
     and Rename availability while in Daemon mode.
   - V2: terminal embedded right-panel tab with detach vs. explicit release,
     docked drag-resize + fullscreen + `Escape` + `localStorage` persistence, and
     transcript-only right-panel reachability.
   - V4: footer usage click opens shared right panel, zero requests after
     switching session/tab/mode, and exact effective output speed parity with
     Daemon (`62.5 tok/s` / `63 tok/s` + Effective/Generation trend toggle).
3. **Real browser E2E verification**: Headless Playwright Chromium against an
   isolated Vite harness + local fixture server verifying before/after visuals
   and runtime DOM assertions across Daemon, Unified Managed, and Standalone
   Managed modes, with screenshots attached to the PR description.
