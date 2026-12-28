# Hosted Model Stream Read Batching

[English](2026-12-22-hosted-stream-read-batching.md) | [简体中文](2026-12-22-hosted-stream-read-batching.zh-CN.md)

Status: implemented, 2026-12-22. Phase 1 (§4) and phase 2 (§5) ship separately. Current-state claims describe `main` at `1febe7a310`. This is the design for #22043.

## 1. Problem and current state

A Hosted Turn publishes text in windows of 200 ms, and of 500 ms after two seconds ([text delta coalescing](2026-12-06-managed-harness-text-delta-coalescing.md)). It still reads the model's response one network chunk at a time. Every chunk wakes the event loop and passes alone through the HTTP client, the provider SDK, the converter, the stream guards, logging and the chat loop, only to wait in the publication buffer.

A local benchmark ran the real Hosted Turn code with a mock provider and a stub Store. Each reply had the same text and lasted 10 s, and 167 streams ran at once with spread starts:

| Provider chunks | Publication       | Main-thread CPU per Turn |
| --------------- | ----------------- | -----------------------: |
| 2               | real windows      |                   5.3 ms |
| 200             | held to two       |                  16.2 ms |
| 200             | real windows (29) |                  19.3 ms |

Reading and processing chunks is about 78% of the extra cost, about 55 µs per chunk. Publication is the other 22%. A CPU profile shows no single layer that dominates, so making individual layers cheaper has little left to give (#20229).

## 2. Goals and scope

### Goals

- Hosted Turns read dense model streams in batches, so that CPU follows time and not the provider's chunk count.
- The first text and the end of a reply are not delayed.
- The text, its order, tool calls, usage and errors do not change.

### Non-goals

- The terminal UI, the daemon and every other host. They show text as it arrives.
- The publication windows, the Store protocol and the public API.
- A configuration switch.
- Gemini. Its generator builds its own requests and does not use the shared fetch wrapper.

## 3. Decisions

| Decision         | Choice                                                        | Reason                                                                                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where to batch   | The response body, before the provider SDK                    | It removes wake-ups for every later layer. Only the boundaries between reads change, so event framing and split characters are safe. Merging provider chunks as objects before the converter is not: some providers resend the whole text in every chunk, and the converter detects that per chunk. |
| How streams wake | Shared wakes on a 50 ms grid                                  | Streams that are due together share one event-loop turn. A separate 100 ms timer per stream cost more than no batching in a prototype. One wake for the whole process blocked the loop for more than 100 ms at 550 streams (§8).                                                                    |
| Window           | 200 ms, a constant. The grid makes the actual wait 150–200 ms | Equal to the shortest publication window. At 20 chunks/s, 100 ms would join only about two chunks.                                                                                                                                                                                                  |
| First text       | The first eight reads are handed on at once                   | Streams often open with frames that carry no text. A count is enough and keeps the wrapper unaware of provider formats.                                                                                                                                                                             |
| Slow streams     | A read after a pause of one window or more passes at once     | Batching could not join it with anything, so waiting would only delay it.                                                                                                                                                                                                                           |
| End and failure  | Never wait for the window                                     | Turn latency must not grow.                                                                                                                                                                                                                                                                         |
| Who turns it on  | A host policy that only the Hosted Turn sets                  | It follows `localToolsDisabled`. Other hosts keep today's behavior.                                                                                                                                                                                                                                 |

### Rejected

- **Pausing the socket.** The HTTP client delivers each network chunk separately, so a 10 s reply took 40 s.
- **Replacing the HTTP client.** It saved about 10 points more, but we would have to reproduce its error, redirect and decoding behavior.

## 4. Phase 1: read batching

`batchStreamReads` wraps the response body in a pull-based stream. After the opening reads, one pull collects reads until the shared wake is due, the source ends or fails, or 64 KiB are held. It then hands on one joined buffer.

- **Back-pressure.** The wrapper reads only while its consumer is waiting, and holds at most 64 KiB plus one read.
- **Failure.** Raising an error on a stream discards bytes that are queued but unread. The wrapper therefore hands on the bytes it has first. The failure stays in the pending read and is raised by the next pull.
- **Cancellation.** Cancelling the wrapper cancels the source. An aborted request fails the pending read at once.
- **Scope.** Only `text/event-stream` responses are wrapped. Status and headers are kept. `response.url` becomes empty, and only SDK debug logs read it on these paths.

The wrapper is installed in `buildSessionAwareFetch`, which the OpenAI-compatible, DashScope, OpenAI Responses and Anthropic generators share.

## 5. Phase 2: merging decoded text

After batching, one read still yields several provider chunks, and each passes alone through logging, the chat loop and the Turn. `mergeDecodedText` joins consecutive responses that carry only text, or only thoughts, when they are already decoded. It runs after the converter, under the same host policy, in the OpenAI-compatible and Anthropic generators.

- **No waiting.** It joins what is ready within the current event-loop turn. Text is never held for more to arrive.
- **What is joined.** One candidate with one part that has text and nothing else. Usage, a finish reason, a tool call or its preparation, a signature and any other field pass through as the same object. The joined response is a copy, because a generator may keep what it has yielded.
- **Leaving early.** Knowing that nothing more is ready takes a read that stays open while the consumer works. A consumer that stops in the middle must not wait for the provider, so leaving aborts the request and does not wait for the read to end. This is why the merge sits in the generators, which own the request, and not in the shared logging layer.
- **Not covered.** OpenAI Responses parts carry message metadata, and Gemini is out of scope.
- **Chunk boundaries.** The chat loop drops the filler `(empty content)` after a tool result only when it is a whole chunk. If a provider sends it with more text in one read, it is now joined and shown. We accept this, because the filler comes from Gemini.

## 6. Failure semantics

| Case                             | Outcome                                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The provider fails in the middle | Bytes received before the failure are processed, then the same error is raised.                                 |
| The Turn is cancelled            | The pending read ends at once. Up to one window of unprocessed text is dropped, as unread socket data is today. |
| The provider goes silent         | The idle guard measures from the last batch, so it can fire up to 200 ms later.                                 |
| The Harness process dies         | Up to one more window of text is lost. No client had seen it, and takeover asks the model again.                |

## 7. Compatibility and rollout

- Text after the opening can reach the publication buffer up to 200 ms later. This includes the first visible text after a long thought, because the wrapper does not know what the bytes mean.
- On Anthropic streams the last event of each batch waits for one more batch. The SDK version in use decodes the last frame of a read only when the next read arrives. Before batching, that event waited for the next chunk.
- No protocol, schema or stored format changes. Rollback is a revert.

## 8. Validation plan and acceptance criteria

- Unit tests cover the opening reads, the shared wakes, a pause, the end, a failure with a tail, a split character, the size limit, cancellation, and responses that are not event streams.
- For merging, unit tests cover joining, not waiting, thoughts next to text, every kind of response that must pass through, a failure after text, and a consumer that leaves while the provider is silent.
- A Hosted Turn sets the policy. A Config without it does not wrap the response.
- In the local benchmark, 200-chunk Turns use less main-thread CPU than on `main` in the same run, Turn duration does not grow, and every final text equals what the provider sent.
- Cloud: repeat the long-stream steps of #20962 with the order of the builds reversed. At 50 Turns/s the database is also near its limits, so lower Harness CPU may not raise throughput.

### Local results of phase 1, 2026-12-22

One bundle with batching switched per run, 200 chunks over 10 s, two runs in opposite order, means of two:

| Streams | Measure                  |      Off | One wake for all | 50 ms grid (chosen) |
| ------- | ------------------------ | -------: | ---------------: | ------------------: |
| 167     | Main-thread CPU per Turn |  25.3 ms |   18.5 ms (−27%) |      20.4 ms (−20%) |
| 167     | Event-loop delay p99     |   7–8 ms |         22–24 ms |            11–12 ms |
| 550     | Main-thread CPU per Turn |  14.5 ms |   13.0 ms (−10%) |      12.6 ms (−13%) |
| 550     | Event-loop delay p99     | 11–15 ms |       114–124 ms |            21–28 ms |
| 550     | Publication gap p99      |   506 ms |           633 ms |              510 ms |

First text and Turn duration did not change with the grid, and every final text was correct. CPU per Turn is lower at 550 streams because more chunks already share a wake-up there, which also leaves less to save.

### Local results of phase 2, 2026-12-22

The same setup with batching always on and merging switched per run. Every run used both orders. Means of 8 measurements per column at 167 streams and 12 at 550, across the prototype and the final code:

| Streams | Measure                  | Merging off |     Merging on |
| ------- | ------------------------ | ----------: | -------------: |
| 167     | Main-thread CPU per Turn |     19.1 ms |        19.2 ms |
| 167     | Event-loop delay p99     |       10 ms |          10 ms |
| 550     | Main-thread CPU per Turn |     14.0 ms | 12.5 ms (−11%) |
| 550     | Event-loop delay p99     |       46 ms |          32 ms |
| 550     | Publication gap p99      |      583 ms |         527 ms |

The three sets at 550 streams saved 13%, 14% and 6%, the last with the final code, so the size of the gain is uncertain. At 167 streams there is none. About 144 of the 200 chunks were joined at both loads. The machine was busier than for phase 1, so compare the columns and not the two tables. Every final text was correct.
