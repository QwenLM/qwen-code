# Leading content-only thinking block demotion

[English](2026-12-02-leading-thinking-block-demotion.md) | [简体中文](2026-12-02-leading-thinking-block-demotion.zh-CN.md)

Status: implemented on `fix/leading-thinking-demotion`.

## Problem

Some OpenAI-compatible providers return a hybrid-thinking response with no
`reasoning_content`: the reasoning is written into `content` as one or more
balanced `<think>`/`<thinking>` blocks followed by the answer. The converter's
content-only classifier rates a balanced leading block `clean`, so the whole
block reaches the visible channel and is also replayed into later history.
This is the leak tracked by #10791.

## Rule

When `contentOnlyThinkingTagLeaks` is enabled and the turn has no structured
reasoning, one or more consecutive balanced leading `think`/`<thinking>` blocks
followed by a visible answer are demoted to thought parts. Only the answer stays
visible.

The rule is deliberately narrow:

- block-only responses stay visible, except a tool-call finish, where
  completed blocks are reasoning;
- tags after visible prose are not parsed;
- tags inside fenced code after the leading block are not parsed; a fenced
  closing tag inside a leading block is still counted as structure (follow-up);
- an unclosed block at the start of the sequence is a `PROTOCOL_TAG_LEAK`;
- an unresolved opening prefix before the first block is a leak at a clean end
  and in non-streaming, while a finish chunk keeps the converter's existing
  release behavior;
- a later block or unresolved prefix truncated after a balanced one is released
  verbatim;
- streaming and non-streaming use the same demotion rule.

## State machine

`LeadingThinkingBlockDemoter` keeps one incremental parser state instead of
rescanning the whole buffer on every delta:

- `leading`: skipping whitespace before the first block, or deciding the turn
  is not block-led;
- `inBlock`: scanning nested tags until the opening block balances;
- `settled`: at least one block is closed; the next non-whitespace byte is
  either another opening tag or the visible answer.

The parser keeps the raw deltas for a verbatim release and records each block
body separately. Only the unconsumed tail is scanned, so a block body is not
rescanned; consumed body bytes leave the scan buffer. A partial tag at the end
is held until more bytes arrive; only an unresolved opening prefix before the
first block is capped (128 bytes, mirroring the converter's quarantine cap). A
confirmed opening tag is held until it closes or the stream ends, matching the
converter's own candidate handling for production leaks.

## Release outcomes

The parser reaches one of six verdicts; a truncated or aborted stream discards
the buffer instead:

1. **demoted** — balanced blocks plus an answer: leading whitespace, one thought
   part per block (with the separator before the next block carried onto the
   previous thought), then the answer text.
2. **block-only** — balanced blocks with no answer: the original bytes are
   released verbatim and stay visible.
3. **unclosed** — a block at the start of the sequence never balances: the
   original bytes are released and the caller raises `PROTOCOL_TAG_LEAK`. A
   short unresolved prefix before the first block is a leak at a clean end and
   in non-streaming, but a finish chunk may release it; a later block or prefix
   truncated after a balanced one is released verbatim without a leak.
4. **settled as reasoning** — the turn stopped being content-only (for example,
   `reasoning_content` arrived): a balanced held block is delivered as thought
   parts, and an open block that still never balances raises
   `PROTOCOL_TAG_LEAK`.
5. **released at a takeover** — a tagged-thinking takeover releases a bare
   unresolved prefix verbatim as visible prose, with no leak; the tagged
   parser owns the incoming candidate.
6. **capped prefix** — while the stream is still open, an unresolved opening
   prefix before the first block grows past 128 bytes: the buffer is released
   verbatim, no leak is raised, and demotion is abandoned for the turn. At a
   final flush the same prefix is classified `unclosed` instead.

On a streaming transport error or a completed-but-aborted end the buffer is
discarded without delivery. Delivering it would show the raw block and mark the
attempt as delivered content, which closes transport replay. The discard is
logged with its byte count. A clean end flushes it; a non-streaming response
checks the same unclosed verdict.

## Tool-call finish

A finish that resolves tool calls, whether they arrived in the finish chunk or
were completed in an earlier one, has no visible answer, but its completed
leading blocks are still reasoning. The demoter treats that finish as a resolved
answer for demotion purposes: the blocks become thought parts and the function
call follows. A block-only finish with no tool call remains visible.

## Validation

- Unit tests cover hold, demote, block-only, unclosed, capped prefix,
  incremental deltas, > 64 KiB blocks, whitespace inside tags, separators,
  whitespace-only tails, and tool-call finishes.
- Converter tests cover the non-streaming leak verdict, the whitespace class,
  tool-call finishes, and the converter's confirmed-opening hold while the
  demoter is inactive.
- Pipeline tests cover clean-end prefix leaks, the balanced-plus-unclosed shape,
  aborted clean ends, tool-call finishes, and the transport-error discard.
- The full `openaiContentGenerator` suite, `tsc --noEmit`, eslint and prettier
  must pass.

## Rejected alternatives

- Releasing the buffer on a transport error was rejected: it leaks the block and
  disables replay.
- Capping the whole buffer at 64 KiB was rejected: the longest production
  reasoning blocks would be released verbatim instead of demoted.
- Parsing tags after prose or inside fenced code was rejected: it would rewrite
  legitimate literal examples.

## Follow-ups

A fenced `</think>`/`</thinking>` inside a leading block still closes that block,
because the block scanner tracks no fence state. Teaching it to skip fenced
closers is a follow-up; this design only guarantees fence immunity on the
answer side.

The output-boundary work in #10559 can absorb this detector if it lands. The
other leak shapes (#10700, #10797) are out of scope.
