# Daemon Resource Headroom & Tiered Visibility

[English](daemon-resource-headroom.md) | [简体中文](daemon-resource-headroom.zh-CN.md)

Status: Implemented (2026-12-16, [#20820](https://github.com/QwenLM/qwen-code/pull/20820))

## Problem Statement

When a local `qwen serve` daemon operates as a high-concurrency batch engine
(dozens of concurrent sessions, sub-sessions, builds, tests, and linked
worktrees), the current alert-only indicators (`overloadPaused` and
`diskSpace.level !== 'ok'`) surface problems only after the system hits a hard
wall:

1. **Host/cgroup memory blind spot**: `daemon-memory-pressure.ts` evaluates
   only the daemon root process's RSS and V8 heap. Dozens of ACP child
   processes and tool sub-processes (`vitest`, `tsc`, `git`, `java`) can push
   the host or container close to OOM while the daemon root still reports
   `normal`.
2. **No headroom before thresholds trip**: `loadAdmission` only surfaces in the
   sidebar after sustaining overload and returning `503 system_overloaded`;
   `diskSpace` only surfaces after dropping below `min(5 GiB, 10%)` and omits
   all mount readings from `GET /daemon/status?detail=health` while `level === 'ok'`.
3. **Fleet triage view lacks live resource context**: `SessionOverviewPanel`
   (Mission Control) is where operators batch-stop, archive, and dispatch
   parallel sessions, yet it does not show current load, memory, and disk
   headroom without opening `DaemonStatusDialog`.

At the same time, pinning constantly updating `CPU / MEM / DSK` counters to the
top-left sidebar for all users by default introduces visual noise for
single-session users and requires fragile cross-platform host CPU% and macOS
memory heuristics.

## Goals

- **P0 — Minimal backend health contract extension**:
  - Add an asynchronous `host-memory-monitor.ts` that reads real memory pressure
    in priority order: Linux cgroup v2 (`memory.max` / `memory.current` minus
    reclaimable `inactive_file`) → Linux cgroup v1 (`memory.limit_in_bytes` /
    `memory.usage_in_bytes` minus `inactive_file`) → Linux `/proc/meminfo`
    (`MemAvailable` / `MemTotal`) → honest `daemon_tree` fallback (daemon root
    and active ACP child RSS against memory budget, never fabricating host
    memory from `os.freemem()`).
  - Emit hysteresis-guarded `daemon_host_memory_high` (`warning`, enter 85% /
    exit 80%) and `daemon_host_memory_critical` (`error`, enter 92% / exit 88%)
    issues only when `scope` is `'cgroup'` or `'host'`.
  - Add a compact `headroom` summary (`minFreeBytes`, `minFreeTotalBytes`,
    `minFreeRatio`, optional `minFreeInodeRatio` and `minFreeInodes`) to
    `DaemonDiskSpaceSnapshot` so `GET /daemon/status?detail=health` carries
    normal-state disk headroom (~95 B) while keeping `mounts` filtered to
    alerting mounts only (preserving `< 1.5 KB` health payload and path
    minimization).
  - Reuse the existing `loadAdmission` (`loadRatio` and `eventLoopLagP99Ms`)
    rather than adding a separate cross-platform host CPU% sampler.
- **P1 — Tiered, low-noise Web Shell visibility** (reusing the single 5 s
  `useAppDaemonHealth` poll with zero additional HTTP polling):
  - **Session Overview toolbar**: display compact `Load · MEM · DSK` pills by
    default in local daemon mode (hidden in Managed cloud mode), clicking
    directly to `DaemonStatusDialog` (`metrics` for Load, `overview` for
    Memory/Disk).
  - **Sidebar footer `DaemonStatusFooterButton`**: include the live resource
    readout in the native hover tooltip (`title`) alongside existing health
    status.
  - **Sidebar top-left `SidebarHealthStrips`**: remain empty when healthy by
    default, add a hard alert strip when host/cgroup memory enters `warning` or
    `critical`, and surface a soft pre-threshold headroom strip when any signal
    enters an `elevated` zone (Load ≥ 75% of trigger, host/cgroup memory ≥ 80%,
    disk < 15% free, large volume ≥ 40 GiB with < 20 GiB free, or free inodes
    < 25%).
  - **Daemon Status dialog & diagnostics export**: surface `hostMemory` in the
    Memory & Pressure overview card and plain-text diagnostics export, and add
    the new issue codes to `SUMMARY_REDERIVED_ISSUE_CODES`.
- **P2 — Opt-in persistent sidebar strip**:
  - Add `ui.sidebar.showResourceStrip` (`boolean`, default `false`,
    `requiresRestart: false`, public alias `'setting:sidebar-resource-strip'`).
  - When enabled in local daemon mode, pin the compact `Load · MEM · DSK`
    headroom pills at the top-left of the sidebar (below the brand row, above
    New Task) even when healthy, without duplicating the soft elevated strip.

## Non-Goals

- Default-on persistent top-left resource counters for all users.
- New cross-platform host CPU% sampling or spawning `vm_stat` on macOS.
- Automated process killing or disk cleanup actions.
- Showing local host metrics in Managed cloud sessions (`managedMode`).

## Architecture & Protocol Design

### Backend & SDK (`packages/cli`, `packages/sdk-typescript`)

1. **`DaemonHostMemorySnapshot`** (`packages/sdk-typescript/src/daemon/host-memory-types.ts`):
   - `enabled: boolean`
   - `level: 'ok' | 'warning' | 'critical'`
   - `source: 'cgroup_v2' | 'cgroup_v1' | 'meminfo' | 'daemon_tree'`
   - `scope: 'cgroup' | 'host' | 'daemon_tree'`
   - `usedBytes`, `availableBytes`, `totalBytes`, `usedRatio` (`[0, 1]`), `sampledAtMs`
   - Optional `warnEnterRatio` / `critEnterRatio` (present for `'cgroup'` / `'host'`).
2. **`DaemonDiskHeadroomSummary`** (`packages/sdk-typescript/src/daemon/disk-space-types.ts`):
   - Attached as `diskSpace.headroom?: DaemonDiskHeadroomSummary`.
   - Tightest byte mount is ranked by byte-level severity first
     (`critical > warning > ok`, independent of any inode-only alert), then
     smallest headroom margin relative to its `warnEnterBytes` floor
     (`freeBytes / warnEnterBytes`), preventing small nearly-empty `tmpfs`
     mounts or inode-only alerts from masking a tight byte volume.
   - `compactDiskSpaceForHealth` continues to strip healthy entries from
     `diskSpace.mounts`, while deriving and retaining `diskSpace.headroom` from
     the full mount list whenever at least one mount was sampled.
3. **`GET /daemon/status?detail=health`**:
   - Adds `runtime.hostMemory?: DaemonHostMemorySnapshot` alongside
     `runtime.loadAdmission` and `runtime.diskSpace`.
   - Keeps total healthy payload within the `1,500`-byte budget (roughly
     1.45 KB steady state on Linux; wire floats are bounded — `loadRatio` to 3
     decimals, `eventLoopLagP99Ms` to 1 decimal, and disk headroom ratios to 4
     decimals — so sampling noise cannot inflate the envelope).
   - Wired on both runtime and bootstrap status routes via
     `createManagedHostMemorySource`, disposed cleanly on app drain.

### Web Shell (`packages/web-shell`)

1. **Normalization (`components/sidebar/daemon-resource-headroom.ts`)**:
   - Pure helper mapping `{ loadAdmission, hostMemory, diskSpace }` to
     normalized Load, Memory, and Disk readings plus levels
     (`normal | elevated | warning | critical`).
   - Gracefully omits any metric absent from older daemons.
2. **Compact UI (`components/sidebar/DaemonResourcePills.tsx`)**:
   - Supports `variant="toolbar"` (for `SessionOverviewPanel`) and
     `variant="sidebar"` (for top-left sidebar pinning).
   - Uses `tabular-nums`, muted styling in normal state, amber for
     `elevated`/`warning`, and destructive red for `critical`.
   - Separate localized copy module
     `components/dialogs/daemon-resource-copy.ts` covering `en`, `zh-CN`,
     `zh-TW`, `ru`, and `ar` (excluded from transcript export bundle).
3. **Settings (`packages/settings`, `packages/web-shell/client/settings.ts`)**:
   - `ui.sidebar.showResourceStrip` defaults to `false`; registered under
     `'setting:sidebar-resource-strip'` with full 5-locale translations and
     VS Code schema sync.

## Constraints & Risks

- **File-size ratchets**: Existing large files (`App.tsx`,
  `WebShellSidebar.tsx`, `SessionOverviewPanel.tsx`, `run-qwen-serve.ts`,
  `daemon-status.ts`, `types.ts`) stay well within ratchet bounds by extracting
  new monitor, normalization, copy, and pill UI logic into dedicated small
  modules.
- **Older daemon compatibility**: When connecting to an older daemon that omits
  `hostMemory` or `diskSpace.headroom`, the UI degrades gracefully by showing
  only available metrics (e.g., `loadAdmission`) or rendering nothing when none
  are present.
- **No false memory alarms on macOS**: Non-Linux hosts fall back to
  `scope: 'daemon_tree'` with `level: 'ok'`, clearly labelled as Daemon memory
  in tooltips, never using `os.freemem()`.

## Validation Plan & Acceptance Criteria

- Unit tests for `host-memory-monitor.ts` covering cgroup v2 (`inactive_file`
  subtraction), cgroup v1, `/proc/meminfo` (`MemAvailable`), `daemon_tree`
  fallback, hysteresis enter/exit transitions, and `dispose()` cleanup.
- Unit tests for `disk-space-monitor.ts` and `daemon-status-metrics-query.test.ts`
  verifying `diskSpace.headroom` in `ok` and `warning` states, `hostMemory`
  issue rollup (`daemon_host_memory_high` / `daemon_host_memory_critical`), and
  `< 1,500`-byte `detail=health` payload budget.
- SDK public-surface type assertions in `daemon-public-surface.test.ts`.
- Settings schema, baseline, and alias-drift tests for
  `ui.sidebar.showResourceStrip`.
- Web Shell unit tests for `daemon-resource-headroom.ts`,
  `DaemonResourcePills.tsx`, `DaemonHealthIndicator.tsx`,
  `SidebarHealthStrips.tsx`, `useDaemonHealthSummary.ts`,
  `SessionOverviewPanel.tsx`, and `DaemonStatusDialog.tsx` across locales.
- Full workspace build, typecheck, file-size ratchet, lint, and formatting checks
  pass with zero regressions.
