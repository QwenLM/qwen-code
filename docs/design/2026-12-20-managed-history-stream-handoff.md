# Managed Agent History-to-Stream Handoff

[English](2026-12-20-managed-history-stream-handoff.md) | [简体中文](2026-12-20-managed-history-stream-handoff.zh-CN.md)

**Status:** Implemented (local focused H2, MySQL 8.4, Checkstyle, and SpotBugs verified; full CI gates pending)  
**Date:** 2026-12-20  
**Tracking:** `#21539`

## Problem Statement

With delta materialization pacing (`#19959`), continuing `item.output_text.delta` and `item.reasoning.delta` events on the same content part accumulate in `ma_public_event` for up to `qwen.managed-agent.events.delta-materialize-delay` (default `2s`) before `MessageMaterializer` projects them into `ma_message`. This reduces background write amplification by an order of magnitude.

However, the ACP `session/load` path (`ManagedAcpController.deliverSessionLoad`) currently calls `ManagedAgentService.listPublicItems`, which invokes `AgentMessageProjection.findMessagePage(..., backward = false)`. By contract, an uncursored forward read (`!backward && cursor == null`) rejects any session with `covered_sequence < last_sequence` using retryable `503 message_projection_pending` so forward exports never return incomplete history. As a result, `ManagedAcpController.loadItemsPage` retries every `50ms` up to a `3s` deadline:

- A client reconnecting during an active streamed answer waits up to ~2s before receiving the first history frame.
- Each `50ms` retry performs authorization (`requireReadableSession`), opens a `REPEATABLE_READ` transaction (`ma_session` + `ma_event_stream`), and checks `store.isControlWriterActive`, amplifying a single `session/load` into ~160–200 redundant SQL reads.
- Under continuous `200ms` delta commits, if a continuing delta commits right after a `2s` materialization batch finishes and before the next `50ms` poll, `loadItemsPage` can miss the brief `covered_sequence == last_sequence` window and fail at its `3s` deadline.

Additionally, naively skipping the `covered_sequence < last_sequence` check on forward paging exposes three subtle correctness hazards:

1. **Multi-page live-body drift**: `MessagePosition` pins item membership (`first_sequence <= through`), while each page reads live `ma_message` rows in its own `REPEATABLE_READ` transaction. If background materialization runs between Page 1 (`through = C1`) and Page $k$ (`covered = C2 > C1`) and mutates an existing item (e.g., appending deltas to the active assistant message or updating an active `tool_call`), Page $k$ returns post-`C1` content while the event stream resumes after `C1`, causing duplicate text or out-of-order frames across interleaved tool calls.
2. **ACP stream non-renderable tail events**: `ManagedAcpFrames.event(...)` does not emit `user_message_chunk` for `turn.accepted`, `item.input.added`, or `user_shell.completed`, and `serveSessionStream` forwards turn events only for a single `binding.promptTurnId()`. Handing off over an unmaterialized tail containing those events or multiple turns would silently drop history.
3. **Active-turn completion race**: `deliverSessionLoad` previously called `findActiveTurnId` _after_ replaying all history pages. If the active Turn completed between Page 1 and `bindSession`, `adoptTurnId` became `null` and `serveSessionStream` silently dropped all remaining deltas and the terminal event after `through`.

## Goals

- Provide a dedicated chronological history-to-stream handoff read for Java callers (`EventProjectionStore`, `ManagedAgentStore`, `ManagedAgentService`) and the built-in ACP `session/load` adapter.
- Eliminate the ~2s first-page wait and repeated `50ms` polling SQL reads during active paced streaming while retaining `#19959` batched materialization writes untouched.
- Guarantee exact chronological history through Page 1's established `throughSequence`, composable without gaps or duplicate text with the public event suffix `(throughSequence, ∞]`—including when deltas commit or materialize and modify active items between pages.
- Preserve replay-floor protection (`covered_sequence < replay_floor_sequence` → `503 message_projection_pending`), cursor scoping and projection-version invalidation (`409 message_projection_changed`), and a bounded fail-closed path when safe handoff is impossible.
- Preserve the existing forward export freshness contract (`GET /v1/agents/sessions/{id}/items` and `POST /api/agent/web-shell/v1/sessions/export/query` continue returning `503 message_projection_pending` while `covered_sequence < last_sequence`).

