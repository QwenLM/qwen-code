# Turn Critical-Path Timing and Milestones

[English](turn-critical-path-timing.md) | [简体中文](turn-critical-path-timing.zh-CN.md)

Status: **S1–S4 implemented** (`turn-critical-path.ts`, `turn-timing-tracker.ts`, `turn-timing-tool-hooks.ts`, `retry-wait.ts`, `llm-chat.ts`, `turn.ts`, `coreToolScheduler.ts`, `client.ts`, `sdk.ts`, `Session.ts`, `nonInteractiveCli.ts`, `use-llm-stream.ts`, and `live-session.ts`); **S5** OTel/Daemon exposure and **S6** optional single-session persistence/stats extensions are planned follow-on slices.

## 1. Problem statement and current state

When a user prompt takes tens of seconds across multiple model rounds, retries, auto-compaction, automated permission review, human confirmation, and concurrent tool batches, Qwen Code's existing instrumentation cannot cleanly answer **which bottleneck actually lay on the turn's wall-clock critical path**:

1. **OTel interaction and tool spans (`packages/core/src/telemetry/session-tracing.ts`)** already map logical turn boundaries across TUI, Headless, ACP, and Hosted Harness (`startInteractionSpan`, `endInteractionSpan`, `withInteractionSpan`, `startToolBlockedOnUserSpan`), but short-circuit when the OTel SDK is not initialized (`if (!isTelemetrySdkInitialized()) return`), use wall-clock `Date.now()`, do not separate `compaction` / `retryBackoff` / `autoReview`, and are not wired to `startToolBlockedOnUserSpan` in ACP `Session.ts`.
2. **ACP `UsageHistory` (`packages/core/src/telemetry/usage-history.ts` → `acpAgent.ts` → Web Shell `UsageTimeline.tsx`)** records up to 200 raw overlapping `model` / `tool` / `agent` / `wait` spans using `Date.now()` for ACP sessions only. It counts retries and compressions per minute rather than as turn intervals, omits `autoReview`, mixes approval wait into `tool` duration from `logToolCall`, and does not compute an exclusive critical-path breakdown or aggregate into daemon-level metrics.
3. **Per-request and per-tool telemetry (`loggingContentGenerator.ts`, `tool-duration.ts`, `tool-lifecycle.ts`)** tracks single-call latency and nested API overlap per tool call, so summing concurrent tools double-counts wall-clock time; classifier side-queries are subtracted from tool duration without being attributed as `autoReview`; backoff sleeps (`retry.ts`, `llm-chat.ts`) fall outside `api_response.duration_ms`.
4. **Two independent tool execution engines exist**: CLI/TUI/Headless use `CoreToolScheduler` (`packages/core/src/core/coreToolScheduler.ts`), while ACP/Daemon/Web Shell execute tools directly in `Session.runToolCallsUntracked` (`packages/cli/src/acp-integration/session/Session.ts`). Any tool-timing mechanism coupled only to `CoreToolScheduler` leaves the daemon path unmeasured.
5. **Real concurrency overlaps exist**: both engines partition batches into sequential sub-batches with bounded intra-batch concurrency, and `experimental.streamingToolDispatch` (`packages/core/src/event-bus/streaming-tool-dispatch.ts`) runs eligible read-only tools concurrently with active model `sampling`.

## 2. Goals and non-goals

### Goals

1. Provide a minimal, zero-dependency persistent critical-path kernel (`CriticalPath`) and engine-agnostic tool batch handle (`ToolBatchTiming` / `ToolCallTiming`) that attribute a turn exclusively across eight leaf categories: `sampling`, `retryBackoff`, `compaction`, `autoReview`, `userWait`, `tools`, `overhead`, and `unknown`.
2. Preserve honesty: unmeasured or unattributable turns produce an explicit `incomplete` report with bounded `IncompleteReason` codes rather than fabricating synthetic zeros.
3. Track four fixed, monotonic turn-level milestones (`ttftMs` / `firstModelOutput`, `firstVisibleTextMs`, `firstToolStartMs`, and `turnEnd`).
4. Keep runtime attribution independent of OTel SDK initialization, using a single monotonic clock (`performance.now()`) and sharing the same tool handle across `CoreToolScheduler` and ACP `Session.ts`.
5. Expose daemon-level aggregates across the ACP child→daemon boundary via `PromptResponse._meta['qwen.turnTiming']` without changing SSE `turn_complete` frames or breaking existing JSONL/telemetry schemas.

