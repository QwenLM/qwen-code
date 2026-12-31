# Web Shell Session Overview Mobile Adaptation — Batch 2 (S5–S8)

[English](2026-12-17-web-shell-overview-mobile-batch2.md) | [简体中文](2026-12-17-web-shell-overview-mobile-batch2.zh-CN.md)

Status: Implemented, 2026-12-17.

## 1. Baseline and Remaining Gaps

Batch 1 (S1–S4) replaced the narrow-screen overview table with a compact vertical list and row action sheet, reduced the mobile toolbar to two rows with a unified filter sheet, aligned flat-mode sorting with queue navigation, anchored queue continuation after a handled session leaves the filter, and streamlined the overlay header with identity-based return positioning.

Batch 2 addresses the next priority tier from the iPhone review:

- There was no unified “needs me” view: approval, question, error, and PR intervention were spread across status filters with no deduplicated count or reason breakdown.
- Every mobile row permanently showed a selection checkbox and the footer batch controls wrapped into a tall block; batch model switching sat above the list while other batch actions sat in the footer.
- Parent/child group rows used a small disclosure control, wrapped aggregate badges across lines, and exposed “Select group” only when model switching was enabled.
- Live state updates could reorder rows while a finger or scroll was active, and returning to a foregrounded tab or BFCache page had no panel-level resume refresh path or retained-stale-data notice.

This base branch has no Stack grouping model (Stack grouping lives on a separate local branch); this batch adapts the existing parent/child grouping only and does not fabricate Stack fields or options.

## 2. Goals and Non-Goals

### Goals

- Add a mobile-only unified actionable triage strip with deduplicated counts per reason, reason filtering, and mutual exclusion with the concrete status filter.
- Replace always-visible mobile checkboxes with an explicit selection mode, a compact selection bar, and a single sticky bottom batch bar that integrates Stop, model switching, and secondary batch actions.
- Adapt parent/child group rows for mobile: 44×44px disclosure target, single-line aggregate signal strip, and an unconditional group-selection entry.
- Keep mobile row order stable during touch/scroll interactions while content updates live, and complement existing visibility wakeups with BFCache/online/long-hidden resume refresh plus a non-blocking retained-stale notice.
- Preserve desktop (`>= 768px`) behavior, existing daemon APIs, and all five shipped locales.

### Non-Goals

- Changing daemon APIs, session data models, or introducing retry-exhaustion/Watch-and-Fix watch-state fields that are absent from this baseline.
- Stack grouping UI or merging the separate Stack branch.
- S9 pagination/load-more/long-list virtualization work.
- Real iPhone Safari/PWA native behavior verification (dynamic toolbar, native keyboard).

## 3. Design

### 3.1 S5: Unified actionable triage view

- Pure module `overview/overview-triage.ts` defines `OverviewTriageReason = 'question' | 'approval' | 'error' | 'prAttention'` in priority order (`OVERVIEW_TRIAGE_REASON_ORDER`). Each session maps to at most one reason: `askUserQuestion` → `question`, `needsApproval` → `approval`, `error` → `error`, `hasPrNeedsAction` → `prAttention`; normal running, background, idle, and merged-pending-cleanup sessions are excluded.
- `deriveOverviewTriage(cards)` returns `total` (unique actionable sessions), per-reason `counts`, and `items`; `matchesOverviewTriage` and `sortCardsForTriage` (stable, non-mutating) power filtering and default ordering. When triage mode is active and the user has not selected a time sort, actionable rows are ordered by reason priority; explicit newest/oldest sorting still wins.
- `OverviewTriageSummary` renders a single horizontally scrollable strip on mobile (`<768px`, local provider view) above the list, only when `total > 0` or a triage filter is active so it takes no vertical space when there is nothing to handle. Buttons are at least 44×44px, `touch-action: manipulation`, and font sizes scale through `--web-shell-font-scale` at ≥12px.
- The “Actionable N” chip toggles all actionable sessions; reason chips show only non-zero counts and toggle a specific reason, while an active reason stays visible at zero so it remains clearable. Entering triage sets `statusFilter` to `all`; changing any status filter clears `triageFilter`, and widening the viewport back to desktop or leaving the local Sessions view clears it too. The mobile filter sheet counts `triageFilter` toward its active badge, clears it on Reset, and reports the live filtered result count. Triage filter state is included in user-driven filter resets (pagination, details, selection), and `filteredCards` flows into display rows and side-session queue navigation so handled items naturally leave the actionable queue.

