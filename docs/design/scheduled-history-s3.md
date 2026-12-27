# Web Shell scheduled task trigger history (S3)

[English](scheduled-history-s3.md) | [简体中文](scheduled-history-s3.zh-CN.md)

## Problem and scope

Fixed sessions redirect to a transcript instead of showing the fire records available for per-run and unbound tasks. Change only history in `ScheduledTasksDialog.tsx`, its styles, translations and tests. Leave scheduling, other card fields, countdowns, forms and APIs unchanged.

## Design

Offer the same inline disclosure for nonempty `runs`, retaining the fixed-session shortcut even when empty. Keep expansion scoped by task owner and workspace. Order records by descending `at`, showing local time and trigger kind, not completion. Preserve independent gate, skip and dispatch signals with recovery guidance. Open only recorded run destinations via the owning workspace; never assume a controller is a child. Give each run-session link a timestamped accessible name and associate its diagnostic text so screen-reader button lists distinguish runs.

Quiet checks are aggregate-only. A webhook configuration or shared session cannot identify a delivery; do not infer a source. No open questions for S3.

## Acceptance

Use isolated fixtures in unit tests and desktop/mobile Chromium. Check ordering, exceptional combinations, empty history, keyboard access, workspace routing and wrapping in light and dark themes.
