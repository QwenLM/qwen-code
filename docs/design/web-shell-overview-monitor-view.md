# Web Shell Overview Monitor View

[English](web-shell-overview-monitor-view.md) | [简体中文](web-shell-overview-monitor-view.zh-CN.md)

Status: Implemented
Date: 2026-12-16

## Problem Statement

The Live Monitor Wall (`LiveMonitorGrid`) shipped in #20440 as a standalone
top-level page with its own primary navigation entry in `WebShellSidebar`. For
ordinary users who usually run one or two sessions, that entry overlaps with
Session Overview and crowds both the desktop sidebar and the mobile navigation
sheet. Meanwhile, Session Overview (#20576) already opens clicked sessions in a
side session pane without leaving the overview, and it already owns the shared
session catalog, standalone list, and live-state wiring.

Keeping two separate places to inspect sessions also made data ownership
ambiguous: the standalone monitor page mounted its own session queries and
standalone polling, while Session Overview mounted a second copy of the same
catalog.

## Goals

- Retire the standalone `liveMonitor` page and its sidebar primary navigation
  entry, including its public `WebShellSidebarPrimaryNavItem` member, the App
  `BuiltinActivePanel` branch, the `LazyPages` export, and the app-level
  live-state monitor predicate.
- Move the monitor wall into `SessionOverviewPanel` as a compact List / Monitor
  cards view switch placed inside the existing top toolbar (no additional
  vertical row).
- Default to the existing list view; persist the user's choice in
  `localStorage` with safe `try/catch` fallbacks for denied or full storage.
- Handle the Managed-only provider boundary honestly: disable the view switch
  with a translated hint, automatically fall back to the list-style managed
  section, and restore the persisted cards view after leaving Managed-only.
- Reuse the already-loaded Session Overview sessions, live-state updates,
  standalone sessions, workspace catalog, and search query so the cards view
  performs zero extra catalog requests or SSE subscriptions.
- Route monitor card clicks through the same open path as list rows so wide
  desktops open the #20576 side session pane in place, narrow screens keep the
  overlay pane, and removed worktrees use the existing restore flow.
- Preserve the monitor wall's core capabilities: active / attention / workspace
  / lineage views, idle toggle, search, per-card stop, and SplitView handoff of
  up to six cards.
- Leave `SubSessionFleetPanel` and its banner untouched.

## Non-Goals and Scope Boundaries

- Frontend-only change under `packages/web-shell`: no changes to
  `packages/cli/**`, `packages/sdk-typescript/**`, or `SplitView.tsx`.
- No new polling intervals, catalog hooks, or per-session SSE subscriptions.
- No live monitor cards for Managed fleet sessions: Managed-only is explicitly
  disabled with auto-fallback rather than showing a silently empty grid.
- No change to the standalone monitor model, grouping algorithms, card visual
  design, or Sub-session Fleet Panel behavior.

## Proposed Architecture

### 1. Retirement of the Top-Level Monitor Surface

- `WebShellSidebar.tsx` removes `'liveMonitor'` from
  `WebShellSidebarPrimaryNavItem` and `DEFAULT_PRIMARY_NAV_ITEMS`, removes the
  `onOpenLiveMonitor` prop, the scrolling-nav predicate arm, and the primary nav
  entry renderer. The sidebar-core mobile shell stops taking a `'monitor'`
  entry. Both `App.tsx` and `WebShellSidebar.tsx` end with a net line reduction.
- `App.tsx` removes the `monitor` `BuiltinActivePanel` member, the
  `onOpenLiveMonitor` wiring, the panel title/aria branches, and the standalone
  `LiveMonitorGrid` render branch; `LazyPages.tsx` drops its lazy monitor export.
- `useAppWorkspaceLiveState` keeps `overviewOpen` for `sessions` and
  `event-inbox` only. Opening monitor cards inside Session Overview is already
  covered by the `sessions` arm, and a regression test pins that the retired
  `'monitor'` panel id no longer activates app live-state.

### 2. Toolbar View Switch and Persistence

- A new `OverviewViewSwitch` component uses the shared `components/ui`
  `ToggleGroup` primitives with List / Monitor cards items. It sits in the
  existing Session Overview top toolbar after search and workspace filter,
  before Refresh; the narrow mobile toolbar carries the same icon-only switch
  in its top row. Both items carry `min-h-11 min-w-11` on narrow viewports
  (dropping to compact `sm:min-h-7 sm:min-w-7` on desktop) to satisfy the 44px
  touch target without adding a row.
- `overview-view-mode.ts` owns the `'list' | 'cards'` mode type and
  `localStorage` persistence under
  `qwen-web-shell-session-overview-view-mode`. Unknown/missing values default
  to `list`; storage read/write failures fall back without throwing.
- In monitor cards view, list-only controls (status filter pills, model/channel
  filters, and group by parent) are hidden instead of becoming dead switches;
  hidden list filters neither trim the monitor cards nor filter the Managed
  fleet sections; after merging upstream's Sessions / Sub-sessions tabs, the
  desktop side session toggle lives in that tab row in compact form (hidden on
  narrow viewports per the mobile overview layout), and the view switch is
  hidden while Sub-sessions is active. The
  view switch likewise collapses to 44px icons below `sm`
  (keeping labels at wider widths plus `aria-label`/`title`), so the 390px top
  toolbar stays on two rows even with the workspace filter present. The overview
  search input is the single search control and the monitor cards are restricted
  to the overview-searched session cards, so local header counts, provider tab
  counts, the grid, and side navigation agree for every query.
- In `all` provider mode, the local section header count reflects the searched
  local cards when cards view is active. Side-pane navigation rows follow the
  monitor grid's signature-deduped rendered-card order (active/attention filtered
  cards, workspace groups, or lineage clusters flattened as parent + children +
  independent cards, including settled siblings and focused lineage) instead of
  the hidden list status filter, so prev/next navigation matches the rendered
  card sequence. The monitor grid's view tab, idle toggle, and focused lineage
  state live in `SessionOverviewPanel` so opening the side pane does not reset
  them when the split shell remounts the overview content.
