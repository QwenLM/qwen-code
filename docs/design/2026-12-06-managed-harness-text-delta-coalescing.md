# Managed Harness Text Delta Coalescing

[English](2026-12-06-managed-harness-text-delta-coalescing.md) | [简体中文](2026-12-06-managed-harness-text-delta-coalescing.zh-CN.md)

Status: implemented with this design, 2026-12-06; the late window (§4.4) was added on 2026-12-22 for #21907. Current-state claims describe `main` at `4a8f0abbf8`, before this change. The load test of §8 has run, and its results are recorded in #19232. This is the delta part of item C in #19232. It replaces one decision of [Hosted Turn failover](2026-09-30-hosted-turn-failover-e2e.md): "every model chunk commits immediately".

## 1. Problem and current state

### 1.1 One journal transaction per model chunk

While a Hosted Turn streams its answer, the model loop awaits `textDeltas.delta(text)` for every content event (`hosted-harness-model.ts:1441` and `:1542`). `HostedTextDeltaStream.delta` commits that text at once as a `message.delta` event. Each commit is its own journal transaction: validation, digests, JSON and base64 encoding, one HTTP request to the Java store, and rows in MySQL. Nothing combines chunks. Text is only split, at 3 KiB.

So the cost of a Turn grows with the number of chunks the provider sends. In the delta-heavy session measured for [Session authority memory](2026-12-02-managed-session-authority-memory.md), 990 of 1,021 events were `message.delta`, about 165 per Turn.

### 1.2 Estimated cost

A microbenchmark of one 32-byte append, with the network replaced by an in-process fake, took 242.5 µs of CPU on `main` and 208.3 µs with #19305. For one 30 s stream:

| Provider chunks | Appends today | CPU today | Appends with this design | CPU with this design |
| --------------- | ------------: | --------: | -----------------------: | -------------------: |
| 3/s             |            90 |     22 ms |                       90 |                22 ms |
| 20/s            |           600 |    146 ms |                about 150 |                36 ms |
| 50/s            |         1,500 |    364 ms |                about 150 |                36 ms |

CPU is at 242.5 µs per append. A timer simulation of §4.1 gave 18, 31 and 31 commits in 6 s for the three rates. These are estimates, not load-test results, and they leave out real HTTP work and garbage collection. For scale, the #19232 benchmark spends roughly 50 ms of event-loop time on a whole Turn. Its mock stream appears to send only a few chunks, so that benchmark does not show this cost.

### 1.3 What the immediate commit protects

- **Published text is durable.** Clients see assistant text only after it is in the journal: the event stream and the ingest pusher both read committed events. Text that has not been committed has not been shown to anyone.
- **The final message does not repeat the text.** Once a message has any committed delta, its `message.committed` record is projected without its text (`hasMessageDeltaBefore`, `observation-routes.ts`). If the last piece of a stream is never committed, clients that follow the stream never see it. This is the main risk of buffering.
- **Takeover does not need the last chunk.** A replacement Harness retracts the dead attempt's deltas and issues the model request again. Text the old process had received but not committed would have been discarded anyway.

The ingest pusher already batches what clients see: it sends committed events once every 250 ms (`DEFAULT_INTERVAL_MS`, `event-ingest.ts`). The Harness SSE route polls at the same interval.

## 2. Goals and scope

### Goals

- The first text of each model message is committed immediately, as today.
- After that, a stream commits at most about once every 200 ms for its first two seconds and once every 500 ms after that, however many chunks arrive, unless 3 KiB fills up sooner.
- A stream that is slower than that commits every chunk immediately, as today.
- Every character the Harness receives is committed in order before its message record, and before the model attempt ends when the stream fails or is cancelled.

### Non-goals