### Non-goals

- Porting Codex's external predicate/watcher registration framework (`turn-milestones::Watch<P>`) or nested Guardian sub-turn interval union (`ReviewExecution`).
- Adding new SSE event types, modifying existing `api_response` / `tool_call` / `request_lifecycle` / `tool_lifecycle` / `UsageHistory.executionSpans` semantics, or replacing `Date.now()` on existing fields.
- Adding a new feature-flag subsystem or emitting per-chunk OTel spans on the hot path.
- Including subagents, background memory extraction/dreaming, or internal `side-query:*` operations in the parent user turn's critical path.
- Building new Web Shell charts or SQLite indexes in this series.

## 3. Proposed architecture

### 3.1 Pure critical-path kernel (S1 — implemented)

Location: `packages/core/src/core/turn-critical-path.ts`.

- **Persistent chain (`CriticalPath = CriticalPathNode | null`)**: each node stores `{ prev, kind, start, end, origin, depth }` in monotonic milliseconds. Forked branches share prefix pointers with zero copying.
- **Core operations**:
  - `recordWork(path, start, end, kind, maxDepth = 4096)`: clamps `start` to `Math.max(path.end, start)`, ignores empty/reversed/non-finite intervals, and collapses chains exceeding `maxDepth` into a single `unknown` node covering `[origin, end]` (`depth: 1`) so memory stays bounded on very long turns.
  - `latestPath(a, b)`: returns the branch with the larger `end` (ties keep `a`).
  - `joinCriticalPath(path, start, end, dependency, tailKind = 'tools')`: picks `latestPath(dependency, path)` and extends `[Math.max(picked.end, start), end]` as `tailKind`; when `dependency === undefined`, records `[start, end]` as `unknown`.
  - `computeCriticalPathDurations(path, start, end)`: walks backward iteratively from the tail node, clipping each segment to `[start, end]` and assigning uncovered gaps to `overhead`. All eight leaf totals are accumulated in floating-point milliseconds and truncated once at the end (`Math.trunc`), guaranteeing `leafSum <= durationMs` and `durationMs - leafSum <= 7`.
- **Engine-agnostic tool batch handle (`ToolBatchTiming` and `ToolCallTiming`)**:
  - Each invocation starts from the batch prefix (or a custom sub-batch/streaming prefix), assigning any `[prefix.end, startedAt]` queueing gap to `prefixGapKind` (default `'tools'`).
  - Nested waits follow strict precedence **`userWait > autoReview > tools`** via idempotent bracket closers (`beginUserWait()`, `beginAutoReview()`).
  - Sequential sub-batch barriers and streaming pre-dispatch handoffs join prerequisite dependencies via `joinDependency(waitStart, waitEnd, dependency)` using `batch.snapshotLatestPath()`.
  - `markExecutionStart()` notifies `onFirstToolExecutionStart` once per batch.
  - `finish()` is idempotent and closes any unclosed brackets cleanly; `complete()` returns `{ complete: false, reasons }` whenever any call stays pending or calls `markIncomplete(reason)`.

### 3.2 Turn tracker and lifecycle wiring (S2 — implemented)

- `TurnTimingTracker` registry keyed by `promptId`, independent of `isTelemetrySdkInitialized()`, with a 30-minute TTL safety net and shutdown cleanup (`endAllTurnTimings()`).
- **Host-owned surfaces** (ACP `Session.ts:7281` / `:13405`, and optionally Hosted Harness) wrap the prompt in `withTurnTiming(promptId, fn)` alongside `withInteractionSpan`.
- **Client-owned surfaces** (`LlmClient.sendMessageStream`, `nonInteractiveCli.ts`, `use-llm-stream.ts`, `live-session.ts`) start on `startsInteraction` when no host tracker is active and finalize unconditionally before OTel's `if (!interactionOwner) return` guard.
- `runAgentLoop` never creates or finishes a turn tracker because ACP and TUI invoke it per round with `maxRounds: 1`.
- Guards exclude `isInternalPromptId(promptId)` and active subagent contexts (`subagentIdentityContext.getStore()`).

