# Web Shell Session Overview Mobile Adaptation — Batch 3 (S9)

[English](2026-12-17-web-shell-overview-mobile-batch3.md) | [简体中文](2026-12-17-web-shell-overview-mobile-batch3.zh-CN.md)

Status: Implemented, 2026-12-17.

## 1. Baseline and Problem

After Batch 1 (S1–S4) and Batch 2 (S5–S8), narrow viewports (`< 768px`) used a compact vertical list, two-row toolbar, filter sheet, triage strip, explicit selection mode with a sticky batch bar, adapted parent/child grouping, stable row ordering, and resume refresh.

One desktop remnant still occupied the bottom of normal mobile mode: the pagination footer (`data-web-shell-session-footer`) with rows-per-page dropdown, page count, and Previous/Next buttons. On a phone, flipping pages back and forth breaks vertical scanning and spends permanent footer space even when no rows are selected.

## 2. Goals and Non-Goals

### Goals

- Below 768px, remove the desktop pagination footer in normal browsing mode and replace page flipping with a compact, non-sticky “Load more” button at the tail of the list.
- When all rows are already visible (either a short list or after loading the final batch), render zero bottom pagination chrome.
- Move the per-load batch size (`10 / 50 / 100`) into the mobile filter sheet as a persisted display preference (shared with desktop `localStorage`), without counting it as an active filter or resetting it on “Reset filters”.
- Preserve the loaded mobile range across live updates and across opening/returning from a side-session overlay, and automatically expand the loaded range if the user steps via Previous/Next in the overlay to a session beyond the previously loaded count so return scroll positioning still finds that row.
- Keep desktop (`>= 768px`) `DataTablePagination` and footer behavior unchanged.

### Non-Goals

- Infinite scroll observers or DOM virtualization (defer until real long-list profiling warrants the complexity).
- Daemon API changes or server-side cursor pagination changes.
- Merging the separate Stack grouping branch.

## 3. Design

### 3.1 Progressive mobile load-more state (`use-mobile-load-more.ts`)

- Shared pagination constants and persistence (`OVERVIEW_DEFAULT_PAGE_SIZE = 50`, `OVERVIEW_PAGE_SIZES = [10, 50, 100]`, `readOverviewPageSize`, `writeOverviewPageSize`) live in `client/components/overview/use-mobile-load-more.ts` and are consumed by both mobile load-more and desktop `DataTablePagination`.
- `computeMobileLoadedRange(totalRows, pageSize, loadedPages)` calculates `{ visibleCount, remainingCount, nextBatchCount, maxPages }` cleanly and clamps `loadedPages` against shrinking row counts.
- `useMobileLoadMore` manages `loadedPages` (starting at `1`):
  - Resets back to `1` only when user-driven filters, grouping, or `pageSize` change.
  - Clamps (without resetting to `1`) when live updates shrink `displayRows.length`, so an expanded mobile list does not collapse back to page 1.
  - Watches `sideSession.activeIdentity` while the overlay is open: if the active session sits at index `i` past the currently loaded count, `loadedPages` expands via `requiredPagesForRowIndex(i, pageSize)` so that returning to the overview finds the target row in the DOM.
  - Resets and range expansion run in layout effects so a filter change or group expansion never paints an over-expanded or clipped frame; expanding a group whose parent is inside the loaded window raises `loadedPages` to include its children, while expanded groups beyond the loaded window do not trigger auto-loading.

### 3.2 List tail control and footer separation

- `OverviewMobileList` accepts optional `visibleLimit` and `footer`. When `visibleLimit` is provided, it slices `table.getPrePaginationRowModel().rows` (falling back to `table.getRowModel().rows` for lightweight test doubles) so progressive batches share the same TanStack table sorting, selection, and row identity model as desktop.
- `SessionOverviewPanel` aligns `visibleRows` with the same progressive slice on mobile so inline rename on rows beyond page 1 is never canceled by the off-page cleanup effect.
- `OverviewMobileLoadMore` renders a single non-sticky full-width outline button (`min-height: 44px`, `touch-action: manipulation`, scaled typography ≥12px) showing remaining count and `Showing X of Y` progress. When `remainingCount <= 0`, it returns `null`.
- The desktop pagination footer (`data-web-shell-session-footer`) is now gated on `!useMobileList` (desktop only); mobile selection mode continues to use its dedicated sticky `OverviewMobileBatchBar`.

