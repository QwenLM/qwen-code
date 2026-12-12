# ACP Streaming Delta Micro-Batch Coalescing

[English](acp-stream-delta-coalescing.md) | [简体中文](acp-stream-delta-coalescing.zh-CN.md)

Status: Implemented

## Problem Statement

Production telemetry from the local `qwen serve` daemon (port `4170`, 4.5 hours of uptime) recorded `1,079,210` inbound frames and `627.8 MiB` on `runtime.perf.pipe.inbound` (average ~67 frames/s, 5-second peaks at `717 KB/s`), accompanied by `958s` of cumulative GC CPU across four `V8Worker` threads and persistent `21–47ms` event-loop stalls.

The root cause on the producer side lies in the ACP session streaming path: `Session.ts` (`emitModelText`) → `MessageEmitter.ts` (`emitMessage` / `emitAgentMessage` / `emitAgentThought`). Every tiny 1–4 character token delta emitted by an LLM stream is immediately serialized and sent as an independent `SessionNotification` (`agent_message_chunk` or `agent_thought_chunk`). Each frame traverses the entire pipeline:

1. Child process `JSON.stringify` and stdio pipe write
2. Daemon main-thread `readline` and `JSON.parse`
3. `BridgeClient.sessionUpdate` dispatch and `eventRing` insertion
4. SSE fan-out `JSON.stringify` and TLS socket write

Most bytes on the pipe are repeated JSON-RPC envelope overhead (`jsonrpc`, `method`, `params.sessionId`, `params.update.sessionUpdate`, `content.type`) wrapping a few characters of payload.

## Goals

- Dramatically reduce ACP frame count, serialized JSON bytes, and serialization/deserialization CPU overhead during LLM text and thought streaming.
- Preserve **0ms TTFT** (time to first token): the first text or thought chunk of a new reply or after any boundary is emitted immediately with zero coalescing delay.
- Guarantee **100% strict causal ordering**: no buffered text or thought chunk may ever be emitted after a subsequent non-coalesced update (`tool_call`, `tool_call_update`, `plan`, `usage`, `usage_update`, `user_message_chunk`, hook/lifecycle/goal updates, etc.), across a thought↔text switch, across different `_meta` / `subagentMeta` / `backgroundTurn` contexts, or after turn completion / cancellation / close.
- Prevent timer leaks: all timers use `.unref?.()` and are cleared deterministically on flush, threshold-triggered early flush, type switch, and disposal.
- Keep `Session.ts` wiring minimal and stay well within orthogonal slice boundaries and file-size ratchets.

## Scope & Orthogonal Boundaries

In scope:

- `packages/cli/src/acp-integration/session/emitters/stream-delta-coalescer.ts`: bounded micro-batch coalescer module.
- `packages/cli/src/acp-integration/session/emitters/MessageEmitter.ts`: integration of the coalescer for `agent_message_chunk` and `agent_thought_chunk`, automatic pre-flush on non-coalesced emitter methods, and lifecycle APIs (`flush`, `flushBestEffort`, `runNonCoalesced`, `dispose`).
- `packages/cli/src/acp-integration/session/SubAgentTracker.ts`: opt out of coalescing on its standalone `MessageEmitter` instance (`{ coalesce: false }`) because its sibling `ToolCallEmitter` writes directly to `ctx.sendUpdate` without an ordering barrier to `SubAgentTracker.messageEmitter`, and existing subagent tests pin per-event delivery.
- `packages/cli/src/acp-integration/session/Session.ts`: minimal wiring in `MessageEmitter` construction, `sendUpdate` pre-flush hook, ambient `backgroundTurnContext` snapshotting, and turn/stream/cancel/close/dispose boundaries.
- Unit tests and local A/B pipeline benchmark.

Out of scope (orthogonal slices):

- `packages/cli/src/acp-integration/acpAgent.ts`
- `packages/core/src/config/**`
- `packages/acp-bridge/**`
- Rust native scanner / helper crates

## Proposed Solution

### 1. Bounded Micro-Batch Coalescer (`StreamDeltaCoalescer`)

Defaults:

- `DEFAULT_STREAM_COALESCE_WINDOW_MS = 24` (`24ms` max buffering window from the first buffered chunk in a batch; subsequent chunks appended to the same batch do not reset the timer, bounding tail latency).
- `DEFAULT_STREAM_COALESCE_MAX_BYTES = 4096` (`4 KiB` UTF-8 byte threshold measured via `Buffer.byteLength(text, 'utf8')`; reaching or exceeding the threshold flushes immediately and cancels the timer).

### 2. Strict Whitelist Eligibility & Stream Key

A `SessionUpdate` is eligible for coalescing only when all of the following hold:

