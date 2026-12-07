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

Unattached spawned sub-sessions (`parentSessionId !== undefined && attachCount === 0`) keep their background shells alive across turns while the parent session remains open, governed by two upper bounds:

1. **Parent-session lifetime bound**:
   - When a parent session closes (`closeSessionImpl`, `killSession`, or channel exit), `recordClosedParentSession` records the parent id in a bounded FIFO set (`closedParentSessionIds`, max 1024; cleared if the parent session is later re-registered) and cascades a conditional close (`onlyIfUnheld: true`, `allowShellOnlyHolds: true`, `reason: 'parent_session_closed'`) to every unattached live child (`attachCount === 0`).
   - If the child is mid-turn, has an active SSE subscriber, or holds non-shell work (agents, workflows, scheduled tasks, or queued/active shell completion notifications), the close is deferred until that work settles (`maybeCloseIdleSession` / `applyActiveWorkSnapshot`).
   - Interactively attached children (`attachCount > 0`) are unaffected while attached; if their last attached client later detaches after the parent has already closed, `maybeCloseIdleSession` applies the same bounded close.

2. **Idle-TTL backstop**:
   - Even if the parent session stays open indefinitely (or closed in a prior daemon run), `startSessionReaper` passes `allowShellOnlyHolds: true` for unattached sub-sessions (`parentSessionId !== undefined && attachCount === 0`) once they have been idle for `sessionIdleTimeoutMs` (default 30 minutes). Top-level sessions and attached sub-sessions retain their existing shell-hold behavior.

3. **Child-side hold evaluation and safe teardown**:
   - `SERVE_CONTROL_EXT_METHODS.sessionClose` accepts `allowShellOnlyHolds: true` alongside `onlyIfUnheld: true` (disallowed on strict retirement requests).
   - `Session.collectActiveWorkHolds({ includeScheduledTasks: true, ignoreRunningBackgroundShells: true })` ignores `backgroundShellRegistry.hasRunningEntries()` while **continuing to hold** for queued `kind: 'shell'` notifications (`notificationQueue`) and active shell notification delivery (`currentShellNotificationActive`), as well as all non-shell holds.
   - When conditional close is granted, `closeStoredSession` flushes deferred external records and closes the chat recorder before `Config.shutdown()` runs `backgroundShellRegistry.abortAll()`, guaranteeing no transcript loss and no manual pre-flush shell abort.
