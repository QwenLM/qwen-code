# Web Shell Live Monitor Wall and Sub-session Fleet Panel

[English](web-shell-live-monitor-subsession-fleet.md) | [简体中文](web-shell-live-monitor-subsession-fleet.zh-CN.md)

Status: Partially superseded (2026-12-16) — the sidebar Live Monitor entry and
standalone monitor page were retired; the monitor wall now lives inside Session
Overview as a view switch. See
[Web Shell Overview Monitor View](web-shell-overview-monitor-view.md).
Date: 2026-12-14

## Problem Statement

When a single `qwen serve` daemon operates as a high-concurrency batch engine
(15–20+ concurrent active sessions across multiple workspaces, with parent
sessions fanning out 4–10 child sessions through `create_sub_session`), existing
Web Shell surfaces leave two blind spots:

1. **Multi-session live inspection blind spot**: `SplitView` caps at 6 panes
   (`MAX_SPLIT_PANES = 6`) and mounts a full transcript + live event stream per
   pane. Monitoring 12–20 concurrent tasks simultaneously requires either paging
   through the table in `SessionOverviewPanel` or hopping across workspaces in
   the sidebar.
2. **Parent-session child fan-out visibility**: Inside a parent session, the
   `EnvironmentPanel` `subSessions` section renders a flat list without
   aggregate progress, status filtering, PR/branch context, or inline stop
   controls. On narrow/mobile screens where the right environment panel is
   collapsed, operators cannot tell at a glance whether a parallel child fleet
   is still running, blocked waiting for input, or failing.

## Goals

- Provide a lightweight, responsive **Live Monitor Wall** (`LiveMonitorGrid`)
  capable of watching 12–20+ active sessions on one screen (multi-column desktop
  grid, compact mobile layout) with **zero additional per-session SSE
  subscriptions**.
- Reuse the existing batched `live-state` channel (`useAppWorkspaceLiveState` +
  shared `session-catalog-store`) and existing session cancellation route
  (`POST /session/:id/cancel`).
- Support four instant view perspectives (`active`, `attention`, `workspace`,
  `lineage`), quick filtering/search, inline actions (open session, stop active
  turn, inspect parent-child lineage), and optional handoff of up to
  `MAX_SPLIT_PANES` (6) selected cards into `SplitView` via the existing
  `onOpenSplit` callback.
- Upgrade the parent session's `subSessions` area into a **Sub-session Fleet
  Panel** (`SubSessionFleetPanel`) with aggregate progress bar and counts
  (`completed / running / waiting / failed`), status filters, optional branch
  and PR quick signals resolved from already-cached catalog summaries (zero
  extra HTTP fetches), inline jump, and inline stop for local running children.
- Unify active sub-session fleet progress and quick actions into the bottom
  composer task chip row (`ComposerTaskChips`) whenever the session owns 2 or
  more sub-sessions with running, waiting, or failed work, avoiding a separate
  top banner that duplicates the bottom session chip and consumes vertical
  transcript space on mobile.
- Stay strictly frontend-only (`packages/web-shell`) and strictly orthogonal to
  concurrent slices and in-flight PRs.

## Non-Goals and Scope Boundaries

- **No backend or SDK changes**: `packages/cli/**` and
  `packages/sdk-typescript/**` are untouched.
- **No modifications to orthogonal UI files** (original 2026-12-14 slice):
  `SplitView.tsx`, `SessionOverviewPanel.tsx`, `SessionPrHeaderStatus.tsx`,
  `GitWorktreesDialog.tsx`, and `DaemonStatus*.tsx` were untouched. The
  2026-12-16 follow-up intentionally embeds the monitor wall in Session Overview
  and removes the top-level entry; see the linked design.
- **No new SSE streams**: `LiveMonitorGrid` never opens `subscribeEvents` or
  mounts `DaemonSessionProvider` per card.
- **Remote linked-daemon child stop**: `POST /session/:id/cancel` routes only to
  runtimes owned by the connected daemon. Sub-sessions with `daemonLink` omit
  the inline stop control while keeping jump/open behavior intact.
- **Strict file-size ratchet budget**:
  - `packages/web-shell/client/App.tsx`: net delta ≤ +20 lines.
  - `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`: net
    delta ≤ +15 lines.
  - `packages/web-shell/client/components/panels/EnvironmentPanel.tsx`: thin
    delegation to `SubSessionFleetPanel` (net reduction).

