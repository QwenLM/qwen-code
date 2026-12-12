# Managed Agent Web Shell: Usage & Time

[English](2026-12-12-managed-usage-and-time-panel.md) | [简体中文](2026-12-12-managed-usage-and-time-panel.zh-CN.md)

## Scope

This change lets Managed users inspect usage and timing alongside the conversation instead of opening the Statistics tab from the [composer summary](2026-11-27-managed-usage-stats-and-context-parity.md). It reuses the [Web Shell panel](2026-11-30-web-shell-usage-and-time-panel.md) and [execution measurements](2026-11-07-managed-execution-diagnostics.md). It adds no routes or SQL schema changes and does not extend the daemon's cross-session dashboard.

## Panel and compatibility

- When diagnostics are available, the header gauge and composer summary toggle `ManagedUsageTimePanel`. It shares the task panel slot: a 420px right column at container widths of at least 1100px, otherwise a dialog. Closing returns focus to the trigger when possible. Session diagnostics and context usage keep their existing dialog.
- `TokenUsagePanel` accepts the daemon's `sessionActions.getStats` or a backend-neutral `loadStats`. Managed requests model and optional activity statistics in parallel, checks session identity, polls while the root session runs and refreshes on root revision changes. To avoid polling an idle tree, descendant-only changes while the root is idle require manual refresh or reopening the panel. Switching provider, client or session clears the panel and aborts outstanding reads.
- The existing public GET routes `/v1/agents/sessions/{sessionId}/stats` and `/v1/agents/sessions/{sessionId}/activity-stats` accept `includeChildren` in the query. The Web Shell POST routes `/api/agent/web-shell/v1/session-stats/query` and `/api/agent/web-shell/v1/session-activity-stats/query` accept it in the body. Omitted or false keeps `scope: "self"` without child traversal. True adds `rollup` with `scope: "subtree"` alongside self data. The panel opts in; the compact summary does not.
- The Java client retries with just `{ sessionId }` only when HTTP 400 explicitly rejects `includeChildren` and the request is still active. For either response without a rollup, the panel uses that response's self data and flags the limited scope. Missing activity support does not block model statistics. Other request errors propagate.

## Which descendants count

Each rollup starts at the authorized session. `listUsageTasks` selects only `child_run` tasks of kind `child_agent` or `workflow` in SQL, ordered by record ID, returning at most the remaining budget plus one row to detect truncation. Task IDs are deduplicated per parent. Each traversal processes at most 64 candidates including rejected ones and 8 descendant levels. At the depth limit it probes one row; at zero remaining candidates it stops querying descendants. An exceeded limit or unchecked descendants set `truncated` and `child_aggregation_truncated`. Child cache rates are hidden unless every subtree request reports input and cache counts.

`findTaskTargetByRecord` resolves the child from the task record. The domain, kind and record ID must agree. `findChildLineage` must match the parent session, `parentChildRunId` (the record ID, not the task ID), root session and depth against the task and its body. The child must be unvisited and pass `requireReadableSession` for the same tenant and actor. Invalid links, repeats and unavailable children contribute no child data or source row. They increment `childSessionsOmitted` and add `child_session_unavailable`; the parent's own wrapper can still be visible.

## What the numbers mean

- **Tokens, models and speed.** Model counters saturate at `Number.MAX_SAFE_INTEGER` with `counter_overflow`. The rollup keeps 16 model keys plus `overflow`, and the latest 20 samples after deduplication by `executionId`. For the agent breakdown, `rollup.sources` contains each readable descendant's own usage, not its subtree. Main Agent uses the root's self statistics, not a subtraction. Unknown usage and cache rates are not evidence of zero consumption or zero hits.
- **Tool calls.** `toolTimingStart` records the `sourceSequence` of the first new duration measurement on a previously unmeasured or new fact. Earlier measurements counted globally but not per tool are skipped on replacement. `toolBuckets[*].metrics` and `otherTools` store only the duration sum and sample count in optional `timing`, removed at zero samples. No historical backfill is assumed. Ordinary tools attribute measured execution time without approval or queue waits. Averages use measured calls. The rollup retains up to 64 named rows plus `otherTools` and avoids adding task calls already represented by projected counts.
- **Time attribution.** For `agent` and `workflow`, a valid `wallMs = settledAt - startedAt` is elapsed time. With child model statistics and an identifiable wrapper bucket, estimated `overlapMs = min(wallMs, childAccountedMs)` and `attributedMs = wallMs - overlapMs`. The child amount sums observed API latency and attributed tool time bottom-up. This is not an interval intersection: concurrency and gaps can skew the estimate. Without attribution evidence, known wall time stays in raw duration but not attributed time. Missing or reversed timestamps supply no duration. Incomplete timing, partial coverage, omitted children and truncated samples are disclosed where applicable.

## Acceptance checks

1. Compare default and opt-in responses against OpenAPI and regenerate the Web Shell client. Check nested agents and workflows, denied or inconsistent lineage, cycles, traversal limits and overflow buckets.
2. Exercise legacy and new measurements, replacement and removal, and serialized projection size against the 64 KiB limit. Compare measured, missing and overlapping wrapper times with the accounting rules above.
3. Check both entry points, task panel switching, focus, refresh and cancellation at wide and narrow widths. Verify all five boards with available data, self-only fallback and incomplete data notices, then check the existing daemon loader and diagnostics dialog.
