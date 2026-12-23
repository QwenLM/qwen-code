# Ephemeral Hosted Text Deltas over Event Ingest

[English](2026-12-11-managed-ephemeral-text-deltas.md) | [简体中文](2026-12-11-managed-ephemeral-text-deltas.zh-CN.md)

**Status:** Implemented (PR pending CI acceptance)  
**Date:** 2026-12-11  
**Tracking:** Part of `#19733`; builds on `#19963` ([Hosted Harness event ingest immediate wake](2026-12-11-managed-event-ingest-wake.md)) and [Hosted Harness text delta coalescing](2026-12-06-managed-harness-text-delta-coalescing.md)

## Problem Statement

Even with `200ms` text-delta coalescing in `HostedTextDeltaStream`, every
coalesced assistant text delta during a Hosted Turn still executes a full
private journal commit (`POST /transactions:commit`) before `HostedEventIngest`
reads it back and pushes it to the public event stream (`POST /events:ingest`).

In delta-heavy Hosted Sessions, `message.delta` accounts for ~97% of all
private journal events (990 of 1,021 events in `#19232` measurements, ~120–150
transactions per 30-second streamed Turn). Each transaction validates writers
and leases, computes SHA-256 chain digests, encodes JSONL + Base64 payloads,
inserts `ma_session_journal_tx` rows, updates `ma_session_head`, publishes
unused `authoritative_journal` transport notices, and swells OSS journal packs
and Harness memory — even though crash recovery never resumes partial streamed
text from `message.delta` (replacement Harnesses retract the orphaned prefix and
re-issue the saved `HostedModelRequest`).

## Goals

- Eliminate private journal `POST /transactions:commit` writes for streamed
  `message.delta` chunks when negotiated with an updated control plane, cutting
  per-Turn private journal commits from ~155 down to ~4–5 (-97%).
- Preserve strict causal ordering across multi-round tool calls, retractions,
  and terminal Turn settlement (`text -> tool_call -> text -> retraction -> turn_complete`),
  including across `MAX_EVENTS = 64` batch splits.
- Preserve `#19963` time-to-first-token (immediate `wake()` on a message's first
  delta) and `250ms` steady-state ingest batching for continuing deltas.
- Preserve both in-process retry retraction (`retract()`) and cross-process
  crash-takeover retraction (`retractOriginal()`) without touching closed
  private-journal record schemas.
- Guarantee zero lost trailing text if a Harness crashes after committing
  `message.committed` to the private journal before flushing its last in-memory
  deltas over `POST /events:ingest`, with zero extra SQL queries on the normal
  live path.
- Bound unacknowledged in-memory delta buffering at `64 KiB` per Turn with
  backpressure on the model stream, and preserve rolling-upgrade compatibility
  in both directions.

## Non-Goals

- Changing `JournalCommit`, private journal table DDL, or `message.retracted`
  journal schema validation.
- Changing legacy `GET /session/:id/events` stream consumers (modern control
  planes with `supportsEventIngest()` use `POST /events:ingest` across fresh
  submissions, pull hand-offs, recovery, cancellation, and blocked observation).
- Removing legacy `message.delta` replay support for historical journals or
  mixed-version rolling upgrades.

## Proposed Solution

### 1. Capability Negotiation (`WriterGrant.ephemeralTextDeltas`)

In pull-mode wakes, bare-load recovery, and takeover routes, model execution can
begin before the control plane calls `POST /session/:id/events/push`. Capability
negotiation therefore rides on `WriterGrant` (returned by `/writers:acquire` and
`/writers:renew` before any Session opens):

- Java `ManagedSessionStoreModels.WriterGrant` adds `boolean ephemeralTextDeltas`
  (advertised by `ManagedSessionStoreController.advertise`).
- TypeScript `HttpManagedSessionStores` exposes
  `supportsEphemeralTextDeltas(): boolean`.
