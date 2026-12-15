# Web Shell Table Readability, Cell Dialog, and Numeric Formatting

> 中文版：[web-shell-table-readability-and-numeric-alignment.zh-CN.md](./web-shell-table-readability-and-numeric-alignment.zh-CN.md)

- **Status:** Implemented
- **Scope:** `packages/web-shell/client/components/messages/` plus its collocated tests, `packages/web-shell/client/e2e/` specs and `packages/web-shell/client/test/` (Slice B of the Web Shell Markdown table usability improvements). Interactive Web Shell only: exported HTML transcripts force the basic table renderer (`PlainMarkdownTable`), so the clamped cells, tabular numerals, unit sorting and cell dialog described here do not appear in exported documents; the exported-transcript JS budget still gates the shared bundle.

## 1. Problem Statement

`EnhancedMarkdownTable` powers Markdown tables in interactive Web Shell sessions (exported HTML transcripts force the basic renderer and are out of scope for these behaviors). Three readability and numeric-usability gaps degrade real-world engineering tables (benchmark summaries, PR tables, latency/memory reports, error matrices):

1. **60-character truncation cliff:** Data cells previously gated collapsing and overflow tooltips on a hardcoded `value.length > 60 || lineCount > 3` predicate, and then applied `-webkit-line-clamp: 1`. A 55-character cell wrapped across 3–4 full lines in a narrow column with no overflow tooltip, while a 61-character cell abruptly collapsed to a single line.
2. **Cramped bold cell-details dialog & rotated-only touch double-tap:** Double-clicking a cell opened a dialog whose value box rendered with `font-semibold` inside a fixed `max-h-[200px]` scroll container, making long explanations, stack traces, and code snippets tiring to read even on large displays. On touch devices, synthesized double-tap opening was gated on `isLandscapeRotated`, leaving ordinary portrait inline and portrait fullscreen tables unresponsive on iOS/WebKit (which does not reliably synthesize `dblclick` from two touch taps).
3. **Engineering/metric tables lacked tabular digits, auto right-alignment, and unit-aware parsing:** Data cells did not enable `font-variant-numeric: tabular-nums`; mostly-numeric columns stayed left-aligned unless authors explicitly wrote `---:` in GFM; and `parseNumber` only understood plain numbers, currencies, and `%`. Latency (`900 ms`, `1.2 s`), byte sizes (`120 KB`, `1.5 MB`, `512 KiB`, `1.5 MiB`), multipliers (`1.5x`, `2.3×`), and signed deltas (`+12`, `+3.5%`, `+120 ms`) sorted lexicographically and produced no selection statistics.

## 2. Goals & Non-Goals

### Goals

- Replace the 60-character cliff with uniform, density-aware multi-line clamping and visual overflow tooltips for any overflowing cell.
- Improve cell-details dialog legibility (regular weight, responsive height safe in both normal viewports and rotated landscape fullscreen stages, column-name title context) and enable synthesized touch double-tap across all touch views with strict cancel points and duplicate-event suppression.
- Extract a dedicated pure logic module (`table-value-format.ts`) for dimension-aware numeric parsing, sorting, filtering, numeric-column detection, and dimension-safe selection statistics; enable `tabular-nums` on cells and automatic logical end-alignment (`text-align: end`) on numeric columns when Markdown specifies no explicit alignment.
- Keep `EnhancedMarkdownTable.tsx` strictly smaller in line count and stay within the `web-templates` exported-transcript JS size budget.

### Non-Goals (Owned by Parallel Slices A / C)

- No changes to `ManagedAgentWebShell.tsx`, first-column freeze toolbar controls, header-click sort ergonomics, table-wide search/clear-filters toolbar controls, horizontal scroll fade shadows, or `packages/web-shell/client/components/artifacts/*`.

## 3. Design Decisions

### 3.1 Uniform Soft Multi-Line Clamping & Overflow Detection

- Define a CSS custom property `--table-cell-max-lines` per density class in `EnhancedMarkdownTable.module.css`:
  - `.densityCompact`: `2`
  - `.densityStandard`: `3`
  - `.densityComfortable`: `3`
