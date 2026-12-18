# Daemon Startup Multi-Workspace Scalability & Background Deferral (P1-5)

[English](daemon-startup-multi-workspace-scalability.md) | [简体中文](daemon-startup-multi-workspace-scalability.zh-CN.md)

- **Status:** Implemented & A/B Verified
- **Date:** 2026-12-10
- **Branch:** `perf/daemon-startup-multi-workspace`

## Problem Statement

When `qwen serve` starts with `N` persisted registered workspaces (for example,
23 workspaces in production daemon deployments), startup latency and immediate
post-boot CPU/IO pressure scale linearly — and in some layers super-linearly —
with `N`:

1. **Global settings layers are read and parsed up to `4N` times during boot:**
   - Pre-listen `resolveStartupChannelSelection` loops over `N` workspaces and
     calls `loadServeFastPathSettings(cwd)`, which re-reads and re-parses
     `systemDefaults`, `user`, `system`, operator sandbox settings, home `.env`
     fallbacks, and `realpathSync(homedir)` on every iteration.
   - When `serve.channels` is active, `resolveChannelWorkspaceGroupsAtListen`
     loops over all `N` non-SSH workspaces at listen (for every `N > 1`,
     including N=6 and N=23) — and additionally pre-listen for capacity
     validation when `workspaceInputs.length > MAX_CHANNEL_CONTROL_WORKSPACES`
     (`25`) — calling full `loadSettings()` + `buildRuntimeEnvironment()` per
     workspace. When no `serve.channels` are configured, only the fast-path
     scan and `buildRuntime()` loops run (`2N`).
   - `buildRuntime()` loops over `workspaceInputs.slice(1)`, calling
     `readOperatorSandboxSettings()` and full `loadSettings()` per workspace.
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

- Reduce redundant boot-time reads of the `system`, `system-defaults`, and
  user settings files across `N` workspaces from `O(3N)` to `O(1)` per phase,
  using an explicitly passed boot snapshot. Calls without an explicitly passed
  global snapshot retain the usual hot-read behavior of `loadSettings()` and
  `loadServeFastPathSettings()`.
- Limit cross-call global-layer snapshot reuse to collaboration/capabilities,
  where a global stat fingerprint validates it. Per-workspace settings remain
  fresh. Ordinary `loadSettings()` calls re-read both home `.env` files on each
  reuse. The fast-path home-`.env` fallback is instead captured once for one
  `runQwenServe` startup and shared by its bounded startup scans; later
  workspace activation keeps fresh reads. Neither form of home `.env` reuse is
  covered by the `O(1)` goal, and the collaboration-specific reader deliberately
  skips `loadEnvironment`.
- Eliminate idle session reaper timers and repeated startup logs across empty
  workspaces (`0` timers and `0` reaper startup logs when idle, at most `1`
  shared daemon timer when one or more workspaces hold active sessions).
- Make secondary workspace construction zero-side-effect and lazy-initialize
  heavy per-workspace components (status/providers/skills providers and
  workspace filesystem `.gitignore`/`.qwenignore` rule loading) without
  breaking synchronous `WorkspaceRegistry` contracts.
- Defer initial worktree retention sweeps until after boot via a configurable
  startup backoff (30s default in production `runQwenServe`, 0ms default in
  direct scheduler / `startWorktreeRetention` calls and manual triggers) while
  keeping worktree retention sweep logic untouched. This is a **backoff, not a
  per-workspace stagger**: every startup registration is given the same delay
  relative to its own registration. A shared timer tracks the next deadline;
  workspaces need not become eligible in the same cycle. The per-registration deadline exists to isolate
  _dynamic_ additions (delay 0) from the boot window, not to spread the boot
  workspaces apart.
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
- Add cross-call or TTL-based global caching to `loadSettings()` itself;
  `loadSettings()` snapshots are opt-in per call. Startup batch loops create a
  loop-scoped snapshot that is discarded once the loop finishes, while
  `agent-collaboration-settings.ts` pairs a stat-fingerprint-validated global
  snapshot with its existing per-workspace stat cache (invalidated immediately
  on any stat change across global settings or home `.env` files, and cleared on
  error).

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
    `readSettingsLayers` clones each global scope's `originalSettings` twice per
    load: once for resolving placeholders against the live home-env fallback,
    and once to preserve mutation-isolated originals in the returned
    `LoadedSettings`. It copies the global `errors` array so `FatalConfigError`
    reporting remains identical, and skips re-reading the three global
    settings FILES. It still reads the per-workspace `.qwen/settings.json`
    and re-reads both home `.env` files live on every call, so the saving is
    on the settings files, not on every global input.
  - Reuse a single loop-scoped `GlobalSettingsLayersSnapshot` in:
    1. `resolveChannelWorkspaceGroupsAtListen()` across all `N` non-SSH
       workspaces (both the unconditional at-listen call for any `N > 1` with
       channels active and the pre-listen capacity check when `N > 25`),
    2. `buildRuntime()` across primary + `workspaceInputs.slice(1)` (also
       reusing `operatorSandboxSettings` instead of calling
       `readOperatorSandboxSettings()` `N - 1` times),
    3. runtime `resolveChannelWorkspaceGroups` multi-workspace validation loop,
       and
    4. `packages/cli/src/serve/server/agent-collaboration-settings.ts` via a
       stat-fingerprint-validated global layers cache (re-read automatically on
       any global file change, cleared on errors, calling `loadSettings` with
       `skipLoadEnvironment: true`, and exposing `.forPass()` so `GET /capabilities`
       and `anyAgentCollaborationEnabled()` compute the workspace-invariant
       global stat fingerprint once per evaluation pass instead of once per
       workspace while keeping per-workspace stat validation immediate).

### 2. Secondary Workspace Lightweight Construction & Shared Session Reaper

- **Shared, on-demand Session Reaper (`packages/acp-bridge`):**
  - Add `packages/acp-bridge/src/shared-session-reaper.ts` exporting
    `SharedSessionReaper`, `SessionReaperParticipant`, and
    `createSharedSessionReaper()`.
  - Add optional `sharedSessionReaper?: SharedSessionReaper` to
    `BridgeOptions` in `bridgeOptions.ts`.
  - Update `session-control-plane.ts` so that:
    - Bridges do **not** start any reaper timer or emit
      `qwen serve: session reaper started` at construction when `byId.size === 0`.
    - When `sharedSessionReaper` is provided (daemon production path), the
      bridge notifies `notifyActive` when `byId.size` transitions from `0` to
      `> 0`, and `notifyIdle` when `byId.size` returns to `0` or on `shutdown()`.
      The shared scheduler runs **at most one** `.unref()` `setInterval` across
      all workspaces with active sessions, logs and isolates per-bridge
      exceptions (`qwen serve: session reaper failed: ...`), logs
      `qwen serve: session reaper started` only when transitioning from idle to
      active, and stops the timer automatically once all bridges become idle.
    - When `sharedSessionReaper` is omitted (standalone callers / unit tests),
      the bridge deliberately retains the upstream private reaper, including
      its eager construction timer and stopped-state behavior. The
      zero-idle-timer guarantee applies to the daemon's explicitly injected
      shared path, not to this compatibility fallback. `sessionReaper.start()`
      remains idempotent for private callers.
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
    until the first actual `WorkspaceTable` use, and caching the loaded rules
    thereafter; the cached `Ignore` instance is deliberately not frozen.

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
  - Track a per-registration `notBefore` deadline (`Date.now() + initialDelayMs`)
    rather than a single scheduler-wide gate:
    - Startup registrations with `initialDelayMs > 0` are filtered out of
      `runSchedulerCycle()` and `reconcileSchedulerTimer()` until their
      `notBefore` deadline elapses behind a single `.unref()` `setTimeout`
      (`initialDelayTimer`).
    - When a new workspace registers dynamically with `initialDelayMs = 0`
      (e.g., `POST /workspaces` after startup), only that registration becomes
      immediately eligible and runs; existing startup registrations keep their
      `notBefore` deadline untouched and are not pulled into an early sweep.
    - When the startup delay timer fires and at least one delayed
      registration's deadline has elapsed, `reconcileSchedulerTimer()` restarts
      the shared recurring interval timer. This keeps a dynamically added
      delay-0 registration's earlier 30s interval tick from clearing the
      startup sweep guard and re-sweeping startup workspaces immediately after
      their backoff sweeps. The cycle eligibility cutoff is also reused for
      the trailing backoff-timer resync, so a deadline that ticks between
      cycle capture and timer resync is not left unscheduled.
    - `triggerWorktreeRetentionSweep` / `triggerWorktreeRetentionSweepForCoordinator`
      (e.g., manual/archive trigger) clears `notBefore` across all registrations
      on the registry, cancels `initialDelayTimer` (preventing a stray duplicate
      firing at the old deadline), reconciles the recurring interval, and
      schedules an immediate sweep.
  - Cleanly clear `initialDelayTimer` when the last backed-off workspace stops.
