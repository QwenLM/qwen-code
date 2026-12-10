# Daemon Startup Multi-Workspace Scalability & Background Staggering (P1-5)

[English](daemon-startup-multi-workspace-scalability.md) | [简体中文](daemon-startup-multi-workspace-scalability.zh-CN.md)

- **Status:** Implemented & A/B Verified
- **Date:** 2026-12-10
- **Branch:** `perf/daemon-startup-multi-workspace`

## Problem Statement

When `qwen serve` starts with `N` persisted registered workspaces (for example,
23 workspaces in production daemon deployments), startup latency and immediate
post-boot CPU/IO pressure scale linearly — and in some layers super-linearly —
with `N`:

1. **Global settings layers are read and parsed `3N` times during boot:**
   - Pre-listen `resolveStartupChannelSelection` loops over `N` workspaces and
     calls `loadServeFastPathSettings(cwd)`, which re-reads and re-parses
     `systemDefaults`, `user`, `system`, operator sandbox settings, home `.env`
     fallbacks, and `realpathSync(homedir)` on every iteration.
   - When `serve.channels` is active and workspace count exceeds
     `MAX_CHANNEL_CONTROL_WORKSPACES`, `resolveChannelWorkspaceGroupsAtListen`
     loops over `N` workspaces a second time before listen, calling full
     `loadSettings()` + `buildRuntimeEnvironment()`.
   - `buildRuntime()` loops over `workspaceInputs.slice(1)` a third time,
     calling `readOperatorSandboxSettings()` and full `loadSettings()` per
     workspace.
2. **Eager per-workspace runtime activation and `N` idle timers:**
   - `buildRuntime()` instantiates `AcpSessionBridge`, `DaemonWorkspaceService`,
     providers/skills/daemon status providers, and workspace filesystem ignore
     rules for all `N` workspaces up front.
   - Each `AcpSessionBridge` unconditionally starts its own `setInterval`
     session reaper at construction and emits
     `qwen serve: session reaper started`, producing `N` idle timers and `N`
     repeated startup log lines even when zero sessions exist.
3. **Immediate post-boot background storms and synchronous recovery blocking:**
   - `server.ts` immediately registers every workspace with
     `startWorktreeRetention()`, and `worktree-retention-scheduler.ts` schedules
     an immediate sweep cycle on registration, causing `discoverScopes` + git
     inspections across all `N` repositories right at startup.
   - `buildRuntime()` synchronously `await`s `recoverBranchWorktreePreparations`
     before `markRuntimeReady()`, blocking full runtime readiness on git and
     filesystem recovery sweeps.

## Goals

- Reduce global settings disk reads across `N` workspaces during daemon boot
  from `O(3N)` to `O(1)` per phase while keeping default `loadSettings()` and
  `loadServeFastPathSettings()` hot-read semantics completely unchanged.
- Eliminate idle session reaper timers and repeated startup logs across empty
  workspaces (`0` timers and `0` reaper startup logs when idle, at most `1`
  shared daemon timer when one or more workspaces hold active sessions).
- Make secondary workspace construction zero-side-effect and lazy-initialize
  heavy per-workspace components (status/providers/skills providers and
  workspace filesystem `.gitignore`/`.qwenignore` rule loading) without
  breaking synchronous `WorkspaceRegistry` contracts.
- Stagger initial worktree retention sweeps after boot via a configurable
  startup backoff (30s default in production `runQwenServe`, 0ms default in
  direct scheduler / `startWorktreeRetention` calls and manual triggers) while
  keeping worktree retention sweep logic untouched.
- Move `recoverBranchWorktreePreparations` off the synchronous `buildRuntime()`
  critical path to background execution after `markRuntimeReady()`, guarded by
  a per-workspace in-flight settlement barrier and clean generation/shutdown
  cancellation.
- Keep `run-qwen-serve.ts`, `server.ts`, and `session-control-plane.ts` within
  their `ts-file-size-ratchet` ceilings.

## Non-Goals & Scope Boundaries

To avoid overlapping parallel startup-optimization slices and open worktree
retention PRs (`#19834` / `#19873`), this change intentionally does **not**:

- Modify `deferredChannelWebhookAuth`, fast-path multi-`--workspace` handling,
  `completeRuntimeStartup` channel decoupling, or `core-runtime` / `server`
  core root barrel decomposition.
