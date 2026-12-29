# A4: Sample-based analysis drafts

[English](analysis-quick-actions.md) | [简体中文](analysis-quick-actions.zh-CN.md)

## Gap and boundary

ChartPoint can attach a point, but its callback cannot append a question. Do not overload selection metadata or change shared chart, selection or composer code. Deliver an independent component under `client/components/table-analysis`; it is mounted conditionally by `TableChart` when an `onDraft` callback is supplied (wired by W9 in `TableChartAction` and `TableSelectionAction`).

## Rules and draft

`analysis-quick-actions.ts` reads only `chartSample` (up to 100 rows × 20 columns). Prefer blanks, ISO date and measure trends, category and measure rankings, nonnegative shares with a positive value, then possible outliers in varying numeric data. Use stable column order and at most three actions. These are questions, not findings; types and additivity cannot be guaranteed from a preview.

`AnalysisQuickActions.tsx` uses localized buttons with column letters, not raw headers. Only activation builds a `selectionTag` for the relevant columns (up to five preview rows, with existing escaping and omission markers) and a visible sample-only question. The evidence can be shorter than the recommendation sample. No query, model call or submit.

## W9 handoff and acceptance

Mount near the analysis summary with a current `selection: TableSelection` and `onDraft({ text, tag }): boolean`. Supply only in interactive mode. Recheck session, revision, editor availability and shell/command mode at click time. Return false without mutation on rejection; otherwise add the tag at the top, append text at the end preserving the draft, reveal and focus the editor. Never bind to send. W9 already mounts the actions below the chart summary and supplies its existing typed sample. For result cards, keep the original result metadata, never a point address: omit at least one row and attach only schema for single-row results. Never infer a location for a result card.

Test rule boundaries, bounded tags, refusal and changed selections. Check keyboard and touch in light and dark browser fixtures, no writes on render and one visible draft per activation. Verify the real editor again after integration.
