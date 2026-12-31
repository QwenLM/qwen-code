# Managed Session Authority Resident Memory Optimization

[English](2026-12-02-managed-session-authority-memory.md) | [简体中文](2026-12-02-managed-session-authority-memory.zh-CN.md)

## Problem Statement

Under sustained Hosted Harness load (4 vCPU, 8 GiB RAM, 4 GiB Node old-space), 2,000 active long sessions (~1,024 committed events per session) reached ~3.33 GiB RSS immediately after cold load (~1.6 MiB/session) and hit a V8 JavaScript heap OOM (`Ineffective mark-compacts near heap limit`, 3,615.6 MB live heap after Mark-Compact) after 6m51s.

PR #18934 reduced Store read pressure and made `ManagedMessageBodyCache` configurable (default 256 MiB process-wide), but `ManagedMessageBodyCache` only bounds fetched message bodies. Each `LocalManagedSessionAuthority` still retains every committed event in `events`, every event ID in `eventIds`, and every committed transaction receipt in `transactions` for the entire lifetime of the session, growing unboundedly as new turns commit.

## Baseline Heap Measurement

Profiling `LocalManagedSessionAuthority.open()` on Node 24 (`--expose-gc` + V8 `.heapsnapshot`) over 200 opened sessions confirmed where resident JS heap lives:

- **Delta-heavy benchmark session** (6 settled turns, 1,021 events including 990 `message.delta`, 1,015 transactions, 1,694 KiB JSONL):
  - **1,285.0 KiB/session** live heap (2,510 MiB projected for 2,000 sessions, excluding `HostedSession` wrappers, `ManagedMessageBodyCache`, and in-flight turn objects).
  - V8 heap snapshot per-field retained breakdown on a single `LocalManagedSessionAuthority` (1,238.3 KiB):
    - `events`: **809.4 KiB (65.4%)** — dominated by `message.delta` objects and repeated `sessionKey` / `subject` allocations.
    - `transactions`: **400.8 KiB (32.4%)** — dominated by per-chunk `assistantDelta` transaction entries.
    - `eventIds` map table overhead: **28.1 KiB (2.3%)**.
- **Tool-heavy coding session** (20 settled turns, 841 events = 341 semantic + 500 `message.delta`, 821 transactions):
  - **1,111.2 KiB/session** live heap (2,170 MiB projected for 2,000 sessions).

## Constraints and Why Not a Generic Event Window

A naive "keep only the last N events in `LocalManagedSessionAuthority` and read older events from the Store on demand" breaks key runtime invariants:

1. **129 synchronous full-range callers across 53 production files**: `authority.eventsInSequenceRange(1, committedSequence)` is synchronous and is called on every turn (including `ManagedSessionMessageProjection.projectRecords` to collect all `message.committed`, `checkpoint.committed`, and `context.compacted` events). Evicting semantic events to the Store would force a massive async rewrite and re-introduce per-turn Store/MySQL read pressure.
2. **Existing architecture boundary**: [HTTP Snapshot Recovery](2026-10-26-managed-http-snapshot-recovery.md) already states that a compact state format and consumer migration must precede any generic authority prefix window.
3. **Only 4 production sites inspect `message.delta`**:
   - `HostedTextDeltaStream.retractOriginal` (`packages/cli/src/serve/hosted-text-deltas.ts`) — only inspects an **unsettled** turn during takeover recovery.
   - `observation-routes.ts` (`/session/:id/events`, `/session/:id/transcript`) and `event-ingest.ts` (`events/push`) — scan `eventsInSequenceRange(1, cursor)` solely to build `streamedDeltaIds: Set<string>`, and read incremental frames via `readEvents` inside already-`async` handlers.
4. **Dense array assumption**: `LocalManagedSessionAuthority` currently assumes `this.events[sequence - 1].sequence === sequence` in `eventsInSequenceRange`, `readEvents`, and `operationFromTransaction`.
5. **Store replay semantics**: Java Store (`JournalCommit.java`) already enforces canonical command-key uniqueness on `ma_session_journal_tx` and exposes `GET /transactions:lookup`, but `JournalCommit.replay` requires matching `transactionId` and `firstSequence` on `POST /transactions:commit`; retrying an evicted command with a freshly minted `transactionId` returns HTTP 409 `managed_session_idempotency_conflict`. Without handling that conflict via `GET /transactions:lookup`, evicting `transactions` entries would falsely fence the writer as corrupt.