### 3.3 Model, compaction, retry, and tool instrumentation (S3–S4 — implemented)

- **`llm-chat.ts` (S3 — implemented)**: wraps both `tryCompress` calls (pre-request and reactive) in `compaction`, and wraps `makeApiCallAndProcessStream` (single funnel covering primary attempts, `MAX_TOKENS` recovery, model fallbacks, and prepared resumes) in `sampling`, skipping forked chats. Because compression side-queries reuse the main `promptId`, the outer `compaction` bracket absorbs inner model requests and ignores premature milestones so they never inflate `sampling` or trigger turn `ttftMs`. `UserPromptSubmit`, memory recall, and `Stop` hooks sit outside the brackets and naturally fall into `overhead`.
- **`turn.ts` `Turn.run` + `retry-wait.ts` (S3 — implemented)**: binds `bindRetryWaitObserver` (with nested-observer composition) around `chat.sendMessageStream` / `sendPreparedMessageStream` so `retry.ts:observedDelay` (HTTP and content retries) and `llm-chat.ts:delay` (stream retries) carve `retryBackoff` out of `sampling` (and standalone retry waits), closing synchronously on resolve, abort, or `skipDelay`. `Turn.run` latches `firstModelOutput` (`ttftMs`) on the first non-empty `Thought` / `Content` / `ToolCallPreparation` / `ToolCallRequest`, and `firstVisibleTextMs` on the first non-empty `Content`.
- **Dual tool engines (S4 — implemented)**: `turn-timing-tool-hooks.ts` provides `SchedulerTurnTimingAdapter` for `CoreToolScheduler` (keeping net additions to `coreToolScheduler.ts` small) and `AcpToolBatchTimingHelper` / `wrapToolAutoReview` / `wrapToolUserWait` for ACP `Session.runToolCallsUntracked` (`batches` + `runBounded` + `evaluateAutoMode` + `#requestPermissionQueued` + execution start). Both reuse `TurnTimingTracker.beginToolBatch()` and `ToolBatchTiming`, latch `firstToolStartMs` on real execution start, mark `code_mode_nested_concurrency` when concurrent nested Code Mode calls overlap, and mark `streaming_dispatch_unattributed` when a pre-dispatched streaming execution is claimed.

### 3.4 Exposure contracts (S5 & optional S6 — planned)

- **OTel metrics (S5)**: `qwen-code.turn.critical_path.capture` (counter by `status` / `reason`), `qwen-code.turn.critical_path.duration` (histogram), `qwen-code.turn.critical_path.component` (histogram by 8 leaf categories), and `qwen-code.turn.milestone` (histogram by milestone name).
- **Daemon metrics (S5)**: ACP child attaches bounded `_meta['qwen.turnTiming']` on `PromptResponse`. `packages/acp-bridge/src/session-control-plane.ts` (`broadcastTurnComplete`) allowlists `_meta` keys so SSE `turn_complete` frames remain byte-for-byte unchanged, while the bridge validates and forwards the summary through `telemetry.metrics?.turnTiming` into `DaemonMetricsRing` and `GET /daemon/status`.
- **Optional single-session consumers (S6)**: attach optional bounded `criticalPath` to `UsageHistory.turns[]` (`GET /session/:id/stats`) and/or optional validated `timing` to `TurnResultRecordPayload`.

## 4. Constraints, invariants, and risks

