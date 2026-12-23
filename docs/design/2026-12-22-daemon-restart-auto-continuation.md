# Daemon Controlled Restart Auto-Continuation and Crash-Loop Circuit Breaker

> 中文版：[2026-12-22-daemon-restart-auto-continuation.zh-CN.md](./2026-12-22-daemon-restart-auto-continuation.zh-CN.md)

## Overview

`qwen serve` already detects interrupted sessions after a daemon restart using per-session prompt ledgers (`restart-recovery-scan.ts`, `restart-recovery-cache.ts`) and lets users resume or dismiss them through `POST /sessions/recovery/continue` and `RestartRecoveryPanel`. That workflow is strictly manual today.

This design adds **opt-in, fail-closed server-side automatic continuation** for eligible interrupted sessions after a daemon restart, protected by a persistent **crash-loop circuit breaker**, strict skip predicates, host load/memory admission gates, and structured observability.

## Goals

- Keep automatic continuation **disabled by default** (`serve.restartRecovery.autoContinue: false`) and **fail closed** if any settings layer fails to read or decode.
- Persist a per-session crash-loop counter in the existing append-only prompt ledger without breaking backward compatibility: allow at most **3** unplanned crash auto-continuations per unfinished turn, tripping the circuit breaker on the **4th** unplanned interruption.
- Distinguish planned restarts (`daemon_shutdown`) and normal turn completions from unplanned process losses (`in_flight`, `daemon_lost`, `channel_closed`, `interrupted`): planned restarts and normal completions reset the crash-loop counter to zero.
- Enforce conservative "prefer skipping over mis-continuing" predicates so archived, active, progressed, user-cancelled, approval/elicitation-waiting, permanently corrupt, tool-turn-confirmation, or untrusted-workspace sessions are never auto-continued.
- Run asynchronously after workspace runtime activation so daemon startup readiness is never blocked, bounded by concurrency and host load/memory admission gates, with write-ahead idempotency so the same interrupted prompt is never auto-continued twice.
- Surface structured daemon logs for every decision and clearly distinguish circuit-broken sessions in `POST /sessions/recovery` and `RestartRecoveryPanel`.

## Non-Goals

- No SQLite outbox table or external orchestration database; reuse the existing JSONL prompt ledger and `RestartRecoveryCache` + `restoreColdSessionForRecoveryContinue` + `bridge.continueSession` pipeline.
- No automatic bypassing of `confirmToolTurn` for dangling tool calls (`interrupted_turn`), and no automatic dismissal of skipped or circuit-broken sessions.
- No repository-level opt-in: `serve.restartRecovery` is workspace-restricted so a cloned repository's `.qwen/settings.json` cannot enable unattended auto-continuation.

## Configuration and Fail-Closed Semantics

### Settings Schema (`packages/settings`)

Add `serve.restartRecovery` under `SERVE_RESTART_RECOVERY_SETTING` (and restrict `{ section: 'serve', key: 'restartRecovery' }` in `WORKSPACE_RESTRICTED_SETTINGS`):

| Key                                    | Type      | Default                                       | Bounds      | Purpose                                                               |
| -------------------------------------- | --------- | --------------------------------------------- | ----------- | --------------------------------------------------------------------- |
| `serve.restartRecovery.autoContinue`   | `boolean` | `false`                                       | —           | Explicit opt-in switch for daemon auto-continuation.                  |
| `serve.restartRecovery.maxConcurrency` | `number`  | `3` (`RESTART_RECOVERY_CONTINUE_CONCURRENCY`) | `1..4`      | Bounded concurrent auto-continuations per workspace run.              |
| `serve.restartRecovery.cooldownMs`     | `number`  | `5000`                                        | `0..300000` | Post-activation startup settle delay and load-pressure retry backoff. |

### Fail-Closed Resolution

