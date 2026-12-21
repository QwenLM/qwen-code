# Managed Agent Per-Request & Per-Turn Telemetry Parity (P0)

[English](2026-12-18-managed-per-request-telemetry-parity.md) | [简体中文](2026-12-18-managed-per-request-telemetry-parity.zh-CN.md)

**Status:** Slices P0-1 and P0-2 implemented; Slices P0-3 and P0-4 planned follow-ups.
**Date:** 2026-12-18
**Baseline:** `origin/main` (`7a8e0dcaea63`)

## 1. Problem Statement

Web Shell reuses shared observability panels (`TokenUsagePanel`, `TrajectoryPanel`, `ComposerUsageStats`, `StreamingStatus`, `TurnExecution`, `ContextCompressionFeedback`) for both Legacy Daemon sessions and Managed Agent sessions. Today, Managed sessions degrade across multiple session-display telemetry surfaces because of three underlying gaps:

1. **Bounded 20-sample model telemetry ceiling without per-request tokens.** `ManagedModelDiagnostics` stores only a rolling `recent[]` array capped at 20 samples inside the 40 KiB `hosted_session_statistics` snapshot, and each sample omits `inputTokens`, `cachedTokens`, `thoughtsTokens`, `totalTokens`, `startedAt`, `firstVisibleOffsetMs`, `model`, `turnId`, and `attemptId`. Longer sessions lose per-request rows, Trajectory P4 token/context trends and `growth` insights cannot compute, and `failures.recent` shares the same 20-entry cap with only four coarse buckets (`http`, `transport`, `timeout`, `other`).
2. **Missing full-window output speed accumulators, user turn count, and usage history.** `ManagedModelMetricBucket.timing` lacks `totalTimedGenerationMs`, `totalOutputSpeedTokens`, and `totalOutputSpeedDurationMs` (causing fallback to generation-only `legacySpeed` whenever `ttftCount !== generationCount` or samples truncate). `session-stats/query` also lacks authoritative `promptCount` (from `ma_turn`) and `usageHistory` (minute and turn aggregates).
3. **In-chat turn metrics, live retry status, and compaction before/after tokens.** Chat turns lack per-turn usage rollups, live streaming status lacks elapsed/token/speed and transient backoff retry countdowns, and settled context compression operations omit `originalTokenCount` and `newTokenCount` even though the hosted harness already writes `candidate.info` into `summaryRef`.

## 2. Goals & Non-Goals

### Goals

- Achieve full Daemon parity for Managed session per-request and per-turn model telemetry without introducing SQL schema migrations or Flyway version collisions.
- Preserve strict backward compatibility with persisted `statistics.version = 1` resources and existing v1 contract fixtures.
- Expose a tenant- and actor-authorized paginated read surface for durable per-request model attempts (`hosted_model_attempts`) plus additive Daemon-aligned fields on `session-stats/query`.
- Keep changes decomposed into four independently reviewable vertical slices (`P0-1` through `P0-4`) with minimal merge overlap against in-flight PRs (`#21243`, `#21285`, `#21194`, `#21196`, `#21282`).

### Non-Goals

- Changing `V1__managed_schema.sql` or adding a Flyway migration.
- Cross-session / workspace-wide Usage Dashboard (`GET /usage/dashboard`) aggregation (tracked in P2).
- Sidebar summary expansion (`ManagedAgentSessionSummary`), Context Usage `freeSpace`/`autocompactBuffer`, tool approval `decisions`, or subagent nested trajectory trees (tracked in P1).

## 3. Slice Breakdown & Status

| Slice    | Scope                                                                                                                                                                                                                                                                                                                                     | Status                         |
| :------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------- |
| **P0-1** | Per-request model telemetry persistence (`hosted_model_attempts`), `statistics.version = 2` output-speed accumulators & enriched samples, `session-model-attempts/query` paginated endpoint, and additive `session-stats/query` fields (`promptCount`, `recentSamples` <= 200, `recentFailures` <= 50, `failuresByKind`, `usageHistory`). | **Implemented in this change** |
| **P0-2** | Web Shell Trajectory P4 wiring (full paginated attempts -> token/context trends, `mostTokens`, `growth` insights) + Usage & Time `UsageHistory` / `promptCount` / full output speed / 200-sample trends.                                                                                                                                  | **Implemented in this change** |
| **P0-3** | In-chat `TurnExecution` per-turn usage, `active_turn_started_at`, `user_shell.durationMs`, `StreamingStatus` reuse, and ephemeral `model_retry_status` SSE broadcast via `EventTransport`.                                                                                                                                                | Planned follow-up              |
| **P0-4** | Context compression `original_token_count` / `new_token_count` / `original_token_count_is_estimated` surfaced from existing `summaryRef` (`candidate.info`) + trajectory compression inflection marker.                                                                                                                                   | Planned follow-up              |