## Goals and Scope Boundaries

### Goals

- Cut `LocalManagedSessionAuthority` resident heap dramatically for long active Hosted sessions (target: >75% reduction on delta-heavy workloads, >65% on tool-heavy workloads) and keep heap flat as turns accumulate.
- Keep **zero extra Store round-trips** on normal turn execution, live SSE/event-ingest, and brand-new commits.
- Require **zero Java Store protocol or schema changes** by reusing existing `GET /transactions` and `GET /transactions:lookup` endpoints.
- Preserve 100% existing behavior for standalone local JSONL CLI sessions, takeover recovery, mid-turn delta retraction, SSE reconnect, transcript pagination, and transaction idempotency/conflict semantics.

### Non-Goals

- Evicting non-delta semantic events (`input.accepted`, `message.committed`, `tool.intent`, `tool.receipt`, `turn.settled`, `domain.committed`, `context.compacted`, etc.) or introducing a compact authority snapshot format.
- Changing Java `managed-agent-server` endpoints, SQL tables, or wire schemas.
- Eliminating transient cold-open buffers (already bounded by `coldOpenLimit = 8`).

## Proposed Phased Design

### Phase 1 — Object Interning and Admission Cache Bounding

1. **Intern `sessionKey` and `subject` objects on event parse**:
   - Extend `parseManagedSessionEvent` in `packages/core/src/managed-runtime/managed-session-records.ts` with an optional interning hook (`sessionKey` and `subject` cache) used by `scanManagedSessionJournal` and `LocalManagedSessionAuthority`.
   - Every event in a session shares the single canonical `sessionKey` instance and reuses identical `ManagedSessionSubject` objects across events in the same activation epoch, with zero behavioral change.
2. **Bound `HostedSession.admissions`**:
   - Add `rememberHostedAdmission` with `MAX_HOSTED_ADMISSIONS = 128` in `packages/cli/src/serve/hosted-harness-session/session-state.ts` (called from `turn.ts` and `takeover-routes.ts`), never evicting `session.active?.promptId` or `session.recoveredTurn`. Older settled prompt retries continue to fall back to the durable journal `input.accepted` + `admissionRef` check.

### Phase 2 — Evict Settled `message.delta` Events and `assistantDelta` Transactions with Store Fallback

1. **Optional Store-backed history capability on `ManagedSessionJournalHandle`**:
   - Add optional `readCommittedEvents?(options: { afterSequence: number; limit: number }): Promise<readonly ManagedSessionEvent[]>` to `ManagedSessionJournalHandle` (`packages/core/src/managed-runtime/managed-session-storage.ts`).
   - Implement it in `HttpManagedSessionJournalHandle` (`packages/core/src/managed-runtime/http-managed-session-store.ts`) using sparse `(firstSequence, journalRevision)` anchors (1 anchor per 64 revisions, ~500 B per 1,024 transactions) and existing `GET /transactions?workspaceId=...&afterRevision=...&limit=100`, preserving full SHA-256 verification and fail-closed contiguity checks.
   - Local JSONL (`LocalJsonlManagedSessionJournalHandle`) omits this capability, keeping full in-memory retention unchanged for local CLI.
2. **Lightweight `streamedDeltaMessageIds(throughSequence)` index**:
   - Track `streamedDeltaFirstSequence: Map<string, number>` (one entry per streamed `messageId` recording its first `message.delta` sequence) on `LocalManagedSessionAuthority`.
   - Replace the full-history `eventsInSequenceRange(1, cursor).filter(...)` scans in `observation-routes.ts` (`/events`, `/transcript`) and `event-ingest.ts` with `authority.streamedDeltaMessageIds(...)`, eliminating both memory retention and O(history) CPU scanning on transcript/SSE reads.
