# Background tasks in Daemon Status and Live Monitor

[English](background-task-supervision.md) | [简体中文](background-task-supervision.zh-CN.md)

## Problem and scope

When several sessions are active, a user needs to find those with background work and stop one job without entering each conversation. An active session is not necessarily running a cancellable prompt. The existing session overview and per-session task controls remain the primary surfaces.

## Decisions

1. **Count sessions.** `serve` counts sessions reporting background work in the existing in-memory snapshots for `runtime.activity`. The background-only count is the subset with no active prompt. No task RPCs are issued for this summary. SDK fields are optional so older daemons remain usable.
2. **Use one filter.** The same summary snapshot flags whether any match can appear in Diagnostics. Daemon Status uses that flag for the link, not the potentially older session list. The jump refreshes the full report on demand, even if the count is unchanged. Internal runtimes still contribute to the global count without exposing private sessions. Do not offer release for sessions with running tasks. Releasing from Diagnostics re-reads the full report at confirmation, requires the unique same-workspace session to be idle, and asks the daemon to close only when idle. SDK conditional close and Diagnostics release are refused when the daemon does not advertise `sessionCloseRequireIdle`; running monitors count as active work in the final idle check. ACP HTTP/WebSocket close requests carry `requireIdle`, return 204 on success and map a busy refusal to 409 `session_busy`; malformed or repeated `requireIdle` values are rejected before closing. In Live Monitor the count and filter both use the running-task flag, independently of foreground or attention state; foreground-only workflows do not count as background work. A background notification turn alone is not a running task.
3. **Fetch on demand.** Expand one monitor card to request its session’s tasks, including workflows. Show running background shells, agents, monitors and workflows, not historical or foreground-only work. Active video tasks appear read-only because they cannot be stopped through this control. Starting background workflows appear as Starting and can be stopped by run id. Stop turn is offered only when a cancelable foreground turn exists, not merely for a background approval. Offer task controls only for an unambiguous live owner in a trusted workspace or a standalone session. Reset the task list when ownership changes. Ignore stale responses and reject mismatched session IDs. Reuse the existing owner-routed cancellation operation with confirmation. Refresh after the operation and report a refused stop even when HTTP succeeds.

## Constraints and acceptance

No separate task center, background polling per card, new control endpoint or change to shell execution. With two isolated sessions in desktop light and narrow dark layouts, verify the summary jump, zero list requests before expansion, one request on expansion, cancellation dismissal, and stopping one task without affecting the other. Check workflow-only cards, mixed prompt and task activity, and stale responses separately. No open product decisions for this scope.