`resolveRestartRecoveryAutoContinueConfig(workspaceCwd, loadSettings)` reads settings via a side-effect-free snapshot (`readSettingsSnapshot(workspaceCwd, { environment: daemonEnv, workspaceTrusted: true, globalLayersSnapshot })`, resolving through the daemon's injected boot environment and reusing its boot-time global-layers snapshot so multi-workspace startup stays O(1) in user-settings reads), so activation polling never migrates, normalizes, or rewrites workspace or user settings files:

1. If the snapshot read throws (for example invalid JSON, unreadable files, or an unsupported settings version in any layer), return `{ autoContinue: false, failClosedReason: 'settings_load_error' }`.
2. If `LoadedSettings` reports corruption or auto-recovery (`loaded.corruptedPath !== undefined || loaded.wasRecovered`), return `{ autoContinue: false, failClosedReason: 'settings_decode_error' }`. This guarantees a corrupt user settings file can never silently unmask a lower-precedence or system `autoContinue: true`.
3. Only `loaded.merged.serve?.restartRecovery?.autoContinue === true` enables auto-continuation; workspace-scope values are stripped by `WORKSPACE_RESTRICTED_SETTINGS`.

## Persistent Ledger Format and Crash-Loop Circuit Breaker

Extend `packages/acp-bridge/src/replay/prompt-ledger.ts` with backward-compatible append-only entries (ignored by `readPromptLedgerRecordsAsync`, consumed by `readPromptLedgerEntriesAsync`):

1. Optional `awaitingUserInput?: boolean` on `PromptLedgerTerminalRecord`, set by `flushPromptTerminals` when the session had pending permission/elicitation requests at teardown (`daemon_shutdown`, `channel_closed`, etc.).
2. `PromptLedgerAwaitingUserInputRecord`:
   ```json
   {
     "v": 1,
     "kind": "awaiting_user_input",
     "promptId": "...",
     "pending": true,
     "at": 1700000000000
   }
   ```
   Emitted synchronously via `MultiClientPermissionMediator` (`onPromptAwaitingUserInput`) when the first non-background main-prompt permission opens (`pending: true`), and cleared (`pending: false`) only when the last pending permission settles normally (`option`, `timeout`, or `agent_cancelled`) — **never** on `session_closed`. Thus both hard crashes (SIGKILL/OOM) and graceful shutdowns preserve `awaitingUserInput = true`.
3. `PromptLedgerAutoContinueAttemptRecord`:
   ```json
   {
     "v": 1,
     "kind": "auto_continue_attempt",
     "promptId": "...",
     "cause": "in_flight",
     "attempt": 1,
     "at": 1700000000000
   }
   ```
   Written synchronously **before** invoking `continueSession` (write-ahead idempotency mark).

### Counter and Circuit-Breaker Invariants

`evaluateRestartRecoveryEntries(entries)` computes `RestartRecoveryDetails` in a single forward pass over the ledger tail:

- **Reset points** (reset `unplannedRecoveryCount = 0`):
  - `terminal === 'completed'`
  - `terminal === 'cancelled'`
  - `terminal === 'error'` / `'interrupted'` with `code === 'daemon_shutdown'` (planned restart)
  - Other non-process-loss terminals (`code` not in unplanned loss set)
  - `kind === 'recovery_dismissed'` at or after the latest prompt record
- **Unplanned process losses** (tracked as distinct prior `promptId`s in `unplannedRecoveryCount` so mid-turn queued prompts lost in a single crash never double-count):
  - An unplanned `auto_continue_attempt` (`cause !== 'daemon_shutdown'`)
  - A `terminal` with `code === 'daemon_lost'`, `code === 'channel_closed'`, or non-`daemon_shutdown` `terminal === 'interrupted'` followed by a subsequent prompt attempt (sibling terminals flushed for multiple queued prompts in the same crash batch collapse to one pending loss and are never counted against each other)
- **Circuit-breaker rule (`MAX_UNPLANNED_AUTO_CONTINUATIONS = 3`)**:
  - Planned restart (`daemon_shutdown`): `unplannedRecoveryCount` resets to `0`; auto-continue proceeds with `attempt: 0` (does not consume crash budget).
  - Unplanned interruption (`in_flight` / `daemon_lost` / `channel_closed` / `interrupted`):
    - Crash #1 (`unplannedRecoveryCount === 0`) → auto-continue #1 (`attempt: 1`)
    - Crash #2 (`unplannedRecoveryCount === 1`) → auto-continue #2 (`attempt: 2`)
    - Crash #3 (`unplannedRecoveryCount === 2`) → auto-continue #3 (`attempt: 3`)
    - Crash #4 (`unplannedRecoveryCount >= 3`) → `autoContinueCircuitBroken = true`; auto-continue halts and leaves the session in `RestartRecoveryPanel` for manual review, Continue, or Dismiss.

## Skip Conditions and Safety Gates

| Check                            | Detection                                                                                                                                                  | Action / Log Reason                                                                                                                    |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Opt-in disabled                  | `autoContinue !== true`                                                                                                                                    | Skip workspace (`disabled`)                                                                                                            |
| Settings unreadable/corrupt      | Settings snapshot read throws or `corruptedPath` / `wasRecovered` is set                                                                                   | Fail closed (`settings_load_error` / `settings_decode_error`)                                                                          |
| Untrusted or inactive workspace  | `runtime.trusted !== true` or `entry.state !== 'active'` or `entry.internal`                                                                               | Skip workspace (`workspace_untrusted` / `workspace_not_active`)                                                                        |
| Host load / memory pressure      | `getLoadAdmissionSnapshot()?.overloaded === true` or `getHostMemorySnapshot()?.level` in `['warning', 'critical']`                                         | Defer remaining items without consuming crash budget or writing attempt markers; bounded retry (`host_overloaded` / `memory_pressure`) |
| Non-restart interruption         | Interruption outside `{ daemon_shutdown, in_flight, daemon_lost, channel_closed, interrupted }` (e.g., `workspace_removed`, `trust_reconfigured`)          | Skip (`ineligible_interruption`)                                                                                                       |
| Idempotency                      | `details.autoContinueAlreadyAttempted` for `interruptedPromptId` or in-memory key set                                                                      | Skip (`already_attempted`)                                                                                                             |
| Crash-loop circuit open          | Unplanned interruption and `unplannedRecoveryCount >= 3`                                                                                                   | Halt auto-continue, warn log (`crash_loop_limit_reached`), surface in `RestartRecoveryPanel`                                           |
| Pending permission / elicitation | Ledger `awaitingUserInput === true` **or** transcript tail matches `findRestorableAskUserQuestion`                                                         | Skip (`awaiting_user_input`)                                                                                                           |
| Archived session                 | Missing from active storage or present in archived storage                                                                                                 | Skip (`session_archived`)                                                                                                              |
| Already live / active            | `runtime.bridge.getSessionSummary(sessionId)` exists or `already_live` on restore                                                                          | Skip (`session_already_active`)                                                                                                        |
| Newer user message / progressed  | Re-read ledger shows changed/settled state, transcript has a newer `user` record after `interruptedPromptId`, or recovery plan is `clean` / `!canContinue` | Skip (`newer_user_message` / `session_progressed` / `not_continuable`)                                                                 |
| User Stop / Cancel               | Ledger `cancelled`, `getLastApiPromptCancellation` matches, or `recovery.cancellationConfirmationId` is set                                                | Skip (`user_cancelled` / `cancellation_confirmation_required`)                                                                         |
| Permanent transcript failure     | `isPermanentRecoveryTranscriptFailure(err)` or `recovery.kind === 'degraded_history'`                                                                      | Skip permanently (`permanent_transcript_failure` / `degraded_history`)                                                                 |
| Unconfirmed tool turn            | `recovery.kind === 'interrupted_turn'`                                                                                                                     | Skip (`tool_turn_confirmation_required`), preserve manual `Confirm and continue`                                                       |
| Non-user / unknown source        | `sourceUnknown` or hidden/non-user source type                                                                                                             | Skip (`ineligible_source`)                                                                                                             |

## Execution Flow

1. On daemon startup, `registerSessionRoutes` creates `RestartRecoveryAutoContinueController`, subscribes to `workspaceRegistry.onRuntimeActivated` (covering both initial trusted workspaces and newly added / re-trusted workspaces), and registers `stop()` on `serveAppLifecycle`.
2. For each active trusted workspace where fail-closed config resolves `autoContinue: true`, an `.unref()`'d timer waits `cooldownMs` so HTTP readiness is never delayed.
3. Candidates are scanned via `RestartRecoveryCache` within the existing restart-recovery window and processed under bounded concurrency (`maxConcurrency`, defaulting to `RESTART_RECOVERY_CONTINUE_CONCURRENCY`).
4. Before spawning any cold session, each candidate runs zero-spawn pre-checks (ledger re-read, archive/live/source inspection, transcript inspection). Eligible candidates restore through `restoreColdSessionForRecoveryContinue`, verify live `getSessionContextStatus().recovery`, append the write-ahead `auto_continue_attempt` record, and call `runtime.bridge.continueSession(...)` with `expectedInterruption: 'interrupted_prompt'`.
5. If a cold-restored session fails secondary verification after restore, the freshly restored idle session is closed to avoid leaking memory.

## Observability

- **Daemon logs**: Every workspace deferral/fail-closed event and every candidate outcome (`continued`, `skipped`, `circuit_broken`, `deferred`, `failed`) emits a structured `daemonLog` entry containing `workspaceCwd`, `sessionId`, `interruptedPromptId`, `interruption`, `action`, `reason`, and (where relevant) `unplannedRecoveryCount` and `attempt`.
- **API & Web Shell**: `DaemonRestartRecoveryItem` (`POST /sessions/recovery`) optionally includes `autoContinueCircuitBroken: true` and `unplannedRecoveryCount` when a session has hit the crash-loop limit (omitted for ordinary entries for full backward compatibility). `RestartRecoveryPanel` renders a clear "Auto-continue paused (crash limit)" indicator on circuit-broken rows while keeping manual `Continue` and `Dismiss` actions available.

## Acceptance Criteria

1. Default configuration disables auto-continuation (`serve.restartRecovery.autoContinue === false`); corrupt/unreadable settings in any scope fail closed; repository workspace settings cannot override `serve.restartRecovery`.
2. Up to 3 consecutive unplanned crashes auto-continue; the 4th trips the circuit breaker and stops auto-continuation while leaving the item inspectable in `POST /sessions/recovery` and `RestartRecoveryPanel`.
3. Planned `daemon_shutdown` and normal `completed` turns reset the crash-loop counter to 0.
4. All skip rules (archived, live/active, newer user message, user Stop/Cancel, pending permission/elicitation, `isPermanentRecoveryTranscriptFailure`, untrusted workspace, `interrupted_turn`) are enforced and covered by unit tests.
5. Concurrency is bounded, identical interrupted records are never auto-continued twice (idempotent across retries and restarts), and host load/memory pressure defers auto-continuation without consuming crash budget.
