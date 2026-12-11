# Web Shell Daemon Status Lightweight Polling, Sidebar Health Indicator, and Diagnostics Controls

[English](daemon-status-polling-and-health-indicator.md) | [简体中文](daemon-status-polling-and-health-indicator.zh-CN.md)

Status: implemented (PR 1 of the Web Shell Daemon Status improvements).

## Problem

Three operational gaps existed around `GET /daemon/status` in Web Shell:

1. **Duplicate and heavy 5 s polling.** `App.tsx` ran `useDaemonOverloadPause`, polling `GET /daemon/status?detail=summary` every 5 seconds while visible solely to read `runtime.loadAdmission.overloaded`, even though the default `summary` response copies and serializes up to 180 time buckets of `runtime.metrics.series` plus slow-route aggregations. Opening `DaemonStatusDialog` started a second independent 5 s `summary` poller, doubling status traffic. Opening the dialog also unconditionally prefetched `loadUsageDashboard({ range: 'today' })`, adding transcript-replay load even when the daemon was already overloaded or in an error state.
2. **Invisible daemon health in the sidebar.** The sidebar footer's Daemon Status entry was a static icon. Non-overload warnings and errors (such as degraded logging, pending permissions, failed channel restores, or retired native scanners) stayed hidden unless the operator explicitly opened the status dialog.
3. **Missing operator controls in the status toolbar.** Operators could not pause the 5 s refresh while reading fast-moving counters or charts, and copying diagnostics was only available inside the overload card rather than permanently from the dialog toolbar.

## Goals

- Add a backwards-compatible `?metrics=0` (`0 | 1 | false | true`) query flag to `GET /daemon/status` so background health polling skips `runtime.metrics` (`series` and `slowRoutes`) collection and serialization while preserving default behavior when omitted.
- Coordinate the App-level lightweight health poller and `DaemonStatusDialog`'s full-summary poller so opening the dialog never produces two concurrent 5 s polling loops, while preserving `document.hidden` pausing, in-flight deduplication, and error freshness bounds.
- Skip automatic usage-dashboard prefetch when opening `DaemonStatusDialog` while overloaded, when opening directly to the `metrics` tab, or when the daemon status is `error` (keeping on-demand loading when the user switches to the Usage tab).
- Reuse the single App-level lightweight health poll to render a clean warning/error status dot or compact issue-count badge and localized accessible summary on the sidebar's `daemonStatus` button.
- Add persistent toolbar controls to `DaemonStatusDialog`: Pause/Resume auto-refresh (with clear paused indicator and working manual Refresh) and Copy diagnostics (formatting a complete, credential-redacted plain-text summary of `report` and loaded `fullReport`).

## Scope boundaries

- **Not in this PR (reserved for parallel PR 2 and PR 3):**
  - Restructuring Overview card collapse hierarchy or adding multi-workspace, memory, or log detail cards (PR 2).
  - Cross-chart cursor synchronization, shared time axis, or mobile touch gesture updates in `SvgLineChart.tsx` / `MetricsCharts` (PR 3).
- **Backwards compatibility with older daemons:** `GET /daemon/status` without `metrics` behaves identically to before; older daemons that ignore `?metrics=0` continue returning standard summary responses, which the lightweight client consumes without error.
- **Route ownership:** `GET /daemon/status` remains a **process-global** route in both the runtime Express app (`packages/cli/src/serve/routes/daemon-status.ts`) and the cold-window bootstrap Express app (`packages/cli/src/serve/run-qwen-serve.ts`), governed by the same `bearerAuth`, Host allowlist, and CORS policy. Both routes share `parseDaemonStatusQuery` so validation semantics match across startup and steady state.

## Design

### 1. Lightweight `GET /daemon/status` query option

