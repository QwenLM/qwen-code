# Web Shell Enhanced Table Controls, Scroll Affordance, and Managed Entry Parity

[English](web-shell-table-controls-and-managed-parity.md) | [简体中文](web-shell-table-controls-and-managed-parity.zh-CN.md)

**Status:** Implemented (2026-12-14)

## Problem Statement

While standalone daemon Web Shell enables `EnhancedMarkdownTable` by default (`markdownTableMode: 'advanced'`), five usability and parity gaps limit day-to-day table reading and interaction across both desktop and mobile surfaces:

1. **Managed-only Web Shell falls back to plain tables.** `ManagedAgentWebShell` passes an empty object (`{}`) to `WebShellCustomizationProvider` and does not expose or default `markdownTableMode`. Every Markdown table rendered through `ManagedGatewaySurface`, `ManagedStandaloneApp`, or `renderManagedAgentWebShell` therefore degrades to `PlainMarkdownTable`.
2. **Freeze first column is hidden behind right-click.** Toggling `freezeFirstColumn` is only reachable via the first column header's `onContextMenu` menu, making the feature nearly undiscoverable on touch devices and hard to spot on desktop.
3. **Sorting requires hitting a small icon trigger.** Users must click the `22×22px` `.sortTrigger` icon button; clicking the column header text itself has no effect, and on touchscreens the tightly spaced filter and sort triggers are easy to mis-tap.
4. **Clearing filters and searching across columns are cumbersome.** The toolbar renders `activeFilterCount` as a static `<span>`, forcing users to open each filtered column menu individually to clear filters. There is also no quick cross-column search input to locate rows without knowing which column holds a value.
5. **Horizontal overflow has no ambient scroll affordance.** `EnhancedMarkdownTable` only renders `.frozenColumnShadow` after freezing the first column. When the first column is not frozen, or when additional columns remain off-screen on the trailing edge, users get no visual cue that the table scrolls horizontally.

## Goals

1. **Managed entry parity:** Expose `markdownTableMode?: MarkdownTableMode` on `ManagedAgentWebShellProps`, defaulting to `'advanced'`, and provide a memoized customization object via `WebShellCustomizationProvider` to avoid redundant re-renders.
2. **Discoverable freeze-first-column controls:** Keep the existing first-column context menu and add explicit, accessible controls in both the toolbar (icon toggle button with `aria-pressed` and tooltip) and the Custom Columns popover (labeled checkbox) across desktop, mobile, and rotated landscape fullscreen stages.
3. **Header-text click sorting and touch hit-target ergonomics:** Let clicking or activating the column header label sort the column without nesting interactive elements, conflicting with resize handles, or prematurely closing header overflow tooltips; improve coarse-pointer touch targets and inter-control spacing without disturbing desktop density.
4. **One-click clear-all filters and lightweight quick table search:** Upgrade the active filter count badge into an interactive clear-all-filters button, and add a compact toolbar quick-search input that filters across currently visible columns (combining with active column filters, clearing cleanly, and collapsing to an icon button on narrow containers).
5. **Horizontal scroll-edge affordance:** Track horizontal scrollability via `scroll` listeners and `ResizeObserver` and render subtle start/end fade shadows that respect RTL direction, avoid overlapping `.frozenColumnShadow`, and work identically in inline, fullscreen, and rotated landscape fullscreen modes.

## Scope Boundaries

