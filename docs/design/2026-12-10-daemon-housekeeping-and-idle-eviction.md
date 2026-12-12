# Daemon Background Housekeeping and `maxSessions` Idle LRU Eviction

[English](2026-12-10-daemon-housekeeping-and-idle-eviction.md) | [简体中文](2026-12-10-daemon-housekeeping-and-idle-eviction.zh-CN.md)

**Status:** Implemented (Slice 3; orthogonal to PR #19834 / Slice 1)
**Date:** 2026-12-10

## 1. Problem Statement

Long-running `qwen serve` daemons currently suffer from two independent resource-accumulation gaps:

1. **Daily storage housekeeping never runs in daemon-only hosts.** `startBackgroundHousekeeping` in `packages/cli/src/services/housekeeping/scheduler.ts` cleans expired `file-history` backups, debug logs, subagent transcripts, OpenAI logs, and stale empty project directories, but it is only invoked from the interactive CLI startup path (`packages/cli/src/startup/startup-prefetch.ts`). A host running `qwen serve` without launching interactive TUI sessions accumulates those auxiliary artifacts indefinitely.
2. **`maxSessions` hard-rejects at capacity even when idle zero-subscriber sessions occupy slots.** `packages/acp-bridge/src/session-control-plane.ts` enforces per-workspace `maxSessions` (default `32`) by throwing `SessionLimitExceededError` (mapped to HTTP `503 session_limit_exceeded`) as soon as `byId.size + inFlightSpawns.size + inFlightRestores.size + abandonedNewSessionSettlements.size >= maxSessions`. Idle sessions with zero SSE/event-stream subscribers and no active prompts or background tasks remain resident until the 30-minute idle reaper (`DEFAULT_SESSION_IDLE_TIMEOUT_MS`) runs, needlessly blocking new session creation or historical session loads.

## 2. Scope Boundaries and Orthogonality

This slice delivers two orthogonal, self-contained improvements with zero file overlap against Slice 1 (PR #19834, which governs worktree retention, delta snapshots, and snapshot lifecycle pruning), with only additive edits to `packages/core` (project-directory cleanup abort support and its tests, plus the shared OpenAI-retention default), and without touching `packages/cli/src/serve/server.ts` (which sits at its TypeScript file-size ratchet ceiling of `4962` lines):

- **In scope (Capability A):** A stoppable daemon housekeeping controller wired into `qwen serve` runtime lifecycle (`run-qwen-serve.ts` + `serveAppLifecycle`) that reuses existing housekeeping cleaners, `runThrottledOnce` cross-process locks/markers, and retention settings (`general.cleanupPeriodDays`, `model.openAILogRetentionDays`, `model.openAILoggingDir`).
- **In scope (Capability B):** Pre-rejection LRU eviction of eligible idle zero-subscriber sessions in `packages/acp-bridge` before throwing `SessionLimitExceededError` on session creation, restore, and branch/side-task admission.
- **Out of scope:** Worktree retention, snapshot pruning, archive-triggered worktree reclamation (Slice 1 / Slice 2), deleting user `.jsonl` main session transcripts, managed npm update GC, and disk-pressure HTTP endpoints.

## 3. Capability A: Daemon Background Housekeeping

### 3.1 Architecture

A dedicated serve-side module `packages/cli/src/serve/daemon-housekeeping.ts` exports `startDaemonHousekeeping` and `attachServeDaemonHousekeeping`, reusing shared cleaners, throttle locks, and marker/target helpers placed in `packages/serve/src/support/utils/housekeeping/{cleanup,throttledOnce,shared}.ts` in alignment with the `#19476` serve package boundary (with `packages/cli/src/utils/housekeeping/{cleanup,throttledOnce}.ts` re-exporting from `@qwen-code/serve/support/utils/housekeeping/`).

- **Single controller, single timer:** Each daemon instance owns at most one controller and one `.unref()` timer regardless of how many workspaces (`W`) are registered.
- **Schedule:**
  - First pass runs after `STARTUP_DELAY_CATCHUP_MS` (`60_000` ms) if any of the file-history, debug-log, empty-project, or OpenAI-log throttle markers is missing or at least `CATCHUP_THRESHOLD_MS` (7 days) old; otherwise after `STARTUP_DELAY_MS` (`10 * 60_000` ms). Subagent markers deliberately do not participate, matching the interactive scheduler's `getFirstPassDelay`: a host whose only backlog is subagent transcripts waits the normal 10 minutes.
  - Subsequent passes reschedule every `RECURRING_INTERVAL_MS` (24 hours) after the prior pass settles.
  - All timers call `.unref()` so housekeeping never keeps a shutting-down process alive.
- **Graceful shutdown (`stop(): Promise<void>`):**
  - Idempotent; flips `stopped = true`, clears any armed timer, aborts an internal `AbortController`, and allows initial delay discovery and any in-flight pass up to the sibling-compatible 250 ms grace to settle. If cooperative filesystem work outlives that grace, shutdown continues with a warning rather than claiming the underlying I/O was cancelled; the losing timer is cleared or `.unref()`'d and cannot reject unhandled.
  - `cleanupOldFileHistoryBackups`, `cleanupOldDebugLogs`, `cleanupEmptyProjectDirs`, `cleanupOldSubagentTranscripts`, and `cleanupOldOpenAILogs` honor `AbortSignal` between batches; aborted tasks return `false` to `runThrottledOnce` so the 24-hour throttle marker is not advanced prematurely, including when stop grace expires first.
  - Every `CleanupResult` carries `completed`. A root that cannot be read for a non-`ENOENT` reason (`EACCES`, `EMFILE`, `ENOTDIR`) returns `completed: false` rather than an empty success, and the file-history, debug-log, and subagent tasks in both the daemon pass and the interactive scheduler return `false` on it, so a persistent permission error retries on the next pass instead of starving that sweep class for a full day. A missing root (`ENOENT`) is a completed no-op. The non-interactive OpenAI log worker reschedules an `incomplete` result on the failure-retry interval; its job stays registered for the process lifetime, so without that timer one incomplete sweep would retire OpenAI log cleanup permanently.
- **Lifecycle wiring:**
  - `packages/cli/src/serve/run-qwen-serve.ts` dynamically imports `daemon-housekeeping.ts` inside `loadServeRuntimeModules()` (preserving the serve fast-path static import boundary verified by `fast-path.test.ts`).
  - When `opts.profile !== 'hosted-harness'`, `attachServeDaemonHousekeeping` starts the controller, registers `serveAppLifecycle.addAppDrain(() => controller.stop())`, and stores `app.locals.stopDaemonHousekeeping` so `disposeRuntimeAppResources` also tears it down on post-creation startup failures.

### 3.2 Deduplication, Retention Settings, and Safety Boundaries

At each pass, the controller snapshots currently registered workspaces from `workspaceRegistry.listManaged()` (so dynamically registered or removed workspaces are picked up automatically without spawning extra timers) and collects all live `sessionId`s across workspace bridges into `excludeSessionIds`:

| Target               | Deduplication key                                                 | Retention setting scope                                                                                                                                                                           | Marker / lock sharing                                                                                                                   |
| -------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `file-history`       | Global once per pass (`Storage.getGlobalQwenDir()`)               | User/system `general.cleanupPeriodDays` (default `30`; non-positive clamped to 1 h via `getCutoffDate`)                                                                                           | `.file-history-cleanup` (shared with interactive CLI)                                                                                   |
| `debug` logs         | Unique resolved `sessionRuntimeBaseDir`                           | User/system `general.cleanupPeriodDays` (default `30`; non-positive clamped to 1 h)                                                                                                               | `getDebugLogsMarkerPath(qwenDir, debugDir)` (shared with interactive CLI)                                                               |
| Empty project dirs   | Unique resolved `sessionRuntimeBaseDir`                           | User/system `general.cleanupPeriodDays` capped by `DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS`                                                                                                          | `getEmptyProjectsMarkerPath(qwenDir, projectsDir)` (shared with interactive CLI)                                                        |
| Subagent transcripts | Unique `(runtimeBaseDir, projectDir)`                             | Per-workspace `general.cleanupPeriodDays` (`workspaceTrusted: ws.trusted`, `skipLoadEnvironment: true`)                                                                                           | `getSubagentMarkerPath(qwenDir, projectDir)` (shared with interactive CLI)                                                              |
| OpenAI logs          | Unique resolved `logDir` (keeps max `retentionDays` on collision) | Same `resolveOpenAILogCleanupTarget` rules as `scheduler.ts` (`model.openAILogRetentionDays`, default `7`, `workspaceTrusted: ws.trusted`, system/user guard for custom `model.openAILoggingDir`) | `getOpenAILogsMarkerPath(qwenDir, logDir)` (shared with interactive CLI and `startNonInteractiveOpenAILogHousekeeping` in ACP children) |

Key safety invariants:

- **Never deletes user `.jsonl` main session transcripts:** Only auxiliary directories (`file-history`, `debug`, `subagents`, OpenAI logs) and empty project directories verified empty of chats by `cleanupEmptyProjectDirs` are cleaned.
- **No conflict with `startNonInteractiveOpenAILogHousekeeping`:** Because daemon OpenAI log sweeps use the exact same `runThrottledOnce` marker and `.lock` path (`getOpenAILogsMarkerPath`), an ACP child process and the daemon never sweep the same directory simultaneously or twice within 24 hours.
- **Untrusted workspace isolation:** All `loadSettings` calls pass `skipLoadEnvironment: true`; global/runtime-base tasks always load with `workspaceTrusted: false` and skip workspace files entirely, and custom `openAILoggingDir` preserves the existing workspace-retention-override guard. Every load also sets `preserveInvalidWorkspaceSettings: true`, so malformed trusted or untrusted configuration is never truncated or silently reset. Unreadable settings fail closed: the affected global or per-workspace sweep is skipped rather than shortening retention to a default.
- **Canonical paths, active runtime coverage, and runtime CLI overrides:** Existing runtime-base and OpenAI log roots are realpath-canonicalized before grouping, deduplication, and marker-key derivation. Untrusted default log dirs and workspace-local custom log dirs (including paths routed through a workspace symlink alias) must remain inside the workspace after canonicalization and are re-verified before `opendir` and `unlink`. Internal and draining runtimes participate in live-session exclusion, and the daemon's `--openai-logging-dir` argument is propagated into every OpenAI cleanup target.
- **Live session & registered workspace protection:** Live `sessionId`s are excluded from file-history, debug log, and subagent sweeps (while expired `PSEUDO_DEBUG_SESSION_STEMS` debug logs are included in the debug-log stem predicate just as in `scheduler.ts`); all registered workspaces' `projectDir` and `workspaceCwd` are passed to `cleanupEmptyProjectDirs` as exclusions. The exclusion set is re-collected from the current registry immediately before each destructive sweep rather than snapshotted once per pass, and it comes from `bridge.getLiveAndPendingSessionIds()` — the same set `hasSessionOrPendingRegistration` answers for, covering cold restores and explicit-id spawns before they register in `byId`. A pass-start snapshot would delete the auxiliary directories of a session that registers mid-pass, and a workspace added mid-pass would be invisible entirely. The empty-project sweep likewise re-reads the registry for its `excludeProjectDirs` / `excludeProjectRoots`, so a workspace registered after the pass started is not reclaimed as empty. A live-id reader that throws propagates into `runIsolatedSweep`, so the sweep is skipped and its marker stays absent rather than running with a partial exclusion set. Residual: a session registering _during_ a single sweep's directory walk is still outside that sweep's set; the window is one sweep's I/O, not the whole pass.
- **Shared `projectDir` collisions keep the longer retention:** `Storage.getProjectDir()` slugs every non-alphanumeric character to `-`, so distinct workspaces (`…/my-app` and `…/my_app`) can share one `projectDir` and one subagents root. When several workspaces map to the same target, the daemon keeps the earliest cutoff (the longest retention), so one workspace's short `cleanupPeriodDays` cannot shorten a sibling's. The same rule governs shared OpenAI log directories.
- **Context hygiene:** Each pass runs inside `sessionIdContext.exit(...)` so housekeeping diagnostics never bleed into any session's log context.

## 4. Capability B: `maxSessions` Idle LRU Eviction

### 4.1 Eligibility Contract

A new helper module `packages/acp-bridge/src/idle-session-eviction.ts` encapsulates candidate selection, serialized capacity eviction, the idle-TTL reaper, and fresh-session admission reservations so `packages/acp-bridge/src/session-control-plane.ts` stays within its `18383`-line ratchet ceiling.

Before throwing `SessionLimitExceededError`, the bridge searches live sessions in `byId` for an eviction candidate. A session is eligible **only if every condition below holds**:

1. Not excluded (`excludeSessionId`, e.g., the source/parent session of `branchSession` or `createSideTaskSession`) and not already tried in the current admission pass.
2. Passes `entryIsAutoCloseCandidate(entry, { allowChannelSubscribers: false })`, which verifies:
   - Still registered in `byId` and not closing / already authorizing close (`!closing && !activeWorkCloseInFlight`);
   - `!entryHasLocalWork(entry)` (no `mcpAppCalls`, `pendingPromptCount === 0`, `pendingAgentNotificationCount === 0`, `sideRequestCount === 0`, `!backgroundTurn`);
   - Not pending restore;
   - Negotiated child active-work hold categories are complete;
   - **Zero active SSE/event-stream subscribers (`entry.events.subscriberCount === 0`)**;
   - No active-work retry backoff or `sessionPromptSettledCloseGraceMs` hold;
   - Child does not report any fresh held work (`!childReportsHeldWork(entry)`).
3. Additional explicit local-state guards:
   - `!entry.promptActive`, `!entry.goalTurnActive`, and `entry.hasRunningBackgroundTasks !== true`;
   - No dispatched branch-source capacity hold and no parked deferred-restore ask-user question. The parked-question term is capacity/LRU-only: the idle-TTL reaper passes `ignoreParkedDeferredRestore` because that map is cleared exclusively by an explicit fire/discard call and claims no detached retention without a detach, so counting it there would make a crashed client's session immortal and pin its `maxSessions` slot for the process lifetime. Every other blocker still applies to the reaper.
   - `entry.pendingPermissionIds.size === 0` and `entry.pendingInteractions.size === 0`;
   - `entry.midTurnMessageQueue.length === 0`;
   - `!entry.attachments.hasInFlightWork()` and `!retiringSessions.has(entry.sessionId)`.
4. **Minimum idle grace window (`effectiveMinIdleMs`):**
   - `lastActiveAt = max(createdMs, entry.sessionLastSeenAt ?? createdMs, entry.lastSubscriberLeftAt ?? 0, entry.lastTurnEndedAtMs ?? 0, entry.lastClientAttachedAt ?? 0)` where `createdMs = Date.parse(entry.createdAt)` (unparseable `createdAt` fails closed and is never evicted).
   - `now - lastActiveAt >= effectiveMinIdleMs`, where `DEFAULT_IDLE_EVICTION_MIN_IDLE_MS = 60_000` ms (2× Web Shell's 30 s heartbeat interval), capped to `sessionIdleTimeoutMs` when `0 < sessionIdleTimeoutMs < 60_000`.
   - **Rationale:** Freshly created sessions have `subscriberCount === 0` between `POST /session` and `GET /session/:id/events`, and mobile clients can experience brief SSE reconnects. A 60 s minimum idle age protects newly-spawned and recently-disconnected sessions, preserves the `#4175` rapid-spawn amplification backpressure guard, and still reclaims truly idle sessions 29 minutes ahead of the 30-minute idle reaper.
   - The idle-TTL reaper reads the same `getIdleEvictionLastActiveAt` helper, so both paths share one activity definition and one NaN policy: an unparseable `createdAt` with no heartbeat is skipped, never reaped immediately.

### 4.2 LRU Selection and Child Confirmation

- Eligible candidates are ordered by smallest `lastActiveAt` first (LRU: least recently active first), with deterministic tie-breakers on `createdAt` then `sessionId`.
- The bridge attempts to close the oldest eligible candidate via `closeIfChildUnheld(candidate, { trigger: 'max_sessions_eviction', closeReason: 'max_sessions_eviction', allowCondemnedOwnerClose: true })`:
  - Reuses the exact child close-gate verification (`qwen/control/session/close` with `onlyIfUnheld: true`) used by the idle reaper, so any background shell, subagent, cron, or goal work running inside the child atomically refuses eviction instead of being killed.
  - Preserves the on-disk `.jsonl` transcript (closes the in-memory live session only; the session remains restorable via `loadSession`/`resumeSession`).
  - If the chosen candidate refuses eviction (e.g., child reports held background work) or fails to close, it is recorded in `attemptedIds` and the controller tries the next oldest eligible candidate.
  - Once one session closes and capacity drops below `maxSessions`, eviction stops immediately (at most 1 live session evicted per admission slot). If no candidate can free a slot, `SessionLimitExceededError(maxSessions)` is thrown as before.
- **Detached-retention reclaim precedes LRU, with admission hooked to the first close:** sessions retained by `sessionPromptSettledCloseGraceMs` after their last client detached are invisible to the LRU selector (the grace hold makes them ineligible) but are reclaimable at capacity. `acquireSlotWithEviction` passes the caller's lazy fresh-session admission (`beforeEvict`) into `reclaimDetachedForCapacity` as `beforeFirstClose`, and `reclaimDetachedRetainedSessions` invokes it immediately before the first destructive `closeEntry`. An overload, drain, or total-session rejection therefore leaves every detached-retained session alive, while a pass with nothing closable never reserves admission at all — preserving the execution-engines admission-count contract. The reclaim closes oldest-settled-first, skips the excluded source and any session with a local idle-eviction blocker, and stops as soon as `usedSlots < maxSessions`.

### 4.3 Concurrency & Admission Consistency

All three `maxSessions` admission points (`restoreSession`, `spawnOrAttach`, `branchSession`/`createSideTaskSession`) share `createCapacityEvictionController`:

- **Zero-await fast path under cap:** When `queueDepth === 0 && usedSlots < maxSessions`, `tryReserveSlotSync()` reserves a slot synchronously with zero `await`s, preserving same-tick coalescing semantics for normal traffic.
- **Serialized at-cap eviction with slot reservations:** `usedSlots` includes `capacityEviction.reservedSlots`. While an eviction is queued or in progress (`queueDepth > 0`), new callers enter the serialized queue instead of racing past `byId.delete` mid-close.
- **Coalescing without double eviction:** For `restoreSession` and `spawnOrAttach`, the eviction mutex stays held through the synchronous registration of `inFlightRestores` / `inFlightSpawns` and is released immediately in `finally`. Queued waiters re-check `shouldBypass()` (existing `byId`, `inFlightRestores`, `inFlightSpawns`, or `inFlightSessionIdReservations`) before evicting, so concurrent restores for the same `sessionId` or concurrent `single`-scope spawns coalesce without evicting a second session. Residual: a caller admitted before the mutex was taken can register _during_ another caller's child close probe, so the post-eviction `shouldBypass()` re-check may return `bypassed` after one idle session was already closed. The victim is always idle past `minIdleMs`, grace-free and child-unheld, its transcript is preserved, and the cap is never exceeded; the window is the probe's own duration and cannot be narrowed without predicting the future.
- **Admission before eviction and branch/side-task reservation handoff:** `restoreSession`, `spawnOrAttach`, and restoring `branchSession` reserve fresh-session admission before triggering destructive capacity eviction (releasing the reservation on bypass or error), so overload, drain, or total-session rejections never destroy a live idle session. Restoring `branchSession` / `createSideTaskSession` excludes its source `sessionId`, releases the eviction mutex before its async `extMethod` call while holding its reserved slot (`pendingReservations`), and hands that reservation directly into `restoreSession` (or releases it on error) so no concurrent caller can steal the freed slot; `persistOnly` branches probe capacity non-destructively before dispatch without holding a counted slot across the fork RPC. That probe counts live slots only (`activeSessionSlots()`), never another caller's `reservedSlots`: closing sessions cannot reduce a concurrent reservation, so a reservation-inclusive probe would make the reclaim's stop condition unsatisfiable and destroy every detached-retained session before rejecting anyway. A dispatched branch holds capacity-specific `branchSourceCapacityHoldCount` until its Promise settles, including failure cleanup; it prevents fork-source eviction without enlarging the pre-existing conditional-close blockers applied to queued branches. Residual: the fork RPC is deliberately unbounded (`raceLongLived` against the transport-closed reject), so a child that accepts the fork and never answers while keeping the transport open holds its source out of both the TTL reaper and capacity LRU. A child that negotiated channel liveness fails the transport after unanswered probes, which releases the hold. For a legacy child without that capability there is **no timer bound**: the branch's own runtime-operation reservation keeps `hasNoChannelWork` false (`channel-harness.ts` requires `runtimeOperationReservations === 0`), so the configured channel idle timeout never fires while the fork is outstanding, and the hold lasts until the transport closes for another reason or the process ends. A staleness escape analogous to `ignoreParkedDeferredRestore` was rejected: it would re-expose an in-flight fork's source to eviction.

## 5. Constraints, Risks, and Mitigations

| Risk                                                                                         | Mitigation                                                                                                                                                           |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Evicting a freshly created session before SSE connects, or breaking rapid-burst backpressure | 60 s minimum idle grace (`DEFAULT_IDLE_EVICTION_MIN_IDLE_MS`) plus `lastSubscriberLeftAt` tracking on `EventBus` last-subscriber disconnect                          |
| Killing an ACP child with silent background tasks                                            | Reuses `closeIfChildUnheld` (`confirmChildUnheld`), failing closed when child reports holds or cannot confirm                                                        |
| Concurrent `spawnOrAttach`/`loadSession` exceeding `maxSessions` during async eviction       | Serialized eviction mutex + `reservedSlots` counted in `usedSlots` + `finally` release on every error path                                                           |
| Serve fast-path regression from static imports                                               | `daemon-housekeeping.ts` loaded dynamically inside `loadServeRuntimeModules()`                                                                                       |
| TypeScript file-size ratchet violation on `server.ts` / `session-control-plane.ts`           | Zero edits to `server.ts`; new logic isolated in `daemon-housekeeping.ts` and `idle-session-eviction.ts`; `session-control-plane.ts` stays at or below `18383` lines |
| Conflict with Slice 1 PR #19834                                                              | Strict zero file overlap with PR #19834 (matching files checked via `gh pr view 19834 --json files`)                                                                 |

## 6. Validation Plan and Acceptance Criteria

### Validation Plan

1. **Capability A unit tests (`packages/cli/src/serve/daemon-housekeeping.test.ts`):**
   - Delayed first pass (60 s catch-up vs 10 min normal), 24 h recurring schedule, and `.unref()` timers.
   - Graceful `stop()` before first pass, during an active pass (`AbortSignal` stops batches and prevents premature marker advancement), and idempotent double `stop()`.
   - Multi-workspace deduplication across shared and distinct `runtimeBaseDir`s, active session exclusion, preservation of user `.jsonl` transcripts, untrusted workspace setting isolation, `cleanupPeriodDays` cutoff handling (default 30 days and 1-hour floor for `0`), cross-process marker/lock sharing with `startNonInteractiveOpenAILogHousekeeping`, and `attachServeDaemonHousekeeping` lifecycle wiring.
   - An unreadable sweep root (a regular file where `file-history` belongs, so `readdir` fails with `ENOTDIR`) leaves the daily marker absent for retry while the sibling debug-log sweep still completes and writes its own marker.
2. **Capability B unit & bridge tests (`packages/acp-bridge/src/idle-session-eviction.test.ts`):**
   - Pure LRU ordering (`createdAt`, `sessionLastSeenAt`, `lastSubscriberLeftAt`, `lastTurnEndedAtMs`) and minimum idle grace enforcement.
   - Real `createAcpSessionBridge` tests verifying eviction on `spawnOrAttach`, `loadSession`/`resumeSession`, and `branchSession`/`createSideTaskSession` (excluding source session).
   - Non-eviction guards: active SSE subscribers, active/queued prompts, goal/background turns, pending permissions/interactions, child-reported background holds (`confirmChildUnheld` fallback to next candidate or 503), and full-busy 503 preservation.
   - Disk transcript preservation (evicted session restorable) and concurrent burst / coalescing / shutdown / total-session-limit race tests confirming live + in-flight count never exceeds `maxSessions`.
   - Admission-before-destruction witnesses: a rejecting total-session admission leaves a detached-retained survivor alive with no close RPC; a `persistOnly` branch under an unrelated paused-branch reservation does not reclaim the detached survivor; the idle-TTL reaper reaps a parked deferred-restore question with no cap pressure while capacity eviction still refuses it; the reaper skips an unparseable `createdAt` and honors a recent turn over a stale heartbeat; a spawn paused after registration is not double-counted at cap (twin of the restore-tail case); and a refused child hold uses a category the bridge adopts, so the held session is not re-probed inside the heartbeat freshness window.
3. **Regression & static gates:**
   - Existing housekeeping (`cleanup.test.ts`, `scheduler.test.ts`, `non-interactive-scheduler.test.ts`), serve (`fast-path.test.ts`, `process-env-guard.test.ts`, `run-qwen-serve.test.ts`), and acp-bridge (`bridge.test.ts`, `execution-engines.test.ts`) suites.
   - Full `npm run build`, `npm run typecheck`, ESLint, Prettier, and `node scripts/ts-file-size-ratchet.mjs`.

### Acceptance Criteria

- `qwen serve` runs daily background housekeeping via a single `.unref()` timer per daemon, cleanly drained on shutdown, without deleting `.jsonl` main session transcripts or conflicting with ACP child OpenAI log housekeeping.
- At `maxSessions`, creating, loading, or branching a session first evicts at most one LRU eligible idle zero-subscriber session (respecting all local and child active-work holds) and otherwise throws `SessionLimitExceededError` (HTTP 503) without ever exceeding `maxSessions` under concurrency.
- Zero file conflicts with PR #19834, zero TS file-size ratchet regressions, and all targeted + build/typecheck/lint checks green.
