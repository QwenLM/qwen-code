# Web Shell Multi-Workspace Initial Load Deduplication, Loading Skeletons, and Mobile Sidebar Navigation UX

[English](web-shell-multi-workspace-loading-and-mobile-sidebar-ux.md) | [简体中文](web-shell-multi-workspace-loading-and-mobile-sidebar-ux.zh-CN.md)

Status: Implemented (2026-12-11)

## Problem Statement

Opening the Web Shell sidebar against a daemon hosting 24 workspaces triggers a
148–158 HTTP request storm even over loopback, delaying the 5th visible
workspace (`qwen-code`) by up to ~9.4s (6.3s on iPhone SE) before its first five
sessions appear, while leaving an empty blank gap underneath each workspace
header during loading. On real mobile networks (especially remote HTTPS over
HTTP/1.1 with a 6-connection browser cap), the redundant fetches starve visible
workspaces.

In addition, mobile touch navigation in the sidebar suffers from four usability
issues:

1. `SessionSortMenu` (Display options) renders horizontal cascading Radix
   submenus (`w-56` + `w-48`/`w-56`) that overflow a 390px iPhone viewport by
   39px (`right: 429 > 390`).
2. `WorkspaceMenu` remains a desktop dropdown on touch devices, truncating at
   the bottom (>700px tall with summary + 14 `min-h-11` rows), and uses
   `break-all` on the workspace path, producing awkward single-character orphan
   wraps (for example `/home/shaojin.wensj/git/qwen-cod` + `e`).
3. High-frequency sidebar controls fall far below Apple HIG touch target
   guidelines (40–44px): the `Workspaces` toolbar buttons are 24×24px with 2px
   gaps, `Show N more` is ~86×20px, `.sessionTreeToggle` is 14×14px right at
   the row start, workspace headers are ~29.5px tall, standalone/recent `+`
   buttons are ~22×22px, and PR links / `Autofix` buttons inside the
   `SessionDetailsTooltip` sheet are 16px / 20px tall.
4. Scrolling through long multi-workspace session lists loses context of which
   workspace owns the visible rows, and `SessionSearchDialog` still renders a
   desktop keyboard-shortcut footer on pure touch devices.

## Current State and Root Causes

### Request Storm (4× `/sessions` per Workspace)

When `workspace_session_live_state` is enabled on modern daemons,
`useWorkspaceSessionLiveState` polls `sessions/live-state` for every workspace
and immediately runs `reconcile(state, live, true)` across all 24 workspaces in
parallel via `Promise.all`. Each `reconcile` calls
`catalogStore.stageWorkspaceRefresh(workspaceCwd)`, which fetches every
subscribed `SessionCatalogStore` entry for that workspace through a global
`maxConcurrency = 2` queue, plus `listSessionGroups()` and a verification
`readLiveState()`.

On initial sidebar render, four distinct query keys are subscribed for each
secondary workspace:

1. `useActivityCatalog`: subscribes all workspaces with
   `pageSize: 100, sortBy: 'recencyAt', view: 'organized', group: 'all'` and
   `autoLoad: true` even when the Activity panel and Activity Date grouping mode
   are both closed (`open === false`).
2. `secondaryActiveQueries` in `WebShellSidebar.tsx`: subscribes every
   secondary workspace with `pageSize: 1000` **without** `sortBy` (normalized to
   `'updatedAt'`), so its cache key misses `WorkspaceSection`'s query key.
3. `secondaryPinnedQueries` in `WebShellSidebar.tsx`: subscribes every secondary
   workspace with `pageSize: 1000, group: 'pinned'` even though
   `view: 'organized', group: 'all'` already returns all active sessions
   including `isPinned: true` rows when the page is untruncated.
4. `WorkspaceSection.tsx`: subscribes each expanded workspace with
   `pageSize: 1000, sortBy: 'recencyAt', view: 'organized', group: 'all'`.

Furthermore:

- `useWorkspaceSessionLiveState` sorts `workspaceCwds` lexicographically via
  `[...new Set(workspaceCwds)].sort()` instead of honoring visual sidebar order
  (active workspace → expanded workspaces top-to-bottom → collapsed workspaces)
  and launches all 24 `reconcile` calls simultaneously, causing off-screen or
  collapsed workspaces and their `listSessionGroups` requests to compete with
  top visible workspaces.