## Non-Goals

- Changing `V1__managed_schema.sql`, OpenAPI routes, WebShell generated types, or `delta-materialize-delay` write batching.
- Reintroducing persisted `ma_snapshot` tables, process-local history caches, or synchronous on-demand materialization on read paths.
- Holding a database transaction open across multiple page calls or SSE network writes.

## Proposed Solution

### 1. Contracts (`StoreModels`, `EventProjectionStore`)

Add immutable handoff models in `StoreModels`:

- `UnprojectedTail(boolean truncated, Set<String> eventTypes, Set<String> turnIds)` with `UnprojectedTail.EMPTY`.
- `MessageHandoffPage(List<ItemRecord> items, Map<String, Map<String, Object>> usage, boolean hasMore, String nextCursor, long coveredSequence, long throughSequence, long lastSequence, String activeTurnId, UnprojectedTail unprojectedTail)`.

Add `findMessageHandoffPage(String tenantId, String sessionId, String cursor, int limit)` to `EventProjectionStore` and expose it on `ManagedAgentStore` under `@Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true, isolation = Isolation.REPEATABLE_READ)`. Keep existing `findMessagePage(...)` methods unchanged.

### 2. Persistence (`MessageHandoffReader` / `MessageHandoffRewind`)

Keep `AgentMessageProjection` within its `ClassSizeRatchetTest` ceiling (819 lines) by extracting the handoff read and drifted-item reconstruction into dedicated package-private collaborators in `com.alibaba.qwen.code.managedagent.persistence`.

#### Page 1 (`cursor == null`)

- Validates session existence and `limit` (`1..100`). For H2 history pages the session lookup opens `ma_message`, `ma_resource`, `ma_public_event`, and `ma_turn` with always-false left joins inside the same `REPEATABLE_READ` transaction (see [the snapshot design](2026-12-25-managed-message-page-snapshot.md)).
- Reads `ma_event_stream` (`covered_sequence`, `projection_version`, `last_sequence`, `replay_floor_sequence`) together with the active `turn_id` (the newest `ma_turn.status IN ('ACCEPTED', 'RUNNING', 'CANCELLING')` among the Session's 20 most recent Turns, the same window `findActiveTurnId` searches; `idx_ma_turn_session_created` has no status column, so an unbounded search would scan an idle Session's whole Turn history).
- If `covered < replay_floor_sequence`, throws retryable `503 message_projection_pending`.
- Does **not** reject `covered < last_sequence`.
- When `covered < last_sequence`, performs one bounded lightweight scan of `(covered, last]` (`SELECT event_type, turn_id FROM ma_public_event ... LIMIT 257`, no `data_json` reads) using `uk_ma_public_event_business_key` to populate `UnprojectedTail`. When `covered == last`, skips the query and returns `UnprojectedTail.EMPTY`.
- Selects bounded chronological candidates via `MessagePageCandidates.find` (`first_sequence <= covered`) with the existing `8 MiB` byte budget and loads selected `ma_message` rows. Because Page 1 reads `ma_event_stream` and `ma_message` in one `REPEATABLE_READ` snapshot, every returned item satisfies `item.lastSequence() <= covered`.
- Encodes continuation cursors as `MessagePosition` with **`version = 2`** and `backward = false`, preventing cross-mode cursor reuse with existing `version = 1` export or backward cursors (`400 invalid_message_cursor`).

#### Page $k$ ($k \ge 2$, `cursor != null`)

