# ACP streaming delta coalescing

[简体中文](acp-stream-delta-coalescing.zh-CN.md)

Status: Implemented

## Motivation and scope

One daemon recorded 1,079,210 inbound frames and 627.8 MiB over 4.5 hours. These totals cover all traffic; they do not establish how much GC or event-loop delay is attributable to streaming. A separate JSON-RPC envelope for each tiny model delta costs serialization, pipe bandwidth and parsing. Batch at the ACP producer, before these costs. No bridge, model, persisted transcript or protocol changes are required.

## Decisions

- Send the first chunk of a segment without a timer. Buffer subsequent compatible text for 24 ms from the first buffered chunk, not from the latest arrival. Flush at 4 KiB of UTF-8 payload. Drain before overflow and forward the crossing chunk separately rather than split a provider chunk. A single large chunk can exceed this budget. Timer and size flushes keep the segment open.
- Only plain, nonempty assistant text or thoughts with matching kind and deeply equal attribution can join. Allowed metadata keys are `parentToolCallId`, `subagentType`, `agent`, `timestamp` and `backgroundTurn`. Snapshot the active background turn at submission. Notices, user messages, plans, tools, usage, titles and unknown metadata are boundaries. Standalone subagent streams remain direct and pass through the session barrier.
- Consecutive discrete notifications retain synchronous invocation when no stream is in flight. Each stream send waits only for a snapshot of earlier discrete calls or the previous stream tail. Later discrete calls wait for the current stream and cannot join its predecessor set. Waiting for global idleness instead creates a cycle in `card A → chunk → card B`. Independent cards need not complete in invocation order.
- Reset at finish, non-continuation retry, fallback, stream exit, turn settlement, cancellation and close. A continuation stays in the same attempt. This does not retract already visible output. Unref the timer and clear it on drain. Reversible close initiates a flush; forced synchronous disposal attempts ready output and suppresses queued callbacks that would start after teardown. It cannot recall writes already started or guarantee delivery on a closed transport.
- Direct sends report their own failures. A failed switch drain rejects the switch. A timer failure is retained for explicit flush, not charged to the next independent card. Lifecycle flushes log failures without interrupting cleanup. Slow transports and event-loop stalls can extend delivery beyond the timer interval.

## Acceptance and limits

Verify immediate first delivery, fixed deadline, multibyte threshold, metadata separation, synchronous bursts, gated A/chunk/B settlement, failure isolation, cancellation and disposal. Compare 1,000 deltas with batching off and on, reconstructing thoughts and text exactly. Exercise an isolated ACP subprocess with a loopback streaming provider. Alternating types may save no frames. These checks do not measure production GC, TLS, real model latency or native clients.