- When `supportsEphemeralTextDeltas()` is `false` (older control plane or local
  non-HTTP store tests), `HostedTextDeltaStream` keeps committing `message.delta`
  to the private journal unchanged.

### 2. Session-Scoped In-Memory Buffer (`HostedPromptDeltaBuffer`)

`HostedSession` holds `ephemeralDeltas?: Map<string, HostedPromptDeltaBuffer>`
keyed by `promptId` (rather than inside `HostedEventIngest` alone), so deltas
produced before `POST /session/:id/events/push` attaches — or across a restarted
pusher — are retained in order:

- Each coalesced chunk resolves its `anchorSequence` from
  `authority.committedSequence` (re-read after any backpressure wait and clamped
  at or above the last acknowledged journal cursor), appends
  `{ anchorSequence, deltaSeq: ++nextDeltaSeq, messageId, kind, text, byteLength }`
  where `kind` is `'text' | 'thought'`, and records `messageId` in
  `streamedMessageIds` when `kind === 'text'` (so reasoning-only streaming never
  suppresses `_meta.reconcileAssistantText` if visible text was not streamed).
- The first reasoning chunk and the first visible text chunk of each message
  each invoke `onFirstDelta` (`wake()` from `#19963`), keeping both reasoning and
  answer time-to-first-token immediate while continuing chunks coalesce within
  the [coalescing window](2026-12-06-managed-harness-text-delta-coalescing.md)
  without mixing `'thought'` and `'text'` segments. Each coalesced chunk also
  wakes a push. When the control plane does not
  negotiate `ephemeralTextDeltas` (or after the buffer is abandoned), reasoning
  chunks are skipped rather than written to the closed durable `message.delta`
  journal schema.
- Unacknowledged bytes are capped at `64 KiB` (`EPHEMERAL_DELTA_BUFFER_MAX_BYTES`,
  aligned with `qwen.managed-agent.events.batch-max-bytes = 65536`); exceeding
  the cap awaits buffer acknowledgement up to `30s`
  (`EPHEMERAL_DELTA_BACKPRESSURE_TIMEOUT_MS`). On fatal non-retryable ingest
  termination or backpressure timeout, the buffer transitions to `abandoned`,
  wakes parked producers, clears `streamedMessageIds` (so any interrupted
  message reconciles via `_meta.reconcileAssistantText` on `message.committed`),
  and routes subsequent messages back to durable journal `message.delta` commits.
- Buffer entries are pruned as `IngestReceipt.deltaCursor` (or `cursor`)
  advances, and the per-prompt buffer is deleted once a terminal receipt lands,
  `afterSequence` passes `turn.settled`, or the `HostedSession` closes.

### 3. Anchored Single-List Wire Protocol & Zero-Extra-SQL Deduplication

Ephemeral deltas ride inline inside `IngestEventsRequest.events[]` in exact
execution order, anchored to the current private journal sequence
(`id = anchorSequence`):

```json
{
  "v": 1,
  "id": 5,
  "deltaSeq": 2,
  "messageId": "6b1e0f4c-...",
  "type": "session_update",
  "promptId": "d92a...",
  "data": {
    "sessionId": "sess_...",
    "update": {
      "sessionUpdate": "agent_message_chunk | agent_thought_chunk",
      "content": { "type": "text", "text": " world" }
    }
  }
}
```

- **Batch assembly (`HostedEventIngest.batch`)**:
  1. Emits unacknowledged ephemeral deltas with `anchorSequence <= cursor` up to
     `MAX_EVENTS = 64`. If `MAX_EVENTS` fills before all deltas at `<= cursor`
     are emitted, `through` remains `cursor` (`afterSequence == throughSequence`).
  2. Reads committed journal events after `cursor`; after each journal event
     `je`, advances `through = je.sequence` and emits ephemeral deltas with
     `anchorSequence === je.sequence` until `MAX_EVENTS` is reached.