- `liveStateGroupWorkspaceCwds` includes collapsed workspaces even though their
  session groups are not rendered while collapsed.
- While `sessionsPage === undefined`, `WorkspaceSection` and the primary
  workspace body return `null`, showing a blank void under the workspace title.

## Goals and Scope Boundaries

### Goals

1. Cut initial `/sessions` requests per workspace from 4 down to 1 on
   live-state daemons without losing Pinned section accuracy, Activity bell
   attention dots, or user `localStorage` expansion preferences.
2. Prioritize loading the active workspace and expanded workspaces in top-down
   visual order, avoiding off-screen/collapsed contention so early visible
   workspaces render promptly.
3. Render accessible loading skeleton rows while initial workspace sessions are
   settling instead of blank emptiness or flashing `"No sessions."`.
4. Replace mobile/touch `SessionSortMenu` and `WorkspaceMenu` dropdowns with
   scrollable `ui/drawer` Bottom Sheets compatible with `App.tsx` scroll and
   Escape guards, and eliminate `break-all` orphan path wrapping.
5. Enlarge mobile/touch hit targets for sidebar toolbar actions, `Show N more`,
   `.sessionTreeToggle`, workspace headers, standalone/recent `+` buttons, and
   `SessionDetailsTooltip` sheet PR/Autofix controls without overflowing 320px
   or 390px viewports.
6. Add sticky workspace headers inside the sidebar scroll container and hide
   desktop keyboard-shortcut hints in `SessionSearchDialog` on coarse-pointer
   no-hover touch devices.

### Scope Boundaries

- **Orthogonal to parallel PR 1**: Do not modify two-line mobile session row
  layout, title ellipsis, PR badge tap-to-ActionSheet, Home tooltip occlusion,
  multi-select checkbox overlap, `⋮` 10px offset, narrow-screen
  `SessionDetailsTooltip` suppression, `ActionSheet` duplicate PR rows, or
  `App.tsx` `preventScroll`.
- **Minimal overlap with in-flight PRs `#19852` and `#19905`**: Keep
  `.sessionTreeToggle` and `SessionSearchDialog` changes strictly minimal CSS
  adjustments without restructuring component trees.
- **TS file-size ratchet**: Keep `WebShellSidebar.tsx` within its current
  12,088-line ratchet ceiling and
  do not touch `App.tsx`. New UI components live in dedicated files
  (`WorkspaceSessionsSkeleton.tsx`, `SessionSortSheet.tsx`,
  `WorkspaceMenuSheet.tsx`).

## Proposed Solution

### A. Multi-Workspace Request Deduplication, Ordering, and Skeletons

1. **On-demand `useActivityCatalog` (`use-activity-catalog.ts`)**:
   - Gate query subscriptions and `autoLoad` on `const queriesActive = enabled && open`.
   - When `open === false` (neither Activity panel nor Activity Date grouping is
     open), subscribe `EMPTY_QUERIES` (zero `/sessions?size=100` requests).
   - When `open` flips to `true`, `autoLoad: queriesActive` immediately fetches
     the root pages even if live-state already settled.
   - Preserve the Home sidebar Activity bell dot (`[data-activity-attention]`)
     when Activity is closed. The primary and secondary loaded pages are
     evaluated by `hasLoadedSidebarActivityAttention`, scoped to the sidebar's
     displayed workspaces (`allowedWorkspaceCwds`) so foreign-workspace
     live-merged rows cannot raise a dot that vanishes when Activity opens.
     On legacy daemons without workspace live state, a separate bounded
     compatibility source holds one unfiltered root-page subscription per
     workspace (up to 100 rows, 30s polling, no closed-Activity cursor chain).
     On live-state daemons — including hosts with `session_source_metadata` —
     `useClosedActivityAttention` reads the store's `liveSessionsByWorkspace`
     (which already carries `isWaitingForPermission`, `isWaitingForUserQuestion`
     and `hasTurnError` across every source and collapse state) and subscribes
     an unfiltered `pageSize: 100` root **only** for a specific workspace that
     reports an unloaded attention session after its active catalog pages have
     settled. Idle and already-loaded workspaces issue zero closed-Activity
     `/sessions?size=100` requests. When a compatibility root is fetched, it
     filters out foreign-workspace and archived rows, shares the exact
     `SessionCatalogStore` entry with the Activity panel on open, and unloads
     automatically once Activity opens or live-state attention clears.
