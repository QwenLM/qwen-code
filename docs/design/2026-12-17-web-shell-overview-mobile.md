# Web Shell Session Overview Mobile Adaptation (Slice 1–4)

[English](2026-12-17-web-shell-overview-mobile.md) | [简体中文](2026-12-17-web-shell-overview-mobile.zh-CN.md)

Status: Implemented, 2026-12-17.

## 1. Problem and Baseline

On a phone, the Session Overview panel in Web Shell rendered the full desktop table. The table's minimum column widths total roughly 900px (select 40 + title 260 + status 144 + model 180 + updated 96 + actions 180), while an iPhone CSS viewport is 375–440px. At narrow widths the right actions column was unpinned, but the select and title columns stayed pinned, so users still had to scroll horizontally through a narrow sliver to reach status, model, time, and actions.

The top control area wrapped across many rows: search, workspace filter, refresh, eight status filter buttons, parent/child grouping, side-panel toggle, model/channel filters, and model refresh. Stacking another grouping entry would make the first screen even shorter.

Two queue-navigation gaps broke continuous triage:

- In flat mode, `buildOverviewDisplayRows()` ignored `sortByTime`, while the table sorted `updatedAt`; the visible list order and Previous/Next side-pane navigation could disagree.
- When the session being handled left the active filter (for example after approval clears “Needs attention”), `resolveSideSessionNavigation()` fell back to `navigable[0]`, jumping back to the head of the queue instead of continuing to the next surviving item.

In narrow overlay mode, the side-session header kept five 44×44px controls plus a queue counter, leaving roughly 80–100px for the title at 390px.

## 2. Goals and Non-Goals

### Goals

- Keep desktop (`>= 768px`) table, sorting, pagination, selection, and split pane unchanged; adapt narrow viewports by viewport width breakpoint rather than device or user-agent detection.
- Below 768px, replace the table with a dense vertical session list that has no horizontal page scrolling and gives each session a single-row action entry.
- Below 768px, replace the wrapped desktop toolbar with a two-row mobile toolbar and move secondary filters, grouping, and sorting into one bottom filter sheet.
- Align flat-mode sorting with the display order consumed by side-session navigation, and preserve queue continuity when the active session departs the current filter list.
- Streamline the overlay session header so the title owns its own line while Previous/Next stay one tap away and secondary actions live under a More menu.
- Keep all new copy in the dedicated overview message catalog across EN, ZH, ZH_TW, RU, and AR.

### Non-Goals

- A unified “needs me” task inbox (S5) or explicit multi-select mode with a consolidated batch action bar (S6).
- Mobile adaptation for parent/child and Stack grouping rows beyond the existing grouping toggle and group badges (S7).
- New live-refresh or scroll-position stability semantics beyond preserving filters and returning to the last handled row (S8).
- Changing pagination to infinite scroll or load-more (S9).
- Changing daemon APIs or session data models. This is client-only.

## 3. Design

### 3.1 S1: Narrow-viewport compact list and single-row action sheet

`OverviewMobileList` (`client/components/overview/OverviewMobileList.tsx`) renders when `useIsLargeScreen('(max-width: 767px)')` matches and `!sideSession.sideBySideActive`. It receives the same TanStack table instance, so sorting, pagination, row selection, rename state, group expansion, and action eligibility stay shared with the desktop table.

Each row is a dense list item, not a large card:

- Left: a compact checkbox that preserves the existing selection model and `aria-label`.
- Main content, two lines for ordinary idle sessions:
  - Line 1: group expand/collapse button when applicable, child depth indent (12px for depth 1, 20px for depth 2), non-idle status cue with `data-web-shell-session-status-cue`, color dot, title button with `data-web-shell-session-title` clamped to at most two lines, and current/sub-session badges. The clamp is applied to an inner `span` (`.titleText`), not the `<button>`, because WebKit ignores `-webkit-line-clamp` on button elements.
  - Line 2: workspace, openable PR badge, branch, model (when enabled), and a right-aligned relative time.
- Line 3 is rendered only when there is non-idle signal: non-idle status pill, queued prompts, background tasks, PR summary, child aggregate badges, removed-worktree restore action, or group selection action.
- Right: a single `⋯` button (`data-web-shell-overview-row-actions`, minimum 44×44px) that opens a bottom action sheet.