### 3.3 Filter-sheet batch size setting

- `OverviewFilterSheet` adds a `pageSize` segmented section (`10 / 50 / 100`) under `showLocalViewSections` when `pageSize`, `pageSizes`, and `onPageSizeChange` are provided.
- Changing batch size calls `writeOverviewPageSize(next)` and updates `pagination` to `{ pageIndex: 0, pageSize: next }`, which resets mobile `loadedPages` to `1` and keeps desktop preferences synchronized.
- `pageSize` is excluded from `countActiveOverviewFilters` and unaffected by the filter sheet’s “Reset” button.
- On the SubSessions tab the mobile filter sheet hides session-only sections (status, model, grouping, sorting, page size) and labels its footer button Done; the active badge counts only applicable filters.

### 3.4 File-size discipline

- Moving pagination persistence into `use-mobile-load-more.ts`, extracting `useMobileSelectionMode` into `OverviewMobileSelectionBar.tsx`, and extracting standalone session loading into `use-standalone-overview-sessions.ts` keeps `SessionOverviewPanel.tsx` below the repository’s +80 net-line advisory threshold.

## 4. Constraints and Compatibility

- Narrow behavior uses only `(max-width: 767px)` via `useIsLargeScreen`; no device/UA sniffing.
- Desktop (`>= 768px`) keeps `DataTablePagination`, footer counts, and batch actions unchanged.
- React 18/19 compatible, daemon-free managed-host invariant preserved, typography uses `--web-shell-font-scale` ≥12px.
- All three new copy keys (`sessionsOverview.mobile.sectionPageSize`, `loadMore`, `loadedProgress`) are shipped across EN, ZH, ZH_TW, RU, and AR with zh-TW verified free of simplified-only glyphs.

## 5. Verification

Run on branch `feat/web-shell-overview-mobile-s9-load-more` (Node 22.23.4):

- Unit tests: 23 files, 360 tests passed (including 10 new tests in `overview-mobile-load-more.test.tsx` covering pure range math, persistence, CSS contract, filter-sheet page size isolation, progressive load-more, filter reset, inline rename on loaded rows, and overlay active-row auto-expansion).
- Typecheck: `npm run typecheck --workspace=@qwen-code/web-shell` passed.
- Format/Lint: Prettier, Oxlint (0 warnings/errors), and ESLint passed.
- Build: `npm run build --workspace=@qwen-code/web-shell` passed.
- E2E:
  - Production preview (`vite preview`): `web-shell.session-overview.mobile.spec.ts` 9/9 passed on `mobile-chromium`.
  - Vite dev server: `web-shell.session-overview.spec.ts` 18/18 passed on desktop/narrow `chromium`; `web-shell.session-overview.mobile.spec.ts` 9/9 passed on `mobile-webkit` inside `node:22-bookworm` with `webkit-2311`.

## 6. Acceptance Criteria

- Below 768px in normal mode, `data-web-shell-session-footer` is absent.
- When `displayRows.length > pageSize`, a non-sticky `>= 44px` “Load more” button appears at the list tail with remaining count and loaded progress; tapping loads the next batch until all rows are shown, after which the button disappears.
- Filter sheet exposes `10 / 50 / 100` batch sizes, persists them, does not increment the active filter badge, and is untouched by Reset.
- Opening an overlay on a row beyond page 1 and returning preserves the expanded loaded range and keeps the row visible; stepping in the overlay beyond the loaded count auto-expands the range.
- Resizing to `>= 768px` restores desktop pagination and footer behavior.
