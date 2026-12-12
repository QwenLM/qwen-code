# Preserve microcompaction on session resume

[English](2026-12-08-microcompaction-resume.md) | [简体中文](2026-12-08-microcompaction-resume.zh-CN.md)

## Problem

Automatic microcompaction replaces older tool results and media in the model-facing history. A cold restore rebuilds that history from the transcript. Previously cleared results can return to the next model request and cause it to exceed the provider's input limit.

## Design

Write a model-only transcript record for each applied microcompaction. It holds the edit kind and the original part's identity and occurrence. Tool responses use the call ID when available. Media use a payload digest and, when available, a separate prompt ID. A session fork remaps the edit's prompt ID together with the original prompt. Tool responses without an ID use a digest of the original payload.

Apply the edits in transcript order when rebuilding model history. A full compression checkpoint still supplies the replacement base, so only newer edits need to be replayed. The small edits leave original results available in the transcript and preserve pending messages or tool responses that were recorded before the edit and have yet to enter the live history. Transcripts written by older clients can still be resumed.

Older transcripts lack a record of earlier microcompaction edits, so those edits cannot be reconstructed. Recovery when a full summarization request already exceeds the provider's limit is tracked in [#19506](https://github.com/QwenLM/qwen-code/issues/19506).

## Verification

Drive two real tool results through a local mock model, trigger automatic microcompaction, and capture the outgoing model request. Stop the daemon, turn off new clearing, reload the same session, and capture the next request. The ordered tool-call IDs and their contents must match, with the old result cleared and the recent result readable. Projection tests cover repeated media, a pending message already in the transcript, and image and file placeholders across successive forks.