- `packages/cli/src/serve/daemon-status.ts` adds `parseDaemonStatusIncludeMetrics` (`undefined | '1' | 'true'` -> `true`; `'0' | 'false'` -> `false`; anything else invalid) and `parseDaemonStatusQuery` (validating both `detail` and `metrics`, returning `400` with `code: 'invalid_detail'` or `code: 'invalid_metrics'`).
- `BuildDaemonStatusOptions` adds optional `includeMetrics?: boolean` (default `true`). When `includeMetrics === false`, `buildDaemonStatusResponse` skips calling `getMetricsSeries()` and `getSlowRoutes()` completely and omits `runtime.metrics`, while still computing `status`, `issues`, `runtime.loadAdmission`, and all cheap counters.
- Both `registerDaemonStatusRoutes` (runtime) and `createBootstrapServeApp` (bootstrap) validate requests through `parseDaemonStatusQuery`.
- `packages/sdk-typescript` adds `DaemonStatusRequestOptions` (`{ includeMetrics?: boolean }`) and `daemonStatusQuerySuffix` in `query-suffixes.ts`, keeping `DaemonClient.ts` within its line-count ratchet (`<= 11149` lines). `client.daemonStatus('summary', { includeMetrics: false })` emits `GET /daemon/status?metrics=0`; omitting `options` or passing `includeMetrics: true` keeps the wire URL unchanged.

### 2. Shared polling lifecycle and usage-prefetch guard

- `packages/web-shell/client/daemon/workspace/hooks/useDaemonHealthSummary.ts` owns the App-level lightweight poller (`actions.loadDaemonStatus('summary', { includeMetrics: false })` every 5 s) with `document.hidden` gating, mount + interval in-flight deduplication, freshness bounds (`status`/`issueCount`/`diskSpace`/`pollOverloaded` drop when disabled or errored), a `suspended` flag, and a `syncSummary` callback.
- `useDaemonOverloadPause` delegates its polling to `useDaemonHealthSummary`, forwards `suspended`, and exposes `healthStatus`, `issueCount`, `diskSpace`, and `syncSummary` alongside its existing overload outputs.
- `App.tsx` tracks whether `DaemonStatusDialog` is actively polling via `onPollingActiveChange` (suspending the outer lightweight poll only while `activePanel === 'status'` and the dialog's inner poller is live, and resuming immediately if the operator clicks Pause refresh or if the dialog's ErrorBoundary unmounts the inner poller), gates sidebar health indicator props alongside overload/disk alerts in `managedMode`, and passes `onSummarySync={syncDaemonSummary}` to `DaemonStatusDialog`. While the dialog's poller is running, the outer lightweight poller stops completely and every settled `summary` poll (or error) from the dialog is synced back so the sidebar health badge, disk alerts, and overload state stay live with a single 5 s request stream. Closing the dialog, pausing dialog auto-refresh, or hitting a render error in the dialog restores the lightweight background poll so health/overload monitoring never freezes.
- Inside `DaemonStatusDialog`, the background `loadUsageDashboard({ range: 'today' })` prefetch decides at most once per daemon origin and skips prefetching when `overloadHint` is set, `initialTab === 'metrics'`, `liveLoadAdmission?.overloaded === true`, or `report.status === 'error'`. Switching to the Usage tab still mounts `UsageDashboardTab`, which loads usage on demand.

### 3. Sidebar health indicator

- `packages/web-shell/client/components/sidebar/DaemonHealthIndicator.tsx` (with `DaemonHealthIndicator.module.css`) renders the `footerItems.has('daemonStatus')` trigger button, extracted from `WebShellSidebar.tsx` to keep `WebShellSidebar.tsx` within its size ratchet ceiling (`12124`).
- When `healthStatus` is `undefined` or `'ok'`, the button renders identically to before (icon only in footer, label in rail overflow menu, no badge, no `data-daemon-health`, `title`/`aria-label` equal to `sidebar.daemonStatus`).
- The badge reflects the `detail=summary` rollup only. Full-only issue codes (`preflight_error`, `mcp_budget_exhausted`, `mcp_budget_warning`, `workspace_status_unavailable`) come from `pushFullIssues` under `detail === 'full'`, which queries eight workspace status sections; computing them on the 5 s cadence would restore the cost this PR removes. A daemon whose only problem is full-only therefore shows a clean badge even after the panel is opened and its `full` fetch lands — full-only issues appear inside the dialog's Issues card, because only `summary` polls sync back to the sidebar. This is a disclosed limitation of the lightweight poll, not a claim of full health.
- When `healthStatus` is `'warning'` or `'error'`, the button updates `title` and `aria-label` via `sidebar.daemonStatusSummary` / `sidebar.daemonStatusLevelOnly`, sets `data-daemon-health`, and renders a decorative `<small aria-hidden="true">` count pill (capped at `9+`) or status dot using `--warning-color` / `--error-color` mixed with `--sidebar-background` for light/dark theme contrast. Using `<small>` avoids matching `.moreMenu .collapseButton > span` in the rail overflow menu, and logical CSS properties preserve RTL layout.

