# Managed Agent: session usage and timing rollups

[English](2026-12-12-managed-usage-and-time-panel.md) | [简体中文](2026-12-12-managed-usage-and-time-panel.zh-CN.md)

Status: implemented — merged via #20183; the four P3 review gaps are closed by #20317.

## Scope

Extend persisted session diagnostics with optional usage and tool timing rollups for authorized descendants. Reuse [execution measurements](2026-11-07-managed-execution-diagnostics.md) without adding routes, starting a runtime or migrating SQL tables. Only the generated API types change in Web Shell. The shared right panel, usage tab and client wiring are separate work; existing clients still read self statistics.

## API and compatibility

The public GET routes `/v1/agents/sessions/{sessionId}/stats` and `/v1/agents/sessions/{sessionId}/activity-stats` accept the snake_case query parameter `include_children`. The Web Shell POST routes `/api/agent/web-shell/v1/session-stats/query` and `/api/agent/web-shell/v1/session-activity-stats/query` accept the camelCase field `includeChildren` in the JSON body. Omission, false or a POST null keeps `scope: "self"` without traversal. True adds a separate `rollup` with `scope: "subtree"` without replacing self data. The two POST requests reject unknown fields. Clients must not assume that older servers return a rollup.

## Authorization and limits

Each read starts at the authorized root. SQL selects only `child_agent` and `workflow` tasks in `child_run`, ordered by record ID. Each query returns at most the remaining candidate count plus one row for truncation detection. Task IDs are deduplicated per parent. The traversal admits at most 64 candidates including rejected ones and 8 descendant levels. At the depth limit it probes one row; when the budget runs out it skips further descendant queries. Excess or unchecked descendants set `truncated` and `child_aggregation_truncated`.

Task domain, kind and record ID must match the target. The stored lineage must agree with the parent session, `parentChildRunId` (record ID, not task ID), root and depth. Each unvisited child must independently pass `requireReadableSession` for the same tenant and actor. Invalid, repeated or inaccessible children contribute no child data or source row. They increment `childSessionsOmitted` and add `child_session_unavailable`. The parent's own wrapper can remain visible.

## Accounting

- **Models.** Counters saturate at `Number.MAX_SAFE_INTEGER` with `counter_overflow`. Retain 16 model keys plus `overflow` and the latest 20 samples deduplicated by `executionId`. Folding a 17th distinct key into `overflow` sets `modelBreakdownOmitted` and adds `model_breakdown_truncated`; a descendant's own omission flag is likewise preserved even when named models survive the merge. Each `rollup.sources` entry represents one descendant's own usage, not its subtree. Read root usage from the self response. Missing measurements do not imply zero consumption.
- **Tools.** `toolTimingStart` marks the first textual duration measurement by `sourceSequence`, whether it arrives on a new fact or on a replacement of earlier null-duration evidence. On replacement, skip earlier measurements that only contributed globally. Named buckets and `otherTools` persist duration and sample count in `timing`, removed at zero samples. No backfill is assumed. A dev catalog written by an intermediate pre-fix build can retain an overflowed wrapper's duration in `otherTools.timing` (measurement evidence is frozen, so no later replacement drains it), which the rollup would then count via `otherTools` plus the wrapper wall; recreate those catalogs — main never wrote an overflowed wrapper's duration into `otherTools.timing`, and the bounded-estimate framing applies. Self reads expose measured duration as `attributedMs` and zero `overlapMs`. Rollups retain 64 named tools plus `otherTools`. Projected calls are not counted twice. Unknown and running calls need samples for complete timing; calls that never started do not.
- **Overlap.** For `agent` and `workflow`, `wallMs = settledAt - startedAt`. Given child model statistics and an identifiable wrapper, estimate `overlapMs = min(wallMs, childAccountedMs)` and `attributedMs = wallMs - overlapMs`. Child time sums observed API latency and attributed tool duration bottom-up. This is not an interval intersection. Concurrency and gaps can skew the estimate. Without evidence, known wall time stays in raw duration only. Missing or reversed timestamps add no duration. An `agent`/`workflow` wrapper's execution duration is kept out of `otherTools.timing` when its bucket overflows, so the rollup attributes it once through wall time instead of consuming it as ordinary overflow tool time and then adding the wall again; unrelated overflow samples never suppress a wrapper's known wall time.

## Acceptance checks

1. Validate default, null and opt-in requests against OpenAPI, public and Web Shell response parity, self attribution and generated types.
2. Exercise nested agents and workflows, denied or inconsistent lineage, cycles, candidate and depth limits, timestamp ties, mixed outcomes and overflow buckets.
3. Check legacy replacements, movement between buckets, sample removal, the 64 KiB serialized projection limit and incomplete or overlapping durations.
