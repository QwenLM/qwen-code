# Daemon Automatic Cleanup and Disk Pressure Monitoring

> Language: English | [简体中文](./2026-12-10-daemon-auto-cleanup.zh-CN.md)

## Background and Motivation

Long-running `qwen serve` daemons accumulate disk usage and inodes across several storage surfaces without unified background reclamation:

1. **Interactive-only housekeeping**: `startBackgroundHousekeeping` (`packages/cli/src/services/housekeeping/scheduler.ts`) is gated on interactive CLI startup, so serve-only / Web Shell / ACP hosts never sweep `file-history`, session `debug` logs, multi-workspace `subagents`, or empty `~/.qwen/projects/*` directories.
2. **Unbounded managed npm update versions**: `~/.qwen/updates/npm/<launcherId>/versions/*` retains every downloaded release indefinitely, accumulating multiple gigabytes on daemons that auto-update frequently.
3. **Stale ephemeral agent worktrees**: `cleanupStaleAgentWorktrees` only triggers during `Config.initialize()` on a 30-day cutoff rather than periodically across trusted daemon workspaces. The daemon sweep added here uses its own configurable retention window (`serve.cleanup.staleAgentWorktreeDays`, default **7 days**), independent of the interactive 30-day cutoff.
4. **No pressure-driven reclamation**: `/daemon/status` already surfaces a hysteretic filesystem indicator (`runtime.diskSpace` with `daemon_disk_low` / `daemon_disk_critical`, sampled via `statfs` by `disk-space-monitor.ts`, merged in #19842), but nothing turns that signal into background cleanup, so a daemon can sit at low disk until an operator intervenes manually.

This design covers Phase 1 (zero-data-loss automatic housekeeping, pressure-triggered cleanup driven by the shipped disk indicator, managed npm update GC, and manual/dry-run cleanup controls).

## Scope and Non-Goals

### In Scope (Phase 1)

- Disk-pressure-triggered housekeeping that **reuses the shipped `disk-space-monitor.ts`** as the single `statfs` sampler and the single operator-facing disk indicator (`runtime.diskSpace`, `daemon_disk_low` / `daemon_disk_critical`). No second sampler, status field, issue family, or Overview row is added; the housekeeping controller polls the shared snapshot and triggers a cleanup pass when it reports `warning` or `critical`.
- Daemon housekeeping controller (`daemon-housekeeping.ts`) running scheduled and disk-pressure-triggered safe cleanup across 7 categories: `empty-projects`, `file-history`, `debug-logs`, `subagents`, `tool-results`, `updates`, and `agent-worktrees` (with accurate non-symlink-following byte measurement).
- Lock- and cross-process PID-lease-protected managed npm update version GC (`pruneManagedNpmUpdateVersions`).
- Process-global operational routes `GET /daemon/cleanup` and `POST /daemon/cleanup` (with `dryRun` preview and per-category filtering) and CLI command `qwen daemon cleanup`.
- User/system-scoped settings under `serve.cleanup` (workspace settings cannot override daemon-wide retention policies; configuration read failures fail closed by disabling automatic deletion).
- Single-source shared defaults (`packages/serve/src/support/config/serve-cleanup-defaults.ts`) consumed by settings schema, housekeeping controller, and managed update GC.

### Non-Goals (Deferred to Later Phases)

- Automatic deletion of user conversation transcripts (`chats/*.jsonl`), user-named worktrees, or worktree snapshots.
- Idle worktree disposable-artifact stripping (`node_modules`/`dist`) and cold transcript compression.
- `ENOSPC` write-admission rejection at critical disk pressure.
- A configurable percent-used pressure ladder. The shipped disk-space monitor's hysteretic free-space/inode thresholds are the single policy; this change does not introduce a competing classification.

## Architecture and Key Decisions

### 1. Disk Pressure Trigger (single shipped sampler)

`disk-space-monitor.ts` (#19842) remains the only `statfs` sampler and the only disk status surface. It deduplicates targets by filesystem device, tracks non-root available bytes and inodes, and classifies each mount with hysteresis (`ok` / `warning` / `critical`), exposed as `runtime.diskSpace` and the `daemon_disk_low` / `daemon_disk_critical` issues through both `buildDaemonStatusResponse` and the cold bootstrap `/daemon/status` handler, and rendered by the Web Shell `DaemonStatusDialog` (Overview row + `DiskSpaceDiagnosticsCard`).

`registerDaemonControlRoutes` (`daemon-maintenance.ts`) polls `getDiskSpaceSnapshot()` on the monitor's sample cadence (`DISK_SPACE_SAMPLE_MS`) and feeds it to `housekeeping.notifyDiskPressure(snapshot)`. The controller triggers an immediate (forced) cleanup pass when the snapshot is `enabled` and its level is `warning` or `critical`, subject to the startup-delay window and a 30-minute cooldown. Because the trigger consumes the same snapshot the operator sees, the cleanup policy and the displayed verdict can never disagree for a mount.

### 2. Shared Housekeeping Primitives (`@qwen-code/serve`)

`cleanup.ts` and `throttledOnce.ts` move from `packages/cli/src/utils/housekeeping/` to `packages/serve/src/support/utils/housekeeping/` with pure re-export shims at their original paths to satisfy `scripts/check-serve-boundary.mjs` without expanding the allowlist. `getCutoffDate` defends against non-finite `nowMs` inputs while retaining the `MIN_DATE_MS` floor for oversized retention periods. Both core sweepers (`cleanupEmptyProjectDirs`, `cleanupOldToolResults`, `cleanupStaleAgentWorktreesWithStats`) and serve-support sweepers gain `dryRun` support (plus opt-in `measureBytes` that never follows symlinks) while preserving existing default return shapes. The debug-log sweep predicate (`isDebugLogSessionStem`, shared with the interactive scheduler) accepts internal session UUIDs plus the fixed `transcript-replay` / `workspace-mcp-discovery` / `daemon-transcript-replay` / `mcp-reconnect` stems so those append-only logs are reclaimed on daemon hosts too.

### 3. Managed npm Update Version GC and Cross-Process PID Leases

`pruneManagedNpmUpdateVersions` in `packages/cli/src/utils/managed-npm-update.ts` enforces fail-closed invariants:

- Always retains the version named by `active.json`, the currently pinned running process version (`QWEN_CODE_MANAGED_NPM_PIN`), any version referenced by an active cross-process PID lease, the newest `keepVersions` semver versions (clamped to `>= 1`, default `2`), and any version directory modified within `minAgeMs` (default `24h` grace window).
- Long-lived processes (daemon, interactive CLI, non-interactive ACP agents) register an atomic per-PID lease file under `<updateRoot>/<launcherId>/leases/<pid>.json` (`acquireManagedNpmVersionLease` / `ensureProcessManagedNpmVersionLease`) and clean it on exit; pruner sweeps dead-PID leases, re-reads `active.json` and `leases/` immediately before each candidate removal (after byte measurement) so leases registered mid-pass are honored, and fails closed if `leases` is a symlink or non-directory or if any live lease file or `active.json` is unreadable or corrupt.
- Acquires the same `proper-lockfile` lock on `active.json` used by `activateManagedNpmUpdate` (skipping cleanly on `ELOCKED` contention and aborting further removals if compromised).
- Verifies `realpath` containment under `updateRoot`, `versionsDir`, and `leasesDir` before every removal and also reclaims orphaned `.staging` directories owned by dead PIDs.

### 4. Daemon Housekeeping Controller & Trust Boundaries

`packages/cli/src/serve/daemon-housekeeping.ts` runs inside `registerDaemonControlRoutes` (skipped in `hosted-harness` profile):

- Reads `serve.cleanup` and `general.cleanupPeriodDays` via `loadSettings(primaryWorkspace, { skipLoadEnvironment: true, skipWorkspaceSettings: true })` so untrusted workspace settings files cannot alter daemon-wide retention. If settings cannot be loaded or parsed, `resolveDaemonCleanupSettings` fails closed with `enabled: false` instead of silently enabling destructive sweeps.
- `intervalHours` is validated to `[1, 596]` and the derived `intervalMs` is capped at the Node 32-bit timer maximum (`2_147_483_647`), so a large configured interval can never overflow `setInterval`/`setTimeout` into a 1 ms busy loop.
- Scheduled passes are re-armed with `setTimeout` from each pass's completion (not a fixed `setInterval`), so the next pass lands a full interval after the previous one finished. A fixed period equal to the cross-process throttle freshness window would otherwise always skip the tick right after a completed pass, halving the effective frequency.
- Excludes all live session IDs across every registered workspace from `file-history`, `debug-logs`, and `subagents` sweeps, and excludes every registered workspace root and derived project directory from `empty-projects`. If any registered workspace cannot enumerate its live sessions — or any workspace entry is `draining`/`transitioning` (its sessions are still live and resumable) — those three session-scoped categories are skipped entirely (`session_enumeration_unavailable`) rather than sweeping with an incomplete exclusion set. Because these roots are machine-global, the exclusion set also unions in sessions proven live by cross-process `tmp/session-writer-locks/<sid>.lock` records. Inspection reuses `SessionWriterLease`'s canonical lock path, complete schema validation, filename-to-`session_id` binding, host/PID-namespace fencing, and process-start identity checks; this covers schema-v1 locks without a `state` field or newer identity metadata as well as current active records. Sealed locks no longer protect the old artifacts. Any lock-read failure or identity mismatch makes the live-session set incomplete, so all three session-scoped categories are skipped and no completion marker is stamped.
- `debug-logs` and `tool-results` are runtime-base scoped: the controller sweeps every distinct workspace runtime root (`advanced.runtimeOutputDir` / `QWEN_RUNTIME_DIR`) plus the daemon's own base, so a workspace with a separate runtime root is reclaimed instead of silently reporting `removed: 0`. `file-history` stays a single global sweep (it reads `Storage.getGlobalQwenDir()`, not the runtime base).
- Sweeps `agent-worktrees` only on **trusted** workspaces using each workspace's resolved `worktree.root` and the `serve.cleanup.staleAgentWorktreeDays` retention window (default **7 days**), preserving all existing fail-closed dirty/unmerged commit guards, and reports accurate reclaimed/reclaimable bytes via `cleanupStaleAgentWorktreesWithStats({ measureBytes: true })`. A dry-run preview logs `would remove N` rather than claiming deletions it did not perform.
- Uses cross-process throttling (per-daemon `.daemon-housekeeping-<workspaceHash>` marker via `runThrottledOnce`) for scheduled ticks (default every 6h after a 60s boot delay). The marker is keyed by a hash of the bound primary workspace, so multiple daemons sharing one `$QWEN_HOME` do not starve each other's scheduled passes — a machine-global marker plus completion-phase re-arming would leave every later daemon permanently `throttled_fresh`. Processes of the same daemon share the key, preserving cross-process single-flight and the freshness window. A scheduled pass that skipped any category (including a failed root-level projects enumeration, or any workspace entry that is draining/transitioning) signals an incomplete result so the marker is **not** stamped and the skipped categories are retried on the next tick; the forced (manual/pressure) branch applies the same rule before stamping. Manual runs and disk-pressure triggers (rate-limited by a 30-minute cooldown and the startup delay window) execute immediately with single-flight mutual exclusion (`DaemonCleanupInProgressError`).
- Stops cleanly via `serveAppLifecycle.addAppDrain` during daemon shutdown, releasing its managed version lease.

### 5. Operational Route & CLI Command

- **Route ownership**: `GET /daemon/cleanup` and `POST /daemon/cleanup` are **process-global** routes gated to the primary listener and runtime credential (matching `/daemon/update`), with `mutate({ strict: true })` on `POST`.
- `POST /daemon/cleanup` strictly validates `{ dryRun?: boolean; categories?: DaemonCleanupCategory[] }` (`400` on unknown keys/categories/empty array, `409 cleanup_in_progress` on concurrent mutating runs). Disk readings live on `/daemon/status` (`runtime.diskSpace`); the cleanup response carries the cleanup report and housekeeping status only.
- `qwen daemon cleanup [--port <n>] [--dry-run] [--category <name>...] [--json]` discovers the target local daemon, surfaces unreadable discovery records, probes listener liveness before contacting the endpoint, and only sends the ambient `QWEN_SERVER_TOKEN` (or a persisted sidecar token) to an `auth: 'bearer'` record whose listener identity is verified — never to an `auth: 'none'` record or an unverified listener. Daemon-reported cleanup fields are validated before use: categories must be known, numeric counters finite and non-negative, and optional strings/booleans correctly typed. Remaining strings and resolved paths are sanitized before printing.

## Acceptance Criteria

1. `GET /daemon/status` reports the single shipped disk indicator `runtime.diskSpace` on both the cold-bootstrap and ready-runtime responses, adds `runtime.housekeeping` once the runtime is ready (the bootstrap response precedes controller construction), and raises `daemon_disk_low` / `daemon_disk_critical` from the shared monitor; no second disk field or issue family is introduced.
2. Scheduled and disk-pressure-triggered housekeeping reclaims expired artifacts across all 7 categories while protecting active sessions, registered workspaces, active/pinned/live-leased/recent managed updates, and untrusted workspaces; settings read failures disable automatic deletion; a skipped-category pass does not stamp the throttle marker.
3. `POST /daemon/cleanup` with `dryRun: true` reports accurate item counts and reclaimable bytes (including `agent-worktrees`) without deleting files or mutating `lastRun`.
4. `qwen daemon cleanup` operates cleanly against authenticated and open local daemons, refuses to transmit ambient or persisted tokens to unverified listeners or `auth: 'none'` records, reports stale/unreachable targets, and sanitizes daemon-reported output.
5. All touched packages build cleanly, pass typecheck, pass `check-serve-boundary.mjs` and the serve fast-path bundle closure check, stay within `ts-file-size-ratchet.json` ceilings, and pass collocated unit tests.