3. **Sparse `this.events` storage + settled-delta eviction**:
   - When `journal.readCommittedEvents` is available:
     - **On `open()`**: Identify all `turnId`s that already have a committed `turn.settled` event. Do not retain their `message.delta` events in `this.events` or `this.eventIds`, and drop their `assistantDelta` entries from `this.transactions`. Retain all `message.delta` events for unsettled turns so takeover recovery (`retractOriginal`) stays 100% synchronous and in-memory.
     - **On live `turn.settled`**: Move the settled turn's `message.delta` events out of `this.events` / `this.eventIds` / `this.transactions` into a **process-shared bounded recent-settled-delta cache** (`ManagedRecentDeltaCache`, default 32 MiB process-wide FIFO/LRU keyed per authority via `WeakMap` + `FinalizationRegistry`, mirroring `ManagedMessageBodyCache`).
     - Immediately following `events/push` ticks and live SSE / `/transcript` reads hit the process-shared recent-delta cache with **zero extra Store calls**, while total settled-delta heap across all sessions in the process is hard-capped at 32 MiB.
   - Update `eventsInSequenceRange`, `readEvents`, and `operationFromTransaction` (`eventAtSequence`) to use binary search on sorted `this.events` whenever `hasEvictedDeltas` is true (retaining the O(1) direct index fast path when dense).
4. **Async `readCommittedEvents` with transparent Store fallback**:
   - Add `authority.readCommittedEvents({ afterSequence, limit }): Promise<readonly ManagedSessionEvent[]>` that satisfies the contiguous range `[afterSequence + 1, min(committed, afterSequence + limit)]` by merging `this.events` + `sharedRecentDeltas`, and only falls back to `this.journal.readCommittedEvents(...)` when a requested sequence was evicted from both (e.g., cold `/transcript?cursor=0` or long-disconnected SSE `Last-Event-ID`).
   - Switch `observation-routes.ts` (`/events`, `/transcript`) and `event-ingest.ts` to call `await authority.readCommittedEvents(...)`.

### Phase 3 — Split Transaction Index and Bound Ordinary Transactions via `transactions:lookup`

1. **Optional `lookupTransaction` capability on `ManagedSessionJournalHandle`**:
   - Add optional `lookupTransaction?(operation: string, commandId: string): Promise<ManagedSessionCommittedTransaction | undefined>` to `ManagedSessionJournalHandle`.
   - Implement it in `HttpManagedSessionJournalHandle` using existing `GET /transactions:lookup?workspaceId=...&operation=...&commandId=...`, verifying returned scope, identity, byte length, and SHA-256 `recordDigest`.
   - Teach `HttpManagedSessionJournalHandle.appendTransaction` to throw a dedicated rollbackable `ManagedSessionIdempotencyConflictError` (without latching a permanent writer failure or marking the append unsettled) when Store returns HTTP 409 `managed_session_idempotency_conflict`.
2. **Split `LocalManagedSessionAuthority` transaction tracking**:
   - `extensionTransactions` + `extensionCommandIdToOperation`: permanently retain all transactions that committed a `domain.committed` or `operation.replayed` event (tiny per session), and index Stage H `domain.committed` and `operation.replayed` commands in `extensionCommandIdToOperation` so `committedExtensionOperationByCommandId` is O(1) instead of O(all transactions) without non-Stage-H domains shadowing Stage H commands.
   - `installedActivations: Set<string>`: permanently track installed activation IDs for `hasInstalledActivation` without retaining full transaction objects.
   - `transactions` (ordinary transactions):
     - Unbounded when `journal.lookupTransaction` is absent (local JSONL).
     - Bounded to the newest **64** ordinary transactions (FIFO eviction) when `journal.lookupTransaction` is available, with settled `assistantDelta` transactions evicted immediately in Phase 2.
