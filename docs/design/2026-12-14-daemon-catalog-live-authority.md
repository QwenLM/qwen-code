# Daemon 0.30.0 Catalog Live-Timeline Authority & Cache Continuity

[English](2026-12-14-daemon-catalog-live-authority.md) | [简体中文](2026-12-14-daemon-catalog-live-authority.zh-CN.md)

- **Status:** Implemented (PR slice A)
- **Date:** 2026-12-14
- **Baseline:** `d5c5d3df46279bb0c850eea74b6e5ce154845d1e`

## 1. Problem Statement

Production telemetry from a long-running Qwen Code `0.30.0` daemon (7.24 h, 23 workspaces, 40 active sessions, 17 concurrent prompts, primary workspace `chats/` containing 11,555 files / 42.0 GiB with live `.jsonl` transcripts up to 926 MiB) showed session catalog listing dominating ~78% of all HTTP time:

- `POST /sessions/catalog`: 5,019 calls, avg `805.5 ms`, p50 `570 ms`, p95 `2,355 ms`, max `18,547 ms`.
- `GET /workspaces/:workspace/sessions`: 2,647 calls, avg `873 ms`, max `18,041 ms` (including ~`132 ms` on `304 Not Modified`).

Four interacting root causes drive this latency and disk I/O:

1. **Live sessions bypass cache and trigger full-prefix SHA-256 re-reads:** `enrichPromptTimes` and `enrichRecencyTimes` in `packages/cli/src/serve/server/session-list.ts` force `!liveSessionIds?.has(session.sessionId)` to bypass snapshot caches and call `SessionService.getLastUserPromptAt` / `getSessionRecencyAt` on disk. Each few-KiB append to a 180–926 MiB active transcript drives `verifyAndExtendPromptPrefix` → Rust `verify-prefix` across the entire prefix (`215–389 MiB` read per refresh; `799.4 GiB` over 4.73 h). Meanwhile, `Session.ts` and `bridgeClient.ts` already stream `qwen/notify/session/last-user-prompt` and `qwen/notify/session/recency` to `acp-bridge`, and `BridgeSessionSummary` already declares both fields, but `SessionEntry` only cached `recencyAt` and never stored or exported `lastUserPromptAt`.
2. **Missing cross-request per-file single-flight on prompt-time reads:** Concurrent catalog refreshes hitting the same uncached or mutated transcript launch duplicate Rust `prompt-time-batch` scans and duplicate `getLastUserPromptAt` calls on the same large file.
3. **30 s hard TTL evaporates healthy watched snapshots and secondary caches:** `PersistedSessionListCache` expires and deletes the entire `PersistedSessionListSnapshot` at `PERSISTED_SESSION_LIST_WATCHED_TTL_MS = 30_000` even while `fs.watch` is healthy and active. Destroying the snapshot drops all 11,555 summaries, `promptTimesBySessionId`, `recencyBySessionId`, and `WeakMap` row sidecars (`persistedSidecarLoads` / `persistedSidecarMasks`), forcing periodic `~3,290 ms` cold rebuilds on `sortBy=lastUserPromptAt` and breaking fast `304` hits.
4. **Slow 304 validation, 20-workspace batch splitting, and dual-track Web Shell bursts:**
   - `MAX_BATCH_WORKSPACES = 20` splits 23 workspaces into 2 concurrent `POST /sessions/catalog` requests per refresh.
   - `worktreeTargetsStillMatch` in `packages/cli/src/serve/server/session-list-etag.ts` runs independent `lstat`/`realpath`/marker-read syscalls per request with no cross-request single-flight and discards settled `markerStamp`s whenever `FastEtagRecord` is re-recorded after a live update.
   - In Web Shell, `useWorkspaceSessionLiveState` commits a fresh `GET /workspaces/:ws/sessions` page into `SessionCatalogStore` and immediately invokes `onCatalogVersionChange(workspaceCwd)`. `WebShellSidebar.tsx` discarded `workspaceCwd` and bumped a global token, causing `RecentSessions.tsx` to immediately re-request all 23 workspaces via `POST /sessions/catalog` in the same second.