### 4. Dialog toolbar pause/resume and redacted diagnostics copy

- `DaemonStatusDialog` adds an `autoRefreshPaused` toggle button (`aria-pressed`) in `.toolbarActions`. Pausing clears the 5 s `setInterval` and shows a paused notice chip (`daemon.autoRefreshPaused`); manual Refresh still triggers both `summaryReload()` and `fullReload()`. Resuming restarts the interval and performs an immediate catch-up `summaryReload()` when visible and not already in flight.
- A persistent toolbar `Copy diagnostics` button calls `formatDaemonDiagnosticsSummary` in `packages/web-shell/client/components/dialogs/daemon-status-export.ts` and writes to the clipboard with `writeClipboardText` + `useCopiedFlash` + `warnClipboardWriteFailure`. The export must emit every one of these sections: generated/full timestamps, effective status (with the raw summary/full readings), version, PID/mode/uptime, workspace path, daemon identity, logging mode/health, all active issues (including live overload/disk issues folded out of the inline Issues card, excluding recovered stale ones), runtime counters/activity/ACP channel/channel worker/native scanner, load admission, memory, disk space, transport and rate limits, slow routes, security & limits, and the loaded `full` overview.
- Live readings (load admission, disk space, logging mode/health) come from whichever of `report`/`fullReport` has the newer `generatedAt`, never from the full report merely because it exists. A strictly newer valid timestamp wins; on a tie or an unparseable summary timestamp the live summary is kept unless its poll errored, in which case the full report is the last coherent reading. The export and the dialog's overload card share one comparator (`isFullReportFresher`) and the dialog forwards its summary poll-error flag, so the clipboard cannot show a healthier reading than the card.
- `sampledAtMs === 0` is the "no sample yet" sentinel for both load admission and disk space: the export prints `not yet sampled` instead of presenting the placeholder zeros as measured readings.
- `redactDiagnosticText` is driven by one credential-name vocabulary and one value matcher rather than per-entrance rules, so `key: value`, `key=value` and `"key":"value"` are covered by construction for HTTP header names, JSON fields and env/assignment keys alike. Names are matched by class rather than by an endless spelling list: the explicit list, the `<prefix>_<suffix>` compound rule, and a segment rule mirroring the repo's own `SECRET_ENV_NAME_RE` authority (`scripts/verify-pr-bwrap-host.mjs`) cover any `*_TOKEN`/`*_SECRET`/`*_PASSWORD`/`*_API_KEY`/`*_JWT`/`*_CREDENTIAL`/`*_COOKIE`/`*_AUTH`/`*_KEY` name plus that authority's separator-less exceptions (`PGPASSWORD`, `MYSQL_PWD`); a dangling quote terminates at end of line, so a cut-off value followed by more log lines still redacts. Trailing Digest/AWS4/OAuth parameters are redacted only inside a clause anchored at a real auth header key, never on a line that merely mentions the scheme word. It preserves a non-secret auth scheme word, redacts credentials under any URL scheme's userinfo, covers query-string signature parameters, JWTs and common provider token prefixes (`ghp_`, `github_pat_`, `glpat-`, `npm_`, `AKIA`/`ASIA`, `sk-`, `xox*-`), and leaves ordinary prose such as `Basic authentication failed` byte-identical. Raw `full.workspace.<section>.data` is never serialized, and string summary entries whose keys look credential-bearing are omitted while keeping booleans/numbers (e.g., `tokenConfigured`). Residual boundary: a secret under a name that is not a credential word at all, or in unmarked free-form prose, is not detectable heuristically; dropping issue bodies entirely would remove the diagnostic text this export exists to share.
- All seven new i18n keys (`daemon.pauseRefresh`, `daemon.resumeRefresh`, `daemon.autoRefreshPaused`, `daemon.copyDiagnostics`, `daemon.diagnosticsCopied`, `sidebar.daemonStatusSummary`, `sidebar.daemonStatusLevelOnly`) are added across all five shipped catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), with `en`/`zh-CN`/`ru` isolated behind `daemon-status-controls-messages.{ts,transcript-stub.ts}` in `vite.lib.config.ts` so `--mode transcript` HTML exports incur zero bundle growth.

## Design decisions and rationale

