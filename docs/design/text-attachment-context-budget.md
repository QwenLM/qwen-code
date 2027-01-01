# Text attachment context budget

[English](text-attachment-context-budget.md) | [简体中文](text-attachment-context-budget.zh-CN.md)

## Problem

Web Shell folds pasted text at 200 lines or 8,000 JavaScript characters into a
text attachment. Uploading already saves the original in the daemon's session
attachment store, but prompt resolution expands the entire text into model
input. A folded attachment can therefore exhaust the model context before the
model receives the user's instruction.

## Behavior

Keep text inline when it fits the estimated context budget. When it does not,
replace the largest text attachment bodies with file references until the
request fits or no eligible bodies remain. Preserve the instruction and every
original file. The reference tells the model that the text has not been read
and directs it to retrieve relevant ranges with bounded file or shell reads.
Once a turn carries a reference, later turns do not expand it back into the full
body, even if compression frees enough space. Compaction can summarize earlier
turns under its existing retention rules. The budget is re-evaluated for an
attachment when the user submits it again.

This changes model input, not the attachment card or transcript display. It
does not increase the context window. Retrieved text still consumes tokens,
and the existing read-output limits and context guard remain in effect.

## Data flow

1. The attachment store adds `qwen.daemon.attachmentPath` to resolved text
   resources, using the actual stored path, including fallback storage paths.
   Image and binary resources retain their existing behavior.
2. ACP prompt resolution preserves the full text and attaches serializable
   `qwen-code:text-attachment` part metadata containing the URI and path.
   Resources without an absolute stored path remain inline.
3. After existing tool output budgeting, the core send boundary first defers
   attachment bodies only if the pending input itself exceeds the selected
   route's hard threshold, including the existing 20,000-token overhead
   allowance. Otherwise history compression gets its normal opportunity to
   make room. After compression, a second pass uses the remaining history and
   pending-input budget, the existing conservative new-input factor, and the
   overhead allowance when counts are estimate-derived. A CJK-aware adjustment
   prevents attachment text from being costed solely as characters divided by
   four. These are estimates, not a provider tokenizer or a guarantee against
   every context overflow.
4. Eligible text bodies are replaced in descending estimated token savings.
   Small bodies remain inline when there is room; multiple attachments share
   the remaining budget. The replacement carries a quoted absolute path and
   bounded-read guidance. It does not silently truncate the original.
5. The chosen representation enters model history and prepared-request
   snapshots. Retries reuse it, and subsequent model calls do not re-expand
   deferred text. ACP also records bounded file references with the original
   user instruction, including mid-turn input, so normal transcript restore
   retains a path even when the model has not read the file yet. The display
   projection remains unchanged. Restored attachments use references rather
   than re-expanding full bodies. The internal metadata is not sent as provider
   API fields. Compression checkpoints are written after the final attachment
   decision and output-token clamping uses the updated pending input.

## Boundaries

Deferral requires a file-read or shell/exec tool in the request and tools running
on the daemon host. SSH execution environments keep the existing inline path
because a daemon-local attachment is not necessarily available remotely.
Normal file permission checks still apply, including custom attachment roots.
This change does not grant read permission or copy files to another host.

If history or ordinary prompt text alone is too large, existing compaction and
the hard guard still decide whether sending is safe. Inline resources without
a stored path, images, binary attachments, upload size limits, and unrelated
HTTP response parsing are outside this change. Existing session attachment
retention and deletion semantics remain in force.

Cross-session path rebinding is not part of this change. A fork's copied model
history can still reference the source session's attachment path. Deleting or
moving that source file can make the reference unavailable even when the fork
has an attachment copy. This attachment lifecycle gap needs a separate
store-owned rebinding change; the validation below does not certify that case.

## Validation and acceptance

- A text attachment larger than the model window reaches a loopback model as a
  short reference, retaining the user's instruction and the complete file.
- The model can read a range near the end of the original file through the
  normal tool path, then finish the turn.
- Small attachments, multiple attachments, prior history, and CJK text use the
  same budget decision; missing paths and unsupported execution environments
  preserve inline behavior.
- A new attachment that fits after history compression in its submission turn
  remains inline in both the request and compression checkpoint.
- Mid-turn prompt assembly preserves attachment metadata, and retries and
  restored sessions do not re-inflate a deferred attachment. A turn that only
  acknowledges the attachment must retain the reference after restart, without
  depending on a previous file tool call to carry the path.
- After a restart, compress a conversation containing an unread deferred
  attachment. The compaction input and checkpoint omit the full body. Verify
  that a summary retaining the file path enables the first bounded read.
- Existing hard-rescue tests, attachment-store tests, prompt integration tests,
  type checking, build, and bundle checks pass.

The reproduction and daemon verification use isolated runtime directories and
synthetic content. They do not use a production conversation or external model.
