# Web Shell Enhanced Table Controls, Scroll Affordance, and Managed Entry Parity

[English](web-shell-table-controls-and-managed-parity.md) | [简体中文](web-shell-table-controls-and-managed-parity.zh-CN.md)

**Status:** Implemented (2026-12-14)

**Supersedes:** the "Sort only from the dedicated header icon" rule in
[Web Shell advanced table controls](web-shell-advanced-table-controls.md). That
document's other decisions still hold; its sort bullet is amended to point here.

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
- **Out of scope:** Numeric parsing (`parseNumber`), `tabular-nums` / automatic numeric alignment, the long-cell truncation thresholds (`isLongCellText`: `LONG_CELL_TEXT_LENGTH = 60` characters and `LONG_CELL_LINE_COUNT = 3` lines), `cellDialog` styling or double-tap rules (Slice B); workspace artifact preview tables under `packages/web-shell/client/components/artifacts/*` (Slice C); static `/export html` output, which keeps `PlainMarkdownTable`.

## Architecture & Key Decisions

### 1. Managed Web Shell `markdownTableMode`

- Add optional `markdownTableMode?: MarkdownTableMode` to `ManagedAgentWebShellProps` with default `'advanced'` inside `ManagedAgentWebShellRoot`.
- Memoize `const customization = useMemo(() => ({ markdownTableMode }), [markdownTableMode])` and pass it to `<WebShellCustomizationProvider value={customization}>`.
- Existing callers (`ManagedStandaloneApp` / `ManagedGatewaySurface` and `renderManagedAgentWebShell`) automatically gain enhanced tables. **Embedding hosts** can opt out with `markdownTableMode="basic"` on `ManagedAgentWebShell` / `renderManagedAgentWebShell`; the product's own `ManagedStandaloneApp` / `ManagedGatewaySurface` takes no such prop, so switching that deployment to plain tables would need a code change.

### 2. Modular Extraction to Keep `EnhancedMarkdownTable.tsx` Under the Size Ratchet

`EnhancedMarkdownTable.tsx` sits near the 5,000-line TypeScript size ratchet ceiling and is concurrently wired by parallel table work. All new state logic and sub-components live in dedicated sibling modules:

- **`table-global-search.ts`**:
  - `normalizeTableSearchQuery(query)` trims and lowercases input.
  - `filterRowsByGlobalSearch(rows, visibleColumnIndexes, query)` matches case-insensitively across visible columns only (respecting hidden columns) and returns the original row array reference when the query is empty.
  - `resolveTableEmptyMessageKey(totalRowCount, searchQuery)` names the search whenever a live query can exclude every row, so the empty state never points at a filter clear that cannot restore rows.
  - `isTableSearchEscapeTarget(event)` resolves the Escape origin from `composedPath()`, because Radix listens on `document` where a shadow-portal target is retargeted to the host, and treats an expanded-but-empty search as shielded too.
- **`use-table-scroll-edges.ts`**:
  - `computeTableScrollEdges({ scrollLeft, scrollWidth, clientWidth, isRtl })` computes `{ canScrollStart, canScrollEnd }` with a `1px` epsilon to avoid sub-pixel flicker and handles CSSOM negative `scrollLeft` in RTL containers.
  - `useTableScrollEdges(scroller, isRtl, layoutKey)` attaches a passive `scroll` listener to `scroller` and a stable `ResizeObserver` on the outer `.tableViewport` frame and inner `<table>` (leaving `scroller` itself unobserved so the frozen-column observer contract stays intact, and avoiding observer teardown across column-resize frames), updating state only when either boolean changes.
- **`TableToolbarControls.tsx`**:
  - `TableActiveFiltersClearButton`: renders the active filter summary inside a clearable pill button with a `FilterXIcon`, tooltip, and count-aware accessible label. Below the 500px breakpoint the label collapses and the icon alone must read as "clear filters", which is why it is not a generic close glyph.
  - `TableQuickSearch`: renders an inline search field on wide containers (`> 500px`) and collapses to a `SearchIcon` toggle button at `<= 500px` container width (using the existing `container: table-toolbar / inline-size` on `.toolbar`). `Escape` while non-empty clears the query and keeps the field open; a second `Escape` collapses it and hands focus to the toggle after commit, so focus never lands on `<body>`. Both steps stop propagation, and the fullscreen `DialogContent` `onEscapeKeyDown` shields the dialog for a non-empty **or** expanded-but-empty search. A composing `Escape` (`isComposing` / `keyCode 229`) is left untouched in the input handler; no IME branch exists at the dialog level because Radix already `preventDefault`s every `Escape` there, which would make such a branch unobservable.
  - The narrow collapse rules are gated on `:not(:has(.tableSearchField:focus-within))` so a container resize cannot hide a field the user is typing in. `.toolbar` is itself the `table-toolbar` container and a container query cannot style its own container, so the phone gap/padding budget lives in `@media (max-width: 480px / 360px)`; measured at 390/360/320px the toolbar `scrollWidth` equals `clientWidth` with the row summary intact.
  - `TableFreezeColumnButton`: renders a compact toolbar `PinIcon` toggle button (`aria-pressed={freezeFirstColumn}`) with dynamic tooltip and `aria-label`. Keeping visible text out of the closed toolbar preserves existing context-menu text assertions while `CustomColumnsPopover` provides an explicit labeled checkbox for touch discoverability.

