# Read referenced sessions on demand

[English](session-reference-on-demand.md) | [简体中文](session-reference-on-demand.zh-CN.md)

## Problem

The terminal expands `@session` into the submitted prompt. Its excerpt budget
can retain an oversized newest message in full and cause the client to reject
the first model request. Web Shell already sends identifiers and offers
`read_session`, whose implementation still loads the complete transcript before
producing an excerpt.

## Design

- Ink, OpenTUI, headless mode, and Web Shell via ACP use the same turn-scoped
  reference tool. Session mentions resolve to IDs in the receiving workspace. The first
  request carries up to 16 distinct IDs in input order and explains how to read
  them. The picker, explicit IDs, and title lookup keep their existing syntax.
- Each admitted turn authorizes only its explicit references. An accepted
  mid-turn input can add IDs to that turn. Tool registration observes the
  workspace trust and tool permission checks. The turn releases its scope when
  it finishes or is cancelled. In ACP, references are scoped to local interactive
  prompts and their accepted mid-turn user messages.
- `read_session` accepts `session_id` and an optional `cursor`. The reader
  starts at the newest page and returns `next_cursor` for older records. The
  result includes visible user and assistant text and tool status. The
  serialized result, including truncation and pagination metadata, fits
  8,000 UTF-8 bytes. Invalid cursors and transcripts that exceed reader limits
  return a tool error the model can explain.

## Limits

Session matching probes bounded transcript metadata and uses the tolerant JSONL
reader on the same file when the fast probe cannot parse the head. The first
tool call opens the transcript through the paginated session-history reader.
If an excerpt exceeds the output budget, it returns the newest text and sets
`truncated` to `true`. The cursor retrieves the rest of that page before moving
on to older records, including the start of a long message within the reader limit.

Model requests keep the read instruction only for references authorized by the
current turn. If a later turn, resumed session, or forked chat replays an expired
block, the model sees the reference IDs with a note asking for a fresh mention.
The transcript records the original reference blocks.

## Verification

Inspect the wire requests in terminal and Web Shell runs with and without a
model-initiated read. Check that the reference text enters through the tool
result, that cancelled turns release access, and that a foreign workspace
cannot read the referenced transcript. Check that an active turn can continue
reading after a tool result. In headless mode, check that later turns, ordinary
resume, and interrupted-turn recovery report expired access when replaying a
reference block. Run the same checks against a 100 MiB multi-turn session and
a 100 MiB session dominated by one message. The first request must reach the
model in both cases. Walk the cursors through a dense transcript and a long
Unicode message to verify that every page's visible text is reachable within
the byte cap.
