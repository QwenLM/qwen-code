# Scheduled task cards (S2)

[English](scheduled-task-cards.md) | [简体中文](scheduled-task-cards.zh-CN.md)

## Problem and scope

Four adjacent actions squeeze the title on phones. Dispatch failures can be buried in history. Change only the header and body in `ScheduledTasksDialog.tsx`, its CSS, translations and tests. Keep footer timing, history, PR Watch ownership and stop, filters, forms and daemon behavior intact.

## Decisions

Keep the switch and Run now visible. Use the shared keyboard-accessible dropdown for Edit, capability-dependent Webhook and Delete, retaining confirmation. Clamp a named task's prompt to one line; otherwise use it as the title.

Show the current gate alongside the latest run, suppressing stale information: an older quiet/delivered gate label yields to a newer run, and an older failed/blocked run check yields to a newer gate check. Never label a gate-failed or blocked run as Triggered. Only failed or blocked gates and failed dispatch without a session warrant warning styling, using a foreground-mixed destructive color that clears WCAG AA on normal and paused card backgrounds. Quiet checks and fallback to a session are informational. A recorded trigger is not completion; distinguish skipped and never triggered tasks. Do not add filtering logic.

The scheduler records Gate output and its run at the same instant. Show both outcomes when their timestamps match. When the Gate is replaced or removed, label a retained failure or block as a previous check and keep it neutral.

If a refresh removes the focused card, return focus to search or, for an empty list, New scheduled task. Respect focus the user has already moved elsewhere.

## Acceptance and open questions

Use isolated fixtures to test combined outcomes, recovery and PR Watch regressions. Check light desktop and dark narrow touch layouts in Chromium, including menu visibility, Escape and focus return. No open questions.
