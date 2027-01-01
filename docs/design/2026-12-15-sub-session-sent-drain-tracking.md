# Sub-session sent-drain lifecycle and tracking status (S1)

[简体中文](2026-12-15-sub-session-sent-drain-tracking.zh-CN.md)

**Status:** Implemented locally (S1 slice, not yet merged). Date: 2026-12-15.

## Problem

A `create_sub_session` launch with `completion: "sent"` returns immediately
and a background drain follows the child turn to hold the caller's concurrency
slot, update the caller's task list, and (for reporting callers) deliver a
completion notification. The drain used one `awaitFirstTurn` call with
`SENT_MODE_DRAIN_TIMEOUT_MS` (30 minutes) as a wall-clock ceiling. On expiry it
mapped `stopReason: "timeout"` through the same status mapping as an execution
failure, cached no result, settled the row as `failed` with
`resultUnavailable: true`, released the concurrency slot, and delivered a
failed completion to the parent.

That conflated listener/observation time with execution state. In the live
daemon, seven `sent` tasks were marked `failed` + `resultUnavailable` at 1800
seconds while the child turns were still working; all seven produced output
12–72 minutes later, before the next real user input. Because the slot had
already been released, a caller could also exceed its concurrency cap while
the first child was still running, and the result that arrived later was lost
to the caller's tracking row and completion notification.

## Scope

This is slice S1 only: the `sent` drain lifecycle and tracking state in
`create-sub-session.ts`, plus the minimum optional contract field and consumer
wiring needed to expose its degraded tracking state.

Out of scope (separate slices): S2 transcript/task persistence and restart
redelivery; S3 structured delivery summaries; S4 safe recovery/follow-up to an
existing worktree session; S5 bounded queueing and fair scheduling; S6 batch
launches with a shared worktree base; S7 Web Shell fleet overview; S8 broader
resource observability and dual execution/delivery status. S1, S2, and S3 ship
together in PR A; these slice labels describe ownership boundaries, not
separate releases. The `first-turn` tool still returns the same result and
`stopReason` (including `"timeout"` when its own wait expires); when its
background observation times out, ends incomplete, or loses its subscription,
the task settles as `failed` with `lostContact: true`, leaving the final status
unknown, unless the foreground first-turn wait already confirmed the outcome
or a dispatch failure.

## Goals

- Separate observation timeout from execution failure: a drain that cannot
  observe progress is not proof that the child failed.
- While the turn is active, keep following it, keep collecting its result,
  and keep the concurrency slot until the execution actually settles.
- Bound the two genuine unknowns: no progress and lost contact. Do not turn
  this into simply raising the timeout.
- Pause the budget while the child waits for a permission or question.
- Settle cancellation and every terminal path exactly once.
- Preserve first-turn's returned result and `stopReason`, the existing task
  `status` union, and wire compatibility for older daemons that do not send the
  new optional field; observation-only first-turn endings use `lostContact: true`.

## Design

### Progress-based sent drain

The sent path now uses `followSentTurn` instead of `awaitFirstTurn`:

1. `sentModeDrainTimeoutMs` (default 30 minutes) is a **no-progress budget**,
   not a total wall-clock ceiling. Prompt-scoped `session_update` activity
   (non-background updates for the prompt) resets it. A permission request or
   question pauses it while pending and resumes after resolution;
   `waitingForInput` reflects that state. Waiting time does not consume the
   budget.
2. When the first silent window expires, tracking becomes degraded:
   - `trackingStatus` is set to `"no-progress"` on the running task row and
     the event-stream subscription stays open;
   - one operator stderr line reports the stall;
   - a queued follow-up whose ACP write has not started is still aborted so it
     cannot dispatch later (its rejection is a real dispatch/execution failure);
   - the task stays `running`, no completion is delivered, and the
     concurrency slot is not released.
3. A second consecutive silent window (another `sentModeDrainTimeoutMs`)
   settles the task as `failed` with `lostContact: true`; this is the bounded
   no-progress exit for a turn that is truly hung. Any progress before then
   clears `"no-progress"` and restarts both windows.
4. If the event stream ends or throws without a terminal frame, the drain
   marks `trackingStatus: "lost-contact"` and re-subscribes from the last
   numeric event id it saw, using a bounded retry budget
   (`SENT_MODE_RECONNECT_DELAYS_MS`, two immediate retries by default). Each
   subscription consumes replayed events from the stored cursor. A new event
   id resets the retry budget; exhausting it settles `failed` with
   `lostContact: true`. No-progress and reconnect timers are cleared while
   the stream is disconnected so the two bounds do not race.
5. The `sendPrompt` promise is the execution-completion authority when the
   terminal frame is missed. A rejection is an execution failure (`failed`,
   error text preserved in the completion notification). A resolution starts
   a short grace timer (`SENT_MODE_TURN_SETTLE_GRACE_MS`, 100 ms by default)
   for its terminal frame; if none arrives, the drain settles from the
   promise's `stopReason` with the accumulated text.
