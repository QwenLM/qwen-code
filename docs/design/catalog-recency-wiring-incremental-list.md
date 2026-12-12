# Catalog Recency Prefill Wiring and Incremental Session List Refresh

[English](catalog-recency-wiring-incremental-list.md) | [简体中文](catalog-recency-wiring-incremental-list.zh-CN.md)

Status: Implemented and verified locally (2026-12-12)

## Problem Statement

Two concrete daemon hot-path bottlenecks remain on `origin/main` after the first wave of performance slices:

1. **Disconnected S1 × S6 seam (`item.recencyAt` dropped during cold catalog scans)**:
   The Rust `scan-catalog` helper (landed in PR `#19981` / `#20040`) already parses valid `<sessionId>.recency.json` sidecars in a single native pass (`2,098/2,098` sessions in ~128.7 ms) and propagates `entry.recencyAt` through `SessionService.listSessions()` onto `SessionListItem.recencyAt` (`packages/core/src/services/sessionService.ts`). However, `loadAllPersistedSummaries()` in `packages/cli/src/serve/server/session-list.ts` ignores `item.recencyAt` and initializes `recencyBySessionId` as an empty `Map`. As a result, the first `sortBy=recencyAt` (or default-sort) listing after every cold scan still issues thousands of redundant Node.js async `.recency.json` disk opens (`2,098` reads for a single large workspace; `3,400+` across 24 workspaces).
2. **Full-table rebuild and `O(N log N)` re-sort on single-file incremental refreshes**:
   When an active session appends a single line to its `.jsonl` transcript, `refreshPersistedCatalogFiles()` in `packages/cli/src/serve/server/session-list.ts`:
   - Rebuilds an `O(N)` `existingKeyByFileName` map over all `N` sessions.
   - Clones 4 full `N`-entry `Map`s (`summaryById`, `storageMetaById`, `promptTimesBySessionId`, and `recencyBySessionId` — the last one now populated with all `N` prefilled entries).
   - Materializes `[...nextSummaryById.values()]` and runs `.sort(compareStorageMeta)` across all `N` rows.
   - In addition, the default non-organized listing path (`listWorkspaceSessionsForResponseInRuntime()`) copies and re-sorts `[...cachedCatalog.sessions]` again on every cache hit.

## Goals

1. **Prefill `recencyBySessionId` from `SessionListItem.recencyAt`**:
   - Consume `item.recencyAt` in `loadAllPersistedSummaries()`, `refreshPersistedCatalogFiles()`, and the truncated-catalog direct pagination fallback (`> MAX_ORGANIZED_SESSIONS`) whenever `item.recencyAt !== undefined`, storing `{ value: item.recencyAt, persisted: true }`.
   - Eliminate all redundant Node.js `.recency.json` disk reads on the first `sortBy=recencyAt` or default listing after a cold Rust catalog scan for every session with a valid `.recency.json`.
   - Preserve every existing recency invariant (missing/corrupt sidecars, `allowSidecarWrite`, watcher invalidations, case-twin eviction, mid-scan/mid-refresh races, and `liveSessionIds` bypass).
2. **Replace full-table sort and redundant rebuilds in `refreshPersistedCatalogFiles()`**:
   - Maintain the invariant that every `PersistedSessionListSnapshot.sessions` array is strictly ordered by `compareStorageMeta`.
   - Eliminate the `O(N)` `existingKeyByFileName` scan via a sparse `WeakMap`-backed non-canonical filename map (size 0 in the common `fileName === `${id}.jsonl`` case).
   - Replace full `.sort()` for small batches (`inserted.length <= 16`, with an in-place fast path for single-file updates whose sort position does not change) with binary-search removal and binary insertion, matching `compareStorageMeta` order 100%.
   - Reuse the mutable `recencyBySessionId` map and its paired `recencyInFlight` epoch fence across incremental refreshes instead of cloning all `N` prefilled recency entries on every append.
   - Remove the redundant `O(N log N)` re-sort on the default listing cache-hit path.
