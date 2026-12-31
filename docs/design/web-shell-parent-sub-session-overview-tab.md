# Web Shell Parent Sub-Sessions Overview in Right Panel Tab

[中文](./web-shell-parent-sub-session-overview-tab.zh-CN.md)

## Background

Inside an active parent session, opening **Session Overview** (`composer-fleet-open-overview`) previously mounted `ParentSubSessionOverview` as a modal `<Dialog>` (`sm:max-w-5xl`). In daily multi-sub-session workflows, the modal introduced four points of friction:

1. **Broken continuous triage**: Clicking any child row in `parentScope` opens that child session in the right-side `ArtifactPanel`, which forced `ParentSubSessionOverview` to close its modal (`onOpened: close`) so the panel could become visible. Inspecting several child sessions required repeatedly reopening the dialog and losing search query, filter selection, checkbox selection, and scroll position each time.
2. **Blocked parent context**: The modal covered the parent conversation and composer draft, preventing users from cross-referencing parent messages while deciding on follow-ups or stops.
3. **Nested modal stacking**: Batch follow-up (`<Dialog>`) and batch stop confirmation (`<AlertDialog>`) inside `SubSessionsOverview` stacked a second modal on top of the overview dialog.
4. **Split mental model**: A session exposed `SubSessionFleetPanel` inside the 320px right `EnvironmentPanel` alongside a separate modal dialog for full search and batch operations, without a clear upgrade path between them.

## Goals

- Host the parent-scoped sub-sessions overview as a first-class tab (`kind: 'sub_sessions'`) inside the existing right-side `ArtifactPanel` (`RightPanelShell`).
- Keep the overview tab open and mounted (`hidden` when inactive) when opening child `session` tabs in the same panel, preserving search input, status filters, checkbox selections, and scroll position across tab switches.
- Keep desktop side-by-side layout, drag resizing (`320px` minimum, `500px` default), one-click fullscreen expansion for wide triage, and narrow-viewport `<Drawer>` support without adding a third sidebar slot.
- Adapt `SubSessionsOverview` row and batch-bar layout to container width (`@container (max-width: 680px)`) so 320–680px docked/drawer panels never overflow horizontally while wider/fullscreen widths keep the horizontal desktop layout.
- Provide a direct header action inside `EnvironmentPanel`'s Sub-sessions section (`environment-sub-sessions-open-overview`) to jump from the compact 320px fleet summary into the full `ArtifactPanel` overview tab.
- Preserve existing non-disruptive guarantees: opening/closing does not change the URL, does not clear unsent parent composer drafts, stays open across transient disconnects, closes/prunes on identity/workspace/lock/owner invalidation, and contains lazy-load failures inside `PageBoundary`.

## Non-Goals

- Do not add a third independent sidebar or widen `EnvironmentPanel` beyond its fixed 320px layout.
- Do not change the global top-level Session Overview page (`activePanel === 'sessions'`) or its `OverviewWithSideSession` split layout.
- Do not change backend daemon APIs or add a new `WebShellRightPanelItem` opt-in key (host customization stays backward compatible, matching `artifacts`, `context_usage`, `token_usage`, `team`, and `swarm`).

## Design Decisions

### 1. Tab Contract & Sibling-Module Architecture

To respect the production file-size ratchet on `App.tsx` and `ArtifactPanel.tsx`, all tab contract logic and host UI live in dedicated modules:

- `packages/web-shell/client/components/overview/sub-sessions-overview-tab.ts`:
  - `SubSessionsOverviewPanelTabData`: `{ id: 'sub-sessions:<sessionId>', kind: 'sub_sessions', title, sessionId, workspaceCwd }`.
  - Pure helpers for persistence and lifecycle checks: `subSessionsOverviewTabId`, `parsePersistedSubSessionsOverviewTab`, `serializePersistedSubSessionsOverviewTab`, `restoreSubSessionsOverviewTab`, `isSubSessionsOverviewTabValid`.
- `packages/web-shell/client/components/overview/SubSessionsOverviewTabHost.tsx` (+ `.module.css`):
  - Exports `SubSessionsOverviewTabIcon` (`GitForkIcon`) and `SubSessionsOverviewTabHost`.
  - Renders a full-height flex column (`container-type: inline-size`) wrapping `<PageBoundary onBack={() => onCloseTab(tab.id)}>` and `<SessionOverviewPanel parentScope={...} pollingPaused={!active} />`.
  - Keeps the tab open when a child row opens in `ArtifactPanel`. A newer row selection, leaving the overview, unmounting the host, or changing the session owner invalidates pending remote lookups.
  - Moves focus to the overview search input (falling back to the host container) when explicitly opened or re-triggered.

### 2. Keep-Alive Rendering in `ArtifactPanel`

