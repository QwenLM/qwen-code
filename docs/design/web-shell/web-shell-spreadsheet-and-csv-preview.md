# Web Shell CSV/TSV Table Preview and Spreadsheet Preview Enhancements

[English](web-shell-spreadsheet-and-csv-preview.md) | [简体中文](web-shell-spreadsheet-and-csv-preview.zh-CN.md)

- **Status**: Implemented
- **Date**: 2026-12-14
- **Scope**: `packages/web-shell` artifact and workspace file previews for `.csv`, `.tsv`, and `.xlsx`

## Problem Statement

Agents frequently generate tabular artifacts (`.csv`, `.tsv`, `.xlsx`), yet Web Shell's file preview experience had four major gaps:

1. **No table preview for `.csv` / `.tsv`**: Only `.xlsx` was recognized by `isExcelFile`. Opening a `.csv` or `.tsv` artifact or workspace file rendered unaligned raw text in CodeMirror, breaking readability on quoted commas, escaped quotes, and multiline fields. Moreover, `.csv`/`.tsv` artifacts registered with `kind: 'document'` fell into `isDownloadOnlyWorkspaceArtifact`.
2. **Fixed `160px` columns in `SpreadsheetPreview`**: Every column in `.xlsx` previews was hardcoded to `160px` (`sheet.columns * 160`) and worksheet column widths were ignored, making narrow ID/code columns waste horizontal space while narrative columns wrapped aggressively.
3. **Glaring pure-white sheet canvas in dark mode**: `SpreadsheetPreview` fell back to `#000000` text on `#ffffff` background for every unstyled cell, rendering a harsh white rectangle inside dark-theme Web Shell sessions.
4. **Hover-only cell values and formulas**: Full text and Excel formulas (`=SUM(...)`) were exposed only via the native `title` attribute, making them invisible on mobile/touch devices and impossible to copy individually or expand cleanly.

## Goals

- Preview `.csv` and `.tsv` files (artifacts, workspace `@file` references, workspace file browser, and attachments) as virtualized interactive tables by default, with a one-click **Table / Source** toggle and preserved file download.
- Upgrade `.xlsx` preview (`SpreadsheetPreview`) with:
  - Explicit Excel worksheet column widths + content-driven adaptive column widths + manual drag/double-click resizing.
  - Semantic light/dark Web Shell theme colors for unstyled cells while retaining explicit workbook colors with contrast protection.
  - Touch-friendly, keyboard-accessible **Cell Details / Formula Bar** (`SpreadsheetCellInspector`) supporting value/formula inspection, one-click copy, and full-content dialog expansion.
- Keep `ArtifactPanel.tsx` additions minimal and stay strictly orthogonal to Markdown table components (`EnhancedMarkdownTable.tsx`, `table-column-widths.ts`, etc.).
- Keep all new interactive copy out of the exported HTML transcript runtime (`packages/web-templates`) via a transcript stub so the document bundle budget stays green.

## Non-Goals

- Editing or writing back `.csv`, `.tsv`, or `.xlsx` files inside Web Shell.
- Evaluating uncalculated Excel formulas in the browser.
- Supporting legacy binary `.xls` / `.xlsb` or `.ods` formats.
- Modifying Markdown table rendering (`EnhancedMarkdownTable.tsx`, `table-column-widths.ts`, `use-table-landscape-fullscreen.ts`, `Markdown.tsx`, `ManagedAgentWebShell.tsx`).

## Proposed Design

### 1. RFC 4180 CSV/TSV Parser (`delimited-table-parser.ts`)

A zero-dependency, strict RFC 4180 parser handles:

- Quoted fields containing commas, tabs, and embedded line breaks (`\n`, `\r\n`).
- Escaped double quotes (`""` -> `"`), empty quoted fields, trailing delimiters, trailing final newlines without phantom rows, and unclosed trailing quotes without throwing or hanging.
- UTF-8 BOM (`\uFEFF`) stripping.
- Automatic separator detection (`detectDelimiter`): `.tsv` / `text/tab-separated-values` selects `\t`; `.csv` / `text/csv` defaults to `,` (falling back to `\t` if zero unquoted commas and consistent tabs are detected); extensionless inputs score `,` vs `\t` across up to 20 logical records while ignoring quoted separators.
- Bounded memory & CPU limits aligned with Excel preview:
  - `MAX_DELIMITED_PREVIEW_BYTES = 10 MiB`
  - `MAX_DELIMITED_SOURCE_BYTES = 4 MiB` (matches `FileArtifactPreview`)
  - `MAX_DELIMITED_PREVIEW_CELLS = 100,000` (enforced against rectangular grid area `rows.length * columnCount`)
  - `MAX_DELIMITED_PREVIEW_ROWS = 50,000`
  - `MAX_DELIMITED_PREVIEW_COLUMNS = 500`