- **Validation (`HarnessEventIngest.decode`)**:
  Starting from `previous = request.afterSequence()` and `previousDelta = 0`:
  - Durable envelopes (no `deltaSeq`) require `id > previous && id <= throughSequence`
    and set `previous = id`.
  - Ephemeral delta envelopes (`deltaSeq` + non-colon `messageId`) require
    `id == previous && id <= throughSequence` and `deltaSeq > previousDelta`,
    setting `previousDelta = deltaSeq`. `message_retracted` and
    `_meta.reconcileAssistantText` similarly reject `:` in `messageId`.
- **Durable Turn cursor (`ma_turn.harness_last_delta_id`)**:
  - Edit `V1__managed_schema.sql` in place to add
    `harness_last_delta_id BIGINT UNSIGNED NOT NULL DEFAULT 0` to `ma_turn`
    (reset to `0` whenever `harness_event_epoch` changes in `recordAdmission` or
    `recordRecoveryAdmission`).
  - `AgentTurnExecution.recordHarnessEvents` accepts durable events with
    `sourceId > lastSourceId` and ephemeral deltas with
    `sourceId >= lastSourceId && deltaId > lastDeltaId`, updating both columns
    in the existing `UPDATE ma_turn` statement (zero extra SQL).
  - Stored `ma_public_event.source_key` for ephemeral deltas is
    `bootId + ":" + eventEpoch + ":d:" + messageId + ":" + deltaSeq + ":" + anchorSeq`.
  - `IngestReceipt` (and `409 managed_event_ingest_cursor_mismatch` details)
    returns `deltaCursor = harness_last_delta_id`.

### 4. Retraction (`retract()` and `retractOriginal()`)

- **In-process retry (`retract()`)**: drops unsent chunks for the current
  `messageId` from `HostedPromptDeltaBuffer`. If at least one chunk was already
  queued for that `messageId`, writes one `message.retracted` journal event with
  `fromSequence = Math.max(1, firstAnchorSequence)` (satisfying the existing
  closed journal schema).
- **Cross-process takeover (`retractOriginal(messageId, source)`)**: when legacy
  journaled `message.delta` rows exist, keeps today's `[firstDelta, lastDelta]`
  range; otherwise locates the crashed `model.attempt` (`state === 'started'`)
  under `source.sourceActivation` and writes `message.retracted` with
  `fromSequence = started.sequence` and `throughSequence = authority.committedSequence`
  (satisfying `1 <= fromSequence <= throughSequence < retractionSequence`).
- **Control-plane handling (`AgentTurnExecution.retractHarnessTurnOutput`)**:
  parses the structured `messageId` component from ephemeral delta `source_key`s
  for exact equality when `messageId` is provided (protecting earlier committed
  rounds even if two messages shared an anchor sequence) while retaining legacy
  `harnessSourceId` range matching for journaled `message.delta` rows. When zero
  public delta rows match (the old attempt crashed before pushing any delta),
  skips unnecessary projection rebuilds while still advancing the Turn cursor.

### 5. Crash-Tail Reconciliation (`_meta.reconcileAssistantText`)

If `boot_A` commits `message.committed` to the private journal and crashes
before pushing its final buffered ephemeral deltas, replacement `boot_B` replays
`message.committed` from `afterSequence`:

- In `observation-routes.ts`, when `supportsEphemeralTextDeltas()` is active and
  an assistant `message.committed` has non-empty visible text:
  - **Live process that streamed the message** (`streamedMessageIds.has(uuid)`):
    all ephemeral deltas were queued at `anchorSequence < event.sequence` and
    delivered ahead of `message.committed`; emits plain `managed_journal_event`
    with **no** reconciliation metadata (zero extra SQL on Java).
  - **Cross-process recovery replay or non-streaming `Stop` / `MessageDisplay`
    hook** (`!streamedMessageIds.has(uuid)` and `!hasMessageDeltaBefore`):
    attaches `_meta.reconcileAssistantText = { messageId: uuid, text }`.