3. **Audit and preserve `persistedSidecarLoads` reuse semantics**:
   - Verify unchanged rows retain their `BridgeSessionSummary` object identity across incremental refreshes so `persistedSidecarLoads` (`WeakMap`) stays warm for all unchanged rows without breaking `onSidecarDirty` or `watcherHealthy`.

## Scope Boundaries (Non-Goals)

To remain strictly orthogonal to parallel Wave-2 slices:

- **TypeScript-only slice**: Do not modify any Rust files or vendored binaries under `packages/core/vendor/session-scan/`.
- Do not modify `enrichSingleRowSidecars()` or introduce per-sidecar `sidecarMask` invalidation (reserved for slice W10).
- Do not modify `packages/cli/src/serve/server/persisted-session-list-cache-fs.ts` (reserved for slice W10).
- Do not modify `packages/core/src/services/sessionService.ts` (already propagates `SessionListItem.recencyAt`; also near its file-size ratchet ceiling).

## Proposed Solution

### 1. Recency Prefill Wiring (`session-list.ts` & `persisted-session-list-cache.ts`)

- **`loadAllPersistedSummaries()`**:
  When iterating `page.items.slice(0, remaining)`, if `item.recencyAt !== undefined`, store `recencyBySessionId.set(summary.sessionId, { value: item.recencyAt, persisted: true })` (with no `ignoreSidecarEchoUntil` window). If `item.recencyAt === undefined`, call `recencyBySessionId.delete(summary.sessionId)` so a later duplicate-`sessionId` item without a valid sidecar cannot inherit an earlier overridden item's `recencyAt`.
- **Do not write `item.recencyAt` onto `BridgeSessionSummary` in `toSummary()`**:
  `BridgeSessionSummary` instances inside a cached snapshot are immutable for the snapshot's lifetime, while `enrichRecencyTimes()` merges persisted values via `laterActivityTimestamp(session.recencyAt, persisted)`. Pinning a cold-scan `recencyAt` onto `BridgeSessionSummary` would prevent downward timestamp edits or sidecar deletions (falling back to `createdAt`) from taking effect after watcher eviction. Storing prefilled recency exclusively in `recencyBySessionId` eliminates all disk reads while keeping watcher eviction exact for upward, downward, and delete mutations.
- **`refreshPersistedCatalogFiles()`**:
  Forward `item.recencyAt` when `readCatalogSessionItem()` provides one; after evicting dirty lowercase keys (and case twins) and bumping their `recencyInFlight` epochs, prefill `nextRecency.set(update.summary.sessionId, { value: update.recencyAt, persisted: true })`.
- **Truncated-catalog fallback (`> MAX_ORGANIZED_SESSIONS`)**:
  Collect `item.recencyAt !== undefined` into a request-local `recencyBySessionId` map returned alongside the fallback page so `enrichRecencyTimes()` avoids re-reading sidecars already parsed by Rust.
- **Mid-scan and mid-refresh concurrency guard (`persisted-session-list-cache.ts`)**:
  Previously, cold-scan snapshots always returned an empty `recencyBySessionId`, so a `.recency.json` or `.jsonl` watcher event arriving while `slot.inFlight` was running could not pin stale prefilled recency. With prefill active, both `InFlightLoad` and `InFlightIncrementalRefresh` now track `dirtyRecencySessionIds?: Set<string>` (and `recencyAllDirty?: boolean` on un-scoped `reconcile()` interrupts). Before installing or returning the completed snapshot, `PersistedSessionListCache` evicts every mid-flight dirty session ID (including case twins) via `deleteRecencyEntry()`.

### 2. Incremental Ordered List Maintenance (`session-list.ts`)

- **Sparse non-canonical filename index (`snapshotNonCanonicalFileNameToId`)**:
  A module-private `WeakMap<PersistedSessionListSnapshot, Map<string, string>>` stores only entries where `meta.fileName !== `${sessionId}.jsonl`` (size 0 in standard workspaces). `findExistingIdByFileName()` checks `storageMetaById.get(fileId)?.fileName === `${fileId}.jsonl``in`O(1)`first and falls back to the sparse map in`O(1)`, completely replacing the per-refresh `O(N)` `existingKeyByFileName` build.