### 3. Header Text Click-to-Sort and Coarse-Pointer Touch Targets

- The wrapper is decided from the **committed DOM**, not from parsed React children: react-markdown renders `a` through the `MarkdownLink` component, so host-tag sniffing cannot see production link headers. `TableHeaderSortLabel` starts on the span branch (so no frame ever nests interactive elements), then a `useLayoutEffect` queries the rendered label for `a, button, input, textarea, select, [contenteditable="true"]` and upgrades to a real `<button type="button" className={styles.headerTextButton} data-selection-copy-include>` only when none is found. Empty column headers keep a plain span to avoid unnamed buttons.
- `selectionClipboard.ts` and `conversation-search-range.ts` both exempt `button[data-selection-copy-include]`, so copy-selection keeps plain and formatted Markdown headers and conversation search can still locate a header phrase.
- A pointer click (`event.detail > 0`) that follows a non-collapsed selection inside the label does not sort, so double-clicking a column name to copy it leaves row order alone; keyboard activation reports `detail === 0` and still sorts. Both branches share the guard, reading the selection through the shadow-root-aware `hasSelectionInside`.
- During a column resize both sort affordances are disabled in the DOM (`disabled` on the label button and on `.sortTrigger`, `aria-disabled` plus a non-pointer style on the span branch), so the header never advertises an inert control.
- `TableOverflowTooltip` ignores pointer moves over the active header's own sort-text button so users can still move into an overflow header tooltip to read or select full text, while moving over Filter, Sort, or Resize controls still dismisses the tooltip immediately.
- Under `@media (pointer: coarse)`, `.headerControls` increases inter-control spacing and expands vertical hit area on `.headerTextButton`, `.filterTrigger`, and `.sortTrigger` with vertical padding plus negative block margin (`background-clip: content-box`) so touch hits become more forgiving without inflating header row height or altering desktop layout.

### 4. Scroll Affordance Shadows Without Colliding With Frozen Shadow

- Wrap `.scroller` in a relative `.tableViewport` container inside `.tableShell` so edge shadows align strictly to the scrollable viewport height without overlapping the toolbar.
- Render `.scrollEdgeStart` only when `scrollEdges.canScrollStart && !freezeFirstColumn` (preventing double shadows against `.frozenColumnShadow`), and render `.scrollEdgeEnd` whenever `scrollEdges.canScrollEnd`.
- Position both with CSS logical properties (`inset-inline-start: 0` / `inset-inline-end: 0`) and flip linear-gradient direction under `[dir='rtl']`. Because rotated mobile landscape fullscreen transforms the whole dialog containing `.tableShell`, local coordinates and scroll metrics work identically without special-casing.

### 5. Interactive-Only i18n Catalog & Bundle Budget

- All new strings use the `markdownTable.controls.*` prefix across `en`, `zh-CN`, `zh-TW`, `ru`, and `ar` (using `plural`, `ruPlural`, and CLDR 6-form `arPlural`). The freeze/unfreeze labels are **not** redeclared here: the toolbar, the popover checkbox and the header context menu all read the shared `markdownTable.freezeFirstColumn` / `unfreezeFirstColumn` keys so they cannot drift per locale.
- `markdown-table-controls-messages.en.ts` holds the English fallback in its own module. `packages/web-shell/vite.lib.config.ts` (`TRANSCRIPT_STUBS`) swaps the aggregate catalog for `markdown-table-controls-messages.transcript-stub.ts`, which keeps that English fallback and empties only the other locales: `EnhancedMarkdownTable` stays in the transcript bundle, so emptying English too would render `markdownTable.controls.*` literally for a readonly transcript host that opts into advanced tables.
- Measured cost of keeping the English fallback: **388 bytes** of document-export renderer JS (2,142,559 → 2,142,947 on the merged tree). `main`'s tracked warning threshold is 2,143,143 bytes with a 2,144,143-byte ceiling, so the merged tree sits 196 bytes under the warning and 1,196 bytes under the ceiling.

## Acceptance Criteria

