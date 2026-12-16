# Reorder queued messages in Web Shell

[English](reorder-queued-messages.md) | [简体中文](reorder-queued-messages.zh-CN.md)

## Problem and scope

During an active turn, the daemon queues follow-up messages. Editing or
deleting one and submitting it again can race delivery. Send now delivers
the entire queue. Users need to change the order without sending anything.

This covers the mid-turn queue in the main composer and chat panes. A
running prompt and next-turn prompts already scheduled on the separate
prompt FIFO cannot move. Terminal and Managed Agent queues are independent.

## Interaction and delivery

Show Move up and Move down for two or more confirmed mid-turn messages
when the daemon advertises `session_mid_turn_reorder`. Disable moves at
the ends and during conflicting actions. Use buttons so keyboard and touch
users can perform the same operation.

The SDK posts the two IDs in their current order as `firstId` and
`secondId` to `POST /session/:id/mid-turn-messages/reorder`. The live
session owner checks the client binding and swaps the complete entries
only if they are still adjacent in that order in the visible queue.
Internal steering keeps its slots. A stale or repeated request returns
`{ reordered: false }` and cannot move another message. The existing
drain and end-of-turn promotion both read the updated queue.

On success the bridge publishes `mid_turn_messages_reordered` with the
session ID. Other clients refresh from the daemon. The initiating client
also refreshes after a move, including a stale request. The queue hook
matches snapshot IDs to existing rows so that media and callbacks stay
attached and other types of rows keep their positions.

## Acceptance

Queue A, B and C. Move C up twice and then down once. The composer,
a second client and delivery must agree on A, C, B. Verify that moving
identical text preserves each message's attachments, a concurrent drain
cannot resurrect messages, and an older daemon shows no move controls.