## Proposed Architecture

### 1. Live Monitor Wall (`packages/web-shell/client/components/monitor/`)

#### Data Sources & Zero-SSE Coordination

- **Superseded entry/data ownership (2026-12-16)**: the standalone
  `activePanel === 'monitor'` page and sidebar `liveMonitor` primary nav entry
  were retired. `useAppWorkspaceLiveState` now enables `overviewOpen` only for
  `sessions` and `event-inbox`; monitor cards are embedded inside
  `SessionOverviewPanel` and reuse its loaded workspace/standalone sessions,
  search query, refresh, and live-state coverage. `LiveMonitorGrid` is now a
  controlled presentation component with no self-fetching hooks.
- The original slice extended `useAppWorkspaceLiveState` so `overviewOpen` was
  true for `activePanel === 'sessions'` and `activePanel === 'monitor'`, and
  had `LiveMonitorGrid` read `useScopedSessions`,
  `useOtherWorkspaceSessions`, and standalone sessions directly. Session
  Overview's own catalog and standalone polling now supply that data for the
  embedded cards view, keeping app-level live-state coverage through the
  `sessions` arm without duplicate polling.

#### Pure Model (`live-monitor-model.ts`)

- Status classification priority (highest first):
  1. `needsApproval` (`isWaitingForPermission === true`)
  2. `askUserQuestion` (`isWaitingForUserQuestion === true`)
  3. `error` (`hasTurnError === true || Boolean(turnError)`)
  4. `running` (`hasActivePrompt === true || activeWorkState === 'active' || (pendingPromptCount ?? 0) > 0`)
  5. `background` (`hasRunningBackgroundTasks === true || Boolean(backgroundTurn)`)
  6. `idle` (otherwise)
- Queue depth calculation: `queuedCount = hasActivePrompt ? Math.max(0, (pendingPromptCount ?? 0) - 1) : Math.max(0, pendingPromptCount ?? 0)`,
  accounting for the daemon's `pendingPromptCount` including the currently
  running prompt.
- PR quick signal derivation (`derivePrQuickSignal`): skips `source: 'review'`
  bindings (a PR merely reviewed from this session is not its own work), inspects
  the latest open PR (or latest PR if none are open) to produce concise badges
  for CI failing, merge conflict, changes requested, checks pending, approved,
  and unresolved review threads (singularized in English), without duplicating
  `SessionPrHeaderStatus`.
- Four view modes (`LiveMonitorViewMode`):
  - `active` (default): all non-idle sessions (`needsApproval`,
    `askUserQuestion`, `error`, `running`, `background`), with an optional
    toggle to include recent idle sessions.
  - `attention`: sessions needing intervention (`needsApproval`,
    `askUserQuestion`, `error`, or open PR danger signal such as CI failure,
    merge conflict, or changes requested).
  - `workspace`: grouped by workspace (or Standalone), ordered by attention
    count descending, active count descending, then label.
  - `lineage`: grouped by `parentSessionId` clusters so parent + children appear
    together with a cluster progress header; standalone/unparented active
    sessions appear in an independent section below. Parent cycles canonicalize
    to their smallest session id so each member appears in one cluster, and a
    focused root missing from the catalog falls back to the unfiltered view.
- Card actions:
  - **Open**: workspace cards invoke `onOpenSession(sessionId, workspaceCwd)` so
    the host classifies live workspaces as `{ kind: 'live' }`; standalone cards
    pass `{ kind: 'standalone' }`.
  - **Stop turn**: enabled when `status` is `running`, `needsApproval`, or
    `askUserQuestion`; calls `workspace.client.cancel(sessionId)` only when the
    client exposes `cancel`, guards against concurrent clicks, and refreshes the
    shared catalog. Buttons carry a session-specific accessible name.
  - **Lineage**: shown when `parentSessionId` or `childCount > 0`; switches to
    the `lineage` view focused on that cluster (with a clear button to reset).
  - **Split handoff**: optional checkbox selection capped at
    `MAX_SPLIT_PANES` (6) plus a quick "Open top active/attention in Split"
    action invoking the existing `onOpenSplit(ids)` callback. Standalone cards
    are excluded from both manual selection and top-N picks because SplitView
    only accepts workspace sessions.
  - The 1-second relative-time tick lives inside each card and only subscribes
    for non-idle cards; cards are memoized so idle cards and the toolbar do not
    reconcile every second.

