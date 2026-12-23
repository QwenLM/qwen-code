# Keep Fewer Event Objects in a Resident Hosted Session

[English](2026-12-22-hosted-resident-events.md) | [简体中文](2026-12-22-hosted-resident-events.zh-CN.md)

Status: 2026-12-22. Phase 1 is implemented. Phase 2 is a proposal; a throwaway prototype of its compression was tested and then removed. Code references are to `main` at `914df39cec`.

**Recommendation:** ship phase 1 (a cheaper history projection). Hold phase 2 (compressing old events) until memory is shown to be the limit. Neither phase is expected to fix the throughput loss of the 60-minute cloud run, for the reasons in [What this does not explain](#what-this-does-not-explain).

## Problem

A Hosted Session keeps every non-delta event it ever committed as JavaScript objects until it is suspended. Suspension needs 10 idle minutes, so a Session that stays active never releases them. [Resident memory reduction](2026-12-02-managed-session-authority-memory.md) already evicts settled `message.delta` events and caps ordinary transactions at 64, and left the other events as a non-goal.

In the [60-minute cloud run](https://github.com/QwenLM/qwen-code/issues/20962#issuecomment-7958384194), three Harness processes held about 100 Turns/s for 30 minutes and averaged 73/s in the last ten. Between the first and last ten minutes, heap used per process rose from 609 to 1,729 MiB, main-thread CPU from 18.9 to 27.4 ms per Turn, and CPU outside the main thread from 5.1 to 22.2 ms per Turn.

Two costs grow with the number of old events: the memory they hold, and the reads that visit all of them on every Turn.

## Measurements

Unless stated otherwise, local numbers come from the packaged Harness with a fake model and an in-process Store, running plain text Turns.

### What one Turn leaves behind

Heap snapshots after Turns 14 and 34 of 40 Sessions show 14.3 KB retained per Turn:

| Owner                                                         | KB per Turn |
| ------------------------------------------------------------- | ----------: |
| `VerifiedResourceCache`                                       |         6.1 |
| Session events, their ID index and the streamed-message index |     **4.6** |
| Resource store entries that the snapshot could not name       |         1.6 |
| Everything else, including noise                              |         2.0 |

A plain Turn retains 8.1 events, which are 7.2 KB as JSON.

### What a Turn reads from earlier Turns

`eventsInSequenceRange` has about 117 production call sites, nearly all starting at sequence 1. A plain Turn runs only six of these full scans, and they use few fields of old events:

| Reader                                                                                     | Needs from earlier Turns                                         |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| History projection                                                                         | `message.committed`, `checkpoint.committed`, `context.compacted` |
| `unsettledInputs` (twice), `inspectHostedRecovery`                                         | which inputs are unsettled, the last accepted Turn               |
| `acceptedInputSequence`                                                                    | whether one input ID was accepted                                |
| `excludedHostedPrompts`, `canProjectHostedHistoryFromCompaction`, on the projection's scan | Turns that settled as `error` or `cancelled`, known prompt IDs   |
| `hasBlockingHostedCleanupDebt`                                                             | cleanups that are still owed                                     |

Tool Turns add about three history projections per batch. Each accepted Shell call adds three scans for one call's `tool.intent` or `tool.receipt`.

### What those reads cost

CPU per call at 100 Turns of history. This is a benchmark of the compiled core package, using events captured from a real run and generated message bodies of the recorded sizes:

| Read                                                | µs per call |
| --------------------------------------------------- | ----------: |
| History projection                                  |     530–570 |
| of which decoding the message bodies (`JSON.parse`) |         260 |
| `unsettledInputs`                                   |       15–26 |
| `acceptedInputSequence`                             |           8 |

Walking the events is the small part. In the projection, the avoidable part is work done per event: it validated every body and checkpoint reference again, although parsing the event had already done so, and it awaited a checkpoint check for every event of any kind. In the earlier cloud run, repeated validation took 0.19 of the projection's 0.47 ms per Turn at minute 16.

### What old events cost in garbage collection

The Harness held a set of real events from settled Turns while running 200 Turns at a time with a 5-second model delay. Values are V8 worker-thread CPU per Turn, averaged over six rounds of 200 Turns, one run per row:

| Old events held             | CPU limit | Extra JS heap | V8 workers, ms per Turn |
| --------------------------- | --------- | ------------: | ----------------------: |
| None                        | none      |             0 |                     3.9 |
| Objects, as today           | none      |       ~500 MB |                     4.7 |
| Deflated bytes, same events | none      |            ~0 |                     3.9 |
| None                        | one core  |             0 |                     3.1 |
| Objects, as today           | one core  |       ~815 MB |                     5.0 |

Objects therefore cost about 1.5–2.3 ms per Turn for each extra GB, and compressed bytes cost nothing measurable. Single rounds ranged from 2.9 to 7.5 ms, so treat the slope as approximate.

An earlier version of this comparison showed a cost several times larger. It was wrong: the driver forces two full collections in its last round, and their CPU was counted. Rounds with forced collections are excluded above.

## What this does not explain

At one hour each process had served about 110,000 Turns, so events held about 0.5 GB. By the slope above, they account for about 0.7–1.1 ms per Turn, and the whole 1.1 GB of heap growth for about 1.7–2.6 ms. The cloud's CPU outside the main thread grew by **17 ms per Turn**. Holding 1.1 million small `ArrayBuffer`s, the cloud's hourly number, added only 0.9 ms locally.

So most of that growth has no known cause. It was computed as process CPU minus main-thread CPU, and no run has recorded which threads used it. The next cloud run should record CPU per thread (`/proc/<pid>/task/*/stat`, with thread names) every 30 seconds, together with `--trace-gc`. That run decides what to do about throughput. This document does not.

## Goals

- Each old Turn adds less CPU to every later Turn.
- If phase 2 is done, retained event objects fall by about three quarters, with no change to any caller.

Non-goals:

- Moving events out of the process. That needs asynchronous readers at about 117 call sites, and a design for old-history consumers that [HTTP Snapshot Recovery](2026-10-26-managed-http-snapshot-recovery.md) requires first.
- Changing the Store protocol, the journal, recovery images or local JSONL Sessions.
- `VerifiedResourceCache`, which retains more than events do and is separate work.

## Phase 1: a cheaper history projection

Three changes, with no new state and no change to any result:

- Await the checkpoint check only for `checkpoint.committed` events.
- Use the body reference of a message or compaction event as parsed, without validating it again.
- Do the same for the state reference of a checkpoint.

This is safe because every event the projection sees was built by the event parser, which rejects an invalid reference. That includes events from a local log, the HTTP Store and a recovery image. Store reads still check the bytes against the reference's length and digest.

| History   |   Before |    After |
| --------- | -------: | -------: |
| 20 Turns  |   105 µs |    74 µs |
| 100 Turns |   540 µs |   395 µs |
| 300 Turns | 1,610 µs | 1,140 µs |

Values are CPU per projection, averaged over two runs. The projection gets 27–30% cheaper. A tool Turn projects about three times per batch, so it saves this several times. Decoding message bodies is about two thirds of what remains.

### Why not indexes

An earlier version of this design planned indexes by event kind to replace the full scans. A benchmark of the scans alone, on the same events at 100 Turns of history, rejected them:

| Read                                   | Full scan | Lists per kind, merged by sequence | One dedicated list |
| -------------------------------------- | --------: | ---------------------------------: | -----------------: |
| `input.accepted` and `turn.settled`    |  15–26 µs |                           18–32 µs |           17–26 µs |
| Message, checkpoint, compaction events |   6–10 µs |                           13–19 µs |             4–5 µs |

Lists per kind are no faster, because merging them costs about as much as skipping the other events. A dedicated list saves at most about 5 µs of a 400 µs projection.

Answers updated on every commit, such as the set of unsettled inputs, would remove a scan completely. In the earlier cloud run at minute 16, however, `unsettledInputs`, `acceptedInputSequence` and `excludedHostedPrompts` together took only 0.1 ms per Turn, and each such answer is state that must always agree with the log. Indexes become worth that once reading an old event means decoding it, which is phase 2.

## Phase 2: compress old events in the process

Only the representation changes. Every event stays in the process, complete, and every read method keeps its signature and stays synchronous.

- The newest events stay as objects. When at least 128 are held, the oldest 64 become one block: their JSON, deflated at level 1 into an exact-size buffer, plus the first and last sequence and a 32-bit hash of each event ID.
- A range read decodes the blocks it overlaps. An event-ID lookup compares hashes and decodes a block only on a match, then checks the full ID.
- Blocks are cut by sequence, not by Turn, because Turns can interleave. A block never includes or passes the first `message.delta` of an unsettled Turn, since those deltas are still evicted later.
- Indexes keep per-Turn reads away from old blocks: message, checkpoint and compaction events in sequence order, inputs not yet settled, Turns that settled as `error` or `cancelled`, and cleanups still owed. The events they hold stay as objects, as do those in `latestByKind` and `receiptsByExecutionCall`. An index answers only for the current committed sequence.
- Lookups of one event use the existing `committedEvent` with fixed event IDs, or `committedReceipt`.
- `inspectHostedRecovery` picks the Turn that was _first_ accepted last. A second input for an older Turn must not change that choice.
- Decoded events get the shared `sessionKey` and `subject` objects back. A block that fails to decode raises `ManagedSessionRecordError`.
- Compression applies only when the journal supports `readCommittedEvents`, the condition that already gates delta eviction.
- After a cold open, blocks are built in slices so that a long history does not block the event loop.

Measured on real events, 64 per block:

|          |                         Value |
| -------- | ----------------------------: |
| Size     |               1.1 KB per Turn |
| Compress |                15 µs per Turn |
| Decode   | 15 µs per Turn of old history |

Expected result per old Turn: about 1.2 KB of objects and 1.1 KB outside the heap, instead of 4.6 KB of objects. At 110,000 Turns per process that is about 365 MiB less heap and 250 MiB less memory in total. By the measured slope it saves about 0.5–0.8 ms of CPU per Turn.

The indexes are required. Without them, a plain Turn's six scans over 100 old Turns would cost about 9 ms of decoding.

**When to do it:** when a process is limited by heap size or RAM rather than CPU. In the cloud run, heap used grew by about 1.1 GiB over the hour without levelling off, so a load of permanently active Sessions will reach the heap limit eventually. Ordinary Sessions are suspended after 10 idle minutes, and how many stay active for hours in production is not known.

### Prototype result

The prototype compressed every event as soon as it was committed, so every read of old events went through decoding.

- **Core:** 1,108 of 1,110 tests passed in 40 files. One failure counts accesses to the internal array. The other is a `readEvents` limit of `1.5`, which the prototype did not reproduce and an implementation must.
- **Hosted:** 4,532 of 4,533 tests passed in 163 files. The remaining one, in `hosted-harness-model.perf-adversarial.test.ts`, also fails on `main`.

No caller was found that compares events by identity.

## Alternatives

| Option                                   | Decision                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Read old events from the Store           | Rejected for now: asynchronous readers at about 117 call sites, and Store reads on tool and recovery paths |
| Keep old events as uncompressed JSON     | Rejected: 7.2 KB per Turn is more than the objects take                                                    |
| Cache parsed history between Turns       | Rejected: saves main-thread CPU but retains more                                                           |
| Suspend Sessions sooner than 10 minutes  | Complementary: helps when most Sessions are idle, does nothing for active ones, and adds cold opens        |
| More vCPUs or fewer Sessions per process | Complementary: postpones the limit                                                                         |

## Risks of phase 2

| Risk                                             | Mitigation                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| An index disagrees with the scan it replaces     | Tests compare both on the same journals, including interleaved Turns, wake inputs and cold opens |
| A frequent path still decodes old blocks         | Count decoded blocks; tests require zero for plain, file-tool and Shell Turns                    |
| Recovery decodes the same history many times     | Compress only after the open completes                                                           |
| An unsettled Turn with deltas blocks compression | Accepted: events stay as objects, as today                                                       |

## Validation

Phase 1:

- Existing projection, authority, side-query and Hosted suites pass unchanged.
- The next cloud profile shows no reference validation under the history projection, apart from Store reads.

Phase 2:

- Each index equals its scan on randomized journals, live and after a cold open.
- Core and Hosted suites pass with blocks of one event and no uncompressed tail.
- Heap snapshots show at most 1.5 KB of event objects and 1.3 KB of blocks retained per plain Turn.
- Plain, file-tool and Shell Turns decode no block at 100 Turns of history.
- A 60-minute cloud run reports heap growth per Turn and CPU per thread next to a baseline.

## Open questions

1. Which threads use the CPU outside the main thread in the cloud?
2. How long do production Sessions stay active without a 10-minute pause? This decides whether phase 2 is worth doing.