The action sheet reuses the existing `ui/drawer` primitive and portal root. It shows the session title and workspace/branch metadata, then only eligible actions with live disabled states: Details, Stop turn, Release, Rename, Bind PR, Export, Archive, and a destructive Delete group. Choosing Details swaps to a second bottom drawer that renders `SessionDetailsContent`. Focus returns to the invoking row action when the sheet closes (unless another dialog took over), and actions hand off to existing confirm dialogs without the closing drawer blocking clicks.

Rows support tap-to-open and title-to-open, preserve text selection guards, inline rename with a 16px input floor to avoid iOS focus zoom, and `data-web-shell-overview-row-id` so the return-positioning logic can find the row.

### 3.2 S2: Two-row toolbar and unified filter sheet

`OverviewMobileToolbar` (`client/components/overview/OverviewMobileToolbar.tsx`) replaces the desktop search/status/group controls below 768px:

- Row 1: a non-wrapping search input (16px font floor, clear button when non-empty), optional compact resource-headroom warning entry, a Filters button with an active-filter count badge (`data-web-shell-overview-mobile-filter-trigger`, `data-web-shell-overview-mobile-filter-count`), and a refresh button.
- Row 2: a single-row quick status strip (`all`, `attention`, `running`), plus a “More” button that echoes the selected secondary status when the active filter is one of the others. The strip may scroll horizontally within itself but never wraps into extra rows.
- The desktop side-panel toggle is hidden because narrow side sessions are overlays. Model/channel controls and model refresh move into the filter sheet instead of occupying the first screen.
- Batch model switching remains available: when `modelEnabled`, a session is selected, and the provider filter is not managed-only, `OverviewModelControls` renders in `switchOnly` mode so only its “Switch model” trigger and dialog appear.

`OverviewFilterSheet` (bottom drawer) holds five sections: all eight status filters with counts, workspace checkboxes when multiple workspaces exist, model and channel selects (16px font, ≥44px height) plus model refresh, flat/parent grouping segmented control, and priority/newest/oldest sorting segmented control. Reset only touches non-default state so resetting grouping or sorting does not clear workspace exclusions. The footer primary button reports the filtered session count and closes the sheet. Pure helpers `countActiveOverviewFilters`, `getOverviewSortMode`, and `sortingStateForMode` are exported for tests.

`OverviewDesktopFilterBar` was extracted from `SessionOverviewPanel` to keep that oversized production file under the repository's net-growth advisory threshold while preserving the exact desktop DOM and class names.

### 3.3 S3: Sorting/navigation alignment and anchored queue continuation

- `compareCardsByTime()` is shared by the grouped and flat branches of `buildOverviewDisplayRows()`, so flat mode honors `sortByTime` stably without mutating the input array; the table uses `manualSorting: true` in every mode so visible row order equals `displayRows`.
- `OverviewSideSessionQueueAnchor` records the active identity plus ordered preceding and following identity lists (`buildSideSessionQueueAnchor`). `resolveSideSessionNavigation()` returns `departed: boolean`. While the active session remains in the list, anchors update without auto-navigating even if new sessions are inserted at the head. When the active session leaves the filter, `next` picks the first still-present identity from `followingIds`, and `previous` picks the first from `precedingIds`; edge cases fall back to the first surviving neighbor (or `navigable[0]` when no successor anchor remains). Anchors reset when the active identity changes so neighbors never leak across sessions.
- When the filtered queue becomes empty (`total === 0`, `departed: true`), the overlay/split pane stays open and shows a non-blocking queue-complete banner with a manual Back to overview button (`data-web-shell-overview-side-queue-done`). No automatic close or jump occurs.

### 3.4 S4: Streamlined overlay header and return positioning

In overlay mode (`overlay === true`), the side-session header keeps Back plus three 44×44px buttons: Previous, Next, and a More `⋯` menu. When the queue is empty, only Back and More remain. The title owns row 1 of the identity block; row 2 holds workspace, PR badge (when openable), compact queue counter (`position/total`, using `–/total` when position is null), and branch name in that priority order. A container query hides the secondary branch when an openable PR badge is present and width is constrained. Open full screen and Open in new tab move into the More menu, rendered through `useWebShellPortalRoot()`. Desktop split mode keeps its existing header unchanged.

