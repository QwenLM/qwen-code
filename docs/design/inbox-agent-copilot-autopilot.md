# Event Inbox Copilot — Slice 2: Low-Risk Background Autopilot

**Language:** English | [中文](inbox-agent-copilot-autopilot.zh-CN.md)

**Status:** Implementing (Slice 2 — opt-in background Layer 0 auto-archive)
**Date:** 2026-12-20

## Context & Problem

Slice 0+1 (#21175) and P1 (#21343) introduced deterministic Layer 0 denoising (`cluster.ts`), bounded multi-batch planning (`plan.ts`), guarded one-shot execution with 0600 audit persistence and undo (`executor.ts`), and paginated Web Shell controls (`InboxAgent.tsx`). However, live multi-workspace daemons continuously accumulate routine `pr_merged_cleanup` notifications (72% of live events — 247 of 343 across 11 workspaces in a 2026-12-20 snapshot), requiring operators to manually open Inbox Agent, click **Analyze**, and click **Approve & run** to archive zero-risk merged sessions.

## Goals & Non-Goals

### Goals

- Add an **opt-in** (`enabled: false` by default) daemon-wide background **Autopilot** scheduler (`packages/cli/src/serve/inbox/autopilot.ts`) that runs **exclusively deterministic Layer 0 `archive_session` actions** — zero LLM calls, zero prompt dispatches, 100% one-click undoable.
- Persist operator settings under `serve.inboxAutopilot` in operator scopes only (`SettingScope.User` / system), ignoring repository workspace overrides (`WORKSPACE_RESTRICTED_SETTINGS`).
- Support live hot-toggling from Web Shell via `PATCH /daemon/inbox/agent/autopilot` (primary daemon credential + strict mutation gate), persisting `serve.inboxAutopilot.enabled` to user-scope `settings.json` fail-closed (memory state changes only after persistence succeeds).
- Share the exact same `InboxActionExecutor` instance, per-target lock, live `isSessionIdle` verification, `0600` atomic audit ledger, and single-undoable-archive invariant as manual executions.
- Tag audit entries with `source?: 'manual' | 'autopilot'` (backwards-compatible with existing audit files where omitted means `'manual'`) and enforce **undo anti-bounce**: once a user undoes an archived session, Autopilot will not re-archive that session or event version across ticks or daemon restarts until a newer non-undone archive supersedes it or a new event version arrives for a non-undone session.
- Surface compact single-row Autopilot toggle/status in the Web Shell `InboxAgent` header and an `Auto` badge on autopilot audit entries with existing one-click `Undo`.

### Non-Goals

- Never automatically call an LLM or run `planInboxActions` in the background.
- Never automatically execute `dispatch_playbook`, delete git worktrees, merge pull requests, or approve permissions/questions.
- Never allow repository `.qwen/settings.json` to enable or tune `serve.inboxAutopilot`.

## Design

### 1. Operator-Only Settings Schema (`packages/settings`)

Add `packages/settings/src/config/serve-inbox-autopilot-schema.ts`, mounted at `serve.inboxAutopilot` in `settingsSchema.ts` and registered in `WORKSPACE_RESTRICTED_SETTINGS` (`{ section: 'serve', key: 'inboxAutopilot' }`):

| Field               | Type      | Default  | Bounds           | Notes                                                                            |
| ------------------- | --------- | -------- | ---------------- | -------------------------------------------------------------------------------- |
| `enabled`           | `boolean` | `false`  | —                | Opt-in toggle; hot-toggled via Web Shell or settings file.                       |
| `intervalMs`        | `integer` | `60000`  | `15000..3600000` | Interval between completed background ticks.                                     |
| `settleMs`          | `integer` | `120000` | `0..86400000`    | Cooldown after `event.occurredAt` before Autopilot may archive a merged session. |
| `maxActionsPerTick` | `integer` | `10`     | `1..50`          | Maximum `archive_session` actions executed per tick.                             |

Invalid or out-of-range values fall back safely to clamped/default values in `resolveInboxAutopilotConfig`.

### 2. Shared Executor Provenance & Undo Anti-Bounce (`packages/cli/src/serve/inbox/executor.ts`)

- Extend `InboxActionCandidate` and `InboxAuditEntry` with optional `source?: 'manual' | 'autopilot'` (validated by `z.enum(['manual', 'autopilot']).optional()` on restore).
- Add `isAutopilotSuppressed(target: { workspaceId: string; sessionId: string; eventId: string; eventVersion: string }): boolean` on `InboxActionExecutor`:
  - Derived directly from the persisted `0600` `auditEntries` ledger (so suppression survives daemon restarts without an extra state file).
  - Returns `true` if:
    1. Any persisted `archive_session` audit entry for `(eventId, eventVersion)` has `status === 'undone'`, **or**
    2. The newest `archive_session` audit entry for `(workspaceId, sessionId)` with `status === 'succeeded' || status === 'undone'` has `status === 'undone'`.
  - Manual execution (`POST /daemon/inbox/agent/execute`) is never blocked by this predicate; if the user later manually archives the session successfully, the newest entry becomes `'succeeded'`.
  - For candidates with `source === 'autopilot'`, `executeOne()` also re-checks `isAutopilotSuppressed` inside the per-target `inFlightTargets` lock so a concurrent `undo()` during inspection cannot be overwritten by a racing tick.

### 3. Background Autopilot Scheduler (`packages/cli/src/serve/inbox/autopilot.ts`)

`createInboxAutopilot(deps)` runs an isolated single-flight loop:

1. Reuses the daemon's boot-time `liveSettingsAtBoot` snapshot on `start()` (zero extra startup disk reads and tolerant of unreadable standby settings), then reads live operator config via `deps.getConfig()` fail-closed (clamped to schema bounds) on subsequent `status()`, `setEnabled()`, and `runTick()` calls; `status()` reconciles timer state when external edits to `settings.json` flip `enabled`.
2. On `start()`, if `enabled` is `true`, schedules the first tick via `setTimeout(..., intervalMs).unref()` (never keeping the Node process alive on exit).
3. On each tick (`runTick()`):
   - Single-flight guard: skips if already running, disabled, or stopped.
   - Reads deduplicated events via `dedupeInboxEvents(deps.events())`.
   - Fails closed at the session level: any `(workspaceId, sessionId)` that has a non-benign sibling event (anything outside `pr_merged_cleanup`, `turn_completed`, `sub_session_completed`, `session_idle_resident` — including `turn_errored`, `sub_session_failed`, `background_running`, `pr_attention`, `pr_ready_to_merge`, interaction blockers, or unknown future kinds) or any event newer than `settleMs` is blocked for that tick.
   - Pre-filters remaining `pr_merged_cleanup` events to trusted `workspaceId` (`deps.trustedWorkspaceIds()`), valid `sessionId`, and `!deps.executor.isAutopilotSuppressed(...)`, grouped by `(workspaceId, sessionId)`.
   - Inspects targets one by one via `deps.createInspector`/`deps.inspect` (honoring `AbortSignal`), runs `clusterInboxEvents` per target to reuse every Layer 0 safety gate (`state === 'idle'`, `watching === false`, `!sessionHasOpenPr`, unique merged PR evidence, `!hasWorktree || worktreeRemoved === true`), re-checks `isAutopilotSuppressed`, uses a disjoint `auto:` `actionId` namespace so pending manual plans are never evicted, and stops inspecting as soon as `maxActionsPerTick` candidates are collected.
   - Registers candidates with `source: 'autopilot'` and runs `executor.execute({ actionIds, confirmed: true })`.
   - Derives `autoArchivedCount` live from `executor.listAudit()` (active entries with `source === 'autopilot' && kind === 'archive_session' && status === 'succeeded'`), so undo decrements it immediately and restarts remain consistent.
   - Re-arms the next timer only if still enabled and not stopped; logs sanitized error names via `onLog` if a tick throws while keeping `lastError` generic.
4. `setEnabled(enabled: boolean)`:
   - Serialized via an internal toggle promise so concurrent requests cannot race on settings persistence or timer state.
   - If `deps.persistEnabled` is absent, throws `503` fail-closed.
   - Awaits `deps.persistEnabled(enabled)` **before** mutating memory state; on error, memory state and running timer remain untouched.
   - When flipping `false -> true`, arms the scheduler immediately (next tick scheduled at `intervalMs`); when flipping `true -> false`, cancels any pending timer and aborts any in-flight tick cleanly.
5. `stop()`: marks stopped, clears pending timer, aborts any in-flight tick, and awaits settlement cleanly (wired into `serveAppLifecycle.addAppDrain`).

### 4. HTTP & TypeScript SDK Contract

- `GET /daemon/inbox/agent` (process-global, primary operator credential + `strictGate`, `Cache-Control: no-store`):
  - Adds optional `autopilot?: { enabled: boolean; running: boolean; intervalMs: number; settleMs: number; maxActionsPerTick: number; lastTickAt?: number; nextTickAt?: number; autoArchivedCount: number; lastError?: string }`.
  - `audit` entries optionally include `source?: 'manual' | 'autopilot'`.
- `PATCH /daemon/inbox/agent/autopilot` (process-global, primary operator credential + `strictGate`, `Cache-Control: no-store`):
  - Strict body `z.strictObject({ enabled: z.boolean() })`.
  - Returns `200 { autopilot }` on success; `400` on invalid payload; `403` without primary credential; `503` if autopilot or user-settings persistence is unavailable; `500` if persisting user settings fails.
- `packages/sdk-typescript`:
  - Adds `DaemonInboxAutopilotStatus`, `DaemonInboxAuditEntry.source`, `DaemonInboxAgentState.autopilot`, and `DaemonClient.setInboxAutopilot(enabled, signal?)`.

### 5. Web Shell UI (`packages/web-shell/client/components/event-inbox/`)

- In `InboxAgent.tsx` header (single compact row, no new full-width banner):
  - When `initial.autopilot` is present, renders a compact toggle button (`Autopilot: Off` / `Autopilot: On`, with `aria-pressed`) plus a subtle auto-archived count when `> 0`.
  - Clicking calls `client.setInboxAutopilot(!enabled)` with double-click protection and inline error notice on failure.
- In the Executed Actions (`Audit`) section:
  - Entries with `source === 'autopilot'` display a compact `Auto` badge alongside status and the existing one-click `Undo` button.
- Localized across all 5 locales (`EN`, `ZH`, `ZH-TW`, `RU`, `AR`) in `event-inbox-messages.ts`.

## Validation Plan

1. Unit tests:
   - `packages/settings`: schema bounds + `WORKSPACE_RESTRICTED_SETTINGS` coverage.
   - `packages/cli/src/serve/inbox/executor.test.ts`: `source` persistence/restore + `isAutopilotSuppressed` across undo, restart, and manual re-archive.
   - `packages/cli/src/serve/inbox/autopilot.test.ts`: opt-in default off, settle cooldown, Layer 0 safety gates (active worktree / open PR / busy / watching / untrusted skipped), per-tick cap, single-flight, undo anti-bounce, fail-closed `persistEnabled` error, clean `stop()` timer teardown.
   - `packages/cli/src/serve/routes/inbox-agent.autopilot.test.ts`: `GET` autopilot status, `PATCH /autopilot` auth/strict-body/persist/fail-closed 503/500.
   - `packages/sdk-typescript/test/unit/DaemonClient.inbox-agent.test.ts`: parsing `autopilot` and `audit[].source`, `setInboxAutopilot` wire request.
   - `packages/web-shell/client/components/event-inbox/InboxAutopilotControl.test.tsx`: header Autopilot toggle, double-submit guard, error handling, `Auto` audit badge + Undo (including header count sync), backwards compatibility when `autopilot` is omitted.
2. Full build (`npm run build`), `npm run typecheck`, static/ratchet/test-size gates, multi-pass open-ended & adversarial audit, and local real-environment verification (compiled `packages/cli/dist` Express + real `settings.json` persistence + `0600` audit + undo anti-bounce + real Playwright headless Chromium against compiled `packages/web-shell/dist`).
