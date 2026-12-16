# Persisted Cross-Process Transcript Index Cache

[English](2026-12-07-persisted-transcript-index-cache.md) | [简体中文](2026-12-07-persisted-transcript-index-cache.zh-CN.md)

**Status:** Implemented (Phase 2 of [#19309](https://github.com/QwenLM/qwen-code/issues/19309))
**Date:** 2026-12-07

## Problem Statement

PR #19323 fixed the in-process cold-restore cache bypass by routing `SessionTranscriptReader.readRestoreProjection` through `getCachedIndex`. However, in `qwen serve`, transcript readers run in two separate OS processes:

1. **Parent daemon process**: serves HTTP `GET /session/:id/transcript`, `GET /session/:id/turn-index`, `GET /session/:id/turns/:promptId/hooks`, `GET /workspaces/:workspace/session/:id/tool-calls`, and workspace-qualified variants directly against persisted transcripts so snapshots survive workspace child exits and untrusted secondary workspaces never spawn an ACP child.
2. **Workspace `--acp` child process**: executes `POST /session/:id/load` and `POST /session/:id/resume` (`SessionService.readRestoreProjection` inside `Config.initialize()`).

Because `indexCache` is a process-local `Map`, two redundant full-file index builds still happen on `qwen serve` for large sessions (250–450 MiB):

- Warming the daemon's cache via `GET /session/:id/turn-index` or `GET /session/:id/transcript` does not prevent the child's subsequent cold `POST /session/:id/load` from scanning the transcript from byte 0.
- Cold-loading a session via `POST /session/:id/load` warms the child's cache, not the daemon's cache, so the UI's immediate follow-up `GET /session/:id/turn-index`, `GET /session/:id/turns/:promptId/hooks`, and `GET /session/:id/transcript` requests re-index the entire file in the parent daemon.

## Goals

1. Eliminate duplicate full-file transcript index builds across the `qwen serve` parent daemon and workspace `--acp` child in **both directions** (daemon read → child cold restore, and child cold restore → daemon follow-up reads).
2. Support **cross-process incremental extension**: when Process A persists snapshot `S1` (with the one-way `prefixSha256` digest, omitting SHA-256 midstate tail buffers so zero raw transcript bytes ever enter the cache) and Process B observes append-only growth `S2 > S1`, Process B hydrates `S1` as its incremental base, verifies the prefix digest via native OpenSSL `verifyPrefixSha256`, and scans only `[S1 .. S2)`.
3. Preserve all security and lifecycle invariants of the [untrusted persisted transcript design](untrusted-persisted-transcript.md):
   - Keep HTTP transcript/turn-index/turn-hooks/tool-calls routes daemon-local.
   - Untrusted secondary workspaces (`runtime.trusted === false`) never read, write, or create directories in the persisted index cache.
   - Never persist authorization decisions (`validateFirstRecord`), message bodies, or decoded Managed projections (`managedProjections`).
   - Fail closed silently to normal `buildIndex` on any corruption, truncation, symlink, schema mismatch, or I/O error.
4. Require **zero ACP protocol, `acp-bridge`, or native binary changes**.

## Non-Goals

- Cross-process sharing of decoded Managed message projections (`managedProjections`) or hook aggregates (`hookTurns`). Only the physical `TranscriptIndex` metadata (byte offsets, hints, chain/navigation arrays, and incremental prefix hash state) is persisted.
- Changing the in-memory `indexCache` class budgets (64 MiB shared, 256 MiB oversized, 32-entry global LRU, 5-minute TTL).
- Persisting caches for small transcripts (`< 1 MiB`), where a fresh scan already completes in a few milliseconds.
- Cross-process in-flight build locking (if daemon and child race on a completely cold session simultaneously, both may build and the monotonic no-clobber write guard ensures the cache file remains consistent).

## Proposed Solution

Add a versioned, bounded, compact-JSON on-disk transcript index cache in a dedicated module (`packages/core/src/services/session-transcript-index-cache.ts`) consumed exclusively by `getCachedIndex` inside `packages/core/src/services/session-transcript-reader.ts`.

### Why a Bounded Disk Cache Over ACP/HTTP IPC

| Criterion                                            | Bounded Disk Cache (Selected)                                                                                   | Daemon ↔ Child IPC / ACP `_meta`                                    |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Daemon → child (`turn-index` → `load`)               | Supported directly                                                                                              | Requires new ACP `_meta` or loopback fetch                           |
| Child → daemon (`load` → `turn-index`/`transcript`)  | Supported directly                                                                                              | Requires pushing multi-MB payload back over ACP response or callback |
| Cross-restart & child-respawn reuse                  | Supported automatically                                                                                         | Lost on child respawn or daemon restart                              |
| Standalone CLI `--resume` reuse                      | Supported automatically                                                                                         | Not applicable                                                       |
| Writer-lease multi-read during `Config.initialize()` | Works seamlessly without protocol coupling                                                                      | Tight coupling with lease acquisition & Managed repair retries       |
| Surface area                                         | Pure TS inside `packages/core` + 5-line `runtime.trusted` wiring in `serve/routes/session/transcript-routes.ts` | Crosses `core`, `acp-bridge`, `acp-integration`, and `serve`         |

### Benchmarks Motivating Compact JSON v1

Measured on Linux x86_64 via an ad-hoc synthetic JSONL harness against `serializePersistedTranscriptIndex` / `parsePersistedTranscriptIndex` (note: `scripts/bench-transcript-index.mjs` deliberately disables the persisted disk cache so its JS-vs-Rust A/B numbers stay cold-start):

- **31.0 MiB** (3,940 records / 1,970 turns): Rust build `203.2 ms`, JS build `280.9 ms`, compact JSON cache `188 KiB` (0.6% of transcript), write `1.4 ms`, read + hydrate `6.0 ms` (**34× vs Rust / 47× vs JS**).
- **236.5 MiB** (30,000 records / 15,000 turns): Rust build `1,135.3 ms`, JS build `1,639.7 ms`, compact JSON cache `1.5 MiB` (0.6% of transcript), write `7.3 ms`, read + hydrate `53.2 ms` (**21× vs Rust / 31× vs JS**).

Compact JSON (array-of-tuples for `byUuid` and `physicalRecords` with a boolean flags bitmask) is memory-safe (`JSON.parse` cannot trigger V8 deserializer aborts on tampered bytes), Node-version-independent, zero-dependency, and strictly schema-validated before hydration.

### Storage Layout & Bounds

- **Directory**: `<runtimeBaseDir>/cache/transcript-index/` (mode `0o700`, parent `cache/` mode `0o700`).
  - Keeping cache files outside `chats/` guarantees zero interference with session catalog scanning, archiving, deletion, or export.
  - Respects `QWEN_RUNTIME_DIR` / `runtimeBaseDir` automatically for full test and multi-runtime isolation.
- **Filename & v2 Envelope Format**: `<sha256(filePath)>.v2.json` (mode `0o600`). One file per transcript path; appends and rewrites replace it atomically via temp file + per-target `.lock` + `rename`. Each file is a 2-line NDJSON envelope:
  - Line 1 (header, `< 16 KiB`): `{"v":2,"fp":...,"id":[dev,ino],"sz":...,"lu":...,"est":...,"sha256":"<64-hex>"}` allowing header-only peek without reading or parsing the body.
  - Line 2 (body): compact JSON containing the echoed header fields plus the physical index metadata and optional one-way `prefixSha256` incremental state (never `linearMidstate` or `chunkState`, whose incomplete 64-byte block tail buffers could otherwise retain up to 63 raw transcript bytes). `header.sha256` covers the canonical unsigned header fields (`v`, `fp`, `id`, `sz`, `lu`, `est`) plus `\n` plus the exact UTF-8 bytes of Line 2, so corrupting `header.est` alone or flipping a valid enum value in Line 2 both fail integrity verification and fall back to rebuild.
- **Limits**:
  - `PERSISTED_INDEX_CACHE_MIN_SNAPSHOT_BYTES = 1 * 1024 * 1024` (1 MiB). Transcripts below 1 MiB skip disk cache read/write.
  - `PERSISTED_INDEX_CACHE_MAX_FILE_BYTES = 32 * 1024 * 1024` (32 MiB) per serialized cache file (both read ceiling and write ceiling).
  - `PERSISTED_INDEX_CACHE_MAX_FILES = 32` and `PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES = 128 * 1024 * 1024` (128 MiB) global cache-directory cap, pruned by oldest `mtimeMs` after writes (plus stale `.tmp-*` cleanup older than 5 minutes, dead-owner `.lock` cleanup via the shared liveness check, and removal of any older versioned `.v<k>.json` cache files with `k < PERSISTED_INDEX_CACHE_VERSION`). Session delete/archive intentionally does not couple to the cache directory: stale entries never match a recreated file thanks to `(filePath, dev, ino, snapshotSize, lastUpdated)` validation, contain zero raw transcript text, and age out via LRU eviction.
- **Kill switch**: `QWEN_DISABLE_PERSISTED_TRANSCRIPT_INDEX_CACHE=1` disables both persisted reads and writes (mirroring `QWEN_DISABLE_RUST_TRANSCRIPT_INDEX=1`).

### Lookup, Admission, and Persistence Flow in `getCachedIndex`

1. **In-memory lookup (unchanged)**: exact in-memory `indexCache` hit returns immediately (`onCacheState('hit')`); in-flight shared task attaches (`onCacheState('pending')`).
2. **Inside `createSharedAbortableTask`** (so concurrent callers in the same process coalesce onto a single disk read):
   - When `allowPersistedIndexCache === true` and `snapshotSize >= minSnapshotBytes` and persisted cache is not disabled:
     - Acquire one `transcriptBuildSemaphore` permit covering disk lookup, prefix hydration, and (when a prefix hit or disk miss proceeds to scan) `buildIndex` itself (passing the held permit into `buildIndex` so `maxConcurrentTranscriptBuilds = 1` neither self-deadlocks nor lets queued incremental sessions stack multiple decoded prefixes in memory), and compute the current process's heap budgets via the same `computeIndexHeapBudgets()` helper `buildIndex` uses.
     - Open `<cacheDir>/<sha256(filePath)>.v2.json` after `lstat` symlink checks with lazily resolved `O_RDONLY | O_NOFOLLOW`, verify regular file and size `<= 32 MiB`, and read only the first header line (`<= 16 KiB`).
     - **Header-first short-circuit**: if `(filePath, dev, ino)` do not match, or the on-disk snapshot is neither an exact `(snapshotSize, lastUpdated)` match nor a strictly longer prefix than any resident in-memory `base` (`header.sz > minPrefixSize`), close the fd immediately without reading or parsing Line 2 (eliminating wasted decode work on same-process appends).
     - **Pre-read & pre-parse heap budget gates**: reject with `SessionTranscriptTooLargeError` (`dimension: 'index'`) before reading Line 2 if OS `st.size > maxHeapGrowthBytes`; otherwise read Line 2, verify the full envelope SHA-256 (`canonicalHeader + "\n" + bodyLine`) against `header.sha256` first (so a corrupted `header.est` falls back to `buildIndex` and self-heals instead of falsely throwing 413), then check `Math.max(header.est, st.size)` against `maxIndexBuildBytes` and `maxHeapGrowthBytes` **before** calling `JSON.parse(bodyLine)`. After hydrating, re-verify `estimateIndexCacheBytes(index)` and live `heapUsed` growth against the same budgets.
     - **Exact hit** (`sameFileIdentity && disk.snapshotSize === snapshotSize && disk.lastUpdated === lastUpdated`):
       - Re-verify the live file via `verifiedSnapshotSize(..., allowAppend = true)` (same fail-closed guard as `buildIndex` completion).
       - Call `onCacheState('disk_hit')`.
       - Attach hydrated `IncrementalIndexState` to `pendingIncrementalIndexStates` (when present) and run the exact existing in-memory `indexCache` admission (`resolveAdmissionSizeAndIncrementalState`, class budgets, fit-before-evict reclaim, `pruneCache()`).
       - Return `hydratedIndex` with **zero `buildIndex` scans**.
     - **Extendable prefix hit** (`!inMemoryBase` or `disk.snapshotSize > inMemoryBase.snapshotSize`, `fileIdentity.ino !== 0`, `sameFileIdentity`, `disk.snapshotSize < snapshotSize`, `disk.incrementalState?.endsWithNewline === true`, valid 64-hex `prefixSha256`):
       - Use `hydratedIndex` (with its `prefixSha256` incremental state) as `base` for `buildIndex` under the same held semaphore permit.
       - Call `onCacheState('miss')` and run `buildIndex({ ..., base, heldPermit })`, which verifies `[0 .. base.snapshotSize)` against `prefixSha256` before scanning `[base.snapshotSize .. snapshotSize)`.
   - On miss (or when persisted cache is disabled / below threshold): call `onCacheState('miss')` and run `buildIndex({ ..., base, heldPermit })`.
3. **Persistence after verified `buildIndex`**:
   - Only runs when `allowPersistedIndexCache === true`, `verifiedSize !== undefined`, `value.projectedRecords === undefined`, `value.snapshotSize >= minSnapshotBytes`, and persisted cache is not disabled.
   - Because #19325 produces `finalizedHash.prefixSha256` inline during `buildIndex`, the full cache entry (with `prefixSha256` and `est = estimateIndexCacheBytes(value)`, without midstate tail buffers) is serialized to a temp file outside the lock and published atomically **before `getCachedIndex` resolves** (1–9 ms), eliminating the race window where an immediate follow-up daemon HTTP read arrives before the child finishes persisting.
   - **Cross-process lock-guarded monotonic publish**: publish `${targetPath}.lock` atomically by writing the complete `{ ownerId, pid, procStart, pidNs, host }` JSON payload into a unique `.tmp-lock-*` file (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`, mode `0o600`) and hard-linking it into `${targetPath}.lock` (so an empty lock file is never visible to other processes), strictly bounded by a 250 ms retry deadline with fail-fast on non-`ENOENT` errors or non-regular entries. Both lock acquisition and directory pruning share `inspectPublishLock` (never reclaiming a lock owned by a still-live process on the same host and PID namespace via `isSameProcess`) and `tryReclaimPublishLock`, which serializes stale-lock reclamation under an owner-keyed guard (`${lockPath}.reclaim.<ownerId|staleIno>`, chaining past dead guards within the deadline up to 32 hops) and re-verifies both inode and owner identity/liveness inside the guard before `unlink` so concurrent reclaimers and filesystem inode reuse can never delete a newly acquired lock. Inside the lock, re-stat the live transcript file to verify `(dev, ino)`, `liveStats.size >= candidate.sz`, and (when `liveStats.size === candidate.sz`) `liveLastUpdated === candidate.lastUpdated` so equal-length in-place rewrites never regress to an older snapshot; then read the target file's header line (failing closed and skipping replacement on any non-`ENOENT` read/stat error so transient `EMFILE`/`EIO` can never overwrite a larger cached snapshot) and skip `rename` if a newer same-inode snapshot (`existing.sz > candidate.sz`) is still live (`liveStats.size >= existing.sz`), while genuine truncations (`liveStats.size < existing.sz`) replace the unreachable larger snapshot. Release the lock (after verifying `lstat().ino === ownedIno`, `fstat().ino === ownedIno`, and `ownerId`, with bounded inline retries on transient `EMFILE`/I/O errors plus a single-flight in-process pending-release queue with `.unref()` backoff background retries that advance retry count/backoff only when a timer actually fires, capacity-capped across both target locks and reclaim guards before acquiring new locks so live-owned handles are never evicted — with an unconditional rate-limited non-blocking recovery kick at the start of `acquirePublishLock` for any queued entries that exhausted retries — and `acquirePublishLock` draining only its own target lock within the 250 ms deadline without blocking sibling sessions) and unconditionally schedule best-effort directory pruning in a coalesced per-directory background maintenance task after `rename` so post-rename reads return immediately without waiting on unrelated sessions' lock inspection or pruning (which preserves dead `.lock.reclaim.*` guards unless the parent `.lock` is confirmed `ENOENT` or successfully inspected with a different identity). Any disk write/lock/prune error is non-fatal and logged only at debug level.

### Security & Failure-Mode Invariants

1. **Untrusted secondary workspaces**: `SessionTranscriptReader` accepts optional `options?: { allowPersistedIndexCache?: boolean }` (default `true`), and `SessionServiceOptions` exposes the same flag so `createWorkspaceRuntimeSessionService` in `packages/cli/src/serve/workspace-runtime-storage.ts` always derives `allowPersistedIndexCache: runtime.trusted` alongside all 5 explicitly wired daemon-local reader call sites in `packages/cli/src/serve/routes/session/transcript-routes.ts`. When `false`, the reader performs zero `stat`/`open`/`mkdir` calls on the persisted cache directory. A sixth daemon-local construction is **not** flag-wired: the `turn-chapter-title` route builds `new SessionTranscriptReader(runtime.workspaceCwd)` in `packages/cli/src/serve/routes/session.ts` with no options, so it takes the default `true` and is not inert on the cache path; what keeps the invariant true there is a route-level early return that answers `{ title: null }` when `!runtime.trusted`, before the reader is constructed. The enumeration therefore spans three files — five flag-wired sites in `session/transcript-routes.ts`, one guard-protected site in `routes/session.ts`, and one per-read site in `same-host-bridge-options.ts` (`readLocalTranscriptPage`), which derives the flag from the bridge's trust closure rather than `runtime.trusted`.
2. **Symlink defense**: Refuse symlinked `cache/`, `cache/transcript-index/`, or target cache files via `lstat`-before-`mkdir` checks, `realpath` containment under `runtimeBaseDir`, `lstat` regular-file checks on reads (covering Windows where `O_NOFOLLOW === 0`), and `O_NOFOLLOW` on both read (`O_RDONLY | O_NOFOLLOW`) and temp/lock file creation (`O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`, mode `0o600`).
3. **No raw transcript text, authorization, or payload leakage**: Only physical byte-offset index metadata and one-way `prefixSha256` digests are written (never SHA-256 midstate tail buffers, message bodies, or decoded Managed projections). `validateFirstRecord` continues to run outside the cache on every restore (including `'disk_hit'`), and `assertIndexSnapshotUnchanged` (`allowAppend = false`) continues to run before every restore returns.
4. **Tampering / corruption fail-closed**: Full SHA-256 verification over Line 2 catches even type-valid enum flips before `JSON.parse`; any header/body mismatch, wrong version, mismatched `filePath`/`dev`/`ino`/`snapshotSize`/`lastUpdated`/`est`, out-of-bounds segment offset (`offset + length > snapshotSize`), dangling UUID reference, or unreadable file returns `undefined` and transparently falls back to `buildIndex`.
5. **Process heap & concurrency safety**: Disk cache loads share `transcriptBuildSemaphore` and enforce the exact `maxIndexBuildBytes` / `maxHeapGrowthBytes` limits of `buildIndex` before parsing and after hydration, rejecting oversized allocations with `SessionTranscriptTooLargeError`.
6. **In-place prefix rewrite defense**: An equal-size in-place rewrite with updated `mtime` misses exact match; an in-place prefix rewrite followed by append fails `prefixSha256` verification inside `buildIndex` and falls back to a full rebuild from offset 0.

### Telemetry & Test Controls

- `qwen-code.daemon.session_restore.index_cache_state` extends its values from `'hit' | 'pending' | 'miss'` to `'hit' | 'pending' | 'disk_hit' | 'miss'`.
- Test helpers re-exported from `packages/core/src/services/session-transcript-reader.ts` (all reset by `resetSessionTranscriptIndexCacheForTest()`):
  - `getSessionTranscriptPersistedIndexCacheDirForTest(runtimeBaseDir)`
  - `getSessionTranscriptPersistedIndexCachePathForTest(runtimeBaseDir, filePath)`
  - `setSessionTranscriptPersistedIndexCacheMinBytesForTest(bytes)`
  - `setSessionTranscriptPersistedIndexBodyDecodeHookForTest(hook)`

## Validation Plan & Acceptance Criteria

1. **Codec lossless round-trip & zero plaintext tail**: `serializePersistedTranscriptIndex` → `parsePersistedTranscriptIndex` produces a `TranscriptIndex` and `prefixSha256`-backed `IncrementalIndexState` deeply equal to `buildIndex`'s output while never writing raw or hex-encoded tail bytes (`linearMidstate`/`chunkState` omitted).
2. **Integrity & security rejection**: Valid-type enum tampering (e.g. flipping a navigation turn kind from `0` to `1`), corrupted JSON, wrong version, mismatched `filePath`/`dev`/`ino`/`size`/`mtime`, out-of-bounds segments, dangling UUIDs, oversized cache files (`> maxFileBytes`), and symlinked target/parent `cache/` paths all fall back cleanly to `buildIndex` with zero uncaught errors.
3. **Heap budget & concurrency gating**: Under a constrained heap budget (e.g. 64 KiB on a 401-record transcript), both restore and turn-index reject with retryable `SessionTranscriptTooLargeError` before decoding the cached JSON body; under `maxConcurrentBuilds = 1`, disk-cached loads queue behind active builds.
4. **Header-first short-circuit & lock-guarded monotonic publish**: Same-process appends with a warm in-memory prefix perform zero disk body decodes; concurrent older/newer writers never regress a newer same-inode cache file, while genuine truncations replace unreachable larger snapshots; exceeding `maxFiles` or `maxTotalBytes` prunes oldest entries and cleans stale `.tmp-*`, `.lock`, and `.v1.json` files.
5. **Untrusted workspace isolation**: `allowPersistedIndexCache: false` creates zero directories/files and never reads pre-existing cache files.
6. **Cross-process `qwen serve` E2E (real `node dist/cli.js serve`)**:
   - **Direction 1 (daemon warm → child cold restore)**: `GET /session/:id/turn-index` builds once in daemon and writes persisted cache → cold `POST /session/:id/load` in fresh `--acp` child records `index_cache_state = "disk_hit"`, `0` `buildIndex` runs in child.
   - **Direction 2 (child cold restore → daemon follow-up reads)**: cold `POST /session/:id/load` builds once in child and writes persisted cache → immediate `GET /session/:id/turn-index`, `GET /session/:id/turns/:promptId/hooks`, and `GET /session/:id/transcript` in parent daemon hit disk cache (`index disk cache hit`) then daemon memory cache with `0` `buildIndex` runs in daemon.
   - **Direction 3 (cross-process append)**: after child or daemon persists `(S1, T1)`, appending 1 turn `(S2, T2)` causes the other process to hydrate `S1` from disk and run `mode=incremental startOffset=S1` instead of a full scan from 0.
7. **All existing gates pass**: `npm run build && npm run bundle`, `npm run typecheck`, `eslint`, `prettier --check`, `scripts/ts-file-size-ratchet.mjs`, `packages/core` and `packages/cli/src/serve` unit suites.

## Follow-Up Work

- Optional cross-process persistence of Managed message projections if large Managed logs ever show projection-decode bottlenecks after physical index reuse.
- Measuring whether an even more compact binary framing is warranted if transcripts regularly exceed 100k records.
