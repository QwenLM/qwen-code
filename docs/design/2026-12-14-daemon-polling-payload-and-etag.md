# Daemon Status Polling Payload Slimming and Session Stats/Tasks Conditional ETag

[English](2026-12-14-daemon-polling-payload-and-etag.md) | [简体中文](2026-12-14-daemon-polling-payload-and-etag.zh-CN.md)

Status: Proposed (2026-12-14)

## 1. Problem Statement & Observed Baseline

Profiling a long-running local `qwen serve` v0.30.0 daemon over 12.78 hours exposed two high-frequency polling bottlenecks not covered by any in-flight PR:

1. **`GET /daemon/status` oversized payloads and repeated full-series transfers**
   - Polled 1,162 times (`p50 = 5,000 ms`), returning `200` on every call because `generatedAt` and `uptimeMs` invalidate Express's default weak ETag. Even `?metrics=0` took up to `22.5 ms` locally (`109 ms` peak in logs).
   - `useDaemonHealthSummary` polls `GET /daemon/status?metrics=0` every 5 s and receives `~11.7 KB` per response, of which `~5.4 KB` is the static 200+ item `capabilities.features` list, `~1.4 KB` is static `limits`, `~1.0 KB` is healthy `diskSpace.mounts`, and `~0.6 KB` is `workspaces`. The health poller only consumes `status`, `issues`, `loadAdmission`, and `diskSpace` alert summary.
   - While `DaemonStatusDialog` is open, default `detail=summary` transfers `~113.8 KB` every 5 s; `runtime.metrics.series` (180 buckets at 5 s resolution) accounts for `~101 KB` (`~90%`), re-sending all 180 buckets instead of the single newly appended bucket (`~560 B`).

2. **`GET /session/:id/tasks` and `GET /session/:id/stats` lack conditional GET (`ETag` / `304`)**
   - `GET /session/:id/tasks` (1,774 calls at 4 s cadence) and `GET /session/:id/stats` (903 calls at 5 s cadence, `~6.7 KB` per response) always return `200` with full JSON bodies (`#19597`).
   - Both handlers embed wall-clock derived fields (`durationMs` on `/stats`; `now` and running-task `runtimeMs` on `/tasks`), and `DaemonClient` (`sessionTasks`, `sessionWorkflowTasks`, `sessionStats`) does not enable `conditionalGet: true`.

## 2. Goals & Scope Boundaries

### Goals

- Reduce background daemon health poll payloads from `~11 KB` to about `1 KB` on a healthy host (growing with issues and alerting mounts) without dropping any health rollup signal or disk alert detail.
- Reduce steady-state `DaemonStatusDialog` 5 s poll payloads by transferring only incremental `runtime.metrics.series` buckets while preserving the full 180-bucket local chart window and handling daemon restarts cleanly.
- Enable deterministic weak-ETag / `304 Not Modified` revalidation for `GET /session/:id/stats` and `GET /session/:id/tasks` across both daemon routes and `DaemonClient`, letting `access-log.ts` aggregate steady-state 304 polls automatically.

### Non-Goals & Scope Boundaries

- `GET /usage/dashboard` SWR and caching optimization are intentionally out of scope here because PR `#20583` already covers them alongside core CPU/cache fast paths.
- Standalone session listing conditional GET (`#20586`) and PR watch I/O trimming (`#20587`) are handled in separate PRs.
- Keep changes to `DaemonStatusDialog.tsx` minimal (single option hookup; encapsulate incremental series buffering in `daemon-metrics-series-buffer.ts` and `useDaemonStatusReport.ts`).
- Keep large files (`packages/cli/src/serve/routes/session.ts`, `DaemonClient.ts`, `run-qwen-serve.ts`, `daemon-status.ts`, `types.ts`) strictly within `scripts/ts-file-size-ratchet.mjs` limits by placing new health-envelope, ETag, and buffer logic in small standalone `kebab-case.ts` helper modules.

## 3. Proposed Design

### 3.1 `GET /daemon/status?detail=health` & `?metricsSince=<timestampMs>`

#### Capability Advertisement

