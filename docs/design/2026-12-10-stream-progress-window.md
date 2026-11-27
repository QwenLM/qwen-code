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
- A stream that keeps arriving but delivers little or no content from the
  start is still cut, no later than today.
- No stream that completes under today's 15-minute cap is cut by the change.
- No new setting.

Not goals: changing the idle watchdog; per-provider limits; a content check on
the Anthropic, Responses and Gemini wires (they get only the new ceiling, see
below); stopping a model that runs away while producing content.

## Design

### Two rules instead of one

1. **Progress window (Chat Completions only).** Every 3000 characters of new
   content must arrive within 15 minutes of upstream wait. The count restarts
   as soon as it reaches 3000; a stream that spends 15 minutes of upstream
   wait without reaching it is cut. The floor is about 3.3 characters per
   second, and a stall is caught at most 15 minutes after the last progress,
   whatever came before it. The window is as long as today's cap, so a stream
   that completes under that cap never fills a window without completing.
2. **Ceiling (all wires).** The accumulated upstream wait may not exceed
   30 minutes (was 15).

Content is every non-empty string in a chunk's deltas except `role` and
tool-call `id` and `type`: text, reasoning (`reasoning_content`, `reasoning`,
`reasoning_details`), refusal, and tool-call names and arguments. Chunks with
an empty delta and usage-only chunks add nothing. Counting generously keeps
the failure on the safe side: a field that is not counted would make a
healthy stream look stalled. SSE comment lines never reach the guard; a
stream that sends only those stays the idle watchdog's case.

The window is checked only when a chunk arrives, after its characters are
added. A stream that sends nothing is the idle watchdog's case, and a buffered
argument that lands after a long silence (when a user raised the idle timeout)
counts as the progress it is.

| Stream                               | Rate                | Today                  | With this change                     |
| ------------------------------------ | ------------------- | ---------------------- | ------------------------------------ |
| chunks without content               | 0 chars             | cut at 15 min          | cut at 15 min                        |
| #8597-style drip                     | ~2 chars/s          | cut at 15 min          | cut 15 min after the last 3000 chars |
| content first, then a drip           | —                   | cut at 15 min          | cut 15 min after the drip starts     |
| very slow local model (~2 tokens/s)  | ~8 chars/s          | cut at 15 min          | passes until 30 min                  |
| cloud model, reasoning and arguments | hundreds of chars/s | cut at 15 min          | passes until 30 min                  |
| any stream that completes by 15 min  | —                   | completes              | completes                            |
| nothing at all                       | —                   | idle watchdog at 240 s | idle watchdog at 240 s, unchanged    |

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

A window cut raises the same `StreamLifetimeExceededError` (`ETIMEDOUT`) with
the character count, so retries, classification and telemetry are unchanged;
the CLI recognises stream timeouts by code, not by text. Its message says the
stream delivered N characters of new content in its last 15 minutes and that
`QWEN_STREAM_MAX_LIFETIME_MS=0` turns the check off; raising the variable does
not change the window.

## Risks

- **Longer worst case per request.** A stream timeout gets two retries, so a
  request that runs into the ceiling every time can take 3 × 30 minutes
  (today 3 × 15).
- **A stall after real progress is caught later than today.** A stream that
  produced content for a while and then stalls is cut 15 minutes after its
  last progress, not 15 minutes after it started; the ceiling bounds it.
- A model that runs away while producing content, for example inside a tool
  argument that now streams (#18528), passes every window and ends only at
  `max_tokens` or the 30-minute ceiling, per attempt.
- The window cannot be turned off on its own; `QWEN_STREAM_MAX_LIFETIME_MS=0`
  turns off both rules. A user who raised the variable so that a stream with
  little content could run past 15 minutes now needs `0` instead.
- The PR review workflow already sets `QWEN_STREAM_MAX_LIFETIME_MS=1800000`,
  which is now the default; it gains the window.

## Validation

Unit tests on the shared guard through the Chat pipeline: content-less chunks
and a slow drip are cut at the window; content followed by a drip is cut one
window after the drip starts; a content-less stream that completes just
before 15 minutes completes; a steady stream passes the old 15-minute mark and
stops at the ceiling; a long silence followed by one large chunk passes; `0`
disables both; the chunk counter counts every content field. The Anthropic
wire keeps the ceiling only.

End to end against a mock (default guards): content-less chunks, a drip, and a
steady stream that finishes after 16 minutes, on the latest release and on
this change.

## Acceptance criteria

- The streams in the table behave as listed.
- Build, typecheck and the touched unit tests pass.
