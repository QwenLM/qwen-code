# Scheduled task list controls (S1)

[English](scheduled-task-list.md) | [简体中文](scheduled-task-list.zh-CN.md)

## Problem and scope

ScheduledTasksDialog aggregates workspaces newest first. Locating a task or a failed dispatch requires scanning cards. Add a local view only; keep loading, partial errors, timers, forms, cards and mutations unchanged. No persistence or new requests.

## Design

- An independent toolbar and list selector search name, prompt, workspace label/path and PR number (lifecycle or parsed tick). Combine workspace, recurrence, session mode (missing means persistent) and feature filters. Match configured Gate, Webhook, channel delivery or PR watch. Collapse secondary controls on small screens.
- Count all, enabled, paused and needs attention after other filters, before status selection. Attention can overlap either state. Share `needsTaskAttention` in `dialogs/scheduled-task-attention.ts`: current failed/blocked gate or latest failed dispatch without a run session. Quiet gates, historical failures alone and successful fallback do not qualify.
- Keep creation descending by default. Offer earliest next, latest recorded activity (newest run record or gate-check time; seeded scheduling anchors and missing timestamps last), display name and attention first. Preserve ties and original objects, including duplicate IDs. Never filter the input to scheduling or action logic.

## Acceptance and open questions

Independent tests and isolated desktop/mobile browser checks should cover combined filters, keyboard operation, clearing no matches, ordering, duplicate IDs and unchanged actions. No open questions.