## 4. Detailed Design (Slices P0-1 & P0-2)

### 4.1 Zero-Migration Persistence Model

`ma_session_record` already supports typed domain projections (`record_kind = 'DOMAIN'`) with unique key `(tenant_id, session_id, domain, record_id)`, keyset pagination index `idx_ma_record_session_delivery (tenant_id, session_id, domain, delivery_state, gmt_create, record_id)`, `turn_id VARBINARY(512)`, and resource GC tracking via `ma_resource_ref`.

- **New domain:** `hosted_model_attempts` (`ManagedModelDiagnostics.ATTEMPTS_DOMAIN`)
- **Projection resource kind:** `managed-model-attempt-projection` (`ManagedModelDiagnostics.ATTEMPT_PROJECTION_KIND`, `schema_version = 1`, `storage_kind = 'MYSQL_INLINE'`, max 64 KiB; typical row ~350 bytes)
- **Record key:** `record_id = executionId` (canonical lowercase UUID from `ModelInvocationObservation`)
- **Ordering key:** `gmt_create = at` (observation completion epoch ms), tie-breaker `record_id`
- **Turn filter column:** `turn_id` stores raw UTF-8 bytes of `turnId` when present, `NULL` otherwise.

Every time `ManagedModelDiagnosticProjection.projectModelStatistics(...)` commits under the Session head fence, it always updates the O(1) `statistics.version = 2` aggregate snapshot row; when `qwen.managed-agent.diagnostics.persist-model-attempts` is enabled (defaults to `false` on standard server deployments and `true` for `managed-local`), `ManagedModelAttemptProjection` projects any new `executionId` entries from `statistics.recent[]`:

1. Batch-checks already stored IDs in a single `SELECT record_id FROM ma_session_record WHERE record_kind = 'DOMAIN' AND tenant_id = ? AND session_id = ? AND domain = 'hosted_model_attempts' AND record_id IN (...)` query.
2. For each absent `executionId`, writes a canonical immutable JSON body into `ma_resource` (skipping read-back on the normal insert path and verifying contents only on `DuplicateKeyException`), then batch-inserts the new `ma_session_record` and `ma_resource_ref` rows without redundant ref deletes.
3. Enforces a per-session rolling retention cap of **1,000** rows (`DEFAULT_MAX_ATTEMPTS_PER_SESSION = 1,000`): normal sessions within the cap run zero extra count queries; once `totals.requests.total` exceeds the cap, the oldest `hosted_model_attempts` rows, their `SESSION_RECORD` refs, and any unreferenced `managed-model-attempt-projection` resources are evicted atomically inside the commit transaction.
4. Handles both `statistics.version = 1` (resolving model name from `models[]` and leaving absent token/turn fields `null`) and `statistics.version = 2` (persisting all 21 fields). Because `recent[]` slides across commits and inserts are keyed by `executionId`, projection is idempotent across retries and restarts.

### 4.2 Backward-Compatible `statistics.version = 2` Contract

Existing resource kinds (`managed-hosted-model-usage-v2`, `managed-hook-model-usage-v2`, `managed-session-model-stats`) remain unchanged so recovery, retention, and archival allowlists remain untouched.