- **In scope:** `ManagedAgentWebShell` `markdownTableMode` prop and memoized customization wiring; extracted helpers (`table-global-search.ts`, `use-table-scroll-edges.ts`, `TableToolbarControls.tsx`); interactive-only i18n catalog (`markdown-table-controls-messages.ts` + `.transcript-stub.ts`) across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`); minimal wiring and CSS updates in `EnhancedMarkdownTable.tsx` and `EnhancedMarkdownTable.module.css`; unit tests and Playwright E2E coverage.
- **Out of scope:** Numeric parsing (`parseNumber`), `tabular-nums` / automatic numeric alignment, long-cell truncation thresholds (`isLongCellText`), `cellDialog` styling or double-tap rules (Slice B); workspace artifact preview tables under `packages/web-shell/client/components/artifacts/*` (Slice C); static HTML export (`PlainMarkdownTable`).

## Architecture & Key Decisions

### 1. Managed Web Shell `markdownTableMode`

- Add optional `markdownTableMode?: MarkdownTableMode` to `ManagedAgentWebShellProps` with default `'advanced'` inside `ManagedAgentWebShellRoot`.
- Memoize `const customization = useMemo(() => ({ markdownTableMode }), [markdownTableMode])` and pass it to `<WebShellCustomizationProvider value={customization}>`.
- Existing callers (`ManagedStandaloneApp` / `ManagedGatewaySurface` and `renderManagedAgentWebShell`) automatically gain enhanced tables while hosts can still opt out with `markdownTableMode="basic"`.

### 2. Modular Extraction to Keep `EnhancedMarkdownTable.tsx` Under the Size Ratchet

`EnhancedMarkdownTable.tsx` sits near the 5,000-line TypeScript size ratchet ceiling and is concurrently wired by parallel table work. All new state logic and sub-components live in dedicated sibling modules:

- **`table-global-search.ts`**:
  - `normalizeTableSearchQuery(query)` trims and lowercases input.
  - `filterRowsByGlobalSearch(rows, visibleColumnIndexes, query)` matches case-insensitively across visible columns only (respecting hidden columns) and returns the original row array reference when the query is empty.
  - `containsInteractiveElement(node)` detects interactive React descendants (`a`, `button`, `input`, `select`, `textarea`) inside parsed header content so header-text sorting never creates nested interactive elements.
- **`use-table-scroll-edges.ts`**:
  - `computeTableScrollEdges({ scrollLeft, scrollWidth, clientWidth, isRtl })` computes `{ canScrollStart, canScrollEnd }` with a `1px` epsilon to avoid sub-pixel flicker and handles CSSOM negative `scrollLeft` in RTL containers.
  - `useTableScrollEdges(scroller, isRtl, layoutKey)` attaches a passive `scroll` listener to `scroller` and a stable `ResizeObserver` on the outer `.tableViewport` frame and inner `<table>` (leaving `scroller` itself unobserved so the frozen-column observer contract stays intact, and avoiding observer teardown across column-resize frames), updating state only when either boolean changes.
- **`TableToolbarControls.tsx`**:
  - `TableActiveFiltersClearButton`: renders the active filter summary inside a clearable pill button with `XIcon`, tooltip, and count-aware accessible label.
  - `TableQuickSearch`: renders an inline search field on wide containers (`> 500px`) and collapses to a `SearchIcon` toggle button at `<= 500px` container width (using the existing `container: table-toolbar / inline-size` on `.toolbar`). Pressing `Escape` while non-empty clears the search query and stops propagation (paired with fullscreen `DialogContent` `onEscapeKeyDown` interception) so fullscreen dialogs stay open.
  - `TableFreezeColumnButton`: renders a compact toolbar `PinIcon` toggle button (`aria-pressed={freezeFirstColumn}`) with dynamic tooltip and `aria-label`. Keeping visible text out of the closed toolbar preserves existing context-menu text assertions while `CustomColumnsPopover` provides an explicit labeled checkbox for touch discoverability.

### 3. Header Text Click-to-Sort and Coarse-Pointer Touch Targets

- When a non-empty column header's parsed content contains no interactive descendants, its label renders inside a semantic `<button type="button" className={styles.headerTextButton} data-selection-copy-include>` wrapping `<span className={styles.headerText} data-overflow-tooltip="header" data-column-index={columnIndex}>`. `selectionClipboard.ts` exempts `button[data-selection-copy-include]` from ignored UI controls so copy-selection retains plain and formatted Markdown headers; empty column headers omit the `<button>` wrapper to avoid unnamed buttons.
- When a column header contains links or other interactive descendants, it keeps a non-button clickable `<span>` that ignores clicks originating inside interactive children, avoiding illegal nested interactive markup while the adjacent `.sortTrigger` button preserves full keyboard access.
- `TableOverflowTooltip` ignores pointer moves over the active header's own sort-text button so users can still move into an overflow header tooltip to read or select full text, while moving over Filter, Sort, or Resize controls still dismisses the tooltip immediately.
- Under `@media (pointer: coarse)`, `.headerControls` increases inter-control spacing and expands vertical hit area on `.headerTextButton`, `.filterTrigger`, and `.sortTrigger` with vertical padding plus negative block margin (`background-clip: content-box`) so touch hits become more forgiving without inflating header row height or altering desktop layout.

### 4. Scroll Affordance Shadows Without Colliding With Frozen Shadow

- Wrap `.scroller` in a relative `.tableViewport` container inside `.tableShell` so edge shadows align strictly to the scrollable viewport height without overlapping the toolbar.
- Render `.scrollEdgeStart` only when `scrollEdges.canScrollStart && !freezeFirstColumn` (preventing double shadows against `.frozenColumnShadow`), and render `.scrollEdgeEnd` whenever `scrollEdges.canScrollEnd`.
- Position both with CSS logical properties (`inset-inline-start: 0` / `inset-inline-end: 0`) and flip linear-gradient direction under `[dir='rtl']`. Because rotated mobile landscape fullscreen transforms the whole dialog containing `.tableShell`, local coordinates and scroll metrics work identically without special-casing.

### 5. Interactive-Only i18n Catalog & Bundle Budget

- All new strings use the `markdownTable.controls.*` prefix in `markdown-table-controls-messages.ts` across `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` (using `plural`, `ruPlural`, and CLDR 6-form `arPlural`).
- Register `markdown-table-controls-messages.ts` → `markdown-table-controls-messages.transcript-stub.ts` in `packages/web-shell/vite.lib.config.ts` (`TRANSCRIPT_STUBS`) so static `/export html` bundles (`@qwen-code/web-templates`) incur zero additional JS bytes.

## Acceptance Criteria

1. `ManagedAgentWebShell` renders Markdown tables with `EnhancedMarkdownTable` by default and honors explicit `markdownTableMode="basic"` overrides with a stable memoized customization context value.
2. Users can freeze/unfreeze the first column from the toolbar button, the Custom Columns popover checkbox, and the existing first-column header context menu; all three stay synchronized.
3. Clicking or pressing Enter/Space on a column header label cycles sort state (`asc` → `desc` → `none`); headers containing links do not nest interactive elements; resize handles and overflow tooltips remain conflict-free; coarse-pointer controls expose larger non-overlapping touch targets.
4. Clicking the active filter badge clears all column filters in one click; typing in the toolbar quick search filters rows across visible columns only, combines with column filters, clears via its button or `Escape`, and collapses to an icon trigger on narrow containers.
5. Horizontal scroll-edge fade shadows appear on scrollable start/end edges in LTR, RTL, inline, fullscreen, and rotated landscape fullscreen modes, and the start shadow hides when the first column is frozen.
6. All 5 locales ship translated `markdownTable.controls.*` entries with zero simplified-only glyphs in `zh-TW`, `web-templates` document runtime stays within budget, and all unit, ratchet, lint, typecheck, and Playwright E2E checks pass.
