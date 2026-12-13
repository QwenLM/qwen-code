# Unattached Sub-Session Background Shell Lifetime

[中文版本](./2026-12-07-unattached-sub-session-shell-lifetime.zh-CN.md)

## Problem

When a model-spawned sub-session (`parentSessionId !== undefined`, `attachCount === 0`) starts a long-lived background shell (`is_background: true`, e.g., a dev server, watcher, or build command that never exits), the child's active-work heartbeat continuously reports `{ category: 'shell', id: 'background-shells' }`. Previously, both `maybeCloseIdleSession` and `startSessionReaper` treated that shell hold identically to an interactive top-level session, so an unattached sub-session with a non-exiting background shell stayed live forever and leaked child processes and session slots.

## Why Not Tear Down on Turn End?

Background shells are intentionally designed to outlive the turn that started them:

1. **Dev servers and watchers**: A parent session may delegate "start the dev server and verify it responds" to a sub-session, expecting the server to stay reachable across turns while the parent session is open.
2. **Long background builds/tests**: A sub-session may start a build with `is_background: true`, end its turn, and continue when the shell exits and queues a `kind: 'shell'` completion notification.

Tearing down background shells immediately on turn settle would break both patterns. What unattached sub-sessions lack is an **upper bound**, not immediate turn-end teardown.

## Design

Spawned sub-sessions keep their background shells alive across turns and idle timeouts while the parent session remains open. A child is unattended when it has no active attaches and its only possible registration is the launcher's original reference. A client that restores a session still protects it, even when `attachCount` is zero. Sessions sent by a person via `workspace_send` are exempt.

1. **Parent-session lifetime bound**:
   - When a parent session closes (`closeSessionImpl`, `killSession`, or channel exit), `recordClosedParentSession` records the parent id even if a child is still starting. The FIFO set holds up to 1024 ids and drops an id when its session reopens. The bridge requests conditional close (`onlyIfUnheld: true`, `allowShellOnlyHolds: true`, `reason: 'parent_session_closed'`) for each unattended live child. Children that register later use the same record during idle cleanup.
   - If the child is mid-turn, has an active SSE subscriber, or holds non-shell work (agents, workflows, scheduled tasks, or queued/active shell completion notifications), the close is deferred until that work settles (`maybeCloseIdleSession` / `applyActiveWorkSnapshot`).
   - Interactively attached children (`attachCount > 0`) are unaffected while attached; if their last attached client later detaches after the parent has already closed, `maybeCloseIdleSession` applies the same bounded close.

2. **Idle reaper after confirmed parent close**:
   - After `sessionIdleTimeoutMs` (default 30 minutes), `startSessionReaper` may allow shell-only holds for an unattached child whose parent this daemon recorded as closed. If the parent is still open or the current daemon has no record of its closure, a running shell keeps the child alive.

3. **Child-side hold evaluation and safe teardown**:
   - `SERVE_CONTROL_EXT_METHODS.sessionClose` accepts `allowShellOnlyHolds: true` alongside `onlyIfUnheld: true` (disallowed on strict retirement requests).
   - `Session.collectActiveWorkHolds({ includeScheduledTasks: true, ignoreRunningBackgroundShells: true })` ignores `backgroundShellRegistry.hasRunningEntries()` while **continuing to hold** for queued `kind: 'shell'` notifications (`notificationQueue`) and active shell notification delivery (`currentShellNotificationActive`), as well as all non-shell holds.
   - When conditional close is granted, `closeStoredSession` flushes deferred external records and closes the chat recorder before `Config.shutdown()` runs `backgroundShellRegistry.abortAll()`, guaranteeing no transcript loss and no manual pre-flush shell abort.