- **Query flag (`?metrics=0`) instead of a new route:** Keeps one consolidated status contract, reuses existing auth/telemetry exclusion (`GET /daemon/status`), and degrades cleanly against older daemons that ignore unknown query parameters.
- **Suspend-and-sync rather than global dialog context:** Passing `suspended` and `onSummarySync` keeps `DaemonStatusDialog` usable standalone (in tests and external embeds) without mandatory extra providers while guaranteeing zero duplicate 5 s requests inside `App`.
- **Deferring usage-prefetch decision until the first report settles (unless already disqualified by `overloadHint` or `initialTab === 'metrics'`):** Prevents firing a heavy usage scan during the brief window before `liveLoadAdmission?.overloaded` or `report.status === 'error'` is known.
- **Extracting new modules (`useDaemonHealthSummary.ts`, `useAppDaemonHealth.ts`, `DaemonHealthIndicator.tsx`, `daemon-status-export.ts`):** Keeps `App.tsx`, `WebShellSidebar.tsx`, `DaemonClient.ts`, `types.ts`, and `run-qwen-serve.ts` safely within the TypeScript production file-size ratchet and isolates formatting/redaction logic for direct unit testing.

## Constraints and risks

- **Ratchet ceilings:** `DaemonClient.ts` (`11149` lines), `WebShellSidebar.tsx` (`12124`), `types.ts` (`6991`), `App.tsx` (`31354`), and `run-qwen-serve.ts` (`11878`) have narrow or zero headroom; query encoding, App health coordination, and UI components live in dedicated modules to keep all PR-touched files within limits.
- **Older daemons:** Daemons predating `?metrics=0` ignore the parameter and return the full `summary` payload; the lightweight client remains structurally compatible because `runtime.metrics` is optional.
- **Best-effort pattern redaction:** Regex redaction covers common header, query, key-value, URL, JWT, and provider token shapes, and never touches client-stored tokens (`getDaemonToken` / `connectionToken`), though arbitrary unstructured secrets without recognizable markers cannot be detected heuristically.

## Validation plan

- **Backend unit and route tests:** `packages/cli/src/serve/daemon-status-metrics-query.test.ts` and `packages/cli/src/serve/run-qwen-serve.test.ts` verify strict `metrics` parsing, `getMetricsSeries`/`getSlowRoutes` skip assertions on `metrics=0|false` (for both `summary` and `full`), preservation of `status`/`issues`/`loadAdmission`/`diskSpace`/`perf`/`logMode`, default backward compatibility, `400 invalid_metrics`, and bootstrap route parity.
- **SDK tests:** `packages/sdk-typescript/test/unit/DaemonClient.test.ts` and `daemon-public-surface.test.ts` verify query string emission and exported type surface.
- **Web Shell tests:** `useDaemonOverloadPause.test.ts`, `DaemonHealthIndicator.test.tsx`, `WebShellSidebar.overload-strip.test.tsx`, `daemon-status-export.test.ts`, `DaemonStatusDialog.toolbar.test.tsx`, `AppDaemonHealthWiring.test.tsx`, and `i18n.test.ts` verify lightweight polling, suspension + sync + resume, usage-prefetch skipping, sidebar badge rendering and labels, pause/resume controls, credential redaction on copy, and 5-locale i18n parity.
- **Repository gates:** `scripts/tests/ts-file-size-ratchet.test.js`, `.github/scripts/check-test-file-size.mjs`, `npm run build`, `npm run typecheck`, `npm run lint`, and Prettier formatting check.

## Acceptance criteria

- Background Web Shell polling calls `GET /daemon/status?metrics=0` and the server skips `getMetricsSeries()` and `getSlowRoutes()`.
- Opening `DaemonStatusDialog` suspends the App-level lightweight poller and syncs dialog `summary` outcomes back to `App`, leaving at most one 5 s status polling loop active.
- Opening `DaemonStatusDialog` with `overloadHint`, `liveLoadAdmission.overloaded === true`, `initialTab === 'metrics'`, or `report.status === 'error'` does not call `loadUsageDashboard`; clicking the Usage tab still loads on demand.
- Sidebar `daemonStatus` button stays visually clean on `ok`/unset and shows a warning/error badge and localized accessible summary on `warning`/`error` without starting an independent poller.
- `DaemonStatusDialog` toolbar supports Pause/Resume auto-refresh (keeping manual Refresh functional) and persistent redacted Copy diagnostics across all 5 locales.
- All modified files pass the TypeScript file-size ratchet, build, typecheck, lint, formatting, and targeted unit tests.