- `.cellContentCollapsed .cellText` and `.detailValueCollapsed .detailValueText` clamp with `-webkit-line-clamp: var(--table-cell-max-lines, 3)` and `line-clamp: var(--table-cell-max-lines, 3)`.
- When `!longTextExpanded`, all non-empty data cells and detail values mount with collapsed clamping and `data-overflow-tooltip="cell"` / `"detail-value"`. Because `TableOverflowTooltip` gates popup creation on real DOM overflow (`isElementOverflowing`), non-overflowing short cells incur zero tooltip DOM or visual side effects while any cell that overflows in a narrow column—even at <= 60 characters—shows the full-content tooltip on sustained hover.
- Toolbar `Expand text` / `Collapse text` visibility combines:
  1. A static text heuristic (`value.length > 60 || lineCount > DENSITY_MAX_LINES[density]`) so layout-free environments (such as jsdom) keep full backward compatibility.
  2. Live DOM overflow measurement (`hasMeasuredOverflow`) piggybacked onto the existing header `ResizeObserver` callback (zero extra `ResizeObserver` instances and zero tear-down during resize-drag frames) plus a `useLayoutEffect` on layout/data dependencies, including the stable `detailColumns` set so toggling which columns the open row detail shows re-measures newly mounted detail values.
  3. Keeping the `Collapse text` action mounted while `longTextExpanded` is active on a non-empty table.
     The static character heuristic only drives the affordance when no layout is available (e.g. jsdom); in a real browser the affordance follows measured overflow only, so a long single-line cell that fits its column offers no Expand control. Expanding resets the measured-overflow flag so an empty filtered table never keeps offering Collapse.

### 3.2 Cell Details Dialog & All-Touch Double-Tap

- **Dialog layout & typography:**
  - `DialogContent` uses `flex flex-col sm:max-w-2xl` without overriding `dialog.tsx`'s keyboard-inset-aware `max-h` or `overflow-y-auto` fallback.
  - The value container switches from `font-semibold max-h-[200px]` to `font-normal` with `.cellDialogValue` (`min-height: 100px; max-height: min(60dvh, 480px)`), and `.landscapePortalRoot .cellDialogValue` (`min-height: 48px; max-height: min(55dvw, 260px)`) so rotated mobile fullscreen stages keep header and footer visible without overflowing the rotated height axis.
  - The dialog title uses a dedicated `markdownTable.readability.cellDialogTitle` key across all five locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`, stored in interactive catalogs for non-core transcript locales) to display the column context (e.g., `Current field value · Latency`), preserving the base title prefix for accessibility and existing contracts.
- **All-touch double-tap:**
  - `endTouchSelection` enables the 350 ms same-cell (`row.key` + `columnIndex`) double-tap detector whenever a touch tap completes on a valid row—not only when `isLandscapeRotated` is true.
  - `lastTapRef` is cleared at every interruption boundary: `tableShell` root `onTouchStart` (toolbar/header taps and any other touch in both inline and fullscreen modes), scroll (`onScroll`), drag past `TOUCH_SCROLL_SLOP_PX` (8 px), multi-touch, `touchcancel`, sort/filter/detail toggles, fullscreen/orientation changes, and table structure changes. `onMouseDown` deliberately does **not** clear `lastTapRef` because touch browsers dispatch a compatibility `mousedown` immediately after the first tap's `touchend`.
  - Opening via touch double-tap calls `event.preventDefault()` and sets a 500 ms `suppressSyntheticDoubleClickUntilRef` window checked by `onDoubleClick`, preventing touch browsers that do fire compatibility `dblclick` from reopening or resetting dialog state while leaving desktop double-click untouched.

### 3.3 Dimension-Aware Numeric Module, Tabular Numerals, and Auto End-Alignment

- Extract `packages/web-shell/client/components/messages/table-value-format.ts` containing `parseNumericValue`, `areDimensionsComparable`, `compareCellText`, `matchesNumberFilter`, `isMostlyNumericColumn`, `getSelectionRowBounds`, `getSelectedColumnIndexes`, `getSelectionStatistics`, and `formatSelectionStatistic`.
- **Supported dimensions & normalization:**
  - `number`: signed plain numbers (`+`, `-`, Unicode `−`), leading-dot decimals (`.5`), comma- or space-grouped thousands without leading-zero groups (`1,234.56`, `1 200.50`; `0,123` is rejected as ambiguous).
  - `percent`: signed percentages normalized as fractions (`75%` → `0.75`, `+3.5%` → `0.035`).
  - `currency`: single leading or trailing currency symbol (`$`, `€`, `£`, `¥`, `₹`) with an optional single sign (`-$10`, `$-10`, `+$25`, `950 €`).
  - `duration`: case-sensitive `ns`, `µs`, `μs`, `us`, `ms`, `s`, `min` normalized to milliseconds.
  - `bytes-base` (`B`), `bytes-dec` (`KB`, `kB`, `MB`, `GB`, `TB`, base 1000), and `bytes-bin` (`KiB`, `MiB`, `GiB`, `TiB`, base 1024), normalized to bytes.
  - `multiplier`: `x`, `X`, `×` preserving `×` when uniform.
- **Strict false-positive guards:** All matchers are full-string anchored and case-sensitive. Non-numeric or ambiguous tokens (`v2.0`, `#123`, `2026-12-14`, `10a`, `foo12ms`, bare `s`/`B`, `10b`, `10kb`, `10Mb`, `10S`, `10m`, `10h`, `1.2.3`, `1,2`, `12 34`, `$$10`, `-$-10`, `1e5`) return `null`.
- **Scalar addability and percent filtering:** within the `scalar` family, sums/averages are published only when every selected cell is the same kind (all plain, all percent, or all one currency symbol); mixing `$10` with `€20` or `50%` with `42` reports counts but no aggregate. Percent cells interpret a bare number filter monotonically on the percentage-point scale (`50` means 50%, `0.5` means 0.5%, `75%` matches `gte 75` and fails `gt 75`), including both `between` bounds so bounds crossing 1 never switch scales. A number filter is treated as inactive unless its dimension can compare against at least one parseable option dimension in the column (so a unit filter works on a mixed scalar/duration column, an all-duration column drops plain-number filters, and an unparseable-only column fails closed) rather than blanking the table.
- **Dimension safety in comparison, filtering, and selection statistics:**
  - `compareCellText` is a lexicographic total order: numeric cells sort before text cells, and numeric cells order by dimension-family rank (`scalar`, `duration`, `bytes`, `multiplier`) then normalized magnitude, with locale as tie-break. Mixing per-pair numeric and locale comparisons across families would make the comparator non-transitive (e.g. `900 ms < 1.2 s < 2 KB < 900 ms`) and leave `Array.sort` order engine-dependent; the total order keeps mixed-family column sorting deterministic. `matchesNumberFilter` compares normalized values only when dimensions belong to the same comparison family.
  - `getSelectionStatistics` computes `canAggregate`: same-family selections aggregate and format adaptively (e.g., `900 ms + 1.2 s` → `2.1 s`, `120 KB + 1.5 MB` → `1.62 MB`, `512 KiB + 1.5 MiB` → `2 MiB`, with `B` folding cleanly into either pure decimal or pure binary byte selections). Incompatible mixed-dimension selections (e.g., `duration + bytes`, `bytes-dec + bytes-bin`, `duration + number`) keep `selectedCount`, `nonEmptyCount`, and `numericCount` visible while setting `canAggregate = false` so `Sum`/`Average`/`Min`/`Max` are safely omitted. Negative aggregates format the signed value directly through `Intl.NumberFormat` (currency signs are placed around the locale sign parts) so RTL locales retain their bidi isolation mark instead of hand-prefixing an ASCII hyphen.
