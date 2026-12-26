# Web Shell: column statistics and data quality

[English](web-shell-column-profile.md) | [简体中文](web-shell-column-profile.zh-CN.md)

## Scope

The Markdown toolbar summarizes a rectangle. It cannot tell whether one column contains repeated identifiers, blanks or a mix of numbers and text. Add one collapsed disclosure inside the [analysis panel](web-shell-analysis-panel.md), not another table action or a permanent card. Leave the original chart dialog and hosts without a panel unchanged.

## Data and interaction

- `TableChartAction` passes the current `ChartSample` into `TableAnalysisPanel`. `ColumnProfile` works in the dock, drawer and file preview even if no measure can be plotted. Expand to inspect one column, initially the first in display order. The picker uses source column letters and names, not unique headings or chart axes. Switching columns does not change the chart, selected point or draft. Panel invalidation discards the profile.
- Use only the first 100 rows × 20 allowed columns in the existing sample. Label its dimensions; keep the chart's adjacent selection or filter scope, omitted rows and columns and separate file truncation notice. This is not a full-file estimate. No extra source reads, requests, storage, dependencies, chat or export behavior.
- Count whitespace-only cells as blank. Divide blanks by sampled rows. Count distinct nonblank strings exactly as supplied, preserving case, padding and leading zeros. Repeats are occurrences after the first, not groups. Divide numbers accepted by `chartNumber` by nonblanks. Show counts alongside percentages; an all-blank column shows a localized not-applicable explanation instead of a numeric denominator. Text is not an error.
- Use the sample's parsed numbers, including zero, for min, max and mean only. Omit arithmetic without numbers and offer no profile for an empty sample. Sum the bounded, round-tripping decimal spellings in integer units to avoid unsafe intermediate sums and cancellation. Mark rounded means with ≈; do not round a tiny nonzero mean to zero.

## Acceptance

Test duplicates, whitespace, mixed and all-text data, rejected unsafe and overflowing decimals, cancellation, both sample caps and upstream truncation. Check the six languages, touch/dark and desktop/light layouts, keyboard and Shadow DOM focus, point retention, draft integrity and zero extra reads or submissions. Run focused tests, build, typecheck, bundle, lint, formatting and both incremental and cumulative size gates.
