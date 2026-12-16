# Usage Dashboard Latency, SWR Caching, and Compact Summary Cache

[English](usage-dashboard-latency-and-compact-cache.md) | [简体中文](usage-dashboard-latency-and-compact-cache.zh-CN.md)

## Problem statement

On heavily used local `qwen serve` daemons (tens of thousands of project directories, tens of gigabytes of session transcripts, >300 MB of monthly token-usage ledgers, and >30 MB of `usage_record.jsonl`), opening Web Shell's **Daemon Status -> Usage** tab routinely took 26–30+ seconds and tripped the 30-second client timeout (`DEFAULT_FETCH_TIMEOUT_MS` / `DEFAULT_ACTION_TIMEOUT_MS`), leaving the tab unable to open and without a Retry button.

Profiling a real 0.30.0 daemon (53 GB transcripts, 307 MB token ledgers, 31 MB `usage_record.jsonl`, 62.5 MB `usage-summary.v2.json`) identified six compounding bottlenecks:

1. **Redundant execution-ID validation in `buildUsageDashboard`**: `ledgerCoversModel` unconditionally called `successfulRequestIds()` and built `Set`s over hundreds of thousands of execution IDs before checking `isCompleteLedgerExecutionEvidence(scope.ledgerDaily)` (which is `false` once a ledger exceeds 10,000 rows), burning ~1.7–2.3s of synchronous main-thread CPU per request.
2. **Repeated UUID sorting/serialization and quadratic dedup**: `identityConflicts`, `deduplicateIdentifiedRootHistory`, `withoutFutureOwnedRebuilds`, and `rebuildCoversRun` repeatedly sorted/stringified ~370K execution IDs (including singleton records) and performed `O(N*M)` `.includes()` checks.
3. **Whole-cache `structuredClone` and synchronous 62.5 MB disk rewrites**: `rebuildFromSessionJsonl` deep-cloned all cached summaries (including ~20K supplements) with `structuredClone` (~1.2s) and awaited writing the full `usage-summary.v2.json` (~1.15s) on the HTTP request critical path whenever any active session appended a line.
4. **Disk cache bloat approaching the 64 MiB hard ceiling**: entries carrying `afterMs` or `excludedRequestIdsKey` set `compact = false`, discarding `rawRustData` and serializing expanded `summarized` supplements (~40 MB) plus raw JSON `excludedRequestIdsKey` arrays (~7.3 MB, up to 233 KB per entry).
5. **Unreused completed-month ledger scans and redundant single-root `stat`s**: `loadUsageDashboardSources` did not pass a `TokenUsageCompletedMonthCache` to `loadLedgerOrEmpty` (rescanning immutable historical months every 60s) and `stat`'d every unique persisted recording even when only a single history root existed.
6. **Synchronous TTL expiry and duplicate client fetches**: `GET /usage/dashboard` blocked callers on every 60s expiry without caching per-`(localDay, range, heatmapDays)` outputs; `DaemonStatusDialog` prefetched `{ range: 'today' }` while `UsageDashboardTab` fetched `{ range: 'today', heatmapDays: 365 }`, triggering two concurrent `buildUsageDashboard` passes; and the error state lacked a Retry button.

## Goals and scope boundaries

- **Goals**:
  - Eliminate the synchronous main-thread CPU bottlenecks in `usage-dashboard-service.ts` and `usageHistoryService.ts` while preserving exact semantic parity.
  - Shrink `usage-summary.v2.json` and move routine dashboard disk flushes off the HTTP response critical path without invalidating existing v2 caches on upgrade.
  - Make `GET /usage/dashboard` return immediately via stale-while-revalidate (SWR) and per-snapshot result caching, with explicit `?refresh=1` opt-in for forced reloads.
  - Coalesce prefetch + tab open into a single Web Shell request, give the Usage dashboard a 60s default timeout through the SDK without overriding explicit caller/client timeouts, and surface a Retry button on load failures.
- **Non-goals**:
  - Modifying the vendored Rust `qwen-session-scan` binary (kept out of scope so no cross-platform native binary rebuild is required).
  - Changing the durable `usage_record.jsonl` schema or the `usage-summary.v2.json` format version (`v2` remains forward- and backward-compatible).

