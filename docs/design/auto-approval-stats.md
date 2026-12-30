# AUTO approval statistics

[English](auto-approval-stats.md) | [简体中文](auto-approval-stats.zh-CN.md)

## Problem and current state

S1 defines `AutoApprovalSnapshot` with a stable review `id`, applied `source` and `result`, total `durationMs`, and classifier `stages` containing model/status/timing and optional token counts. The snapshot is transported as lifecycle metadata, but core has no session-scoped query that counts AUTO approval cost, latency, or outcomes. Existing model telemetry is not an appropriate input: classifier side queries can be attributed to an owning tool for timing, while ordinary conversation model requests must not be counted as AUTO approval work. Existing token ledgers also normalize missing usage to zero, which conflicts with S1's unknown-token semantics.

S5 is intentionally limited to a core telemetry aggregation API. The current slice does not change scheduler, classifier, `autoMode`, SDK, CLI, Web Shell, network reporting, transcript schemas, or usage dashboard presentation. Because `AutoApprovalSnapshot` does not carry session or tool-call identity, callers must provide that ownership explicitly when recording a snapshot.

## Goals

- Provide a session-scoped, queryable in-memory aggregate for AUTO approval reviews.
- Count each review once by `(sessionId, toolCallId, snapshot.id)` and replace older frames with the newest snapshot.
- Report approval cost and latency without mixing ordinary main-model or subagent requests into AUTO statistics.
- Keep missing token values absent, while preserving real zero values.
- Handle fast-path/no-model, classifier `fast`/`thinking`/`main`, `blocked`, `fallback`, `cancelled`, `unavailable`, incomplete `reviewing` frames, out-of-order records, duplicate frames, and cross-session isolation.

## Scope boundaries

Included:

- A new telemetry-owned aggregate and record type under `packages/core/src/telemetry/**`.
- Session-owned state and query methods on the existing `UiTelemetryService`, following its current session/live/reset/replay boundaries where applicable.
- Core tests for aggregation and service lifecycle behavior.
- This bilingual design and the S5 test plan.

Excluded:

- Changes under `packages/core/src/permissions/**`, including scheduler/classifier/`autoMode` wiring.
- Changes to SDK, CLI, Web Shell, ACP transport, transcript persistence, network telemetry, usage dashboard UI, or public usage-history record schema.
- Parameter, user input, reasoning, raw model error, or classifier prose storage.
- Imputing missing tokens as zero or deriving AUTO statistics from generic API events.

## Proposed solution

### Record boundary

Add a telemetry recording method that accepts only:

- `sessionId`
- `toolCallId`
- `snapshot: AutoApprovalSnapshot`

The session ID selects the session-owned store; the stored record retains the tool-call ID and snapshot. The recorder rejects empty ownership identifiers and invalid snapshot identity/metric values. The snapshot is copied into aggregate state so later mutation by a caller cannot change recorded statistics. No request payload, model response text, error object, tool arguments, or user input is accepted or retained.

### Deduplication and replacement

`UiTelemetryService` owns a map per session keyed by `toolCallId` and then review `id`. Recording a snapshot replaces the existing entry for that key, except that a terminal snapshot is never rolled back to a later `reviewing` frame because lifecycle frames can arrive late. Aggregation is calculated from the current entries, so `reviewing` frames are visible but do not add a second review when a terminal snapshot arrives. A repeated snapshot is a no-op from the aggregate's perspective. A review with the same tool-call and review ID in another session is independent.

### Aggregate shape

The query returns a defensive session snapshot with:

- `reviewCount`
- `fastPathCount` for both `fast-path:shell` and `fast-path:non-shell`
- `noModelCount` for fast-path and policy/allow-rule reviews with no stages
- `classifierStageCounts` for `fast`, `thinking`, and `main`, counting stages present in the latest snapshot
- result counters for `blocked`, `fallback`, `cancelled`, and `unavailable`
- `totalDurationMs`, summing only present valid review durations
- optional token totals for input/output/total, summing only snapshots that provide each field; a missing value does not add zero and an aggregate field remains absent when no snapshot provides it
- `incompleteCount` for reviews that are still `reviewing` or contain a running stage

The aggregate includes no per-review raw snapshot list and no error or prompt content. Stage status `unavailable` contributes to the unavailable counter; a snapshot result of `fallback` contributes to fallback, while other result/source values remain queryable through the bounded counters without inventing additional categories.