- Monitor cards receive the unfiltered derived catalog separately from the
  overview-search/workspace-filtered display list: split selections, focused
  lineage roots, and lineage parent resolution survive search filtering while
  visible cards still obey the overview predicate. The filtered-empty state and
  loading skeletons are decided from that catalog signal, so a search with no
  match stays an empty result rather than looking unloaded; the failure banner
  only reports workspaces whose fetch actually errored, and cards view owns the
  single load-error alert. Live-state request and reconciliation failures are
  recorded per workspace so a failing secondary workspace still reaches that
  alert when the daemon advertises `workspace_session_live_state`, and the same
  workspaces are treated as not-ready for split-pane pruning. If a live-state
  failure falls back through another subscribed entry before the overview's
  legacy catalog query subscribes, that later subscription still fetches its
  own catalog page while live-state is failing (and a committed page clears the
  workspace error), so the workspace neither disappears silently nor waits for
  the retry timer.

### 3. Managed-Only Boundary

- When `managed.enabled && managed.providerFilter === 'managed'`, the effective
  view is forced to `list`: the Managed section renders normally, never an empty
  monitor grid or a wrong route.
- The view switch renders disabled with `title` and accessible-label text from
  `sessionsOverview.viewCardsManagedHint`, and the same translated hint renders
  as visible inline text in the existing control row so touch users without
  hover still understand why cards are unavailable. The persisted preference is
  left intact, so switching back to All or Local restores cards view when it was
  selected.

### 4. Embedded Monitor Grid and Shared Data

- `LiveMonitorGrid` becomes a controlled presentation component: it accepts
  `cards`, `loading`, `error`, `notReadyCwds`, a host-owned `searchQuery`,
  `compact`, `headerAction`, action callbacks (`onOpenCard`, `onStopCard`,
  `canStopCard`, `onOpenSplit`), and `onVisibleCardsChange`. Its former
  self-fetching hooks,
  standalone pagination, refresh button, and internal search input are removed.
  Visible-card notifications are signature-deduped so parent re-renders cannot
  feed back into update loops.
- `OverviewMonitorCards` derives cards from the same `mergedSessions`,
  `standaloneSessions`, visible/registered workspaces, and current session
  context that Session Overview already owns, then keeps only the cards matching
  the overview-searched session cards. It forwards Session Overview's aggregated
  loading state (`scoped || other`), `notReadyCwds`, error, and search query to
  the grid. No new data hook or request is introduced; switching views reuses the
  same loaded state.
- `useOverviewMonitorActions` adapts monitor cards back to Session Overview's
  existing session cards:
  - Opening a card calls the same `openSession(card)` used by table rows. Wide
    desktops therefore open the #20576 `OverviewSideSessionPane` side-by-side;
    narrow screens keep its overlay behavior; removed worktrees use the existing
    restore flow; standalone cards keep their standalone context.
  - Stopping a card reuses `canCancelCard` safety (trusted owner, live-voice and
    ambiguity guards) and calls the current-session action or workspace client
    cancel with `{ cancelReason: 'user' }`, then refreshes the shared catalog.
  - Cards rejected by `canCancelCard` hide their stop button instead of failing
    silently on click.
- Cards view passes `compact={sideSession.sideBySideActive}` so the card grid
  switches to a two-column compact layout while the side session pane is open,
  avoiding cramped desktop breakpoint columns in the narrower list column.

### 5. Message Catalogs and Transcript Budget

- New view-switch strings live in `overview-messages.ts` across all five
  locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).
- Retired keys (`sidebar.liveMonitor`, `monitor.subtitle`,
  `monitor.searchPlaceholder`, `monitor.searchClear`, `monitor.refresh`) are
  removed from `monitor-messages.ts` in every locale.
- Both message modules remain registered in `TRANSCRIPT_STUBS`, so the new
  strings stay out of the read-only document export renderer. The transcript
  bundle contains none of the new keys.

## Design Decisions & Rationale

1. **One session surface in the sidebar, cards as a view option in Overview**:
   ordinary users keep the zero-surprise list default; power users keep every
   monitor capability one click away inside the surface where they already look
   for sessions.
