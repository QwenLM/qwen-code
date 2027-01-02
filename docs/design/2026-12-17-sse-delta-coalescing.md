# SSE Adjacent Text Delta Coalescing

[English](2026-12-17-sse-delta-coalescing.md) | [简体中文](2026-12-17-sse-delta-coalescing.zh-CN.md)

**Status:** Implemented
**Date:** 2026-12-17
**Scope:** `packages/cli/src/serve/routes/sse-delta-coalescer.ts`, `sse-events.ts`, `sse-events-multiplex.ts`

## 1. Background and Motivation

Both single-session SSE (`GET /session/:id/events`) and multiplexed SSE (`GET /events/multiplex`) forward `EventBus` events as JSON-encoded SSE frames (`id: ...\nevent: ...\ndata: ...\n\n`). During fast token streaming or replay catch-up, each short `agent_message_chunk` or `agent_thought_chunk` carries roughly 220–260 bytes of JSON envelope overhead for a few bytes of text. High token rates amplify:

- Server-side `JSON.stringify` and socket `res.write` syscall frequency;
- HTTP chunked transfer framing and network payload volume;
- Client-side `EventSource` parsing, reducer dispatches, and React commit cycles across Web Shell and SDK consumers.

Although the ACP child emitter (`StreamDeltaCoalescer` in `packages/cli/src/acp-integration/session/emitters/stream-delta-coalescer.ts`) already micro-batches upstream chunks on ACP-emitted paths, the daemon SSE egress also serves direct `EventBus` publishers, hosted/virtual subagent streams, burst catch-up replay, and multiplexed multi-session streams. Adding an egress-side coalescer at the SSE route boundary reduces wire frame pressure uniformly across all SSE subscribers without altering `EventBus` ring storage, replay cursors, or wire protocol schemas.

Because the ACP emitter already batches at a 24 ms / 4 KiB cadence, holding every idle batch for an extra 12 ms at SSE egress would add latency with zero frame reduction on that path. The egress coalescer therefore uses an **idle-state leading-edge macrotask flush (`0 ms`) + active-stream bounded window (`windowMs`, default `12 ms`)**: when a delta arrives while idle (`>= windowMs` since the last settled delta emit, or on the first delta), a `0 ms` timer lets any same-tick `EventBus` burst fold into a single frame before flushing with `~0 ms` added hold; subsequent deltas arriving within `< windowMs` (rapid streams or post-`drain` backpressure) enter the `windowMs` coalescing window. Operators can still tune or disable the window with `QWEN_SERVE_SSE_COALESCE_MS` (`0` disables coalescing).

### Non-Goals

- Do not introduce a new SSE event type or break the existing `BridgeEvent` wire contract; coalesced frames only add optional `_meta.firstEventId` and `_meta.coalescedCount` provenance keys on the existing envelope.
- Do not mutate `BridgeEvent` instances stored in `EventBus` or shared across subscribers.
- Do not add user-facing settings UI or new HTTP query parameters; runtime tuning stays an operator escape hatch via `QWEN_SERVE_SSE_COALESCE_MS`.

## 2. Coalescing Invariants

Coalescing is implemented in a dedicated pure/stateful module (`packages/cli/src/serve/routes/sse-delta-coalescer.ts`) wired into both `sse-events.ts` and `sse-events-multiplex.ts`.

### Eligibility Predicate

An incoming `BridgeEvent` is eligible for coalescing only when **all** of the following hold:

1. `event.type === 'session_update'`, `event.id` (if present) is a finite number, and `event._meta` (if present) is a plain object whose optional `serverTimestamp` is a finite number.
2. `event.data` is a plain object containing a plain object `update` with `update.sessionUpdate` equal to `'agent_message_chunk'` or `'agent_thought_chunk'`.
3. `update.content` is a plain object with `content.type === 'text'`, `typeof content.text === 'string'`, and `content.text.length > 0` (empty-text sentinel/metadata frames are never buffered).
4. `update._meta`, if present, is a plain object containing **only allowlisted attribution keys**: `parentToolCallId`, `subagentType`, `agent`, `backgroundTurn`, `timestamp`.
   - Using an allowlist (fail-closed) guarantees that discrete or cumulative frames carried on `agent_message_chunk._meta`—such as `usage`, `timing`, `durationMs`, `apiErrors`, `apiRetries`, `stopHookLoop`, `goalState`, `goalStatus`, `qwenDiscreteMessage`, `source` (`stop_hook_notice`, `background_task_completed`, `background_notification_turn_started`, `slash_command`), `promptCancelled`, `localCommandId`, or future control keys—are never delayed or folded.

