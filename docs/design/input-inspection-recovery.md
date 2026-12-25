# Continue after an input inspection rejection

[English](input-inspection-recovery.md) | [简体中文](input-inspection-recovery.zh-CN.md)

## Problem

A provider can reject the first request for a user prompt before returning
any output. The unanswered prompt then joins the next user message, including
after resume. This can cause repeated rejection as reported in
[#19697](https://github.com/QwenLM/qwen-code/issues/19697).

## Decision

Keep the visible transcript and surface the original error. Remove only the
matching trailing prompt from model history on an explicit HTTP 400 input
inspection rejection before model output. Preserve earlier turns. Leave
tool results, output rejections, ambiguous errors and ordinary retries alone.

Append a system record named `input_rejected` with the prompt ID. Ordinary CLI
sessions do not always record a `turn_result`. Both full and indexed replay
apply the marker only to the matching tail. Older sessions without this marker
retain their history. No text matching against user messages or file rollback
is involved.

Manual conversation rewind still removes the selected prompt and all later
turns from the active branch. Keep the live cut even with recording disabled.
After resume, use the next uniquely recorded prompt after consecutive rejected
inputs, or the end of model history if they are the last turns. A missing
prompt alone never implies rejection. A compression checkpoint resets these
associations. Rewind leaves the original records on the abandoned branch.

## Verification

With a local provider that rejects a marker, the failed turn must remain visible
and the next request must omit that marker both live and after resume. Verify
that unrelated failures and mismatched markers preserve history.
Rewind to a rejected input both immediately and after a successful follow-up.
Check the editable draft, active branch and next request after resume too.