## 2. Goals & Scope Boundaries

### Goals

1. Serve `lastUserPromptAt` and `recencyAt` for live sessions directly from authoritative in-memory state in `acp-bridge`, reducing steady-state active-session disk prompt-time and recency reads to zero.
2. Coalesce concurrent cross-request prompt-time reads for the same file (including Rust batch candidate collection) with waiter-abort isolation and invalidation safety.
3. Keep healthy watched `PersistedSessionListSnapshot` instances and their secondary caches alive across 30 s soft revalidation checkpoints while still bounding memory and file descriptors with an idle eviction ceiling (`300 s`).
4. Reduce `304` worktree validation overhead via shared per-path single-flight and cross-record settled marker stamp reuse without weakening immediate external mutation invalidation (`R1-14` / `#19594`).
5. Raise `POST /sessions/catalog` batch capacity from `20` to `64` (with client legacy-daemon `400` fallback) and converge Web Shell `RecentSessions` with `SessionCatalogStore` to eliminate duplicate same-second refreshes.

### Non-Goals & Orthogonal Boundaries

To remain strictly orthogonal to sibling 0.30.0 optimization slices, this change does **not** touch:

- `packages/core/vendor/session-scan/` (slice B)
- `session-restart-recovery*` or `POST /sessions/recovery` limits (slice C)
- `packages/cli/src/acp-integration/acpAgent.ts` (`newSession` / hibernation, slice D)
- `autofix-pr-watches.ts`, `workspace-git.ts`, `git-ignored.ts`, `workspace-session-live-state.ts`, or `POST /sessions/live-state` limits (slice E)
- `packages/core/src/**` (no core modifications required)

## 3. Proposed Solution

### 3.1 Authoritative Live-Session Timeline (`packages/acp-bridge` + `session-list.ts`)

- **New helper `packages/acp-bridge/src/live-session-timeline.ts`:** Exports `preloadRestoredSessionTimeline(workspaceCwd, sessionId, runtimeBaseDir)` which prewarms `recencyAt` and `lastUserPromptAt` (`getLastUserPromptAt(sessionId, 'active', { preferCache: true })`) in parallel on `restoreSession`, failing open to `undefined` on read errors.
- **`packages/acp-bridge/src/session-control-plane.ts`:**
  - Add `lastUserPromptAt?: string` to `SessionEntry` and emit it from `toSessionSummary(entry)` (`BridgeSessionSummary` and `session-list-live-fingerprint.ts` already include `lastUserPromptAt`, so live ETag fingerprinting stays automatically coherent).
  - Prewarm `lastUserPromptAt` alongside `recencyAt` during `restoreSession` and pass it into `createSessionEntry`.
  - Update `entry.lastUserPromptAt = timestamp` inside the `onLastUserPromptRecorded` callback (which receives an ISO string on real user prompts and `undefined` on `rewind` / `deleteMessageGroups`), while keeping `SessionService.setLastUserPromptAt` intact.
  - Defensively clear `entry.lastUserPromptAt = undefined` on `rewindSession` and `deleteMessageGroups` completion (non-managed engines) so even older/mock children cannot leave stale pre-rewind timestamps in memory.