- `statistics.version = 1` remains strictly validated under its existing closed keyset (5 `timing` keys, 12 `sample` keys). Existing `managed-model-statistics-v1.fixtures.json` remains valid without modification.
- `statistics.version = 2` extends two closed objects:
  - **`timing` (8 keys):** adds `totalTimedGenerationMs`, `totalOutputSpeedTokens`, `totalOutputSpeedDurationMs`, accumulated using the same semantics as `packages/core/src/telemetry/uiTelemetry.ts`:
    - When `ttftMs` is defined: increment `ttftCount` and `totalTtftMs`.
    - When both `ttftMs` and `generationMs` are defined: add `generationMs` to `totalTimedGenerationMs`; if billable `output > 0`, add `output` to `totalOutputSpeedTokens` and `ttftMs + generationMs` to `totalOutputSpeedDurationMs`.
  - **`recent[]` sample (21 keys):** keeps all 12 v1 fields and adds `startedAt` (non-negative safe int), `model` (nullable bounded string <= 128 UTF-8 bytes), `turnId` (nullable string <= 512 bytes), `attemptId` (nullable string <= 512 bytes), `firstVisibleOffsetMs` (nullable counter), `inputTokens`, `cachedTokens`, `thoughtsTokens`, `totalTokens` (all nullable counters).
- **Monotonic upgrade:** When `ManagedSessionDiagnostics` restores a v1 snapshot and records new observations or publishes, it upgrades in memory to v2 (rebuilding the 3 new timing accumulators from the retained v1 samples or, failing that, from the v1 sums, with `0` where the bucket has neither, and backfilling v1 sample defaults). Java enforces `statistics.version >= previous.version` (allowing v1 -> v2, rejecting v2 -> v1 downgrades) and monotonic counter growth on all shared fields.
- **Subtree rollup (`ManagedSessionUsageRollup`):** When rolling up a parent + children, the rollup emits `version = 2` with summed v2 timing fields only if all observed snapshots in the rollup are `version = 2`; mixed v1/v2 subtrees strip v2-only timing fields and emit `version = 1` so output speed denominators are never partially undercounted.
- **Turn identity is the public Turn id on every read surface.** Observations are recorded with the Harness prompt id (`ma_turn.prompt_id`), because that is the only turn identity the Harness knows. The read side translates it through `ma_turn` before anything leaves the service: `context.turnId`, `recentSamples`, `recentFailures`, `statistics.recent[]` and attempt pages carry the public Turn id (the id transcript, Tasks and Turn admission use); a prompt that is not a public Turn of the Session (for example a wake-reconcile prompt) reads as `null` (`context.turnId` is non-nullable and keeps the stored id in that case); the `turn_id` filter takes the public id and an unknown id yields an empty page. Subtree rollups null `turnId`/`attemptId`, because those identities are only meaningful inside their own Session.
- **Core observation propagation:**
  - `ModelInvocationObservation` adds optional `startedAt?: number` and `firstVisibleOffsetMs?: number`, populated by `LoggingContentGenerator` (`firstVisibleAt - startTime`).
  - `ManagedSessionDiagnostics.run(source, operation, scope)` and `ManagedHookActivationController` stamp `turnId` and `attemptId` via async-local / attempt-scoped context.

### 4.3 Read APIs & OpenAPI Contract

#### New Paginated Endpoint: Per-Request Model Attempts

- **Public route:** `GET /v1/agents/sessions/{sessionId}/model-attempts` (`turn_id`, `source`, `cursor`, `limit`)
- **Web Shell route:** `POST /api/agent/web-shell/v1/session-model-attempts/query` (`{ sessionId, turnId?, source?, cursor?, limit? }`)
- **Authorization:** `RuleClass.READER_ACTOR` (`Capability.SESSION_MODEL_ATTEMPTS`). Calls `sessions.requireReadableSession(tenantId, actorId, sessionId)` before any database read. Response carries `Cache-Control: private, no-store`.
- **Bounds & cursor:** `limit` in `[1, 200]` (default `50`); `source` in `main | hook | compression`; `turnId` max 128 chars; cursor is an opaque Base64URL string bound via SHA-256 subject digest to `(tenantId, actorId, sessionId, turnId, source)` plus snapshot `upperSequence`, `lastAt`, and `lastExecutionId` (matching `ManagedSessionActivityService`). Page reads enforce a 1 MiB byte budget and scan cap of 512 rows per call, signaling `partial` + `page_budget_exhausted` if hit.

- **Deployment switch & capability gate:** `qwen.managed-agent.diagnostics.persist-model-attempts` (`QWEN_MANAGED_AGENT_DIAGNOSTICS_PERSIST_MODEL_ATTEMPTS`) defaults to `false` on standard multi-tenant servers and `true` on `managed-local`. `WebShellSessionCapabilities.modelAttempts` is present and `true` only when the switch is enabled, the Session is visible, and it is bound to a Workspace. When disabled, `session-model-attempts/query` returns `availability: "unsupported"` with zero attempt-table scans, and Web Shell skips both `listModelAttempts` and `includeHistory=true` requests.