- Alter worktree retention eviction, priority, snapshot, or shared-root
  coordination logic in `worktree-retention.ts`.
- Add cross-call or TTL-based global caching to `loadSettings()`; snapshots are
  strictly opt-in and scoped to a single synchronous/startup batch loop.

## Proposed Solution

### 1. Startup Global Settings Snapshot Reuse

- **`packages/cli/src/serve/fast-path-settings.ts`:**
  - Export `ServeFastPathGlobalScopesSnapshot` and
    `readServeFastPathGlobalScopesSnapshot({ operator? })`, reading
    `operator`, `system`, `systemDefaults`, `user`, pre-merged
    `initialTrustCheckSettings`, `realHomeDir`, and `homeEnvFallback` once.
  - Add optional `globalScopesSnapshot?: ServeFastPathGlobalScopesSnapshot` to
    `ServeFastPathLoadOptions` and remove the redundant second
    `isWorkspaceTrustedFastPath()` evaluation per call.
  - In `run-qwen-serve.ts`, capture `bootOperatorSandboxSettings` once and
    share one lazy `ServeFastPathGlobalScopesSnapshot` across primary
    `bootSettings` and `resolveStartupChannelSelection`'s `N - 1` secondary
    workspace reads. Post-boot dynamic reads (`startupChannelsForWorkspace`)
    continue reading fresh from disk.
- **`packages/cli/src/config/settings.ts`:**
  - Export `GlobalSettingsLayersSnapshot` and
    `readGlobalSettingsLayersSnapshot()`, reading and resolving
    `operatorSandboxSettings`, `system`, `systemDefaults`, `user`,
    `qwenHomeRedirectWarning`, `realHomeDir`, `homeEnvFallback`,
    `initialTrustCheckSettings`, and global `errors` once.
  - Add optional `globalLayersSnapshot?: GlobalSettingsLayersSnapshot` to
    `LoadSettingsOptions`. When provided (and not in snapshot mode),
    `readSettingsLayers` clones the pre-resolved global scope objects via
    `structuredClone` to guarantee full mutation isolation between
    `LoadedSettings` instances, copies global `errors` so `FatalConfigError`
    reporting remains identical, and reads only the per-workspace
    `.qwen/settings.json`.
  - Reuse a single loop-scoped `GlobalSettingsLayersSnapshot` in:
    1. `resolveChannelWorkspaceGroupsAtListen()` (also reusing primary's loaded
       settings instead of reading primary twice),
    2. `buildRuntime()` across primary + `workspaceInputs.slice(1)` (also
       reusing `operatorSandboxSettings` instead of calling
       `readOperatorSandboxSettings()` `N - 1` times),
    3. runtime `resolveChannelWorkspaceGroups` multi-workspace validation loop,
       and
    4. `packages/cli/src/serve/server/agent-collaboration-settings.ts` via a
       stat-fingerprint-validated global layers cache (re-read automatically on
       any global file change, cleared on errors, and calling `loadSettings`
       with `skipLoadEnvironment: true`).

### 2. Secondary Workspace Lightweight Construction & Shared Session Reaper

- **Shared, on-demand Session Reaper (`packages/acp-bridge`):**
  - Add `packages/acp-bridge/src/shared-session-reaper.ts` exporting
    `SharedSessionReaper`, `SessionReaperParticipant`, and
    `createSharedSessionReaper()`.
  - Add optional `sharedSessionReaper?: SharedSessionReaper` to
    `AcpSessionBridgeOptions` in `bridgeOptions.ts`.
  - Update `session-control-plane.ts` so that:
    - Bridges do **not** start any reaper timer or emit
      `qwen serve: session reaper started` at construction when `byId.size === 0`.
    - When `sharedSessionReaper` is provided (daemon production path), the
      bridge notifies `notifyActive` when `byId.size` transitions from `0` to
      `> 0`, and `notifyIdle` when `byId.size` returns to `0` or on `shutdown()`.
      The shared scheduler runs **at most one** `.unref()` `setInterval` across
      all workspaces with active sessions, isolates per-bridge exceptions, logs
      `qwen serve: session reaper started` only when transitioning from idle to
      active, and stops the timer automatically once all bridges become idle.
    - When `sharedSessionReaper` is omitted (standalone callers / unit tests),
      the bridge uses an equivalent on-demand local timer that starts when the
      first session is added and stops when the last session leaves or on
      `shutdown()`.