- **Snapshot ordering invariant (`ensureSessionsSortedByStorageMeta`)**:
  `loadAllPersistedSummaries()` verifies order in a single `O(N)` pass and only sorts if an inversion exists (e.g. duplicate-`sessionId` override, cross-page mtime drift, or unsorted test mocks). Because both cold scan and incremental refresh preserve strict `compareStorageMeta` order, the default listing path directly reads `cachedCatalog.sessions` without cloning and re-sorting on every cache hit.
- **Bounded binary-search update (`buildIncrementallyUpdatedSessions`)**:
  For batches with `inserted.length <= INCREMENTAL_BINARY_INSERT_MAX` (`16`):
  - **Single-entry hot path** (`removedIds.size === 1 && inserted.length === 1`): locate `oldIdx` via binary search (`findSessionIndexByStorageMeta`, `O(log N)`). If the updated `meta` remains ordered relative to `oldIdx - 1` and `oldIdx + 1` (the common case when the top active session appends a line), copy via `currentSessions.slice()` and replace `nextSessions[oldIdx]` in place with 0 splices and 2 comparisons. Otherwise remove `oldIdx` and insert at `findStorageInsertIndex()` (`O(log N)` comparisons + `O(N)` array shift).
  - **Small mixed batches** (`inserted.length <= 16`): remove deleted/replaced IDs in one pass (or `O(log N)` lookup for 1 removal), then binary-insert each updated/created entry at `findStorageInsertIndex()`.
  - **Large batches** (`inserted.length > 16`, up to `MAX_INCREMENTAL_DIRTY_FILES = 64`): fall back to `sortSessionsByStorageMeta([...nextSummaryById.values()], nextStorageMetaById)`.
- **Recency cache reuse across incremental refreshes**:
  Keep `summaryById` and `storageMetaById` as independent `ReadonlyMap` copies so concurrent holders of a prior snapshot never observe a torn `sessions`/`storageMetaById` pair, and keep `promptTimesBySessionId` isolated (it has no in-flight epoch fence; skipped when empty). On the hot `.jsonl`-append path (where no refreshed item supplies a new `recencyAt`), reuse the mutable `recencyBySessionId` and `recencyInFlight` maps directly in place with delete-only dirty eviction and `inFlight.epoch` bumping. When a refreshed item does supply `recencyAt`, clone `recencyBySessionId` into a private map so `runIncrementalRefresh()` can evict any mid-refresh dirty IDs before publishing the new snapshot.

### 3. `persistedSidecarLoads` Reuse Semantics Audit

- **Unchanged rows (`N - K` sessions)**:
  `refreshPersistedCatalogFiles()` preserves the exact `BridgeSessionSummary` object reference for every unchanged row in both `summaryById` and `sessions`. Once `runIncrementalRefresh()` advances `slot.contentVersion` and binds `snapshotVersions` to the new snapshot, `isWatcherHealthy()` stays `true` and `persistedSidecarLoads.get(stored)` continues hitting the warm 15s cache for all unchanged rows (PR, artifact, goal, continuation skipped; worktree revalidated only per existing `revalidateWorktree` rules).
- **Changed rows (`K` sessions)**:
  Watcher events for `<id>.jsonl` / `<id>.title.json` and `reconcile({ sessionIds })` explicitly invoke `onSidecarDirty(snapshot, id)`, deleting the dirty row's `persistedSidecarLoads` entry, and `refreshPersistedCatalogFiles()` constructs a fresh `BridgeSessionSummary` with updated `updatedAt`/`displayName`. We deliberately do **not** migrate the old `PersistedSidecarLoad` onto the new summary object: a `PersistedSidecarLoad` caches a merged `BridgeSessionSummary` (including `updatedAt`, `displayName`, and `needsContinuation`), so migrating it would risk stale fields and violate `onSidecarDirty` contracts. Per-sidecar selective invalidation (`sidecarMask`) remains W10's scope.

