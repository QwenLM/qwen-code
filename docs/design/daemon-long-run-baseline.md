# Daemon Long-Run Stability Baseline (S1–S4)

[English](daemon-long-run-baseline.md) | [简体中文](daemon-long-run-baseline.zh-CN.md)

Status: Implemented (local integration branch; pending release verification)
Date: 2026-12-17

## Problem Statement

Long-running, high-concurrency `qwen serve` daemons (dozens of concurrent
sessions/sub-sessions across 20+ registered workspaces) exhibit four classes of
silent degradation that cause unplanned restarts or host exhaustion within days:

1. **Log self-flooding on non-loopback listener URLs**: When Live Host
   discovery is enabled and the advertised listener URL is not loopback (for
   example `--hostname 0.0.0.0`, under either HTTPS or HTTP),
   `writeLiveDiscoveryFile` rejects non-loopback URLs as a permanent
   configuration error, yet `publishLiveDiscovery` in
   `packages/cli/src/serve/run-qwen-serve.ts` retries every 5 seconds forever
   (~11,000+ identical `WARN` lines per day), drowning out actionable errors.
2. **Large-volume disk blind spot & runaway worktree cloning**:
   `computeByteThresholds` in `packages/cli/src/serve/disk-space-monitor.ts`
   capped byte thresholds at `Math.min(5 GiB, 10%)` / `Math.min(1 GiB, 2%)`. On
   a 2 TB volume, remaining space can drop below 2% (~18–28 GB) while
   `diskSpace.level` still reports `ok`, suppressing both alerts and pressure
   cleanup. Meanwhile, `create_sub_session` with `isolation: "worktree"` could
   still clone multi-GB worktrees at critical disk levels.
3. **Uncovered runtime debris & lack of reclaim visibility**:
   `daemon-housekeeping.ts` did not prune stale dead-PID `daemon-*.json`
   discovery files, expired `updates/npm/*/leases/*.json` files, or aged
   `logs/runs/*` directories, and operators had no read-only endpoint to inspect
   which worktrees, build caches (`node_modules`/`dist`), large transcripts, or
   backups were consuming space.
4. **False-green `/daemon/status` under kernel & RPC pressure**:
   `inotify` watch exhaustion (e.g., 8192 `max_user_watches`), open FD pressure,
   daemon process-tree RSS, and elevated ACP control-plane RPC timeout rates
   were absent from `/daemon/status` `issues[]`.

## Goals and Scope Boundaries

### In Scope (Batch 1: S1–S4)

- **S1**: Stop retrying permanent Live Host discovery configuration errors and
  log once per daemon process while preserving retry behavior for transient I/O
  and `LiveDiscoveryOwnerActiveError`.
- **S2**: Scale disk byte thresholds cleanly for large volumes while keeping
  small-volume ratios intact, and refuse `create_sub_session` with
  `isolation: "worktree"` when `diskSpace.level === 'critical'` (`code:
'disk_space_critical'`).
- **S3**: Add safe, symlink-guarded runtime hygiene sweeps (stale discovery
  files, dead-PID update leases, aged run-log directories) to
  `daemon-housekeeping.ts`, and expose bounded read-only
  `GET /daemon/storage/inventory`.
- **S4**: Add asynchronous host resource-limit monitoring (`fd`, `inotify`,
  `processTree` RSS, `acpControlRpc` timeout rate), wire it into
  `/daemon/status`, `packages/acp-bridge`, `packages/sdk-typescript`, and Web
  Shell `SUMMARY_REDERIVED_ISSUE_CODES`.

### Out of Scope

- Ordinary `POST /session` and non-worktree `create_sub_session` stay advisory
  under critical disk pressure (preserving the operator's ability to open a
  session to reclaim disk space, pinned by
  `server-default-bridge-wiring.disk-admission.test.ts`).
- `DAEMON_CLEANUP_CATEGORIES` remains unchanged (`tool-results`, `updates`,
  `agent-worktrees`) to avoid breaking existing SDK/Web Shell cleanup
  contracts.
- Batch 2 items (proactive ACP child recycling, cgroup/process-group tool
  isolation, turn stall watchdog, `POST /daemon/drain`, systemd/launchd service
  installer) are deferred to follow-up work.

