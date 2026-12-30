> Languages: **English** | [简体中文](./2026-12-14-macos-unwatched-session-catalog-cache.zh-CN.md)

# macOS Unwatched Session Catalog Cache: Tiered Revalidation and In-Place Renewal

- **Status**: Proposed
- **Author**: Qwen Code Daemon Performance Track (P1-A)
- **Date**: 2026-12-14
- **Related**:
  - [PR #19295](https://github.com/QwenLM/qwen-code/pull/19295) — disables native `fs.watch` on macOS in `PersistedSessionListCache`
  - [2026-12-03 Rust Session Scanner](./2026-12-03-rust-session-scanner.md) — Rust `scan-catalog` and `dir-fingerprint` architecture
  - [PR #20494](https://github.com/QwenLM/qwen-code/pull/20494) (`b4ed9e0057`) — merged healthy-watcher soft revalidation (`persisted-session-list-soft-refresh.ts`) and shared `watchedIdleEvictMs` / `softWatchedMode` lifecycle

---

## 1. Problem Statement & Observed Bottlenecks

On macOS (`process.platform === 'darwin'`), `PersistedSessionListCache` intentionally disables native directory `fs.watch` (PR `#19295`). libuv multiplexes all FSEvents handles onto one shared CFRunLoop thread and blocks the JS main thread on `uv_sem_wait()` inside `FSWatcher.close()`, which previously froze the daemon for 85–200 s when multi-workspace caches expired together.

**Non-negotiable safety constraint**: Native `fs.watch` must remain disabled on macOS. All improvements must operate strictly within the unwatched (`dirFingerprint`) code path.

On a live macOS v0.30.0 daemon (12.78 h uptime, largest workspace containing 3,555 files / 1,448 `.jsonl` transcripts under `chats/`), steady-state Web Shell polling (`p50 = 10.09 s`) hits four compounding bottlenecks in the unwatched path:

1. **Guaranteed 2-second ETag bypass (`UNWATCHED_ETAG_MAX_AGE_MS = 2_000`)**:
   - `packages/cli/src/serve/server/persisted-session-list-cache.ts` rejects `peekFreshVersion()` whenever `now - value.lastVerifiedAt >= this.ttlMs` (`2_000 ms`).
   - `packages/cli/src/serve/server/session-list-etag.ts` also rejects fast 304 whenever `!fresh.hasHealthyWatcher && Date.now() - record.recordedAt >= UNWATCHED_ETAG_MAX_AGE_MS` (`2_000 ms`).
   - Because UI polling runs every ~10 s, 100% of steady-state polls miss the pre-scan 304 fast path. Measured `POST /sessions/catalog` latency jumps from **10.0 ms** (`1.2 KB`, 6 workspaces all 304) within 2 s to **62.2 ms** (`42.1 KB`) at 2.2 s, totaling **68.6 s** across 848 calls (avg 80.9 ms, p95 187 ms, max 1,234 ms).
2. **Full-directory `lstat` on every 10-second poll**:
   - After falling through to `PersistedSessionListCache.lookup()`, `now - value.lastVerifiedAt >= this.ttlMs` forces `forceFullStat = true`, causing `verifyCatalogDirFreshAsync()` in `packages/cli/src/serve/server/persisted-session-list-cache-fs.ts` to re-fingerprint all 3,555 entries (spawning `dir-fingerprint` or issuing thousands of `lstat` calls) even when zero files changed.
   - Four libuv FS threads accumulated **54 s** of pure kernel-space syscall CPU time.
3. **30-second whole-slot hard eviction**:
   - `watchedTtlMs = 30_000` destroys the entire `CachedSnapshot` and its secondary caches (`promptTimesBySessionId`, `recencyBySessionId`) every 30 s, forcing a cold full-directory scan (~161.6 ms on the 3,555-file workspace) even when the directory is completely idle.
4. **Whole-slot invalidation on active-session `reconcile()`**:
   - `PersistedSessionListCache.reconcile()` requires `slot.watcher !== undefined && value.lightweightWatcherMode`. On macOS it falls back to `invalidateSlot()`, discarding all 1,448 cached summaries whenever any live turn updates one session.

### Alignment With Merged PR #20494

PR `#20494` (`b4ed9e0057`) landed soft revalidation (`persisted-session-list-soft-refresh.ts`), `watchedIdleEvictMs` (`300_000 ms`), `softWatchedMode`, `lastRevalidatedAt`, `lastAccessedAt`, and `onPromptTimeDirty` for prompt-time flight invalidation. However, it leaves four macOS unwatched bottlenecks unresolved: `peekFreshVersion()`'s 2 s and 30 s cutoffs, `UNWATCHED_ETAG_MAX_AGE_MS = 2_000`, every-10 s full-directory `forceFullStat` sweeps, and unwatched `reconcile()` whole-slot invalidation.

To stay cleanly orthogonal and avoid duplicating lifecycle state, this design reuses PR `#20494`'s `watchedIdleEvictMs`, `softWatchedMode`, `lastRevalidatedAt`, `lastAccessedAt`, and `onPromptTimeDirty` plumbing while placing all new unwatched revalidation logic in a dedicated module:

- `packages/cli/src/serve/server/persisted-session-list-unwatched-revalidation.ts`

Changes to `persisted-session-list-cache.ts`, `session-list-etag.ts`, and `session-list.ts` remain minimal, additive hooks on the unwatched (`dirFingerprint`) branch and never alter the healthy-watcher (`lightweightWatcherMode`) path.

---

## 2. Correctness Invariants & Filesystem Threat Model

Without `fs.watch`, disk mutations divide into two classes relative to `stat(chatsDir)`:

| Mutation Class                                                                                                                                                                                                                                      | Changes `stat(chatsDir)` (`dev`/`ino`/`mtimeMs`/`ctimeMs`)? | How This Design Detects It                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Create, delete, rename `.jsonl` or `.title.json` (daemon or external CLI)                                                                                                                                                                           | **Yes**                                                     | Immediately on next `stat(chatsDir)`                                                                                                         |
| Atomic tmp+rename write of any sidecar (`.artifacts.json`, `.pr.json`, `.goal.json`, `.worktree.json`, `.prompt-time.json`, `.recency.json`)                                                                                                        | **Yes**                                                     | Immediately on next `stat(chatsDir)`                                                                                                         |
| Directory deleted, recreated, or replaced (`dev`/`ino` change or `ENOENT`)                                                                                                                                                                          | **Yes**                                                     | Immediately on next `stat(chatsDir)` → hard eviction & full scan                                                                             |
| Daemon live session turn or `reconcile(scope, { sessionIds })`                                                                                                                                                                                      | Optional (append does not)                                  | Immediately via `liveFingerprint` + incremental `slot.dirtyFiles` (no cold scan)                                                             |
| Organization change (`session-organization.json`) or worktree marker change outside `chats/`                                                                                                                                                        | Outside `chats/`                                            | Immediately via existing `readOrgStamp()` and `worktreeTargetsStillMatch()`                                                                  |
| **In-place append to an existing `.jsonl` or `.title.json`** (same inode, e.g., external CLI)                                                                                                                                                       | **No**                                                      | Hot-tier `lstat` (Top-K newest + daemon-pinned + displayed page) every `ttlMs` (2 s); cold-tier full fingerprint every `watchedTtlMs` (30 s) |
| **In-place append or in-place truncate-overwrite to an existing row sidecar** (notably `.ledger.jsonl` append, or non-atomic overwrite of `.artifacts.json` / `.pr.json` / `.goal.json` / `.worktree.json` / `.prompt-time.json` / `.recency.json`) | **No**                                                      | Per-page existing sidecar `lstat` stamps checked on every fast-304 (`< 0.5 ms`)                                                              |
| Same coarse FS clock tick (`COARSE_FS_CLOCK_TICK_MS = 50 ms`) multi-write / ABA                                                                                                                                                                     | `mtimeMs` may tie                                           | Existing `clockTickSettled` gate rejects fast-304 and forces verification until timestamps settle past 50 ms                                 |

---

## 3. Architecture & Detailed Design

### 3.1 In-Place Renewal Reusing `watchedIdleEvictMs` & `softWatchedMode`

Reuse `PersistedSessionListCacheOptions.watchedIdleEvictMs` (configured in `session-list.ts` as `PERSISTED_SESSION_LIST_WATCHED_IDLE_EVICT_MS = 300_000 ms`, 5 minutes) and `CachedSnapshot`'s existing `softWatchedMode`, `lastRevalidatedAt`, and `lastAccessedAt` fields:

- Callers that omit `watchedIdleEvictMs` retain the existing 30 s hard-expiry semantics for full backward compatibility.
- A cached snapshot enters unwatched soft-fingerprint mode (`isUnwatchedSoftFingerprint`) only when **all** of the following hold:
  1. `softWatchedMode === true` (`watchedIdleEvictMs > watchedTtlMs`, `effectiveTtlMs === watchedTtlMs`, `supportsIncrementalRefresh === true`, `watchDir !== undefined`)
  2. `slot.watcher === undefined` and `!value.lightweightWatcherMode` (unwatched mode)
  3. `dirFingerprint !== undefined` (fail closed to short `ttlMs = 2_000` on `missing`, `oversized`, or `stat_failed`)

Each unwatched soft-fingerprint `CachedSnapshot` attaches `unwatchedState: UnwatchedFingerprintState`:

```ts
export interface UnwatchedFingerprintState {
  hotFiles: string[];
  pinnedHotFiles: Set<string>;
  pendingDirReconcile: boolean;
  reconcileEpoch: number;
}
```

Lifecycle rules:

- **Expiry timer & memory bound (`scheduleExpiry` / `evictFor`)**: Reuses `PersistedSessionListCache`'s `watchedIdleEvictMs` idle rescheduling and `lastAccessedAt` LRU eviction under `maxRetainedSummaries` (50,000).
- **30 s renewal (`isUnwatchedFullVerifyDue`)**: When `now < value.lastRevalidatedAt || now - value.lastRevalidatedAt >= value.ttlMs` (`30_000 ms`), the slot is **not** evicted. Instead, both `lookup()` and `peekFreshVersion()` run a single-flight full directory fingerprint check (`verifyCatalogDirFreshAsync(..., forceFullStat = true)`):
  - `'fresh'`: renews `value.lastRevalidatedAt`, `value.lastVerifiedAt`, and `value.lastAccessedAt` in place, refreshes `hotFiles`, and preserves the snapshot plus its `promptTimesBySessionId` and `recencyBySessionId` maps (zero cold scans).
  - `'content_changed'`: runs `tryFingerprintIncrementalRefresh` (up to `MAX_INCREMENTAL_DIRTY_FILES = 64` files), updates `dirFingerprint` and `hotFiles`, and renews `lastRevalidatedAt`/`lastVerifiedAt` anchored to `captureStartedAt` in place (zero cold scans).
  - `'dir_replaced'`, `> 64` changed files, `refreshFiles` failure/`undefined`, `oversized`, or `stat_failed`: fails closed to slot eviction and a fresh full scan.

### 3.2 Tiered Revalidation (Directory Stat → Hot-Tier `lstat` → 30 s Cold Fallback)

#### Hot-Tier Selection (`selectHotTierFiles`)

- Constant: `UNWATCHED_HOT_TIER_MAX_FILES = 64` (plus paired `.title.json` / `.jsonl` companions present in `dirFingerprint.relevantFiles`, capped at `96`).
- If `fp.relevantFiles.size <= 64`: the hot tier is **100% of `fp.relevantFiles`**, matching full-directory precision with `< 1 ms` latency and zero Rust helper spawns.
- If `fp.relevantFiles.size > 64`: select the Top-64 filenames ordered by `Math.max(stamp.mtimeMs, stamp.ctimeMs)` descending, plus any companion `.title.json` / `.jsonl` present in `fp.relevantFiles`.
- Union with:
  - `unwatchedState.pinnedHotFiles` (capped at `UNWATCHED_PINNED_HOT_MAX_FILES = 64`, populated by `reconcile(scope, { sessionIds })`).
  - Caller-supplied `focusSessionIds` (passed by `session-list-etag.ts` from `record.pageSessionIds`) mapped via `storageMetaById` + canonical `<id>.jsonl` / `<id>.title.json` so even paginated historical pages are covered on every hot probe.

#### Revalidation Decision Tree

On every `peekFreshVersion()` or `lookup()` against a renewable unwatched slot:

1. **Hard-expiry check**: If `now < value.lastAccessedAt || now - value.lastAccessedAt >= watchedIdleEvictMs`, fail closed (`peekFreshVersion` returns `undefined`; `lookup` evicts and rescans). Otherwise touch `value.lastAccessedAt = now`.
2. **Directory stat (`stat(watchDir)`, `< 0.05 ms`)**:
   - Missing, non-directory, or `dev`/`ino` changed → `dir_replaced` (`peekFreshVersion` returns `undefined`; `lookup` evicts and rescans).
   - `dirClockChanged || !fp.clockTickSettled`:
     - In `peekFreshVersion`: immediately return `undefined` so the request enters `lookup()` + `listWorkspaceSessionsForResponse()` to pick up new files or newly created/atomically replaced sidecars.
     - In `lookup()`: run `revalidateCachedDirectory(..., forceFullStat = true)`:
       - If `'fresh'` (meaning only non-catalog files such as `.artifacts.json` or `.prompt-time.json` changed directory mtime): bump `slot.sidecarVersion` (preventing stale fast-ETag reuse), notify `onPromptTimeDirty(scope, null, 'sidecar')`, renew `lastRevalidatedAt`/`lastVerifiedAt`/`lastAccessedAt`, clear `pendingDirReconcile`, and proceed to `runIncrementalRefresh` if `slot.dirtyFiles` is non-empty.
       - If `'content_changed'`: run `tryFingerprintIncrementalRefresh` (waiting for any prior `inFlightRefresh`, merging pending `slot.dirtyFiles`) and renew in place.
       - If `'dir_replaced'`: evict and full-scan.
3. **Steady-state path (`dirClockChanged === false && fp.clockTickSettled === true`)**:
   - **Pending directory reconcile** (`pendingDirReconcile === true`):
     - `peekFreshVersion` returns `undefined`.
     - `lookup()` runs `readdir(watchDir)` (`< 0.3 ms`) to detect any added/removed relevant filenames relative to `fp.relevantFiles` and merges them into `slot.dirtyFiles`, guarding against concurrent `reconcileEpoch` bumps (two consecutive bumps fail closed to a full scan). If directory entries were added or removed, it delegates to full fingerprint diff; otherwise it runs `runIncrementalRefresh` only on `slot.dirtyFiles` and updates those individual stamps in `fp.relevantFiles` using pre/post `lstat` validation.
   - **Cold full fallback due (`now < value.lastRevalidatedAt || now - value.lastRevalidatedAt >= value.ttlMs`)**:
     - Both `lookup()` and `peekFreshVersion()` coalesce onto a single-flight `revalidateCachedDirectory(..., forceFullStat = true)`.
     - If `'fresh'` and `dirMtimeMs`/`dirCtimeMs` did not change: renew `lastRevalidatedAt`, `lastVerifiedAt`, and `lastAccessedAt` in place, refresh `hotFiles`, and return `fingerprintVerified: true` from `peekFreshVersion()` (serving fast 304 across the 30 s boundary with zero cold scans and without re-running `listWorkspaceSessionsForResponse`).
     - If `'fresh'` but `dirClockChanged` occurred concurrently: bump `slot.sidecarVersion` and call `onPromptTimeDirty(scope, null, 'sidecar')`; `peekFreshVersion()` returns `undefined` so sidecar changes are never masked.
     - If `'content_changed'` or `'dir_replaced'`: `peekFreshVersion()` returns `undefined`; `lookup()` runs incremental refresh or full scan.
   - **Hot-tier probe due (`now < value.lastVerifiedAt || now - value.lastVerifiedAt >= this.ttlMs`)**:
     - Run a single-flight baseline hot probe (`probeHotTierFilesAsync`: concurrency-16 `lstat` over `hotFiles ∪ pinnedHotFiles`, typically 64–96 files, `< 1.5 ms`). Any detected transcript drift marks `slot.dirtyFiles` and notifies `onPromptTimeDirty(scope, sessionId, 'transcript')`.
     - In `peekFreshVersion()`, also probe any `focusSessionIds` files not already covered by the baseline hot set using the caller's `signal` (zero extra files for page 1; at most ~20 for deep pages).
     - Error handling:
       - Any non-`ENOENT` `lstat` error (e.g., `EACCES`) → fail closed (`stat_failed`, falling through to existing error/coalescing behavior).
       - Any `ENOENT` or post-probe `stat(watchDir)` clock change → directory structure changed; `peekFreshVersion()` returns `undefined` and `lookup()` runs full directory diff.
       - Any changed file stamp (`ino`/`size`/`mtimeMs`/`ctimeMs` mismatch) → add changed names to `slot.dirtyFiles` (or evict if `> 64` or incremental refresh unsupported). `peekFreshVersion()` returns `undefined`; `lookup()` runs `runIncrementalRefresh` on just the changed files and updates `fp.relevantFiles` after pre/post `lstat` agreement (marking `fp.clockTickSettled = false` if the new stamp is inside the 50 ms tick window).
       - Zero changes → update `value.lastVerifiedAt = probeStartedAt`, return `fingerprintVerified: true` in `peekFreshVersion()` / `cache_hit` in `lookup()`.
   - **Within `ttlMs` (`0 <= now - value.lastVerifiedAt < this.ttlMs`)**:
     - Baseline hot set was verified within 2 s and `stat(watchDir)` just confirmed unchanged directory identity and clocks.
     - In `peekFreshVersion()`, if `focusSessionIds` includes cold-tier files outside `hotFiles ∪ pinnedHotFiles`, probe only that difference set so paginated requests never bypass verification after a page-1 probe.
     - Return `fingerprintVerified: true`!

### 3.3 Unwatched Fast-ETag Extension & Per-Page Sidecar Stamp Checks

In `packages/cli/src/serve/server/persisted-session-list-cache.ts`:

- Keep `hasHealthyWatcher: false` strictly unchanged for unwatched slots so existing consumers (`session-list.ts` `isWatcherHealthy()`, `standalone-session-service.ts`, and `session-list-etag.test.ts` R3-21) preserve exact semantics.
- Add optional fields on `PersistedSessionListFreshVersion`:
  - `fingerprintBacked?: boolean` (returned by `getCurrentVersions` when the slot is in unwatched renewable mode)
  - `fingerprintVerified?: boolean` (returned by `peekFreshVersion` when directory + hot-tier/focus verification succeeded)

In `packages/cli/src/serve/server/session-list-etag.ts`:

- Add `UNWATCHED_FINGERPRINT_ETAG_MAX_AGE_MS = 300_000` while preserving `UNWATCHED_ETAG_MAX_AGE_MS = 2_000` for degraded/untracked unwatched entries.
- In `recordSessionListResponseEtag()`, when `!versions.hasHealthyWatcher && versions.fingerprintBacked === true`:
  - Probe the 7 row sidecar paths in `chatsDir` for each `pageSessionId` (`.artifacts.json`, `.pr.json`, `.goal.json`, `.worktree.json`, `.prompt-time.json`, `.recency.json`, plus `.ledger.jsonl` for `archiveState === 'active'`).
  - Record only **existing** sidecar files and their `lstat` bigint stamps (`dev`, `ino`, `nlink`, `size`, `mtimeNs`, `ctimeNs`).
  - Anchor the 50 ms settlement check to `Math.min(capture.startedAtMs, Date.now())` using exact BigInt nanosecond comparison so an in-place sidecar write landing between response construction and ETag recording cannot bind a new stamp to a stale body.
  - Fail closed (`unwatchedSidecarsTracked = false`) if any session ID fails path-safety validation, if a non-`ENOENT` `lstat` error occurs, if any existing sidecar is not settled relative to the anchored reference clock, or if existing tracked sidecars exceed `MAX_UNWATCHED_TRACKED_SIDECARS = 256`.
  - Why absent sidecars need no tracking: creating a previously absent sidecar modifies `chatsDir` `mtimeMs`/`ctimeMs`, which `stat(chatsDir)` detects immediately.
- In `checkFastSessionListNotModified()`:
  - Pass `record.pageSessionIds` as `focusSessionIds` to `peekFreshPersistedSessionListVersions()`.
  - Compute `etagAgeMs = Date.now() - record.recordedAt`; if `etagAgeMs < 0` (clock rollback), fail closed.
  - If `fresh.hasHealthyWatcher`: use existing healthy-watcher path.
  - Else if `fresh.fingerprintVerified && record.unwatchedSidecarsTracked`:
    - Reject if `etagAgeMs >= UNWATCHED_FINGERPRINT_ETAG_MAX_AGE_MS`.
    - Concurrently `lstat` `record.unwatchedSidecarChecks` (typically 20–40 files, `< 0.5 ms`); any missing file or stamp mismatch immediately invalidates fast 304 and serves fresh `200`.
  - Else: enforce `etagAgeMs >= UNWATCHED_ETAG_MAX_AGE_MS` (`2_000 ms`) fail-closed.

### 3.4 Incremental `reconcile()` for Unwatched Fingerprint Slots

In `PersistedSessionListCache.reconcile()`:

- When the slot has no watcher but holds a valid non-expired `unwatchedState` + `dirFingerprint` + `supportsIncrementalRefresh` (and no active `inFlight`/`inFlightRefresh`/`revalidation`), instead of calling `invalidateSlot()`:
  - Bump `slot.sidecarVersion` and `unwatchedState.reconcileEpoch`, and set `unwatchedState.pendingDirReconcile = true`.
  - Validate `options?.sessionIds` with the same path-safety filter, resolve case-insensitive filenames from `storageMetaById`, add them to `slot.dirtyFiles` and `unwatchedState.pinnedHotFiles` (evicting oldest pinned entries past 64), and invalidate `onSidecarDirty`, `onSidecarMaskDirty`, `promptTimesBySessionId`, and `recencyBySessionId` for those IDs.
  - If `slot.dirtyFiles.size > MAX_INCREMENTAL_DIRTY_FILES`, fall back to `invalidateSlot()`.
- Slots without `unwatchedState` (e.g., plain `new PersistedSessionListCache(2_000, 50_000)` without `watchDir`/`refreshFiles`/`watchedIdleEvictMs`) continue falling back to `invalidateSlot()`.

---

## 4. Edge Cases & Adversarial Analysis

| Scenario                                                                                                                 | Expected Behavior                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External CLI creates a new `.jsonl`                                                                                      | `stat(chatsDir)` detects clock change on next request → `peekFreshVersion` misses → `lookup` diffs directory and incrementally refreshes the new file → `200` immediately                                                  |
| External CLI appends in place to a recent/displayed `.jsonl`                                                             | Within `ttlMs` (2 s): coalesced. At `>= 2 s`: hot-tier `lstat` detects size/mtime drift → marks file dirty → `peekFreshVersion` misses → `lookup` refreshes only that file (zero cold scan, zero full-dir `lstat`) → `200` |
| External CLI appends in place to an ancient cold-tier `.jsonl` (rank > 64, not on current page)                          | Detected within `watchedTtlMs` (30 s) by the cold full fingerprint renewal → incrementally refreshed (zero cold scan) → `200`                                                                                              |
| External CLI deletes or archives a `.jsonl`                                                                              | `stat(chatsDir)` changes immediately (and hot-tier `ENOENT` falls back to full diff) → incremental removal → `200`                                                                                                         |
| Atomic `.title.json` or row sidecar update (`.artifacts.json`, `.pr.json`, `.worktree.json`)                             | `stat(chatsDir)` changes immediately → `peekFreshVersion` misses → `lookup` refreshes `.title.json` incrementally or bumps `sidecarVersion` on non-catalog sidecar → `200` immediately                                     |
| In-place `.ledger.jsonl` append (same inode, unchanged `chatsDir` mtime)                                                 | Per-page `unwatchedSidecarChecks` detects stamp drift on the very next conditional request (`< 0.5 ms`) → `200` immediately                                                                                                |
| Hidden subagent `.jsonl` in-place append                                                                                 | Hot-tier detects change → `refreshFiles` returns same snapshot reference → `contentVersion` stays unchanged, `fp.relevantFiles` stamp updates → subsequent polls hit fast `304` without thrashing                          |
| Concurrent requests during hot-tier or cold-tier probe + one caller aborts                                               | Shared probe uses `waitForSessionListLoad` ref-counted `AbortController`; cancelling one waiter does not abort the shared probe; cancelling all waiters aborts and cleans up                                               |
| Wall-clock jump backward (`now < lastVerifiedAt`, `now < lastRevalidatedAt`, `now < lastAccessedAt`, `now < recordedAt`) | Every comparison fails closed: forces revalidation or falls back to `lookup` / eviction                                                                                                                                    |
| Oversized directory (`> 50,000` files) or persistent `EACCES`                                                            | `dirFingerprint` is absent or `stat_failed` → `unwatchedState` is never enabled; fails closed to short `2_000 ms` TTL and existing shared-retry behavior                                                                   |
| Idle workspace memory bound                                                                                              | Evicted after `watchedIdleEvictMs` (300 s) without reads, or earlier via LRU `maxRetainedSummaries` (50,000)                                                                                                               |

---

## 5. Verification & Acceptance Criteria

1. **Unit tests**:
   - External create, delete, rename, and directory replacement invalidate immediately on unwatched darwin mode.
   - External in-place `.jsonl` append on hot-tier/displayed files invalidates at `ttlMs` (2 s) via hot-tier `lstat` without full-directory `lstat` or cold scans.
   - External in-place `.jsonl` append on cold-tier historical files (> 64 rank) is caught at the 30 s cold fallback via incremental refresh without cold scans.
   - Crossing 30 s (`watchedTtlMs`) renews the unwatched snapshot in place (`loader` called once) and keeps fast-304 armed; idle eviction triggers after `watchedIdleEvictMs`.
   - In-place `.ledger.jsonl` and atomic `.artifacts.json` / `.title.json` / `.pr.json` / `.worktree.json` updates invalidate fast 304 accurately.
   - Unwatched `reconcile(scope, { sessionIds })` incrementally refreshes only the dirty session without cold rescanning.
   - Concurrent probe coalescing, waiter abort isolation, clock rollback fail-closed, and degraded `R3-21` 2 s fallback remain green.
2. **Real-process macOS A/B benchmark** (3,500 historical `.jsonl` files, isolated `HOME`, real `qwen serve` on darwin):
   - Conditional `GET /workspaces/:ws/sessions` (`If-None-Match`) and `POST /sessions/catalog` (per-workspace `etag`) at `2.5 s`, `10 s`, and `35 s` intervals achieve 100% `304` hits after warm-up with zero cold rescans and dramatic latency reduction vs baseline.
   - External new `.jsonl` creation and recent `.jsonl` in-place append invalidate to `200` with updated data.
3. **Repository gates**:
   - `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, `process-env-guard`, and targeted vitest suites all pass with zero warnings.