### Adjacent Equivalence

Two adjacent eligible events `prev` and `next` coalesce into one batch only when:

- `prev.v === next.v`, `prev.promptId === next.promptId`, `prev.originatorClientId === next.originatorClientId`;
- `id` presence matches and, when numeric, is strictly contiguous (`(next._meta.firstEventId ?? next.id) === prev.id + 1`) so coalescing never folds across an upstream gap and `_meta.firstEventId..id` stays an exact contiguous range;
- Extra top-level properties outside the known envelope keys match by `isDeepStrictEqual`;
- Envelope `_meta` properties other than `serverTimestamp`, `firstEventId`, and `coalescedCount` match by `isDeepStrictEqual`;
- `data.sessionId` and all `data` keys other than `update` match by `isDeepStrictEqual`;
- `update.sessionUpdate` and all `update` keys other than `content` (including `update._meta`) match by `isDeepStrictEqual`;
- All `content` keys other than `text` (such as `annotations`) match by `isDeepStrictEqual`;
- Adding `Buffer.byteLength(next.text, 'utf8')` does not exceed `maxCoalescedBytes` (default `16 KiB`).

### Immutability

- When a batch contains a single event, the original object is emitted directly without cloning.
- When two or more events fold together, `buildMergedDeltaEvent` constructs a fresh shallow chain (`event`, `data`, `update`, `content`, `_meta`) with `text = texts.join('')`, never mutating any shared `EventBus` or replay-ring object.

## 3. Zero-Delay Flush Boundaries

The coalescer only holds text deltas inside the short window (`default 12ms`). The following boundaries flush any pending batch immediately (`0ms`) and emit the boundary strictly after the flushed batch settles:

- Any non-delta event (`tool_call`, `tool_call_update`, `permission_request`, `replay_complete`, `turn_complete`, `turn_error`, `session_closed`, `session_died`, `client_evicted`, etc.).
- Any delta frame carrying non-allowlisted `update._meta` (e.g., token usage, prompt cancellation, goal cards, stop-hook notices, discrete messages) or empty `content.text`.
- Any incompatible adjacent delta (e.g., switching between `agent_thought_chunk` and `agent_message_chunk`, changing `sessionId`, `promptId`, `originatorClientId`, `parentToolCallId`, or content annotations).
- Payload cap reached: if a single delta is `>= maxCoalescedBytes` it flushes the prior batch and emits immediately; if appending reaches `>= maxCoalescedBytes` the batch flushes immediately.
- Iterator completion (`next.done`) and iterator errors (`catch (err)` before emitting `stream_error`), provided the response is still writable and not aborted.

## 4. `Last-Event-ID`, Timestamps, and Telemetry Semantics

- **`Last-Event-ID` monotonicity:** A coalesced batch retains `id = max(id_1, ..., id_k)`—the ID of its final folded source event. Reconnecting with `Last-Event-ID: id_k` resumes from `id_k + 1` with zero dropped or duplicated text.
- **Wire `_meta.serverTimestamp`:** The emitted frame carries `latestServerTimestamp = max(ts_1, ..., ts_k)`, aligned with `id = maxId`.
- **Coalesced range provenance (`_meta.firstEventId` and `_meta.coalescedCount`):** Whenever 2 or more source deltas are folded into one frame, `_meta.coalescedCount` records the exact number of folded source events (`>= 2`), and when numeric IDs are present, `_meta.firstEventId` records the first folded source event's ID so `_meta.firstEventId..id` forms an exact contiguous range of length `_meta.coalescedCount`. Uncoalesced single frames omit both keys. Strict clients can validate contiguous sequences and reconcile `replay_complete.replayedCount` against the sum of `_meta.coalescedCount ?? 1`.
- **Lag telemetry accuracy:** Alongside the emitted `BridgeEvent`, `emit(event, meta)` passes `SseCoalescerEmitMeta` containing `{ earliestServerTimestamp }`. `sse-events.ts` computes `maxLivePublishToWriteSettledMs` against `meta.earliestServerTimestamp ?? event._meta?.serverTimestamp`, ensuring the reported worst-case live publish-to-write-settled lag accurately includes any coalescing window wait rather than being masked by the batch's newest event timestamp.
- **Per-record `update._meta.timestamp`:** Two otherwise-compatible deltas may carry distinct per-record `update._meta.timestamp` values (for example virtual-subagent transcript messages); the timestamp is excluded from the compatibility check so they coalesce, and the merged frame keeps the base event's `update._meta`.
- **Replay-to-live boundary:** Because `replay_complete` is a non-delta boundary, all replayed historical deltas flush and settle while `liveTimingEnabled === false`. Only after `replay_complete` settles does `liveTimingEnabled` flip to `true`, so historical replay timestamps never taint live lag telemetry.
- **`eventFramesWriteSettled` & `lastEventIdWritten`:** Incremented/updated only after `writeWithBackpressure` resolves `'settled'`, matching actual wire frames written and the exact last ID delivered to the socket.