1. **Single monotonic clock**: all durations and milestones use `performance.now()` (injectable for tests) and are never mixed with `Date.now()`.
2. **Exclusive attribution**: concurrent sibling tools never sum into the turn total; streaming pre-dispatched tools that finish before the model stream ends contribute `0 ms`.
3. **Bracket precedence**: `compaction` absorbs nested `sampling` / `retryBackoff`; inside a tool branch, `userWait > autoReview > tools`.
4. **Honest degradation**: missing turn start, unfinished tool batches, forced teardown, unattributed streaming dispatch, or Code Mode nested concurrency emit `status: 'incomplete'` with explicit reasons rather than synthetic zeros.
5. **Known boundaries**:
   - Synchronous consumer backpressure inside `for await (chunk of stream)` falls inside `sampling`; splitting per-chunk brackets is intentionally avoided to keep hot-path overhead near zero.
   - ACP prompts that reject with a JSON-RPC error do not return a `PromptResponse._meta`; they still record child-side OTel/local telemetry but do not flow into `DaemonMetricsRing` via `_meta`.

## 5. Slice plan and acceptance criteria

| Slice                | Scope                                                                                   | Primary files                                                                                                                                                | Verification                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **S1 (implemented)** | Pure `CriticalPath` + `ToolBatchTiming` kernel and design docs                          | `packages/core/src/core/turn-critical-path.ts`, `turn-critical-path.test.ts`, `docs/design/turn-critical-path-timing.{md,zh-CN.md}`                          | Unit tests covering all 8 categories, overlap clamping, sub-window clipping, prefix sharing, streaming hidden/trailing tools, missing dependency `unknown`, `maxDepth` folding, truncation bound, concurrent batch latest selection, `userWait > autoReview > tools`, sequential sub-batch barriers, concurrency-slot gaps, milestone latch, idempotency, and incomplete reporting; `npm run build && npm run typecheck`. |
| **S2 (implemented)** | OTel-independent `TurnTimingTracker` registry and turn lifecycle wiring                 | `turn-timing-tracker.ts`, `sdk.ts`, `client.ts`, `Session.ts`, `nonInteractiveCli.ts`, `use-llm-stream.ts`, `live-session.ts`                                | Verified with OTel disabled across ACP/Headless/TUI, single-freeze idempotency, `maxRounds: 1` multi-round correlation, subagent/internal prompt isolation, TTL cleanup.                                                                                                                                                                                                                                                  |
| **S3 (implemented)** | `sampling`, `compaction`, `retryBackoff`, and model milestones                          | `turn-timing-tracker.ts`, `retry-wait.ts`, `llm-chat.ts`, `turn.ts`                                                                                          | Fake-stream tests for normal sampling, HTTP/content/stream retries, abort/`skipDelay` sync close, pre-request & reactive compaction isolation from `sampling` and `ttftMs`.                                                                                                                                                                                                                                               |
| **S4 (implemented)** | Dual tool engine wiring (`CoreToolScheduler` + ACP `Session.ts`) and `firstToolStartMs` | `turn-timing-tracker.ts`, `turn-timing-tool-hooks.ts`, `coreToolScheduler.ts`, `Session.ts`                                                                  | Dual-engine tests for concurrent tool tailing, partitioned barriers, `autoReview`, `userWait`, Code Mode incomplete marking, streaming pre-dispatch marking, unchanged legacy duration metrics.                                                                                                                                                                                                                           |
| **S5 (planned)**     | OTel metrics and ACP `_meta` → `acp-bridge` → `DaemonMetricsRing`                       | `telemetry/turn-timing.ts`, `daemon-tracing.ts`, `Session.ts`, `session-control-plane.ts`, `run-qwen-serve.ts`, `daemon-metrics-ring.ts`, `daemon-status.ts` | Mock-meter assertions, SSE `turn_complete` invariance contract test, `_meta` validation rejection test, `DaemonMetricsRing` window aggregation tests.                                                                                                                                                                                                                                                                     |
| **S6 (optional)**    | `UsageHistory.turns[]` and/or `turn_result.timing`                                      | `usage-history.ts`, `chatRecordingService.ts`, `Session.ts`                                                                                                  | Schema validation, legacy record compatibility, managed sink pass-through tests.                                                                                                                                                                                                                                                                                                                                          |
