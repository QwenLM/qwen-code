# Read referenced sessions on demand

[English](session-reference-on-demand.md) | [简体中文](session-reference-on-demand.zh-CN.md)

## Problem

The terminal expands `@session` into the submitted prompt. Its excerpt budget
can retain an oversized newest message in full and cause the client to reject
the first model request. Web Shell already sends identifiers and offers
`read_session`, whose implementation still loads the complete transcript before
producing an excerpt.

## Design

- Ink, OpenTUI, headless mode, and Web Shell use the same turn-scoped reference
  tool. Session mentions resolve to IDs in the receiving workspace. The first
  request carries up to 16 distinct IDs in input order and explains how to read
  them. The picker, explicit IDs, and title lookup keep their existing syntax.
- Each admitted turn authorizes only its explicit references. An accepted
  mid-turn input can add IDs to that turn. Tool registration observes the
  workspace trust and tool permission checks. The turn releases its scope when
  it finishes or is cancelled.
- `read_session` accepts `session_id` and an optional `cursor`. The reader
  starts at the newest page and returns `next_cursor` for older records. The
  result includes visible user and assistant text and tool status. The
  serialized result, including truncation and pagination metadata, fits
  8,000 UTF-8 bytes. Invalid cursors and transcripts that exceed reader limits
  return a tool error the model can explain.

## Limits

Session matching probes bounded transcript metadata. The first tool call
opens the transcript through the same paginated reader used by session
history. A cursor identifies an older page in that snapshot. A truncated
excerpt retains the newest text from its page and sets `truncated` to
`true`.

A headless process restart starts with an empty reference scope. A fresh
mention authorizes another read after a restart.

## Verification

Inspect the wire requests in terminal and Web Shell runs with and without a
model-initiated read. Check that the reference text enters through the tool
result, that cancelled turns release access, and that a foreign workspace
cannot read the referenced transcript. Run the same checks against a 100 MiB
multi-turn session and a 100 MiB session dominated by one message. The first
request must reach the model in both cases.