## 5. Serial Write Chain, Backpressure, Multiplex Isolation, and Teardown

### Single-Flight Serial State Machine

All operations inside `createSseDeltaCoalescer`—caller `push()`, caller `flush()`, and timer-triggered background flushes—execute through a single strict FIFO promise chain (`opChain`):

- **Zero write overlap and strict ordering:** At most one `options.emit()` call is ever in flight. If a timer flush is blocked on socket `drain` backpressure, subsequent `push()` (whether boundary or delta) and `flush()` calls queue behind it on `opChain`. A non-delta boundary can never leapfrog a delayed delta, and a duplicate flush of the same `pending` batch is impossible because `takePending()` clears `timer` and `pending` synchronously inside the serialized step.
- **True upstream backpressure propagation:** While a timer-triggered write is waiting on `drain`, the next `push()` awaits `opChain` instead of accepting new deltas and stacking unbounded promises behind the socket. Backpressure therefore propagates back to the `for await` loop and `EventBus` bounded queue (`maxQueued` / `maxQueuedBytes`), preserving `slow_client_warning` and `client_evicted` semantics.
- **No premature timer arming under backpressure:** On an incompatible delta or payload-cap rollover, `push()` awaits the drained prior batch to settle before arming a fresh timer for the new delta.

### Error Handling and Unhandled Rejection Safety

- `opChain` always absorbs rejections on its internal link (`run.then(() => undefined, () => undefined)`) while returning the original promise to foreground callers (`push`/`flush`).
- Background timer flushes catch errors inside `opChain`, set `closed = true`, latch `deferredError` (surfaced once on the next foreground `push()`/`flush()` if not already disposed), and invoke `onBackgroundError` / `onBackgroundClosed` inside defensive `try/catch` guards.
- In `sse-events.ts`:
  - `onBackgroundClosed` invokes `cleanup()` (which disposes the coalescer and aborts the iterator). On `next.done`, checking `!abort.signal.aborted` and `flushOutcome === 'closed'` prevents a closed/aborted stream from being misattributed as `source_complete`.
  - `onBackgroundError` ensures `closeReason` is attributed (`socket_error` if not already set and response is closed/destroyed, else `iterator_error`) before calling `cleanup()`.
  - `onSubscriberDiagnostic` (`event_bus_evicted`) and `cleanup()` both dispose the coalescer synchronously before tearing down the socket, canceling any armed timer (also marked `.unref()`).

### Multiplex Isolation and `DELETE` Unsubscribe

- Each subscription on `/events/multiplex` owns an independent `SseDeltaCoalescer` instance, preventing any cross-session batch mixing.
- All subscriptions share the physical stream's `writeChain` so wire frames remain strictly serialized across sessions.
- On `DELETE /events/multiplex/:streamId/subscriptions/:subscriptionId`:
  1. `sub.abort.abort()` synchronously triggers `coalescer.dispose()`, clearing the armed timer and discarding buffered pending deltas immediately (no ghost frame after unsubscribe).
  2. `stream.write(frame, countEventFrame, subAbort.signal)` threads `subAbort.signal` into `doWrite`. If a timer-flushed frame for the unsubscribed session was already queued behind another session's `drain` backpressure in `writeChain`, `doWrite` checks `signal?.aborted` before calling `res.write` and returns `'closed'` without emitting a ghost frame, while sibling sessions continue unaffected.
  3. Physical write rejections in a subscription's `emit` (excluding subscription-local abort) invoke `stream.cleanup('socket_error')` so broken physical sockets tear down cleanly without stalling idle iterators.

## 6. Configuration and Rollback

| Surface              | Constant / Key                                                 | Default                | Bounds & Behavior                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment variable | `QWEN_SERVE_SSE_COALESCE_MS` (read via `snapshotProcessEnv()`) | `12` ms                | `0` disables coalescing (pass-through); positive integers clamp to `[1, 1000]` (`MAX_SSE_COALESCE_WINDOW_MS`); empty, negative, non-integer, `NaN`, or `Infinity` fall back to `12` ms. |
| Embed/test seam      | `RegisterSseEventsRoutesDeps.sseCoalesceWindowMs`              | `undefined` (uses env) | `<= 0` returns `0`; non-finite (`NaN`, `±Infinity`) falls back to `12` ms; finite positive values floor and clamp to `[0, 1000]`.                                                       |
| Embed/test seam      | `RegisterSseEventsRoutesDeps.sseCoalesceMaxBytes`              | `16384` (16 KiB)       | Positive finite values (`>= 1`) floored; otherwise `16 KiB`.                                                                                                                            |

