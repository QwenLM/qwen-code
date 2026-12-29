# Managed Agent Turn Usage and Duration

[English](2026-12-24-managed-turn-usage-and-duration.md) | [简体中文](2026-12-24-managed-turn-usage-and-duration.zh-CN.md)

Status: Implemented (tracks #22282)
Date: 2026-12-24

## Problem statement

A daemon Session shows a summary row above each Turn's reply with its input, cached and output tokens and how long it took. A Managed Agent Turn shows neither reliably:

- `/acp` frames carry no time, so clients time a Turn from when the frames arrived. After `session/load` the whole history arrives at once and every Turn reads as about `0s`.
- The only usage on `/acp` is `usage_update`, which describes the context window, not what the Turn consumed. Per-Turn tokens never leave the Harness.

## Goals and scope boundaries

In scope:

- Show the same per-Turn usage and duration live and after a reload, on `/acp` clients, the default Managed Agent UI and the `/acp` pilot UI.
- Use the daemon's rules for both, so the shared SDK and summary row code stays as it is.

Out of scope:

- A stored duration, new tables or columns, and usage reports or billing. Usage travels in rows that are already written.
- Backfilling Turns that settled before this change.
- Tokens spent by Hooks, compression, sub-agents and abandoned or retried model attempts. The Session statistics already cover them.

## Current state

- The Harness saves a statistics envelope with every committed model round. It holds the round's input and cached tokens (`context`) and output tokens (the last `main` sample).
- A Turn ends with `turn.settled`, whose `resultRef` points to a `managed-turn-result` body. The Harness turns that event into a `turn_complete` or `turn_error` envelope, and the server projects the envelope to a public event.
- The SDK adds `_meta.usage` of an `agent_message_chunk` to the Turn's reply and reads `_meta.timestamp` (epoch milliseconds) of every update. The row measures from the user message to the last assistant text. It appears when a Turn has steps to expand or usage.

## Proposed solution

### Usage

1. The Harness adds up the main-model tokens of the Turn, once per committed round. When it takes over a Session it rebuilds the total from the saved envelopes.
2. On settlement it writes `usage: { inputTokens, outputTokens, cachedReadTokens? }` into the `managed-turn-result` body, and copies it from there into the `turn_complete` or `turn_error` envelope.
3. The server keeps `usage` in the terminal public event when input and output are non-negative integers, and drops it otherwise.
4. Live `/acp` sends one blank `agent_message_chunk` with `_meta.usage` right before the Turn's terminal frame. `session/load` puts the same `_meta.usage` on the Turn's reply text.
5. The default UI reads `usage` from the terminal event.

### Duration

1. Text, thought, tool, plan and notice frames carry `_meta.timestamp`: the event's creation time live; on load, the time of the last text event for a text part and the creation time for a tool call.
2. The pilot UI keeps the time of the latest text for each reply and stamps its own user messages.
3. The default UI times a completed or cancelled Turn to its terminal event, also when a tool ran after the last text. A cancelled Turn without reply text ends with the cancellation row that daemon Sessions show, which carries the time.

## Design decisions and rationale

- **Timestamps instead of a duration field.** This is how the daemon works. A text part's `updatedAt` is the time of its last text event, so a reload measures the same interval that live clients saw on the server side.
- **Usage in the result body, not in the event payload.** The journal event shape is closed and validated on both sides. The result body is written once per Turn anyway, so there is no extra commit. The Harness reads it back from its resource cache.
- **All or nothing.** If any committed round did not report input or output, the Turn shows no usage rather than a total that is too low. An unreadable result body also drops usage and never delays the end of the Turn.
- **History is cut at the snapshot.** The load query reads terminal events only up to the snapshot sequence. A Turn that settles later is reported by the live stream, so a client that sums usage never counts a Turn twice.
- **Frame IDs.** Each frame of a terminal event has its own slot: `usage_update` at `sequence * 100`, usage at `+ 1` and the terminal frame at `+ 2`. A frame that is not sent leaves a gap. Before, the terminal frame moved up when `usage_update` was missing. The context can go stale between two reconnects, so a replay could send the terminal frame under an earlier ID and then again under the later one.
- **Stored records inside `/acp`.** The `/acp` code now reads stored events and items instead of their public form, because the public form only has seconds. Public REST responses keep their fields and units, apart from the new `usage` in terminal event data. This replaces the `PublicItemHandoffPage` record of the [history stream handoff design](2026-12-20-managed-history-stream-handoff.md).

## Compatibility

- An old server ignores `usage` in the envelope. An old Harness sends none, and the server and clients then show only the duration, and only on Turns with steps.
- An old server sends `usage_update` in the same slot, so a client that moves to a new server between the frames of one terminal event misses nothing. An old server may have sent the terminal frame in an earlier slot; a client that resumes right after it does not get it again. Rolling back is weaker: a client that received the usage frame from a new server and resumes on an old one before the terminal frame does not get that frame.

## Constraints and residual risks

- `/acp` does not echo the user message live, so a live client measures from its own clock and shows its clock skew. A reload uses server times only.
- Time spent waiting for an approval counts, as in the daemon.
- On `/acp` a Turn ends at its last text, so tool work after the last text is not counted. The default UI ends at the terminal event and can read slightly longer.
- A Turn without reply text has nowhere to show usage, as in the daemon.
- The row rounds up to whole seconds, so it still shows `0s` when the two times are equal; hiding that is a change to the shared row.
- `session/load` makes one more indexed query for each page that contains a reply.

## Validation and acceptance criteria

- Core: retried rounds count once, abandoned and compression calls do not count, a round without usage removes the total, and a takeover yields the same total.
- Serve: both terminal envelopes carry usage, and an unreadable result body still ends the Turn.
- Server: the projector rejects invalid usage; usage is sent once before the terminal and is not repeated on reconnect, also when the context went stale in between; history carries millisecond times and usage, and omits usage of Turns settled after the snapshot.
- Web Shell: usage lands on the Turn's last reply, a cancelled Turn is timed to its cancellation with or without a reply or a trailing tool, and a blank usage chunk neither changes the time nor creates a message.
- End to end: a Turn with a tool call shows the same usage live and after a reload, and a duration that differs only by clock skew.