## Proposed Solution & Design Decisions

### S1: Permanent Live Host Discovery Error Short-Circuit

- `packages/cli/src/serve/live/discovery.ts` exports
  `LiveDiscoveryPermanentError` (with `LiveDiscoveryConfigurationError` as a
  compatibility alias) for permanent validation errors (non-loopback HTTP URL,
  invalid record fields/protocol version, oversized record). Reading persisted
  files still wraps errors in `LiveDiscoveryStateError`.
- `packages/cli/src/serve/run-qwen-serve.ts` classifies publish failures through
  `recordLiveDiscoveryPublishFailure`; a permanent error rolls back any partial
  publish, clears `pendingLiveDiscoveryBaseDirs`, cancels the 5-second retry
  loop, and logs a single warning per daemon process.

### S2: Scaled Disk Thresholds & Critical Worktree Guard

- `computeByteThresholds(totalBytes)` in
  `packages/cli/src/serve/disk-space-monitor.ts` keeps small-volume ratios and
  scales larger volumes continuously up to bounded caps (`warnEnter` up to 50
  GiB / `warnExit` 60 GiB; `critEnter` up to 20 GiB / `critExit` 25 GiB):

| Volume Size | `warnEnter` | `warnExit` | `critEnter` | `critExit` |
| ----------- | ----------: | ---------: | ----------: | ---------: |
| 20 GiB      |       2 GiB |    2.4 GiB |     400 MiB |    600 MiB |
| 100 GiB     |       5 GiB |      6 GiB |       2 GiB |      3 GiB |
| 500 GiB     |      25 GiB |     30 GiB |      10 GiB |     15 GiB |
| 2 TiB       |      50 GiB |     60 GiB |      20 GiB |     25 GiB |
| 10 TiB      |      50 GiB |     60 GiB |      20 GiB |     25 GiB |

- `packages/cli/src/serve/create-sub-session.ts` checks optional
  `getDiskSpaceSnapshot` only when `info.isolation === 'worktree'`. When
  `enabled && level === 'critical'`, launch throws `SubSessionLaunchRefusal`
  with `code: 'disk_space_critical'`. The refusal is delivered through the
  sub-session launcher (ACP tool path and local sub-session route); daemon-link
  launches never carry `isolation` and reject remote worktree isolation earlier,
  so daemon-link defines no HTTP status mapping for this code.

### S3: Runtime Hygiene Sweeps & Bounded Storage Inventory

- `packages/cli/src/serve/daemon-runtime-hygiene.ts` implements three
  `AbortSignal`- and `dryRun`-aware sweeps using symlink checks and `fs-safety`
  ancestor validation:
  - `cleanupStaleDaemonDiscoveryFiles`: skips a symlinked `daemonDir`, removes
    `daemon-<port>.json` only when the recorded PID is not current, is dead
    (`ESRCH`; `EPERM` treated as alive), mtime exceeds the grace window, and any
    recorded `pidNamespace` matches this process's namespace.
  - `cleanupStaleUpdateLeases`: validates `updatesDir` roots and ancestors
    against the managed qwen root with `fs-safety`, skipping symlinked
    `updates/npm` or `updates` paths; removes dead-PID
    `updates/npm/*/leases/*.json` without touching `active.json` or `versions/`.
  - `cleanupOldRunLogDirs`: removes aged `logs/runs/*` directories while
    preserving the target of `logs/latest`, skipping symlinks, and protecting
    directories whose `-p<pid>` harness suffix names a live process.
- Wired into `packages/cli/src/serve/daemon-housekeeping.ts` as isolated
  throttled sweeps with markers `.daemon-runtime-hygiene-{discovery,leases,run-logs}`.
- `packages/cli/src/serve/daemon-storage-inventory.ts` and
  `packages/cli/src/serve/routes/daemon-storage-inventory.ts` expose process-global
  `GET /daemon/storage/inventory` (primary listener + runtime credential only,
  `Cache-Control: no-store`, excluded under `hosted-harness`). Walking is
  strictly bounded by `maxDurationMs` (1–60000, default 3000), max entries
  (100,000), and depth (8), while ranked outputs are capped at `topN` (1–100,
  default 10); hitting a scan budget returns partial data with
  `truncated: true`.

