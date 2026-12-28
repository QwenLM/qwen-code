# Web Shell: spreadsheet preview scope

[English](web-shell-analysis-scope.md) | [简体中文](web-shell-analysis-scope.zh-CN.md)

## Problem

A CSV with 100 columns, a header and 5,000 data rows fits only 1,000 records in the 100,000-cell preview. The count looks like a file total of 999 rows. The filter denominator, empty result and copy feedback have the same ambiguity. The XLSX notice states a budget, not which cells are available.

## Display rules

- In `DelimitedTablePreview.tsx`, keep the existing compact controls for complete tables. When `parsed.truncated` is true, label counts and matches as preview results and show `parsed.columnCount`. Count the data records before filtering (`allDataRows.length`), not mounted rows or physical lines. When filtering, show `visibleRows.length` against that same preview count, including zero.
- Label the filter, no-match state, copy action and confirmation as preview-only. Explain the header mode in the existing notice: the header is excluded from counts and filtering but included in copies; otherwise the first record is data. Do not change the clipboard payload, sorting, source or download behavior.
- Keep the reported limit (500 columns, 50,000 rows or 100,000 cells) distinct from the retained dimensions. The parser reports the first reason only. A column limit does not establish that rows were dropped or that all rows fit. A later, wider row can also exhaust the cell budget before the retained rectangle reaches 100,000 cells. Never infer file totals from limits.
- In `SpreadsheetPreview.tsx`, show the current truncated sheet's range from A1 through its last preview column and row, alongside the per-sheet limit. Leading blanks retain their coordinates. Formulas are not recalculated; a saved result can refer to cells outside the preview. This is a display boundary, not a calculation boundary.

## Scope and constraints

Use `spreadsheet-messages.ts` for en, zh-CN, zh-TW, ja, ru and ar. Keep status text visible without hover and allow wrapping. No new badges, file reads, scans, parser or worker changes, larger limits, services or analysis features. Selection, the inspector, the grid, chat tables and result cards are out of scope.

## Verification and acceptance

Check translations and component behavior with focused tests. In Chromium, compare both themes on desktop and narrow screens. The example must show 999 preview data rows, then 1,000 with the header disabled. Search for a value beyond the row or column limit: zero matches must be local to the preview. Check filtered clipboard bytes, the separate row limit, a column-only TSV, a small complete table and switching between truncated and complete XLSX sheets. A 51-column sheet extending to AY2001 must show A1:AY1960, not the source extent or an estimated total.

## Open questions

None. Reporting additional simultaneous limits or exact source totals would require a different parser contract.
