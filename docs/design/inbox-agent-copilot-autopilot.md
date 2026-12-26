# Event Inbox Copilot — Slice 2: Low-Risk Background Autopilot

**Language:** English | [中文](inbox-agent-copilot-autopilot.zh-CN.md)

**Status:** Implemented (PR #21585 — Slice 2 opt-in background Layer 0 auto-archive)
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
  - Derived from the persisted `0600` ledger via a lazily rebuilt suppression index (invalidated on ledger mutations so tick hot loops do O(1) lookups instead of copying and sorting the ledger): the actionable `auditEntries` history plus a separate `suppressions` tombstone list (so suppression survives daemon restarts without an extra state file).
  - Returns `true` if:
    1. A pending undo exists for `(workspaceId, sessionId)` (recovery in progress), **or**
    2. Any persisted `archive_session` audit entry for `(eventId, eventVersion)` has `status === 'undone'` (event-version protection always applies), **or**
    3. The session is not in the durable `lifts` set and the newest `archive_session` audit entry for `(workspaceId, sessionId)` with `status === 'succeeded' || status === 'undone'` has `status === 'undone'`.
  - Manual execution (`POST /daemon/inbox/agent/execute`) is never blocked by this predicate; if the user later manually archives the session successfully, the newest entry becomes `'succeeded'`.
  - For candidates with `source === 'autopilot'`, `executeOne()` re-checks `isAutopilotSuppressed` and invokes `revalidateAutopilotCandidate(target, signal)` inside the per-target `inFlightTargets` lock (using fresh events read both before and after a fresh runtime inspector call, and Layer 0 `clusterInboxEvents` eligibility) so batches invalidated while later sessions are inspected are skipped fail-closed instead of archived from stale tick caches. The tick's cancellation `signal` is threaded through `execute()` into revalidation and checked again immediately before `archiveSession`, so disabling Autopilot mid-revalidation cannot archive (`skipped_stale`). The validator resolves the effective config once at entry (for consistent `enabled` + `settleMs`) and re-checks live `enabled` once after the fresh inspector call, so an external settings-file disable observed during revalidation skips the candidate fail-closed even without a PATCH abort.
  - Audit history (`maxAuditEntries`) uses oldest-first eviction and never drops the newest entry. Undo anti-bounce tombstones live in a **separate** `suppressions` list bounded by `maxSuppressionEntries` (default 200), persisted alongside `entries` in the same `0600` file and restored on boot (legacy files derive tombstones from `undone` entries). This keeps the newest archive undoable even when the history is full of `undone` entries, and repeated failures cannot erase suppression.
  - **Undo is two-phase with a durable pending intent**: `undo()` first records a **pending** undo (a separate `pending` list, persisted) while the audit entry stays `succeeded`/`canUndo`, then calls `unarchiveSession`. Pending blocks Autopilot for the session and survives restart, but evicts no confirmed tombstone and leaves the entry retryable. Only after recovery succeeds does the entry become `undone` and the tombstone occupy the bounded `suppressions` capacity (trimming the oldest confirmed record before the single atomic commit write, and restoring any trimmed tombstone and lift snapshot if that write fails). A pending-write failure throws `502` (retryable, session untouched, disk unchanged); an unarchive failure drops only the pending intent and throws (`502` thrown probe / `409` returned failure), leaving other sessions' protection and lift state unchanged; a confirmed-commit write failure reverts to the retryable pending state. Restarting mid-recovery therefore allows reconciliation/retry (the runtime adapter treats `alreadyActive` as recovery success) instead of rejecting an already-`undone` entry. A retry whose recovery fails withdraws only the pending intent created by that call; a pre-existing pending survives failed retries so protection is never lost on a transient conflict. When the pending queue is already at capacity (`maxSuppressionEntries`, default 200), retrying an existing pending ID stays allowed while starting a new pending undo fails closed with `503` before touching the session rather than evicting the oldest unresolved pending intent.
  - **Pending undos are superseded durably and rotation-safe**: before a new archive executes for a `(workspaceId, sessionId)` that still has a pending undo, the executor first completes the prior recovery (`unarchiveSession`, `alreadyActive` counts as success) and durably confirms it (`undone` + tombstone) with a strict write; if that cannot be persisted, the new archive fails closed and the pending stays retryable. A superseded old executionId therefore can never recover a newer manual archive after restart, and `undo()` always enforces the latest-undoable constraint (`succeeded` + `canUndo`). Pending entries are counted separately from the normal history cap (both in-memory trimming and restore), so a full set of pending intents can neither evict the newest archive nor be evicted themselves: an unresolved pending undo stays visible in `GET` and retryable by its original executionId across rotation and restart, cleared only on successful recovery or supersession.
  - **Session-level lift is persisted**: a successful re-archive of a session that has a tombstone records the session in a durable `lifts` set (bounded by pruning to sessions that still have tombstones). The original undone `(eventId, eventVersion)` stays protected, but the session-level restriction stays lifted even after history eviction removes the manual success record, and across restart. A later undo clears the lift again.

### 3. Background Autopilot Scheduler (`packages/cli/src/serve/inbox/autopilot.ts`)

`createInboxAutopilot(deps)` runs an isolated single-flight loop:

1. Reuses the daemon's boot-time `liveSettingsAtBoot` snapshot on `start()` (zero extra startup disk reads and tolerant of unreadable standby settings), then reads live operator config via `deps.getConfig()` fail-closed (clamped to schema bounds) on subsequent `status()`, `setEnabled()`, timer wakes, and `runTick()` calls. No request-time override shadows persisted settings.
2. On `start()`, always arms a single `setTimeout(..., intervalMs).unref()` watcher (never keeping the Node process alive on exit). When `enabled` is `true` the watcher runs a tick; when `false` it only re-reads the effective config and re-arms, so operator edits to user `settings.json` hot-enable Autopilot on the next interval without a daemon restart or PATCH. An external hot-disable additionally fails closed any candidate whose lock-inner revalidation observes the disabled effective config, so an in-flight tick cannot archive after a settings-file disable (PATCH disable aborts the tick immediately).
3. On each tick (`runTick()`):
   - Single-flight guard: skips if already running, disabled, or stopped.
   - Reads deduplicated events via `dedupeInboxEvents(deps.events())`.
   - Fails closed at the session level: any `(workspaceId, sessionId)` that has a non-benign sibling event (anything outside `pr_merged_cleanup`, `turn_completed`, `sub_session_completed`, `session_idle_resident` — including `turn_errored`, `sub_session_failed`, `background_running`, `pr_attention`, `pr_ready_to_merge`, interaction blockers, or unknown future kinds) or any event newer than `settleMs` is blocked for that tick.
   - Pre-filters remaining `pr_merged_cleanup` events to trusted `workspaceId` (`deps.trustedWorkspaceIds()`), valid `sessionId`, non-backed-off targets, and `!deps.executor.isAutopilotSuppressed(...)`, grouped by `(workspaceId, sessionId)`.
   - Inspects targets one by one via `deps.createInspector`/`deps.inspect` (honoring `AbortSignal`), runs `clusterInboxEvents` per target to reuse every Layer 0 safety gate (`state === 'idle'`, `watching === false`, `!sessionHasOpenPr`, unique merged PR evidence, `!hasWorktree || worktreeRemoved === true`), re-checks `isAutopilotSuppressed`, uses a disjoint `auto:` `actionId` namespace so pending manual plans are never evicted, titles entries with the event's PR number when available (`Auto-archive merged session (#N)`), and stops inspecting as soon as `maxActionsPerTick` candidates are collected.
   - Registers candidates with `source: 'autopilot'` and runs `executor.execute({ actionIds, confirmed: true, signal })`; the executor re-validates each candidate with fresh evidence inside its per-target lock and honors the tick cancellation signal.
   - Backs off per target `(workspaceId, sessionId)` after `failed` results (`retryAfter = now + intervalMs * (failures + 1)`, capped at 10 consecutive failure steps). The consecutive-failure count is **retained** across retries (a target is skipped while `now < retryAfter`, not deleted on expiry) and only cleared on a non-failed outcome or when the target's events disappear, so two persistently failing targets cannot alternate forever and starve a healthy session.
   - Derives `autoArchivedCount` live from `executor.listAudit()` (active entries with `source === 'autopilot' && kind === 'archive_session' && status === 'succeeded'`), so undo decrements it immediately and restarts remain consistent.
   - Re-arms the next watcher timer when still started; logs sanitized error names via `onLog` if a tick throws while keeping `lastError` generic.
4. `setEnabled(enabled: boolean)`:
   - Serialized via an internal toggle promise so concurrent requests cannot race on settings persistence or timer state.
   - If `deps.persistEnabled` is absent, throws `503` fail-closed.
   - Awaits strict persistence (`persistSetting(..., { throwOnWriteFailure: true })`) **before** mutating memory state; a rejected write (e.g. unwritable JSONC user file) throws and leaves memory state and timers untouched.
   - Re-reads the effective merged config after persistence and verifies `effective.enabled === enabled`; a mismatch (e.g. system-scope `serve.inboxAutopilot.enabled=false` overriding the user write) throws `409` instead of returning success or forcing an override. No override is stored. The `409` message states the preference **was saved** but is currently restricted by higher-priority settings, so operators understand the write persisted even though it did not take effect (removing the system override later lets the saved preference apply).
   - When `true -> false` it aborts any in-flight tick; the unref watcher remains armed to observe future external settings edits.
5. `stop()`: marks stopped, clears pending timer, aborts any in-flight tick, and awaits settlement cleanly (wired into `serveAppLifecycle.addAppDrain`).

### 4. HTTP & TypeScript SDK Contract

- `GET /daemon/inbox/agent` (process-global, primary operator credential + `strictGate`, `Cache-Control: no-store`):
  - Adds optional `autopilot?: { enabled: boolean; running: boolean; intervalMs: number; settleMs: number; maxActionsPerTick: number; lastTickAt?: number; nextTickAt?: number; autoArchivedCount: number; lastError?: string }`.
  - `audit` entries optionally include `source?: 'manual' | 'autopilot'`.
- `PATCH /daemon/inbox/agent/autopilot` (process-global, primary operator credential + `strictGate`, `Cache-Control: no-store`):
  - Strict body `z.strictObject({ enabled: z.boolean() })`.
  - Returns `200 { autopilot }` on success; `400` on invalid payload; `403` without primary credential; `409` if the persisted setting does not change the effective enabled state (higher-priority system override or rejected write); `503` if autopilot or user-settings persistence is unavailable; `500` if persisting user settings fails.
- `packages/sdk-typescript`:
  - Adds `DaemonInboxAutopilotStatus`, `DaemonInboxAuditEntry.source`, `DaemonInboxAgentState.autopilot`, and `DaemonClient.setInboxAutopilot({ enabled: boolean }, signal?)`.

### 5. Web Shell UI (`packages/web-shell/client/components/event-inbox/`)

- In `InboxAgent.tsx` header (single compact row, no new full-width banner):
  - When `initial.autopilot` is present, renders a compact toggle button (`Autopilot: Off` / `Autopilot: On`, with `aria-pressed`) plus a subtle auto-archived count when `> 0`.
  - Clicking calls `client.setInboxAutopilot({ enabled: !status.enabled }, signal)` with double-click protection and inline error notice on failure; a `409` shows a dedicated "preference saved, but restricted by higher-priority settings" hint (`autopilotOverridden`, localized in all 5 locales) rather than the generic failure text.
  - `useInboxAgent` retains `audit` and `autopilot` even when `models: []` (model analysis controls are hidden without models, while Autopilot management and Undo stay usable); `applyUndo` updates parent audit + `autoArchivedCount` so counts stay consistent across close/reopen; `refresh()` re-fetches `GET /daemon/inbox/agent`, called by `EventInboxPanel` whenever the Inbox Agent is opened. Refresh updates server-owned `models`/`audit`/`autopilot` but **preserves the local conversation `messages`**, and discards stale responses via a request-generation counter plus client/scope guards; local mutations (`append`/`replace`/`mergeAudit`/`applyUndo`/`setAutopilot`) **and any client/scope change** invalidate any in-flight refresh, so a late response cannot revert a newer state or resurrect a previous workspace scope even when the scope cycles back to a prior value (A→A+B→A).
- In the Executed Actions (`Audit`) section:
  - Entries with `source === 'autopilot'` display a compact `Auto` badge alongside status and the existing one-click `Undo` button, plus workspace/session metadata to distinguish batch entries; titles include the PR number when available.
- Localized across all 5 locales (`EN`, `ZH`, `ZH-TW`, `RU`, `AR`) in `event-inbox-messages.ts`.

## Validation Plan

1. Unit tests:
   - `packages/settings`: schema bounds + `WORKSPACE_RESTRICTED_SETTINGS` coverage.
   - `packages/cli/src/serve/inbox/executor.test.ts`: `source` persistence/restore + `isAutopilotSuppressed` across undo, restart, and manual re-archive.
   - `packages/cli/src/serve/inbox/autopilot.test.ts`: opt-in default off, settle cooldown, Layer 0 safety gates (active worktree / open PR / busy / watching / untrusted skipped), per-tick cap, single-flight, hot-enable/disable via external settings watcher, undo anti-bounce, fail-closed `persistEnabled` error, 409 effective-config mismatch (system override), failure backoff rotation (incl. two persistently failing targets not starving a healthy session), lock-time revalidation (incl. disable during the second check does not archive, and external settings disable during lock-inner revalidation skips fail-closed), clean `stop()` timer teardown.
   - `packages/cli/src/serve/inbox/executor.test.ts` and `executor.autopilot.test.ts`: `source` persistence/restore, `isAutopilotSuppressed`, lock-time `revalidateAutopilotCandidate`, separate suppression tombstone store, newest archive staying undoable when audit history is full of `undone` entries (auto + manual, across restart), undo failing closed and staying retryable when the audit dir is unwritable (then protecting after a successful retry), session-level lift persisting after manual re-archive despite history eviction (auto + manual, across restart), a full-capacity failed undo (recovery failure or pending-write failure) leaving other sessions' protection intact, restart mid-recovery allowing retry instead of rejecting an already-`undone` entry, retrying a superseded pending undo after manual re-archive returning `409` without recovery, a pending undo staying visible/retryable after history rotation and restart, durable pending supersession in both writability timings (re-archive after writability restore keeps the old id dead after restart; re-archive while unwritable fails closed and keeps the pending retryable), a failed undo retry retaining a pre-existing pending, pending undos not consuming the normal history cap, and oversized-snapshot restore keeping pending entries retryable.
   - `packages/cli/src/serve/routes/inbox-agent.autopilot.test.ts`: `GET` autopilot status, `PATCH /autopilot` auth/strict-body/strictGate/persist/fail-closed 503/500/409.
   - `packages/sdk-typescript/test/unit/DaemonClient.inbox-agent.test.ts`: parsing `autopilot` and `audit[].source`, `setInboxAutopilot` wire request.
   - `packages/web-shell/client/components/event-inbox/InboxAutopilotControl.test.tsx`: header Autopilot toggle, double-submit guard, error handling (incl. `409` overridden hint), `Auto` audit badge + Undo (including parent-synced header count and reopen refresh), `models: []` retention, distinguishable autopilot target metadata, refresh preserving the local conversation while updating autopilot/audit, stale refresh discarded after a workspace scope change (including A→A+B→A cycling back), backwards compatibility when `autopilot` is omitted.
2. Full build (`npm run build`), `npm run typecheck`, static/ratchet/test-size gates, multi-pass open-ended & adversarial audit, and local real-environment verification (compiled `packages/cli/dist` Express + real `settings.json` persistence + `0600` audit + undo anti-bounce + real Playwright headless Chromium against compiled `packages/web-shell/dist`).
