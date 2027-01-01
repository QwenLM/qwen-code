# Web Shell: confirm edits made during dictation submission

[English](web-shell-dictation-draft-boundary.md) | [简体中文](web-shell-dictation-draft-boundary.zh-CN.md)

## Problem and scope

Send and Enter wait for the final transcript, then read the live draft. Edits
made while waiting can therefore be sent or queued without confirmation. The
normal cursor insertion can also replace text selected after Send. This fix
covers submission of active dictation, not capture, empty results, or the
collapsed transcript review action.

## Decision

Check ownership and revision **before** inserting the transcript. A post-insert
comparison against the original draft would reject the transcript itself. Use
the CodeMirror document or textarea revision rather than comparing strings:
typing and then undoing is still an edit. Include the selection, tags, restored
annotations, attachments, reply quotes, input mode, workflow
request/effective/available state, pending mode-change flags and whether the
composer is collapsed. A mode
change marks the composer busy before its response, so that transition
invalidates a pending send immediately. Both Send controls share the same
single-flight gate.

- On unmount or a different session or workspace, discard the late result.
- For a changed draft, append once at the end without replacing the selection,
  cancel this submission and leave the draft editable.
- Otherwise keep normal cursor insertion and submit once.

Only the voice bridge opts into guarded insertion. Ordinary submits stay
synchronous and host `prepareSubmit` callbacks may still edit the draft.

## Verification

Delay the WebSocket final in Chromium with a fake microphone and mock daemon.
Verify zero prompts after editing and one complete prompt upon confirmation;
repeated Enter without edits must send once. Exercise both editor backends,
new selections, edit-and-undo, metadata, mode changes, switches and unmount in
component tests. No real audio or transcription service is required.