2. **Query-key alignment (`WebShellSidebar.tsx`)**:
   - Pass `...(sessionSortSupported ? { sortBy: sessionSort } : {})` in
     `secondaryActiveQueries` so its `getSessionCatalogQueryKey` matches
     `WorkspaceSection.sessionsQuery` identically and both consumers share a
     single `SessionCatalogStore` entry.
3. **Derive pinned sessions from loaded active pages (`WebShellSidebar.tsx`)**:
   - Merge `secondaryActiveSessions` with `{ requirePinned: true }` into
     `pinnedSessions` alongside primary `sessions`.
   - Coverage is decided **per workspace**, not for the whole list: a workspace
     present in `liveStateWorkspaceCwdSet` skips `group: 'pinned'` unless its own
     loaded active page reports `nextCursor !== undefined || truncated === true`,
     and only then enables the fallback on demand (with `autoLoad: true`).
     A workspace live-state cannot cover keeps its own pinned page.
   - The owning cwd is read off the active **query**, never off a parallel
     workspace array, so a filtered pinned subset can never be attributed to a
     different workspace.
   - Apply the same truncation-gated rule to `primaryPinnedSessions` when
     `primaryWorkspaceSessionLiveStateEnabled` is true.
   - Keep legacy (non-live-state) behavior intact so existing non-live-state
     daemons and pinned mock contracts continue working unchanged.

   Real-daemon note: an all-or-nothing coverage flag was measured to disable the
   dedupe for **every** workspace as soon as the sidebar also listed Live
   Conversations (which live-state cannot cover). Per-workspace coverage is what
   makes the reduction hold on a real daemon.

4. **Visual-order priority loading and collapsed group skipping
   (`WebShellSidebar.tsx`, `workspace-session-live-state.ts`)**:
   - Order `liveStateWorkspaceCwds` by priority: active/selected workspace
     first, then expanded workspaces in `orderedProjectWorkspaces` visual order,
     then collapsed workspaces.
   - Limit `liveStateGroupWorkspaceCwds` to expanded workspaces (collapsed
     workspaces do not render session groups). In `useWorkspaceSessionLiveState`,
     track previously subscribed `groupTargets` so expanding a single workspace
     only requests a live-state refresh for the newly added workspace instead of
     refreshing all already-expanded workspaces. Group-fetch attempts belong to
     current coverage and are pruned on collapse so re-expansion fetches the
     pruned group catalog once rather than consuming its refresh as moot. A
     response arriving after its coverage was removed cannot repopulate the
     pruned catalog.
   - A subscribed page rejected by `maxAgeMs` advances its catalog revision.
     A staged read that began before that subscription consequently cannot
     commit as fresh; only a subsequent page can clear the refresh debt.
   - Preserve set-based `targetsKey` stability in `useWorkspaceSessionLiveState`
     (so reordering or toggling expansion never tears down polling state) while
     storing the current priority order in a ref and sorting each poll batch by
     it, so earlier workspaces' requests are issued first.
   - No additional reconcile concurrency cap is imposed. Network concurrency
     stays bounded by the catalog store's own queue and the browser's per-host
     connection limit. A measured cap of 3 was rejected: on a real 24-workspace
     daemon in default capabilities order it delayed a late-listed workspace's
     first session (median 8.1s vs 6.7s baseline), while removing it kept the
     request reduction and improved the same median to 5.9s.
5. **Loading skeleton (`WorkspaceSessionsSkeleton.tsx`, `WorkspaceSection.tsx`,
   `WebShellSidebar.tsx`)**:
   - Render a lightweight accessible skeleton (`role="status"`,
     `aria-busy="true"`, `aria-label={t('common.loading')}`,
     `data-web-shell-workspace-sessions-loading=""`, 3 subtle animated bars with
     `prefers-reduced-motion: reduce` support and empty `textContent`) whenever
     an expanded workspace has `sessionsPage === undefined && !loadError && !pendingSession`
     and is either loading or awaiting its initial live-state catalog refresh.

### B. Mobile Menus, Touch Targets, Sticky Headers, and Search Shortcuts