### S4: Host Resource-Limit & ACP RPC Timeout Monitoring

- `packages/cli/src/serve/host-resource-limits.ts` runs an asynchronous 30s
  background sampler (1s `/proc` scan budget; user-inotify and process-tree
  scans alternate first position across ticks so neither can starve the other
  deterministically; non-Linux degrades gracefully; transient procfs read
  errors retain the previous reading so active alerts are not prematurely
  cleared):
  - `fd`: open FDs vs. soft limit (warn 75%/65%, critical 90%/80%).
  - `inotify`: daemon and same-UID watches vs. `max_user_watches` (warn
    75%/65%, critical 90%/80%).
  - `processTree`: daemon process-tree RSS vs. total memory capacity (host
    `MemTotal` capped by the tightest valid cgroup v2 `memory.max`, checking the
    process's own `/proc/self/cgroup` path and the root cgroup fallback, or by
    cgroup v1 `memory/memory.limit_in_bytes` when no valid v2 limit exists,
    ignoring the cgroup v1 unlimited sentinel) (warn 70%/65%, critical
    85%/80%).
  - `acpControlRpc`: 60s sliding-window timeout rate over ACP control-plane
    RPCs (`minSamples >= 5`; warn 20%/15%, critical 40%/30%), fed from
    `requestSessionStatus` in `packages/acp-bridge/src/session-status-read-cache.ts`.
- Wired into `health-monitors.ts`, `server.ts`, `run-qwen-serve.ts`,
  `routes/daemon-status.ts`, `daemon-status.ts`, `daemon-status-health.ts`,
  `packages/sdk-typescript`, and Web Shell `DaemonStatusDialog.tsx`
  `SUMMARY_REDERIVED_ISSUE_CODES`.
- Emits structured issues: `daemon_fd_high`, `daemon_fd_critical`,
  `daemon_inotify_high`, `daemon_inotify_critical`,
  `daemon_process_tree_memory_high`, `daemon_process_tree_memory_critical`, and
  `daemon_acp_rpc_timeouts_high`.

## Constraints and Risks

- `/proc` traversal must stay strictly off the HTTP request path and time-capped
  so status endpoints remain sub-millisecond.
- `storage/inventory` scans potentially large workspace trees; the duration,
  entry, and depth caps plus client disconnect abort prevent event-loop or I/O
  starvation.
- `packages/qwen-live/src/host/discovery.ts` contains a separate discovery
  validation path outside this batch's scope and should be evaluated separately
  if it exhibits the same retry loop.

## Validation Plan & Acceptance Criteria

1. Unit & contract suites across `packages/acp-bridge`, `packages/cli`,
   `packages/sdk-typescript`, and `packages/web-shell` pass with zero
   regressions (`discovery`, `run-qwen-serve.live-discovery-retry`,
   `disk-space-monitor*`, `create-sub-session.disk-guard`,
   `server-default-bridge-wiring.disk-admission`, `daemon-runtime-hygiene`,
   `daemon-housekeeping*`, `daemon-storage-inventory`,
   `routes/daemon-storage-inventory`, `daemon-maintenance`, `telemetry`,
   `host-resource-limits`, `daemon-status*`, `daemon-public-surface`).
2. `npm run build && npm run bundle` and TypeScript typechecks pass cleanly.
3. Isolated packaged `dist/cli.js serve` verification (never touching any live
   user daemon) confirms:
   - Non-loopback listener (HTTPS or HTTP) + Live Voice startup logs only one
     Live Host discovery warning over multiple retry intervals;
   - `GET /daemon/status?detail=full` and `?detail=health` return scaled disk
     thresholds and live Linux `runtime.hostResources`;
   - `GET /daemon/storage/inventory` enforces query/auth contracts and reports
     seeded worktrees, large transcripts, and backups;
   - Runtime hygiene sweeps clean dead-PID discovery files (respecting foreign
     PID namespaces), stale leases, and aged run logs while preserving live-PID
     and `-p<pid>` run directories, `logs/latest`, and symlinked roots.