On returning from overlay to overview, `OverviewWithSideSession` still restores the captured list scroll position first. Only when the user navigated to a different session during the overlay visit, and that last session is still in `displayRows`, it finds the matching row (`data-web-shell-overview-row-id`, then `aria-current="true"`, then the last recorded title index with label match) and calls `scrollIntoView({ block: 'nearest' })` only if the row lies outside the visible viewport. Filters, search, pagination, and grouping state stay untouched.

## 4. Constraints and Compatibility

- Viewport breakpoint `(max-width: 767px)` is the sole narrow trigger; no device/UA sniffing.
- Desktop `>= 768px` keeps the DataTable, desktop filter bar, side panel toggle, and split pane headers unchanged. Existing desktop and hidden jsdom tests default to desktop behavior.
- React 18 and 19 compatibility: only existing `ui/` primitives (Drawer, DropdownMenu, Button, Checkbox) and portal root are used; no new React 19-only ref semantics.
- Managed-host bundles must stay daemon-runtime free; all new UI lives under `client/components/overview`.
- Typography: non-input font sizes scale through `--web-shell-font-scale` and stay ≥ 12px; text inputs and selects use a 16px floor to prevent iOS Safari focus zoom.
- All new UI copy lives in `overview-messages.ts` for EN, ZH, ZH_TW, RU, and AR, with zh-TW free of simplified-only glyphs.
- Safe areas are owned by the outer `.app` container; the overlay header and drawers add bottom safe-area padding only where they create their own scroll containers, avoiding double top/bottom insets.
- `SessionOverviewPanel.tsx` stays within the file-size advisory budget by extracting the desktop filter bar (net +61 lines).

## 5. Verification

Planned/run checks on the integrated branch (Node 22.23.4):

- Unit: 16 test files, 309 tests passed across `client/components/overview`, `SessionOverviewPanel.test.tsx`, `SessionOverviewPanel.resource-headroom.test.tsx`, and `secondary-typography.test.ts`.
- Typecheck: `npm run typecheck --workspace=@qwen-code/web-shell` passed (app, e2e, and type-test tsconfigs).
- Lint/format: Prettier, Oxlint, and ESLint passed on all changed/new files.
- Build: `npm run build --workspace=@qwen-code/web-shell` passed.
- E2E against Vite dev server: `web-shell.session-overview.spec.ts` (18 tests, Chromium desktop/narrow) and `web-shell.session-overview.mobile.spec.ts` (4 tests, mobile-chromium) passed; mobile-webkit on `hooks19964-wk:r6` with `webkit-2311` passed 4/4.
- Production preview (`vite preview`) on Chromium: the 17 non-shadow harness tests passed; the shadow DOM harness test requires the dev server because preview cannot transform its TSX fixture module.

Known verification boundary: Linux Playwright WebKit on iPhone 13 emulation reports `maxTouchPoints: 0` and does not support `-webkit-touch-callout`; real iPhone Safari / Home Screen PWA behavior (dynamic toolbar, visual viewport, native keyboard) was not tested here. The 16px input floor and safe-area styles were checked via computed styles and layout boxes, not native iOS focus behavior.

## 6. Acceptance Criteria

- 375/390/393/430/440px viewports show the compact list with zero horizontal panel/document overflow and no DataTable `table-container`.
- Below 768px the mobile toolbar occupies two rows; search and filter entry stay on row 1, and quick filters never wrap into multiple rows.
- At 390×844, at least six session rows are fully visible in the first screen for a normal list, with idle rows using two lines and signaled rows adding only a third line.
- Row action buttons and overlay Back/Previous/Next/More controls measure at least 44×44px in rendered boxes (sub-pixel tolerance).
- Changing flat-mode time sorting changes both visible rows and Previous/Next queue order; handling a session out of the filter continues to the next surviving neighbor; an emptied queue shows the completion banner without auto-closing.
- Returning from an overlay after navigating to another session keeps the last handled row visible while preserving search, filters, grouping, and pagination.
- Desktop `>= 768px` table and split pane behavior remain unchanged.

## 7. Follow-Up

Not included in this batch: a unified actionable-attention view (S5), an explicit selection mode with a compact batch bar and consolidated model switching (S6), mobile adaptation for parent/child and Stack grouping (S7), real-time list reorder/scroll stability (S8), and pagination/load-more adjustments (S9). Stack grouping (local branches S1/S2) is not merged here; the filter sheet grouping control is structured to add a Stack option later.
