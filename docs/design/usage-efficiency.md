# Web Shell usage efficiency

[English](usage-efficiency.md) | [简体中文](usage-efficiency.zh-CN.md)

## Problem and scope

The last, closed board smooths five requests regardless of elapsed time. Move it first in `TokenUsagePanel.tsx`, superseding the per-request chart in [Token usage trend and model colors](token-usage-trend.md). Open it and Tokens by default. Respect saved choices. Keep cumulative details. This board reads the existing per-model timing and failure samples; the companion per-minute history, turn links, and execution timeline are specified in [Live usage history and turn efficiency](usage-history.md) and [Web Shell execution timeline](usage-timeline.md).

## Design

`TokenUsageTrend.tsx` uses `usageTrend.ts` for 30 equal time bins. End at the latest retained event across models so filtering and idle sessions keep a stable clock. Default to All retained events. Compare 5m, 15m or 1h with the preceding equal window. Include the right edge only. Never bridge empty bins.

Show total output divided by total eligible seconds, including TTFT for effective speed. Exclude missing output and zero durations. For legacy data show only generation speed with the 100 ms minimum. Show mean TTFT and per-request P50/P95. Require two values for percentiles and two per window with a positive baseline for change. Suppress change for missing or potentially capped timing history. Flag the independent limits of 200 timings and 50 failures per model. Insertion order does not guarantee time coverage.

## Acceptance

Test boundaries, gaps, weighting, legacy and retention in Vitest. Check localized controls, model filtering, failure details, and a shared speed/TTFT cursor by keyboard, mouse and touch in the narrow Web Shell. No open questions.