1. `ManagedAgentWebShell` renders Markdown tables with `EnhancedMarkdownTable` by default and honors explicit `markdownTableMode="basic"` overrides with a stable memoized customization context value.
2. Users can freeze/unfreeze the first column from the toolbar button, the Custom Columns popover checkbox, and the existing first-column header context menu; all three stay synchronized.
3. Clicking or pressing Enter/Space on a column header label cycles sort state (`asc` → `desc` → `none`); headers containing links do not nest interactive elements; resize handles and overflow tooltips remain conflict-free; coarse-pointer controls expose larger non-overlapping touch targets.
4. Clicking the active filter badge clears all column filters in one click; typing in the toolbar quick search filters rows across visible columns only, combines with column filters, clears via its button or `Escape`, and collapses to an icon trigger on narrow containers.
5. Horizontal scroll-edge fade shadows appear on scrollable start/end edges in LTR, RTL, inline, fullscreen, and rotated landscape fullscreen modes, and the start shadow hides when the first column is frozen.
6. All 5 locales ship translated `markdownTable.controls.*` entries with zero simplified-only glyphs in `zh-TW`, `web-templates` document runtime stays within budget, and all unit, ratchet, lint, typecheck, and Playwright E2E checks pass.

## Validation

Each criterion is pinned by a named spec rather than by "all checks pass":

| Criterion                                                                                | Pinned by                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Managed default + opt-out + memo stability                                             | `ManagedAgentWebShell.table-mode.test.tsx` (renders the real `Markdown`; asserts `advanced` by default, `basic` on override, and provider-value identity across unrelated re-renders)                                                                                                                                                                                                                                                                                            |
| 2 Three-way freeze sync                                                                  | `EnhancedMarkdownTable.controls-guards.test.tsx` (context menu → toolbar `aria-pressed` → popover `data-state`); `EnhancedMarkdownTable.controls-ux.test.tsx` (toolbar ↔ checkbox, disabled when no visible column); desktop Playwright spec                                                                                                                                                                                                                                    |
| 3 Header click/keyboard sort, no nested interactive DOM, selection guard, resize disable | `EnhancedMarkdownTable.controls-guards.test.tsx` (Markdown-rendered link header stays a `SPAN` with no `button a` and no sort on link click; plain header stays a `BUTTON`; `detail: 1` after a selection does not sort while `detail: 0` does; separator `mousedown` disables both affordances); desktop Playwright spec cycles asc → desc → none                                                                                                                               |
| 3 Coarse-pointer hit targets                                                             | `web-shell.table-controls.mobile.spec.ts` — rendered boxes ≥ 30px tall and non-overlapping on `mobile-chromium` (Pixel 7) and `mobile-webkit` (iPhone 13)                                                                                                                                                                                                                                                                                                                        |
| 4 Clear-all + visible-column search + Escape ordering                                    | `EnhancedMarkdownTable.controls-ux.test.tsx` (hidden column stops matching, clear button, narrow toggle); `EnhancedMarkdownTable.controls-guards.test.tsx` (IME `isComposing`/`keyCode 229` Escape untouched, first Escape shields fullscreen, second closes, expanded-empty shields, shadow-portal retargeting, clear-button `mousedown` keeps focus); `table-global-search.test.tsx` (resolver + `composedPath` predicate)                                                     |
| 4 Narrow toolbar never starves the row summary                                           | `web-shell.table-controls.mobile.spec.ts` at 360px with two filters: summary width > 0 and no control past the toolbar client box; `EnhancedMarkdownTable.css.test.ts` pins the shrink contract                                                                                                                                                                                                                                                                                  |
| 5 Scroll edges, RTL, fullscreen, frozen suppression                                      | `use-table-scroll-edges.test.tsx` (LTR/RTL negative `scrollLeft`, epsilon, observer targets, teardown, reference-stability bail, scroller swap); `EnhancedMarkdownTable.controls-ux.test.tsx` (start/end/frozen states); `EnhancedMarkdownTable.css.test.ts` (fullscreen reset ordered after the RTL radius rules)                                                                                                                                                               |
| 6 Locale parity, stub contract, budgets                                                  | `EnhancedMarkdownTable.controls-ux.test.tsx` (5-catalog key parity, zh-TW glyph gate, EN/RU/AR plurals, stub keeps EN and empties the rest, no duplicated freeze keys); `EnhancedMarkdownTable.controls-guards.test.tsx` (zh-TW/ru render); `build-artifact.test.ts` (`TRANSCRIPT_STUBS` pair + transcript EN lookups resolvable, other locales absent); `scripts/ts-file-size-ratchet.mjs`, `.github/scripts/check-test-file-size.mjs`, `web-templates` document-runtime budget |

Rotated landscape fullscreen keeps using the existing
`use-table-landscape-fullscreen` stage; the edge shadows live inside the rotated
dialog's local coordinate system, so no separate transform math is introduced.
Physical iOS Safari touch, macOS and Windows are not covered locally and rely on
CI.
