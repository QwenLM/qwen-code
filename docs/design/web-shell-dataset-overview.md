# Web Shell A7: Sample overview

[English](web-shell-dataset-overview.md) | [简体中文](web-shell-dataset-overview.zh-CN.md)

## Problem and scope

ColumnProfile shows one column at a time. Comparing missing cells and value types currently requires opening every column. Summarize only the supplied ChartSample, never the entire source by assumption. Do not fetch, score, change selection or alter charts, result cards or panel layout.

## Design

Mount DatasetOverview inside the expanded ColumnProfile, above the picker and outside its live metrics. Move the sample dimensions here, labeling rows and columns explicitly. Use profile-messages.ts for all six languages. Keep the existing empty-sample guard.

Use typed `column.values`, the shared presence check in column-profile.ts and the cached plottable count for both structured results and regular tables. Missing cells = sample size (rows × columns) minus present cells. Count NULL and blank strings (including whitespace) once each, separately in column metrics and together in the overview. `0`, `false` and the string `NULL` are present. Classify each column once by nonblank values: none, all plottable, none plottable, or mixed. Mixed means possible inconsistency, not a schema error: identifiers such as `001` may intentionally be non-plottable. Do not compute decimal means for unselected columns. W1 retains the panel entry; W3 owns sampling and provenance. Read dimensions dynamically, not from the current 100 × 20 limits.

## Acceptance and open questions

Test counts, whitespace, zero, sample replacement and truncation. Check desktop and touch wrapping, light/dark contrast and column switching. No open decisions; finer type inference is out of scope.