- **`packages/cli/src/serve/server/session-list.ts`:**
  - Collect `liveAuthoritativePromptTimes` (`Map<string, string>`) and `liveAuthoritativeRecencyTimes` (`Map<string, string>`) from `bridge.listWorkspaceSessions(workspaceCwd)` for live entries carrying defined values.
  - In `enrichPromptTimes`: if `liveAuthoritativePromptTimes` has an entry for `session.sessionId`, assign it directly and skip batch candidate collection and `service.getLastUserPromptAt`. Live sessions without an authoritative memory value (fresh pre-prompt sessions, post-rewind sessions, managed sessions, or legacy mocks) fall back cleanly to the existing disk path.
  - In `enrichRecencyTimes`: if `liveAuthoritativeRecencyTimes` has an entry for `session.sessionId`, merge it into the displayed `recencyAt` (taking the later of the row value, the live authority, and any cached persisted value) and derive the pagination floor `persistedTimes` from `recencyCache?.get(session.sessionId)?.value ?? session.createdAt` without calling `service.getSessionRecencyAt`. The in-memory authority deliberately does **not** participate in the floor chain: it can be newer than anything durable, and flooring at it would drop carried cursor IDs before their persisted position is reached.

### 3.2 Cross-Request Per-File Prompt-Time Single-Flight

- **New module `packages/cli/src/serve/server/session-list-prompt-time-flight.ts`:**
  - Maintains a process-wide in-flight map keyed by `${filePath}\0${allowSidecarWrite ? 'w' : 'r'}\0${preferCache ? 'c' : 'f'}` so read-only untrusted requests and writable trusted requests never cross-contaminate.
  - `hasActivePromptTimeFlight(key)`: queried inside `enrichPromptTimes` **before** `collectPromptTimeScanBatchCandidates`, ensuring a concurrent request joins the active flight instead of spawning a duplicate Rust `prompt-time-batch` scan for the same file.
  - `runPromptTimeSingleFlight(key, signal, runner)`: uses a flight-owned `AbortController` and `waiterCount`. Canceling one waiter rejects only that waiter; only when all waiters abort is the underlying runner aborted and detached.
  - `invalidatePromptTimeFlights(scopePrefix?, sessionId?)`: marks matching active flights `stale = true` and detaches them on cache invalidation, `reconcileWorkspaceSessionListCache`, or watcher dirty events for `.jsonl` / `.prompt-time.json`. Callers skip writing `stale` flight outcomes into `promptTimesBySessionId`, and new requests after invalidation start a fresh read.

### 3.3 Soft Revalidation & Idle Eviction for Healthy Watched Snapshots

- **New helper `packages/cli/src/serve/server/persisted-session-list-soft-refresh.ts`:**
  - Runs at the `watchedTtlMs` (`30 s`) soft-revalidation boundary when the directory watcher is healthy and incremental refresh is available.
  - Validates directory `(dev, ino)` identity via `stat(watchDir)`, diffs `readdir(watchDir)` relevant filenames against `knownRelevantNames` (catching any silently missed creates/deletes), and checks existing relevant file stamps via the existing async fingerprint path (`captureCatalogDirStateAsync` / Rust `dir-fingerprint` for large directories) to catch any silently missed in-place writes.
  - Returns `{ kind: 'unchanged' }`, `{ kind: 'incremental', dirtyFiles }` (when `dirtyFiles.size <= MAX_INCREMENTAL_DIRTY_FILES`), or `{ kind: 'full_rescan' }` (fail-closed on directory replacement, permission error, or drift exceeding incremental threshold).
- **`packages/cli/src/serve/server/persisted-session-list-cache.ts` & `session-list.ts`:**
  - Add optional `watchedIdleEvictMs?: number` to `PersistedSessionListCacheOptions` (defaults to `undefined` so existing tests constructing caches with only `watchedTtlMs` retain their exact hard-expiry contract).
  - Configure `session-list.ts` with `PERSISTED_SESSION_LIST_WATCHED_IDLE_EVICT_MS = 300_000` (5 minutes idle eviction) while keeping `PERSISTED_SESSION_LIST_WATCHED_TTL_MS = 30_000` as the soft-revalidation interval.
  - On soft-watched snapshots:
    - Track `lastRevalidatedAt` and `lastAccessedAt` (plus `softRevalidateStamps` for drift detection).
    - Schedule the idle timer for `watchedIdleEvictMs`; if the snapshot was accessed within `watchedIdleEvictMs` and the watcher remains healthy, reschedule for the remaining idle window instead of evicting.
    - When `now - lastRevalidatedAt >= watchedTtlMs` on `lookup()`, execute single-flight soft revalidation: zero drift advances `lastRevalidatedAt` in place (retaining all 11,555 summaries, `promptTimesBySessionId`, `recencyBySessionId`, and `WeakMap` row sidecars); bounded drift runs `runIncrementalRefresh` only on drifted files (retaining all unchanged rows and caches); unhealthy watcher or error fails closed immediately to short `ttlMs` / full scan.
    - Update `peekFreshVersion()` to honor `softWatchedMode` (`lastRevalidatedAt` + `lastAccessedAt`) so fast `304` responses continue hitting across 30 s boundaries.

