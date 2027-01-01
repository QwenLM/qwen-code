# Scheduled Tasks: next run and one-shot safety

[English](scheduled-tasks-s5.md) | [简体中文](scheduled-tasks-s5.zh-CN.md)

## Problem and scope

The card hides the absolute time behind hover. The editor omits daily frequency, and Run now can consume a one-shot silently. Change Web Shell only: no extra cron parser, scheduler timezone label, future occurrences, test execution, model call estimates or history changes.

## Decisions

- In `ScheduledTasksDialog.tsx`, show the existing browser-local formatting of non-null `nextRunAt` alongside the ticking countdown. This is an instant, not the timezone used to evaluate cron.
- After a valid `previewCron`, show theoretical triggers per 24 hours for recurring hourly (24) and minute (1440 divided by the builder interval) schedules only. Mention Gate when available; it can filter delivery, not change the schedule. Actual days and execution may vary.
- In `scheduledTaskManualRun.ts`, both entry points confirm the refreshed one-shot after eligibility checks, before either dispatch path. Check the caller is still current/mounted before confirmation for every session mode, so an unmounted surface cannot prompt or dispatch after a pending refresh; if a bound-session one-shot was consumed by `/run` while the caller unmounted, report the consumed task rather than resuming its prompt. Cancel returns without recording, enqueueing or reloading. The API cannot atomically guard against edits after the read.
- Once the daemon consumes a one-shot, refresh the matching session even if the management page has closed. Skip the closed page’s own list refresh.

## Acceptance

Check desktop and phone without hover, null time, custom and one-shot exclusions, Gate availability and localized copy. Test recurring-to-one-shot refresh, cancellation, acceptance and unchanged recurring behavior with isolated fixtures. No open questions.