6. Cancellation (`stop()`, a remote caller detaching, or a turn that finishes
   with `cancelled`) settles `cancelled` once and clears tracking state. The
   existing rule that local shutdown or remote detachment suppresses a
   completion notification is unchanged.

A single `settled` latch in the drain and the existing running-only guard in
`OutgoingReport.settled` ensure record settlement, result caching, slot
release, and notification delivery happen at most once across all of these
paths. The concurrency slot is released only after settlement; for a remote
target workspace the target still releases its own slot before awaiting the
completion acknowledgement, while the source's pending-completion allowance
remains bounded until delivery resolves.

### Tracking-status contract and consumers

`OutgoingSubSessionTask` and the TypeScript SDK's
`DaemonSessionSubSessionTaskStatus` gain an optional `trackingStatus`:

- `"no-progress"` — no turn activity within the drain budget while execution
  may still be running;
- `"lost-contact"` — the event stream dropped and the drain is retrying or
  has exhausted its bounded retries.

The field is present only while the row is `running` and healthy tracking is
absent; `settled` deletes it. Older daemons omit it, so consumers treat
absence as normal. The daemon task route spreads task fields unchanged, so the
field reaches the Web Shell snapshot with no wire extension. Minimal consumer
wiring:

- `queryOutgoing` returns it in task snapshots (metadata spread), and the core
  `wait_sub_sessions` display appends `(trackingStatus)` to that task's line
  while the JSON payload remains unchanged;
- the Web Shell composer task grouping merges duplicate sends for the same
  session/workspace by preferring `"lost-contact"` over `"no-progress"` over
  absent, alongside the existing waiting merge;
- the Web Shell sub-session fleet row exposes it as
  `data-tracking-status` while keeping the existing status bucket.

### Compatibility and risks

- `first-turn` still uses `awaitFirstTurn` and still returns
  `stopReason: "timeout"` on its own timeout; its observation timeout,
  incomplete stream, or subscription failure settles the task as `failed` with
  `lostContact: true` unless the foreground first-turn wait already confirmed
  the outcome or a dispatch failure.
- No new task `status` values are introduced; loss of final outcome uses the
  existing `lostContact` flag.
- The daemon-link launch stream adds only an optional `lostContact` field on
  `settled` when a first-turn observation ends early or a sent drain loses
  contact; absence keeps the old behavior. A linked target keeps its stream
  open via existing keepalives until its drain settles.
- A genuinely hung turn is bounded by the two-window no-progress exit. A
  long but progressing turn resets its budget indefinitely, matching the
  reported false-failure case. The no-progress and reconnect timings are
  overridable through launcher options for short-clock tests.

## Validation

- Isolated short-clock reproduction script with a fake in-process bridge
  (`sentModeDrainTimeoutMs: 30`, isolated `HOME`/`QWEN_HOME`): base arm marks
  the task `failed` + `resultUnavailable` and accepts a second launch under a
  cap of 1 while the first turn is active; fixed arm keeps `running` +
  `trackingStatus: "no-progress"`, rejects the second launch, then collects
  the late output and completes with the result. Evidence is under
  `.qwen/e2e-tests/ss-s1-evidence/` (`base-before-fix.log`,
  `after-fix.log`).
- New unit suite `packages/cli/src/serve/create-sub-session.sent-drain.test.ts`
  (10 cases, all passing) covers: active tracking and late result collection
  past budget; progress resetting the budget; bounded no-progress settlement
  (`lostContact` once, slot released); waiting-for-input pausing across
  multiple budgets; bounded reconnect with cursor replay; exhausted reconnect
  settling once; execution promise rejection and resolution fallback; turn
  cancellation and stop cancellation settlement once.
- Existing launcher, linked-daemon, query, core query-tool, SDK, and Web Shell
  composer/panel suites cover compatibility and consumer wiring: the eight
  `create-sub-session*.test.ts` files pass 274/275 together; the one failure
  is the pre-existing local-HTTP `linked-followup-task-id` test timing out on
  its 1 s `waitFor` under concurrent load (ECONNRESET after server teardown),
  and it passes 2/2 when run alone. Core query tests pass 40/40 and Web Shell
  composer tests pass 36/36. Full `npm run build` and `npm run typecheck`
  pass; after the final comment/test-only edits the CLI workspace build and
  SDK typecheck pass.

## Acceptance criteria

- A listener/no-progress timeout never by itself marks a running execution
  `failed` or releases its concurrency slot.
- While execution remains active, late output is still collected and a normal
  completion (with a single notification where applicable) is delivered.
- No-progress and lost-contact paths are bounded and settle once as
  `failed` + `lostContact: true`.
- Waiting for input pauses the budget and reports `waitingForInput`.
- Cancellation and terminal events settle a task exactly once.
- `first-turn`, existing statuses, and older daemons without `trackingStatus`
  keep working.