2. **Controlled grid instead of an embedded self-fetching widget**: making
   `LiveMonitorGrid` purely presentational guarantees by construction that no
   second poller or SSE stream can appear, and lets Session Overview's existing
   search, refresh, standalone list, and workspace filter apply consistently.
3. **Reuse `openSession` rather than duplicating navigation**: cards inherit
   #20576 side-pane routing, narrow overlay behavior, and worktree restore
   semantics without maintaining a parallel navigation path.
4. **Honest Managed-only fallback**: disabling the switch and forcing the
   managed list avoids an empty screen and preserves the user's local view
   preference for later.

## Risks and Mitigations

- **Hidden dead controls in cards view**: list status filters, model/channel
  filters, and group-by parent are removed from the DOM while cards view is
  active, and their stale state no longer filters cards or the Managed fleet
  sections; overview search and refresh remain wired to the embedded grid and
  shared reload.
- **Stale side-pane navigation order**: cards view computes side-pane navigation
  rows from the grid's signature-deduped rendered-card report in grid render
  order (including lineage/focused-lineage clusters and settled siblings), and
  lifts the monitor grid view state above the split-shell remount, so hidden
  status filters, view tabs, idle toggle, and side-pane opening stay consistent
  with the rendered cards.
- **Storage access failures**: both read and write are wrapped in `try/catch`,
  defaulting to list and still allowing in-memory switching.
- **Test file size gates**: new coverage lives in focused sibling suites
  (`overview-monitor-view.test.tsx`, `overview-monitor-view.managed.test.tsx`,
  shared `overview-monitor-view.harness.tsx`,
  `overview-view-mode.test.ts`, `use-overview-monitor-actions.test.tsx`, and a
  bounded addition to `overview-side-session.test.tsx`), and
  `LiveMonitorGrid.test.tsx` remains under 1,000 lines; the existing
  `SessionOverviewPanel.test.tsx` is not grown.
- **Production size advisory**: monitor view logic is extracted into
  `OverviewMonitorCards`, `OverviewViewSwitch`, `useOverviewMonitorActions`,
  and `overview-view-mode` rather than piling data derivation into
  `SessionOverviewPanel`.

## Validation Plan & Acceptance Criteria

1. **Unit and DOM tests (Node 22)**:
   - `WebShellSidebar` default primary nav omits `liveMonitor` and no longer
     renders a Live monitor entry in single/rail layouts or zh-CN.
   - Session Overview defaults to the list table with the compact switch in the
     toolbar, switches to monitor cards, persists the choice, restores it on
     mount, and survives throwing `localStorage`.
   - Switching to cards reuses loaded local, other-workspace, and standalone
     sessions with unchanged reload/standalone-list call counts and zero
     `subscribeEvents` calls; overview search and workspace exclusions (including
     the Conversations / No workspace facet for standalone sessions) filter the
     cards with the same predicate as counts, tabs, and side navigation.";
   - Hidden list-only filters (status, model/channel) do not filter monitor cards
     or the Managed fleet sections while cards view is active, the local header
     count uses searched cards, and model/channel controls are removed from the
     DOM.
   - Split selections and lineage parent resolution use the unfiltered catalog
     across overview search filtering; filtered-empty results render the empty
     state rather than skeletons/blank grids, and loading/incomplete workspaces
     do not show the failed-to-load banner.
   - Cards-mode side-pane prev/next tracks the grid's rendered cards in render
     order: hidden list status filters are ignored, non-lineage hidden idle
     cards are skipped, the idle toggle extends the sequence, lineage includes
     rendered settled siblings and focused clusters, and opening the side pane
     keeps the monitor grid view state; the stop hook still rejects stale
     `canCancelCard` races without calling cancel or reload.
   - Clicking a card on a wide desktop opens the #20576 side pane in split mode
     without calling full-page navigation; narrow width uses overlay mode;
     removed worktrees invoke the restore path.
   - Card stop calls workspace cancel or current-session `actions.cancel` and
     refreshes data; SplitView selection hands up to six ids to `onOpenSplit`.
   - Managed-only disables the switch, shows the visible translated hint in the
     control row, and renders the managed list; leaving Managed-only restores
     persisted cards view.
   - zh-CN labels and monitor card copy render, and the switch items keep the
     44px-class touch target on 390px while the cards toolbar stays on two rows.
   - `i18n.test.ts`, `monitor-messages.test.ts`, `overview-i18n.test.ts`,
     `AppLiveMonitorPanel.test.tsx`, and the live-state predicate test pass.
2. **Build, typecheck, and repository gates**:
   - `web-shell` build and typecheck, `web-templates` build (document renderer
     budget), Prettier, lint, `scripts/tests/ts-file-size-ratchet.test.js`, and
     diff-scoped production/test size checks.
3. **Real browser verification**:
   - Compare production preview bundles before and after at desktop and 390px
     mobile widths: sidebar without the redundant Live Monitor entry, Session
     Overview toolbar switch, monitor cards grid, and side-by-side side session
     pane opened from a card.
