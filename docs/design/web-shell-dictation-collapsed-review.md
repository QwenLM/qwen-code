# Reviewing dictation with the mobile composer hidden

[English](web-shell-dictation-collapsed-review.md) | [简体中文](web-shell-dictation-collapsed-review.zh-CN.md)

## Problem

The collapsed preview shows speech alone, but the composer sends or queues the entire draft. A selection can also be replaced by a transcript the user intended to add. In shell mode even a blank input changes the meaning of Send.

## Decision

- Enable collapsed Send only for an empty, ordinary prompt. Text (including whitespace), tags, files, images, shell, non-default approval, plan or workflow mode require editing. Treat command prefixes `!` and `/` as commands even if they first appear in the final transcript.
- Without a send callback, stopping dictation appends the transcript and reveals the draft without focusing the keyboard. If review is already open when the draft changes, remove Send but retain the transcript, Edit and Discard. Edit appends instead of replacing a hidden selection.
- Direct send reuses the composer's shared submit path rather than starting a second flush. Finalization ownership and general draft-revision checks for both Send paths live in #22182; this PR routes a final command prefix or a hidden draft arriving during collapsed finalization to insert-and-reveal review and cancels the submit, preserves a selection made while waiting, and discards results from another draft scope. No changes to persistent controls.

## Acceptance

At 390 × 844, verify the actual prompt with mocked audio and transport. Empty ordinary drafts support direct send and batch review, edit, discard and send. With a draft, attachment, tag or special mode, require an explicit expanded submit. Change the draft during capture, collapsed finalization and review; verify no silent replacement, send or queue. Switching sessions must not deliver the previous transcript.