### 2. Parent Sub-session Fleet (`packages/web-shell/client/components/panels/`)

#### Pure Model (`sub-session-fleet-model.ts`)

- Collapses repeated dispatches targeting the same
  `(daemonLink, managedWorkspaceId, workspaceCwd, sessionId)` into one row per
  sub-session (preferring the newest `running` dispatch and preserving
  any active `waitingForInput`, otherwise taking the newest settled dispatch by
  `endTime ?? startTime`), inheriting an earlier non-placeholder task label from the
  same group when the selected follow-up carries a short-id placeholder, so earlier
  failed dispatches are superseded once the sub-session resumes or completes.
- Classifies each collapsed `DaemonSessionSubSessionTaskStatus` into
  `waiting | running | failed | interrupted | unknown | completed | cancelled`,
  preserving the existing rule that a settled task ignores stale `waitingForInput: true`.
- Enriches local entries opportunistically by peeking the already-populated
  `session-catalog-store` pages and live-session state for matching
  `workspaceCwd + sessionId` (zero extra network calls) to surface `gitBranch` and
  `prSignal` (without exposing catalog `displayName`), and to reconcile stale
  `failed`/`interrupted`/`unknown` entries when the sub-session is manually resumed
  or recovers (`isWaitingForPermission`/`isWaitingForUserQuestion` -> `waiting`,
  active foreground prompt without `hasTurnError` (or a queued prompt) -> `running`,
  background work alone is not treated as recovery, or `hasTurnError === false` with
  a newer logical turn start (`recencyAt`) strictly after the failed task -> `completed`).
- Computes aggregate counts (`total`, `completed`, `running`, `waiting`,
  `failed`, `interrupted`, `unknown`, `cancelled`) and `shouldShowFleetChip`.
- Preserves input ordering within the same priority bucket so existing
  `EnvironmentPanel` contracts remain intact.

#### Panel & Bottom Composer Fleet Surface (`SubSessionFleetPanel.tsx`, `ComposerTaskChips.tsx`)

- `EnvironmentPanel.tsx` delegates its `subSessions` section body to
  `SubSessionFleetPanel`.
- When `subSessions.length >= 2`, the panel displays a segmented progress bar,
  status summary counts, and filter chips (`All`, `Running`, `Needs attention`,
  `Failed`, `Completed`).
- Each row keeps `button[data-testid="environment-sub-session"]` and
  `[data-testid="environment-sub-session-location"]` compatibility, adds
  optional branch/PR quick signals, and renders a sibling inline stop button
  (never nested inside the opener button) for local running/waiting launches
  (`!task.daemonLink`).
- Instead of mounting a separate top banner above the transcript, `ComposerTaskChips`
  upgrades its bottom `session` chip into a compact sub-session fleet chip
  whenever `shouldShowFleetChip` is true (showing waiting, running, or failed counts
  alongside `(completed/total)` progress). Expanding the chip opens the shared
  popover above the composer with a segmented progress bar, priority-sorted rows
  (location tag, PR quick signal, inline stop for local running/waiting launches),
  and a one-tap `Fleet panel` button to open the full right environment panel.
- The chip and popover progress counts stay sub-session-only; waiting
  managed-host runs are appended as a separate `N runs waiting` attention suffix
  in the chip label, chip tooltip, popover header, and progressbar aria-label.
  They no longer suppress the sub-session failed count or failed styling.

### 3. Independent i18n Module & Transcript Bundle Protection

