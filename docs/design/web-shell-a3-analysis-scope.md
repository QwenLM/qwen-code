# Web Shell A3: table analysis scope

[English](web-shell-a3-analysis-scope.md) | [简体中文](web-shell-a3-analysis-scope.zh-CN.md)

## Problem and scope

The chart shows the input size and sometimes the clipped size. Neither is a reliable source total. The chart and column profile use the same prefix, unlike independent toolbar statistics. Keep the sampling policy, panel layout, result card, composer payload and data access unchanged.

## Decisions and integration

- Carry optional `totalRows`, `returnedRows` and `filteredRows` on `TableSelection`. In `markdown.ts` the total covers only the message table. In `DelimitedTablePreview.tsx` count data rows after header handling; do not infer a file total for truncated or externally supplied previews. Preserve active filter counts even for explicit selections. Include counts in the `TableSelectionAction` key so an open snapshot cannot outlive changed metadata.
- `chart-data.ts` attaches `scope` to `ChartSample`. Use the input dimensions and actual array lengths; omissions are relative to the input, not the source. The first 100 rows and first 20 columns in current order remain the maximum. No extra cell reads. `TableChart` renders the localized scope beside the existing invalid-value count, including when no measure exists. The panel already includes this chart alongside the profile.
- For S9, `scope.input` is `result`: use `selection.totalRows`, `selection.result.returnedRows` and `selection.previewTruncated`. Show the returned/total summary once instead of labeling the preview as a selection. Preserve typed `values` for NULL, blank strings, zero and false. W2 statistics still cover the entire explicit range within their independent budget. Show unknown rather than infer completeness; omit unavailable intermediate counts. W8 can reuse `sample.scope` without resampling. No new protocol or open decisions.

## Validation and acceptance

Test unknown and known totals, filtered inputs and subsets, exact limits, either or both limits exceeded, preview truncation and empty measures. Verify at most 2,000 cell reads and no extra reads on profile expansion. Inspect desktop and narrow touch layouts for readable, wrapping status without hover.
