# Serve-Side Durable Scheduled Task Scheduler for the Next ACP Child

[English](2027-01-01-serve-durable-cron-scheduler.md) | [简体中文](2027-01-01-serve-durable-cron-scheduler.zh-CN.md)

## Status

Implemented (PR 1 of 2: standard durable task scheduling; gate execution deferred to PR 2).

## Problem Statement

When `qwen serve` runs with the legacy ACP child (`packages/cli`), each session starts `CronScheduler` (`packages/core/src/services/cronScheduler.ts`) inside the child process, and `qwen serve` keeps bound sessions resident via heartbeats (`packages/serve/src/scheduled-task-keepalive.ts`) and boot rehydration.

When switching to the new ACP child (`packages/qwen` backed by `packages/harness`), durable tasks created in Web Shell never fire:

1. In ACP mode, harness `CronManager.ensureStarted()` is only invoked by `CronCreate`, not on session start or restore.
2. Harness stores tasks in `<project>/.qwen/scheduled_tasks.json`, whereas `qwen serve` and Web Shell manage `~/.qwen/tmp/<project-hash>/scheduled_tasks.json` via `cronTasksFile`.

## Goals

1. Under the new ACP child, durable scheduled tasks created in Web Shell or via `CronCreate(durable: true)` are triggered by `qwen serve` without requiring any open browser session, and continue firing across daemon restarts.
2. Legacy ACP child scheduling behavior remains completely unchanged.
3. Each scheduled slot of a task fires at most once across restarts, concurrent daemons, active TUI lock holders, and concurrent manual runs.
4. `packages/harness` remains unmodified.

## Scope Boundaries

In scope (PR 1):

- Capability-negotiated per-workspace scheduler in `packages/serve` reusing `packages/core/src/services/cronScheduler.ts`.
- Product-layer replacement of `CronCreate`, `CronList`, and `CronDelete` in `packages/qwen` routing durable tasks through `qwen serve` ACP RPCs.
- Clear API and Web Shell notices for temporarily unsupported gated tasks and channel delivery targets.

Out of scope:

- Executing `gate` shell commands automatically (PR 2).
- `qwen/control/channel-delivery`, multi-target channel delivery, and background result delivery.
- `/loop`, `ScheduleWakeup`, session-only (non-durable) cron jobs, and TUI/headless scheduling.
- Refactoring the legacy ACP child.

## Design

### 1. Initialize Capability Handshake

- `packages/acp-protocol/src/child/meta-keys.ts` defines `DAEMON_SCHEDULED_TASKS_META_KEY = 'qwen.daemon.scheduledTasks'`.
- `packages/acp-bridge` sends `[DAEMON_SCHEDULED_TASKS_META_KEY]: 1` in `initialize._meta`.
- `QwenAcpServer.initialize()` in `packages/qwen` echoes `[DAEMON_SCHEDULED_TASKS_META_KEY]: 1` when the parent is trusted and offered the capability.
- Legacy `packages/cli` omits the key, so `bridge.supportsDaemonScheduledTasks()` resolves to `false` and `qwen serve` never starts the serve-side scheduler for legacy children.
- On cold boot or restart with runnable durable tasks on disk, `server.ts` probes child capabilities via `bridge.preheat()` if no channel has handshaked yet, so scheduling starts without waiting for a user to open Web Shell.

### 2. Reusing Core `CronScheduler`

`packages/core/src/services/cronScheduler.ts` adds two opt-in constructor options (both disabled by default so legacy child behavior is untouched):

- `durableOwnerMode: 'session' | 'workspace'` (default `'session'`): in `'workspace'` mode, unbound tasks share `scheduled_tasks.lock` (`isOwner`) with legacy TUI/headless runs, while session-bound tasks acquire a separate daemon-only lock (`scheduled_tasks.daemon.lock`, `isBoundOwner`) so a legacy TUI holding `scheduled_tasks.lock` never starves bound Web Shell tasks while two daemons still exclude each other. Run history records each task's `sessionId`, and missed one-shot notifications are grouped per bound session.
- `confirmBeforeFire: boolean` (default `false`): durable ticks, catch-ups, finals, and missed one-shots commit their disk claim (`lastFiredAt` / one-shot removal under `updateCronTasks`) before invoking `onFire`. If another daemon, a TUI lock handover, a concurrent manual `POST /:id/run`, a PR coverage window, or a concurrent disable/delete already updated or removed the task, the fire is suppressed. If dispatch fails or is cancelled before prompt admission, one-shots are restored in paused (`enabled: false`, `sessionDispatchFailed: true`) state and recurring runs are annotated with `sessionDispatchFailed: true`; once a prompt is admitted, consumed one-shots are never restored (strict at-most-once).

