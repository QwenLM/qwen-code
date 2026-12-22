# Trajectory panel readability

[English](trajectory-polish.md) | [简体中文](trajectory-polish.zh-CN.md)

## Problem and scope

Long paths break inside half-width columns. Row borders and turn markers compete with the actual data. Keep the existing drill-in overview, navigation, timing scale and virtual row heights. No changes to data, localization or grouping.

## Design

Use the existing `TrajectorySummaryBar`, `TrajectoryOverview`, `TrajectoryPanel` and `TrajectoryDetail` CSS modules. Emphasize active time in compact summaries, soften turn markers and separate turns rather than individual rows. Make the chat action compact and give long facts the inspector width. Preserve warnings and keyboard focus.

Group totals separately from timing and keep the scope secondary. Use the existing request ancestry to draw a guide for children, including tools without a badge. Grow the waterfall with the list, not the outer panel, so opening the inspector restores the compact layout. Reserve space for timing and align bars across rows. Missing spans remain marked, not estimated.

On wide panels, put the legend between time modes and zoom without changing the 128 px strip. Keep narrow controls stacked. Use decorative icons in unused fold slots, never replacing a fold action or tool title. Separate insight rules and evidence; distinguish selected requests, compression and missing values without changing the analysis.

At list widths of 760 px and above, label the waterfall with its visible time range above the scrolling rows. Share the row dimensions and viewport rather than deriving times from filtered records. Keep the ruler out of virtual row indexing. Place wide summary timings above their labels, and emphasize user prompts and model names.

## Acceptance

Compare Chromium screenshots at 320, 480 and 960 px in light and dark themes. Check that the sample path fits, selection is visible, chart controls stay reachable and Escape restores list focus and scroll. No open questions.
