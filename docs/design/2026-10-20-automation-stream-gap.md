# FG11e: the stream gap in the managed event journal

[English](2026-10-20-automation-stream-gap.md) | [简体中文](2026-10-20-automation-stream-gap.zh-CN.md)

Status: delivered for every actionable Hosted cell (issue #15750). Five cells
in `HostedAutomationFaultGatesIT` gate the tracker row's three scenarios, the
task stream's `409 cursor_expired` contract (public and WebShell), all three
journal gap shapes (delivery gap via frame-dropping SSE relay, permanent
projection-gap healing, and lost activation after a `wake_covered_sequence`
claim), and the floor-crossing message-projection fallback in both current and
lagging states (see [Delivered](#delivered)). Only a WebShell automation route
remains blocked on a product decision because no WebShell automation surface
exists.

Issue: #14446, the FG11 tracker. The `e` row records a gap in the event stream
as the second hole the audit named, and neither the lifecycle gate (FG11d) nor
the publication gate (FG11f) exercises it.

## Why

The other FG11 slices fault what an automation _does_ — a lost reply, a store
failure, a crash, a publication. They all assume the event journal a client
reads is contiguous. Three gates already cover that on other streams — FG6e's
`sse-gap` driver, FG8e's abort-and-resume cases, and FG12f's
`HostedMcpStreamGapIT` — so FG11e is the automation-journal slice they do not
cover. What none of them answers is what happens when this journal is not
contiguous: a consumer that has processed sequence `N` and next receives
`N + k` has lost the events in between, and the recovery path is the one place
where a duplicated effect is indistinguishable from a replayed one.

This matters for automations specifically because their work is driven from the
journal. A gap that is silently papered over can drop a `fire_run`, and a gap
that is replayed too eagerly can fire the same occurrence twice — the exact
failure FG11a and FG11b pin from the other direction.

## What a gap is here

Three shapes, only the first of which is visible on the wire:

- **Delivery gap.** The stream the client reads jumps a sequence. This is what a
  proxy, a dropped SSE frame or a killed connection produces.
- **Projection gap.** `covered_sequence` on `ma_event_stream` advances past
  events that were never projected into the readable record. The client sees a
  consistent-looking record that is missing history.
- **Lost activation after a claim.** `wake_covered_sequence` is a dedup
  watermark, not a completion watermark: `TransportWakeActivator.onWake` claims
  the sequence before it submits the load, and a rejected submission keeps the
  claim and leaves the wake to SQL wake recovery. A delayed or reordered wake is
  therefore normal; the fault is narrower — the claim committed and the
  activation never ran (process exit, dropped load). The property is that the
  independent SQL wake recovery still finds the committed, unconsumed input, and
  the claim watermark is never read as progress.

## Scope from the tracker

The tracker's FG11e row names three scenarios; the first two are not covered by
the journal shapes above, so they are scoped here rather than dropped:

- **Task stream resume.** Disconnect the run's task event stream between `fire`
  and `settle`, then resume it, and assert the delivered sequence: the prefix
  received before the disconnect followed by the suffix received after it must
  equal the task's persisted state-event sequence item by item, in order, with
  no duplicate and no gap. `ManagedTaskEventStore.read` resumes strictly from
  the task's own sequence, which is what makes the concatenation checkable.
  Terminal state exactly once is an additional check, not the contract: a replay
  that repeats a `running` transition still delivers one terminal state.
- **List cursor stability.** Page the Session's runs list while a new run is
  inserted, and assert no entry is skipped or duplicated across the boundary.
- **Session SSE resume.** Resume a Session stream with `Last-Event-ID`; this
  first needs a check that automation events are observable on that stream at
  all, and if they are not, the scenario is recorded as deferred with that check
  as its precondition.

## Delivered

Five cells in `HostedAutomationFaultGatesIT`, selected locally with
`-Phosted-automation-gates` and run in CI by the `hosted-harness-mysql` lane:

| Cell                                                     | Scenarios                                                                          |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `fg11eStreamsResumeAcrossTheSettleOnMySql`               | Task stream resume, Session SSE resume                                             |
| `fg11eRunListCursorHoldsAcrossAnInsertOnMySql`           | List cursor stability across an insert                                             |
| `fg11eTaskStreamCursorExpiredOnMySql`                    | Task stream `409 cursor_expired` (public and WebShell), floor equality, empty tail |
| `fg11eDeliveryGapAndProjectionFallbackOnMySql`           | Delivery gap (frame-dropping SSE relay), current & lagging fallback, permanent gap |
| `fg11eLostActivationAfterWakeClaimRecoversViaSqlOnMySql` | Lost activation after `wake_covered_sequence` claim, independent SQL wake recovery |

**Task stream resume.** A manual run's wake Turn is held on the model stub,
so the run sits between its fire and its settle. A reader pages the run's
task events one per page, so every page boundary is a resume point, and stops
there. The model is released, the run settles `completed`, and the reader
resumes from its last cursor. On main the run's task journal is
`pending → running → completed`, and the cut lands after `running`. The cell
asserts:

- the prefix and the resumed suffix are the task's committed events item by
  item (cursor, type, time, state and Runtime state), with sequences `1..n`;
- exactly one terminal state, and it is last;
- a second resume from the same cursor serves the same suffix;
- every page advances the cursor, so a read that hands back its own position
  fails at once instead of paging until the case's ceiling.

**Session SSE resume.** The observability check is answered for current
main: the run's fire and settle add no event to the Session's public journal.
The cell asserts that as the arm's precondition, after waiting for the
Runtime warm result a public Turn reports asynchronously. The arm therefore
gates the resume across the fire-to-settle window, not automation content.
A client reading the Session stream is cut while the run is held. After the
settle, a public Turn adds a tail while no client is connected. The client
reconnects with `Last-Event-ID` and reads to the tail; the union is `1..n`
with no gap and no duplicate, and every frame names its committed row. When a
projection starts carrying the run onto the Session stream, the precondition
line reddens, and the arm's expectation is then extended to the run's frames.

**List cursor stability.** Three manual runs settle, and the run list is
read with `limit=2`, newest first. A fourth run is inserted. The second page,
read with the first page's cursor, holds exactly the oldest run: nothing
repeats, nothing is skipped and the insert is absent. A fresh walk then sees
all four once, newest first.

Both cells also count one settle and one model Turn per occurrence, so a
resume cannot pass by doing the work twice.

**Task stream `409 cursor_expired`.** A settled manual run populates its task
journal (`pending → running → completed`) and captures real opaque cursors for
sequences `1..3`. Calling `ManagedTaskEventStore.expireThrough` through
sequence `2` deletes the expired prefix and pins `replay_floor_sequence = 2` on
the `TASK` stream row. The cell asserts on both public
(`GET /v1/agents/sessions/{id}/tasks/{task}/events`) and WebShell
(`POST /api/agent/web-shell/v1/tasks/events/query`) routes that a cursor
strictly below the floor refuses with `409 cursor_expired` (with
`replay_floor_sequence` and `snapshot_through_sequence` absent because task
cursors are opaque), equality at the floor returns `[completed]`, and reading
without `after` recovers from the floor. Expiring through sequence `3` empties
the retained rows while keeping the durable floor: strictly older cursors still
get `409 cursor_expired`, and equality or recovery without `after` returns an
empty page whose `next_cursor` stays at sequence `3`.

**Delivery gap, floor-crossing projection fallback, and permanent projection
gap.** After a settled automation run and completed public Turn 1 (`1..T1`,
materialized to `covered_sequence == T1`), the cell exercises all three
mechanisms in sequence:

- **Delivery gap.** A test-only frame-dropping SSE relay drops sequence `2`
  once while preserving every other frame's `id:` and `sequence`. The consumer
  detects the jump (`3 != 2`), refuses to absorb frame `3`, reconnects with
  `Last-Event-ID: 1`, and recovers `1..T1` item by item with no gap or
  duplicate.
- **Floor-crossing fallback (current vs lagging projection).** Because
  persisted public message snapshots (`ma_snapshot`, `current_snapshot_id`,
  `snapshot_stale_since`) were removed in favor of the `ma_message` projection
  tracked by `ma_event_stream.covered_sequence`, the fallback check exercises
  both a current projection (`covered == last_sequence == T1`) and a lagging
  projection (`last_sequence == T2 > covered == T1 == floor`, staged by holding
  `messageMaterializerScheduler`). In both states, `after = 0` gets
  `409 cursor_expired` over JSON and one `agent.session.resync_required` SSE
  frame carrying `reload_snapshot` with no reconnect `id` or `sequence` and no
  partial replay. When current, `GET /items` serves `200` with
  `snapshot_through_sequence == T1`; when lagging, forward `GET /items` fails
  closed with `503 message_projection_pending` while resuming SSE from
  `snapshot_through_sequence` (`T1`) delivers Turn 2's full `(T1 + 1)..T2`
  suffix contiguously.
- **Permanent projection gap.** While `covered_sequence == T1` and Turn 2 is
  already `COMPLETED`, deleting Turn 2's `turn.completed` row from
  `ma_public_event` and committing real Turn 3 (`T3`) creates a permanent
  sequence gap ahead of the materializer. Releasing
  `messageMaterializerScheduler` heals past the gap to `covered_sequence == T3`,
  settles Turn 2's stranded `in_progress` assistant `ma_message` row to
  `failed`, and materializes Turn 3 as `completed` with `GET /items` returning
  `200` at `snapshot_through_sequence == T3`.

**Lost activation after a wake claim.** A manual automation run commits
revision `1` (intent) and revision `2` (dispatch plus `input.accepted`), while
the store relay holds the revision `2` reply after MySQL commit. The test
SIGKILLs the Harness before any model Turn runs, holds both
`managedAutomationScheduler` and `wakeRecoveryScheduler`, and waits for the
dead writer's 15 s lease to lapse. `TransportWakeActivator` (backed by
`JdbcTransportConsumerStore` on MySQL with its load pool closed) processes the
`authoritative_journal` / `wake.requested` envelope: it commits
`ma_event_stream.wake_covered_sequence = committedSequence` and returns
`Outcome.DROPPED`, while redelivery returns `Outcome.DUPLICATE`. A replacement
Harness then starts with both holds still active (confirming zero model Turns
run before SQL wake recovery is released). Releasing only
`wakeRecoveryScheduler` — keeping the automation scanner held — lets SQL
`WakeRecovery` independently load the Session, run the wake Turn once, and
settle the run `completed` once while `wake_covered_sequence` stays at or above
the claimed sequence. Releasing the automation scanner then settles
`ma_schedule_occurrence` to `fired` with zero duplicate fires or model Turns.

### Mutation witnesses

Each mutant was applied to the production line it names, run against its
cell, and restored:

| Mutant                                                                                                 | Cell turns red at                                             |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `ManagedTaskEventStore.read` reads `sequence_id >= ?`                                                  | each page advances the task cursor                            |
| The task event cursor is ignored (the read restarts at `0`)                                            | each page advances the task cursor                            |
| The task event read skips one row (`sequence_id > ? + 1`)                                              | the cut prefix and the resumed suffix are the journal         |
| `Last-Event-ID` is ignored on the public events route                                                  | the Session view: no gap, no duplicate                        |
| The run list boundary is inclusive (`occurrence_key <= ?`)                                             | the cursor continues below the first page                     |
| The run list ignores its cursor                                                                        | the cursor continues below the first page                     |
| `ManagedTaskService.eventPage` skips `position < floor`                                                | `409 cursor_expired` on public task events (returns `200`)    |
| `ManagedAgentService.replayableEvents` skips floor check                                               | `409 cursor_expired` on Session events (returns `200`)        |
| `AgentMessageProjection.materialize` skips gap-heal update                                             | Turn 2 assistant item stays `in_progress` instead of `failed` |
| `JdbcTransportConsumerStore.claimWake` drops watermark check                                           | redelivered wake returns `DROPPED` instead of `DUPLICATE`     |
| `JdbcWakeRecoveryStore.findPending` skips Sessions whose `wake_covered_sequence >= committed_sequence` | SQL wake recovery never completes the claimed-and-dropped run |

Before the cursor-advance check existed, the first mutant only reached the
case's 600 s ceiling: a page that answers its own cursor pages forever.

### Not delivered

- WebShell automation routes: there is still no WebShell automation route on
  `main` (only `/v1/agent-automations` exists), so that surface remains a
  product decision rather than a test gap. The existing WebShell task-events
  query route (`POST /api/agent/web-shell/v1/tasks/events/query`) is now
  explicitly gated by `fg11eTaskStreamCursorExpiredOnMySql`.

### Budget

The original two cells measure 12.4–14.1 s and 4.8–6.1 s on JDK 21 with
MySQL 8.4.6 on Linux x86_64 (booked at 42 s). The three remaining FG11e cells
measure 24.56–24.69 s (`fg11eTaskStreamCursorExpiredOnMySql`, cold-schema first
method), 7.62–9.23 s (`fg11eDeliveryGapAndProjectionFallbackOnMySql`), and
22.42–22.57 s (`fg11eLostActivationAfterWakeClaimRecoversViaSqlOnMySql`) on
JDK 21 with MySQL 8.0.46 on Linux x86_64, adding 113 s (2x the 56.5 s sum of
slower samples). On `main`, this moves `hostedForkHealthySeconds` from 13325 s
to 13438 s, the `hosted-harness-mysql` fork timeout from 14225 s to 14338 s,
the Verify step ceiling from 248 minutes to 249 minutes, and the job setup
allowance from 22 minutes to 21 minutes while keeping the 360-minute job
ceiling unchanged. A cut stream stays open server-side until its next write
fails; the stream cells set a 2 s heartbeat so Spring's graceful shutdown does
not wait out its 30 s window, as FG9e does.

## The mechanisms a gate would lean on

- `ma_event_stream` carries `last_sequence`, `replay_floor_sequence`,
  `covered_sequence` and `wake_covered_sequence` per Session (persisted
  `ma_snapshot`, `current_snapshot_id`, and `snapshot_stale_since` columns were
  removed in favor of `ma_message` projection coverage).
- `TransportConsumerStore.claimWake(tenant, session, sequence)` is a
  conditional update against the watermark: it returns true exactly once per
  sequence above the last claim. That is the de-duplication the gate can read.
- `TransportConsumerStore.materializedThrough(tenant, session)` reports the
  `covered_sequence` a PUBLIC, unretired Session's projection has reached.
- `ManagedSnapshotStore` owns the snapshot fallback: it writes
  `current_snapshot_id` and marks `snapshot_stale_since` when the covered
  sequence overtakes the snapshot.

## What the gate must pin

1. **The gap is detected, not absorbed.** A consumer positioned below a
   sequence it never received must take the replay path or the snapshot path —
   never silently continue from `last_sequence`.
2. **No duplicate effect.** Whatever the recovery path re-delivers, the
   occurrence fires at most once and the run settles once. This is the property
   FG11a/b already pin from the lost-reply side; the gap gate has to pin it from
   the missing-event side.
3. **No lost occurrence.** An occurrence whose events fall inside the gap still
   ends in a terminal outcome, or is provably still pending. Silence is a
   failure.
4. **The snapshot fallback is chosen on evidence.** A cursor below
   `replay_floor_sequence` triggers the fallback regardless of staleness:
   `ManagedSnapshotStore` sets `snapshot_stale_since` only when
   `covered_sequence` overtakes the snapshot, so a floor-crossing cursor can
   meet a snapshot that is still current. The gate must check the snapshot's own
   coverage and the continuation after it, and cover a fresh snapshot and a
   stale one as separate cases.

## Fixture requirements

- A relay that can drop one event from a stream while leaving the sequence
  numbering intact; the existing `HostedLifecycleRelay` drops replies, not
  frames, so this needs a frame-level hook rather than the current one.
- Real MySQL, because every property above is read from `ma_event_stream` and
  `ma_session_record`, not from process memory.
- The assertion set above, plus the existing "one run, one Turn, one execution"
  counts so a replay cannot pass by doing the work twice.

## Open questions

- The replay-versus-snapshot branch is located:
  `ManagedAgentService.replayableEvents` throws `ReplayCursorExpired` when the
  cursor falls below `replay_floor_sequence`, and `ManagedEventStreamService`
  turns that into one resync frame. Which automation event types reach the
  Session stream is answered for current main: none do (see
  [Delivered](#delivered)). What is still open is how a projection gap is told
  apart from a slow projection sitting at the same sequence.
- The client-visible contract lives outside the FG11 set, in
  `docs/design/2026-09-27-managed-agent-event-replay.md` (with a `.zh-CN.md`
  sibling): JSON reads answer `409 cursor_expired` with `replay_floor_sequence`
  and `snapshot_through_sequence`, and streams send one
  `agent.session.resync_required` frame carrying `reload_snapshot`, deliberately
  without an `id` so a reconnect cannot skip what the client lacks. Whether
  automation consumers honour `reload_snapshot` stays open, and only becomes
  testable once automation events reach the Session stream.

## Limits

- The arms describe faults in the journal, projection, and wake claim paths,
  not in arbitrary mid-body HTTP truncation between client and server.
- All actionable tracker and journal-gap cells in this design are now gated on
  real MySQL in `HostedAutomationFaultGatesIT`; only a WebShell automation
  surface remains absent as a product boundary.

## Acceptance

- Each arm green on JDK 21 with a real MySQL 8, selected through the hosted
  automation profile.
- Every arm red at the site it names when its fault arm is removed.
- Delivered in both languages with matching structure.
