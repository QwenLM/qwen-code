# Managed Agent Model Telemetry Parity (v2 Output Speed & Authoritative Turn Count)

[English](2026-12-18-managed-per-request-telemetry-parity.md) | [简体中文](2026-12-18-managed-per-request-telemetry-parity.zh-CN.md)

- **Status:** Implemented (PR 1 of 2 merged in #21300; PR 2 OTel consolidation documented in [2026-12-22-managed-otel-per-request-telemetry.md](2026-12-22-managed-otel-per-request-telemetry.md))
- **Date:** 2026-12-18 (updated 2026-12-21)
- **Scope:** `packages/core` (`managed-model-statistics`), `packages/managed-agent-server` (`contracts`, `persistence`, `control-plane`), `packages/web-shell` (`managed-usage-stats`)

## 1. Context & Architectural Decision

Managed Web Shell's Composer Usage bar and Usage & Time panel need parity with Local Daemon on two session-wide metrics that apply identically to both cloud multi-tenant and `managed-local` deployments:

1. **Full-window effective output speed (`tokens / (ttftMs + generationMs)`):** In `statistics.version = 1`, buckets only stored `ttftCount`, `totalTtftMs`, `generationCount`, `totalGenerationMs`, and `throughputOutputTokens` (calls with `generationMs >= 100 ms`). Once a session exceeded the 20-sample `recent[]` window or mixed short replies (<100 ms) with normal replies, Web Shell could not compute Daemon-equivalent effective output speed and fell back to generation-only legacy speed.
2. **Authoritative user prompt count (`promptCount`):** `managed-usage-stats.ts` previously hardcoded `promptCount: 0` because `session-stats/query` did not expose the session's turn count.

### Why Per-Request History & Trajectory P4 Are Split Into a Follow-Up OTel PR

During PR #21300 review, we intentionally split the original scope into two clean PRs to avoid introducing write amplification, read amplification, or permanent OpenAPI debt into the core transactional database:

- **PR 1 (this PR — O(1) core database footprint, enabled everywhere):**
  - Upgrades the existing O(1) single-row `hosted_session_statistics` snapshot from `version: 1` to `version: 2`, adding three cumulative bucket timing counters (`totalTimedGenerationMs`, `totalOutputSpeedTokens`, `totalOutputSpeedDurationMs`) while keeping `recent[]` at its original 12 keys and the 40 KiB cap.
  - Exposes authoritative `promptCount` on `session-stats/query` via an indexed `SELECT COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?` on existing `ManagedExtensionRecordStore` (delegated to `ManagedModelDiagnosticProjection`, hitting `idx_ma_turn_session_created`).
  - Updates `JdbcManagedExtensionRecordStore` to also project `schemaVersion >= 2` `history_maintenance` `modelStatsRef` updates into the O(1) `latest` snapshot.
  - Wires Web Shell's `managed-usage-stats.ts` to consume v2 output-speed accumulators and `promptCount` for both Composer Usage and Usage & Time.
- **PR 2 (planned follow-up — OTel-unified per-request telemetry):**
  - Enriches existing `qwen-code.llm_request` OTel spans with the few missing attributes (`generation_ms`, `first_visible_offset_ms`, `execution_id`, `source`) using `gen-ai-usage.ts` as the single collection source of truth.
  - Adds a lightweight session-sharded local OTel Exporter for `managed-local` (zero writes to `ma_session_record` / `ma_resource` / `ma_resource_ref`).
  - Extracts stateless TypeScript aggregation helpers from `uiTelemetry.ts` / `usage-history.ts` so Daemon, `managed-local`, and future cloud OTel/SLS readers share one aggregation implementation for Trajectory P4 and `UsageHistory`.

## 2. Statistics Snapshot Contract (`version: 1 -> 2`)

Every `ManagedModelMetricBucket.timing` object in `statistics.version = 2` carries 8 non-negative safe-integer keys (5 existing v1 keys + 3 additive v2 accumulators):

| Key                          | Semantics (aligned with `uiTelemetry.ts`)                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `totalTimedGenerationMs`     | Sum of `generationMs` across all calls that recorded both `ttftMs` and `generationMs` (including `<100 ms` replies). |
| `totalOutputSpeedTokens`     | Sum of billable `outputTokens` (`> 0`) across calls that recorded both `ttftMs` and `generationMs`.                  |
| `totalOutputSpeedDurationMs` | Sum of `ttftMs + generationMs` across those same calls.                                                              |

- `recent[]` retains its exact v1 12-key shape (≤20 entries) and the 40 KiB snapshot ceiling is unchanged.
- `ManagedModelDiagnostics.requireStatistics` accepts `version: 1` (5-key `timing`) and `version: 2` (8-key `timing`), rejecting mixed shapes and unknown versions.
- `ManagedModelDiagnosticProjection` enforces monotonic upgrades (`statistics.version >= previous.version`), allowing `1 -> 2` upgrades and rejecting `2 -> 1` downgrades.
- `ManagedSessionUsageRollup` preserves `version: 2` and sums the three v2 timing accumulators when every included session in the subtree is v2, and strips the three v2 timing fields to emit `version: 1` when a subtree mixes v1 and v2 sessions.

### Monotonic v1 -> v2 Upgrade Rules

When `recordManagedModelObservation` or `upgradeManagedModelStatisticsToV2` upgrades a restored v1 snapshot:

1. **All bucket requests still present in `recent[]` (`samples.length === bucket.requests.total`):** Rebuilds the three v2 timing accumulators exactly from the retained samples.
2. **Bucket exceeded `recent[]` window (`samples.length < bucket.requests.total`):** Carries `totalGenerationMs` into `totalTimedGenerationMs` whenever `generationCount > 0`. When `throughputOutputTokens > 0`, carries `throughputOutputTokens` into `totalOutputSpeedTokens` and `totalGenerationMs + Math.round(generationCount * averageTtftMs)` into `totalOutputSpeedDurationMs` (exact when every timed request had a generation window; an estimate when mixed with short replies). Zero-output buckets keep `totalOutputSpeedTokens = 0` and `totalOutputSpeedDurationMs = 0` while preserving `totalTimedGenerationMs`.

## 3. Public API & Web Shell Consumption

- **OpenAPI (`managed-agent-public-api.openapi.json`):**
  - `ManagedModelStatisticsSnapshot.version`: `enum: [1, 2]`.
  - `ManagedModelStatisticsBucket.timing`: adds optional non-negative integers `totalTimedGenerationMs`, `totalOutputSpeedTokens`, `totalOutputSpeedDurationMs`.
  - `ManagedDiagnosticStats`: adds optional non-negative integer `promptCount` (authoritative `ma_turn` count for this Session).
  - Zero new endpoints, zero new request schemas, zero database migrations, zero feature flags needed.
- **Web Shell (`managed-usage-stats.ts`):**
  - `bucketOutputSpeedWindow` prefers v2 `totalOutputSpeedTokens` / `totalOutputSpeedDurationMs` directly (even when `samplesTruncated: true`), preserving the v1 heuristic fallback for legacy v1 snapshots.
  - `bucketGenerationMetrics` forwards `totalTimedGenerationMs` as `totalTimedGenerationDurationMs`.
  - `managedDiagnosticStatsToUsageSnapshot` and `managedDiagnosticStatsToPanelSnapshot` surface validated `stats.promptCount` (including on zero-request and missing-usage envelopes).

## 4. Verification & Acceptance Criteria

- Shared v1 & v2 JSON contract fixtures (`managed-model-statistics-v{1,2}.fixtures.json`) pass identically in Core (`managed-model-statistics.test.ts`) and Java (`ManagedModelDiagnosticsTest`).
- Core unit tests verify exact v2 accumulation, v1->v2 sample rebuild and truncated carry-over (including zero-output buckets), and strict closed-object validation.
- Java tests verify v1->v2 monotonic upgrade, v2->v1 rejection, `history_maintenance` `schemaVersion: 3` snapshot projection, `countSessionTurns` tenant/session isolation, subtree v2/mixed-v1 rollup, and `OpenApiContract` conformance.
- Web Shell unit tests verify v2 effective output speed on truncated sessions, v1 fallback, and `promptCount` propagation across Composer and Usage & Time snapshots.
