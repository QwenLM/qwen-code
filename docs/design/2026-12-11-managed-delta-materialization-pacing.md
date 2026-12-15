# Managed Agent Delta Materialization Pacing

[English](2026-12-11-managed-delta-materialization-pacing.md) | [简体中文](2026-12-11-managed-delta-materialization-pacing.zh-CN.md)

**Status:** Implemented (PR pending CI acceptance); §5 amended 2026-12-13 (pending CI acceptance)  
**Date:** 2026-12-11  
**Tracking:** Part of `#19733`

## Problem Statement

During a streamed Hosted Turn, the Hosted Harness commits coalesced text or
reasoning deltas (`item.output_text.delta` / `item.reasoning.delta`) roughly
every 200–250 ms into `ma_public_event`. Today, `MessageMaterializer` sweeps
`ma_event_stream` every `qwen.managed-agent.events.materialize-interval`
(default `100ms`) and immediately materializes every Session with
`is_projection_pending = TRUE` (`last_sequence > covered_sequence`).

For a 30-second streamed answer (~120–150 delta ingests), the background
materializer wakes up on almost every single delta batch (~100–120 transactions
per Turn), repeatedly locking `ma_event_stream`, reading the latest
`ma_public_event` row, loading `ma_message.parts_json`, rewriting the entire
growing `parts_json` row, and updating `ma_event_stream.covered_sequence`. That
single background pipeline accounts for ~700–1,000 SQL statements and O(N²)
`parts_json` rewrite bytes per Turn even though live clients render streamed
output directly from SSE (`ma_public_event`), not from `ma_message`.

## Goals

- Cut background materialization transactions and `ma_message.parts_json`
  rewrites during sustained text/reasoning streaming by an order of magnitude
  (~100–120 batches down to ~15 batches over a 30 s stream at the `2s` default).
- Preserve zero regression in live streaming smoothness (SSE reads
  `ma_public_event`, untouched).
- Preserve immediate materialization (`0ms` pacing delay) for:
  - the first delta of every new assistant content part (`reasoning` or
    `output_text`, including the first delta of a Turn, the transition from
    reasoning to visible output text, and the first text delta after a tool
    call),
  - any non-delta event (`turn.accepted`, `item.tool_call.updated`,
    `item.tool_result.updated`, `stream.reconciled`, etc.),
  - any terminal event (`turn.completed`, `turn.failed`, `turn.cancelled`).
- Never starve a continuously streaming Session (continuing deltas do not push
  an already-scheduled due time further into the future).
- Avoid saturating the `findMaterializationTargets` selection window
  (`LIMIT 33`) with Sessions that are not yet due, across any number of
  control-plane replicas.
- Provide an opt-out/tuning knob
  (`qwen.managed-agent.events.delta-materialize-delay`, default `2s`, `0s`
  disables pacing).

## Non-Goals

- Changing the Hosted Harness `DELTA_WINDOW_MS` coalescing window (`200ms`) or
  SSE delivery cadence.
- Changing `EventTransportConsumer` (RocketMQ event-transport notification
  path) or `GET /items` retry semantics.
- Changing the database transaction isolation level.

## Proposed Solution

### 1. Schema Change (`V1__managed_schema.sql`)

Edit `ma_event_stream` in place (per Managed schema rules, no V2+ migrations):

- Add column:
  `projection_due_at BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Earliest Unix epoch millisecond when pending projection should be picked up by the background materializer; 0 means immediately eligible.'`
- Widen the materializer discovery index from
  `idx_ma_stream_projection (stream_kind, is_projection_pending, gmt_modified)`
  to:
  `idx_ma_stream_projection (stream_kind, is_projection_pending, projection_due_at, gmt_modified)`.
- Add `projection_due_at` to `ManagedSchemaProjection.EVENT_STREAM` and
  `ManagedSchemaTimeContractTest.TIMESTAMPS`.

`DEFAULT 0` keeps every existing `INSERT INTO ma_event_stream` immediately
eligible without touching insert callers.

### 2. Configuration (`ManagedAgentSettings.Events`)

Add `qwen.managed-agent.events.delta-materialize-delay`:

- Typed `Duration` field on `ManagedAgentProperties.Events`, annotated with
  `@DurationUnit(ChronoUnit.SECONDS)` (following the repository's unit
  convention for non-sub-second durations; explicit suffixes such as `2s`,
  `500ms`, or `0ms` always bind in their written unit).
- Default: `2s` (both field default and packaged `application.yml`).
- Validation: startup refuses `null` or negative values; `0s` / `0ms` disables
  pacing completely.
- Documented in `configuration-descriptions.json` and regenerated into
  `docs/users/managed-agent-configuration-reference.md` and
  `docs/users/managed-agent-configuration-reference.zh-CN.md`.