## Design Decisions and Rationale

| Decision                                    | Choice                                                                                                                    | Rationale                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Where to store prefilled `item.recencyAt`   | `snapshot.recencyBySessionId` only (not `toSummary()`)                                                                    | Avoids pinning stale timestamps through `laterActivityTimestamp` when a `.recency.json` is edited downward or deleted                                                    |
| Mid-scan/mid-refresh `.recency.json` race   | Track `dirtyRecencySessionIds` on `InFlightLoad` & `InFlightIncrementalRefresh`                                           | Prevents an in-flight scan/refresh from installing pre-mutation recency into the cache after a concurrent write                                                          |
| Small-batch binary-insert threshold         | `INCREMENTAL_BINARY_INSERT_MAX = 16`                                                                                      | Covers 99%+ of incremental refreshes (1–16 dirty files) with `O(log N)` comparisons while falling back cleanly to `.sort()` for 17–64 file bursts                        |
| Map cloning strategy in incremental refresh | Copy `summaryById`, `storageMetaById`, non-empty `promptTimesBySessionId`; reuse `recencyBySessionId` + `recencyInFlight` | Preserves immutable snapshot integrity for `ReadonlyMap` fields and epoch-less prompt times, while avoiding `O(N)` cloning of the now-prefilled `recencyBySessionId` map |
| Dirty-row `persistedSidecarLoads` behavior  | Preserve unchanged rows; keep dirty row invalidated                                                                       | Preserves `onSidecarDirty` / `watcherHealthy` invariants with zero stale-sidecar risk; defers per-sidecar `sidecarMask` to W10                                           |

## Constraints and Risks

- **Shared mutable `recencyBySessionId` + `recencyInFlight`**: Both maps must always be reused as a pair, and every dirty-key eviction in `refreshPersistedCatalogFiles()` must bump `inFlight.epoch` before deleting entries so a concurrent `enrichRecencyTimes()` started on the prior snapshot cannot write a stale value back into the shared map. Covered by a dedicated regression test.
- **Snapshot ordering invariant**: Any future code constructing a `PersistedSessionListSnapshot` inside `session-list.ts` must preserve `compareStorageMeta` order in `sessions` (enforced by `ensureSessionsSortedByStorageMeta()` in `loadAllPersistedSummaries()` and `buildIncrementallyUpdatedSessions()` in `refreshPersistedCatalogFiles()`).
- **Host load variance in microbenchmarks**: Absolute wall-clock timings on shared multi-tenant hosts vary with CPU load; deterministic operation counts (`getSessionRecencyAt` calls, `fs.open(*.recency.json)` calls, and output parity assertions) are the authoritative primary invariant alongside ABBA interleaved timings.

## Validation Plan and Measured A/B Results

### Automated Tests

- New focused unit test files (both under the 1,000-line diff-scoped green budget):
  - `packages/cli/src/serve/server/session-list-catalog-recency.test.ts` (7 tests): catalog `item.recencyAt` prefill with 0 reads, missing sidecar `allowSidecarWrite: false -> true` fallback, real Rust `scan-catalog` 36-file mixed workspace zero-read proof, watcher upward/downward/delete eviction, live session cache bypass, mid-scan & mid-refresh & `reconcile` race eviction, duplicate-`sessionId` override cleanup, cross-refresh `recencyInFlight` epoch fencing, and truncated-catalog fallback prefill.
  - `packages/cli/src/serve/server/session-list-incremental-order.test.ts` (3 tests): 100% `compareStorageMeta` equivalence across single in-place updates (top and middle), cross-position moves, equal-mtime tie groups, single deletes/creates, small mixed batches (`<= 16`), large batches (`> 16`), non-canonical physical filenames, default cursor pagination walk, out-of-order cold-scan normalization, and unchanged-row `persistedSidecarLoads` reuse + `onSidecarDirty` preservation.