3. **Exact idempotency and conflict semantics on evicted ordinary transactions**:
   - Hot path (brand-new commands): `commit()` skips lookup and sends `POST /transactions:commit` directly (**zero extra RTT**).
   - Pre-commit conflict guard: if `hasEvictedTransactions` is true and either `expectedSequence` mismatches or a proposed `eventId` is already present in `this.eventIds`, `commit()` queries `journal.lookupTransaction(operation, commandId)` before raising a conflict so retried settled commands return `replayed: true` (or digest conflict) instead of failing with a spurious sequence/eventId error.
   - Store conflict resolution: if `appendTransaction` throws `ManagedSessionIdempotencyConflictError`, `commit()` resolves the canonical entry via `journal.lookupTransaction(operation, commandId)`:
     - Matching `contentDigest`: returns `{ ...existing.receipt, committedSequence: this.committed, replayed: true }` without double-applying events or fencing the writer.
     - Mismatched `contentDigest` (or missing): throws `ManagedSessionConflictError` without latching `this.writeFailure`.
   - `commitDomainRecord` guards against an impossible non-domain replay receipt before returning.

## Risks and Mitigations

| Risk                                                                                               | Mitigation                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dense `events[sequence - 1]` indexing breaks after delta eviction                                  | Replace all direct index reads with `eventAtSequence` / binary-search range helpers whenever `hasEvictedDeltas` is true; keep O(1) fast path when dense.                           |
| Live `events/push` or SSE immediately after `turn.settled` triggers Store reads                    | Move live settled deltas into a process-shared 32 MiB bounded `ManagedRecentDeltaCache` so immediate tail drains hit in-memory while memory remains hard-capped.                   |
| Takeover recovery (`retractOriginal`) misses deltas                                                | Only evict `message.delta` for turns that have a committed `turn.settled`; unsettled turns always keep all deltas in `this.events`.                                                |
| Evicted ordinary transaction retry gets HTTP 409 from `JournalCommit.replay` and fences the writer | Distinguish `managed_session_idempotency_conflict` as a rollbackable error, resolve via `GET /transactions:lookup`, and never latch `writeFailure` on idempotency replay/conflict. |
| Cold-load old `/transcript` or old `Last-Event-ID` hits evicted deltas                             | `readCommittedEvents` detects sequence gaps and fetches the exact page via `HttpManagedSessionJournalHandle.readCommittedEvents` using sparse revision anchors.                    |
| Local JSONL standalone CLI regression                                                              | Eviction activates only when the journal handle advertises `readCommittedEvents` / `lookupTransaction`, leaving local JSONL untouched.                                             |

## Validation Plan and Acceptance Criteria

- **Unit tests (`packages/core`, `packages/cli`)**:
  - Event interning shares `sessionKey` and `subject` references without altering event equality or validation.
  - Settled `message.delta` eviction on both cold open and live `turn.settled`: unsettled turn deltas remain in `eventsInSequenceRange` (takeover `retractOriginal`), `streamedDeltaMessageIds` remains accurate across eviction, immediate tail reads hit `ManagedRecentDeltaCache` with 0 Store reads, and cold-cursor reads seamlessly fetch evicted deltas from Store with no sequence gaps.
  - Transaction index split & Store lookup: `committedExtensionOperationByCommandId` resolves in O(1), evicted ordinary transaction retries with same digest return `replayed: true` without double-applying or fencing, retries with different digest throw `ManagedSessionConflictError` without fencing, and `expectedSequence` / `eventId` pre-checks resolve evicted replays via `lookupTransaction`.
  - `HttpManagedSessionJournalHandle` tests for `readCommittedEvents` (anchor seek, multi-page, SHA-256 tamper rejection, contiguity check) and `lookupTransaction` (hit, miss, tamper rejection, `managed_session_idempotency_conflict` non-fencing).
  - `HostedSession` observation-routes (`/events`, `/transcript`), `event-ingest`, and `turn.ts` (`admissions` cap + durable fallback) tests.
- **Heap verification**:
  - Re-run the exact Node 24 heap profiler on both 200-session workloads and verify >75% reduction on delta-heavy sessions and >65% reduction on tool-heavy sessions, plus flat heap across additional live turns.
- **Full repo checks**:
  - `npm run build`, `npm run typecheck`, targeted `vitest` suites in `packages/core` and `packages/cli`, `npm run lint`, and two consecutive clean self-audit passes.

## Open Questions

- Whether `ManagedRecentDeltaCache` size (32 MiB default) or `DEFAULT_MAX_ORDINARY_TRANSACTIONS` (64 default) later needs an environment variable override; left fixed for simplicity until field benchmarks show a need.
