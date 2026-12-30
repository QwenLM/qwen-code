# Managed workspace mount waits

[English](workspace-mount-progress.md) | [简体中文](workspace-mount-progress.zh-CN.md)

## Problem and scope

After a tool turn starts, a definite `409 workspace_busy` queues acquisition but only stderr explains the delay. Show the reason in the selected session, not a new turn phase. Do not change admission, polling, ownership, cleanup, Java storage or recovery.

## Design

`HostedWorkspaceToolTurn` reports the first busy retry and exit against the actual waiting call on initial execution, hook or permission continuation and resumed command holds, including takeover continuations. Reuse the turn's bounded ephemeral ingest buffer and `tool_call_update` with `queued` (reserved here for mount contention), then `pending` before normal tool execution. Both edges reserve buffer capacity together; a full buffer skips the observation without delaying acquisition. When a takeover resumes a held mount and acquisition succeeds immediately, emit real in-progress tool progress for the resumed call whose result is not yet journaled, replacing any wait persisted by the previous owner without hiding the tool. Neither wait update asserts execution, and Web Shell does not render a synthetic tool row. Carry only the current call ID and name, never broker details or holder identity. Pull-only or unsupported transports retain the previous display.

Web Shell projects the raw status for live events and in-progress items. Snapshot wait events use the item's latest update sequence and participate in item-scoped snapshot replacement. A settled wait-only item projects as wait-ended, never as a tool row, reading exports omit wait-only items, and ACP frame projection skips wait-only updates and items. `ManagedSessionProgress` derives the label from the active session and turn, keeping elapsed time. Cancellation, terminal state and subsequent tool progress supersede the wait. Delivery is best effort: an interrupted stream may miss a transition; the next item snapshot or terminal state is authoritative.

## Acceptance

Exercise two sessions competing for one mount. Verify one wait per queue, resume on release, cancellation and failure without a stale label or synthetic tool row, no signal on immediate success or non-busy refusal, and no cross-session data. Check the same label after takeover resumption, live and reloaded views, desktop and narrow screens. No open design questions.