- Helpers for RFC 4180 TSV clipboard serialization (`serializeRowsAsTsv`) and smart numeric/natural sorting (`parseSortableNumber`, `compareDelimitedCells`).

### 2. Shared Adaptive Column Widths (`spreadsheet-column-widths.ts`)

- Read-only imports `estimateTextWidthPx` from `../messages/table-column-widths.ts` without modifying that module.
- Converts Excel `worksheet._columns[c]?.width` via `excelCharWidthToPx(width) = clamp(Math.round(width * 8 + 12), 72, 420)`.
- For columns without explicit widths (both `.xlsx` and `.csv`/`.tsv`), samples up to 200 rows, estimates widths via `estimateTextWidthPx`, takes the 90th percentile against header width, and clamps to `[72px, 420px]` (empty columns default to `96px`).
- Double-clicking a column resize separator auto-fits up to `640px` across up to 500 sampled rows (`computeAutoFitSpreadsheetColumnWidth`).
- Under `table-fixed` + `min-w-full`, `<colgroup>` sets explicit widths on the row-number gutter and **all** data columns, then appends a trailing filler `<col>` (with corresponding empty cells) that absorbs the remaining viewport slack. This keeps every data column resizable (including the last), keeps the row-number gutter strictly exact, and still allows narrow tables to fill the viewport cleanly.
- Column resize is consolidated in a shared `useSpreadsheetColumnResize` hook (pointer capture + id filtering, keyboard ArrowRight/Left ±16px / Home / End, auto-fit, cleanup on unmount).

### 3. Shared Cell Details / Formula Bar (`SpreadsheetCellInspector.tsx`)

- Fixed above the scrollable table container in both `SpreadsheetPreview` and `DelimitedTablePreview`.
- Displays cell coordinate (`B4`, or `A10:C10` for merged Excel ranges), optional CSV column header name, `fx` formula badge + expression (`=SUM(...)`), and computed/display value.
- Provides one-click **Copy value**, **Copy formula** (when a formula exists), **Expand cell** (opens a Web Shell portal-rooted `Dialog` displaying full selectable multi-line text and formula), and **Clear selection**.
- Supports mouse click, touch tap, and keyboard (`Enter`/`Space` to select, `Escape` to clear without dismissing an enclosing mobile drawer).

### 4. `SpreadsheetPreview` Upgrades (`excel-preview-parser.ts`, `excel-preview-types.ts`, `SpreadsheetPreview.tsx`)

- `projectExcelSheet` reads `sheet._columns[0..columns-1]` in `O(columns)` without invoking ExcelJS's `model` getter or scanning sparse `XFD` columns, returning optional `columnWidths?: (number | undefined)[]`.
- Cell color resolution (`resolveSpreadsheetCellStyle`):
  - **Neither explicit `color` nor `backgroundColor`** (including fills dropped by `unsupportedColors` for missing foreground): inherits Web Shell semantic tokens (`bg-card text-foreground border-border`), eliminating the glaring white board in dark mode.
  - **Both explicit `color` and `backgroundColor`**: retains both workbook colors verbatim.
  - **Explicit `color` without `backgroundColor`**: pairs with `#ffffff` canvas so explicit dark text (such as `#000000`) stays legible in dark mode.
  - **Explicit `backgroundColor` without `color`**: falls back to Web Shell theme tokens so contrast is never lost.
- Lazy chunk isolation (`SpreadsheetPreview-*.js` + inline worker) is fully preserved and verified by `build-artifact.test.ts`.

### 5. CSV/TSV Table Preview (`DelimitedTablePreview.tsx`) & Panel Integration

- Default virtualized table view (`@tanstack/react-virtual`) with:
  - **Table / Source** segmented toggle (uses existing `FileArtifactPreview` / `PierreFilePreview` via `renderSource`, without re-fetching).
  - Format badge (`CSV` / `TSV`), row / filtered-row count, live search filter with clear button, **Header row** toggle, column sorting (`none -> asc -> desc -> none`, empty values last), and **Copy table** (copies current filtered/sorted view as TSV).
  - Shared `SpreadsheetCellInspector` and adaptive + draggable column widths.