### 3. Serve Per-Workspace Scheduler and Lifecycle

`packages/serve/src/scheduled-task-scheduler.ts` runs one `CronScheduler` per trusted workspace when `supportsDaemonScheduledTasks() === true`:

- Installs `setSkipDurableFire((job) => Boolean(job.gate))` so gated tasks never trigger, never advance `lastFiredAt`, and are never removed.
- Dispatches fired jobs inside the workspace's `Storage.runWithResolvedRuntimeBaseDir` scope:
  - Unbound tasks bind via shared `bindUnboundScheduledTask` logic from `scheduled-task-keepalive.ts`.
  - `sessionMode: 'per_run'` (non-missed) reuses `dispatchTaskToFreshSession` with `trigger: 'scheduled'`, annotates the run record, and applies the existing routing/fallback rules on failure.
  - Persistent tasks and missed one-shot carriers restore the session on demand when not resident, then call `bridge.sendPrompt` (which queues FIFO when the session is busy without interrupting the current turn).
  - Keepalive stops heartbeating/reviving idle bound sessions once daemon scheduling is active, while retaining file-watch binding and webhook reconciliation.
- Stops and releases the lock on workspace removal, runtime generation close/replacement, trust revocation, task/session deletion or archive, and daemon shutdown.

### 4. New Child Cron Tools and ACP RPCs

- `packages/acp-protocol` adds `qwen/control/scheduled-task/create`, `qwen/control/scheduled-task/list`, and `qwen/control/scheduled-task/delete` alongside existing `create-current`.
- `packages/acp-bridge` validates `callerSessionId` ownership, active `promptId` (for create), and rejects standalone sessions.
- `packages/qwen/src/acp/daemon-cron.ts` implements an `AppPlugin` replacing `CronCreate`, `CronList`, and `CronDelete` when spawned by `qwen serve`, with zero runtime dependency on legacy core or `acp-bridge`:
  - `durable: true` routes through serve RPCs without calling `cronManager.ensureStarted()`, and explicitly rejects unsupported parameters (`maxTurns`, `maxCredits`, `permanent`, `expiresDays`).
  - `durable: false` delegates to the session's `CronManager` unchanged, forwarding `customContext` via `getCustomContextFromContext()`.
  - `CronList` merges durable and session-only jobs; `CronDelete` deletes according to ownership.
  - `CronCreate` registers a checker that asks for confirmation when `durable: true` and keeps harness's default-allow (`cron_create_default.allow`) for non-durable jobs so `/loop` and session-only schedules remain unchanged.

### 5. Unsupported Features Surfacing

- Gated tasks: `GET/POST/PATCH /scheduled-tasks` return `nextRunAt: null` and `gateSchedulingUnsupported` when daemon scheduling is active; Web Shell displays the pause notice on the card while keeping manual "Run now" working.
- Channel delivery tasks: run normally in-session, include a runtime notice that channel delivery is not yet supported and results were not sent, and surface `channelDeliveryUnsupported` on the API and Web Shell card.

## Risks and Constraints

- PR `#23431` is open and changes durable task storage location and locking; all file access goes exclusively through `cronTasksFile` / `cronTasksLock` helpers to avoid path coupling.
- Gated tasks do not fire automatically under the new child until PR 2 implements serve-side gate execution.
- Channel delivery targets are not forwarded under the new child until channel integration lands for `packages/qwen`.
- Resuming a daemon-bound scheduled-task session in legacy TUI (`--resume <sessionId>`) while `qwen serve` is actively running on the same workspace is not supported: legacy `'session'` mode fires tasks matching `boundSessionId === sessionId` without a per-session lock (unchanged from existing legacy keepalive coexistence), so both processes would trigger the same bound slot.

## Validation Plan

- Unit tests covering `CronScheduler` workspace mode and `confirmBeforeFire`, serve scheduler firing/catch-up/one-shot/busy-queue/restore/`per_run`/gate-skip/channel-notice/dedup/lifecycle, ACP bridge handshake & RPC validation, `DaemonCronPlugin` CRUD/permissions/unsupported params, and Web Shell card notices.
- Real E2E verification with isolated temp project and runtime directories for both the new child (`packages/qwen`) and the legacy child (`packages/cli`), including baseline reproduction, daemon restart survival, and model-invoked `CronCreate`.