- Full existing `session-list*` and `persisted-session-list*` unit test suites (8 files, 267 tests).
- Gates: `npm run build`, `npm run typecheck`, changed-file ESLint/Prettier, `node scripts/ts-file-size-ratchet.mjs`, `npm run test:scripts:unit`, and `.github/scripts/check-test-file-size.mjs`.

### Same-Host ABBA Interleaved A/B Benchmark

- **Methodology**: Isolated 2,098-session corpus (`/tmp/perf-w1-corpus`, 2,098 valid `.jsonl` transcripts with equal-mtime tie groups + 2,098 `.recency.json` sidecars with distinct timestamps), real `qwen-session-scan` native binary, compiled `packages/cli/dist` artifacts (`origin/main` `11b3725024f` baseline vs this branch), 1 discarded warmup run + 10 balanced interleaved independent Node.js subprocesses (`A-B-B-A-A-B-B-A-B-A`, 5 runs per arm, Node `v26.12.1`, 32-core Linux host, loadavg `[40.51, 42.72, 52.95]`). Output parity (`top20`, `nextCursor`, `finalDefaultTop5`) asserted 100% identical across all 10 runs.

| Scenario (2,098 sessions)                                                                                         | Metric                                                                     | Baseline (`origin/main`) |  Patched (W1) |                                                                                              Delta |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -----------------------: | ------------: | -------------------------------------------------------------------------------------------------: |
| Cold scan + first `sortBy=recencyAt` (`view=organized, size=20`)                                                  | `getSessionRecencyAt` calls                                                |                    2,098 |         **0** |                                                                          **-100%** (deterministic) |
| Cold scan + first `sortBy=recencyAt` (`view=organized, size=20`)                                                  | Node `fs.open(*.recency.json)` calls                                       |                    2,098 |         **0** |                                                                          **-100%** (deterministic) |
| Cold scan + first `sortBy=recencyAt` (`view=organized, size=20`)                                                  | Post-scan Node enrich/sort/page median (`firstRecencyMs - listSessionsMs`) |                304.57 ms | **102.71 ms** | **-66.3%** (2.97× faster; non-overlapping across all 5 runs: `248.97–402.29` vs `77.46–123.29 ms`) |
| Cold scan + first `sortBy=recencyAt` (`view=organized, size=20`)                                                  | End-to-end `firstRecencyMs` median                                         |                379.72 ms | **274.89 ms** |                                     **-27.6%** (includes Rust scan I/O variance under loadavg 40+) |
| 100 single-file incremental refreshes (50 in-place top + 50 mid→top move, via `hasActivePersistedSessionsCached`) | Total 100 refreshes median                                                 |                336.75 ms | **256.76 ms** |                                                                                         **-23.8%** |
| 100 single-file incremental refreshes (via `hasActivePersistedSessionsCached`)                                    | Non-`readCatalogSessionItem` CPU/cache overhead median                     |                266.78 ms | **199.23 ms** |                                                                                         **-25.3%** |

## Acceptance Criteria

1. Cold scan of a workspace with valid `.recency.json` sidecars triggers **0** Node-side `getSessionRecencyAt` / `fs.open(*.recency.json)` calls on the first `sortBy=recencyAt` or default request.
2. Sessions without `.recency.json` (or with unreadable sidecars) remain unprefilled (`item.recencyAt === undefined`) and obey all existing `allowSidecarWrite` and watcher invalidation rules.
3. Watcher events on `.recency.json` (including downward timestamp edits and deletions), live sessions, and mid-scan/mid-refresh races never serve stale prefilled recency values.
4. Incremental refreshes produce an ordering 100% identical to full `compareStorageMeta` sorting across all single-file, small-batch, large-batch, equal-mtime tie, delete, create, and non-canonical filename transitions.
5. Unchanged rows continue hitting `persistedSidecarLoads` across incremental refreshes while `onSidecarDirty` and `watcherHealthy` remain intact.
6. All required build, typecheck, lint, format, ratchet, test-file-size, and unit test gates pass with zero regressions and no changes outside the TypeScript W1 boundary.