- `sessionUpdate` is `'agent_message_chunk'` or `'agent_thought_chunk'`.
- `content` is a plain text block containing only `{ type: 'text', text: string }` (no extra fields such as `annotations`).
- The update object itself contains no unknown top-level keys outside `sessionUpdate`, `content`, and optional `_meta`.
- `_meta` is either `undefined` (fast path: key is simply `sessionUpdate` with zero allocation) or a plain object whose defined keys are strictly a subset of the stream-attribution whitelist:
  - `parentToolCallId`
  - `subagentType`
  - `agent`
  - `backgroundTurn`
  - `timestamp`

Any other `_meta` key (`qwenDiscreteMessage`, `usage`, `goalStatus`, `goalState`, `stopHookLoop`, `source`, `visionBridgeNotice`, `sessionArtifacts`, `qwenAgentMessage`, `qwenTranscript`, etc.) or non-JSON-serializable value fails closed and marks the frame non-coalesceable. Eligible `_meta` objects are serialized with deterministically sorted object keys so identical metadata always produces the same stream key regardless of key insertion order, while any difference in values produces a distinct key.

### 3. State Machine & Zero-Await-Gap Ordering

State transitions happen **synchronously** before any asynchronous delivery I/O, while actual `deliver(update)` calls execute on a strict FIFO Promise chain (`tail`):

1. **First chunk of a stream segment (`activeStreamKey === null`)**:
   - Synchronously sets `activeStreamKey = key` and dispatches immediately.
   - When `tail === null`, `deliver(update)` is invoked synchronously on the caller's stack (**0ms TTFT**, zero extra microtask hop).
2. **Subsequent compatible chunks (`activeStreamKey === key`)**:
   - Appends `text` into the pending chunk array and adds UTF-8 byte length.
   - If `pending.bytes >= maxBytes`, clears the timer, takes the batch, and dispatches immediately (keeping `activeStreamKey = key` so the continuous stream does not pay a duplicate single-token frame after each flush).
   - Otherwise, starts a `24ms` `.unref?.()` timer if none is active and returns a resolved Promise.
3. **Stream key change (`activeStreamKey !== null && activeStreamKey !== key`, e.g., thought ↔ text, different `subagentMeta`, different `backgroundTurn`, different `timestamp`)**:
   - Synchronously clears the timer, takes any pending batch, updates `activeStreamKey = key`, dispatches the previous batch ahead of the new first chunk, and chains the new first chunk onto the previous batch's fulfillment so a failure while flushing the prior batch propagates without delivering the new chunk out of order.
4. **Non-coalesced frame or explicit `flush()`**:
   - Synchronously clears the timer, resets `activeStreamKey = null`, takes any pending batch, dispatches it onto the FIFO `tail`, and awaits completion of both the batch and any already in-flight delivery.
   - `runAfterFlush(fn)` / `runNonCoalesced(fn)`: executes the non-coalesced delivery strictly after the flush and tracks active in-flight non-coalesced calls via an O(1) counter + idle barrier so later stream chunks cannot overtake an in-flight non-coalesced frame, while consecutive idle non-coalesced frames still execute synchronously with zero microtask chaining.
5. **`dispose()`**:
   - Synchronously marks the coalescer disposed, clears the timer, drops any unsent buffer, and resets state. Subsequent `enqueue` / `flush` calls are no-ops and never arm new timers.

### 4. Error Propagation Without Unhandled Rejections

- Foreground dispatches (first chunk, `maxBytes` early flush, key-switch flush, explicit `flush()`) return the delivery Promise directly so errors propagate verbatim to the caller.
- Background timer flushes attach a rejection handler so a failed timer flush never triggers an `UnhandledPromiseRejection`; the error is stored as `pendingError` and re-thrown on the next `flush()` or non-coalesced boundary, then cleared so subsequent healthy sends are not permanently poisoned.
- Concurrent `flush()` callers share the active flush Promise so a flushing failure is observed consistently without letting a sibling caller send a non-coalesced update ahead of a failed flush.

### 5. Minimal `Session.ts` Wiring & `backgroundTurnContext` Isolation

- `Session` constructs `MessageEmitter` with:
  - `deliver: (update) => this.#sendUpdateDirect(update, true)`: bypasses `Session.sendUpdate`'s pre-flush hook (eliminating re-entrancy deadlocks) and skips re-reading ambient `backgroundTurnContext` during deferred flushes.
  - `getContextMeta`: snapshots `{ backgroundTurn: { ...execution.turn } }` at **enqueue time** when `backgroundTurnContext.getStore()` is active for this session. This guarantees buffered chunks neither lose their `backgroundTurn` after the turn's `finally` sets `active = false`, nor inherit a different turn's `backgroundTurn` when flushed by a timer or another context.