### 3.4 Fast 304 Worktree Stat Sharing, Batch Limit 64, and Web Shell Convergence

- **Shared worktree stat single-flight & settled marker stamp cache (`packages/cli/src/serve/server/session-list-worktree-stat-cache.ts` + `session-list-etag.ts`):**
  - Deduplicates concurrent `lstat` (`readRegularFileStamp`, `isPathAbsent`), `lstat + realpath` (`readDirectoryLstatStamp`), and `readWorktreeSessionMarker` calls across overlapping `304` and ETag-recording requests with waiter-abort isolation.
  - Maintains a bounded (2,048-entry) `sharedWorktreeMarkerStamps` cache cleared by `clearSessionListEtagCache()`. When `FastEtagRecord` is re-recorded after a live update or across multiple query shapes for the same workspace, active worktree markers reuse settled stamps and validate via 1 `lstat` instead of `preStat + open/read/close + postStat`, while still invalidating immediately (sub-millisecond) on any external marker rewrite, symlink swap, or removal.
- **`POST /sessions/catalog` batch limit `20` → `64`:**
  - Export `MAX_CATALOG_BATCH_WORKSPACES = 64` from `packages/cli/src/serve/workspace-route-runtime.ts` (leaving `MAX_BATCH_WORKSPACES = 20` unchanged for `live-state` and `recovery` routes).
  - Switch `packages/cli/src/serve/routes/session-catalog.ts` to `MAX_CATALOG_BATCH_WORKSPACES`, and update `docs/developers/daemon-rest-api.openapi.json`, `docs/developers/qwen-serve-protocol.md`, `rest-integration-docs-contract.test.ts`, and `session-catalog.test.ts`.
- **Web Shell convergence (`packages/web-shell`):**
  - Raise `RECENT_CATALOG_BATCH_MAX_WORKSPACES` in `RecentSessions.tsx` from `20` to `64`, with per-client automatic downgrade to `20` if an older daemon returns HTTP `400` on a `> 20`-workspace batch.
  - Add read-only `getFreshWorkspacePage` and `getFreshOrInFlightWorkspacePage` to `SessionCatalogStore` matching compatible workspace queries (`archiveState`, `sortBy`, `view`, `group`, `sourceType`, `sourceId`, `parentSessionId`, `conversationKind`, `cursor === undefined`, `pageSize >= requestedPageSize`, non-stale, non-invalidated).
  - In `WebShellSidebar.tsx`, record the changed `workspaceCwd` emitted by `onCatalogVersionChange(workspaceCwd)` into a dirty workspace set passed to `RecentSessions`.
  - In `RecentSessions.tsx`, reuse fresh/in-flight pages from `SessionCatalogStore` (within a `1,500 ms` freshness window) when the reused page already satisfies `LIMIT` eligible rows or has no `nextCursor`, and on targeted live-state wakes refresh only the dirty workspaces (skipping `POST /sessions/catalog` entirely when `SessionCatalogStore` just fetched them via `GET /workspaces/:ws/sessions`).

## 4. Risks & Mitigations