- **Lazy secondary providers & lazy filesystem ignore rules:**
  - Add `packages/cli/src/serve/lazy-workspace-providers.ts` providing lazy
    wrappers for `DaemonStatusProvider`, `WorkspaceProvidersStatusProvider`,
    and `WorkspaceSkillsStatusProvider` (including zero-cost no-op `invalidate`
    and `dispose` when never instantiated). Secondary workspaces created during
    `buildRuntime()` use these wrappers so idle workspaces never allocate
    status/skills manager maps or watchers.
  - Update `packages/cli/src/serve/fs/workspace-file-system.ts` so
    `createWorkspaceFileSystemFactory` still performs `canonicalizeWorkspaces`
    and `assertNoNestedWorkspaces` synchronously at construction, while
    deferring `loadIgnoreRules()` (`.gitignore` / `.qwenignore` disk reads)
    until the first `forRequest()` call (and freezing/caching the loaded rules
    thereafter).

#### Design Trade-off: Lightweight `AcpSessionBridge` & `DaemonWorkspaceService` vs Full Proxy Laziness

We evaluated fully lazy-proxying `AcpSessionBridge` and `DaemonWorkspaceService`
for secondary workspaces and intentionally chose **zero-side-effect lightweight
construction + lazy heavy subcomponents + shared on-demand reaper** instead:

1. `WorkspaceRegistry`, `/daemon/status`, `/workspaces`, `sessionOwnerIndex`,
   trust hot-reload reconciliation, and workspace removal synchronously inspect
   `runtime.bridge` (e.g., `sessionCount`, `getStats()`, `listSessions()`,
   `shutdown()`), and existing integration tests assert `createAcpSessionBridge`
   and `createDaemonWorkspaceService` wiring for startup secondary workspaces.
2. Once the eager `sessionReaper` timer is removed from `AcpSessionBridge` and
   `.gitignore`/`.qwenignore` loading plus status/skills/providers providers
   are deferred, constructing a secondary workspace's `AcpSessionBridge` and
   `DaemonWorkspaceService` performs zero disk I/O, spawns zero processes,
   creates zero timers, and emits zero logs.
3. Full proxy indirection for `AcpSessionBridge` would duplicate shutdown,
   generation-close, and lifecycle state machines for negligible CPU savings
   (<0.1ms per workspace) while increasing risk across trust hot-reload and
   removal paths.

### 3. Worktree Retention Startup Backoff

- **`packages/cli/src/serve/server/worktree-retention-scheduler.ts`:**
  - Add optional `initialDelayMs?: number` (default `0`) to
    `registerWorkspaceRetention()`.
  - When `initialDelayMs > 0` and the scheduler has not yet executed an initial
    cycle, defer the first cycle behind a single `.unref()` `setTimeout`
    (`initialDelayTimer`) and defer starting the recurring `setInterval` until
    the startup backoff completes or is bypassed.
  - Bypass and cancel `initialDelayTimer` immediately when:
    - `triggerWorktreeRetentionSweep` / `triggerWorktreeRetentionSweepForCoordinator`
      is called (e.g., manual/archive trigger), or
    - a new workspace registers with `initialDelayMs <= 0` (e.g., dynamic
      `POST /workspaces` registration after startup).
  - Cleanly clear `initialDelayTimer` when the last workspace stops.
- **`packages/cli/src/serve/server/worktree-retention.ts`, `server.ts`, `types.ts`, `run-qwen-serve.ts`:**
  - Export `DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS = 30_000`.
  - Keep `startWorktreeRetention()` defaulting to `initialDelayMs = 0` so all
    existing unit/shared-root tests keep immediate sweep behavior without
    slowdowns.
  - Pass `worktreeRetentionInitialDelayMs` (defaulting to `30_000` in
    `runQwenServe`, overridable via options/deps) to `createServeApp` for
    startup-registered workspaces, while dynamic post-boot registrations via
    `startScheduledTaskKeepaliveForWorkspace` use `initialDelayMs = 0`.

### 4. Background `recoverBranchWorktreePreparations` with In-Flight Guard