- In Java (`TurnDeltaReconciliation`), only when `_meta.reconcileAssistantText`
  is present, runs one Turn-scoped `ma_public_event` query per batch on
  `idx_ma_event_turn` and groups projected ephemeral deltas by parsed
  `messageId` inside the same `recordHarnessEvents` transaction (ahead of any
  `tool_call_update` on that message):
  - Equal prefix: no-op.
  - Proper prefix: synthesizes one `item.output_text.delta` carrying the missing
    suffix `text.substring(projected.length())`.
  - Divergent non-empty prefix: blanks the mismatched `:d:<messageId>:` rows,
    rebuilds Turn text, and appends the authoritative `text`.

## Design Decisions & Rationale

1. **Negotiate on `WriterGrant` rather than prompt submission**: covers pull
   recovery and takeover Turns that begin streaming before `/events/push`
   arrives.
2. **Inline anchored envelopes in `events[]` rather than a parallel `deltas[]`
   array**: keeps one total causal order across multi-round tool calls and
   `MAX_EVENTS = 64` pagination with a 5-line decoder invariant.
3. **Keep `message.retracted` journal schema closed**: reusing
   `[started.sequence, committedSequence]` plus `messageId` avoids migrating
   historical recovery validators or contract fixtures.
4. **Gate `reconcileAssistantText` on `!streamedMessageIds.has(uuid)`**: keeps
   99.99% of live Turns completely free of reconciliation `SELECT` queries while
   making crash-tail recovery and `Stop`-hook non-streamed messages 100%
   lossless.

## Constraints & Risks

- **Memory bound**: At most `64 KiB` of unacknowledged text deltas per active
  Turn in the Harness process; cleared on terminal receipt or Session close.
- **Unpushed text on mid-stream Harness crash**: Up to `250ms` (or up to
  `64 KiB` during a control-plane outage) of unpushed deltas is lost if the
  Harness crashes _before_ `message.committed`, which is safe because takeover
  discards the incomplete model attempt and re-issues `HostedModelRequest`
  anyway. Once `message.committed` lands in the private journal,
  `reconcileAssistantText` guarantees zero lost characters.

## Validation Plan & Acceptance Criteria

- **TypeScript (`packages/core` & `packages/cli`)**:
  - `http-managed-session-store.ephemeral-deltas.test.ts`:
    `WriterGrant.ephemeralTextDeltas` and `IngestReceipt.deltaCursor` parsing
    and renewal propagation.
  - `hosted-text-deltas.test.ts`: zero private journal `message.delta` commits
    when ephemeral buffer is active, `onFirstDelta` wake firing, `64 KiB`
    backpressure and drain release, `retract()` and `retractOriginal()` behavior,
    and fallback when disabled.
  - `event-ingest.ephemeral.test.ts`, `event-ingest.test.ts`,
    `observation-routes.test.ts`, and
    `hosted-harness-session.ephemeral-deltas.test.ts`: causal ordering across
    multi-round tool calls, `MAX_EVENTS = 64` splitting without advancing
    `throughSequence` prematurely, `flush()` / `park()` draining, error backoff
    preservation, `cursor_mismatch` resync, and `_meta.reconcileAssistantText`
    attachment on recovery vs suppression on live streamed messages.
- **Java (`packages/managed-agent-server`, H2 + MySQL 8.4)**:
  - `ManagedSchemaTest`, `ManagedSchemaProjectionTest`,
    `ManagedSessionStoreControllerTest`, `ManagedStoreDecompositionTest`,
    `ClassSizeRatchetTest`, Checkstyle, and SpotBugs pass.
  - `HarnessEventIngestTest` & `HarnessEventIngestMySqlIT`: pure ephemeral delta
    batches (`afterSequence == throughSequence`), idempotent retry via
    `harness_last_delta_id`, multi-round `messageId`-scoped retraction leaving
    prior rounds intact, and `reconcileAssistantText` suffix completion on both
    H2 and real MySQL 8.4.
