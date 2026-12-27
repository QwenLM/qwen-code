# Scheduled task cards (S2)

[English](scheduled-task-cards.md) | [简体中文](scheduled-task-cards.zh-CN.md)

## Problem and scope

Four adjacent actions squeeze the title on phones. Dispatch failures can be buried in history. Change only the header and body in `ScheduledTasksDialog.tsx`, its CSS, translations and tests. Keep footer timing, history, PR Watch ownership and stop, filters, forms and daemon behavior intact.

## Decisions

Keep the switch and Run now visible. Use the shared keyboard-accessible dropdown for Edit, capability-dependent Webhook and Delete, retaining confirmation. Clamp a named task's prompt to one line; otherwise use it as the title.

Show the current gate independently of the latest run. Only failed or blocked gates and failed dispatch without a session warrant warning styling, using a foreground-mixed destructive color that clears WCAG AA on normal and paused card backgrounds. Quiet checks and fallback to a session are informational. A recorded trigger is not completion; distinguish skipped and never triggered tasks. Do not add filtering logic.

## Acceptance and open questions

Use isolated fixtures to test combined outcomes, recovery and PR Watch regressions. Check light desktop and dark narrow touch layouts in Chromium, including menu visibility, Escape and focus return. No open questions.
