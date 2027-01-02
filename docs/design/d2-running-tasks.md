# D2: Running tasks in session overview

[English](d2-running-tasks.md) | [简体中文](d2-running-tasks.zh-CN.md)

## Problem and scope

Monitor cards inspect tasks one session at a time. Add a tab to `SessionOverviewPanel` for trusted local Daemon workspaces, respecting locked scope. No new route, Managed view, resource diagnostics or Git changes.

## Design

`RunningTasksOverview` takes a refreshable snapshot. Batch live state identifies active candidates without restoring sessions. Bound concurrent reads of live owner status and task snapshots; reject ambiguous sessions, wrong workspace or session, and obsolete responses. Keep successful rows on partial failure. Filter locally by workspace and kind. Show running background agents, shells and monitors with reported duration; running and pausing tasks with a start time tick from the shared clock, falling back to — when unavailable. A scheduled controller or per-run session with an active prompt is labeled as an active scheduled session, not proof of a particular fire. Its duration is unknown. Neither schedules nor past fires imply execution.

Respect the daemon's workspace batch limit. One session can mix foreground and background tasks. Require a background shell or a non-idle background agent in the task snapshot. If an older daemon omits the relevant activity flag, hide that task and mark the workspace incomplete. Show live background workflows while starting, running or pausing. A live entry supersedes its startup reservation.

Open the exact workspace and session through overview navigation. Offer confirmed stop under the monitor card ownership rules. Recheck owner, activity and task instance before using composer cancellation. Scheduled sessions and startup reservations without an instance timestamp are navigation only. The owner API does not offer atomic compare-and-cancel.

Honor the side-pane preference for matching cards. Keep row focus on refresh, including returning focus to the trigger when a refresh clears an armed stop or falling back to the type filter if that row disappears; focus Cancel on confirmation and allow Escape. Keep touch targets at least 44px on narrow layouts, visually dim row actions while a refresh or another stop makes them unavailable. A refresh during stop validation invalidates the attempt with an explicit message; a request already sent still reports its outcome. An aborted Open is abandoned without reporting an ownership error. Hidden workspaces and known active video jobs do not trigger incomplete-data warnings. Standalone and live voice sessions are outside this workspace task scope; their activity does not mark a workspace unavailable. Monitor cards retain idle teammates for inspection.

## Acceptance and open questions

Test filters, mixed activity, workflow transitions, stale and partial reads, confirmation and managed isolation. Verify the destination workspace, session title and URL after the secondary session loads. Check narrow and desktop layouts, build, typecheck and bundle. Exact scheduled turn attribution requires future runtime evidence.
