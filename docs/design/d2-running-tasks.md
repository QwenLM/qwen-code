# D2: Running tasks in session overview

[English](d2-running-tasks.md) | [简体中文](d2-running-tasks.zh-CN.md)

## Problem and scope

Monitor cards inspect tasks one session at a time. Add a tab to `SessionOverviewPanel` for trusted local Daemon workspaces, respecting locked scope. No new route, Managed view, resource diagnostics or Git changes.

## Design

`RunningTasksOverview` takes a refreshable snapshot. Batch live state identifies active candidates without restoring sessions. Bound concurrent reads of live owner status and task snapshots; reject ambiguous sessions, wrong workspace or session, and obsolete responses. Keep successful rows on partial failure. Filter locally by workspace and kind. Show running background agents, shells and monitors with reported duration. A scheduled controller or per-run session with an active prompt is labeled as an active scheduled session, not proof of a particular fire. Its duration is unknown. Neither schedules nor past fires imply execution.

Open the exact workspace and session through overview navigation. Only offer confirmed stop under the monitor card ownership rules; recheck owner and task instance before using composer cancellation. Scheduled sessions are navigation only. The owner API does not offer atomic compare-and-cancel.

## Acceptance and open questions

Test filters, secondary navigation, stale and partial reads, confirmation and managed isolation. Check narrow and desktop layouts, build, typecheck and bundle. Exact scheduled turn attribution requires future runtime evidence.