### 3.2 S6: Explicit selection mode and compact batch bar

- Mobile rows render no checkbox by default. `OverviewMobileToolbar` adds a 44×44px select-mode button; entering selection mode clears prior selection, and leaving mobile layout or canceling clears selection and exits the mode. If explicit selections already exist when the viewport becomes mobile (for example after resizing from desktop), the panel enters selection mode carrying them and returning to desktop keeps that selection.
- In selection mode the toolbar slot is replaced (not stacked) by `OverviewMobileSelectionBar`: cancel button, selected count, collapsed-hidden warning when selected sessions are not in `displayRows` (e.g. “Includes 1 collapsed”), and Select all / Clear selection operating on `filteredCards`. Rows show checkboxes, row/title taps toggle selection without opening a session, row action `⋯` is hidden, and group disclosure still only expands/collapses.
- `OverviewMobileBatchBar` is a sticky bottom bar with bottom safe-area padding. It exposes Stop (existing cancellability and partial-count semantics), model switching (the existing `OverviewModelControls` switchOnly node is moved from above the list into the bar; desktop inline controls are unchanged), and More opens a bottom drawer with Release, Archive, Delete, Open in new tab, and Open in split (when supported), all honoring existing eligibility and `batchBusy` disabling.
- Batch drawer actions that open confirm dialogs use a pending-action handoff: the drawer closes first (with lowered z-index/pointer-events while closing) and invokes the confirm action on the next tick so the closing sheet never blocks the dialog. While selecting on mobile, the legacy footer (including pagination and batch buttons) is hidden; exiting selection restores it.

### 3.3 S7: Parent/child grouping mobile adaptation

- Group disclosure buttons are styled to a 44×44px rendered box (`size-11` plus CSS) with negative block margins so ordinary row density is largely preserved and the title remains independently clickable.
- Mobile aggregate badges and signal rows use `flex-wrap: nowrap` with horizontal overflow scrolling so a group with many aggregate signals never grows into multiple extra lines. Desktop `OverviewGroupBadges` rendering is unchanged.
- “Select group” appears whenever `groupMembers` exist rather than being gated on `modelEnabled`, still merging all group members into the existing row selection; on mobile, tapping it while not already in selection mode enters selection mode with that group selected. Child indentation stays capped at depth 1/2 (12px/20px).
- Stack grouping remains out of scope on this baseline; the filter sheet grouping options stay an array ready for a future Stack option.

### 3.4 S8: Stable mobile order, resume refresh, and stale notice

- `useStableMobileRowOrder` (`use-stable-mobile-row-order.ts`) and pure `stabilizeRowOrder` freeze row identity order while the user touches/points on the list or scrolls a scrollable ancestor. Frozen order preserves still-present rows using their latest data objects (contents update live), appends newly arrived rows at the end, and drops removed rows immediately. Order settles to the latest incoming order `600ms` after the last interaction. Group expand/collapse releases the freeze first so newly inserted children appear directly under their parent; a group expanded at the loaded page boundary expands `loadedPages` to cover its children, while expanded groups beyond the loaded window do not trigger auto-loading. Listeners and timers are cleaned up on unmount.
- `useOverviewResumeRefresh` triggers the panel’s existing `refresh()` when the document returns visible after being hidden for at least `30s`, on BFCache `pageshow` with `persisted === true`, and on `online` (`online` while the document is hidden is deferred until the document becomes visible, and a busy refresh that refuses to start does not consume the throttle window); calls are throttled by `15s`, visible-only visibility events and initial mount do not trigger, and the latest callback is read through a ref. Existing catalog-store/live-state visibility wakeups remain in place.
- The panel combines stale state from `useScopedSessions()`, other-workspace catalog snapshots, and retained standalone sessions and shows a compact `role="status"` notice (`data-web-shell-overview-stale-notice`) when any retained source is stale and no fetch/error is active (`stale && cards.length > 0 && !loading && !refreshing && !error` in local view), without stacking on top of the existing `loadFailed` notice or adding a permanent freshness counter.
- To stay within the repository’s production file-size advisory budget, `OverviewDesktopToolbar`, `OverviewEmptyMessage`, and `OverviewStaleNotice` were extracted from `SessionOverviewPanel.tsx` with unchanged DOM/behavior, reducing its net growth versus `6da4f8700606` to +72 lines (under the +80 advisory threshold; file remains below the 5,000-line hard ceiling).

