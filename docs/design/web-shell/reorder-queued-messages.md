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

When the daemon advertises `session_mid_turn_reorder` and at least two
mid-turn messages are confirmed, replace their queue icons with grips.
Drag the grip or text with a mouse or touch. A line marks the insertion
point above an earlier row or below a later one. Release over that row
to commit a single move. Cancelling, releasing outside the eligible rows
or returning to the source leaves the queue unchanged. Existing actions
keep their own click targets. Conflicting actions suspend dragging.

The SDK sends `messageId`, `targetId` and `position` (`before` or `after`)
to `POST /session/:id/mid-turn-messages/reorder`. The live session owner
checks the client binding and moves the complete entry across any number
of visible messages. Internal steering keeps its slots. If either ID has
left the queue or the source is already on the requested side of the
target, the request returns `{ reordered: false }`. The existing drain
and end-of-turn promotion both read the updated queue.

On success the bridge publishes `mid_turn_messages_reordered` with the
session ID. Other clients refresh from the daemon. The initiating client
also refreshes after a move, including a stale request. The queue hook
matches snapshot IDs to existing rows so that media and callbacks stay
attached and other types of rows keep their positions.

## Acceptance

Queue A, B and C. Drag C onto A, C onto B, then B onto C. Both clients
must show C A B, then A B C, then A C B. Check delivery in that final
order with and without Send all now. Verify mouse and touch input, no
extra buttons, cancelled drags, attachment identity for identical text,
and that concurrent delivery cannot resurrect messages. With an older
daemon the original icons remain and dragging has no effect.
