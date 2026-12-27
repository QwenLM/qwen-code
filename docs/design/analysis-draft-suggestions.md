# Session suggestions for analysis drafts

[English](analysis-draft-suggestions.md) | [简体中文](analysis-draft-suggestions.zh-CN.md)

## Problem and scope

SQL explanation, SQL change and table quick questions append editable text. The 700 ms session classifier can send it to `/generate` before Send. Keep these drafts local without disabling ordinary suggestions or changing explicit submission, MCP or Managed pending behavior.

## Decision and limits

Mark the draft with `suppressSessionSuggestion` before insertion, not by matching SQL or translated labels. Carry the flag through edits, shared composer state and the existing local reference draft envelope. Only the classifier receives empty input, cancelling pending work and preventing rescheduling. Clearing the text resets protection; CodeMirror restores it when undo or redo brings the text back. A host handoff carries the flag with the text, not attachments. Other sessions use their own drafts. Old unmarked drafts and manually pasted text have no provenance. This does not recall requests already sent.

Command payloads omit assets. Compare the live selection to the original selection, not the filtered payload, and check for edits before clearing it on acceptance.

## Acceptance

On desktop and narrow Chromium, wait 1.8 s after each analysis action, edit and restore. Expect no additional `/generate`, `/prompt`, model or MCP calls. Ordinary input must still reach the classifier. Test pending timer cancellation and accepted `/`, `!`, `！` commands with unchanged and edited drafts.