| Risk                                                               | Mitigation                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Stale `lastUserPromptAt` after `rewind` or `deleteMessageGroups`   | `onLastUserPromptRecorded(entry, undefined)` clears `entry.lastUserPromptAt`, and `rewindSession` / `deleteMessageGroups` also defensively clear it on completion so the next read falls back to disk.                                           |
| Untrusted / read-only workspace inheriting writable sidecar flight | Prompt-time single-flight keys include `allowSidecarWrite` and `preferCache`, keeping read-only and writable flights strictly isolated.                                                                                                          |
| Silent OS watcher miss under soft revalidation                     | Soft revalidation at `watchedTtlMs` (`30 s`) checks directory `(dev, ino)`, `readdir` creates/deletes, and file-stamp drift via async fingerprinting, failing closed on directory replacement, errors, or drift `> MAX_INCREMENTAL_DIRTY_FILES`. |
| Memory / fd retention on inactive workspaces                       | `watchedIdleEvictMs = 300_000` evicts snapshots and closes watchers after 5 minutes without access.                                                                                                                                              |
| External worktree deletion/rewrite hidden by 304 cache             | `session-list-worktree-stat-cache.ts` uses in-flight single-flight plus settled `markerStamp` reuse (still running 1 `lstat` per active marker), never a blind TTL, preserving all R1-14 / `#19594` immediate-invalidation guarantees.           |
| Newer Web Shell calling an older daemon with `> 20` workspaces     | `RecentSessions` downgrades chunk size to `20` per client upon HTTP `400` on a `> 20` batch and retries once.                                                                                                                                    |

## 5. Validation Plan & Acceptance Criteria

1. **Unit tests (new topic-split test files + updated contract tests):**
   - `packages/acp-bridge/src/live-session-timeline.test.ts`: restore prewarm of `lastUserPromptAt` and `recencyAt`, `onLastUserPromptRecorded` live updates, `rewindSession` / `deleteMessageGroups` clearing, and `toSessionSummary` exposure.
   - `packages/cli/src/serve/server/session-list-live-authority.test.ts`: zero `getLastUserPromptAt` / `getSessionRecencyAt` disk calls for live sessions carrying authoritative values, disk fallback when absent/rewound, and cross-request per-file single-flight (including batch candidate dedup, waiter-abort isolation, and invalidation staleness guard).
   - `packages/cli/src/serve/server/persisted-session-list-soft-refresh.test.ts`: 30 s soft revalidation preserves snapshot identity, `promptTimesBySessionId`, `recencyBySessionId`, and `WeakMap` sidecars; detects silent creates/deletes/modifications incrementally; fails closed on directory swap or watcher error; evicts snapshot & closes watcher after `watchedIdleEvictMs` idle.
   - `packages/cli/src/serve/server/session-list-worktree-stat-cache.test.ts`: concurrent 304 single-flight dedup, cross-record settled `markerStamp` reuse, and immediate invalidation on rewrite/removal.
   - `packages/web-shell/client/components/sidebar/RecentSessions.batch-dedup.test.tsx`: 64-workspace batching, legacy-daemon `400` fallback to 20, `SessionCatalogStore` fresh/in-flight page reuse, and targeted dirty-workspace wake eliminating duplicate `POST /sessions/catalog`.
2. **Real isolated daemon A/B benchmark & mutation witness:**
   - Isolated `HOME` + temporary port running real `qwen serve` with multi-workspace corpus including large active `.jsonl` transcripts appended continuously between refreshes.
   - Interleaved baseline (`d5c5d3df4627`) vs candidate measurements covering `POST /sessions/catalog`, `GET /workspaces/:ws/sessions` (200 and 304), 30 s boundary continuity, and Rust scanner read bytes (`rchar`) / CPU.
   - Mutation witness verifying core guards (live-authority bypass, per-file single-flight, soft-revalidation preservation, worktree stamp sharing) are pinned by tests.
3. **Repository gates:** `npm run build && npm run typecheck`, targeted vitest suites, `node scripts/ts-file-size-ratchet.mjs`, `.github/scripts/check-test-file-size.mjs`, and eslint/prettier on all changed files.
