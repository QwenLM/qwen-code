# Web Shell Daemon Status: Process-Tree Memory Pressure, Runtime Performance Snapshot, and Safe Workspace Runtime Stop

[English](daemon-status-tree-memory-perf-workspace-stop.md) | [简体中文](daemon-status-tree-memory-perf-workspace-stop.zh-CN.md)

- **Status:** Implemented (local branch, pending publish)
- **Date:** 2026-12-18
- **Slice:** Web Shell Daemon Status Wave 3 — W3-S2

## Problem statement

The daemon backend already publishes three operational signals and controls that Web Shell's Daemon Status dialog does not yet expose:

1. **Process-tree memory pressure (`runtime.memory.treePressure`)**: Added in `#21008`, combining the daemon root RSS with sampled ACP child RSS against the active cgroup or host denominator. The SDK wire type `DaemonStatusReport` omits `treePressure`, so Web Shell only shows root-process pressure and cannot warn operators when ACP children push tree pressure to `hard` or `critical`, nor indicate when child sampling is incomplete (`coverageComplete === false`).
2. **Instantaneous runtime performance counters (`runtime.perf`)**: Already typed on `DaemonStatusReport['runtime']['perf']` (`eventLoop`, `promptQueueWait`, `pipe`), but neither rendered in the Metrics tab nor included in clipboard diagnostic exports.
3. **Safe workspace runtime stop (`GET /workspaces/runtime-stop-options` + `POST /workspaces/:workspace/runtime/stop`)**: Already implemented in the daemon and `DaemonClient` (`runtimeStopOptions()` / `workspaceById(id).stopRuntime(...)`), but currently only reachable after hitting a capacity error in `CapacityRecoveryDialog`. Operators inspecting `WorkspacesCard` in Daemon Status cannot proactively stop an idle or heavy secondary workspace runtime.

## Goals

- Mirror `DaemonTreeMemoryPressure` in `@qwen-code/sdk` (both main and `/daemon` entries) and re-export it from `@qwen-code/web-shell/daemon-react-sdk`.
- Display process-tree memory pressure in `MemoryPressureCard` alongside root pressure, with honest partial-coverage lower-bound labeling whenever `coverageComplete === false` and unavailable styling when `source === 'unknown'`.
- Display a compact `DaemonPerfSummaryCard` at the top of the Metrics tab (above `MetricsCharts`) covering event loop lag, prompt queue wait (rendering `—` rather than `0 ms` when `lastMs === null`), and ACP pipe inbound/outbound throughput.
- Add a strictly two-step `WorkspaceRuntimeStopAction` inside `WorkspacesCard` for eligible non-primary trusted workspaces that always preflights via `runtimeStopOptions()` and submits full confirmation tokens (`confirmInterruptions`, `expectedChannelId`, `expectedRuntimeEpoch`, `expectedStopToken`, `expectedSessionIds`) to `POST /workspaces/:workspace/runtime/stop`.
- Include both `runtime.memory.treePressure` and `runtime.perf` in `formatDaemonDiagnosticsSummary`.
- Maintain 100% backward compatibility with older daemons that omit `treePressure`, `runtime.perf`, `promptQueueWait`, or workspace runtime stop routes.

## Scope boundaries (explicitly out of scope)

- No backend protocol or route changes (`routes/daemon-status.ts`, `daemon-status.ts`, `routes/workspace-runtime-stop.ts` are untouched).
- No `/daemon/logs` backend endpoint or `LogsAndStartupCard` changes (owned by parallel slice W3-S1).
- No `channel.quarantined` or `full.acpMounts` changes (owned by in-flight PR `#20963`).
- No edits to `ChannelsHubPage.module.css`.

## Proposed solution

### 1. SDK & React SDK type surface

- Add `packages/sdk-typescript/src/daemon/memory-pressure-types.ts` defining `DaemonMemoryPressureLevel`, `DaemonMemoryPressureSource`, `DaemonAvailableMemorySource`, and `DaemonTreeMemoryPressure` in 1:1 alignment with `packages/cli/src/serve/daemon-memory-pressure.ts`.
- Attach `treePressure?: DaemonTreeMemoryPressure` to `DaemonStatusReport['runtime']['memory']` in `packages/sdk-typescript/src/daemon/types.ts`.
- Export these types from `packages/sdk-typescript/src/daemon/index.ts`, `packages/sdk-typescript/src/index.ts`, `packages/web-shell/client/daemon/index.ts`, and `packages/web-shell/client/daemon-react-sdk.ts`.