### 3. Write-Side Eligibility (`AgentEventJournal`)

In `AgentEventJournal.appendEvents`:

A batch `records` is classified as a **continuing delta batch** iff:

1. `deltaMaterializeDelayMs > 0`,
2. `initialPrevious` (the event at `sequence` right before the batch) exists
   and has a non-null `contentPartId`,
3. every record in `records` satisfies `EventIdentity.continuesPrevious(type)`
   (`item.output_text.delta` or `item.reasoning.delta`), is non-terminal
   (`!record.terminal()`), and shares `initialPrevious.contentPartId()`.

Then the existing `UPDATE ma_event_stream` statement (zero extra SQL):

- **Continuing delta batch**:

  ```sql
  UPDATE ma_event_stream
  SET projection_due_at = CASE WHEN last_sequence > covered_sequence
                               THEN projection_due_at
                               ELSE ? END,
      last_sequence = ?,
      gmt_modified = ?
  WHERE tenant_id = ? AND session_id = ?
    AND stream_kind = 'SESSION' AND stream_id = ''
  ```
  - Because `projection_due_at` is assigned **before** `last_sequence = ?`,
    both MySQL (left-to-right `SET` evaluation) and H2 (pre-update RHS
    evaluation) evaluate `last_sequence > covered_sequence` against the row's
    pre-update values.
  - If the Session was caught up (`last_sequence == covered_sequence`), it sets
    `projection_due_at = now + deltaMaterializeDelayMs` (saturated at
    `Long.MAX_VALUE`).
  - If projection was **already pending** (`last_sequence > covered_sequence`),
    it preserves `projection_due_at` unchanged:
    - an already-scheduled non-zero due timestamp is never pushed forward (no
      starvation), and
    - an already-pending immediate event (`projection_due_at = 0`, such as a
      first delta that arrived before the next `100ms` tick) is never delayed
      by a follow-up continuing delta.

- **Non-continuing batch** (first delta of any new content part, any non-delta
  event, any terminal event, or pacing disabled with `0s`) — and all single
  events appended via `AgentEventJournal.appendEvent` (including
  `turn.accepted`, recovery `turn.failed`, and `stream.reconciled`):

  ```sql
  UPDATE ma_event_stream
  SET projection_due_at = 0, last_sequence = ?, gmt_modified = ?
  WHERE tenant_id = ? AND session_id = ?
    AND stream_kind = 'SESSION' AND stream_id = ''
  ```

### 4. Read/Drain/Deferral Side (`AgentMessageProjection`)

- **`findMaterializationTargets(int limit)`**: adds `AND p.projection_due_at <= ?`
  (bound to `clock.millis()`) and orders by
  `ORDER BY p.projection_due_at ASC, p.gmt_modified ASC LIMIT ?`.
  - Uses `idx_ma_stream_projection (stream_kind, is_projection_pending, projection_due_at, gmt_modified)`
    for an index range scan with no filesort.
  - Not-yet-due streaming Sessions are excluded in SQL before `LIMIT`, so
    immediate Sessions (`projection_due_at = 0`) and newly completed Turns
    never share or lose slots in the 32-target window.
- **`materializeNextBatch(...)`**: resets `projection_due_at = 0` when
  advancing `covered_sequence`.
  - If the batch caught up (`covered_sequence == last_sequence`), the next
    continuing delta opens a fresh `deltaMaterializeDelayMs` window.
  - If a backlog remains (`last_sequence > covered_sequence`), keeping
    `projection_due_at = 0` lets the next tick drain the remaining backlog
    without an extra delay.
- **`deferMaterializationTarget(...)`**: updates both
  `projection_due_at = now` and `gmt_modified = now` (using `clock.millis()`).
  - Keeps a poisoned Session eligible (`projection_due_at <= now`) while
    rotating it behind fresher immediate rows (`projection_due_at = 0`) and
    earlier-due rows (`projection_due_at < now`) under the new index order.

### 5. Wake-Driven Passes (amended 2026-12-13)

The fixed `100ms` schedule cost every replica about 9 JDBC calls/s while idle
(`#20215`). Passes now run on the replica's `MaterializePassTrigger`:

- **After a commit.** The committed-event publisher signals the trigger right
  after the hub fan-out, so the replica that committed Session events runs a
  pass at once. Every append of a Session event publishes after its commit, so
  the committing replica never misses one.
- **When paced deltas fall due.** A commit also asks for a pass at its time
  plus `delta-materialize-delay`, rounded up to the spacing. A continuing delta
  batch falls due at most that long after the commit that opened its window,
  so that pass covers it.
- **After a pass that did work.** A pass that ran a batch, or found the
  selection window saturated, asks for another, which drains a backlog past
  the 200-event batch limit and confirms the Session caught up.
- **Fallback.** Otherwise a pass runs once a second. It covers events whose
  committing replica died before its own pass, and the retries of failing
  targets.
