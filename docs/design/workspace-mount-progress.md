# Managed workspace mount waits

[English](workspace-mount-progress.md) | [简体中文](workspace-mount-progress.zh-CN.md)

## Problem and scope

After a tool turn starts, a definite `409 workspace_busy` queues acquisition but only stderr explains the delay. Show the reason in the selected session, not a new turn phase. Do not change admission, polling, ownership, cleanup, Java storage or recovery.

## Design

Report the first busy retry and its end against the actual call during initial execution, hook or permission continuation, and resumed command holds. Question tools also report contention when a live or recovered turn reacquires a released mount. Reuse the turn's bounded ephemeral ingest buffer and `tool_call_update` with `queued` for mount contention and `pending` when the wait ends. Both edges reserve buffer capacity together. A full buffer skips the observation and acquisition proceeds. When a continuation acquires the mount without emitting `queued`, a `pending` update clears any wait persisted by the previous owner for that call. Tool execution progress follows the ordinary tool lifecycle. Carry only the current call ID and name. Pull-only or unsupported transports retain the previous display.

Web Shell projects the raw status for live events and in-progress items. Snapshot wait events use the item's latest update sequence and participate in item-scoped snapshot replacement. A settled wait-only item projects as wait-ended, never as a tool row, reading exports omit wait-only items, and ACP frame projection skips wait-only updates and items. `ManagedSessionProgress` derives the label from the active session and turn, keeping elapsed time. Cancellation, terminal state and subsequent tool progress supersede the wait. Delivery is best effort: an interrupted stream may miss a transition; the next item snapshot or terminal state is authoritative.

## Acceptance

Exercise two sessions competing for one mount. Verify one wait per queue, resume on release, cancellation and failure without a stale label or synthetic tool row, no waiting label on immediate success or non-busy refusal, and no cross-session data. Repeat after answering a question that released the mount and when recovering its continuation. Take over a command that has a checkpoint but no outbound record, and verify that acquisition never shows it as executing. Check live and reloaded views on desktop and narrow screens.