### 2. Process-tree memory pressure in `MemoryPressureCard`

- Preserve the existing root pressure row (`daemon.memory.pressure`) and clarify Russian copy (`Давление корня`) so all five locales clearly distinguish root pressure from process-tree pressure (`daemon.memory.treePressure`).
- When `runtimeMemory?.treePressure` is present:
  - Render the level badge (`normal`, `soft`, `hard`, `critical`); when `source === 'unknown'`, render with `levelUnavailable` styling and omit the ratio.
  - Display the ratio (`formatPressureRatio`), source (`RSS` / `V8 heap`), `treeRssBytes`, denominator source (`cgroup limit` / `host`), and the `root + children` breakdown both via tooltip (`title`) and compact muted inline text so touch devices also see it.
  - When `coverageComplete === false`, render an explicit warning row (`[data-daemon-tree-partial]`) stating that the figure is a partial-sample lower bound with `childrenSampled / activeAcpChildren`.
- `MemoryPressureCard` receives the freshness-arbitrated `resolvedOverloadReport.runtime.memory ?? runtime.memory` (and `resolvedOverloadReport.runtime.hostMemory ?? runtime.hostMemory`) so the on-screen card always stays aligned with `formatDaemonDiagnosticsSummary` when `detail=full` is newer than the summary poll.
- When `treePressure` is absent, render nothing extra.

### 3. Instantaneous performance snapshot (`DaemonPerfSummaryCard`)

- Create `packages/web-shell/client/components/dialogs/DaemonPerfSummaryCard.tsx` and `DaemonPerfSummaryCard.module.css` using only `--web-shell-text-*` scaled typography tokens.
- Mount `DaemonPerfSummaryCard` in the Metrics tab between the optional `SlowRoutesTable` card and `MetricsCharts`, consuming `resolvedOverloadReport.runtime.perf ?? report.runtime.perf` without modifying `MetricsCharts` crosshair synchronization or group filter behavior.
- Render three responsive groups (collapsing cleanly on 390px mobile viewports):
  - **Event loop lag**: `p50`, `p99`, `max`, `mean`.
  - **Prompt queue wait** (guarded for older payloads that omit it): `count`, `mean`, `max`, `last` (`—` with localized accessible label when `lastMs === null`).
  - **ACP pipe throughput**: `Inbound` and `Outbound` message count, total bytes, and max single-message bytes.
- Return `null` when `perf` is absent.

### 4. Proactive safe workspace runtime stop (`WorkspaceRuntimeStopAction`)

- Create `packages/web-shell/client/components/dialogs/daemon-ops/WorkspaceRuntimeStopAction.tsx` and `WorkspaceRuntimeStopAction.module.css` (scaled typography tokens only).
- Render inside `WorkspacesCard` rows **only** when all preconditions hold:
  - `!ws.primary` and `ws.trusted`;
  - `client` provides both `runtimeStopOptions` and `workspaceById`.
- Enforce a strict two-step confirmation state machine:
  1. **Preflight**: Clicking `Stop runtime` invokes `client.runtimeStopOptions()` and looks up the matching `workspaceId`.
  2. **Inline confirmation / blocker display**:
     - If `canStop` is false (or `channelId`/`stopToken` is missing), list the localized `blockedReasons` (reusing `capacityChoice.blocked.*`) and disable `Confirm stop`.
     - If `canStop` is true, summarize affected session count and list each session with active/queued/waiting/background indicators, requiring an explicit click on `Confirm stop`.
  3. **Confirmed execution**: Calls `client.workspaceById(workspaceId).stopRuntime({ confirmInterruptions: true, expectedChannelId, expectedRuntimeEpoch, expectedStopToken, expectedSessionIds })`.
  4. **Post-action handling**:
     - On `state === 'stopped'`, show localized confirmation feedback and invoke `onStopped()` (`refreshAll()` in `DaemonStatusDialog`).
     - On terminal non-2xx outcomes returned as `DaemonHttpError` (`409 workspace_runtime_stop_incomplete`, `503 workspace_runtime_stop_in_progress`, `503 workspace_runtime_stop_failed`), classify them before the generic `409` conflict branch, display the localized incomplete notice with `Re-check`/`Cancel`, and call `onStopped()` for `incomplete` / `in_progress` so partial progress refreshes status.
     - On HTTP `409` or conflict codes (`workspace_runtime_stop_stale`, `workspace_runtime_stop_blocked`, `invalid_runtime_stop_confirmation`), clear the stale candidate so stale tokens cannot be re-submitted and show a conflict alert with a `Re-check` button.
     - On HTTP `501` (`workspace_runtime_stop_not_supported`) or HTTP `404` without `workspace_not_found` (daemons predating the runtime-stop routes), show a clear unsupported notice.