1. **Mobile Bottom Sheets (`SessionSortSheet.tsx`, `WorkspaceMenuSheet.tsx`)**:
   - Pass `touchFriendly={isTouchActions}` to `<SessionSortMenu>` (desktop
     `DropdownMenu` stays unchanged).
   - When `touchFriendly` is true, `SessionSortMenu` delegates to
     `SessionSortSheet` using `ui/drawer` (`max-h-[85dvh]`,
     `pb-[max(1rem,env(safe-area-inset-bottom))]`, `touch-action: pan-y`,
     internal `overflow-y-auto overscroll-contain` with `data-vaul-no-drag`).
     Root view presents direct `min-h-11` radio options for Group by and Sort by
     plus a Workspace filter row that transitions in-sheet to a scrollable
     workspace picker page, and a Reset action.
   - When `touchFriendly` is true, `WorkspaceMenu` delegates to
     `WorkspaceMenuSheet` using the same `ui/drawer` geometry, rendering the
     summary block (`data-web-shell-workspace-menu-summary`, single-line
     `truncate` path eliminating `break-all` orphan wraps) and all workspace
     actions in a scrollable container with `min-h-11` `[role="menuitem"]`
     controls and safe closing before opening modal dialogs.
   - Both sheets restore keyboard focus to their own trigger on dismissal
     (rather than dropping to `document.body` via Vaul's `null` `triggerRef`),
     skip trigger focus when a sheet action has been invoked, forward
     `contentStyle` and `onCloseAutoFocus`, and mark `WorkspaceMenuSheet`'s
     programmatic focus restoration so `WorkspaceDetailsTooltip`'s focus-open
     anchor does not reopen the details popover 300ms later.
   - Both sheets attach `data-web-shell-session-action-sheet=""` alongside their
     specific markers (`data-web-shell-session-sort-sheet=""` and
     `data-web-shell-workspace-menu-sheet=""`) so `App.tsx`'s existing Escape
     and `preventScroll` guards recognize them with zero changes to `App.tsx`.
   - Fix `WorkspaceMenu` path wrapping (`min-w-0 truncate` with `title`) in both
     desktop and mobile surfaces.
2. **Touch target sizing (`WebShellSidebar.module.css`,
   `WorkspaceSection.module.css`, `SessionDetailsTooltip.tsx`)**:
   - Under `@media (pointer: coarse)` / `.sidebar.mobileOpen`:
     - `Workspaces` toolbar buttons (`.projectsHeaderAction`) and
       `No-workspace` / `Recent` `+` buttons
       (`.projectsHeaderActions .workspaceHeaderAction`): `40×40px` (`flex: 0 0 40px`)
       with `4px` gap; `.projectsHeader` uses `height: auto; flex-wrap: wrap`
       with `flex: 1 0 auto; white-space: nowrap` on `.projectsHeaderToggle` so
       4 buttons wrap cleanly onto a second toolbar row below the label on 320px
       and 390px viewports with zero overlap and zero horizontal overflow, while
       single-button headers (`No-workspace +`) stay on one row.
     - `.showAllSessions`: preserve the same 30px logical start inset as the
       real session rows, use `width: calc(100% - 30px); align-self: stretch`,
       `min-height: 40px`, 13px text and comfortable block padding without
       shifting the text onto a different inline axis.
     - `.sessionTreeToggle`: preserve the inline pill after the title and make
       its own hit box at least 40×40px under `:not([data-ultra-narrow])` (320px/390px phone drawers and coarse tablets) while keeping the compact 24px height on ultra-narrow (`<=280px`) drawers, with the same custom property used by
       the other targets. After the upstream tree alignment change, the existing
       high-specificity mobile selectors are sized directly; no pseudo-element
       reaches backwards over the title. Measured hit-testing confirms the
       title still opens the session and the pill still toggles the tree at both
       390px and 320px.
     - Workspace header row & toggle button (`.headerRow`, `.header`):
       `min-height: 44px`; workspace action button `40×40px`.
     - `SessionDetailsTooltip` sheet variant (`isSheet`): add dedicated sheet
       container class (`styles.sessionDetailsSheet`), pass `compact={!isSheet}`
       to `AutofixPrActionButton`, and size PR/issue links and sheet row buttons
       (Autofix / refresh, excluding the square copy button) to `min-height: 44px`
       inside the sheet while keeping desktop hover tooltip geometry untouched.
3. **Sticky workspace headers (`WorkspaceSection.tsx`,
   `WorkspaceSection.module.css`)**:
   - Apply `position: sticky; top: 0; z-index: 2; background: var(--sidebar-background)`
     to expanded workspace headers: on `.headerRow` when `renderSessions` is
     true (secondary workspaces) and on `.section` when `renderSessions` is
     false (primary workspace, whose session body renders as a sibling inside
     `[data-sidebar-workspace]`).
   - Verified no ancestor between the header and `.body` scroll container uses
     `overflow: hidden`; `.selectionHeader` lives outside `.body` above it, and
     portal overlays use `z-50+`, avoiding occlusion.
4. **Hide desktop shortcut bar on pure touch (`SessionSearchDialog.tsx`,
   `WebShellSidebar.module.css`)**:
   - Add a CSS module class (`styles.searchDialogKeyboardHints`) to the footer
     shortcut bar in `SessionSearchDialog.tsx` and hide it under
     `@media (hover: none) and (pointer: coarse)`.

## Design Decisions and Rationale

- **Keep `targetsKey` set-based while ordering via ref**: Sorting or toggling
  workspaces must never reset `WorkspacePollState.acceptedVersion` and trigger a
  redundant 24-workspace resync. Separating membership (`targetsKey`) from
  priority (`preferredOrderRef`) gives both cache stability and top-down visual
  loading order.
- **Truncated-page fallback for pinned sessions**: On live-state daemons,
  `view: 'organized', group: 'all'` with `pageSize: 1000` already includes all
  pinned sessions unless the workspace exceeds 1000 active sessions. Gating
  `group: 'pinned'` on `nextCursor || truncated` removes 24 upfront requests
  while preserving correctness for massive workspaces.
- **Reuse existing `App.tsx` overlay selector contract**: Tagging the new bottom
  sheets with `data-web-shell-session-action-sheet=""` plus sheet-specific data
  attributes guarantees Escape and iOS `touchmove` compatibility without editing
  `App.tsx` or risking merge conflicts with PR 1.

## Constraints and Risks

- **File-size ratchet**: `WebShellSidebar.tsx` must stay within its current
  12,088-line ceiling by placing new components and helpers in dedicated
  modules, rather than raising the ceiling. The compatibility catalog lives in
  its own hook and is connected through the existing Activity controller.
- **Existing tests with non-live-state mocks**: Legacy unit tests mock only
  `group: 'pinned'` without enabling `workspace_session_live_state`. Keeping
  legacy pinned fallback when `liveStateEnabled === false` avoids breaking those
  contracts.
- **Linux Playwright WebKit vs. real iOS Safari**: Containerized Linux WebKit
  emulates iPhone 13/SE layout, `pointer: coarse`, `hover: none`, and vaul
  sheets, but differs from real iOS Safari in `maxTouchPoints` (`0`),
  `-webkit-touch-callout` (`false`), and hardware safe-area insets. All visual
  reports must explicitly disclose this boundary.

## Validation Plan and Acceptance Criteria

1. **Unit tests**: Add/update vitest coverage for:
   - `use-activity-catalog` zero queries while closed and immediate fetch on
     open;
   - `WebShellSidebar` query-key alignment, pinned derivation from active pages,
     truncated-page fallback, priority ordering, and collapsed-workspace group
     skipping;
   - `WorkspaceSection` loading skeleton rendering and accessibility attributes;
   - `SessionSortMenu` / `SessionSortSheet` and `WorkspaceMenu` /
     `WorkspaceMenuSheet` touch bottom-sheet behavior and single-line path
     truncation;
   - Touch target CSS, sticky workspace headers, and touch shortcut-bar hiding.
2. **24-workspace A/B performance benchmark**: Measure current `origin/main`
   merge-base vs. this branch across multiple runs in a realistic 24-workspace
   harness, reporting median total initial requests, per-workspace `/sessions`
   requests, total response bytes, and 5th workspace (`qwen-code`) time to first
   sessions, with explicit loopback caveats.
3. **Dual-engine visual verification (Chromium + WebKit)**: Capture Before/After
   screenshots at iPhone 13 (390×844) and iPhone SE (320×568) covering loading
   skeletons, `SessionSortSheet`, `WorkspaceMenuSheet` (no orphan path wrap and
   all actions reachable), enlarged touch targets, sticky workspace headers, and
   `SessionSearchDialog` without desktop shortcut footer.
4. **Repository gates**: `npm run build`, `npm run typecheck`, ESLint/Prettier,
   targeted `packages/web-shell` vitest suites, and `ts-file-size-ratchet` all
   pass.
