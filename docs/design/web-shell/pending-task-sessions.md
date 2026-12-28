# Pending scheduled task sessions

[English](pending-task-sessions.md) | [简体中文](pending-task-sessions.zh-CN.md)

## Visibility

The daemon binds a session at creation so a persistent task can survive restart. Its title alone gives the appearance of a conversation. Keep the binding, task card, direct lookup and open Split View panes intact. Hide waiting rows from sidebar lists, Activity, archive and the Split View picker. Keep existing source filters and pagination.

## Signal

The daemon session list marks a scheduled controller with `scheduledTaskPending` only when its workspace task and session IDs match, it has no recorded runs and the session shows no user prompt or ongoing work. Creation and resume both set `lastFiredAt`. Run history distinguishes a first attempt, even a failed one. Read the schedule once per relevant page in the selected runtime. Skip fast cache validation on these pages because changing run history need not touch the transcript.

## Checks and trade-off

Verify a new reminder is hidden, a recorded run restores eligibility, and unrelated chats and per-run sessions remain unchanged. Missing metadata, an unreadable schedule or an older daemon leaves rows visible. This favors access over hiding ambiguous history. No new tab is required.
