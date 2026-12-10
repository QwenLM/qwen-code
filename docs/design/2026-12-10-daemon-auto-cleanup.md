# Daemon Automatic Cleanup and Disk Pressure Monitoring

> Language: English | [简体中文](./2026-12-10-daemon-auto-cleanup.zh-CN.md)

## Background and Motivation

Long-running `qwen serve` daemons accumulate disk usage and inodes across several storage surfaces without unified background reclamation:

1. **Interactive-only housekeeping**: `startBackgroundHousekeeping` (`packages/cli/src/services/housekeeping/scheduler.ts`) is gated on interactive CLI startup, so serve-only / Web Shell / ACP hosts never sweep `file-history`, session `debug` logs, multi-workspace `subagents`, or empty `~/.qwen/projects/*` directories.
2. **Unbounded managed npm update versions**: `~/.qwen/updates/npm/<launcherId>/versions/*` retains every downloaded release indefinitely, accumulating multiple gigabytes on daemons that auto-update frequently.
3. **Stale ephemeral agent worktrees**: `cleanupStaleAgentWorktrees` only triggers during `Config.initialize()` on a 30-day cutoff rather than periodically across trusted daemon workspaces.
4. **No filesystem pressure visibility**: `/daemon/status` models memory pressure (`daemon_memory_pressure`) but does not sample filesystem space or inode usage (`statfs`), leaving operators without warning before hitting `ENOSPC`.

This design covers Phase 1 (zero-data-loss automatic housekeeping, disk/inode monitoring, managed npm update GC, and manual/dry-run cleanup controls).

## Scope and Non-Goals

### In Scope (Phase 1)

- Filesystem space and inode pressure monitoring (`daemon-disk-pressure.ts`) exposed on `GET /daemon/status` (both full runtime and cold bootstrap status handlers via `sampleBootstrapDaemonDiskStatus` in `daemon-status.ts`) and rendered in the Web Shell `DaemonStatusDialog` Overview card alongside memory.
- Daemon housekeeping controller (`daemon-housekeeping.ts`) running scheduled and disk-pressure-triggered safe cleanup across 7 categories: `empty-projects`, `file-history`, `debug-logs`, `subagents`, `tool-results`, `updates`, and `agent-worktrees` (with accurate non-symlink-following byte measurement).
- Lock- and cross-process PID-lease-protected managed npm update version GC (`pruneManagedNpmUpdateVersions`).
- Process-global operational routes `GET /daemon/cleanup` and `POST /daemon/cleanup` (with `dryRun` preview and per-category filtering) and CLI command `qwen daemon cleanup`.
- User/system-scoped settings under `serve.cleanup` (workspace settings cannot override daemon-wide retention policies; configuration read failures fail closed by disabling automatic deletion).
- Single-source shared defaults (`packages/serve/src/support/config/serve-cleanup-defaults.ts`) consumed by settings schema, pressure thresholds, housekeeping controller, and managed update GC.

### Non-Goals (Deferred to Later Phases)

- Automatic deletion of user conversation transcripts (`chats/*.jsonl`), user-named worktrees, or worktree snapshots.
- Idle worktree disposable-artifact stripping (`node_modules`/`dist`) and cold transcript compression.
- `ENOSPC` write-admission rejection at `critical` disk pressure.

## Architecture and Key Decisions

### 1. Disk and Inode Pressure Monitor

`packages/cli/src/serve/daemon-disk-pressure.ts` mirrors `daemon-memory-pressure.ts`:

- Samples `Storage.getGlobalQwenDir()` and all registered workspace roots, deduplicated by filesystem device (`stat().dev`, walking up to the nearest existing ancestor if a target path does not yet exist) so multiple workspaces on one volume invoke `statfs` once.
- Tracks non-root available bytes (`bavail * bsize`) and available inodes (`ffree / files`, skipped cleanly when `files === 0`).
- Classifies each mount as `normal`, `soft`, `hard`, or `critical` using ratio thresholds (`85%` / `92%` / `97%` space; `85%` / `90%` / `95%` inodes) plus optional absolute free-space floors (`10 GiB` / `5 GiB` / `2 GiB`) that only activate on volumes larger than twice the floor to avoid false alarms on small container disks.
- Monotonically normalizes user-configured thresholds (`soft <= hard <= critical` for percentages, `soft >= hard >= critical` for free floors).
- Exposes `runtime.disk` and `daemon_disk_pressure` (`severity: 'warning'`) through both `buildDaemonStatusResponse` and the cold bootstrap `/daemon/status` handler (`sampleBootstrapDaemonDiskStatus` in `daemon-status.ts` keeps the pre-listen fast-path bundle free of settings/housekeeping imports). `SUMMARY_REDERIVED_ISSUE_CODES` in `DaemonStatusDialog.tsx` includes `daemon_disk_pressure` so summary polls clear resolved warnings, and the Overview card renders a `Disk (used / free)` row showing percentage, free/total bytes, and pressure level.

### 2. Shared Housekeeping Primitives (`@qwen-code/serve`)

`cleanup.ts` and `throttledOnce.ts` move from `packages/cli/src/utils/housekeeping/` to `packages/serve/src/support/utils/housekeeping/` with pure re-export shims at their original paths to satisfy `scripts/check-serve-boundary.mjs` without expanding the allowlist. `getCutoffDate` defends against non-finite `nowMs` inputs while retaining the `MIN_DATE_MS` floor for oversized retention periods. Both core sweepers (`cleanupEmptyProjectDirs`, `cleanupOldToolResults`, `cleanupStaleAgentWorktreesWithStats`) and serve-support sweepers gain `dryRun` support (plus opt-in `measureBytes` that never follows symlinks) while preserving existing default return shapes.