- Integration points:
  - `artifactUtils.ts`: adds `isDelimitedTableFile`, `.tsv` label in `artifactKindLabel`, and exempts CSV/TSV from `isDownloadOnlyWorkspaceArtifact` (while keeping `image/svg+xml` blocked).
  - `ArtifactIcon.tsx`: maps `.tsv` and `text/tab-separated-values` to the `csv` icon.
  - `WorkspaceFileBrowser.tsx`: adds `isDelimitedTableFile` to the context-menu "Show preview" predicate.
  - `ArtifactPanel.tsx`: minimal (+11 net lines) integration dispatching `'delimited'` preview kind inside `WorkspaceFilePreview` (moving `isHtmlArtifact` / `isMarkdownArtifact` and `delimitedPreviewKind` to `artifactUtils.ts`, and preserving `WorkspaceFileDownloadFrame` for workspace files and artifacts).

### 6. Internationalization & Transcript Bundle Budget

- All new UI strings use `spreadsheet.*` and `csv.*` prefixes in `packages/web-shell/client/components/artifacts/spreadsheet-messages.ts`, providing complete 1-to-1 translations across `en`, `zh-CN`, `zh-TW`, `ru`, and `ar`.
- A matching `spreadsheet-messages.transcript-stub.ts` is registered in `vite.lib.config.ts` so none of the new interactive strings are bundled into `packages/web-templates` document export JS.

## Constraints & Risks

- **File size ratchets**: `ArtifactPanel.tsx` adds +11 net lines, well within the diff-scoped `+30`-line cap for >5,000-line production files; all new test files stay under the `1,000`-line green threshold of `check-test-file-size.mjs`.
- **ExcelJS lazy-chunk invariant**: `DelimitedTablePreview`, `SpreadsheetCellInspector`, and `spreadsheet-column-widths` never import `SpreadsheetPreview` or `exceljs`.
- **Large CSV files**: Files > `10 MiB` fail fast at `stat` before reading bytes; files between `4 MiB` and `10 MiB` preview in virtualized Table view and guard Source view with a clear notice so CodeMirror never freezes.

## Validation Plan & Acceptance Criteria

- **Unit tests (Node 22)**:
  - `delimited-table-parser.test.ts`: RFC 4180 quoting/escaping/multiline/BOM, delimiter detection, cell/row/column limits, TSV serialization, numeric sorting, Excel char-width conversion, adaptive column widths.
  - `spreadsheet-messages.test.ts`: 5-locale parity, prefix discipline, zero `SIMPLIFIED_ONLY_GLYPHS` in `zh-TW`, transcript stub shape.
  - `DelimitedTablePreview.test.tsx`: Table/Source toggle, TSV detection, Header row toggle, sorting, filtering, cell inspector & dialog, copy cell/table, 10 MiB / 4 MiB limits, `zh-CN` render.
  - `SpreadsheetPreview.ux.test.tsx`: dark/light semantic theme vs explicit colors, Excel + adaptive column widths, drag/double-click resize, formula bar & merged range inspection, `zh-CN` render.
  - Existing suites: `SpreadsheetPreview.test.tsx`, `excel-preview-parser.test.ts`, `artifactUtils.test.ts`, `ArtifactIcon.test.tsx`, `ArtifactPanel.download-bar.test.tsx`, `WorkspaceFileBrowser.test.tsx`, `i18n.test.ts`, `build-artifact.test.ts`, `dialog-keyboard-centering.test.ts`.
- **Playwright E2E (isolated dev-server port)**:
  - `web-shell.spreadsheet-csv.spec.ts`: dark/light `.xlsx` theme & column width & formula bar + clipboard + dialog; `.csv`/`.tsv` table preview, sort, filter, copy, Table/Source toggle, download; mobile 390px narrow-screen layout with zero horizontal page overflow.
  - Existing `web-shell.excel-preview.spec.ts`: updated `missingForegroundCell` assertion to verify dark theme semantic colors; full suite green.
- **Static & build gates**: `npm run build`, `npm run typecheck`, `oxlint` / `eslint`, `prettier --check`, `node scripts/ts-file-size-ratchet.mjs`, `node .github/scripts/check-test-file-size.mjs`, and `packages/web-templates` document export build.
