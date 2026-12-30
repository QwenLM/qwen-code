# Web Shell: inspect and reference a chart point

[English](web-shell-chart-point.md) | [简体中文](web-shell-chart-point.zh-CN.md)

## Problem and scope

A [table chart](web-shell-table-chart.md) shows a bounded view but cannot explain which record produced a value. A label or visual rank is ambiguous after sorting, filtering or a gap. Support one explicit point at a time, not aggregation, multi-selection, XLSX ranges or general Markdown charts.

## Interaction and data

- In `TableChart.tsx`, click or tap a bar or line marker, or use the corresponding keyboard control below the plot. Include a target for zero; missing and invalid measures are not targets. Never select on hover. Distinguish repeated labels by selection index, original column IDs and one-based source row (Markdown body or file record including header).
- Use only the `chart-data.ts` sample: first 100 rows and 20 allowed columns in view order. Show source, dimension, measure, original coordinates and expandable raw row values. A row-number dimension permits inspection but is not a second source column. Reset on axis, sample or ownership changes, including replacements of equal shape.
- Only the explicit add button projects one row in dimension/measure order into the [existing draft action](web-shell-analysis-selection.md). Preserve original headings, path/version or message, search, filters, sort and truncation. Never claim a contiguous range. Keep the remaining row local. Use the existing bounded, escaped `table-selection` tag without replacing text or attachments, sending, fetching or storing anything new.
- `TableChartAction.tsx` must check the original trigger even inside a portal. `TableSelectionAction.tsx` owns the editor checks, not another chart launcher. Escape restores the trigger; success yields focus to the original editor via the existing fullscreen and drawer flows, including the delayed callback in `App.tsx`. Keep six translations local.

## Risks and acceptance

Verify zero, gaps, duplicate labels, reordered columns, sorted records, hostile text, disclosure bounds and same-size replacements. Reject commands, hidden panes, stale editors and sessions. Check keyboard focus in a shadow root, desktop/light and touch/dark Chromium, including fullscreen and drawer. Confirm removable references, intact drafts and no new requests or sends. Run targeted tests, lint, formatting, size checks, build, typecheck and bundle.

## Open questions

None. The original row detail covers only the chart window, not the full dataset.
