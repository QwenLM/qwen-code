# Web Shell: chart and table navigation

[English](web-shell-w9.md) | [简体中文](web-shell-w9.zh-CN.md)

## Gap and scope

W4 offers detached suggestions. Point details do not return to the source. Locate only within the current Markdown, CSV or TSV view. Questions also use typed result samples: preserve NULL, blank, zero and false, clear point addresses and always omit at least one result row (schema only for a single row). Keep direct statistics independent of pinned charts; range changes disable draft actions on the pinned sample. No new reads, requests, chart types, sampling or Composer core changes.

## Design

- `TableChart` highlights explicit range rows separately from its pressed point. In a Markdown dock keep the plotted sample while the range moves within the same view. Invalidate on data, filter, sort or owner changes. Preview grids behind overlays are inert.
- `ChartPoint` offers an explicit return to avoid breaking inspection. `TableChartAction` releases the overlay before `EnhancedMarkdownTable` or `DelimitedTablePreview` selects and reveals the measure using the original row identity, not the plotted offset.
- `AnalysisQuickActions` uses the existing first 100 × 20 sample. `selectionTag` cites only suggested columns and at most five rows. `TableSelectionAction` checks current scope, permission, selection, editor capabilities and command mode before either synchronous edit. Append at the end, preserving existing text. This guards refusals, not transactional rollback of editor exceptions.

## Acceptance and open questions

Test sorted and filtered duplicate labels, range changes, rejected drafts and preserved text plus a visible question and one bounded tag on desktop and touch. No send or fetch. No open decisions.