- **Typography & alignment:**
  - `.cell` sets `font-variant-numeric: tabular-nums`.
  - Columns where `isMostlyNumericColumn` is `true` add `.numericHeaderCell` and `.numericCell` (`text-align: end`, plus `flex: 1 1 auto; text-align: end` on `.numericHeaderCell .headerText`) only when Markdown did not specify an explicit `header.textAlign` / `cell.textAlign`. Row details remain start-aligned.

## 4. Verification & Acceptance Criteria

- **Unit tests:** `table-value-format.test.ts` (parsing, false-positive guard matrix, unit-aware sorting/filtering, same-dimension and mixed-dimension statistics) and `EnhancedMarkdownTable.readability-numeric.test.tsx` (CSS contracts, 55-char vs 65-char parity, DOM overflow button activation, dialog typography/column title across all 5 locales, inline/fullscreen touch double-tap + cancel points + duplicate-dblclick guard, auto right-alignment vs explicit GFM alignment), plus all existing `EnhancedMarkdownTable*.test.*`, `dialog-keyboard-centering.test.ts`, and `i18n.test.ts`.
- **Real-browser Playwright E2E:** `packages/web-shell/client/e2e/web-shell.table-readability.spec.ts` covering desktop and mobile portrait viewports against an isolated worktree dev server port, plus `packages/web-shell/client/e2e/web-shell.table-readability.real-daemon.spec.ts` spawning the real `qwen serve` binary with an isolated HOME and local OpenAI-compatible wire stub to verify transcript replay and cell interactions in a real browser.
- **Gates:** `npm run build`, `npm run typecheck`, targeted ESLint/Prettier, `node scripts/ts-file-size-ratchet.mjs`, `node .github/scripts/check-test-file-size.mjs`, and `web-templates` document runtime JS budget. The merged tree measures 2,153,787 injected JS bytes in the document export renderer, so `packages/web-templates/src/export-html/build.mjs` records that merged measurement and re-pins `MEASURED_DOCUMENT_RUNTIME_BYTES` to 2,153,787 (warning 2,154,500, ceiling 2,155,500) with the existing 713/1,713 margins.
