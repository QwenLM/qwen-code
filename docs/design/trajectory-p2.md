# Web Shell trajectory P2: execution summary and slow calls

[English](trajectory-p2.md) | [简体中文](trajectory-p2.zh-CN.md)

## Problem and scope

Narrow panels hide counts and usage. Search cannot isolate slow calls, and sorting the grid would break chronology. Change only the Web Shell client, not telemetry, row layout, chat navigation or trends.

## Design

- `summarizeTrajectory` keeps loaded-window totals independent of search, range and folds. Use clock spans for elapsed and active time. Merge overlapping intervals separately for requests (including subagents) and tools; never add those two measures. A duration without a start can rank but cannot contribute to coverage. Keep the existing main-request sum distinct.
- `TrajectorySummaryBar` labels the window and shows counts even at 320 px. A popover shows measured times and reported main-session input, output and cached input. Cache is a subset, not an extra cost. Missing values are not zero. Rank up to five calls by duration and five main requests by input plus output, breaking ties in record order. `TrajectoryPanel` uses `selectSpan` to reveal a row, clearing incompatible restrictions without sorting the grid.
- `TrajectoryToolbar` and `filterTrajectory` intersect one slow-call choice (duration ≥5/10/30 s or request TTFT >2 s) with existing facets. Missing measurements do not match. Use English, Chinese and Russian window messages.

## Acceptance and risks

Unit tests cover overlaps, incomplete data, thresholds and stable ordering. Chromium checks narrow widths, unchanged scope and navigation to a filtered-out record. Bound popover height to keep controls reachable on short screens. No open questions.