- Create `packages/web-shell/client/components/monitor/monitor-messages.ts` with
  complete translations for all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`,
  `ru`, `ar`), keeping `zh-TW` free of simplified-only glyphs and using proper
  Arabic plural forms.
- Create `monitor-messages.transcript-stub.ts` exporting matching empty objects
  and register the pair in `packages/web-shell/vite.lib.config.ts`
  (`TRANSCRIPT_STUBS`) so the read-only `@qwen-code/web-shell/transcript` bundle
  adds zero bytes.

## Design Decisions & Rationale

1. **Sidebar entry in `primaryNav` (`liveMonitor`) — superseded 2026-12-16**:
   The top-level entry was later retired and the monitor wall moved into
   Session Overview's top toolbar as a List / Monitor cards view switch. See
   [Web Shell Overview Monitor View](web-shell-overview-monitor-view.md). The
   original entry surfaced the wall consistently across desktop single-column,
   desktop rail, and mobile navigation sheet with a minimal sidebar diff.
2. **Host live-state delegation via `useAppWorkspaceLiveState`**: The original
   slice extended `overviewOpen` to include `activePanel === 'monitor'`. The
   follow-up keeps app live-state coverage through the `sessions` arm only,
   since monitor cards now render inside Session Overview; the retired
   `'monitor'` panel id no longer activates it.
3. **Catalog peek for sub-session PR/branch enrichment**: Peeking cached pages
   from `session-catalog-store` avoids launching per-child REST calls while
   still showing live branch and PR signals whenever the workspace catalog is
   loaded.
4. **Touch-target and accessibility hygiene**: Interactive buttons in the
   monitor wall and fleet banner use semantic tokens (`background`, `muted`,
   `border`, `destructive`, `primary`), `tabular-nums` for counts/timers,
   explicit `aria-pressed` / `aria-expanded` / `role="progressbar"` semantics,
   and ≥ 44px touch targets on coarse/mobile viewports. Banner and card stop
   buttons expose session-specific `aria-label`s; the banner toggle's accessible
   name carries the fleet progress summary; a hidden banner resets its expanded
   state so the next fleet opens collapsed.

## Risks and Mitigations

- **Ratchet regressions in `App.tsx` / `WebShellSidebar.tsx`**: Keep all new
  state, formatting, and presentation in dedicated files under
  `components/monitor/` and `components/panels/`; verify with
  `scripts/tests/ts-file-size-ratchet.test.js` and `git diff --numstat`.
- **Stale cancel clicks on settled sessions**: Guard per-session cancellation
  with an in-flight `Set`, handle rejections via toast feedback, and trigger
  catalog/task refreshes on completion.
- **Test file size gate (> 1000 lines warning / > 2500 lines block)**: Split
  unit and DOM tests into focused topic files (`live-monitor-model.test.ts`,
  `LiveMonitorGrid.test.tsx`, `sub-session-fleet-model.test.ts`,
  `SubSessionFleetPanel.test.tsx`, `ComposerTaskChips.fleet.test.tsx`,
  `monitor-messages.test.ts`), each well under 1000 lines.

## Validation Plan & Acceptance Criteria

1. **Unit & DOM tests** (run on Node 22):
   - Pure aggregation, ranking, queue math, PR signal extraction, workspace
     grouping, lineage clustering, and split-selection capping.
   - `LiveMonitorGrid`: renders 16–20 concurrent cards without opening any SSE
     subscription (`subscribeEvents` call count === 0), priority ordering, view
     switching, inline cancel, lineage focus, split handoff (≤ 6), and
     non-English (`zh-CN`) rendering.
   - `SubSessionFleetPanel` & `ComposerTaskChips` fleet mode: progress bar counts,
     status filters, branch/PR display, inline jump & cancel, remote
     `daemonLink` cancel omission, bottom chip progress/state rendering and
     popover toggling, and preserved `EnvironmentPanel` regression suite.
   - `monitor-messages`: exact key parity across all 5 locales, non-English
     translation checks, English singular counts, `zh-TW` glyph gate, transcript
     stub parity, and pinned `TRANSCRIPT_STUBS` registration.
   - Wiring companion suites cover the retired sidebar `liveMonitor` entry
     absence, the `useAppWorkspaceLiveState` session arm, and the embedded
     Session Overview cards view (the original App monitor panel was retired);
     the sub-session fleet panel's `useEnvironmentSubSessions` catalog
     subscription and cancel flow remain unchanged.
2. **Build, lint, typecheck, and repository gates**:
   - `npm run build` and `npm run typecheck`
   - `packages/web-shell` lint, format, and `build-artifact` / `i18n` checks
   - diff-scoped `scripts/ts-file-size-ratchet.mjs` (plus
     `scripts/tests/ts-file-size-ratchet.test.js`) and
     `.github/scripts/check-test-file-size.mjs`
3. **Real browser visual verification**:
   - Capture desktop multi-column and mobile narrow-viewport screenshots of the
     Live Monitor Wall (12+ concurrent cards + filter views) and parent
     Sub-session Fleet Panel + Banner in a real browser.
