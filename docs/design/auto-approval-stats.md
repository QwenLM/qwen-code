# AUTO approval statistics

[English](auto-approval-stats.md) | [简体中文](auto-approval-stats.zh-CN.md)

## Problem and current state

S1 defines `AutoApprovalSnapshot` with a stable review `id`, applied `source` and `result`, total `durationMs`, and classifier `stages` containing model/status/timing and optional token counts. S5 aggregates these lifecycle snapshots by session to measure AUTO approval cost, latency, and outcomes. Existing model telemetry is not an appropriate input: classifier side queries can be attributed to an owning tool for timing, while ordinary conversation model requests must not be counted as AUTO approval work. Existing token ledgers also normalize missing usage to zero, which conflicts with S1's unknown-token semantics.

`CoreToolScheduler` (via `AutoApprovalReviews`) and ACP `Session.runTool` forward published AUTO snapshots to `uiTelemetryService.recordAutoApproval(sessionId, callId, snapshot)` when a session ID is available. The aggregate is available through the core telemetry API, not displayed by `/stats`. Because `AutoApprovalSnapshot` does not carry session or tool-call identity, callers must provide that ownership explicitly when recording a snapshot.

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

- Changes to classifier or `autoMode` decision logic.
- Changes to SDK, CLI presentation, Web Shell, ACP transport, transcript persistence, network telemetry, usage dashboard UI, or public usage-history record schema.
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
- `noModelCount` for every review whose latest snapshot has an empty `stages` array, regardless of source or result
- `unavailableCount` for reviews with an `unavailable` stage or a `classifier_unavailable` / `consecutive_unavailable` reason code. A circuit-breaker skip with no stages counts toward both `unavailableCount` and `noModelCount`.
- `classifierStageCounts` for `fast`, `thinking`, and `main`, counting stages present in the latest snapshot
- result counters for `approved`, `reviewing`, `blocked`, `fallback`, and `cancelled`
- `totalDurationMs`, summing only present valid review durations
- optional token totals for input/output/total, summing only snapshots that provide each field; a missing value does not add zero and an aggregate field remains absent when no snapshot provides it
- `incompleteCount` for reviews that are still `reviewing` or contain a running stage

The aggregate includes no per-review raw snapshot list and no error or prompt content. Stage status `unavailable` contributes to the unavailable counter; a snapshot result of `fallback` contributes to fallback, while other result/source values remain queryable through the bounded counters without inventing additional categories.

### Session lifecycle

`getAutoApprovalStatsForSession(sessionId)` reads only that session. `resetSession`, `removeSession`, `reset`, and replay rollback restore the corresponding AUTO state with the existing `UiTelemetryService` lifecycle. The aggregate is in-memory only for this slice; no new network reporter or disk schema is introduced.

## Design decisions and rationale

- **Extend `UiTelemetryService` instead of generic model metrics.** It already owns session buckets, live/replayed boundaries, reset, and replay rollback. Keeping Auto approval in a separate field prevents classifier usage from inflating ordinary model counters.
- **Require explicit session and tool-call ownership.** S1 snapshots intentionally contain no session or tool identifiers. Inferring them from prompt IDs or global state would misattribute cross-session and concurrent calls.
- **The latest usable snapshot wins, with terminal-state protection.** Lifecycle frames are progress updates, not independent approvals. Replacing by stable review identity avoids double-counting duration and tokens, while a terminal result cannot be rolled back by a late `reviewing` frame.
- **Optional token totals remain optional.** A real zero is retained; an unknown field is omitted from the aggregate rather than converted to zero.
- **No persistent aggregate.** Transcript snapshots may be available for display, but S5 does not rebuild statistics from transcripts or usage history after restart. Usage records lack review identity and normalize unknown token counts to zero.

## Files affected

- `packages/core/src/telemetry/auto-approval-stats.ts` — record validation and aggregate calculation.
- `packages/core/src/telemetry/uiTelemetry.ts` — session-owned storage, query, reset/replay lifecycle integration.
- `packages/core/src/telemetry/index.ts` — core telemetry exports.
- `packages/core/src/telemetry/auto-approval-stats.test.ts` — focused aggregation tests.
- `packages/core/src/core/coreToolScheduler.ts` — supplies the active session ID, falling back to config.
- `packages/core/src/core/openaiContentGenerator/converter.ts` — preserves absent OpenAI token fields as absent instead of defaulting them to zero (the only generic usage-reporting change).
- `packages/core/src/core/baseLlmClient.ts` and `packages/core/src/utils/sideQuery.ts` — forward side-query response model/usage to the review callback; generic usage reporting is unchanged.
- `packages/core/src/permissions/auto-approval.ts` — `AutoApprovalReviews` captures ownership at review creation and passes it to `onSnapshot(request, snapshot, sessionId)`.
- `packages/core/src/permissions/auto-approval.test.ts` — pins that every frame of a review is attributed to the session captured at review start.
- `packages/core/src/core/coreToolScheduler.auto-approval.test.ts` — scheduler recording across a session switch.
- `packages/cli/src/acp-integration/session/Session.ts` — ACP captures its own session ID when creating a review.
- `packages/cli/src/acp-integration/__tests__/acp-agent-mocks.ts` and `packages/cli/src/acp-integration/session/session-todo.test.ts` — ACP telemetry mock and recording test.

## Constraints and risks

- There is no per-session cap or individual eviction. Each distinct `(toolCallId, snapshot.id)` retains one copied snapshot and its stages until `resetSession`, `removeSession` or `reset`. Updates replace that copy; long-lived sessions grow linearly with distinct reviews. Replay rollback restores the previous bucket.
- The aggregate deliberately does not claim execution success for an `approved` review; later permission gates (for example a confirmation-time mode change or one-time human check) and tool execution status are outside the snapshot contract.
- Unknown token fields can make the aggregate's individual token totals incomparable with ordinary usage totals; this is intentional and documented.

## Validation plan

- After `npm run build && npm run typecheck` at the root, run `npx vitest run src/telemetry/auto-approval-stats.test.ts src/telemetry/uiTelemetry.test.ts src/core/coreToolScheduler.auto-approval.test.ts src/permissions/auto-approval.test.ts` from `packages/core`. Verify that repeated frames count once in `getAutoApprovalStatsForSession(sessionId)` and resets clear the expected session.
- From `packages/cli`, run `npx vitest run src/acp-integration/session/session-todo.test.ts`. Check that ACP records the Auto review with the owning session and call IDs without sending a tool approval update.
- Inspect the full diff twice after implementation, including the scheduler and ACP recording callbacks.

## Acceptance criteria

- A session query reports the expected counts and duration for fast-path/no-model, classifier fast/thinking/main, blocked, fallback, cancelled, and unavailable cases.
- Duplicate and out-of-order frames for one review do not double-count; the newest snapshot supplies duration, stage presence, result, and tokens.
- Two sessions with the same tool-call/review IDs remain isolated.
- Reviewing/running frames are represented as incomplete and later terminal frames replace them.
- Missing tokens remain missing; explicit zero tokens remain zero.
- Generic API/model telemetry never contributes to AUTO approval stats. Generic usage reporting changes only in preserving absent OpenAI token fields as absent instead of defaulting them to zero (explicit zeros and placeholder zeros alongside a nonzero total keep their existing semantics).
- The focused core tests, typecheck, formatting, and build pass; no network reporting or UI is added.

## Open questions

- What persistence and replay contract would support historical dashboard presentation?