- `Session.sendUpdate(update)` delegates through `this.messageEmitter.runNonCoalesced(() => this.#sendUpdateDirect(update))`, automatically placing a strict bidirectional FIFO ordering barrier around every `tool_call`, `tool_call_update`, `plan`, `usage`, `usage_update`, `user_message_chunk`, lifecycle event, hook notice, and direct `session.sendUpdate` call.
- Lifecycle flush/dispose hooks:
  - `LlmEventType.Finished` and `LlmEventType.HookSystemMessage` (non-stop-reason discrete notice) flush buffered tail text immediately and reset the stream boundary so subsequent replies retain 0ms TTFT without concatenating across discrete hook messages.
  - Turn `finally` blocks (`prompt`, cron, background notification) and `cancelPendingPrompt` call `flushBestEffort()`.
  - `Session.dispose()` calls `this.messageEmitter.dispose()`.

## Design Decisions & Rationale

1. **Whitelist `_meta` keys instead of a blacklist**: Any future special `_meta` marker added to `agent_message_chunk` (cards, notices, discrete messages) automatically bypasses coalescing and acts as a strict ordering barrier rather than risking silent concatenation.
2. **Keep `activeStreamKey` active across timer / `maxBytes` flushes**: Resetting to first-chunk immediate mode after every 24ms flush would emit two frames per window (one single-token frame + one batch), roughly doubling frame count. Resetting only on real boundaries (non-coalesced frame, stream switch, explicit flush) achieves both 0ms TTFT and maximal steady-state compression.
3. **Synchronous state transfer + FIFO Promise chain**: Avoids await-gap races where back-to-back synchronous `void emitModelText(...)` calls after a thought→text switch could overtake each other or emit duplicate first chunks.
4. **Opt out in `SubAgentTracker`**: `SubAgentTracker` owns a standalone `MessageEmitter` alongside a `ToolCallEmitter` that sends directly via `ctx.sendUpdate`. Disabling coalescing on that standalone instance preserves subagent text/tool ordering and existing test contracts without expanding the scope of this slice.

## Constraints & Risks

- **Tail latency during quiet streaming**: After the 0ms first chunk, subsequent tokens in a continuous burst wait at most `24ms` (or until `4 KiB` / next boundary / end of stream). This is below perceptual flicker (~1.5 frames at 60fps) and immediately flushed on `Finished` or any tool/usage/plan event.
- **`Session.ts` file-size ratchet**: `Session.ts` has a pinned ceiling of `21,979` lines in `scripts/ts-file-size-ratchet.json`. All coalescing logic lives in `stream-delta-coalescer.ts` and `MessageEmitter.ts` so `Session.ts` grows by fewer than 20 lines.
- **Error semantics on `finally` flushes**: Turn `finally` blocks use `flushBestEffort()` so a transport error while flushing tail text never aborts turn cleanup (`releasePendingSend`, `resolveCompletion`, queue draining). Direct `flush()` and `sendUpdate()` continue to propagate errors.

## Validation Plan & Acceptance Criteria

- **Unit tests** (`stream-delta-coalescer.test.ts` + existing `MessageEmitter.test.ts`, `SubAgentTracker.test.ts`, and `Session` tests):
  - First chunk 0ms immediate delivery (both `agent_message_chunk` and `agent_thought_chunk`).
  - Consecutive same-type chunks coalesced into one frame within `24ms` window; timer is `.unref()`'d and cleared.
  - `4 KiB` (`4096` UTF-8 bytes) boundary: `4095` bytes remains buffered, `4096` bytes flushes immediately without waiting for the timer.
  - Automatic flush and strict ordering on `thought` ↔ `text` switches.
  - Isolation across differing `subagentMeta` (`parentToolCallId`, `subagentType`, `agent`), differing `timestamp`, differing `backgroundTurn`, and non-coalesceable `_meta` (`qwenDiscreteMessage`, `usage`, `goalStatus`, `source`, etc.).
  - Strict ordering before non-text updates (`tool_call`, `tool_call_update`, `plan`, `usage`, `user_message_chunk`), including when an earlier delivery is still in-flight asynchronously.
  - Explicit `flush()`, cancel/abort, and `dispose()` clear timers with zero leaks and no post-dispose emissions.
  - Error propagation on immediate send, threshold flush, key-switch flush, explicit `flush()`, and background timer flush.
  - `Session`-level integration: `backgroundTurnContext` snapshotting and `Session.sendUpdate` pre-flush ordering.
- **Local A/B benchmark**: Replay a 1,000-token streaming response through `MessageEmitter` → `JSON.stringify` → `JSON.parse` (interleaved base vs coalesced order) and record frame count, total JSON bytes, CPU serialize+parse time, and TTFT in the PR description.
- **Repository gates**: `npm run build`, `npm run typecheck`, targeted Vitest suites, ESLint + Prettier on changed files, `node scripts/ts-file-size-ratchet.mjs`, and `.github/scripts/check-test-file-size.mjs`.