- Register always-on baseline feature `daemon_status_lightweight` (`since: 'v1'`) in `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), `capability-parity.ts` (`LEGACY_ONLY`, matching `daemon_status`), and `DAEMON_CHAT_CAPABILITY_MAP` (`[]`).
- Both the ready runtime app and the bootstrap app (`createBootstrapServeApp`) support `detail=health`. The bootstrap app also parses and validates `metricsSince=<timestampMs>`, but has no metrics ring, so it ignores a valid value and never returns `runtime.metrics`; its health envelope carries `runtime.loading`, optional `error`, `activity`, and optional `diskSpace` without `memory.pressure` or `loadAdmission`.

#### Query Parsing & Validation

Extend `parseDaemonStatusQuery` in `packages/cli/src/serve/daemon-status.ts` (delegating `metricsSince` validation to `packages/cli/src/serve/daemon-status-health.ts` and reusing `parseDaemonStatusQuery` in `run-qwen-serve.ts`'s bootstrap `/daemon/status` handler so both paths enforce the exact same contract):

- `detail`: `'health' | 'summary' | 'full'` (default `'summary'`). Invalid values return `400` `{ code: 'invalid_detail', error: 'detail must be one of: health, summary, full' }`.
- `metrics`: unchanged (`0`, `1`, `false`, `true`; invalid returns `400` `invalid_metrics`).
- `metricsSince`: optional scalar string matching `/^\d+$/` whose numeric value satisfies `Number.isSafeInteger(value) && value >= 0`. Rejects negative values, floats, scientific notation, whitespace, empty strings, arrays, and unsafe integers with `400` `{ code: 'invalid_metrics_since', error: 'metricsSince must be a non-negative finite integer' }`.

#### `detail=health` Response Contract

When `detail === 'health'`, the daemon runs the exact same issue rollup as `detail=summary` (workspace availability, session/connection capacity, pending permissions, ACP channel health/quarantine, channel worker health, rate limit hits, log health, memory pressure, load admission, disk space, native scanner, and bootstrap startup/failure state) so `status` and `issues` are 100% equivalent to `detail=summary`. Metrics collection (`getMetricsSeries`, `getSlowRoutes`) is skipped regardless of `metrics` or `metricsSince` query values.

The serialized response (built via `packages/cli/src/serve/daemon-status-health.ts`) omits `capabilities`, `limits`, `workspaces`, `security`, `runtime.sessions`, `runtime.permissions`, `runtime.channel`, `runtime.channelWorker`, `runtime.channelWorkers`, `runtime.transport`, `runtime.rateLimit`, `runtime.perf`, `runtime.metrics`, `runtime.nativeScanner`, and `runtime.process`, returning only:

```json
{
  "v": 1,
  "detail": "health",
  "generatedAt": "2026-12-14T14:00:00.000Z",
  "status": "ok",
  "issues": [],
  "daemon": {
    "pid": 12345,
    "uptimeMs": 46000000,
    "qwenCodeVersion": "0.30.0",
    "runId": "<uuid>"
  },
  "runtime": {
    "loading": false,
    "activity": {
      "activePrompts": 0,
      "pendingPrompts": 0,
      "queuedPrompts": 0,
      "lastActivityAt": null,
      "idleSinceMs": null
    },
    "memory": {
      "pressure": { "...": "..." }
    },
    "loadAdmission": { "...": "..." },
    "diskSpace": { "...": "..." }
  }
}
```

The bootstrap app emits `runtime.loading` and optional `error` instead of `runtime.memory` / `runtime.loadAdmission`; on the ready runtime `daemon.runId` is omitted when unavailable, and `runtime.memory`, `runtime.loadAdmission`, and `runtime.diskSpace` are omitted when not available (matching `detail=summary`). Within `runtime.diskSpace`, `mounts` is filtered to non-`ok` alerting mounts so healthy hosts avoid serializing ~1 KB of mount paths and hysteresis thresholds per poll while disk alerts still retain full per-mount alert context for sidebar health strips. Payload size is about `1 KB` on a healthy host and grows with issues and alerting mounts (each alerting mount adds its full mount snapshot).

#### `metricsSince=<timestampMs>` Filtering Contract

- Applied when `detail !== 'health'`, `includeMetrics !== false`, and `metricsSince !== undefined`.
- Filters `runtime.metrics.series` to `bucket.t > metricsSince`.
- Preserves `runtime.metrics` (with `series: []` when no newer bucket has closed yet) whenever metrics collection is active (`getMetricsSeries` or `getSlowRoutes` is provided), so clients can distinguish "no new bucket yet" from "metrics collector disabled".
- `runtime.metrics.slowRoutes` continues to return the current hotspot summary on every poll.

#### SDK & Web Shell Integration

- **SDK (`DaemonClient` / `query-suffixes.ts` / `types.ts` / `daemon-status-health-types.ts`)**:
  - Extend `DaemonStatusReportDetail` to `'health' | 'summary' | 'full'`, add `DaemonStatusHealthReport`, and add `metricsSince?: number` to `DaemonStatusRequestOptions`.
  - Overload `DaemonClient.daemonStatus` so `'health'` resolves to `DaemonStatusHealthReport` while `'summary'` / `'full'` / default continue resolving to `DaemonStatusReport` (zero breaking change for existing callers).
  - In `daemonStatusQuerySuffix`, emit `detail=health` when requested and `metricsSince=<n>` when `options.metricsSince` is a non-negative safe integer (omitted when `detail === 'health'` or `includeMetrics === false`).
- **Background Health Poll (`useDaemonHealthSummary.ts`)**:
  - Probe `workspace.capabilities?.features.includes('daemon_status_lightweight')`.
  - When supported (and not locally latched as unsupported for the current `client`), call `loadDaemonStatus('health')`.
  - Otherwise (missing capabilities or older daemon), fall back to `loadDaemonStatus('summary', { includeMetrics: false })`.
  - Defensive fallback: if a `'health'` request ever fails with HTTP `400` and code `'invalid_detail'` (for example, stale cached capabilities across a downgrade), latch fallback for that client instance and immediately retry with `'summary', { includeMetrics: false }`.
- **Dialog Incremental Series Buffer (`daemon-metrics-series-buffer.ts` + `useDaemonStatusReport.ts` + `DaemonStatusDialog.tsx`)**:
  - Add pure helper `daemon-metrics-series-buffer.ts` maintaining `{ instanceKey?: string; buckets: DaemonMetricsSeriesBucket[]; lastTimestamp?: number; seeded: boolean }` (where `instanceKey` tracks `daemon.runId`, falling back to `daemon.pid` when `runId` is absent).
  - Cap retained history at `MAX_DAEMON_METRICS_SERIES_BUCKETS = 180` (matching `DaemonMetricsRing`).
  - Merge semantics:
    - Full fetch (sent without `metricsSince`): normalize (deduplicate by `t` keeping the latest entry, sort ascending by `t`, slice tail `180`) and replace the buffer; record `instanceKey` and `lastTimestamp`.
    - Incremental fetch (sent with `metricsSince`):
      - If `instanceKey` changed (daemon restarted) after the buffer was seeded, drop stale buckets from the previous daemon process and signal the hook to trigger a one-shot full resync (without `metricsSince`) so earlier buckets from the new daemon are backfilled.
      - If `runtime.metrics` is absent in the response, do not attach stale buckets; reset buffer state.
      - Otherwise merge incoming buckets with cached buckets by timestamp `t` (handling out-of-order timestamps deterministically via map deduplication + ascending sort), trim to the latest `180` buckets, update `lastTimestamp`, and synthesize `report.runtime.metrics.series`.
  - In `useDaemonStatusReport`, support an opt-in `incrementalMetrics?: boolean` option (enabled only when `detail === 'summary'` and `capabilities?.features.includes('daemon_status_lightweight')`). Reset the buffer and bump the sequence token whenever the `DaemonClient` identity changes or incremental mode is disabled.
  - In `DaemonStatusDialog.tsx`, pass `incrementalMetrics: true` to the summary `useStatusReport` call (1-line change).

### 3.2 `GET /session/:id/stats` & `GET /session/:id/tasks` Conditional ETag / `304`

#### Server Helper (`packages/cli/src/serve/server/session-status-etag.ts`)

Create a focused helper module (keeping net growth in `routes/session.ts` minimal) exporting:

- `computeSessionStatsEtag(stats: ServeSessionStatsStatus): string`
  - Strips the wall-clock derived `durationMs` field while retaining every semantic field (`v`, `sessionId`, `workspaceCwd`, `sessionStartTimeMs`, `promptCount`, `models`, `sources`, `tools`, `files`, `skills`, `usageHistory`, `usageHistoryTruncated`, `executionSpans`, `executionSpansTruncated`, and any future additive fields).
  - Returns weak ETag `W/"ss-<22-char base64url sha256>"`.
- `sendSessionStatsConditional(req: Request, res: Response, stats: ServeSessionStatsStatus): void`
  - Sets `ETag` and `Cache-Control: private, no-cache`.
  - Checks `matchesIfNoneMatch(req.header('if-none-match'), etag)`: if matched, sends `304` with empty body (`res.status(304).end()`); otherwise sends `200` with the full `stats` JSON (including fresh `durationMs`).
- `computeSessionTasksEtag(payload: SessionTasksConditionalPayload): string`
  - Strips top-level `now`.
  - For each entry in `tasks` and optional `subSessions`: if `endTime === undefined` (still running / unsettled), strips wall-clock derived `runtimeMs` while retaining `startTime`, `status`, `stats`, `recentActivities`, `eventCount`, `lastEventTime`, `droppedLines`, `recentLogs`, `events`, `dispatches`, `phaseVisits`, `pendingApprovals`, `error`, and all other fields; if `endTime !== undefined`, keeps `runtimeMs` and `endTime`.
  - Retains `scheduledTasks` verbatim (including `nextRunAt`, `lastFiredAt`, `enabled`, `gate`).
  - Returns weak ETag `W/"st-<22-char base64url sha256>"`.
- `sendSessionTasksConditional(req: Request, res: Response, payload: SessionTasksConditionalPayload): void`
  - Sets `ETag` and `Cache-Control: private, no-cache`.
  - Checks `matchesIfNoneMatch(req.header('if-none-match'), etag)`: if matched, sends `304` with empty body; otherwise sends `200` with full JSON (including fresh `now` and `runtimeMs`).

Error responses (`403`, `404`, `500`, etc.) continue through existing error handlers unchanged without setting `ETag` or `private, no-cache`.

#### Route Wiring (`packages/cli/src/serve/routes/session.ts`)

- In `GET /session/:id/stats`: replace `res.status(200).set('Cache-Control', 'no-store').json(...)` with `sendSessionStatsConditional(req, res, await runtime.bridge.getSessionStatsStatus(sessionId))`.
- In `GET /session/:id/tasks`: pass the constructed response object (both with and without `includeSubSessions=true`) to `sendSessionTasksConditional(req, res, payload)`.

#### Client Wiring (`packages/sdk-typescript/src/daemon/DaemonClient.ts`)

Enable `conditionalGet: true` in:

- `sessionTasks`
- `sessionWorkflowTasks`
- `sessionStats`

`DaemonClient.fetchConditionalJson` keys `DaemonEtagCache` by `${effectiveMode}:${url}`, naturally isolating different session IDs and query variants (`includeWorkflows`, `includeSubSessions`, `includeRemoteSubSessions`). On `304`, `DaemonEtagCache` returns the cached payload; `access-log.ts` aggregates `304` responses per route automatically.

## 4. Design Decisions & Trade-offs

1. **Single capability tag `daemon_status_lightweight` vs. separate tags**:
   - Chosen: one always-on tag covering both `detail=health` and ready-runtime `metricsSince` because they land atomically on `/daemon/status`, avoiding bloating the already large `capabilities.features` list.
2. **Filtering `diskSpace.mounts` in `detail=health` to alerting mounts**:
   - Chosen: sidebar health strips only read `diskSpace.mounts` when `diskSpace.level !== 'ok'`, whereas full mount lists add `~1 KB` of paths and threshold constants even on healthy hosts. Filtering keeps a healthy `detail=health` payload around `1 KB` while preserving exact `DiskSpaceSnapshot` shape and full per-mount alert copy during disk warnings/criticals (each alerting mount adds its mount snapshot).
3. **Weak ETag excluding wall-clock derived fields (`durationMs`, `now`, running `runtimeMs`)**:
   - Chosen: RFC 9110 weak validators (`W/"..."`) explicitly model semantically equivalent representations. Keeping `sessionStartTimeMs` and `startTime` intact allows live UIs (`ComposerTaskChips`, `AgentWorkflow`) to continue ticking locally, while any real state transition (turn, tool call, log line, monitor event, task completion/cancellation, scheduled task fire) changes the digest immediately.
   - Trade-off: views that display `task.runtimeMs` strictly from the HTTP response without local ticking will update elapsed time on state changes rather than every 4 s while idle.
4. **Encapsulating incremental metrics buffering in `useDaemonStatusReport`**:
   - Chosen: avoids touching `DaemonStatusDialog.tsx` beyond a single option flag, preserving compatibility with all dialog tests that mock `useStatusReport`.

## 5. Risks & Mitigations

- **Old daemon receives `detail=health`**: Mitigated by capability-gating on `daemon_status_lightweight` plus runtime `400 invalid_detail` fallback latching per client instance.
- **Daemon restarts while dialog is open (`metricsSince` exceeds new daemon buckets or mixes two processes' metrics)**: Mitigated by tracking `daemon.runId` (falling back to `daemon.pid`); any identity change clears cached buckets and triggers a one-shot full fetch without `metricsSince`.
- **Clock skew / out-of-order metric buckets**: Mitigated by deduplicating by `t`, sorting ascending, and retaining the newest 180 buckets.
- **TS file-size ratchet regressions on large files (`session.ts`, `DaemonClient.ts`, `run-qwen-serve.ts`, `types.ts`, `daemon-status.ts`, `DaemonStatusDialog.tsx`)**: Mitigated by placing new helpers in small standalone `kebab-case.ts` files and running `node scripts/ts-file-size-ratchet.mjs`.

## 6. Validation Plan & Acceptance Criteria

### Automated Checks

- `npm run build && npm run typecheck`
- `node scripts/ts-file-size-ratchet.mjs`
- `process-env-guard.test.ts`, `rest-integration-docs-contract.test.ts`, `capabilities-docs-contract.test.ts`, `capability-parity.test.ts`
- Focused Vitest suites across `packages/cli`, `packages/sdk-typescript`, and `packages/web-shell`:
  - `GET /daemon/status?detail=health` payload contract, alerting-mount filtering, rollup equivalence, bootstrap consistency, and `metricsSince` strict validation / filtering
  - `useDaemonHealthSummary` capability detection, fallback on legacy daemon, `client === undefined` handling, and `400 invalid_detail` runtime fallback
  - `daemon-metrics-series-buffer` & `useDaemonStatusReport` incremental merge, 180-bucket cap, out-of-order handling, and `runId`/`pid` restart full resync
  - `/session/:id/stats` and `/session/:id/tasks` weak ETag stability across wall-clock ticks, `304` with `If-None-Match`, immediate `200` on state change, `Cache-Control: private, no-cache`, and `DaemonClient` `conditionalGet` caching

### Live Local End-to-End Verification (Isolated `HOME`)

Start the built `qwen serve` from this worktree under an isolated temporary `HOME` and measure before/after numbers:

1. `GET /daemon/status?detail=health` vs `GET /daemon/status?metrics=0`: verify healthy-host response byte size is about `1 KB` (vs `~10.9 KB`, growing with issues and alerting mounts) and lower latency.
2. `GET /daemon/status?metricsSince=<ts>` vs full `detail=summary`: verify incremental bucket payload size (`< 1 KB` per bucket) and `400 invalid_metrics_since` on invalid input.
3. `GET /session/:id/tasks` and `GET /session/:id/stats` via `DaemonClient`: verify initial `200`, subsequent `304` (`0` body bytes) across wall-clock ticks (including running background shell tasks), and immediate `200` refresh after state changes.
4. Clean up all temporary daemon processes and temporary directories after verification.