### 3. Managed npm Update Version GC and Cross-Process PID Leases

`pruneManagedNpmUpdateVersions` in `packages/cli/src/utils/managed-npm-update.ts` enforces fail-closed invariants:

- Always retains the version named by `active.json`, the currently pinned running process version (`QWEN_CODE_MANAGED_NPM_PIN`), any version referenced by an active cross-process PID lease, the newest `keepVersions` semver versions (clamped to `>= 1`, default `2`), and any version directory modified within `minAgeMs` (default `24h` grace window).
- Long-lived processes (daemon, interactive CLI, non-interactive ACP agents) register an atomic per-PID lease file under `<updateRoot>/<launcherId>/leases/<pid>.json` (`acquireManagedNpmVersionLease` / `ensureProcessManagedNpmVersionLease`) and clean it on exit; pruner sweeps dead-PID leases, re-reads `active.json` and `leases/` immediately before each candidate removal (after byte measurement) so leases registered mid-pass are honored, and fails closed if `leases` is a symlink or non-directory or if any live lease file or `active.json` is unreadable or corrupt.
- Acquires the same `proper-lockfile` lock on `active.json` used by `activateManagedNpmUpdate` (skipping cleanly on `ELOCKED` contention and aborting further removals if compromised).
- Verifies `realpath` containment under `updateRoot`, `versionsDir`, and `leasesDir` before every removal and also reclaims orphaned `.staging` directories owned by dead PIDs.

### 4. Daemon Housekeeping Controller & Trust Boundaries

`packages/cli/src/serve/daemon-housekeeping.ts` runs inside `registerDaemonControlRoutes` (skipped in `hosted-harness` profile):

- Reads `serve.cleanup` and `general.cleanupPeriodDays` via `loadSettings(primaryWorkspace, { skipLoadEnvironment: true, skipWorkspaceSettings: true })` so untrusted workspace settings files cannot alter daemon-wide retention. If settings cannot be loaded or parsed, `resolveDaemonCleanupSettings` fails closed with `enabled: false` instead of silently enabling destructive sweeps.
- Excludes all live session IDs across every registered workspace from `file-history`, `debug-logs`, and `subagents` sweeps, and excludes every registered workspace root and derived project directory from `empty-projects`. If any registered workspace cannot enumerate its live sessions, those three session-scoped categories are skipped entirely (`session_enumeration_unavailable`) rather than sweeping with an incomplete exclusion set.
- Sweeps `agent-worktrees` only on **trusted** workspaces using each workspace's resolved `worktree.root`, preserving all existing fail-closed dirty/unmerged commit guards, and reports accurate reclaimed/reclaimable bytes via `cleanupStaleAgentWorktreesWithStats({ measureBytes: true })`.
- Uses cross-process throttling (`.daemon-housekeeping` marker via `runThrottledOnce`) for scheduled ticks (default every 6h after a 60s boot delay), while manual runs and disk-pressure triggers (rate-limited by a 30-minute cooldown and the startup delay window) execute immediately with single-flight mutual exclusion (`DaemonCleanupInProgressError`).
- Stops cleanly via `serveAppLifecycle.addAppDrain` during daemon shutdown, releasing its managed version lease.

### 5. Operational Route & CLI Command

- **Route ownership**: `GET /daemon/cleanup` and `POST /daemon/cleanup` are **process-global** routes gated to the primary listener and runtime credential (matching `/daemon/update`), with `mutate({ strict: true })` on `POST`.
- `POST /daemon/cleanup` strictly validates `{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }` (`400` on unknown keys/categories/empty array, `409 cleanup_in_progress` on concurrent mutating runs) and refreshes disk stats after real cleanup.
- `qwen daemon cleanup [--port <n>] [--dry-run] [--category <name>...] [--json]` discovers the target local daemon, verifies listener identity before reading any persisted bearer token, invokes `POST /daemon/cleanup`, and prints a formatted summary or JSON payload.

## Acceptance Criteria

1. `GET /daemon/status` reports `runtime.disk` on both the cold-bootstrap and ready-runtime responses, adds `runtime.housekeeping` once the runtime is ready (the bootstrap response precedes controller construction), emits `daemon_disk_pressure` only when disk space or inode usage exceeds thresholds, and renders the disk readout in Web Shell `DaemonStatusDialog`.
2. Scheduled and disk-pressure-triggered housekeeping reclaims expired artifacts across all 7 categories while protecting active sessions, registered workspaces, active/pinned/live-leased/recent managed updates, and untrusted workspaces; settings read failures disable automatic deletion.
3. `POST /daemon/cleanup` with `dryRun: true` reports accurate item counts and reclaimable bytes (including `agent-worktrees`) without deleting files or mutating `lastRun`.
4. `qwen daemon cleanup` operates cleanly against authenticated and open local daemons and refuses to transmit persisted tokens to unverified listeners.
5. All touched packages build cleanly, pass typecheck, pass `check-serve-boundary.mjs` and the serve fast-path bundle closure check, stay within `ts-file-size-ratchet.json` ceilings, and pass collocated unit tests.
