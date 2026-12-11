# Web Shell Daemon Status: Rich Diagnostics and Overview Hierarchy

[English](daemon-status-diagnostics-and-hierarchy.md) | [简体中文](daemon-status-diagnostics-and-hierarchy.zh-CN.md)

Status: Implemented and verified. Baseline: `origin/main` `0b8cc44f857` (2026-12-10).

## Problem

`GET /daemon/status` (`packages/cli/src/serve/daemon-status.ts`) already computes and returns rich diagnostic data across `summary` and `full` payloads, yet `DaemonStatusDialog` in `packages/web-shell` silently drops a large portion of those fields:

1. **Missing Overview health & resource signals**:
   - `runtime.memory` (root memory `pressure`, ACP child aggregate RSS and sampling coverage `sampled / activeAcpChildren`, child V8 `heap` high-water marks) and `limits.memory` (effective vs. available budget, `childHeap` mode / ceiling / max concurrency / refusals, `insufficientMemory`).
   - `runtime.transport.streamOccupancy` per-surface (`bySurface`) and per-listener (`byListener`) breakdowns paired with `limits.maxSseConnectionsPerListener`, leaving operators blind to what filled the SSE admission cap.
   - `runtime.nativeScanner` availability, disabled state, retirement, and `expectedPackage` / `retiredReason`.
   - Multi-workspace `report.workspaces` and per-workspace `runtime.channelWorkers` (the dialog only surfaced the primary workspace's `runtime.channelWorker`).
   - Adjacent naming between `runtime.channel` (the ACP child channel) and `runtime.channelWorker` (messaging channel worker), which in Chinese both read as "通道" (`ACP 通道` vs. `通道 Worker`).
2. **Missing Diagnostics tab details**:
   - When `daemon_log_degraded` fires, the daemon issue explicitly instructs operators to `"inspect full status for details."`, yet `FullDetail` did not render `daemon.logHealth`, `daemon.logMode`, `daemon.logPath`, `daemon.logDroppedRecords`, `daemon.logDroppedBytes`, or `daemon.logIssues`.
   - `daemon.startup` (`processToListenMs`, `runQwenServeToListenMs`, `preheat`) was omitted.
   - `full.sessions` omitted `workspaceCwd`, `currentModelId`, `currentApprovalMode`, `eventRingBytes`, `eventRingEvictedEvents`, `maxJournalBytes`, and `lastSeenAt`.
3. **Noisy Overview first screen**:
   - The Overview tab opened with the full editable `Connections` form at the top-left even when already connected, followed by static `Security`, `Limits`, and `Capabilities` cards that competed with live health and resource pressure.

## Goals

- Surface all high-value backend diagnostic fields already present on `DaemonStatusReport` without any backend protocol changes.
- Preserve strict backward compatibility with older daemons that omit additive optional fields, never rendering unsampled values as misleading zeros (such as `0 B` for unsampled ACP children).
- Streamline Overview hierarchy so live health, memory pressure, transport/stream occupancy, daemon summary, and multi-workspace status appear first, while keeping connection switching and static configuration one click away.
- Keep `DaemonStatusDialog.tsx` modular and lean by extracting formatting helpers, Overview diagnostic sections, and Diagnostics tab rendering into sibling modules, avoiding conflicts with parallel polling/toolbar and chart-interaction work.
- Provide full i18n coverage across all shipped Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with RTL-safe styling and accessibility attributes.

## Scope Boundaries

- Purely frontend changes in `packages/web-shell` plus this bilingual design documentation.
- **Explicitly out of scope** (handled by parallel PRs):
  - Backend `/daemon/status` routes or response shapes.
  - Global polling / `App.tsx` / `WebShellSidebar.tsx` / top toolbar pause or copy-diagnostics controls.
  - `SvgLineChart.tsx`, `SvgLineChart.module.css`, or `MetricsCharts` cursor linking and touch interactions.

## Design

### Module Split

To keep `DaemonStatusDialog.tsx` small, readable, and conflict-free:

- `packages/web-shell/client/components/dialogs/daemon-status-format.ts`: Pure formatting and extraction utilities (`formatUptime`, `formatDurationMs`, `formatBytes`, `formatMegabytes`, `formatCount`, `formatPercent`, `formatPressureRatio`, `formatPathTail`, `resolveRelativeAnchorMs`, `formatRelativeAge`, `channelWorkerState`, `extractProblemCells`).
- `packages/web-shell/client/components/dialogs/daemon-status-ui.tsx`: The single presentation shell shared by all three views — `Card`, `Row`, `InfoHint`, the one `levelClass` level→badge map, and `enumLabel` for backend enum tokens. Sharing it is what keeps a report level from rendering in two different colours across tabs.
- `packages/web-shell/client/components/dialogs/daemon-status-messages.ts`: The five `DAEMON_STATUS_MESSAGES_*` packs (`EN`, `ZH`, `ZH_TW`, `RU`, `AR`) that the locale catalogs spread. **This is where a new `daemon.*` label belongs** — editing `i18n-*.ts` directly bypasses the packs and the stub below.
- `packages/web-shell/client/components/dialogs/daemon-status-messages.transcript-stub.ts`: Empty exports of the same names, substituted for the catalog in transcript builds via the `TRANSCRIPT_STUBS` entry in `packages/web-shell/vite.lib.config.ts`, so exported session HTML does not carry the interactive catalog. The export sets must stay in sync; `daemon-status-contracts.test.ts` pins both the mapping and the export-set parity.
- `packages/web-shell/client/components/dialogs/DaemonStatusOverviewSections.tsx`: Dedicated Overview subcomponents (`MemoryPressureCard`, `StreamOccupancyBreakdown`, `NativeScannerRow`, `WorkspacesCard`, `ChannelWorkersCard`, `StaticConfigCollapsibleSection`).
- `packages/web-shell/client/components/dialogs/DaemonStatusDiagnosticsDetail.tsx`: Extracted and enhanced `FullDetail` view covering `Logging & startup`, enhanced `Sessions`, `Workspace Diagnostics`, and `Auth`.
- `packages/web-shell/client/components/dialogs/DaemonStatusDialog.tsx`: Integrates collapsible connection controls, primary-first Overview ordering, and delegates rendering to the extracted modules while leaving toolbar, overload card, polling, `InfoHint`, and `MetricsCharts` untouched.

### 1. Overview Diagnostic Fields

#### Memory Pressure and ACP Child Memory (`MemoryPressureCard`)

- Rendered when `runtime.memory` or non-null `limits.memory` is present. When both are absent (older daemon), the Runtime card retains the legacy `Memory (RSS / heap)` row and no extra card is rendered.
- **Root pressure (`runtime.memory.pressure`)**:
  - Displays a level badge (`normal` -> ok, `soft`/`hard` -> warning, `critical` -> error; `source === 'unknown'` with `normal` -> muted/unavailable).
  - Formats ratio to one decimal place (`(ratio * 100).toFixed(1)%`) alongside the denominator source (`rss` / `heap`) and mode (`observe` / `off`), matching the backend's rounding contract. When `source === 'unknown'`, omits any synthetic percentage and displays an unknown-source indicator instead.
- **Main process memory**: Always displays `runtime.process.rss` / `runtime.process.heapUsed`.
- **ACP child aggregate memory (`runtime.memory.children`)**:
  - When `activeAcpChildren === 0` and `(children?.sampled ?? 0) === 0`, displays a "no active children" state instead of `0 B`.
  - When `activeAcpChildren > 0` and `(!children || children.sampled === 0)`, explicitly displays "Not sampled (`0 / N`)" so operators never mistake unsampled children for `0 B`.
  - When `children.sampled > 0`, displays `formatBytes(children.rssBytes)` paired with the sampling coverage (`sampled / activeAcpChildren`).
- **Child heap high-water marks (`children.heap`)**:
  - Rendered only when non-null: displays `peakOldGenerationBytes`, `peakLiveSetBytes` (annotated when `majorGcCount === 0 && peakLiveSetBytes === 0` so an unobserved major GC is not read as a measured zero), and a warning note if `unclassifiedSpaceNames` is non-empty.
  - When `heap.reported !== children.sampled`, the peak row is annotated `(reported/sampled)` — the denominator is `sampled`, not `activeAcpChildren` — so one child's high-water mark is not read as the pool's.
  - `majorGcCount` and `majorGcMs` are two **independent** maxima (across a paired bridge's engines, then across workspaces), so the row is labelled `Child major GC (max count / max time)` and renders `count / time` rather than fusing them into `count (time)`.
- **Enum localization**: the pressure basis/mode, `budgetSource` (`flag`/`derived`), `availableMemorySource` (`constrained`/`host`) and `childHeap.mode` (`off`/`observe`/`admit`/`enforce`) all go through `enumLabel`, which falls back to the raw token when a newer daemon sends a value this build has no label for.
- **Memory budget and child admission policy (`limits.memory`)**:
  - Displays a prominent warning callout when `insufficientMemory === true`.
  - Displays `effectiveBudgetMb / availableMemoryMb` with source indicators (`budgetSource`, `availableMemorySource`).
  - When `childHeap` is non-null, displays `mode`, `maxConcurrentChildren` (rendering "Not modeled" for `null` under `off`, distinct from `0`), `perChildCeilingMb` ("Not modeled" when `null`), and `refusals` (warning-highlighted when `> 0`).

#### Stream Occupancy Breakdown (`StreamOccupancyBreakdown`)

- Preserves the existing `SSE admission (used / cap)` row contract (`total / cap` when `streamOccupancy` exists; bare `cap` when `streamOccupancy` is omitted by older daemons).
- Renders a compact breakdown inside the Transport card when `bySurface` has non-zero entries, `byListener` has non-zero entries, or `limits.maxSseConnectionsPerListener` is populated:
  - Expanded by default when any stream is active (`total > 0` or any non-zero surface/listener); collapsed by default when idle with listener caps only.
  - Lists active non-zero surfaces (`surface: count`, descending by count) and per-listener usage paired with per-listener caps (`listener: count / cap`, or `listener: count` when caps are omitted, or `unlimited` when a listener cap is `null`).

#### Native Scanner Health (`NativeScannerRow`)

- Rendered inside the Runtime card only when `runtime.nativeScanner` is present.
- Distinguishes five states: `disabled` (neutral), `available` (ok), `retired` (warning), `!available && sessionScanShipped` (warning fallback to JS), and `!available && !sessionScanShipped` (neutral JS scanner on ripgrep-only platforms, honoring the SDK contract that `sessionScanShipped: false` does not imply an unsupported platform).
- Surfaces `expectedPackage` and `retiredReason` when available.

#### Multi-Workspace and Per-Workspace Channel Workers (`WorkspacesCard`, `ChannelWorkersCard`)

- `WorkspacesCard` renders when `report.workspaces` is non-empty, showing workspace count, name/path tail, `Primary` and `Trusted` / `Untrusted` badges, and a front-truncated full path (`title` exposes full path on hover).
- `ChannelWorkersCard` renders when `runtime.channelWorkers` is non-empty, listing each workspace's worker state (including exit code / signal), connected channels (and `connected / requested` when partial), restart count (when `> 0`), and error message. When `runtime.channelWorkers` is absent or empty, the Runtime card keeps the single-workspace `runtime.channelWorker` rows (also surfacing connected channels when non-empty).

#### Terminology Clarity (`runtime.channel` vs. `runtime.channelWorker`)

- Keeps `daemon.runtime.channel` explicitly labeled as `ACP channel` / `ACP 通道` across all locales and refines `daemon.runtime.channelWorker` in Chinese/localized packs (e.g., `zh-CN`: `消息通道 Worker`, `zh-TW`: `訊息通道 Worker`) so the ACP child channel and messaging channel worker cannot be confused when adjacent.

### 2. Diagnostics Tab Details

#### Logging & Startup Card

- Rendered at the top of the Diagnostics tab whenever `daemon` carries any logging field (`logHealth`, `logMode`, `logPath`, `logIssues`, `logDroppedRecords`, `logDroppedBytes`) or a populated `daemon.startup`. Omitted for older daemons sending neither.
- Rendered **outside** the `fullReport?.full` gate: `logHealth`/`logMode` are summary fields, and a degraded daemon is exactly when the `detail=full` fetch times out.
- **Split sourcing, so a cached full cannot shadow a fresher poll.** The summary-owned fields (`logHealth`, `logMode`, `startup`) come from the same freshness arbitration the overload card uses, but only when that side actually carries them — on a timestamp tie, or against a daemon whose summary predates these fields, the cached full is the only source and blanking the card there would lose information rather than freshness. The `detail=full`-only rows (`logPath`, `logIssues`, dropped counters) always come from the cached full, so a fresh summary poll does not blank them, and each keeps its own `!== undefined` guard.
- Closes the `daemon_log_degraded` UX contract gap by displaying log health badge (`ok` / `degraded`), log mode, front-truncated log path with hover full path, dropped records/bytes (highlighted when `> 0`), and all `logIssues` codes.
- When `daemon.startup` is present, displays `processToListenMs`, `runQwenServeToListenMs`, and `preheat` status badge, duration, and error message.

#### Enhanced Active Sessions List

- Extends each row in `full.sessions` with:
  - Front-truncated `workspaceCwd` (hover shows full path).
  - `lastSeenAt` rendered as compact relative age anchored to `report.generatedAt` (falling back to `Date.now()` when `lastSeenAt` exceeds `generatedAt`), with exact local timestamp on hover (`title`).
  - Optional metadata badges/items when reported: `currentModelId`, `currentApprovalMode`, `eventRingBytes` (paired with warning-highlighted `eventRingEvictedEvents` when `> 0`), and `maxJournalBytes`.

### 3. Overview Information Hierarchy

- **First-screen ordering**: Health and live runtime cards appear first (`Runtime`, `Memory & pressure`, `Transport`, `Daemon`, `Workspaces`, `Channel workers`).
- **Connection card collapse/auto-expand**:
  - When `!connectionsOnly && !connectionFailed`, the Connections card renders compactly (current target, connection state, and a `Change connection` button with `aria-expanded`) after the primary live cards; expanding reveals saved connections and the target/token form. Collapsing retires any in-flight same-target probe and clears a shown validation error.
  - **Expansion is latched, never derived.** A force-open condition (outage, failed poll, typed error) sets `connectionExpanded` and it stays set when the condition clears; only `Hide` closes it. Deriving visibility from `connectionFailed` alone unmounted the form on the recovery edge mid-entry, dropping focus and the rest of a typed token.
  - **One DOM slot, promoted with CSS.** The card is always the last grid child and gets `.connectionCardFirst` (`order: -1`) while failed. The class is scoped to the Overview grid: the dialog shell is a flex column too, so an unscoped `order` would hoist the card above the remote-access settings on the Connections page. Rendering it in two mutually exclusive slots remounted every unkeyed sibling on a poll flip, losing focus, typed input, card expansion and scroll.
  - When `connectionFailed` (offline, load failure, or stale poll error) or `connectionsOnly` (`DaemonConnectionsSettings`), the connection controls remain expanded by default (and when `connectionFailed` on Overview, the card moves to the front of the grid so repair is immediate).
  - Outside `StandaloneContext`, neither toggle nor form is rendered.
- **Collapsible static configuration section**:
  - Groups `Security`, `Limits`, and `Capabilities` into a bottom full-width collapsible section (`Configuration & capabilities`) collapsed by default.
  - Its trigger header (`aria-expanded` / `aria-controls`) shows a compact summary (auth status and capability feature count) so key facts remain scannable without expanding; clicking reveals all three full cards unchanged.

## Constraints and Risks

- **File-size ratchet and merge isolation**: Extracting pure helpers and UI sections into sibling files keeps `DaemonStatusDialog.tsx` well below `scripts/ts-file-size-ratchet.json` limits and prevents textual conflicts with parallel PR 1 (toolbar/polling) and PR 3 (`SvgLineChart` / `MetricsCharts`).
- **Existing test assertions**: Existing unit tests that directly queried `#daemon-connection-address` / `#daemon-connection-token` in healthy connected mode or asserted on `Limits`/`Capabilities` content without expanding must be updated to click the explicit expand triggers first, while preserving full coverage of probe abort/timeout/token safety and auto-expand on failure.
- **RTL and Traditional Chinese constraints**: All new CSS rules use logical properties and leave existing `.slowRoutes*` RTL contracts untouched. `zh-TW` entries must pass the `SIMPLIFIED_ONLY_GLYPHS` corpus test in `i18n.test.ts`.
- **Disclosure ARIA**: `aria-controls` is set only while expanded, at all three toggles (config section, stream breakdown, connection switcher); a collapsed toggle must not advertise an IDREF to an unmounted panel.
- **Locale-independent numbers**: `formatCount` groups explicitly rather than via `toLocaleString()`, which follows the host OS locale; `formatDurationMs` truncates sub-minute values (rounding printed 59_999 ms as `60.0s`), and `formatMegabytes` picks the unit from the rounded value (1023.6 MB is `1.0 GB`, not `1024 MB`).
- **Arabic counted titles**: `featuresCount`, `workspaces.titleCount` and `channelWorkers.titleCount` route through the repo's `arPlural` CLDR helper — a real daemon advertises 60–157 features, which is the `many` class requiring a singular counted noun.
- **Listener dimension naming**: the per-listener breakdown groups by listener identity (`primary` / `local-control` / `remote-access`), so the zh-CN/zh-TW headings name the listener, not a port.
- **ErrorBoundary preservation**: Extracting `FullDetail` into `DaemonStatusDiagnosticsDetail` retains the Diagnostics tab's `ErrorBoundary` isolation so malformed `detail=full` payloads still contain crashes to the Diagnostics tab.

## Validation Plan and Acceptance Criteria

- **Unit tests** (`DaemonStatusDialog.test.tsx`, `i18n.test.ts`, `rtl-code-direction.css.test.ts`, plus `scripts/tests/ts-file-size-ratchet.test.js`):
  - Legacy daemon fallback: absent `runtime.memory`, `limits.memory`, `streamOccupancy`, `nativeScanner`, `workspaces`, `channelWorkers`, `daemon.log*`, `daemon.startup`, and optional session fields render cleanly without errors or fake zeros.
  - Memory pressure card: normal/soft/hard/critical/unknown pressure states, unsampled active ACP children warning (no `0 B`), sampled coverage `sampled / active`, child heap high-water marks (including zero-GC handling and unclassified spaces), budget & `childHeap` policy, and `insufficientMemory` callout.
  - Transport stream occupancy: non-zero surface breakdown, per-listener occupancy/cap pairs, idle collapsed behavior, and legacy cap-only parity.
  - Native scanner states: available, disabled, retired with reason, unavailable fallback with `expectedPackage`, and `sessionScanShipped: false` non-warning state.
  - Multi-workspace & per-workspace `channelWorkers`: workspace list with primary/trusted badges, per-workspace worker states/channels/restarts/errors, and clear `ACP channel` vs. messaging channel worker labeling.
  - Diagnostics tab: degraded log health/mode/path/dropped counts/issues, startup timing & preheat status/error, and enhanced session fields (`workspaceCwd`, `currentModelId`, `currentApprovalMode`, `eventRingBytes`, `eventRingEvictedEvents`, `maxJournalBytes`, `lastSeenAt`).
  - Overview hierarchy: healthy connection form collapsed by default with `aria-expanded` toggle, automatic expansion on failure/outage and in `DaemonConnectionsSettings`, and `Configuration & capabilities` summary header + expand/collapse toggle.
  - i18n parity test across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), including `SIMPLIFIED_ONLY_GLYPHS` verification for `zh-TW`.
- **Repo gates**: `npm run build`, `npm run typecheck`, `npm run lint`, Prettier check, and `scripts/tests/ts-file-size-ratchet.test.js` all pass in the isolated worktree.