#### Additive Fields on `GET /v1/agents/sessions/{sessionId}/stats` & `POST /api/agent/web-shell/v1/session-stats/query`

`GET /v1/agents/sessions/{sessionId}/stats` accepts `include_history` (boolean, default `false`), and `POST /api/agent/web-shell/v1/session-stats/query` (`WebShellModelStatsRequest`) accepts optional `includeHistory` (boolean, default `false`). Lightweight callers (`ComposerUsageStats`, `ManagedInvocationTree`, Session Diagnostics dialog, Trajectory) omit `includeHistory` and receive only the O(1) `statistics` snapshot plus `promptCount` without scanning attempt history. Only `ManagedUsageTab` (when `capabilities.modelAttempts === true`) requests `includeHistory: true` to populate the optional history fields below (skipped server-side when `persist-model-attempts` is disabled):

- `promptCount`: authoritative user turn count (`COUNT(*) FROM ma_turn WHERE tenant_id = ? AND session_id = ?`).
- `recentSamples`: up to **200** latest persisted attempts (chronological ascending), projected from `hosted_model_attempts` (with `recentSamplesTruncated: boolean`).
- `recentFailures`: independent list of up to **50** latest failed attempts (`outcome != 'success'`, chronological ascending) carrying `executionId`, `at`, `source`, `model`, `modelKey`, `turnId`, `outcome`, `failureKind`, `statusCode`, `kind` (e.g. `http_429`, `timeout`, `transport`, `other`).
- `failuresByKind`: map of fine-grained failure kind -> count computed across the bounded attempt window.
- `usageHistory`: `{ truncated, minutes[], turns[] }` computed from up to **500** latest persisted attempts, latest `ma_turn` rows (indexed via `idx_ma_turn_session_created`), and settled `history_maintenance` compaction records:
  - `minutes[]` (up to 60 minute buckets, chronological): `startMs`, `requests`, `errors`, `durationMs`, `cacheInput`, `cached`, `contextTokens`, `retry`, `compression`, `modelChange`.
  - `turns[]` (chronological): `turnId`, `startMs`, `requests`, `errors`, `slowestMs`.

### 4.4 Web Shell Wiring (Slice P0-2)

- **Provider & Client (`java-managed-agent-client.ts`, `managed-agent-provider.ts`, `java-managed-agent-provider.ts`):** Exposes `diagnostics.listModelAttempts(sessionId, { clientId, turnId?, source?, cursor?, limit?, signal? })` backed by `POST /api/agent/web-shell/v1/session-model-attempts/query`, guarded by `requireDiagnosticSnapshot` (`schemaVersion === 1` and matching `sessionId`).
- **Usage & Time + Composer (`managed-usage-stats.ts`):**
  - Directly consumes v2 full-window output speed accumulators (`totalTimedGenerationMs`, `totalOutputSpeedTokens`, `totalOutputSpeedDurationMs`) even on truncated long sessions, falling back to v1 sample / aligned-bucket heuristics only for legacy v1 snapshots.
  - Carries authoritative `stats.promptCount` into both `ComposerUsageStats` and `TokenUsagePanel`.
  - Prefers `stats.recentSamples` (up to 200 samples) and `stats.recentSamplesTruncated` over the 20-entry `statistics.recent` tail.
  - Projects `stats.recentFailures` (independent 50-entry tail) and refines coarse `http` counts into exact HTTP status codes (`429`, `503`, ...) whenever the fine-grained window accounts for all recorded HTTP failures for that bucket; never drops unwindowed session totals.
  - Maps `stats.usageHistory` onto `SessionUsagePanelSnapshot.usageHistory` for `UsageHistory`.
- **Trajectory P4 (`managed-trajectory-stats.ts`, `managed-trajectory.ts`):**
  - Concurrently walks `diagnostics.listModelAttempts` (`source: 'main'`, `limit: 200`, up to 5 pages = 1,000 requests), degrading cleanly to `stats.recentSamples` and `statistics.recent` on older servers or unprojected sessions.
  - Emits per-request timing frames (`startedAt`, `model`, `ttftMs`, `firstVisibleOffsetMs`, `promptId: turnId`) and paired `_meta.usage` frames (with exact `usageMissing` markers when one side is null) anchored first within the matching `turnId` and then by timestamp, unlocking Trajectory P4 token trends, context curves, `mostTokens`, and `growth` insights.