- Protect both async phases with synchronous same-tick `inFlightRef` latches, monotonic `generationRef` staleness checks, workspace/client reset effects, and `StrictMode`-safe `mountedRef` lifecycle management.

### 5. Clipboard diagnostics export (`daemon-status-export.ts`)

- Emit `Tree pressure:` inside `Memory:` when `runtimeMemory.treePressure` is present, including `level`, `source`, `ratio` (or `ratio=n/a` when `source === 'unknown'`), `treeRss`, `rootRss`, `childrenRss`, `available`, `availableSource`, `sampled=X/Y`, and `coverage=complete|partial`.
- Emit a `Performance:` section before `Slow routes (recent 60s):` when `runtime.perf` is present, formatting `Event loop lag`, `Prompt queue wait` (`last=none` when `lastMs === null`), and `ACP pipe inbound` / `ACP pipe outbound`.
- Respect `fresherReport` arbitration so clipboard exports stay aligned with on-screen cards.

### 6. Internationalization & transcript bundle budget

- Add new status/perf keys to `daemon-status-messages.ts` and workspace-stop operation keys to `daemon-ops-messages.ts` across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), preserving Arabic/Russian CLDR plurals and keeping `zh-TW` free of Simplified-only glyphs.
- Both message packs are already stubbed in `TRANSCRIPT_STUBS` (`packages/web-shell/vite.lib.config.ts`), adding zero bytes to exported HTML transcripts.

## Constraints and risks

- **File-size ratchets**: Keep edits to `packages/sdk-typescript/src/daemon/types.ts` and `DaemonStatusDialog.tsx` minimal by placing new types, components, CSS, and tests in dedicated modules.
- **Typography ratchet**: All new CSS modules strictly use `var(--web-shell-text-*, calc(<px> * var(--web-shell-font-scale, 1)))` with zero raw-px `font-size` rules.
- **No fabricated tokens**: `WorkspaceRuntimeStopAction` never constructs or caches stop tokens across conflict errors; every confirmed stop echoes the exact snapshot returned by `runtimeStopOptions()`.

## Validation plan

- SDK type tests (`packages/sdk-typescript/test/unit/daemon-tree-memory-pressure.test.ts`).
- Dedicated Web Shell unit tests:
  - `MemoryPressureTree.test.tsx`
  - `DaemonPerfSummaryCard.test.tsx`
  - `daemon-ops/WorkspaceRuntimeStopAction.test.tsx`
  - `daemon-status-export.tree-perf.test.ts`
- Existing contract & i18n suites: `daemon-status-contracts.test.ts`, `daemon-ops-messages.test.ts`, `i18n.test.ts`, `DaemonStatusOverviewSections.memory.test.tsx`, `daemon-status-export.test.ts`, `raw-px-font-size-ratchet.test.ts`.
- Repository gates: `npm run build`, `npm run typecheck`, Prettier, Oxlint/ESLint, and `ts-file-size-ratchet` / test-file-size checks.
- Isolated Chromium desktop + mobile (390px) visual/interaction verification against the built Web Shell bundle.

## Acceptance criteria

- `DaemonTreeMemoryPressure` is exported from `@qwen-code/sdk`, `@qwen-code/sdk/daemon`, and `@qwen-code/web-shell/daemon-react-sdk`, and attached as `DaemonStatusReport['runtime']['memory']['treePressure']`.
- `MemoryPressureCard` renders complete, partial-coverage (`coverageComplete === false`), `source === 'unknown'`, and missing `treePressure` states accurately in all 5 locales.
- `DaemonPerfSummaryCard` renders event loop lag, prompt queue wait (with `—` for `lastMs === null`), and ACP pipe throughput in Metrics without disrupting chart sync or group chips, and omits itself when `runtime.perf` is absent.
- `WorkspacesCard` exposes `WorkspaceRuntimeStopAction` only for eligible non-primary trusted workspaces on capable clients, enforces two-step preflight + token confirmation, prevents same-tick duplicate calls, surfaces blockers and 409 conflicts clearly, and refreshes status on stop.
- `formatDaemonDiagnosticsSummary` exports `treePressure` and `runtime.perf` accurately and omits them cleanly for older daemons.