## 4. Constraints and Compatibility

- Narrow behavior is driven solely by the existing `(max-width: 767px)` viewport breakpoint and `useIsLargeScreen`, never device/UA sniffing.
- Desktop (`>= 768px`) overview table, toolbar, batch footer, model controls, and parent/child grouping markup are unchanged; jsdom tests default to desktop behavior.
- React 18/19 compatible: only existing `ui/` primitives and `useWebShellPortalRoot()` portal containers are used.
- All new copy stays in `overview-messages.ts` across EN, ZH, ZH_TW, RU, and AR; zh-TW contains no simplified-only glyphs; every non-English entry differs from English.
- Non-input typography scales through `--web-shell-font-scale` and remains ≥12px; mobile search inputs and selects keep the 16px floor. Managed-host bundles stay free of daemon-runtime imports.

## 5. Verification

Run on the integration branch (Node 22.23.4):

- Unit tests: 22 files, 350 tests passed across `client/components/overview`, `SessionOverviewPanel.test.tsx`, `SessionOverviewPanel.resource-headroom.test.tsx`, and `secondary-typography.test.ts`.
- Typecheck: `npm run typecheck --workspace=@qwen-code/web-shell` passed (app, e2e, type-tests).
- Format/Lint: Prettier, Oxlint (0 warnings/errors), and ESLint passed on all changed/new files.
- Build: `npm run build --workspace=@qwen-code/web-shell` passed.
- E2E:
  - Vite dev server: `web-shell.session-overview.mobile.spec.ts` 8/8 on mobile-chromium; 8/8 on mobile-webkit; `web-shell.session-overview.spec.ts` 18/18 on chromium desktop/narrow (including shadow portal and narrow 499px paths).
  - Production preview (`vite preview`): `web-shell.session-overview.mobile.spec.ts` 8/8 on mobile-chromium.
- WebKit container note: the previously cached `hooks19964-wk:r6` image was no longer present and registry pulls timed out; used the `node:22-bookworm` fallback, installed WebKit system deps via `playwright install-deps webkit` as root, then ran tests as the host uid with the existing `/tmp/pw-webkit-bookworm` `webkit-2311` cache.
- Known boundary: Linux Playwright WebKit emulation reports `maxTouchPoints: 0` and no `-webkit-touch-callout`; real iPhone Safari/Home Screen PWA native behaviors were not validated.

## 6. Acceptance Criteria

- At 390px the triage strip shows the unique actionable total and non-zero reason counts in one row (no wrap), filters rows by reason, is mutually exclusive with status filters, and hides when nothing is actionable.
- Mobile rows show no checkboxes in normal mode; select mode replaces the toolbar, toggles selection via row/title taps without opening sessions, hides row actions, shows selected count and collapsed-hidden warning, supports select-all/clear, and exits cleanly on cancel/resize.
- The bottom batch bar exposes Stop, model switching (when enabled), and More (release/archive/delete/open tab/split) with existing eligibility and working confirm handoff; the legacy footer returns after exiting selection mode.
- Parent/child group disclosure measures at least 44×44px, aggregate signals stay on one scrollable line, “Select group” works without model switching enabled, and child indentation remains capped.
- During active scroll/touch, live updates change row content without reordering rows; order settles within ~600ms after interaction; pageshow-persisted/online resuming refreshes through the panel and duplicate resume events within 15s are throttled; retained stale data shows a non-blocking notice without displacing the error notice.
- Desktop table, filters, footer, and model controls remain unchanged.

## 7. Follow-Up

Not included in this batch: S9 pagination/load-more and long-list performance tuning; Stack grouping mobile adaptation after the Stack branch is merged; true iPhone Safari/PWA validation; and richer triage reasons such as retry exhaustion or excluding Watch-and-Fix auto-handled PRs once reliable data sources exist on the base branch.
