# Keep Fewer Event Objects in a Resident Hosted Session

[English](2026-12-22-hosted-resident-events.md) | [简体中文](2026-12-22-hosted-resident-events.zh-CN.md)

Status: 2026-12-23. Phases 1 and 2 are implemented. Measurements marked as cloud results come from phase 1 and from a prototype of phase 2, not from the final code. Code references are to `main` at `914df39cec`.

**Summary:** phase 1 makes the history projection cheaper. Phase 2 compresses old events in the process, because marking the retained heap turned out to be the largest growing CPU cost in the cloud. Compression slows that growth. It does not stop it, and it does not by itself sustain 100 Turns/s for an hour. See [What the cloud runs showed](#what-the-cloud-runs-showed).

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

## What the cloud runs showed

The slope above predicted that the whole 1.1 GB of heap growth would cost about 1.7–2.6 ms per Turn. The cloud's CPU outside the main thread grew by 17 ms. Two later runs show where that CPU goes.

**Which threads.** A [run with CPU per thread](https://github.com/QwenLM/qwen-code/issues/20962#issuecomment-7972815587) on 8 vCPUs attributes 20.8 of the 30.2 ms per Turn of growth to V8 worker threads. In late samples 94–96% of their work is garbage collection, mostly concurrent marking. One full collection cost about 5.2 s of worker CPU there, against about 1.0 s locally at a similar heap size. The reason for that gap is not known, so local slopes understate what retained objects cost in the cloud.

**What compression saves.** An [A/B test of a prototype](https://github.com/QwenLM/qwen-code/issues/20962#issuecomment-7985353637) ran two pairs of 60-minute windows in opposite order:

| Compression relative to objects                      | Pair 1    | Pair 2                  |
| ---------------------------------------------------- | --------- | ----------------------- |
| Median heap after a full collection, last 10 minutes | −273 MB   | −274 MB                 |
| Growth of V8 worker CPU per Turn                     | −23%      | −31%                    |
| Main-thread CPU per Turn, first 10 minutes           | +0.76 ms  | −0.58 ms                |
| First rejected Turn (`409`)                          | 7 s later | none, against minute 41 |

The first two rows are consistent. The last two are not: the second window of each pair used more main-thread CPU whichever variant it ran, and the first rejection varied too much to attribute.

**What remains unexplained.** All four windows show a sudden rise in CPU near minute 55, with and without compression. A burst of resource reads comes just before it. Its cause is being investigated separately and is not part of this design.

## Goals

- Each old Turn adds less CPU to every later Turn.
- Retained event objects fall by more than half, and no Turn decodes compressed events on its normal path.

Non-goals:

- Moving events out of the process. That needs asynchronous readers at about 117 call sites, and a design for old-history consumers that [HTTP Snapshot Recovery](2026-10-26-managed-http-snapshot-recovery.md) requires first.
- Changing the Store protocol, the journal, the content of recovery images or local JSONL Sessions.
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

Answers updated on every commit, such as the set of unsettled inputs, would remove a scan completely. In the earlier cloud run at minute 16, however, `unsettledInputs`, `acceptedInputSequence` and `excludedHostedPrompts` together took only 0.1 ms per Turn, and each such answer is state that must always agree with the log. That changes once reading an old event means decoding it, so phase 2 keeps an outline for these reads.

## Phase 2: compress old events in the process

Only the representation changes. Every event stays in the process, complete. The existing read methods keep their signatures, stay synchronous and decode what they need.

**Storage**

- The newest events stay as objects. When at least 128 are held, the oldest 64 become one block: their JSON, deflated at level 1 into an exact-size buffer, plus the first and last sequence and a 32-bit hash of each event ID.
- A range read decodes the blocks it overlaps. An event-ID lookup compares hashes and decodes a block only on a match, then checks the full ID.
- Compression runs only when a Turn settles. A Turn therefore never compresses its own events, and the scans of a cold open or a recovery finish before any block exists.
- Blocks are cut by sequence, not by Turn, because Turns can interleave. A block never includes or passes the first `message.delta` of an unsettled Turn, since those deltas are still evicted later.
- Decoded events get the shared `sessionKey` and `subject` objects back.
- Compression applies only when the journal supports `readCommittedEvents`, the condition that already gates delta eviction. Local JSONL Sessions keep objects.
- The tracker that prepares recovery images held its own references to every event. It now keeps them in a compressed log of its own, otherwise nothing would be freed while recovery images are enabled.

**Reads that must not decode**

- `eventOutline(throughSequence)` returns the log reduced to six kinds of event (accepted inputs, settled Turns, messages, compactions, checkpoints and cleanups) and to the payload fields a Turn reads from them. The body reference of an input is not kept; the wake pump reads it by sequence for the one input it starts. Old events have a small copy with only those fields.
- The outline has its own type. Reading a kind or a field that it does not keep fails to compile, so a reader cannot silently miss data.
- `findLastEvent(matches)` searches from the newest event. Looking up the current Turn's intent, input or selection ends before it reaches a block.
- `committedReceipt` maps an execution call to a sequence instead of an event.
- Reads that repeat use these: those of every Turn and tool call, hook batches, the wake pump and the approval classifier. Paths that run once per action still read complete events and may decode, for example recovery, acquiring a hook Runtime, `todo_write`, loops and automations. Plan mode does so on each tool batch until the plan is approved.

The outline replaces the answers per question that an earlier version of this design planned, such as a set of unsettled inputs. The readers keep their existing logic, so there is no second copy of it that could disagree with the log.

Measured on real events, 64 per block:

|          |                         Value |
| -------- | ----------------------------: |
| Size     |               1.1 KB per Turn |
| Compress |                15 µs per Turn |
| Decode   | 15 µs per Turn of old history |

Decoding on every Turn would not be affordable: a plain Turn's six scans over 100 old Turns would cost about 9 ms.

### Result

The packaged Harness ran plain Turns twice at the same time, from one build, with compression on and switched off. Heap was measured after full collections every four Turns, from Turn 20 to Turn 64 of 12 Sessions:

| Per Turn                    | Compression relative to objects |
| --------------------------- | ------------------------------: |
| Heap                        |                         −2.8 KB |
| Compressed bytes outside it |                         +1.2 KB |
| Process CPU                 |      no difference (41.9, 41.8) |
| Blocks decoded              |                               0 |

Turns with three rounds of file tools also decoded no block. At 110,000 Turns per process this is about 300 MB less heap, in line with the 273 MB of the cloud prototype.

When recovery images are enabled, their tracker holds a second compressed copy, so the bytes outside the heap double.

## Alternatives

| Option                                   | Decision                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Read old events from the Store           | Rejected for now: asynchronous readers at about 117 call sites, and Store reads on tool and recovery paths |
| Keep old events as uncompressed JSON     | Rejected: 7.2 KB per Turn is more than the objects take                                                    |
| Cache parsed history between Turns       | Rejected: saves main-thread CPU but retains more                                                           |
| Suspend Sessions sooner than 10 minutes  | Complementary: helps when most Sessions are idle, does nothing for active ones, and adds cold opens        |
| More vCPUs or fewer Sessions per process | Complementary: postpones the limit                                                                         |

## Risks of phase 2

| Risk                                                                                   | Mitigation                                                                                                                |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| An outline read differs from the full read                                             | The type allows only kept fields; the outline is a filter of the same log, in the same order                              |
| A frequent path still decodes old blocks                                               | A test fails when a second plain Turn reads from the start of the log; decodes were counted for plain and file-tool Turns |
| The first settlement after opening a long Session compresses its whole history at once | Accepted: 15 µs per old Turn, so 15 ms for 1,000 Turns                                                                    |
| Publishing a recovery image decodes the whole log                                      | Accepted: 15 µs per old Turn, once per publication or per 1,024 transactions                                              |
| Checking a new event ID compares it with the hashes of every block                     | Accepted: 0.7 µs per event at 100 Turns and 9 µs at 2,000. The cloud run reached about 105 Turns per Session in an hour   |
| An unsettled Turn with deltas blocks compression                                       | Accepted: events stay as objects, as today                                                                                |

## Validation

Phase 1:

- Existing projection, authority, side-query and Hosted suites pass unchanged.
- The next cloud profile shows no reference validation under the history projection, apart from Store reads.

Phase 2:

- On randomized logs, every read of a compressed log equals the same read of an uncompressed one. A compressed Session equals the same journal opened cold.
- Core and Hosted suites pass with every event compressed after every commit, apart from tests that pin object identity, the block size or when compression happens.
- A recovery image built from compressed events equals a full replay.
- Plain and file-tool Turns decode no block in the packaged Harness. For Shell, hook, wake, MCP and monitor Turns, the callers that decode were recorded while their test suites ran with every event compressed; the ones that repeat were converted, except for plan mode.
- Still to do: a 60-minute cloud run of the final code, reporting heap after full collections and CPU per thread next to a baseline. Compare up to minute 50 only, because of the unexplained rise near minute 55.

## Open questions

1. What causes the rise in CPU near minute 55 of the cloud runs?
2. Why does one full collection cost about five times more worker CPU in the cloud than locally at a similar heap size?