- Decodes and validates the `version = 2` handoff cursor: scope, `backward == false`, `projection_version` match (`409 message_projection_changed` on rebuild), `through <= covered`, and `sequence <= through`.
- Enforces `covered >= replay_floor_sequence` (`503 message_projection_pending`) **and** `position.through() >= replay_floor_sequence`. If the durable replay floor has overtaken `through`, fails closed with `409 message_projection_changed` because resuming events after `through` would fail with `ReplayCursorExpired`.
- Selects bounded items with `first_sequence <= through` using `MessagePageCandidates.find`. Any newly created item with `first_sequence > through` is automatically excluded.
- **Fast path**: If every selected item satisfies `item.lastSequence() <= through`, returns the rows directly with zero extra queries. Because `projection_version` is unchanged and every mutation to `ma_message` advances `last_sequence`, no item with `last_sequence <= through` could have been altered after `through`.
- **Bounded drifted-item reconstruction** (only when one or more rows on Page $k$ satisfy `item.lastSequence() > through`):
  - Bounds the drift span to `covered - through <= 1024` and fetches `(through, covered]` from `ma_public_event` via `uk_ma_public_event_business_key` (`LIMIT 1025`). Verifies contiguous sequence numbers `through + 1 .. covered` (no permanent gap and no `stream.reconciled`); otherwise fails closed with `409 message_projection_changed`.
  - **Assistant `message` items** (`type = "message"`, `role = "assistant"`): walks matching `item.output_text.delta`, `item.reasoning.delta`, and turn-terminal events in `(through, covered]` in reverse order, verifying `part.text().endsWith(deltaText)` before stripping each delta, removing parts created after `through` once emptied (`part.firstSequence == event.sequence`), restoring `status = "in_progress"` if settled after `through`, and clamping `lastSequence` to `<= through`. `revision` and `updatedAt` keep their live values. ACP frames read only a text part's `updatedAt`, as the [message time](2026-12-24-managed-turn-usage-and-duration.md); a rewound part can show a later time until the event suffix delivers the text that set it. Works identically for inline `parts_json` and `>64 KiB` `ma_resource` bodies, part switches (`reasoning` → `output_text`), and `text → tool_call → text`.
  - **Non-assistant drifted items** (`tool_call`, user `message`): if `item.firstSequence() > replay_floor_sequence`, reads turn events in `[item.firstSequence(), through]` via `idx_ma_event_turn` (`LIMIT 1025`) and replays matching events in memory using the exact same projection rules as `AgentMessageProjection` (`materializeTool` / `materializeInput` / `settleTurnItems`).
  - **Fail-closed bound**: Any invariant failure (gap, `stream.reconciled`, suffix mismatch, event cap exceeded, unexpected event type, or non-assistant item with `firstSequence <= replay_floor_sequence`) throws `409 message_projection_changed`.

### 3. Control Plane (`ManagedAgentService`)

Expose a Java-only service API without modifying `ApiModels`, OpenAPI, or existing HTTP routes:

- `StoreModels.MessageHandoffPage` record (`items`, `usage`, `hasMore`, `nextCursor`, `coveredSequence`, `throughSequence`, `lastSequence`, `activeTurnId`, `unprojectedTail`).
- `ManagedAgentService.listPublicItemsForHandoff(tenantId, actorId, sessionId, cursor, requestedLimit)`: enforces `requireReadableSession` and `limit(requestedLimit)` and delegates to `store.findMessageHandoffPage`.
- Keep `listPublicItems` and `exportPage` completely unchanged.

### 4. ACP Adapter (`ManagedAcpController`)

Update `deliverSessionLoad` and `loadItemsPage` to use `sessions.listPublicItemsForHandoff`:

- On Page 1 (`cursor == null`), prove ACP suffix composability before accepting a lagging projection (`coveredSequence < lastSequence`):
  - Composable iff `activeTurnId != null`, `!unprojectedTail.truncated()`, `unprojectedTail.eventTypes()` contains none of `{"turn.accepted", "item.input.added", "user_shell.completed", "stream.reconciled"}`, and every entry in `unprojectedTail.turnIds()` equals `activeTurnId` (turn-less `item.*`/`turn.*` events record an empty sentinel `""` so they never match).
  - For active continuing deltas (the 2s pacing window), composability holds on attempt #1 → **0 retries, 0 sleeps**.
  - When a non-streamable or multi-turn event is unprojected (all of which reset `projection_due_at = 0` and immediately wake `MaterializePassTrigger`), `loadItemsPage` falls back to its existing bounded `50ms` retry loop (`3s` deadline) and fails closed with `503 message_projection_pending` if projection remains stuck.
