# Trajectory P4: trends and execution insights

[English](trajectory-p4.md) | [简体中文](trajectory-p4.zh-CN.md)

## Problem and scope

The Web Shell overview shows time, not changes in usage. Analyze only loaded main-session rows in transcript order, independent of filters. Do not change Overview, row layout, chat, SDK, or model traffic.

## Design

- `TrajectoryPanel` passes Overview as children and reuses `selectSpan` for stable row navigation. `TrajectoryTrends` switches a fixed-height area between time (default), tokens and context. Localize controls and evidence in English, Chinese and Russian.
- `projectTrajectoryWindow`, `types` and `buildTrajectory` preserve which side of a partial usage frame the SDK zero-filled. `trajectory-analysis` plots request input + output (cache already included in input) only for complete records. Context uses input tokens as a proxy, not occupancy or capacity. Mark completed `contextCompression` events with before/after counts and estimate flags. Never infer compression from drops. Show gaps, not invented samples.
- Collapsible observations link to matching rows: repeated identical read paths or failed shell commands from the second occurrence, first token at least 5000 ms, adjacent positive-baseline inputs at least doubled with a gain of 1000 tokens or more. Missing input breaks comparison. Do not echo commands or infer causes.

## Risks and acceptance

The window can be partial; repeats do not imply wasted work. Unit tests check thresholds, scope, missing values and compression. Chromium must switch views, reveal evidence and restore the original overview even at 320 px. No open questions.