- **Add `packages/cli/src/serve/branch-worktree-recovery-tracker.ts`:**
  - Tracks deferred and in-flight branch worktree recovery tasks per workspace
    and generation guard.
  - `schedule({ workspaceCwd, generationGuard, run })` registers a recovery task
    without starting it immediately and returns `waitForSettled(): Promise<void>`.
  - `startPending()` kicks off all unstarted tasks in the background after
    `markRuntimeReady()`.
  - If a request arrives before `startPending()` runs and calls
    `waitForSettled()`, the tracker lazily starts that workspace's recovery
    immediately (unless its generation guard is already closed) and awaits its
    settlement — preventing both deadlocks and races.
  - Generation close (`WorkspaceGenerationClosedError`) cancels unstarted tasks
    and aborts in-flight sweeps silently via `assertGenerationOpen`.
  - `drainWorkspace(cwd)` and `drainAll()` ensure workspace removal, trust
    reconciliation, and daemon `close()` wait cleanly for any in-flight
    recovery to settle.
- **Consumer integration:**
  - Add optional `waitForBranchWorktreeRecovery?: () => Promise<void>` to
    `WorkspaceRuntime`.
  - `buildRuntime()` schedules recovery instead of blocking `runtimeReady`,
    and calls `branchWorktreeRecoveryTracker.startPending()` immediately after
    `markRuntimeReady()`.
  - `POST /session/:id/branch` (when creating a worktree), `POST /session/:id/worktree-reset`,
    `session-worktree-restore.ts`, and `sweepWorktreeRetentionOnce` await
    `runtime.waitForBranchWorktreeRecovery?.()` before touching branch worktree
    journals or worktree checkouts, then re-check `runtime.generationGuard?.assertOpen()`.

## Risks & Mitigations

- **Stale global snapshot during boot:** Snapshots are never cached globally or
  across calls; each snapshot lives strictly for the duration of one startup
  loop (`resolveStartupChannelSelection`, `resolveChannelWorkspaceGroupsAtListen`,
  or `buildRuntime`). All hot-reload and persistence paths keep calling
  `loadSettings()` without snapshots.
- **Mutable state sharing across `LoadedSettings`:** `readSettingsLayers`
  clones pre-resolved global scope objects with `structuredClone` per workspace
  so mutations cannot bleed across workspaces.
- **Race between deferred branch recovery and incoming branch requests:** Every
  branch/worktree creation, reset, restore, and retention entry point awaits
  `runtime.waitForBranchWorktreeRecovery?.()` before accessing journals or
  worktrees, and `waitForSettled()` lazily triggers unstarted recovery if a
  request wins the race against `startPending()`.
- **File-size ratchet regression:** New cohesive helper modules
  (`shared-session-reaper.ts`, `lazy-workspace-providers.ts`,
  `branch-worktree-recovery-tracker.ts`) keep `run-qwen-serve.ts`, `server.ts`,
  and `session-control-plane.ts` under their ratchet ceilings.

## Validation & A/B Benchmark Plan

1. **Unit & integration tests:**
   - `fast-path-settings.test.ts`: snapshot reuse parity and read-count proof.
   - `settings.test.ts`: `readGlobalSettingsLayersSnapshot()` parity, mutation
     isolation, error forwarding, and default hot-read invariance.
   - `shared-session-reaper.test.ts` + `bridge.test.ts`: zero timers/logs when
     idle, single shared timer across active bridges, auto-stop when idle,
     exception isolation, and standalone on-demand parity.
   - `worktree-retention-scheduler.test.ts`: startup delay defers both initial
     cycle and recurring interval; manual trigger and `initialDelayMs: 0`
     registration bypass backoff immediately; `stop()` cancels cleanly.
   - `branch-worktree-recovery-tracker.test.ts`: deferred background execution,
     concurrent `waitForSettled()` blocking & lazy start, generation-close
     cancellation, and `drainAll`/`drainWorkspace` settlement.
   - `lazy-workspace-providers.test.ts`: zero eager instantiation, no-op
     dispose/invalidate when untouched, lazy instantiation on first read.
   - `run-qwen-serve` tests verifying multi-workspace boot read counts, zero
     reaper startup spam, and non-blocking `runtimeReady` with concurrent
     branch recovery waiting.
2. **Quality gates:**
   - `npm run build && npm run bundle && npm run typecheck`
   - `npm run lint` and `prettier --check`
   - `scripts/tests/ts-file-size-ratchet.test.js`
