# Web Shell execution timeline

[English](usage-timeline.md) | [简体中文](usage-timeline.zh-CN.md)

## Problem and scope

Time totals hide concurrency. Tool time can include approval. Add `UsageTimeline` after `TimeSection` in `TokenUsagePanel`, including a standalone path without models. Keep the totals, trends, daemon and SDK unchanged. Hide the view without valid `status.executionSpans`.

## Decisions

Use recorded Unix milliseconds only. Sort unique IDs, clip half-open spans to the window and draw one aligned row per activity. Group by agent identity (missing ID denotes main). Show local dates and times. Agent envelopes give context only. Elapsed is window width. Cumulative work sums model and tool durations, including parallel calls and any embedded approval. Waiting is the union of explicit waits across agents. These measures overlap. Never infer work or waits from gaps or subtract unrelated waits.

Use two labeled native sliders for touch and keyboard. Zoom to the selection. Pin one absolute interval to compare with another. Recompute both on refresh. Discard out-of-bounds ranges and reset on session change. Localize labels and provide text equivalents for bars.

## Acceptance and open questions

Test clipping, parallel waits, empty windows, zoom, comparison, refresh and legacy fallback. Check a narrow browser against `qwen serve`. Confirm main identity and approval semantics with P1 before positive live acceptance. Retention can limit the visible history.