- **`packages/cli/src/serve/server/worktree-retention.ts`, `server.ts`, `run-qwen-serve.ts`:**
  - Export `DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS = 30_000`.
  - Keep `startWorktreeRetention()` defaulting to `initialDelayMs = 0` so all
    existing unit/shared-root tests keep immediate sweep behavior without
    slowdowns.
  - Pass `worktreeRetentionInitialDelayMs` (defaulting to `30_000` in
    `runQwenServe`, overridable via `RunQwenServeDeps` / `ServeAppDeps` /
    `startWorktreeRetention` options; no user-facing CLI flag) to
    `createServeApp` for startup-registered workspaces, while dynamic post-boot
    registrations via `startScheduledTaskKeepaliveForWorkspace` use
    `initialDelayMs = 0`.

**Discovery remains a safety boundary.** Only the immediate dynamic
registration is eligible for that early sweep. Registry-wide scope discovery
still occurs when it is needed to prove shared-root, trust and containment
ownership (including non-active entries), and this part is not claimed to be
constant-time. Avoiding startup sweeps must not bypass those ownership checks.

### 4. Background `recoverBranchWorktreePreparations` with In-Flight Guard

- **Add `packages/cli/src/serve/branch-worktree-recovery-tracker.ts`:**
  - Tracks deferred and in-flight branch worktree recovery tasks per workspace
    and generation guard.
  - `schedule({ workspaceCwd, generationGuard, run })` registers a recovery task
    without starting it immediately and returns a barrier callback
    `() => Promise<void>`.
  - `startPending()` kicks off all unstarted tasks in the background after
    `markRuntimeReady()`.
  - If a request arrives before `startPending()` runs and invokes that barrier
    callback, the tracker lazily starts that workspace's recovery immediately
    (unless its generation guard is already closed) and awaits its settlement —
    preventing both deadlocks and races.
  - Generation close (`WorkspaceGenerationClosedError`) cancels unstarted tasks
    and aborts in-flight sweeps silently via `assertGenerationOpen`.
  - `drainWorkspace(workspaceCwd, generationGuard)` and `drainAll()` ensure
    workspace removal, trust reconciliation, and daemon `close()` wait cleanly
    for any in-flight recovery to settle. `generationGuard` is required: it
    scopes cancellation and settlement to that generation, so a replacement
    generation's scheduled recovery on the same workspace is left untouched.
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
  - For `POST /session/:id/worktree-restore` the drain sits in the route handler
    **above the busy/live decision**, not only inside the restore helper. That
    route arms no reset-pending fence, so a prompt posted while recovery is held
    is admitted; deciding on a pre-barrier `busy=false` would archive the live
    turn's checkout out from under it. Request-body validation still runs first,
    so a malformed request fails fast instead of waiting on recovery. The
    remaining window between the busy read and the archive move pre-dates this
    change (cleanup preclassification and the ownership locks already awaited)
    and is not widened by it.

## Risks & Mitigations

- **Stale global snapshot risk:** `loadSettings()` itself never caches across
  calls. The other boot loops (`resolveChannelWorkspaceGroupsAtListen`,
  `buildRuntime`, runtime channel grouping) pass an explicitly supplied snapshot
  only within their bounded loading phase. The fast-path startup reader is
  created afresh per `runQwenServe` call, materializes its global scopes once on
  first use, and is not a module-global cache. Workspace activation outside
  these explicitly supplied startup snapshots retains fresh reads.
  `agent-collaboration-settings.ts` retains a stat-fingerprint-validated
  `cachedGlobal` matching its existing per-workspace stat cache (covering
  `system`, `systemDefaults`, `user`, the user-level `.env` paths actually read
  under the current `QWEN_HOME` setting, and the operator policy paths from
  `getOperatorSettingsPaths()`, with duplicate path aliases
  deduplicated), invalidating immediately on any stat change and clearing on
  error. The operator paths cover the operator view of the three global
  settings files; the workspace's own settings file is not a fourth global
  layer. All hot-reload and persistence paths call `loadSettings()` without
  snapshots, except for this stat-validated collaboration cache.
- **Mutable state sharing across `LoadedSettings`:** `readSettingsLayers`
  clones pre-resolved global scope objects with `structuredClone` per workspace
  so mutations cannot bleed across workspaces.
- **Race between deferred branch recovery and incoming branch requests:** The
  creation, reset, restore, branch and retention paths that consume preparations
  await `runtime.waitForBranchWorktreeRecovery?.()` before accessing journals or
  worktrees; the returned barrier lazily triggers unstarted recovery if a
  request wins the race against `startPending()`. Worktree handoff instead
  generates an auto slug inside the existing session's ownership operation. It
  does not consume a prepared journal, so that distinct path is not described
  as needing the same recovery barrier.
- **File-size ratchet regression:** New cohesive helper modules
  (`shared-session-reaper.ts`, `lazy-workspace-providers.ts`,
  `branch-worktree-recovery-tracker.ts`, `retention-stop-tracker.ts`) keep
  `run-qwen-serve.ts`, `server.ts`, and `session-control-plane.ts` under their
  ratchet ceilings.

### Interoperability With Upstream Lifecycle Work

Later main added per-workspace capacity eviction and a remote OpenAI log /
empty-project / debug-log housekeeping controller, plus a private idle-TTL
reaper in that controller. The two mechanisms must remain separate:

- Capacity eviction retains the upstream admission, reservation, min-idle,
  and in-flight-work guards. Its on-demand callbacks are not background boot
  timers. The idle-TTL reaper additionally uses `hasLocalIdleEvictionBlocker`
  and `entryIsAutoCloseCandidate`, so pending permission interactions,
  in-flight prompts, running background tasks, attachment work and prompt-settle
  grace cannot be bypassed merely because an entry looks old.
- `createSessionIdleControls` forwards an optional existing
  `sharedSessionReaper` into `createIdleSessionReaper`. That factory now reuses
  the same TTL scan for either the host-shared participant or the original
  private controller. There is no second duplicate scan in the daemon path.
  No participant is activated for an empty session map. Once a workspace has
  an active session, its controller enters the shared timer; an empty bridge
  exits that timer without activating another workspace. Removing the last
  active participant stops the timer, and a later new session may start it
  again. Each bridge remains independently unregistered on shutdown.