### Session lifecycle

`getAutoApprovalStatsForSession(sessionId)` reads only that session. `resetSession`, `removeSession`, `reset`, and replay rollback restore the corresponding AUTO state with the existing `UiTelemetryService` lifecycle. The aggregate is in-memory only for this slice; no new network reporter or disk schema is introduced. A future slice may connect lifecycle publishers to the recorder and add persistence once the call-site ownership contract is approved.

## Design decisions and rationale

- **Extend `UiTelemetryService` instead of generic model metrics.** It already owns session buckets, live/replayed boundaries, reset, and replay rollback. Keeping Auto approval in a separate field prevents classifier usage from inflating ordinary model counters.
- **Require explicit session and tool-call ownership.** S1 snapshots intentionally contain no session or tool identifiers. Inferring them from prompt IDs or global state would misattribute cross-session and concurrent calls.
- **The latest usable snapshot wins, with terminal-state protection.** Lifecycle frames are progress updates, not independent approvals. Replacing by stable review identity avoids double-counting duration and tokens, while a terminal result cannot be rolled back by a late `reviewing` frame.
- **Optional token totals remain optional.** A real zero is retained; an unknown field is omitted from the aggregate rather than converted to zero.
- **No persistence in S5.** Existing usage records do not have review identity and their model token normalization loses unknown-vs-zero. Adding a second durable schema without a producer and replay contract would be misleading.

## Files affected

- `packages/core/src/telemetry/auto-approval-stats.ts` — record validation and aggregate calculation.
- `packages/core/src/telemetry/uiTelemetry.ts` — session-owned storage, query, reset/replay lifecycle integration.
- `packages/core/src/telemetry/index.ts` — core telemetry exports.
- `packages/core/src/telemetry/auto-approval-stats.test.ts` — focused aggregation tests.
- `packages/core/src/telemetry/uiTelemetry.test.ts` — session/reset/replay tests if needed.
- `docs/design/auto-approval-stats.md`
- `docs/design/auto-approval-stats.zh-CN.md`
- `.qwen/e2e-tests/auto-approval-stats.md`

- `unavailableCount` counts snapshots with an `unavailable` stage or a `classifier_unavailable` / `consecutive_unavailable` reason code (including S4 circuit-breaker skips without a stage).
- During integration, `CoreToolScheduler` (via `AutoApprovalReviews`) and ACP `Session.runTool` forward published AUTO snapshots to `uiTelemetryService.recordAutoApproval(sessionId, callId, snapshot)`.

## Constraints and risks

- In-memory state is bounded by the number of retained review identities in a live service. This slice does not add unrequested disk compaction or historical backfill.
- The aggregate deliberately does not claim execution success for an `approved` review; tool execution status is outside the snapshot contract.
- Unknown token fields can make the aggregate's individual token totals incomparable with ordinary usage totals; this is intentional and documented.

## Validation plan

- Run focused Vitest tests for the new aggregator and `uiTelemetry` lifecycle tests from `packages/core`.
- Run Prettier, core typecheck, and the repository-required build/typecheck checks.
- Verify the test plan's baseline commands with the global `qwen` binary; no user-visible E2E path is expected because S5 has no CLI/UI wiring.
- Inspect the full diff twice after implementation, checking that only the requested core telemetry/services, core tests, and design/test-plan files changed.

## Acceptance criteria

- A session query reports the expected counts and duration for fast-path/no-model, classifier fast/thinking/main, blocked, fallback, cancelled, and unavailable cases.
- Duplicate and out-of-order frames for one review do not double-count; the newest snapshot supplies duration, stage presence, result, and tokens.
- Two sessions with the same tool-call/review IDs remain isolated.
- Reviewing/running frames are represented as incomplete and later terminal frames replace them.
- Missing tokens remain missing; explicit zero tokens remain zero.
- Generic API/model telemetry is unchanged and never contributes to AUTO approval stats.
- The focused core tests, typecheck, formatting, and build pass; no network reporting or UI is added.

## Open questions

- A follow-up integration slice must decide which existing AUTO publisher(s) call the recorder and how ACP Session's independent review path supplies `sessionId` and `toolCallId`.
- Persistence and historical dashboard presentation should be designed only after the producer and replay contract are defined.