- Capture `activeTurnId` from Page 1's snapshot (falling back to `findActiveTurnId` only if Page 1 did not observe one and no unprojected suffix existed, preserving existing mock behavior where needed, while guaranteeing an active Turn seen at Page 1 is still adopted even if it settles before `bindSession`). If that Turn settles and a newer Turn starts before `bindSession`, the binding still follows the Page 1 Turn: switching would drop the Page 1 Turn's post-cut events, which the handoff leaves to the stream, and a binding never follows a later Turn it did not prompt or adopt, so the newer Turn appears on the next load either way.

## Design Decisions & Rationale

1. **Dedicated handoff API instead of changing `listPublicItems`**: Keeps forward export freshness guarantees intact and avoids breaking HTTP/OpenAPI/WebShell contracts.
2. **Cursor `version = 2` on `MessagePosition`**: Enforces strict mode separation across export, backward transcript, and forward handoff cursors with minimal code and zero serialization format changes.
3. **Exact in-transaction reconstruction of drifted items rather than reject-only**: Streaming callers such as ACP `session/load` flush Page 1 frames to SSE immediately to minimize time-to-first-frame; rejecting Page 2 on background materialization would force stream drops or unbounded buffering. Reverse suffix rewind for assistant messages reads only the tiny `(through, covered]` delta window (typically 1–10 rows) rather than the full Turn history, while keeping a strict bounded fail-closed fallback.
4. **ACP composability check via `UnprojectedTail` metadata**: Keeps `contracts` and `persistence` agnostic of ACP frame-rendering rules while letting ACP prove suffix safety in one lightweight indexed query (only when `covered < last`) without reading `data_json`.

## Constraints & Risks

- **H2 vs MySQL `REPEATABLE_READ`**: MySQL InnoDB snapshots all tables on the first `SELECT`; H2 snapshots each table at first access. The shared history-page session lookup opens `ma_message`, `ma_resource`, `ma_public_event`, and `ma_turn` with always-false left joins on H2 so every later read in the transaction sees one cut (see [the snapshot design](2026-12-25-managed-message-page-snapshot.md)). Real MySQL 8.4 integration tests verify actual InnoDB behavior and query plans.
- **Bounded rewind limit (`1024` events)**: If >1024 events materialize between two consecutive pages of one load, Page $k$ fails closed with `409 message_projection_changed` instead of performing unbounded work.
- **A `409` after Page 1 does not restart the load cleanly**: once ACP `session/load` has sent frames, any error ends the control stream (the existing mid-load failure path). On reconnect, `session/load` runs again from a new Page 1 cut and skips the frame offsets already delivered, so the items in those frames keep their older state. Any mid-load interruption already behaves this way; the handoff keeps its own `409` rare (a gap, a reconciliation, or more than 1024 events between two pages of one load) rather than making the resume exact.
- **Class-size ratchet**: `AgentMessageProjection` shares page selection and row fetch with the handoff reader through `MessagePageCandidates`, lowering its ceiling from 819 to 797 lines; new handoff logic lives in `MessageHandoffReader` / `MessageHandoffRewind`.

## Validation Plan & Acceptance Criteria

- **Before/After benchmark (H2 and MySQL 8.4)**: Seed multi-page history, start a Turn, materialize the first text delta, append continuing deltas every `200ms` under default `2s` pacing, run loads at multiple offsets across the pacing window vs an idle Session, and report p50/p95 time to first history frame and load completion, pending retries, SQL reads per load, and materialization writes per Turn separately.
- **Controlled interleaving tests (H2 and MySQL 8.4)**:
  - Delta commits after Page 1 without materializing → chronological history + event suffix through terminal with zero gaps or duplicates.
  - Delta commits and materializes between Page 1 and Page 2, mutating the active assistant message in place (inline and `>64 KiB` `ma_resource`, reasoning→output_text switch, `text → tool_call → text`, Turn settlement between pages) → chronological history + event suffix through terminal with zero gaps or duplicates.
  - Active `tool_call` receives `item.tool_result.updated` between Page 1 and Page 2 → reconstructed to `<= through` and completed via event suffix without gaps or duplicates.
  - Active Turn completes between Page 1 and ACP `bindSession` → still adopted at `throughSequence` so remaining deltas and `adoptedTurnSettled` are delivered.
  - Rewind equivalence: after an assistant message (new parts, settle), a tool call (result with a skipped stale `projection_revision`), a settle-only tool call, and a redelivered user input all drift between pages, re-reading the same pages with the same cursor returns exactly the rows read at the cut.
