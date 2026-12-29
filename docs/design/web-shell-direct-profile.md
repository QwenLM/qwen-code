# Direct column statistics in Web Shell

[English](web-shell-direct-profile.md) | [简体中文](web-shell-direct-profile.zh-CN.md)

## Problem and scope

Markdown and CSV/TSV users must open Chart, move it to the side panel and expand statistics. A single selected column may not even qualify for Chart. Expose statistics for nonempty selections with an analysis destination. Keep interactive session, ownership, fullscreen and XLSX restrictions. Do not change DataResultCard, calculations, sampling or chart types.

## Design

TableSelectionAction separates chart eligibility from panel availability. TableChartAction offers localized sibling actions on wide screens and a shared menu on narrow screens to fit the toolbar. With only one action, skip the menu. Resolve the selection from the persistent trigger, not a portaled menu item. Reuse the existing sample (at most 100 rows × 20 columns), panel destination, dismissal and invalidation. TableAnalysisPanel opens ColumnProfile expanded for direct entry without requiring a chart dialog. Moving a chart still starts collapsed. Both paths render I3 `sample.scope` once via `SampleScope`, including omissions and truncation. Typed results retain their reference and chart eligibility, editor and ownership checks. Statistics use the same typed sample, not the W2 full selection summary. The preview target is specific to delimited files; Markdown file previews without a dock or drawer retain Chart only. For non-chartable Markdown selections, use table and visible-row identity plus the start row alongside existing dimensions, avoiding a whole-table hash on each cell selection. Only when this identity changes with statistics open, compare the bounded sample (including source row numbers) to retain equivalent Markdown replays and retire stale selections.

## Risks and acceptance

Menu teardown can steal focus or clear the selection. Test keyboard and touch in dock, drawer and file preview: focus enters the panel and returns to the initiating control on Escape. Verify text-only data, single columns, permission loss, chart state and no extra fetch or draft writes. Check both themes and toolbar fit. No open questions.