- The ingest pusher's 250 ms interval (§9).
- The cost of a single append (#19305 and later C items).
- A configuration switch. No deployment needs a different window today.
- Sessions with a `Stop` or `MessageDisplay` hook. They do not stream deltas.
- Any change to the journal format, the store protocol, Java or the public API.

## 3. Decisions

| Decision                  | Choice                                                                                   | Reason                                                                                                                                                                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| When to commit            | As soon as the window since the last commit has passed, and no earlier commit is running | A plain buffer would delay every chunk of a slow stream. This rule delays text only when chunks arrive faster than the window, or faster than the store commits.                                                                         |
| "First chunk"             | The first text of each model message, not only of the Turn                               | Each tool round starts a new message, and a retried answer starts again. Its first text is what the user is waiting for.                                                                                                                 |
| Window                    | 200 ms, a constant                                                                       | Below the pusher's 250 ms interval, so on-screen updates keep about the same rhythm. 100 ms would only halve the commits of a 20 chunks/s stream. After two seconds it widens to 500 ms (§4.4).                                          |
| When the model loop waits | Only for a message's first text and for a full buffer                                    | An earlier draft also waited whenever the window had passed. In a simulation with 500 ms commits, the window had always passed by the time a commit returned, so every chunk was committed alone again, exactly when the store was slow. |
| Size limit                | The existing 3 KiB                                                                       | A full buffer commits without waiting for the window, and the model loop waits for it. That bounds the text held in memory.                                                                                                              |
| Who commits a quiet tail  | A timer                                                                                  | A model can stop sending text for a long time, for example while it generates tool arguments. Waiting for the next event would hide text for that long.                                                                                  |
| End of a message          | `takeMessageId` commits the buffer before it returns the ID                              | Both places that write the message record must call it to get the ID. The record therefore cannot be written before the text.                                                                                                            |
| Failure and cancel        | Commit the buffer, do not drop it                                                        | Keeps today's rule that all received text is published, with one method instead of two. It costs at most one more drain of the buffer, next to the attempt record written there anyway.                                                  |
| Retraction                | Drop the buffer                                                                          | The text was never published, so there is nothing to retract.                                                                                                                                                                            |

## 4. Design

### 4.1 Buffering in `HostedTextDeltaStream`

```ts
const DELTA_WINDOW_MS = 200;

private pending = '';
private nextCommitAt = 0;
private timer: NodeJS.Timeout | undefined;
private committing: Promise<void> = Promise.resolve();
private failed = false;

async delta(text: string): Promise<void> {
  if (!text) return;
  this.messageId ??= randomUUID();
  this.pending += text;
  if (
    this.failed ||
    this.firstSequence === undefined ||
    Buffer.byteLength(this.pending, 'utf8') >= DELTA_MAX_BYTES
  )
    return this.flush();
  // Not awaited: text that arrives during a slow commit joins the next one.
  this.timer ??= setTimeout(
    () =>
      void this.flush().catch(() => {
        this.failed = true;
      }),
    Math.max(0, this.nextCommitAt - performance.now()),
  );
}

flush(): Promise<void> {
  clearTimeout(this.timer);
  this.timer = undefined;
  this.committing = this.committing.then(async () => {
    const text = this.pending;
    if (!text) return;
    this.pending = '';
    this.nextCommitAt = performance.now() + DELTA_WINDOW_MS;
    await this.commitText(text); // today's 3 KiB split loop
  });
  return this.committing;
}
```

- **First text.** `firstSequence` is unset until a message has a committed delta, and it is already cleared when a message is taken, retracted or bound. No new state marks the first chunk.
- **Order.** All commits go through one promise chain. Text that arrives during a commit goes into the next one, so a slow store gets fewer and larger commits.
- **Back-pressure.** When the buffer reaches 3 KiB, `delta` awaits the commit, so a store that cannot keep up still slows the reading of the model stream.
- **Failure.** A failed commit leaves the promise chain rejected. After a failed timer commit, the next `delta` goes straight to `flush()` and throws the original error.
- **Clock.** `performance.now()` is monotonic, so a wall-clock change cannot hold text back.

### 4.2 Ending a message

- `takeMessageId()` becomes async. It awaits `flush()`, then returns the ID and clears the state as today. Its two callers, the `commit` closures in `turn.ts` and `takeover-routes.ts`, already run in async functions.
- `retract()` clears the timer and the buffer, awaits `committing`, and then journals the retraction as today.
- `bindMessageId()` does not change. Its guard, which refuses to rebind while `firstSequence` is set, also covers buffered text, because text is buffered only after the first commit.

### 4.3 Ending a stream

`HostedHarnessTextDeltas` gains `flush()`. The model loop calls it in the `finally` block that completes the model attempt, before `completeAttempt`:

```ts
} finally {
  // takeMessageId reports a failed commit; do not hide the stream's own error.
  await textDeltas?.flush().catch(() => undefined);
  if (!finalOutputHandled) await completeAttempt?.(finished, usage);
}
```

This covers success, model errors and cancellation. The last text stays ahead of the attempt's final record in the journal, as today, and no timer outlives the stream. If the last commit fails, `takeMessageId` throws the same error, and the Turn fails instead of losing text.

When a truncated answer continues in a new request, the message and its buffer simply continue. That request does not bind a new message ID.

### 4.4 The late window

With [ephemeral deltas](2026-12-11-managed-ephemeral-text-deltas.md) the private journal no longer grows with the stream, but every window still wakes one event-ingest request. That request is one database transaction, one public event row and about 12 SQL statements. A local profile on `05244949fd` measured 17 COMMITs for a short Turn, 71 for a 10 s stream and 181 for a 30 s stream. The cost follows the streaming time, not the provider's chunk rate or the size of the answer.

So the window widens from 200 ms to 500 ms once text has streamed for two seconds. In the same profile, the 10 s stream then takes 47 COMMITs and the 30 s stream 96:

```ts
if (isFirstOfKind) this.startedAt = performance.now();

const now = performance.now();
this.nextCommitAt =
  now +
  (now - this.startedAt < DELTA_LATE_AFTER_MS
    ? DELTA_WINDOW_MS
    : DELTA_LATE_WINDOW_MS);
```

- **The clock starts with the first text of each message.** A new tool round or a retried answer gets its own two seconds.
- **Thoughts and visible text each start it once per message.** An answer that follows a long thought therefore begins at the short window.
- **Nothing else changes.** First text, a full buffer and the end of a message still commit at once.
- **A constant 500 ms window was rejected.** It saves slightly more, but it slows the first seconds, when the reader is waiting, and it slows short answers for almost no saving.

## 5. Changes

| Area                                                     | Change                                                                                             |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `hosted-text-deltas.ts`                                  | Buffer, window, timer and `flush()`; `takeMessageId()` becomes async; `retract()` drops the buffer |
| `hosted-harness-model.ts`                                | `flush()` in the interface, and one call before the attempt completes                              |
| `hosted-harness-session/turn.ts`, `takeover-routes.ts`   | Await `takeMessageId()`                                                                            |
| `2026-09-30-hosted-turn-failover-e2e.md` and `.zh-CN.md` | Point the "every model chunk commits immediately" sentence to this design                          |
| Core, Java, protocol, schema, public API                 | None                                                                                               |

## 6. Failure semantics

| Case                                                    | Outcome                                                                                                                                                                                                                                                   |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The stream ends normally                                | The buffer is committed before the attempt's final record and the message record.                                                                                                                                                                         |
| The model fails, or the Turn is cancelled               | The buffer is committed, then the attempt ends as today. If that commit fails, the original error is still the one reported.                                                                                                                              |
| A restarted attempt or a model fallback                 | The buffer is dropped. Deltas already committed are retracted as today. The new answer's first text is committed immediately.                                                                                                                             |
| A timer commit fails                                    | The next `delta`, retraction or `takeMessageId` throws the same error, and the Turn fails. Today the model loop sees the error at once; with this design it sees it at the next text or at the end of the message.                                        |
| The store is slow                                       | Chunks that arrive during a commit join the next one. At 3 KiB, `delta` waits for the store.                                                                                                                                                              |
| The Harness process dies                                | Uncommitted text is lost: normally up to one window of it, 200 ms or 500 ms. With a slow store it can be the commit in flight plus a full buffer, a few KiB in all. No client had seen it, and takeover discards the old prefix and asks the model again. |
| The Harness loses its activation while text is buffered | The journal refuses the commit, as it refuses any commit from a fenced owner.                                                                                                                                                                             |

## 7. Compatibility and rollout

- `message.delta` events keep their format, so old and new Harness builds can read each other's journals.
- Public `item.output_text.delta` events become fewer and longer. Their concatenated text does not change. The API does not promise one event per provider chunk: text over 3 KiB is already split.
- First text reaches clients as fast as today. Later text can arrive up to 200 ms later, or up to 500 ms later once the text has streamed for two seconds. It can take longer when a single store commit takes longer than that.
- Rollback is a revert. No data needs to be migrated.

## 8. Validation plan and acceptance criteria

Unit tests, with fake timers where time matters:

- The first chunk is committed before `delta` resolves. Chunks inside the window are committed together when it ends, without another model event.
- Chunks that arrive more slowly than the window are each committed immediately.
- The window widens after two seconds of a message. The next message, and an answer that follows a long thought, start again at the short window.
- While one commit is held open, later chunks collect and are committed together after it.
- A buffer that reaches 3 KiB is committed before the window ends, and `delta` waits for it. The existing split and surrogate-pair cases still pass.
- `takeMessageId` commits the buffer first. `retract` drops it and retracts only committed deltas. The next message's first chunk is immediate again.
- After a failed timer commit, the next `delta` and `takeMessageId` throw the original error, with no unhandled rejection.
- Model loop: when a stream succeeds or fails, the buffer is committed before the attempt completes, and a failed stream still reports its own error. Cancellation leaves through the same `finally` block.
- Removing the `flush()` inside `takeMessageId` must make a test fail.

Existing gates: the Hosted session, recovery and takeover suites; the latency baseline, which expects two ordered frames for a two-chunk preamble; and the continuation failover E2E, which kills the Harness after the first published chunk.

Load test, using the #19230 setup with a mock model that sends 20 chunks/s, with old and new builds alternating on the same host:

- At most 5 delta transactions per second in the first two seconds of streaming and 2 per second after that, plus 2 per message.
- At the highest offered rate that both builds sustain, with matching actual submissions and completions, the P95 from `POST /events` to the first committed text does not rise. Above that rate, the new build completes at least as many Turns in the window.
- Harness CPU per completed Turn falls.
- Every Turn completes, and its concatenated deltas equal its final message text.

The latency criterion replaced a gate at 15/s on 2026-12-09. With 20 chunks/s of output, the old build fell behind between 1 and 2 offered Turns/s, and at 15/s offered it completed no Turns in the window, so the two builds could not be compared at a matched 15/s.

## 9. Risks, open questions and follow-ups

- **Lost tail.** This is the failure that matters most, because the final message does not repeat the text. §4.2 makes the message ID unavailable until the text is committed, and §8 tests that directly.
- **Mock realism.** The gain depends on how many chunks real providers send. Measure the current build with the 20 chunks/s mock first, to check the estimate in §1.2.
- **The first text still waits for the pusher.** An immediate commit becomes visible only at the pusher's next 250 ms tick, about 125 ms later on average. Waking the pusher when a message's first delta is committed would remove that wait. It is a separate change to event ingest.