- Direct shared-API integrations reject non-finite and out-of-range positive
  intervals while retaining the `<= 0` disable sentinel. Rescaling preserves
  each participant's elapsed wait. The private fallback also treats `stop()`
  as terminal, so late close/channel cleanup after bridge teardown cannot
  re-create an `unref()` interval.
- The non-injected/default factory retains its private `.start()` lifecycle,
  including direct-sweep semantics and `unref()`, with an idempotency guard so
  its synchronization cannot create duplicate private timers. Only an explicit
  host-shared instance switches to the idle-activated shared registry.
- A single `attachServeDaemonHousekeeping` call schedules cleanup for the whole
  daemon. Its first-pass delay calculation receives the already-captured
  `initialGlobalLayersSnapshot` to avoid re-reading the same global layers for
  every initial workspace just to select marker paths. Per-workspace files and
  trust boundaries remain independent. `runDaemonHousekeepingPass` does not
  receive or forward that snapshot, so every global and workspace settings
  read for retention cleanup stays a live read. No snapshot-based early-return
  shortcuts are introduced into destructive sweeps.

The permanent witnesses cover both idle-clock behavior and this boundary:
default start is idempotent, injected controllers do not create timers until
the first session exists, timer activation follows a session becoming active,
and stopped controllers cannot re-arm. Removing shared input restores the old
per-workspace eager-timer failure. Removing the startup snapshot restores the
per-workspace global-settings read regression. The housekeeping test also
checks that initial delay calls receive the snapshot, while the subsequent
cleanup calls do not.

## Validation & A/B Benchmark Plan

1. **Unit & integration tests:**
   - `fast-path-settings.test.ts`: snapshot reuse parity and read-count proof.
   - `settings.global-layers-snapshot.test.ts`:
     `readGlobalSettingsLayersSnapshot()` parity, mutation isolation, error
     forwarding, migration/redirect carry-through, and default hot-read
     invariance.
   - `shared-session-reaper.test.ts`: zero timers/logs when idle, single shared
     timer across active bridges, auto-stop when idle, exception isolation,
     survivor preservation on unregister, and standalone on-demand parity.
   - `worktree-retention-scheduler.test.ts`: startup delay defers both initial
     cycle and recurring interval; manual trigger and `initialDelayMs: 0`
     registration bypass backoff immediately; `stop()` cancels cleanly and
     resyncs sibling timers; trailing re-arm for staggered deadlines.
   - `branch-worktree-recovery-tracker.test.ts` +
     `branch-worktree-recovery-consumers.test.ts` +
     `session-worktree-restore.test.ts`: deferred background execution,
     concurrent barrier blocking & lazy start, generation-close cancellation,
     restore busy decision after drain, and `drainAll`/`drainWorkspace`
     settlement.
   - `lazy-workspace-providers.test.ts`: zero eager instantiation, no-op
     dispose/invalidate when untouched, lazy instantiation and result
     forwarding on first read.
   - `multi-workspace-startup-perf.test.ts` + `run-qwen-serve.test.ts`:
     multi-workspace boot read counts (with and without `serve.channels`), zero
     reaper startup spam, default 30 s retention backoff threading, and
     non-blocking `runtimeReady` with concurrent barrier waiting and
     per-generation disposal draining.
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

Historical measurements on Linux x86_64 against merge-base `c1fe73cca83a`,
with historical executable head `fa8d175fc3eb`, using compiled bundles
(`npm run build && npm run bundle`) in an isolated temporary `HOME` with
default `qwen serve` CLI startup, comparing 1 vs 23 persisted git workspaces
(each with `.qwen/settings.json`, `.gitignore`, `worktree.maxRetained: 15`,
and folder trust enabled). Timing rows report the median of 5 interleaved
rounds (alternating base/after order after 1 discarded warmup per arm).

**What reuse actually skips.** This paragraph is about the `loadSettings()`
reuse path (`LoadSettingsOptions.globalLayersSnapshot`). Only the settings
_files_ are hoisted: the reuse branch still calls `getHomeEnvFallbackVars()`
live, so both home `.env` files are re-read and parsed once per workspace, and
the captured global `errors` array is copied per call. The live `.env` read is
deliberate — the resolver consults `customEnv` before `process.env`, so freezing
it would let a stale value win for the rest of the boot pass. The O(1) claim is
therefore about the three global _settings files_, not about every global input.

The serve **fast-path** scan is a separate reuse path with a different lifetime:
`readServeFastPathGlobalScopesSnapshot()` captures the home `.env` fallback once
and `loadServeFastPathSettings()` reuses it for every workspace in that boot
pass, with no stat validation. That freeze is bounded to boot — the snapshot is
a local of one `runQwenServe` call, used only for the boot settings summary and
the startup channel scan. Activating a workspace _after_ boot deliberately
calls `loadServeFastPathSettings(cwd)` without the snapshot, so a file edited
since boot is read fresh. The measured `.env` counts below are whole-process
totals and include both paths.

**Counter definition.** `qwen serve` re-execs itself with the same argv, so the
daemon's work spans a process tree. The measurement harness is a **local rig,
not a committed script**: its `--import` hook wraps
`readFileSync` / `openSync` / `createReadStream` / `promises.readFile` /
`promises.open` (and `syncBuiltinESMExports()` so the bundled ESM namespace
bindings see the wrappers) and writes one counter file per pid; the rig sums
them across the tree. CPU is the summed `utime+stime` of the same tree. The
permanent in-repo guard is the in-process read-count budget in
`multi-workspace-startup-perf.test.ts`, which counts `readFileSync` calls inside
one `runQwenServe` process rather than across a re-exec tree.

The fixture materializes **all three global scopes** — the fixture points
`QWEN_CODE_SYSTEM_SETTINGS_PATH` and `QWEN_CODE_SYSTEM_DEFAULTS_PATH` at real
files — and both home `.env` paths, so the counter classifies each read by its
exact path rather than by a `settings.json` basename bucketed on
"under `HOME/.qwen`". That earlier, narrower counter never counted
`system-defaults.json` at all and would have bucketed a system settings file
outside `HOME/.qwen` as workspace, so it certified only one of the three global
scopes. Every deterministic counter below was **identical in all 5 rounds**.

| Metric                                                            | 1 Workspace (Base → After) | 23 Workspaces (Base → After) | 23-Workspace Delta                                                                    |
| ----------------------------------------------------------------- | -------------------------- | ---------------------------- | ------------------------------------------------------------------------------------- |
| Global user `settings.json` reads                                 | 37 → 33                    | 257 → 34                     | **-86.8%** (-223)                                                                     |
| Global system `settings.json` reads                               | 37 → 33                    | 257 → 34                     | **-86.8%** (-223)                                                                     |
| Global `system-defaults.json` reads                               | 37 → 33                    | 257 → 34                     | **-86.8%** (-223)                                                                     |
| All three global scopes combined                                  | 111 → 99                   | 771 → 102                    | **-86.8%** (-669; O(1) means bounded across N, not that 99 and 102 must be identical) |
| Workspace `.qwen/settings.json` reads                             | 14 → 10                    | 168 → 98                     | **-41.7%** (-70)                                                                      |
| All settings files combined                                       | 125 → 109                  | 939 → 200                    | **-78.7%** (-739)                                                                     |
| Home `.env` reads (both paths)                                    | 40 → 42                    | 260 → 176                    | -32.3% (-84) — **still scales with N**, see below                                     |
| `.gitignore` reads                                                | 2 → 0                      | 24 → 0                       | **-100%**                                                                             |
| Startup `session reaper started` log lines                        | 1 → 0                      | 23 → 0                       | **-100%**                                                                             |
| Worktree retention scope sweeps (first 5s)                        | 1 → 0                      | 1 (all 23 repos) → 0         | **-100%**                                                                             |
| `git` subprocess spawns (first 5s)                                | 2 → 1                      | 24 → 1                       | **-95.8%** (-23)                                                                      |
| Post-ready CPU increment after 3s stabilization, measured over 5s | 100 ms → 90 ms             | 100 ms → 100 ms              | -10 ms / 0 ms (no saving claimed)                                                     |
| `processToListenMs` (5-round median)                              | 470 ms → 467 ms            | 486 ms → 447 ms              | -39 ms (within host variance)                                                         |
| `runQwenServeToListenMs` (5-round median)                         | 76 ms → 97 ms              | 96 ms → 103 ms               | +7 ms (within host variance)                                                          |
| `listenToReadyMs` (5-round median)                                | 1413 ms → 1524 ms          | 1686 ms → 1417 ms            | -269 ms (within host variance)                                                        |
| Total start → ready (5-round median)                              | 2019 ms → 1998 ms          | 2210 ms → 1871 ms            | -339 ms (within host variance)                                                        |
| Process-tree CPU at ready (5-round median)                        | 5130 ms → 5100 ms          | 5760 ms → 5050 ms            | -710 ms (within host variance)                                                        |