- **Guardrail & regression tests**:
  - `covered < replay_floor_sequence` → `503 message_projection_pending`.
  - Replay floor advances past `through` between pages → `409 message_projection_changed`.
  - Projection rebuild (`projection_version` increment) between pages → `409 message_projection_changed`.
  - A gap, a `stream.reconciled`, or more than 1024 events inside the drift → `409 message_projection_changed`; an unprojected tail longer than 256 events is flagged `truncated`.
  - Cross-mode cursor reuse (`version = 1` vs `version = 2`) → `400 invalid_message_cursor`.
  - Forward export (`listPublicItems` / `exportPage`) still returns `503 message_projection_pending` when `covered < last`.
  - ACP blocks briefly (and bounds failure at `503`) when unprojected tail has `turn.accepted`, `item.input.added`, `user_shell.completed`, `stream.reconciled`, multiple turns, or an already-settled turn.
- **Static & architecture gates**: `ClassSizeRatchetTest`, `ModuleArchitectureTest`, Checkstyle (both executions), SpotBugs, and focused MySQL 8.4 Failsafe ITs.

### Local Verification Summary

- **Focused H2 unit, ACP, architecture & ratchet suites (all passed)**:
  - `ManagedMessageHandoffTest` (10/10)
  - `ManagedAcpSessionLoadHandoffTest` (4/4)
  - `ManagedHandoffBenchmarkTest` (1/1, default compact mode; full 2s-pacing mode passed)
  - `ManagedAgentAcpIntegrationTest` (50/50), `ManagedAgentAcpMultiNodeTest` (3/3)
  - `ManagedMessagePagingTest` (10/10), `ManagedSnapshotNumericPagingTest` (7/7), `DeltaMaterializationPacingTest` (5/5)
  - `ClassSizeRatchetTest` (1/1), `ModuleArchitectureTest` (1/1)
- **Real MySQL 8.4.13 Failsafe integration suites (all passed)**:
  - `ManagedMessageHandoffMySqlIT` (12/12, the review-round additions on MySQL 8.4.4, including `EXPLAIN` confirming `uk_ma_public_event_business_key` without filesort on a 200-event multi-type session and the active-Turn lookup walking `idx_ma_turn_session_created` without filesort)
  - `DeltaMaterializationPacingMySqlIT` (6/6)
  - `ManagedAgentPackagingIT` (3/3)
- **Static analysis**:
  - `checkstyle:check` and `checkstyle:check@runtime-broker-checkstyle`: 0 violations across all 15 modules (including `verification`).
  - `spotbugs:check`: 0 findings across all 14 production modules.
- **Full 2s default-pacing benchmark (`-Dqwen.handoff.benchmark.full=true`, `pacing=2000ms`, `delta=200ms`, 60 historical items / 2 ACP pages, 5 window offsets)**:
  - `idle-after`: first-page `p50 = 2.4ms` / `p95 = 15.8ms`, load complete `p50 = 3.5ms` / `p95 = 24.1ms`, `avgRetries = 0.0`, `avgSqlReads = 8.0`, `timeouts = 0`
  - `stream-before` (legacy `findMessagePage` + 50ms polling, 3s deadline): first-page `p50 = 2750.2ms` / `p95 = 3044.3ms`, load complete `p50 = 2752.6ms` / `p95 = 3044.3ms`, `avgRetries = 48.4`, `avgSqlReads = 101.6`, `timeouts = 2/5`, `matWrites/turn = 7`
  - `stream-after` (`findMessageHandoffPage`): first-page `p50 = 5.3ms` / `p95 = 6.9ms`, load complete `p50 = 8.4ms` / `p95 = 9.3ms`, `avgRetries = 0.0`, `avgSqlReads = 9.0`, `timeouts = 0/5`, `matWrites/turn = 6`
- **Pending CI gates**: Full reactor unit suite, full `mysql-integration` suite, `HostedAcpIT`, and `fault-gates` remain required in CI before final acceptance.
