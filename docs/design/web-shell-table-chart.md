# Web Shell: chart a table selection

[English](web-shell-table-chart.md) | [简体中文](web-shell-table-chart.zh-CN.md)

## Problem and scope

The interactive enhanced Markdown and CSV/TSV tables can add a selection to a draft, but comparing values visually requires another tool or a model turn. Add a local chart beside that action for rectangles of at least two rows and two columns, or any nonempty filtered result when nothing is selected. An explicit small selection wins over the filter. Never infer a range from an XLSX cell or scan an idle table.

## Design and boundaries

- `components/table-selection/TableSelectionAction.tsx` shares the existing owner and interactive gates and resolves the same Markdown file/version and message row for both actions. The chart neither needs nor changes draft contents. Reject out-of-bounds delimited ranges before reading a preview that shrank, rather than waiting for the grid's layout effect. Share the Markdown dialog's Shadow DOM Tab loop with the new dialog.
- Under `packages/web-shell/client/components/table-analysis/`, `TableChart.tsx` exports `TableChart` taking a `TableSelection`. Read only the first 100 rows in view order and the first 20 selected columns on open. Use original column IDs, one-based Markdown body rows or file records (including the header), raw strings and zero-based selection indices. Do not merge repeated labels or reindex after a gap. Show source, scope, full and sampled dimensions, omissions, upstream preview truncation and invalid values separately.
- Accept trimmed signed plain decimal text that round-trips, not leading-zero identifiers, unsafe integers, units, grouping, exponents or non-finite values. Prefer more complete measures. Use another column as the dimension or original row numbers for a single column. Missing or invalid measures leave gaps, including breaks in lines. Explain an empty numeric sample instead of guessing or fetching more data.
- Start with a zero-based bar chart; allow a line chart and one dimension and measure at a time. Use native SVG geometry plus readable text, not executable chart options or HTML. Keep the six translations local. Use a shared, scoped Dialog with touch and keyboard controls; Escape should return to the trigger, not dismiss an enclosing viewer. Drop local state on scope loss, hiding or invalidation. The preview can scroll without widening the host. File viewers sit outside the chat interaction blocker. The capture-phase clear and retry shortcuts in `App.tsx` must yield to an open modal before they reach the hidden conversation.
- No additional reads, requests, model calls, storage, dependencies or static export features. Point actions, a side panel and statistics are separate work.

## Risks and acceptance

Test mixed signs, zeros, extreme decimals, sparse columns, bounds, reordered and hidden columns, sorted records, duplicate dimensions and hostile text. Check disabled and stale scopes and that closed charts read no cells. Verify desktop/light and touch/dark in Chromium with synthetic Markdown (including fullscreen) and delimited files: controls remain reachable, values match the source, closing restores focus, and the session and draft remain unchanged. Run focused tests, formatting, lint, file-size checks, build, typecheck and bundle.

## Open questions

None. This is a bounded preview, not a claim about the entire dataset.