- **Spacing.** `materialize-interval` is now the shortest gap between two
  passes, so a busy replica scans no more often than before. A failing
  target's backoff still counts passes; while idle they come once a second,
  so its retries spread out further.

The trigger has no dependency of its own. The materializer depends on the
store, the store on the publisher and the publisher on the trigger, so the
configuration hands the trigger the materializer's pass once both exist. A test context that sets
`materialize-interval` to `1h` to drive materialization itself still gets a
single pass at startup, as with the fixed schedule.

An idle replica now scans once a second instead of about 9.3 times, and it
materializes a commit at once instead of after an average 50 ms wait for the
next tick; a busy one waits at most the spacing, as before. Paced deltas keep
their due time. Only events whose committing replica died before
its pass wait up to a second longer.

## Design Decisions & Rationale

1. **Database column (`projection_due_at`) instead of in-memory throttling in
   `MessageMaterializer`**: In-memory skipping breaks multi-replica fairness
   and allows 33+ active streaming Sessions to fill
   `findMaterializationTargets(33)` and starve newly completed Sessions.
   Filtering in SQL on the existing composite index eliminates both problems
   with zero extra statements.
2. **Part-level continuation check (`contentPartId`) rather than event-type
   only**: `EventIdentity.textIdentity` assigns a new `contentPartId` whenever
   a Turn starts a new text/reasoning block, switches from reasoning to
   `output_text`, or resumes assistant text after a tool call. Matching
   `initialPrevious.contentPartId()` guarantees the first delta of every new
   visible or reasoning part materializes immediately while continuing deltas
   of the same part are paced.
3. **Preserving `projection_due_at` whenever `last_sequence > covered_sequence`**:
   Handles both anti-starvation (keeping the earliest non-zero deadline) and
   anti-regression (preserving `0` when an immediate event arrived less than
   one `materialize-interval` before a continuing delta).

## Constraints & Risks

- **Mid-stream `GET /items` forward reads**: Forward uncursored `GET /items`
  already returns retryable `503 message_projection_pending` whenever
  `covered_sequence < last_sequence`. During an active stream, the catch-up
  window for continuing deltas widens from ~100 ms to up to `2s`; WebShell
  transcripts (`backward = true`) read through `covered_sequence` and overlay
  SSE, and completed Turns still materialize at once on the committing replica,
  at most one `materialize-interval` after its previous pass, because terminal
  events reset `projection_due_at = 0`.
- **Clock skew across replicas**: `projection_due_at` is written and read with
  the control-plane `Clock` bean (`clock.millis()`). Because it is purely a
  2-second batching hint (never a correctness lock or lease fence), typical
  NTP skew of a few milliseconds has no impact.
- **Direct `materializeNextBatch` / `EventTransportConsumer`**: Direct callers
  and RocketMQ transport notifications continue to materialize immediately on
  demand without waiting for `projection_due_at`.

## Validation Plan & Acceptance Criteria

- **Schema & config contracts (H2)**: `ManagedSchemaTest`,
  `ManagedSchemaProjectionTest`, `ManagedSchemaTimeContractTest`,
  `ManagedAgentPropertiesTest`, `ClassSizeRatchetTest`, and
  `node scripts/generate-managed-agent-configuration-reference.mjs --check`
  pass.
- **Unit pacing tests (H2)**: Verify first delta immediate (`due = 0`),
  continuing deltas set `due = now + delay` and stay excluded until clock
  reaches `due`, repeated continuing deltas keep the original `due`, pending
  immediate events (`due = 0`) are not delayed by subsequent continuing deltas,
  reasoning-to-output-text transitions and non-delta/terminal events reset
  `due = 0`, `0s` disables pacing, and deferral rotates behind immediate rows.
- **Real MySQL 8.4 verification**: Verify left-to-right `SET` evaluation of
  `projection_due_at = CASE WHEN last_sequence > covered_sequence ... , last_sequence = ?`,
  `EXPLAIN` using `idx_ma_stream_projection` without filesort, and existing
  MySQL schema/session concurrency integration tests.
- **Static analysis**: `checkstyle:check` and `spotbugs:check` report zero
  violations.
- **Wake-driven passes (§5)**: `MaterializePassTriggerTest` drives the trigger
  on a hand-advanced scheduler: a pass at start, a commit bringing the next
  pass forward to the spacing, a follow-up after a pass that did work, a pass
  when paced deltas fall due, a pass after a commit that raced a pass, a
  failed pass still scheduling the next, and closing. `CompositeCommittedEventPublisherTest`
  checks that publishing wakes the trigger, and `MessageMaterializerTest` the
  follow-up signal. A rerun of the idle probe should show the materializer at
  about 1 JDBC call/s per replica instead of about 9.3.
