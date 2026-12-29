# Stream progress window

[English](2026-12-10-stream-progress-window.md) | [简体中文](2026-12-10-stream-progress-window.zh-CN.md)

Status: proposed (2026-12-10).

## Problem

A streaming response is guarded twice. The idle watchdog (240 s) aborts a
stream that sends nothing. The lifetime cap (900 s) aborts a stream whose
accumulated upstream wait reaches 15 minutes, however steadily it is
producing. The cap was added for #8597, where an unattended review run sat on
a stream that never completed for hours; its tests model that as a drip of one
character every 500 ms, which never trips the idle watchdog.

The cap also cuts healthy streams. With `tool_stream` on, qwen3.8-max asked
for a 500-item array argument streamed reasoning and arguments at about
170 characters per second for over 15 minutes, was cut at 903 s, and the
retry generated everything again: 1678 s for one tool call. A long reasoning
phase behind a large output limit hits the same wall. A text-only stream
resumes through continuation after such a cut, but a stream that has started
a tool call is replayed from the start.

## Goals

- A stream that keeps delivering content is not cut before a much higher
  ceiling.
- Detect stalls on streams that keep sending chunks with little or no content.
- No stream that completes under today's 15-minute cap is cut by the change.
- No new setting.

Not goals: changing the idle watchdog; per-provider limits; a content check on
the Anthropic, Responses and Gemini wires (they get only the new ceiling, see
below); stopping a model that runs away while producing content.

## Design

### Two rules instead of one

1. **Progress window (Chat Completions only).** On each chunk, add its content
   to the window. Reaching 3000 characters starts a new window. If the count
   is still below 3000 and the current window has accumulated at least
   15 minutes of upstream wait, cut the stream on that chunk. A stream that
   completes under the old cap still completes.
2. **Ceiling (all wires).** The accumulated upstream wait may not exceed
   30 minutes (was 15).

Content is every non-empty string in a chunk's deltas except `role` and
tool-call `id` and `type`: text, reasoning (`reasoning_content`, `reasoning`,
`reasoning_details`), refusal, and tool-call names and arguments. Chunks with
an empty delta and usage-only chunks add nothing. Counting generously keeps
the failure on the safe side: a field that is not counted would make a
healthy stream look stalled. SSE comment lines never reach the guard; a
stream that sends only those stays the idle watchdog's case.

The idle watchdog and total cap bound the wait for the next chunk. A late
chunk can start a new window if its content brings the count to 3000. This
allows buffered arguments to count when they arrive after a long silence.

| Stream                               | Rate                | Today                  | With this change                          |
| ------------------------------------ | ------------------- | ---------------------- | ----------------------------------------- |
| chunks without content               | 0 chars             | cut at 15 min          | cut on the first chunk at or after 15 min |
| #8597-style incremental drip         | ~2 chars/s          | cut at 15 min          | cut on the first chunk at or after 15 min |
| content first, then a drip           | —                   | cut at 15 min          | same check from the last window reset     |
| very slow local model (~2 tokens/s)  | ~8 chars/s          | cut at 15 min          | passes until 30 min                       |
| cloud model, reasoning and arguments | hundreds of chars/s | cut at 15 min          | passes until 30 min                       |
| any stream that completes by 15 min  | —                   | completes              | completes                                 |
| nothing at all                       | —                   | idle watchdog at 240 s | idle watchdog at 240 s, unchanged         |

### Wires

The Chat Completions pipeline passes a content counter to the shared stream
guard. The Anthropic generator, the Gemini generator and the Responses
pipeline pass none: their long hidden-reasoning phases can send only events
without content, and their event shapes differ. They keep a ceiling-only
guard, now 30 minutes.

### Settings and errors

`QWEN_STREAM_MAX_LIFETIME_MS` / `streamMaxLifetimeMs` now set the ceiling
(default 1800000). `0` turns off both the ceiling and the progress window. The
window length and the character floor are constants.

A window cut raises `StreamLifetimeExceededError` (`ETIMEDOUT`). The message
reports the character count for the window and shows how to disable the check
with `QWEN_STREAM_MAX_LIFETIME_MS=0`.

## Risks

- **Longer worst case per request.** A stream that times out is replayed up to
  twice, or, after it has delivered text, continued up to three times. A
  request whose every attempt runs into the ceiling can therefore spend up to
  4 × 30 minutes of upstream wait (today 4 × 15).
- **Cumulative-snapshot routes keep only the ceiling against a drip.** Some
  DashScope routes resend the whole accumulated text in every delta; the
  response converter turns that into suffixes, but the window counts the raw
  chunk, so the repeated text counts again on each one. A stalled drip on such
  a route passes every window and is cut at the 30-minute ceiling rather than
  at 15 minutes. Healthy streams there are unaffected: the count only runs
  high. Counting only new text would need the converter's stateful snapshot
  detection inside the guard, which this change leaves out.
- **A stall can be caught later than the old cap.** Even with no progress, a
  stream can pass 15 minutes while waiting for its next chunk. Reaching 3000
  characters starts a new window, which can also delay detection. The idle
  watchdog and total cap bound the wait.
- A model that runs away while producing content, for example inside a tool
  argument that now streams (#18528), passes every window and ends only at
  `max_tokens` or the 30-minute ceiling, per attempt.
- The window cannot be turned off on its own; `QWEN_STREAM_MAX_LIFETIME_MS=0`
  turns off both rules. A user who raised the variable so that a stream with
  little content could run past 15 minutes now needs `0` instead.
- The PR review workflow already sets `QWEN_STREAM_MAX_LIFETIME_MS=1800000`,
  which is now the default; it gains the window.

## Validation

Chat pipeline unit tests cover empty chunks and an incremental drip,
including after a window reset. They also cover a sparse stream completing
before 15 minutes, steady output reaching the new cap, a large chunk after
a long silence, the `0` setting, and the chunk content counter. The
Anthropic test covers its new default cap.

End to end against a mock (default guards): content-less chunks, a drip, and a
steady stream that finishes after 16 minutes, on the latest release and on
this change.

## Acceptance criteria

- The streams in the table behave as listed.
- Build, typecheck and the touched unit tests pass.
