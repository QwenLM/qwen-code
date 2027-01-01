# Per-stream timers for model streaming

[English](2026-12-14-per-stream-timers.md) | [简体中文](2026-12-14-per-stream-timers.zh-CN.md)

- **Date:** 2026-12-14
- **Component:** `packages/core` — `stream-guards.ts`,
  `loggingContentGenerator/loggingContentGenerator.ts`
- **Status:** Implemented
- **Tracking:** #20229 (per-chunk CPU in the model stream path)

## Problem

Every streamed chunk pays for two timers that almost never fire:

- `withStreamGuards` races each `it.next()` against a fresh timeout: a new
  `Promise`, a `setTimeout` with its closure, `unref()`, a `Promise.race` over
  a new array, and a `clearTimeout` once the chunk arrives. The idle guard
  defaults to 240 s and the lifetime cap to 30 min, so a healthy stream creates
  and cancels one timer per chunk for nothing.
- The logging wrapper's span idle timer (`resetSpanTimeout`, 5 min) clears and
  recreates a `setTimeout` on every chunk. It runs with telemetry off as well,
  because the no-op span is truthy.

Measured on the production bundle (see [Measurements](#measurements)), the two
cost 4–7 µs per chunk in their own frames, and about 2.5 µs of that can go
without changing what either guard does.

## Behavior before this change

`withStreamGuards` (used by the OpenAI-compatible pipeline, the Anthropic
generator and `llm-content-generator`) keeps three guards, documented in
[the stream inactivity timeout design](2026-06-24-stream-inactivity-timeout-design.md)
and the function's own comment:

1. **Idle:** no chunk for `idleMs` while waiting on the source.
2. **Lifetime:** `maxLifetimeMs` of accumulated upstream wait. Time the
   consumer spends after a `yield` is never charged.
3. **Progress window:** checked when a chunk arrives; no timer involved.

On every wait it computes `wait = min(idleIn, remainingMs)`, arms a timer for
`wait`, and races it against `it.next()`. When the timer wins it rejects with,
in order of precedence: an `AbortError` if the parent signal is aborted, else
`StreamLifetimeExceededError` if `remainingMs <= idleIn`, else
`StreamInactivityTimeoutError`. The last two call `abortRequest()` first. A
rejection of the orphaned `next()` is swallowed. The `finally` of each wait
clears the timer, so no timer exists while the consumer holds a chunk.

The span idle timer ends the LLM request span with `stream.timed_out` 5 minutes
after the last chunk, closes the exchange, and records usage history. It is
cleared when the stream completes and in the wrapper's `finally`.

## Goals and non-goals

Goals:

- One timer per stream for each of the two guards, instead of one per chunk.
- No change to which error is thrown, when, or with which fields, beyond the
  timing precision noted in [Behavior differences](#behavior-differences).

Non-goals:

- Changing timeout values, configuration, error classes or retry handling.
- The per-chunk `Promise` that makes the wait interruptible. Removing it would
  require the source to honor `abortRequest()` promptly, which the previous
  race did not assume.
- Other per-chunk costs tracked in #20229.

## Proposed solution

### Stream guard: one timer that rechecks a deadline

Keep the wait loop and its accounting unchanged. Replace the per-wait timer and
race with:

- a `deadline` (a `performance.now()` time) and the guard that owns it, set on
  every wait to `awaitedAt + wait` and `remainingMs <= idleIn`, exactly the
  values the previous code passed to `setTimeout` and the timer callback;
- one timer with the callback `onTimer`, armed for `wait` when a wait starts
  and no timer is armed;
- a `rejectWait` function, set only while a wait is pending.

When the timer fires it clears its handle, then:

- if no wait is pending (the consumer holds a chunk), it does nothing; the
  next wait arms a fresh timer;
- if `performance.now()` is before `deadline` (chunks moved the deadline
  later), it re-arms for the difference;
- otherwise it rejects the pending wait with the same precedence and the same
  error constructors as before, calling `abortRequest()` first where it did
  before.

Each wait becomes:

```ts
const nextPromise = it.next();
const awaitedAt = performance.now();
const idleIn = idleMs > 0 ? idleMs : Number.POSITIVE_INFINITY;
const wait = Math.max(Math.min(idleIn, remainingMs), 0);
deadline = awaitedAt + wait;
lifetimeOwnsDeadline = remainingMs <= idleIn;
if (timer === undefined) {
  timer = setTimeout(onTimer, wait);
  timer.unref?.();
}
let result: IteratorResult<T>;
try {
  result = await new Promise<IteratorResult<T>>((resolve, reject) => {
    rejectWait = reject;
    nextPromise.then(resolve, reject);
  });
} finally {
  rejectWait = undefined;
}
```

`nextPromise.then(resolve, reject)` already handles a late rejection of the
orphaned `next()`, so the separate swallow is no longer needed. The outer
`finally` clears the timer before `abortRequest()`.

Why one timer is enough: the deadline never moves earlier. Between two waits,
the idle part `awaitedAt + idleMs` grows with `awaitedAt`. The lifetime part is
`awaitedAt + maxLifetimeMs - upstreamMs`; a chunk that took `d` ms adds `d` to
`upstreamMs` but the next wait starts at least `d` ms later, so it cannot
shrink. An armed timer therefore fires at or before the current deadline and
can only be early, which the recheck handles.

### Span idle timer: a timestamp per chunk

Per chunk, `resetSpanTimeout` records `lastChunkAt = performance.now()` and arms
the timer only if none is armed. The timer callback first checks
`performance.now() - lastChunkAt`; below 5 minutes it re-arms for the rest and
returns, otherwise it runs the previous body unchanged. Completion and the
wrapper's `finally` clear it as before.

## Behavior differences

- **Fire time:** a timeout fires when `performance.now()` reaches the deadline,
  instead of when Node's timer list reaches the delay from arming. Node's timer
  clock counts whole milliseconds, so the two can differ by about a
  millisecond. An early fire costs one extra re-arm. At 240 s, 30 min and
  5 min this is not observable.
- **Timer during consumer time:** an armed guard timer may stay pending while
  the consumer holds a chunk. If it fires then, it does nothing. No error is
  charged to consumer time, as before.
- **Async context of the callbacks:** each callback runs in the context of the
  `next()` call that first armed it, not of the latest chunk. One consumer
  iterates a stream, and `bindAsyncGeneratorToContext` enters the same request
  context on every `next()`, so the OpenTelemetry context and
  `subagentIdentityContext` read by the span callback are the same.
- **Retention:** a stream that is dropped without `return()` keeps the
  unreferenced timer and its closure until the timer fires (at most one idle
  period or the remaining lifetime). Before, such a stream held no timer, but
  it still held its open request.

## Design decisions

| Decision             | Choice                                 | Why                                                                                             |
| -------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Timer API            | `setTimeout` re-armed on early fire    | `timeout.refresh()` saves only ~0.4 µs/chunk: it still re-inserts into the timer list per chunk |
| Clock                | `performance.now()`                    | Monotonic, already used for the lifetime accounting; faked by Vitest's default fake timers      |
| Interruptible wait   | Keep one `Promise` per wait            | Releasing the consumer must not depend on the source honoring abort                             |
| Early-fire tolerance | None: re-arm whenever `now < deadline` | Simplest; one extra 1 ms hop at most per period                                                 |
| Scope                | Both timers in one change              | Same pattern; the span timer alone (~0.7 µs/chunk) is below the per-PR bar of #20229            |

## Constraints and risks

- **Core module.** `stream-guards.ts` serves three providers; a mistake in the
  precedence or in clearing the timer changes retry behavior for all of them.
  The existing stream guard tests pin precedence, the orphaned rejection, the
  cap, consumer-time accounting and the progress window, and must pass
  unchanged.
- **Span tests fire the callback by hand.** `captureIdleTimeout` in
  `loggingContentGenerator.test.ts` captures the 5-minute callback through a
  `setTimeout` spy and calls it without advancing time (four tests). With the
  recheck, the helper must also move a mocked `performance.now()` past the
  deadline before firing. This is the only expected test change.
- **Measurement noise.** Single profiles vary ±50% at this size on the bench
  host. Results need at least three alternating A/B pairs on a quiet host.

## Validation plan

1. Run the stream guard and timeout suites unchanged: `pipeline.test.ts`,
   `anthropicContentGenerator.test.ts`, `llm-content-generator.test.ts`,
   `llm-content-generator.compat.test.ts`, `responses-pipeline.test.ts`,
   `llm-chat.test.ts`, `model-failure-reason.test.ts`, and the
   `loggingContentGenerator` suites with only the helper change above.
2. Add tests for the new mechanics, in a new collocated `stream-guards.test.ts`
   and in `logging-content-generator.failure-reason.test.ts`, which already
   drives the span idle timer with fake timers (`pipeline.test.ts` and
   `loggingContentGenerator.test.ts` are over the test-size limits):
   - one `setTimeout` per stream for a stream of many fast chunks;
   - a timer that fires while the consumer holds a chunk throws nothing, and
     the next wait still times out after `idleMs`;
   - chunks arriving across several idle periods re-arm instead of failing;
   - the deadline passes to the lifetime cap once less of it remains than the
     idle timeout;
   - the span ends 5 minutes after the last chunk, not 5 minutes after the
     first.
3. Re-measure on the production bundle: at least three alternating profiled
   A/B pairs on a quiet host, comparing the guard's own frame and
   `resetSpanTimeout`, and check that streamed output is byte-identical.
4. Core typecheck, lint, format and the file-size ratchet.

## Acceptance criteria

- All existing suites above pass; the only change to an existing test is the
  span helper.
- Exactly one guard timer and one span timer are created per stream of fast
  chunks.
- Errors, their precedence, their fields and `abortRequest()` calls are
  unchanged.
- The guard's own frame plus `resetSpanTimeout` drop by at least 2.5 µs per
  chunk on average over at least three quiet A/B pairs.

## Open questions

None. Both timers change together, as decided in
[Design decisions](#design-decisions).

## Measurements

Headless `qwen -p` against a local mock SSE server streaming 20,200 text
chunks; CPU profiles at a 250 µs interval on a bundle built without whitespace
minification and mapped through its sourcemaps. "Guard own" is
`withStreamGuards` inclusive time minus the source iterator it calls. Values
are µs per chunk.

Prototype of this design, patched into the bundle, four alternating pairs on a
quiet host:

| Pair | Before: guard own + span | Proposed    | Saving |
| ---- | ------------------------ | ----------- | ------ |
| 1    | 6.19 + 1.01              | 3.62 + 0.43 | 3.15   |
| 2    | 5.54 + 1.11              | 3.56 + 0.32 | 2.77   |
| 3    | 5.04 + 1.00              | 3.25 + 0.29 | 2.50   |
| 4    | 6.77 + 1.00              | 2.44 + 0.25 | 5.08   |

Pair 4 overlapped another process at the end and may be inflated; without it
the mean saving is 2.8 µs. Timer internals (`setTimeout`, `clearTimeout`,
timer-list insertion, `toggleTimerRef`) went from 1.3–2.3 to ~0. Streamed
output was byte-identical in all eight runs.

The implementation, built from main `c4052637ae` (A) and from this change
(B), eight alternating pairs on a quiet host: the guard's own frame plus
`resetSpanTimeout` saved 1.02–3.55 µs per chunk, mean 2.50 (standard error
0.31), median 2.53. That is about 3% of the sampled per-chunk CPU, and it meets
the acceptance bar only just. Timer internals went from 1.3–2.2 to 0 in every
pair. Sampled totals were lower in B in five of eight pairs, which is within
the host noise, so no whole-run saving is claimed. Streamed output was
byte-identical in all sixteen runs.

For reference, removing the per-chunk timers and the race entirely (not a
viable change) saved 2.8 µs in the guard and 1.1 µs in the span timer over
three pairs, and `timeout.refresh()` alone saved about 0.4 µs.