Setting `QWEN_SERVE_SSE_COALESCE_MS=0` provides an immediate zero-code rollback to per-event SSE framing with zero timer allocation.

## 7. Verification and Benchmark Evidence

### Real HTTP Benchmarks (Freshly Built `packages/cli/dist`, `GET /session/:id/events`)

| Scenario                                                   | `windowMs`         | Source Events | Wire Frames | Frame Reduction | Wire Bytes / Outcome        | Final `Last-Event-ID` |
| ---------------------------------------------------------- | ------------------ | ------------- | ----------- | --------------- | --------------------------- | --------------------- |
| 1,000-token burst (`maxQueued=2048`)                       | `0` (pass-through) | 1,000         | 1,000       | 0.0%            | 248,799 B (0.0%)            | `1000`                |
| 1,000-token burst (`maxQueued=2048`)                       | `12` (default)     | 1,000         | 1           | 99.9%           | 2,262 B (-99.1%)            | `1000`                |
| 200-token paced stream (2 ms cadence)                      | `0` (pass-through) | 200           | 200         | 0.0%            | 50,089 B (0.0%)             | `200`                 |
| 200-token paced stream (2 ms cadence)                      | `12` (default)     | 200           | 34          | 83.0%           | 9,265 B (-81.5%)            | `200`                 |
| ACP `StreamDeltaCoalescer` (60 tokens @ 5 ms, 24 ms/4 KiB) | `0` vs `12`        | 13 batches    | 13 vs 13    | 0.0% (no hold)  | first wire `0.75 vs 1.4 ms` | byte-exact            |
| Slow-drain queue pressure (`maxQueued=16`, 48 @ 1 ms)      | `0` vs `12`        | 48            | 3 vs 4      | n/a (evicted)   | `evicted` vs `0 evictions`  | `3` vs `48`           |

All runs verified byte-exact reconstructed text and monotonic final `Last-Event-ID`.

### Automated Test Coverage

- `packages/cli/src/serve/routes/sse-delta-coalescer.test.ts`: Window env/override clamping (`0`, `-5`, `NaN`, `Infinity`, `1001`, `9999999`, 400-digit overflow), 1,000-token burst reduction (`>= 70%`), `Last-Event-ID` and `earliestServerTimestamp` metadata, 0 ms boundary flushes, deep-freeze immutability, attribution allowlist / discrete-frame fail-closed matrix, UTF-8 byte cap, `windowMs=0` pass-through, `dispose()` timer cleanup, slow-drain concurrent boundary serialization, backpressure propagation without unbounded stacking, incompatible rollover under drain, concurrent unawaited push/flush FIFO ordering, and zero `unhandledRejection` under background/sync/hook failures.
- `packages/cli/src/serve/routes/sse-delta-coalescer.metadata.test.ts`: Per-record `update._meta.timestamp` folding preserving base metadata, and idle `0 ms` leading-edge vs active `windowMs` switching.
- `packages/cli/src/serve/routes/sse-events-coalescing.test.ts`: Real HTTP `GET /session/:id/events` burst + boundary + `Last-Event-ID` resume, `replay_complete` telemetry and earliest-timestamp lag accuracy, background timer `res.write` error `closeReason: 'socket_error'` attribution, `/events/multiplex` multi-session isolation, `DELETE` pending-delta discard + backpressured `writeChain` ghost-frame suppression, and shared-stream backpressure serialization + occupancy cleanup.
- `packages/cli/src/serve/routes/sse-events-coalescing.edge.test.ts`: Non-socket background `formatSseFrame` failure `closeReason: 'iterator_error'` attribution (M11), synchronous `clearTimeout` verification on multiplex `DELETE` (M13), pre-batched 24ms ACP-cadence zero-hold delivery (F1), and real `maxQueued=16` slow-drain `client_evicted` (`queue_overflow`) prevention A/B (`windowMs=0` vs `12`).
- Existing regressions: `sse-events-multiplex.test.ts`, `process-env-guard.test.ts`, `server.sse-stream.test.ts`, `server.sse-admission.test.ts`, and `scripts/ts-file-size-ratchet.mjs`.
