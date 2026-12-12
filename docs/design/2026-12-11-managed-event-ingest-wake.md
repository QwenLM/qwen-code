# Hosted Harness Event Ingest Immediate Wake

[English](2026-12-11-managed-event-ingest-wake.md) | [简体中文](2026-12-11-managed-event-ingest-wake.zh-CN.md)

**Status:** Implemented (PR pending CI acceptance)  
**Date:** 2026-12-11  
**Tracking:** Follow-up to `#19188`, `#19734`, and §9 of [Hosted Harness text delta coalescing](2026-12-06-managed-harness-text-delta-coalescing.md)

## Problem Statement

`startHostedEventIngest` pushes a Turn's committed journal envelopes from the
Hosted Harness to the Managed Agent control plane on a fixed `250ms` polling
interval (`DEFAULT_INTERVAL_MS`). Even though the Harness already commits a
message's first text delta (`HostedTextDeltaStream`) and Turn settlement
(`turn.settled`) immediately to the private journal, the event pusher waits up
to a full `250ms` timer tick before reading and posting them:

- **Time to first token (TTFT):** As noted in §9 of the text-delta coalescing
  design, an immediately committed first assistant text delta waits ~125 ms on
  average (up to 250 ms) for the next ingest tick before becoming visible to
  clients.
- **Turn settlement & cancellation latency:** Measurements in `#19188` showed
  206 ms p50 / 294 ms p95 spent waiting for the periodic ingest tick after
  `turn.settled` commits, delaying Turn completion, cancellation, and next-Turn
  readiness without saving any SQL or HTTP requests (the terminal push still
  happens either way).

## Goals

- Eliminate the ~125 ms average TTFT wait after each assistant message's first
  committed text delta.
- Eliminate the ~200–250 ms tail wait after Turn settlement or cancellation
  commits (`turn_result` / `turn.settled`).
- Preserve the existing `250ms` batching cadence for continuing text deltas so
  HTTP ingest QPS and control-plane MySQL write volume do not increase during
  streaming.
- Preserve single-flight ordering (never issue overlapping ingest HTTP
  requests) and preserve exponential backoff on transient ingest failures.

## Non-Goals

- Changing `DEFAULT_INTERVAL_MS` (`250ms`) or `DELTA_WINDOW_MS` (`200ms`).
- Waking event ingest on every continuing text delta.
- Changing the HTTP ingest request/response contract or control-plane server.

## Proposed Solution

### 1. `HostedEventIngest.wake()` (`packages/cli/src/serve/hosted-harness-session/event-ingest.ts`)

Add `wake(): void` to `HostedEventIngest`:

- **Stopped or paused (`stopped || paused`)**: no-op.
- **In-flight (`inFlight` active)**: records `wakePending = true` (including
  when an in-flight backoff retry is running). When the in-flight `tick()`
  completes without error or backoff (`!failed`) and the pusher is neither
  stopped nor paused, `.finally()` clears `wakePending` and schedules the
  follow-up `tick()` with delay `0ms` instead of `intervalMs`; if the in-flight
  tick fails or backs off, `wakePending` is cleared and exponential backoff is
  preserved. Resetting `wakePending = false` at the start of `tick()` ensures
  any wake that arrives while `await batch()` or `await send()` is running is
  never lost.
- **Idle while backing off (`!inFlight && backingOff`)**: no-op. Exponential
  backoff after a transport error, `5xx`, contention exhaustion,
  `managed_event_ingest_not_ready`, or unexpected `batch()` failure is never
  bypassed by `wake()`.
- **Idle (`!inFlight && !backingOff`)**: clears the pending `250ms` poll timer
  and invokes `tick()` immediately.

### 2. First-Delta Callback (`packages/cli/src/serve/hosted-text-deltas.ts`)

Add an optional `onFirstDelta?: () => void` constructor parameter to
`HostedTextDeltaStream`. In `commit(text)`, record `const isFirst = this.firstSequence === undefined` before assigning `this.firstSequence ??= receipt.firstSequence`, and invoke `this.onFirstDelta?.()` only when `isFirst` is true:

- Fires once per assistant message on its first committed `message.delta`.
- Does not fire on continuing coalesced deltas or on additional chunks when an
  oversized first delta is split across `DELTA_MAX_BYTES`.
- Does not fire when the journal commit throws.
- Re-arms automatically for the next assistant message after `takeMessageId()`
  (e.g., after a tool round) or `retract()` (e.g., on model retry).

### 3. Call-Site Wiring

- **First text delta**: `turn.ts` and `takeover-routes.ts` pass
  `() => session.eventIngests?.get(promptId)?.wake()` when constructing
  `HostedTextDeltaStream`.
- **Turn settlement & cancellation**: Invoke
  `session.eventIngests?.get(promptId)?.wake()` immediately after every
  `turn_result` sink commit succeeds across `turn.ts`, `takeover-routes.ts`,
  `turn-cancellation.ts`, and `wake-recovery.ts`. Calling `wake()` right after
  the terminal write lets the terminal ingest ship concurrently with
  post-settlement cleanup.

## Design Decisions & Rationale

1. **Wake only on first delta and settlement, not every delta**: Continuing
   deltas already coalesce on a `200ms` window and batch on the `250ms` ingest
   cadence; waking on continuing deltas would increase HTTP ingest calls and
   control-plane SQL writes without improving perceived latency.
2. **Respect active error backoff**: Keeping `backingOff` guarded ensures that
   a Turn settling during a control-plane outage cannot circumvent exponential
   backoff or trigger a hot loop.
3. **Zero-delay follow-up (`schedule(0)`) after an in-flight tick**: Avoids
   deep recursion and preserves strict single-flight ordering while draining a
   settlement or first delta that raced an in-flight batch.

## Constraints & Risks

- **No-op when ingest is absent**: In non-ingest modes (or after the pusher
  already stopped/paused), `session.eventIngests?.get(promptId)?.wake()` is a
  safe no-op.
- **No extra HTTP requests on steady-state streaming**: Only shifts the timing
  of the first-delta push and the final settlement push earlier by up to
  `250ms`.

## Validation Plan & Acceptance Criteria

- `packages/cli/src/serve/hosted-harness-session/event-ingest.test.ts`:
  - Idle `wake()` flushes newly committed events before the `250ms` poll timer.
  - In-flight `wake()` coalesces and drains newly committed events immediately
    after the current request succeeds without overlapping requests.
  - `wake()` during an active backoff (in-flight or timer wait) does not bypass
    exponential backoff, and resumes working once a retry succeeds.
  - `wake()` after `pause()` or `stop()` is a no-op.
- `packages/cli/src/serve/hosted-text-deltas.test.ts`:
  - `onFirstDelta` fires once per message on its first committed delta, ignores
    continuing deltas and oversized first-delta splits, skips failed commits,
    and fires again after `takeMessageId()` and `retract()`.
- Existing Hosted Harness session, turn, takeover, and cancellation test suites
  plus `npm run build`, `npm run typecheck`, ESLint, and Prettier pass cleanly.