- `ArtifactPanel` adds `'sub_sessions'` to `bodySideTask` (zero outer padding, `overflow: hidden`) so the tab host pins the search box above an independently scrollable list.
- Like `files` and `web_preview`, open `sub_sessions` tabs stay mounted in a `<div className="h-full" hidden={tab.id !== activeTab?.id}>` wrapper while present in `tabs`.
- Because `SubSessionsOverview` sets `discoveryCards = []` in `parentScope` mode, the kept-alive host passes `pollingPaused={!active}`, which idles the panel's list, live-state and status polling while it is hidden; row data still flows from the parent's live `tasks` prop, and search, filter, selection, and scroll state survive switches to child `session` tabs.
- The host normalizes the `App.tsx`-supplied context (and its inline `refresh` closure) into a stable object and is itself memoized, so a mounted-but-hidden overview skips re-renders caused only by unrelated App renders (for example streamed tokens) while still calling the freshest `refresh`.

### 3. Lifecycle, Persistence, and Workspace Lock

- `useParentSubSessionOverview` (`App-parent-sub-session-overview.tsx`) manages opening, focus requests, and invalidation against `ArtifactPanel` tabs:
  - `open` is available when `!managedMode`, `status === 'connected'`, `sessionId` and `workspaceCwd` exist, and `(!lockedWorkspaceCwd || lockedWorkspaceCwd === workspaceCwd)`.
  - During a transient disconnect (`status === 'disconnected'`), `open` becomes `undefined`, while an already-open `sub_sessions` tab remains open.
  - On invalidation for the active session (`managedMode`, `workspaceCwd` change, `lockedWorkspaceCwd` mismatch, or `owner.isCurrent() === false`), the stale `sub_sessions` tab is closed; `lockedWorkspaceTabs` in `utils/composerTasks.ts` also filters mismatched `sub_sessions` tabs immediately.
  - Session switching continues to rely on `App.tsx`'s per-session `ArtifactPanel` state swap without prematurely deleting another session's saved tab.
  - The App keeps a one-shot focus request for the exact tab object created on each explicit open. Once consumed, it cannot replay when the dock switches to a drawer or a session is restored.
- Tab persistence follows `team` / `swarm` / `artifacts`: `localStorage` stores `{ id, kind: 'sub_sessions', title, sessionId, workspaceCwd }` and restores it only when `!managedMode`, `sessionId` and `workspaceCwd` match the active session, and workspace lock permits it.

### 4. Container-Responsive Layout

- `SubSessionsOverview.module.css` enables `width: 100%; container-type: inline-size;` on `.root`, tightens padding and batch-bar alignment at `@container (max-width: 680px)` while keeping the compact three-column row layout for desktop docked panels, and stacks `.rowActions` onto row 2 at `@container (max-width: 390px)` for ultra-narrow dragged widths and mobile drawers.
- Desktop docked (`320–680px`) and mobile drawer (`359px`) render cleanly without horizontal overflow; widening the panel past `680px` or entering fullscreen restores the wide single-row desktop layout.

### 5. Entry Points & Accessibility

- `ComposerTaskChips` removes `aria-haspopup="dialog"` from both `composer-fleet-open-overview` triggers (fleet dropdown button and standalone post-acknowledge chip) because they open a panel tab rather than a modal dialog.
- `EnvironmentPanel` adds an optional `onOpenSubSessionsOverview` header action (`data-testid="environment-sub-sessions-open-overview"`, using `sectionHeaderRow` + `sectionHeaderAction`, matching Scheduled Tasks) when the parent overview is available.
- Opening via a trigger captures it in `artifactPanelTriggerRef` (when `ArtifactPanel` was closed); closing the drawer or docked panel restores focus to the trigger when connected, or falls back to the composer editor when the trigger has unmounted (for example after all sub-sessions finish and disappear).
- Opening a child from the overview hides the host, so a row that holds focus would drop it to `document.body`; after the open succeeds the host moves focus to the newly selected tab in the same panel, keeping keyboard users oriented.

## Acceptance Criteria

1. Clicking **Session Overview** from `ComposerTaskChips` (active fleet menu or post-acknowledge chip) or `EnvironmentPanel` opens and focuses the `Sub-sessions` tab in `ArtifactPanel` without changing URL or clearing unsent composer drafts.
2. Opening a child session from the overview tab opens a `session` tab in the same `ArtifactPanel` while keeping the `Sub-sessions` tab open; switching back to `Sub-sessions` preserves search query, active filter, checkbox selection, and scroll position.
3. No horizontal overflow or clipped buttons occur at desktop docked (`1280×820`, `500px` panel), narrow dragged width (`320px`), fullscreen, or mobile drawer (`375×760`, dark theme).
4. Batch follow-up `<Dialog>` and batch stop `<AlertDialog>` open cleanly above docked, drawer, and fullscreen `ArtifactPanel` states without nested dialog stacking.
5. Transient disconnects keep an open `sub_sessions` tab open; workspace lock mismatch, owner invalidation, or `managedMode` removes it; lazy-load failures stay contained in `PageBoundary` with a working Back action.
6. Closing the `ArtifactPanel` after opening from a trigger restores focus to the trigger when connected, or falls back to the composer editor if the trigger was removed.
7. While the overview is hidden behind a child tab, it makes no extra session-list or status requests on timers, error retries, page resume or network reconnection. This includes standalone sessions and secondary workspaces without live-state coverage.
8. A delayed remote lookup cannot override a newer local selection. Resizing the dock into a drawer while typing keeps the parent editor focused.