**Measurement caveats.** On a shared host with warm OS page cache and small
local JSON files, cold Node/V8 startup wall-clock variance dominates the timing
rows (raw samples, not the cells' medians in this table), so the
timing rows are **not a speed claim** and this branch is not claimed to boot
faster. The load-bearing result is the deterministic counters: reads of **all three
global settings files** are bounded by a constant across the measured startup
phases (`257 → 34`). The small difference from N=1's 33 does not require an
identical integer, and is not a promise about every later fresh-read phase;
total settings reads `939 → 200`, idle session
reapers `23 → 0`, `.gitignore` reads before the first FS request `24 → 0`, and
retention sweeps `1 → 0` and `git` spawns `24 → 1` **in the measured 5s
window**. The 30s figure is the configured backoff
(`DEFAULT_WORKTREE_RETENTION_STARTUP_DELAY_MS`), witnessed separately by the
bundle probe below, not by these 5s counters. From scheduler registration
log to first candidate log, the two startup repositories took 30.063 s and
33.169 s, versus 65 ms for the dynamic addition. These are observations of
this fixture, not guaranteed completion times.

**What is NOT O(1).** Workspace settings and later request/MCP-status fresh
reads are outside the bounded startup-counter claim. Deferred recovery and
provider work still occurs after readiness. The home `.env` fallback is
re-read live on every reused
`loadSettings()` load, so its reads still scale: 42 at N=1 versus 176 at N=23
(base 40 and 260). The percentage describes only that older comparison's N=23
observation; it is not a guarantee of monotone savings at every input size or
later baseline. The aggregate per-PID counter does not attribute the extra two
`.env` reads at N=1 to a distinct additional cache consumer. They are an
explicit boundary on the claim, not proof of a constant-time fallback or a
uniform improvement for all global inputs. The change removes roughly a third
of those reads in that comparison, not all of them. Freezing
the fallback into the snapshot would make it O(1) but is deliberately not
done — see the reuse-scope note above.

**Withdrawn claim.** An earlier revision of this document reported a -75.0%
post-boot 5s CPU reduction (`320 ms → 80 ms`). That number is **not reproduced**
by the measurement above and has been withdrawn. With the tree-wide counter and
a 3s stabilization window after readiness, post-ready CPU on the current run is
10 ms lower at N=1 (`100 ms → 90 ms`) and at parity at N=23 (`100 ms → 100 ms`);
runs at the previous merge-base showed parity at both sizes, and on a more
loaded host one case was _higher_ at N=1 (`80 ms → 360 ms`). The sign of these
rows has now flipped in both directions across merge-bases while every
deterministic counter stayed identical. This is the expected
consequence of the design, not a regression to hide: background branch-worktree
recovery and lazy provider activation move work to _after_ readiness instead of
eliminating it, so a post-ready window can legitimately show more CPU than the
baseline that did the same work before readiness.

### Real-Environment Bundle E2E Verification

Verified directly against the compiled `dist/cli.js` bundle in isolated
temporary `HOME` / `QWEN_HOME` environments (zero mocks):

1. **23-workspace boot + lazy secondary providers:** 23 persisted git
   workspaces booted with 0 session reaper startup logs and 0 early retention
   sweeps; all 23 registrations were active, and requesting
   `/workspaces/<id>/runtime/skills` and `/workspaces/<id>/providers` on
   secondary workspace #15 activated its lazy providers and returned HTTP 200.
2. **Dynamic `POST /workspaces` per-registration backoff isolation:** Two
   startup workspaces (`maxRetained: 1`, 2 real git worktrees each) stayed
   untouched during the 30s startup backoff. Dynamically adding a third repo
   via `POST /workspaces` (HTTP 201) ran a retention sweep immediately and
   **only for that new registration** — the daemon logged
   `retention candidates workspace=<dynamic>` and no sweep line for either
   startup repo, whose worktrees all remained intact. The probe deliberately
   does not assert the eviction count: the planted checkouts were preserved by
   an upstream ownership gate (`session archive location is not unique`), so
   the cap itself is witnessed by the `worktree-retention*.test.ts` suites
   instead of by this probe.
3. **Background crash-recovery of branch-worktree journal:** A pre-planted
   stale crashed branch-worktree preparation journal and orphan git worktree in
   the primary repo were automatically cleaned up in the background after
   daemon readiness.

### Mutation Verification

Every load-bearing predicate was witnessed by deleting or neutralising it and
re-running its own suite, restoring the file byte-exactly (sha256-checked)
after each run. The initial baseline matrix was **11/14 killed**. After the three witnesses below, the completed matrix was **14/14 killed**: snapshot reuse ignored,
home `.env` fallback frozen, trust seed not recomputed, each of the three
channel/boot snapshot spreads dropped, shared reaper ignored, idle participant
not evicted on tick, retention backoff ignored, manual trigger keeping the
backoff, restore barrier removed, branch-route generation re-check removed,
eager `.gitignore` load, and eager daemon-status provider construction.

Three of those mutants initially **survived**, and each was a real coverage gap
rather than an equivalent mutant; all three were closed with new witnesses
before the matrix was re-run:

- The trust-check seed recomputation had no witness, because the existing trust
  test used only literal values, so the captured and recomputed seeds were
  identical. A post-capture home `.env` edit now makes them differ.
- The boot read-count assertion was a _difference_ between the 1-workspace and
  6-workspace arms. Dropping the snapshot at a single boot-time call site adds
  one read to both arms and leaves the difference untouched, so the mutant slid
  through. An absolute boot budget now pins it.
- The shared reaper's tick-side eviction was masked by `notifyIdle`, which
  already removes the participant on every path the tests exercised. A
  participant that goes idle **without** any notify call now pins the tick.

**Follow-up round (restore decision ordering and convergence fixes).**
The follow-up matrix caught **22/22 mutants** across the initial run and
focused reruns. Seven cases came from the previous round. The added follow-up
cases cover: draining recovery before reading restore busy state, lazy wrappers
returning the inner result, the reaper tick
continuing past a throwing participant, unregister keeping the shared timer
alive for a survivor, `stop()` resyncing the backoff timer, the backoff
callback's trailing re-arm, occupancy querying the runtime's own workspace,
reuse re-reading the home `.env` fallback, reuse cloning `originalSettings`, the
collaboration reader reusing its cached global capture, the secondary
daemon-status call site staying lazy, the hosted profile skipping local
recovery, the primary barrier assignment, and reuse re-applying theme
normalization.

The originally deferred per-generation disposal case removes the drain. The
final global drain masked this omission in the original shutdown test. The
test now holds recovery open and checks that disposal drains the scheduled
workspace with the identical generation guard before global shutdown cleanup.

One added mutant initially survived for an instrument reason rather than a
coverage reason: the barrier-wiring arm asserted "not settled after 50 ms", and
on a loaded host an _unbarriered_ request also outlasted that window, so the
assertion passed vacuously. The arm now counts barrier entries through a wrapped
tracker and waits for the route to actually reach the barrier; dropping the
assignment leaves the count at zero and times out the wait.

### Historical Main-Merge Checkpoint

At executable head `fa8d175fc3eb` (merge-base `c1fe73cca83a`):

- Full build, bundle, typecheck and pre-commit checks passed.
- Separate CLI regression runs passed 2294/2294 tests across 13 files, 37/37 across 3 files, and 905/905 across 15 settings/filesystem compatibility files. Some compatibility files intentionally overlap the targeted run; these are separate run totals, not a deduplicated test count. The shared reaper passed 8/8 tests.
- The five collaboration-pass mutants were all killed, with byte-exact source restoration and a clean git diff afterward.
- The four counter-grid cells each completed five runs with every expected workspace registered, live FS/git counters, and identical deterministic counters across repetitions. Zero-mock bundled-daemon probes passed 14/14 checks.
- A real 23-workspace `packages/cli/dist` capabilities probe reduced global settings stat calls and home realpath calls from 46 to 2 while retaining 46 workspace stat calls. A global settings edit was visible on the immediately following request through 23 enabled workspaces and a changed ETag.

### Follow-up CI and Lifecycle Verification

At executable head `e42f3a8e39bf2fd631abbf2d662dc8ca9b3d2f2c` (the same exact `c1fe73cca83a` A/B base):

- The live process-environment guard caught the pass factory reading the collaboration override twice instead of once per server instance. Construction now reads that process-scoped override once and shares it between the direct predicate and the pass factory; ordinary workspace settings remain hot-read. The focused environment and capabilities suites, then the complete 31-file CLI regression run, passed **3231/3231** tests. Shared-reaper tests passed **10/10** and tracker tests **11/11** (the tracker file is also part of the 31 files).
- New witnesses cover shared-timer interval rescaling, local interval shutdown before and after a reap, reactivation after tick eviction, invocation of the supplied generation assertion, and forwarding of the resolved worktree root into both service construction and recovery. The design now describes the actual barrier callback rather than a nonexistent `waitForSettled()` method.
- After correcting a filter that had skipped every case, all **7/7** directed production variants were killed by their target assertions. Only a real target-case assertion counts as a kill, and each source file was restored and checked by its original SHA-256.
- Five-run A/B grids remained deterministic: the three global settings layers totaled **771→102** at N=23, all settings files **939→200**, and home `.env` **260→176** (not O(1)). A real zero-mock 23-workspace, configuration-driven capabilities run reduced global setting stats and home realpaths **46→2**, retained **46** workspace stats, and observed the next request enable all 23 workspaces with a changed ETag. With no workspace opt-in, the explicit environment override independently enabled all 23 trusted workspaces. All **14/14** zero-mock daemon scenarios passed (startup backoff **30.029 s / 33.109 s**, dynamic registration **44.7 ms**).
- The one observed CI-only bun+ink dialog-layout failure was not reproduced locally with Bun 1.4.4: exact base passed **3/3**, head passed **4/4**. No unrelated UI code or assertions were weakened; this is a recorded reproduction boundary, not a claim that CI has gone green.
- The preflight metadata failure is inherited independently of this PR. Exact main base run `49011588846`, job `150759876608`, has the same repeated literal-call assertion as the PR's shard and its retry. Neither the base assertion nor its history is hidden or weakened here. The old broker-review blocker is covered by upstream #20056 and a fresh **10/10** execution of its gate in this head.

### Recovery ownership and drain invariants

- A live bridge session protects a worktree even when it is not the journal's target session. Compare both its current `effectiveCwd` and the journal's `worktreePath` by resolving and canonically reading each existing path, then applying `isWithinRoot`; a lexical match is insufficient for symlink aliases. An `ENOENT` candidate is already absent and must reach the existing downstream Git-registration check and terminal journal/branch cleanup, not be held forever by an unrelated live session. Session-path failures and all other canonicalization failures remain conservatively occupied.
- The recovery pass reasserts its generation before and after its dynamic imports and again after session-service construction; restore separately reasserts its generation at entry and inside its mutation transaction, including when the optional recovery barrier is absent. `POST /session` with a worktree validates the raw slug before awaiting recovery, while preserving the existing trust and Git preconditions. Primary `POST /session/:id/cd` also awaits the existing recovery barrier and reasserts its generation before relocating the live bridge session, so it cannot land a session inside a worktree whose in-flight cleanup has already passed the occupancy check.
- Draining waits for already-running recovery promises, including entries whose running callback observes an aborted state. Lifecycle cancellation and drain are separate obligations: tests observe that the real worktree, branch, and journal survive until the recovery gate is released, rather than merely observing promise counts.
- A primary runtime constructed after daemon startup has settled uses the shared recovery tracker and starts its pending recovery after the runtime is ready. It must not receive an isolated tracker or leave deferred recovery unstarted.

### Head-scoped verification at `2f471f9eebe52b939da282213b83df616eec2585`

This is the exact production head after merging main at base `5352cf29c1a93bff44a16b9ff7b4467cec478a18` (#20846 settings-loader move). The PR's `environment`/`settings` changes were carried to `packages/settings/src/config/` with the CLI paths kept as pure re-exports; recovery barriers were preserved in `session.ts` and ported to the extracted `session/worktree-ownership-routes.ts` handlers (reset and restore). At this head full build, all-workspace typecheck and bundle exited 0 (`dist/cli.js` SHA-256 `8e00cfad1f1f66d37ba2a0aab0d59b6879f12c028489b59962d177783af19484`); ACP 4 files **99/99**, CLI 18 files **2603/2603**, `process-env-guard.test.ts` **3/3**; changed-file Prettier and ESLint had 0 errors; `check-serve-boundary.mjs` passed; size gates were production 23 green/1 advisory/0 red and test-size 19 green/3 advisory/0 red. Real isolated bundle verification passed settings **8/8** and daemon **14/14** (dynamic workspace candidate at 345 ms, startup candidate at 29.638 s, stale journal/orphan cleanup, HEAD unchanged). Two consecutive audit passes (merge resolution, settings migration, barrier porting, old-path imports) found no remaining PR defect. The only later commit is documentary; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `68ffda1f398229df45dd9d67ef1e8ce5ce3dcbc5`

This is the production head after merging main at `ad44566a9327c00d67dfcabe38f85a98baaa6344` and then `8c7e1097e5f74e03475af651bb05c1ddb87a3bcf`. Upstream changes that overlapped this PR's files were integrated without altering its recovery barriers or shared-reaper wiring. At this head full build, all-workspace typecheck and bundle exited 0 (`dist/cli.js` SHA-256 `069663be2c9da9576970ad4762e41cfea1fdac4dae2d3fadc96900287bf37a51`); ACP 4 files **99/99**, CLI 18 files **2603/2603**, `process-env-guard.test.ts` **3/3** under the CI 60-second test ceiling (the local 15-second default timed out only the repository scan without any assertion mismatch); changed-file Prettier and ESLint had 0 errors; `check-serve-boundary.mjs` and `git diff --check` passed; size gates were production 23 green/1 advisory/0 red and test-size 19 green/3 advisory/0 red. Real isolated bundle verification passed settings **8/8** and daemon **14/14** (dynamic workspace candidate at 358 ms, startup candidates at 29.490 s and 29.691 s, stale journal/orphan cleanup, HEAD unchanged). Two audit passes (undirected production diff/merge review and adversarial edge-case review) found only one stale documentation wording about the generation-reassertion points, corrected in the documentary follow-up; no remaining PR defect was found. The repository-wide net test growth gate remains the only known failing check: +6,206 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. The later commit is documentary only; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `5341d05a0d0d37acf95ce40c78932b6824d9815a`

This is the production head after merging main `775bbd39b7e79eb2fd2211e9989c376f03565f6d` (#20815 recap cache). Upstream's changes to `session-control-plane.ts`, `session.ts`, and `server.test.ts` were integrated without altering this PR's recovery barriers, shared-reaper wiring, or settings snapshot behavior. At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `6e2c11e887f1364c221b4261713c01fbcb5704c96fecebe3fd93fa4f7fdff9fb`); ACP 4 files **99/99**; CLI 18 files **2603/2603** (a first concurrent matrix run hit one host-load timeout in the load-bound 1,027-request `server.test.ts` case; it passed 1/1 in isolation and the full matrix passed cleanly on rerun); `process-env-guard.test.ts` **3/3** under the CI 60-second ceiling; changed-file Prettier and ESLint had 0 errors; `check-serve-boundary.mjs` and `git diff --check` passed; size gates were production 23 green/1 advisory/0 red and test-size 19 green/3 advisory/0 red. Real isolated bundle verification passed settings **8/8** and daemon **14/14** (dynamic workspace candidate at 465 ms, startup candidates at 29.004 s each, stale journal/orphan cleanup, HEAD unchanged). Two audit passes (merge-overlap/static sweep and adversarial edge-case review of the automated review notes) found no remaining PR defect; the four deferred automated-review notes are test-strength suggestions only and remain non-blocking under the convergence posture. The repository-wide net test growth gate remains the only known failing check: +6,206 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. The later commit is documentary only; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `87b6b27baa538de19c5931bfad6a37f80b7cceba`

This is the production head after merging main `93a7bbdb77328336d7dd02772a80bf5cc5574a6b` (#20463 transcript compaction, #20938, #20953, #20818). The `daemon-housekeeping.ts` import conflict was resolved keeping both the PR's `GlobalSettingsLayersSnapshot` type and upstream's transcript-compact marker/sweep; the upstream `compact.test.ts` mock path was moved to `@qwen-code/serve/support/utils/stdioHelpers.js` so the serve boundary gate passes. At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `8c1afe0a0fdd7bb804698daab5588d6c045b2027bffb02c2eac1492d233da6a0`); ACP 4 files **99/99**; CLI 18 files **2604/2604**; `compact.test.ts` **10/10**; `process-env-guard.test.ts` **3/3** under the CI 60-second ceiling; changed-file Prettier and ESLint had 0 errors; `check-serve-boundary.mjs` and `git diff --check` passed; size gates were production 23 green/1 advisory/0 red and test-size 19 green/3 advisory/0 red. Real isolated bundle verification passed settings **8/8** and daemon **14/14** (dynamic workspace candidate at 938 ms, startup candidates at 29.463 s each, stale journal/orphan cleanup, HEAD unchanged). Two audit passes (merge-conflict/boundary-mock repair and adversarial edge-case review) found the upstream boundary-mock issue and no remaining PR defect. The repository-wide net test growth gate remains the only known failing check: +6,206 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. The later commit is documentary only; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `5629e3f49b30f5bbf2b6a80feca034786ed64822`

This is the production head after merging main `cfefb38835317442794e95662f4d0d17f7a02770` (#20949 sub-session model-inheritance guards). The merge had no file overlap or conflict, and the later `780cfdc51740` main commit is also merge-clean with no overlap against this head. At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `cd9f8b1e0153e149f3439b77f90c94ea713b26eea6065aa7a737e033a0c0ea4f`); ACP 4 files **99/99**; CLI 18 files **2604/2604**; `compact.test.ts` **10/10**; `process-env-guard.test.ts` **3/3** under the CI 60-second ceiling; changed-file ESLint and Prettier had 0 errors; boundary/diff checks passed. Real isolated bundle verification passed settings **8/8** and daemon **14/14** (dynamic workspace candidate at 242 ms, startup candidates at 29.929 s each, stale journal/orphan cleanup, HEAD unchanged). Two audit passes (merge/boundary verification and adversarial edge-case review) found no remaining PR defect. The repository-wide net test growth gate remains the only known failing check: +6,206 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. The later commit is documentary only; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `6881c540ee2e354d0ccafad6e9c8046d5b0ff25d`

This is the production head after merging main `7ee86c378e309f78e7def7150e7fa5ecc25bdab5` (including #20805 and #20970, whose relocated-stdio-helpers mock matches this branch and removes that test edit from the PR diff) and applying the fix for the sandboxed-verification report's P3 startup-retention finding. The scheduler now keeps a one-shot `startupSweptRegs` guard so a workspace swept at its own startup deadline is not re-included in a later deadline's coalesced cycle; recurring-interval ticks and manual triggers clear the guard, and the new staggered-deadline regression test exercises an in-flight cycle plus a 1 ms-later deadline. The earlier two-delay re-arm tests now assert each workspace sweeps once before the recurring interval. At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `86f47529b1eaf95ca8a7075c5ca3011dab14d2294681d78260c72e9ab1315ace`); ACP 4 files **99/99**; CLI 18 files **2605/2605**; `process-env-guard.test.ts` **3/3** under the CI 60-second ceiling; changed-file ESLint/Prettier had 0 errors; boundary/diff checks passed; size gates were production 24 included (23 green, 1 advisory, 0 red) and test 22 included (19 green, 3 advisory, 0 red). Real isolated bundle verification passed settings **8/8** and 23-workspace daemon **15/15**, adding B5: exactly **23** startup candidate sweeps total, `duplicates=[]` (dynamic candidate 483 ms; startup candidates 29.595 s each; stale journal/orphan cleanup; HEAD unchanged). Two audit passes (merge/fix audit and adversarial coalesced-cycle/manual-trigger/recurring-interval review) found no remaining PR defect; the verification report's four mutation coverage gaps are test-only suggestions deferred under the convergence posture, and its carried non-blocking findings remain disclosed. The repository-wide net test growth gate is the only known failing check: +6,282 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. The later commit is documentary only; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `b0f06e290cb042f853acab7a657fa05604966b5c`

This is the production head after merging main `1cd97e9955dc22ad4a08669775e7155373f256ca` (#20973). The fresh sandboxed verification on `0cd79952` passed **merge-ready** (531/531 assertions, 0 failed; real-daemon hold33 measured exactly 23 candidate sweeps for 23 workspaces, vs base 46) and reported only non-blocking coverage/cleanup observations. The new manual-trigger-after-startup coverage gap (N4) is now pinned by `lets a manual trigger sweep again after a completed startup backoff` in the scheduler suite; N5/N6 remain defensive cleanup, and the carried M4/M16 test-strength suggestions remain deferred under the convergence posture. At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `b1f78dd86ac37d0d6f73b6feb432262f1ab48714872112cbc9a549793c2d79a4`); ACP 4 files **99/99**; CLI 18 files **2606/2606**; `process-env-guard.test.ts` **3/3** under the CI 60-second ceiling; changed-file ESLint/Prettier had 0 errors; boundary/diff checks passed; size gates were production 24 included (23 green, 1 advisory, 0 red) and test 22 included (19 green, 3 advisory, 0 red). Real isolated bundle verification passed settings **8/8** and 23-workspace daemon **15/15** with B5 exactly **23** startup candidate sweeps and `duplicates=[]` (dynamic candidate 385 ms; startup candidates 29.515 s each; stale journal/orphan cleanup; HEAD unchanged). Two audit passes (merge/static sweep and adversarial trigger/stagger/recurring-interval review) found no remaining PR defect. The repository-wide net test growth gate is the only known failing check: +6,324 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. The later commit is documentary only; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `e9c591967b998d7696575943d00ce341db710c9b`

This is the production head after merging main `01d1c421ebfafca8389712adb581993db595e5f4` (#20958, #20773, #20951, #20715, #20968, #20959). The merge cleanly combined four text-overlap files (`session-control-plane.ts`, `session.ts`, `run-qwen-serve.ts`, `server.ts`); all recovery barriers and shared-reaper wiring remain intact. The later main commits through `a74776e471e9` are merge-clean with no overlap against this head. At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `83736e940980e42a16af7f29c6e0269ed9c1cdc882002bf9c3557b02212dd134`); ACP 4 files **99/99**; CLI 18 files **2606/2606**; `process-env-guard.test.ts` **3/3** under the CI 60-second ceiling; changed-file ESLint/Prettier had 0 errors; boundary/diff checks passed; size gates were production 24 included (23 green, 1 advisory, 0 red) and test 22 included (19 green, 3 advisory, 0 red). Real isolated bundle verification passed settings **8/8** and 23-workspace daemon **15/15** with B5 exactly **23** startup candidate sweeps and `duplicates=[]` (dynamic candidate 347 ms; startup candidates 29.635 s each; stale journal/orphan cleanup; HEAD unchanged). Two audit passes (merge/overlap audit and adversarial barrier/reaper/retention review) found no remaining PR defect. The repository-wide net test growth gate is the only known failing check: +6,324 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. The later commit is documentary only; CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `c74e9345744249b486584d2895bda08617b4450f`

This is the production head after merging main `a970e3191a13e49202e184fc84657ed1f9b7bcb5` (including the `server.test.ts` split into domain suites, live voice/daemon-cleanup boot settings reads, and serve module moves) plus test-only follow-up `1567eee1ab35`. Conflicts in `routes/session.ts` kept the recovery barrier and generation assertion before the new `Promise.all([getCurrentBranch, getHeadCommit])`; `server.test.ts` took main's split file and the PR's interval-restore-hook test fix was ported to `server.sse-admission.test.ts`. All recovery barriers and shared-reaper wiring remain intact. At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `27355bf65645f643271b51c525ede8bd1e6491d81b590abbe87a506571d79885`); ACP 4 files **99/99**; CLI 18 files **1008/1008**; selected split server suites **577/577** (one host-load timing flake in `server.session-create-cleanup.test.ts` passed in isolation and its full suite passed **31/31**); `process-env-guard.test.ts` **3/3**; changed-file Prettier/ESLint 0 errors; `check-serve-boundary.mjs` and `git diff --check` passed; production size gate 23 green/1 advisory/0 red and test size gate 19 green/3 advisory/0 red. Upstream daemon cleanup adds one constant boot-time `loadSettings` (2 user-settings reads), so the absolute boot budget now allows 12 reads for both 1 and 6 workspaces while the O(N) differential bound remains <=2; the startup perf suite passed **6/6**. Real isolated packaged verification passed settings **5/5** and 3-workspace daemon **9/9** (startup candidates each swept once at 33.761 s with `duplicates=[]`, dynamic delay-0 sweep at 335 ms, stable capabilities ETag, zero session reapers). The prior verify report `7794065194` on `decb37be` completed merge-ready (89/89); the review-timeout comment `7809147933` is procedural. CI on the pushed head is recorded in the PR description; the repository-wide test growth gate remains the expected red requiring maintainer `large-test-approved` (comment 7774067789).

### Head-scoped verification at `2f627a923291f2b933eb1325516964907557a362`

This production head adds two scheduler fixes discovered by the R39 packaged-daemon run: `707e8fea2e3a` restarts the shared recurring interval when elapsed startup deadlines complete so a dynamic delay-0 workspace's earlier 30s interval tick cannot clear the startup guard immediately after backoff sweeps, and `2f627a923291` reuses the cycle eligibility cutoff for the trailing backoff-timer resync so a staggered deadline that ticks between cycle capture and resync is always armed instead of waiting for the next recurring sweep. Two regression tests pin both paths (the scheduler suite is **27/27**). At this head full build, all-workspace typecheck, and bundle exited 0 (`dist/cli.js` SHA-256 `4e27d6ec4984122453f26cd73c46658274def86c986bea3d5c764e9656c6d158`); ACP 4 files **99/99**; CLI 18 files **2608/2608**; `process-env-guard.test.ts` **3/3** under the CI ceiling without coverage; changed-file Prettier and ESLint had 0 errors; `check-serve-boundary.mjs` and `git diff --check` passed; the production size gate was 23 green/1 advisory/0 red and the test size gate 19 green/3 advisory/0 red. Real isolated bundle verification passed the settings snapshot probe **5/5** and the packaged 3-workspace daemon probe **9/9** on three consecutive runs (`duplicates=[]`, exactly 3 startup candidate sweeps at ~32s, dynamic delay-0 sweep immediate, zero session reapers). The first verify run found the duplicate/missed startup sweeps; after both fixes the repeated runs were clean. Two audit passes (static diff/boundary sweep and adversarial startup-deadline/interval-tick review) found no remaining PR defect. The repository-wide net test growth gate remains the only known failing check: +6,460 net test lines exceeds 4,000 and requires the maintainer-only `large-test-approved` label requested in PR comment 7774067789; checks gated by it are skipped downstream. CI on the pushed head is recorded in the PR description.

### Head-scoped verification at `f7af636b86a8a16b76176eec4bf9db54000598de`

This later verification supersedes the older-head snapshots below without relabelling their measurements. At exact base `2b4c3bed86b65f1c7af82bef6d38ca1a7e94992d`, full build, all-workspace typecheck and bundle passed. The CLI matrix was **20 files, 2477 tests**, ACP **10 files, 152 tests**. Five new production mutations were genuinely reached, killed by assertions, paired with positive controls, and followed by byte-for-byte restoration. Real daemon scenarios passed **14/14**; a held recovery journal blocked one HTTP request, whose release created a real worktree and ACP child and cleaned all 35 older journals/checkouts with daemon exit 0. Five actual A/B repetitions per grid are recorded in the public R20 comment, including the explicit non-O(1) home-`.env` and workspace-settings boundaries. The trusted serialized fingerprint is used as a value rather than statted as a filename, and real-FS drain tests preserve worktree, branch and journal before guard closure. None of these figures is a speed-up or native macOS/Windows claim.

### Synchronized-Merge Verification at `f8aa4f0a9a1e` (historical snapshot)

This is a head-scoped historical result, not the current head's CI verdict.
Later measurements below belong to their own named base/head revisions.

For the synchronized tree containing upstream idle eviction, capacity admission,
housekeeping, and the latest module-graph slimming, exact executable head
`f8aa4f0a9a1e` is compared with its actual merge-base `68d0b1e9109a`. The
clean before arm stays untouched, and both arms are rebuilt and bundled.
Five alternating samples per workspace count are required to have
complete registrations and identical deterministic counters.

The measured counter deltas now include a direct lifecycle interoperability
witness, not just the older startup-scope comparison:

| Counter                                                  | N=1: before → after | N=23: before → after |
| -------------------------------------------------------- | ------------------: | -------------------: |
| Each of user, system, and system-defaults settings reads |             39 → 33 |             303 → 34 |
| Sum across those three global layers                     |            117 → 99 |            909 → 102 |
| Workspace-settings read counter (explicitly not O(1))    |             15 → 11 |            191 → 121 |
| Three global layers plus the workspace-settings counter  |           132 → 110 |           1100 → 223 |
| `session reaper started` lines                           |               1 → 0 |               23 → 0 |
| `.gitignore` reads during startup                        |               2 → 0 |               24 → 0 |
| Git spawns in the first 5 seconds                        |               2 → 1 |               24 → 1 |
| Home `.env` fallback reads (explicitly not O(1))         |             42 → 44 |            306 → 222 |

The startup-delay marker argument is `initialGlobalLayersSnapshot`; it is not a
sticky settings cache. A fresh global configuration edit appears in the next
capability request with all 23 workspaces enabled and a changed ETag, while
`wsStatCount` remains 46 on both arms. Real bundled baseline/head capabilities
measurements separately record the global user's stat path: **46 → 2**, with
**46 → 2** home realpath calls and **46 → 46** workspace stat calls.

For the ACP/CLI lifecycle, the same merged tree retains capacity admission and
the pending-work guards. A genuine bridge with two local prompts waiting on a
child response holds 2 pending prompts and the session through 2,000 ms of TTL
ticks; it then releases and drains normally. No stale journal is restored on
startup: an orphan checkout and its owner journal are cleared in the background.
Real process scenarios at `f8aa4f0a9a1e` passed all **14/14** assertions,
covering 23-workspace lazy activation, dynamic-register retention isolation,
and this crash recovery interrupt path. Time-to-first-candidate measurements
for the boot fixtures are taken after the actual registration log (30.039 s /
30.040 s); an explicitly later registered repository swept after 54.1 ms
instead of moving those boot deadlines forward. With every workspace opt-in
absent, the explicitly injected process-wide collaboration override enabled
all 23 trusted workspaces. The base/head capability comparisons were also
executed independently against the same two exact revisions.

Shared participant membership follows actual entry presence, independently of
whether that bridge is stopping. `isStopped()` remains in the actual reaping
predicate, so recovery never deletes work from a bridge that is still stopped.
A real budget-limited runtime-stop witness leaves one session in `incomplete`,
proves the participant becomes live again after runtime stop finishes, and
verifies TTL removal of that leftover session followed by timer shutdown.
Recovery import errors also retain the deepest original cause for diagnosis.
These lifecycle changes preserve the module-slimming branch and do not
reintroduce synchronous recovery into daemon startup.

Local root metadata gates are run in normal CI mode, not watch mode. The one
Node 26 `MODULE_TYPELESS_PACKAGE_JSON` preflight stderr mismatch is an
environment-dependent diagnostics fixture, not a reason to change this PR's
source: the same file, same merge-base, and the same assertion pass 24/24 under
Node 22. That evidence is kept separate from product validation rather than
being silently hidden.

### Audit follow-up: collaboration cache failure isolation

The collaboration settings reader invalidates its shared global-layer snapshot
when that global capture itself fails. A malformed or transiently unreadable
workspace settings file invalidates that workspace's fallback cache, not the
already valid global snapshot shared by its siblings. It returns the last-known
answer (or false) without caching the fallback as a valid answer. Each later
pass still re-stats the global layers; a repaired workspace file is read again,
and a genuine global capture failure is retried rather than frozen into the
cache. Regression coverage includes consecutive malformed workspaces, a
repaired workspace, and a global capture failure followed by recovery. A capture
can instead return a snapshot carrying `errors`, so the normal `loadSettings()`
processing throws without `readGlobalSettingsLayersSnapshot()` throwing
itself. Such a snapshot still reaches the default loader for that attempt, but
is not published to the shared cache: the next call recaptures even when the
stat fingerprint is unchanged, and only a later error-free snapshot is cached.
The focused regression makes operator preflight read the user file once,
injects a one-time EIO into the subsequent global-layer read, verifies the
error actually reaches the snapshot, then observes both recovery on the next
call and a valid cache hit after that.

For heterogeneous intervals supported by the exported reaper API, it records
the current actual timer delay separately from the minimum nominal interval.
When preserving a slower participant's elapsed wait requires a shorter timer,
its first firing restores the proper nominal period rather than leaving the
shorter delay permanently armed for the surviving participant, still with one
timer. The regression keeps that slower participant active past its first reap
and checks the following full interval: the former implementation reaped 60
times where it should reap once, while the repair restores the expected next
cycle. Default daemon wiring still gives every bridge the same reaper interval;
this is neither a claim that the default daemon was already seeing the mixed
period nor evidence about native asynchronous latency or wall-clock speedup.

The trusted-folder stat fingerprint is a complete value containing the real
path and its signature, not another filename to stat. It is included as a
value in the workspace fingerprint; the subsequent operation stats only the
actual workspace settings path. The pass supplies one lazy stat for the
trusted-folder file itself on each pass, and every workspace settings file
still has its own stat. A regression supplies a sentinel signature for the
trusted-folder path and checks that no subsequent stat receives the composed
path-plus-sentinel value, so valid real paths containing `=` are not rejected.

Running-abort during drain likewise has an independent safety role and is not
reduced to testing `generationGuard.closed`. The drain regression has separate
`drainWorkspace` and `drainAll` arms. Each creates a real worktree, branch and
journal through the production Git abstractions, starts recovery while its
session query is held, begins drain before releasing it, and observes that
the destructive callback does not remove those artifacts. The generation
guard stays open, and final resolution alone is not treated as proof that it
is safe to delete. The real-Fs interrogation remains bounded; no native
session-stop timing or unspecified platform semantics are inferred from it.

A scoped before/after comparison used the preceding PR head (`2ff0afa81690`)
versus this repair. The daemon was warmed with 23 valid trusted workspaces;
three workspace settings files were then replaced with directories, preserving
valid stat fingerprints while real EISDIR failures reached the default loader.
A module-load counter witnessed the actual global capture call; it did not
replace the production loader or its file operations. All three measured
phases in each arm had 23 trusted workspaces.

| Measured request window                 | Global captures (before → after) | Global user-settings reads (before → after) |
| --------------------------------------- | -------------------------------: | ------------------------------------------: |
| Requests with three failing workspaces  |                            5 → 0 |                                      10 → 0 |
| After repairing one of those workspaces |                            4 → 0 |                                       8 → 0 |
| After a global user-settings edit       |                            5 → 1 |                                      10 → 2 |

The failed workspaces retain their local fallback semantics; after one repair
and the global edit, the expected enabled count is 21, not the healthy fixture's 23. This is a patch-specific compiled-daemon measurement, not the PR-versus-main
startup A/B and not a wall-clock speedup claim.

## Acceptance Criteria

- Global settings reads during 23-workspace boot drop from `O(3N)` to `O(1)`
  per phase while maintaining identical resolved configuration semantics.
- Idle 23-workspace startup starts `0` session reapers and emits `0`
  `session reaper started` lines.
- No worktree retention sweep runs during the first 30s after default
  production daemon startup unless manually triggered or dynamically added.
- `runtimeReady` resolves without blocking on `recoverBranchWorktreePreparations`,
  while incoming branch/worktree operations still wait for settlement.
- Run every required project check at the identified revision and record its
  result verbatim in both languages and the PR description. Inherited failures
  need an independently reproduced base control; unrun CI jobs and historical
  measurements must never be described as passing at the current head.
