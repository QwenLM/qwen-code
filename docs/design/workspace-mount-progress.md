# Managed workspace mount waits

[English](workspace-mount-progress.md) | [简体中文](workspace-mount-progress.zh-CN.md)

## Problem and scope

After a tool turn starts, a definite `409 workspace_busy` queues acquisition but only stderr explains the delay. Show the reason in the selected session, not a new turn phase. Do not change admission, polling, ownership, cleanup, Java storage or recovery.

## Design

`HostedWorkspaceToolTurn` reports the first busy retry and exit against the actual waiting call. Reuse the turn's bounded ephemeral ingest buffer and `tool_call_update` with `queued` (reserved here for mount contention), then `pending` before normal tool execution. Neither update asserts execution or creates a synthetic tool. Carry only the current call ID and name, never broker details or holder identity. Do not await buffer capacity on the acquisition path. Pull-only or unsupported transports retain the previous display.

Web Shell projects the raw status for live events and in-progress items. `ManagedSessionProgress` derives the label from the active session and turn, keeping elapsed time. Cancellation, terminal state and subsequent tool progress supersede the wait. Delivery is best effort: an interrupted stream may miss a transition; the next item snapshot or terminal state is authoritative.

## Acceptance

Exercise two sessions competing for one mount. Verify one wait per queue, resume on release, cancellation and failure without a stale label, no signal on immediate success or non-busy refusal, and no cross-session data. Check live and reloaded views, desktop and narrow screens. No open design questions.