## Proposed solution

### 1. Core CPU & I/O fast paths (`packages/core`)

- **`ledgerCoversModel` / `hasScopedExecutionEvidence` / `buildUsageDayTable`** (`usage-dashboard-service.ts`): short-circuit `runtimeScopes` and `hasScopedExecutionEvidence` before calling `successfulRequestIds` when no table has complete execution evidence, and reuse `SessionService` instances per `(root, project)` across a `buildUsageDayTable` pass.
- **Single-root `stat` skip & completed-month ledger cache** (`usage-dashboard-service.ts`, `tokenUsageService.ts`): skip per-recording transcript `stat` loops when `historyRoots.length === 1`, and pass a bounded LRU module-level `TokenUsageCompletedMonthCache` (minimum 512 files, scaling to `min(2048, max(512, roots * 14))`, refreshed on hits and rebuilds, and trimmed post-load alongside its signature map) into `loadLedgerOrEmpty`.
- **Identification & dedup fast paths** (`usageHistoryService.ts`, `usage-dashboard-service.ts`): split out `hasValidIdentifiedConsumption()` (validates without sorting or `JSON.stringify`), pre-bucket `deduplicateIdentifiedRootHistory` and `identityConflicts` by `(sessionId, project, ids.length)` so singletons skip sorting/stringifying, and use a `Set` in `rebuildCoversRun` instead of `Array.prototype.includes`.
- **Typed caller clone & serialized background disk flush** (`usageHistoryService.ts`, `usage-dashboard-service.ts`): replace `structuredClone` with a typed `cloneUsageSummaryRecord` (preserving full mutation isolation for callers), and add `persistCacheInBackground?: boolean` (default `false` for direct callers/tests; enabled by `GET /usage/dashboard` in `usage-stats.ts`) backed by a serialized, coalescing per-root flush queue with epoch and root-residency guards so evicted roots are never resurrected in `lastPersistedSnapshotByRoot`.

### 2. Compact v2 summary cache with zero-miss upgrade migration (`packages/core`)

- **`computeExcludedRequestIdsKey`** (`usage-scanner.ts`): replace raw sorted JSON ID arrays with a fixed-length `sha256:<64-hex>` digest over length-prefixed sorted IDs, computed once per `projectKey` per `rebuildFromSessionJsonl` pass.
- **Compact `rawRustData` for `afterMs` / `excludedRequestIdsKey` entries** (`usage-summary-cache.ts`, `usageHistoryService.ts`): persist `rawRustData` whenever `beforeMs` and `futureOwnedRequestIdsKey` are absent and `projectKey` / `executionIdsOmitted` agree. On disk hydration, entries with `excludedRequestIdsKey` stay lazily hydrated (`rawRustData` retained, `summarized` materialized on first cache hit using the live `knownRequestIdsBySession` set).
- **Zero-miss migration with persisted rewrite** (`usage-summary-cache.ts`, `usageHistoryService.ts`): when reading legacy v2 entries whose `excludedRequestIdsKey` is a JSON string array (`[...]`), normalize the key to its `sha256:` digest during hydration and flag the root for a one-shot forced rewrite of `mergedDisk` on the next load, so upgrading causes zero cold rescans and still persists the smaller digested keys even when transcripts are idle.

### 3. Daemon SWR route + per-snapshot result cache (`packages/cli`)

- **`registerUsageStatsRoutes`** (`packages/cli/src/serve/routes/usage-stats.ts`):
  - Retain the last settled snapshot and serve it immediately during `staleWhileRevalidateMs` after `cacheTtlMs` (i.e. `age < ttlMs + staleTtlMs`; default `max(ttlMs * 10, 10m)`, disabled whenever `cacheTtlMs <= 0`) while triggering a single background refresh. Background refresh failures are logged and preserve the last good snapshot.
  - Capture `getLedgerRuntimeBaseDirs` on every load and invalidate the settled snapshot immediately when the resolved trusted root set changes (e.g. mid-session workspace trust revocation), rather than continuing to serve revoked roots for the rest of the stale window.
  - Support `?refresh=1` (or `true`) to bypass SWR and await a fresh load.
  - Cache built `UsageDashboard` objects per settled snapshot keyed by `(localDateKey, range, heatmapDays)` (bounded to 32 entries, automatically invalidating across local midnight).