## 5. Constraints & Risks

- **Sessions that began under v1:** when a restored v1 snapshot is upgraded, each bucket whose requests are all still retained as samples (at most 20 in total) gets its three output-speed accumulators rebuilt exactly from those samples, the way recording them would have. A bucket that has outgrown the sample window carries over its v1 generation-window sums (requests with a generation window of at least 100 ms): the generation time always, the output-speed sums when those requests produced output, crediting each such request the bucket's average time to first token (exact when every timed request had a generation window, an estimate otherwise, because v1 never summed short replies or successes without output usage). A bucket with neither samples nor such sums starts at `0`. All other counters keep their full history.
- **`JdbcManagedExtensionRecordStore` ratchet:** Currently pinned at `2142 / 2142` lines in `class-size-ratchet.properties`. New persistence code MUST live in dedicated small classes (`ManagedModelAttemptProjection`, `JdbcManagedModelAttemptStore`) without increasing `JdbcManagedExtensionRecordStore`.
- **Snapshot size ceiling:** `statistics` remains capped at 40 KiB and `envelope` at 64 KiB. Twenty v2 samples add ~7 KiB total; `boundManagedModelStatistics` continues trimming oldest `recent` samples first if needed, while durable `hosted_model_attempts` retains every already-committed attempt.
- **Legacy sessions without projected attempts:** Sessions written before P0-1 have no rows in `hosted_model_attempts` until their next statistics commit. `session-model-attempts/query` returns `availability: "not_recorded"` (or `"unsupported"` for unbound sessions) with an empty `items[]`, and `session-stats/query` falls back cleanly without synthesizing missing tokens.
- **No cross-session / unbounded scans:** `session-stats/query` caps attempt lookback at 500 rows (`usageHistory.truncated = true` when exceeded), bounding per-request latency and memory on both H2 and MySQL.

## 6. Validation Plan & Acceptance Criteria

1. **Core unit & shared fixture tests:**
   - `model-observation.test.ts` verifies `startedAt` and `firstVisibleOffsetMs`.
   - `managed-model-statistics.test.ts` and `managed-session-diagnostics.test.ts` verify both `managed-model-statistics-v1.fixtures.json` (unchanged) and new `managed-model-statistics-v2.fixtures.json`, v1 -> v2 upgrade, output-speed accumulator math matching `uiTelemetry.ts`, and `turnId`/`attemptId` propagation.
2. **Java verification:**
   - `ManagedModelDiagnosticsTest` validates both v1 and v2 shared fixtures.
   - `ManagedModelAttemptProjectionTest` verifies idempotent projection, batch deduplication, batched resource reads, v1 -> v2 upgrade (including v1 model-name resolution), v2 -> v1 rejection, >20 attempts retained and paginated cleanly, `turnId` & `source` filters, and keyset-paged compaction timestamp lookup; `ManagedModelHistoryAggregatorTest` verifies truncation caps, failure-kind classification, turn merge, and minute markers.
   - `ManagedSessionDiagnosticsServiceTest` validates `ManagedDiagnosticStats` and `ManagedDiagnosticModelAttemptsPage` against `OpenApiContract`, auth-before-read, `promptCount`, `recentSamples`, `recentFailures`, `failuresByKind`, and `usageHistory`.
   - `SurfaceRegistryGateTest`, `SurfaceAdmissionAcceptanceTest`, `OpenApiContractTest`, `ModuleArchitectureTest`, `ClassSizeRatchetTest`, and dual Checkstyle (`checkstyle:check`, `checkstyle:check@runtime-broker-checkstyle`) all pass.
   - MySQL integration test verifies `hosted_model_attempts` pagination and `ma_turn` queries against real MySQL with `READ-COMMITTED`.
3. **Web Shell contract generation:**
   - `npm run generate:managed-agent-api --workspace=@qwen-code/web-shell` produces clean regenerated TypeScript definitions and `managed-agent-api.test.ts` passes.
   - `npm run build && npm run typecheck` succeeds cleanly.
