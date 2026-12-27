# Web Shell dictation capture lifecycle

[English](web-shell-dictation-capture-lifecycle.md) | [简体中文](web-shell-dictation-capture-lifecycle.zh-CN.md)

## Problem and scope

A workspace settings notification used to revoke dictation even when only `general.vimMode` or `mcp.allowed` changed. Conversely, losing the microphone could leave the recording indicator and PCM sender running. This fix covers browser dictation only. It does not change gestures, draft recovery, review UI, the daemon protocol or Live calls.

## Decisions

- Count dictation invalidations separately inside the session provider. Keep the general settings counter for other consumers. Count `general.voice`, its descendants, an entire `general` write, and `voiceModel`, including mixed batches. Always invalidate on `settings_reloaded`: the child's changed keys compare cached settings, not the authorization used by the current capture. A provider without the optional signal falls back to the general counter.
- Require a matching client, workspace, owner, session, stream, registration generation and revision before enabling capture. Respect trust when a registry is present. Invalidate before waiting for status. A failed, delayed or obsolete read cannot enable a new target. Concurrent equivalent probes may share work, but cleanup separates new probes from pre-switch requests, including A → B → A.
- A recording owns its audio context for less time than its socket: normal stop releases audio but still awaits the final transcript. Detach device handlers before stopping tracks and closing the context. Reject queued PCM and callbacks after audio ownership ends. Handle `ended` and context closure during setup, allow the existing post-permission resume attempt, and treat a non-running context after setup as an interruption. Report a localized retryable error. Window blur alone is not a failure.

## Verification and acceptance

Exercise the session signal and the real button with virtual audio and a mock socket. Unrelated updates must preserve the connection, interim text and a single final insertion. Disable, trust or capability loss, removal, a target change or unmount must release resources and discard late results. An invalidated `flush()` resolves to `''`. Check interrupted startup and recording, normal stop, a second recording and callbacks from the first. No physical microphone or remote transcription is needed.