### 4. SDK & Web Shell (`packages/sdk-typescript`, `packages/web-shell`)

- **`DaemonClient.usageDashboard`**: accept `refresh?: boolean` (`?refresh=1`) and `timeoutMs?: number`; apply the 60s default only when neither the caller nor the client (`fetchTimeoutMs`) specified an explicit timeout.
- **`createDaemonWorkspaceActions.loadUsageDashboard`**: coalesce concurrent identical `(range, heatmapDays, refresh)` requests per `DaemonClient` (`WeakMap`) and leave timeout policy to the SDK instead of overriding it with a hard-coded timeout.
- **`DaemonStatusDialog` & `UsageDashboardTab` & `useDaemonUsageDashboard`**:
  - Align dialog prefetch to `{ range: 'today', heatmapDays: USAGE_DASHBOARD_HEATMAP_DAYS }` (365) so prefetch and tab open share one HTTP request.
  - Wrap both `reload()` and `reloadWithOutcome()` with consistent `refresh` option handling (defaulting to `refresh: true` for explicit Refresh clicks, while accepting `{ refresh: false }`).
  - Render a Retry button (`common.retry`) in `UsageDashboardTab`'s error state that calls `reload({ refresh: false })` so retrying after a slow client timeout immediately picks up a snapshot the daemon just finished instead of forcing another cold rescan.

## Constraints and risks

- **Upgrade, downgrade, and mixed-version compatibility**: normalizing legacy JSON `excludedRequestIdsKey` on load and scheduling a one-shot rewrite avoids upgrade-time cache storms while shrinking the on-disk file even on idle roots. Keeping format version 2 preserves cache reuse for all non-`afterMs` entries, but carries a known downgrade/mixed-version trade-off: an older daemon reading a newer `usage-summary.v2.json` skips each compact `rawRustData` line that carries `afterMs` or `excludedRequestIdsKey` (without discarding the whole file), which forces the older daemon to rescan those sessions and rewrite them in expanded form (re-inflating the file toward the 64 MiB ceiling). Avoid running mixed daemon versions against the same `~/.qwen/cache/usage-summary/usage-summary.v2.json`; if rolling back permanently to an older version, the cache file is disposable and can be removed (or allowed to be rewritten by the older daemon once).
- **Test determinism**: direct callers of `loadUsageHistoryWithLive` keep synchronous disk persistence (`persistCacheInBackground` defaults to `false`), and `usage-stats` disables SWR whenever `cacheTtlMs === 0`.
- **Stale window trade-off**: during the SWR window (up to 10 minutes after the 60s TTL), opening Usage returns the prior settled snapshot immediately while refreshing in the background; operators wanting guaranteed fresh numbers can click Refresh (`?refresh=1`).

## Validation plan and acceptance criteria

- Unit tests covering core compact persistence + lazy hydration + legacy v2 migration + background flush + single-root/completed-month caching (`packages/core/src/services/usage-dashboard-performance.test.ts`), route SWR / `?refresh=1` / local-midnight invalidation (`packages/cli/src/serve/routes/usage-stats.swr.test.ts`), SDK query encoding + 60s timeout + per-call timeout precedence (`packages/sdk-typescript/test/unit/DaemonClient.usage-dashboard.test.ts`), Web Shell request coalescing, `useDaemonUsageDashboard` refresh scoping, and `UsageDashboardTab` Retry button.
- Full workspace `npm run build`, `npm run typecheck`, ESLint, Prettier, and `scripts/ts-file-size-ratchet.mjs`.
- Real-data before/after benchmark against the host's 53 GB transcript / 307 MB ledger corpus and real isolated `qwen serve` + headless Chromium verification of `Daemon Status -> Usage`.