3. **Real A/B benchmark (isolated temp `HOME`, 1 vs 23 persisted git workspaces):**
   - Compare merge-base `origin/main` bundle against this branch's bundle with
     interleaved order across multiple iterations, measuring:
     - `processToListenMs`, `runQwenServeToListenMs`, `listenToReadyMs`
     - Startup `settings.json` read count
     - Started session reaper count (and stderr log lines)
     - First 5 seconds post-boot CPU/IO activity (retention sweeps & git spawns)

## Measured A/B Results

Measured on Linux x86_64 against merge-base `origin/main` (`f52a79d5ab5`)
using compiled single-file bundles (`npm run build && npm run bundle`) in an
isolated temporary `HOME` / `QWEN_HOME` with `QWEN_SERVE_PREHEAT=0`, comparing
1 vs 23 persisted git workspaces (each with `.qwen/settings.json`,
`.gitignore`, `worktree.maxRetained: 15`, and folder trust enabled). Timing
rows report the median of 5 interleaved rounds (alternating base/after order
after 1 discarded warmup per arm); deterministic syscall/log counters and
post-boot 5s CPU deltas were collected over 5 seconds after readiness.

| Metric                                                | 1 Workspace (Base → After) | 23 Workspaces (Base → After) | 23-Workspace Delta                   |
| ----------------------------------------------------- | -------------------------- | ---------------------------- | ------------------------------------ |
| Global `user/settings.json` reads (startup + 5s)      | 18 → 14                    | 308 → 15                     | **-95.1%** (-293 reads; O(1) vs N=1) |
| Workspace `.qwen/settings.json` reads (startup + 5s)  | 9 → 5                      | 211 → 71                     | **-66.4%** (-140 reads)              |
| Total `settings.json` reads                           | 27 → 19                    | 519 → 86                     | **-83.4%** (-433 reads)              |
| `.gitignore` reads (startup + 5s)                     | 2 → 0                      | 24 → 0                       | **-100%**                            |
| Started session reapers / startup reaper log lines    | 1 → 0                      | 23 → 0                       | **-100%**                            |
| Post-boot 5s worktree retention scope sweeps          | 1 → 0                      | 1 (all 23 repos) → 0         | **-100%** (30s backoff)              |
| Post-boot 5s `git` subprocess spawns                  | 2 → 1                      | 47 → 1                       | **-97.9%** (-46 spawns)              |
| Post-boot 5s daemon CPU time delta (`/proc/pid/stat`) | 60 ms → 60 ms              | 430 ms → 80 ms               | **-81.4%** (-350 ms)                 |
| `processToListenMs` (5-round median)                  | 1180 ms → 1207 ms          | 1044 ms → 1011 ms            | -33 ms (within boot noise)           |
| `runQwenServeToListenMs` (5-round median)             | 744 ms → 754 ms            | 640 ms → 682 ms              | +42 ms (within boot noise)           |
| `listenToReadyMs` (5-round median)                    | 877 ms → 808 ms            | 1011 ms → 849 ms             | **-16.0%** (-162 ms)                 |
| Total start → ready (5-round median)                  | 2169 ms → 2020 ms          | 2080 ms → 1868 ms            | **-10.2%** (-212 ms)                 |
| Process CPU at ready (5-round median)                 | 2340 ms → 2200 ms          | 2400 ms → 2210 ms            | **-7.9%** (-190 ms)                  |

**Measurement caveats:** Wall-clock latency on a shared host varies by ~30–60ms
between runs and depends on filesystem speed and workspace repo sizes. The
deterministic reductions (global `settings.json` reads scaling as O(1), zero
idle session reapers, zero `.gitignore` reads before first FS request, and zero
worktree retention sweeps / `git` storms during the first 30s) hold across all
deployments and grow linearly with `N`.

## Acceptance Criteria

- Global settings reads during 23-workspace boot drop from `O(3N)` to `O(1)`
  per phase while maintaining identical resolved configuration semantics.
- Idle 23-workspace startup starts `0` session reapers and emits `0`
  `session reaper started` lines.
- No worktree retention sweep runs during the first 30s after default
  production daemon startup unless manually triggered or dynamically added.
- `runtimeReady` resolves without blocking on `recoverBranchWorktreePreparations`,
  while incoming branch/worktree operations still wait for settlement.
- All quality gates, unit/integration suites, and A/B benchmarks pass and
  results are documented in both languages and the PR description.
