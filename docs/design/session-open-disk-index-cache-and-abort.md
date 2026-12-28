# Session Open Performance (S4): Byte-Dominated Disk Transcript Index Cache, Cost-Aware Eviction, and Single-Flight Disconnect Cancellation

[中文版](./session-open-disk-index-cache-and-abort.zh-CN.md)

## 1. Motivation & Observed Bottlenecks

Production profiling of a live multi-workspace Qwen Code daemon (`12,559` session `.jsonl` files, `379` files `> 10 MiB`, `103` files `> 50 MiB`, largest `907 MiB` and `799 MiB`) surfaced two root causes behind the 7–13 second cold-open tail latency and wasted CPU/worker load on large historical sessions:

1. **File-count-starved disk transcript index cache (`~/.qwen/cache/transcript-index/`)**:
   - Previously, `PERSISTED_INDEX_CACHE_MAX_FILES` was hardcoded to `32` (per cache kind: up to 32 `.v4.json` index files and 32 `.v4.proj.json` turn-projection files, i.e., 64 files / 32 sessions) alongside `PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES = 128 MiB`.
   - In practice, the cache hovered around ~50 MiB (far under the byte cap) while constantly thrashing on the 32-session file count ceiling. Pure `mtime`-only eviction let freshly opened 1–2 MiB sessions immediately evict 799 MiB sessions' persisted indexes, forcing 7–13s full rescans on re-open.
2. **Incomplete disconnect cancellation and post-abort cleanup on `GET /transcript` and `GET /turn-index`**:
   - When a user opened a huge session and navigated away mid-load (aborting the HTTP request), several gaps allowed wasted work or stale state to linger:
     - `TranscriptSingleFlight` did not pass `onAllAborted` to `createSharedAbortableTask`, leaving aborted tasks in its in-flight `Map` until the underlying runner promise settled (leaking in-flight entries when a runner unwound slowly or ignored abort).
     - `computeSerializedWithCache` did not re-check `computeSignal.throwIfAborted()` after `compute()` or `canCache()`, allowing a cancelled computation that settled right after abort to write into `transcriptResponseCache`.
     - Intermediate async boundaries in `handleTranscriptRequest`, `handleTurnIndexRequest`, and `readTranscriptPageResult` (after `resolveRuntime`, `resolveReaderCodec`, `readPage`, `replayTranscriptRecordPage`, and `readTurnIndexPage`) did not short-circuit on abort.
     - Inside `SessionTranscriptReader`, `forEachAggregatedRecord`, `readAggregatedRecords`, and `readGoalStatePayloadBeforePosition` did not accept or check `AbortSignal` (leaving warm-index `readPage` and `readTurnIndexPage` preview/record loops uninterruptible), and `getCachedIndexOnce` / `readTurnIndexSnapshot` did not re-check abort before cache/projection admission and disk persistence.

## 2. Design Overview

### 2.1 Byte-Dominated Disk Index Cache Limits & Bounded Environment Overrides

- **Updated defaults** in `packages/core/src/services/session-transcript-index-cache.ts`:
  - `PERSISTED_INDEX_CACHE_MAX_FILES`: `32` → **`256`** (per bucket: up to 256 `.v4.json` full index files **and** up to 256 `.v4.proj.json` turn-projection files, i.e., up to 256 session pairs / 512 physical files maximum).
  - `PERSISTED_INDEX_CACHE_MAX_TOTAL_BYTES`: `128 MiB` → **`512 MiB`** (combined across all `.v4.json` and `.v4.proj.json` files in `cache/transcript-index/`).
  - `PERSISTED_INDEX_CACHE_MAX_FILE_BYTES`: unchanged at **`32 MiB`** per individual serialized cache file.
- **Environment variable overrides with safe bounds** (implemented in `packages/core/src/services/session-transcript-disk-cache-eviction.ts`):
  - `QWEN_PERSISTED_TRANSCRIPT_INDEX_CACHE_MAX_FILES`: positive decimal integer clamped to **`[1, 4096]`** (per bucket).
  - `QWEN_PERSISTED_TRANSCRIPT_INDEX_CACHE_MAX_TOTAL_BYTES`: positive decimal integer (bytes) clamped to **`[1 MiB, 4 GiB]`**.
  - Empty, non-positive (`<= 0`), fractional, or malformed strings fail safe to the defaults.
  - Precedence: test overrides (`setPersistedTranscriptIndexCacheLimitsForTest`, unclamped so small test fixtures keep working) > bounded environment variables > defaults.

### 2.2 Cost-Aware Large-File Protection & Sibling-Coordinated Eviction

All pure retention scoring and eviction planning lives in `packages/core/src/services/session-transcript-disk-cache-eviction.ts`:

- **Session grouping**: Entries matching `<sessionKey>.v4.json` and `<sessionKey>.v4.proj.json` are grouped by `sessionKey`.
  - `group.mtimeMs = max(file.mtimeMs)` across files in the group (activity on either index or projection keeps the session pair fresh).
  - `group.totalBytes = sum(file.size)` across files in the group.
  - `group.costBytes = max(max(file.snapshotSize), group.totalBytes)`.
- **Lazy, memoized, safe `snapshotSize` peek**:
  - Versioned filenames are parsed through a single shared helper (`parseVersionedPersistedCacheFilename`) across both scanning and grouping so version filtering and session-key extraction cannot drift. Only canonical digit spellings are accepted as cache entries (`String(version) === digits`): a foreign `v04` spelling numerically equals `v4` but is unreachable by every lookup path, so it is reclaimed as legacy instead of sharing the canonical session group (which would leave a counted entry no group can evict).
  - When the directory is within all caps (`indexCount <= maxFiles && projCount <= maxFiles && totalBytes <= maxTotalBytes`), `prunePersistedIndexCacheDir` returns immediately with **zero** file opens.
  - Only when eviction is actually required, `resolvePersistedCacheSnapshotSize` checks a bounded in-memory memo (keyed by `fullPath` + `(dev, ino, size, mtimeMs)`, capped at `8,192` entries and pruned against live directory paths) before calling `peekPersistedCacheSnapshotSize` sequentially (1 fd at a time, `O_RDONLY | O_NOFOLLOW`, skipped for protected entries). Unchanged cache files are peeked at most once across prunes; any read/parse error is not memoized and falls back gracefully to on-disk cache `st.size`.
  - Using `max(snapshotSize, totalBytes)` ensures even a 500 MiB `.jsonl` with sparse large tool outputs (producing a small `.v4.json`) receives full rebuild-cost protection.
- **Bounded logarithmic retention score**:

  ```text
  costCreditMs(costBytes) =
    if costBytes <= 64 KiB: 0
    else: min(7 days, log2(costBytes / 64 KiB) * 12 hours)

  retentionScore = group.mtimeMs + costCreditMs(group.costBytes)
  ```
  - **Zero perturbation for small/equal-size caches**: Any entry `<= 64 KiB` gets `0` credit, preserving exact pure `mtime` LRU ordering.
  - **Smooth protection up to `1 GiB`**: `64 KiB * 2^14 = 1 GiB` (`SESSION_TRANSCRIPT_MAX_INDEX_BYTES`), where credit reaches the `7 days` cap:
    - `1 MiB` → `2.0 days` credit
    - `100 MiB` → `5.32 days` credit (`+3.32 days` over `1 MiB`)
    - `799 MiB` → `6.82 days` credit (`+4.82 days` over `1 MiB`)
    - `>= 1 GiB` → `7.0 days` cap
  - **Anti-starvation**: Because credit is strictly capped at `7 days`, a 799 MiB session untouched for ~6+ days scores below a fresh 1 MiB session and is cleanly evicted. No entry can permanently lock cache quota.
  - **Deterministic tie-breaking**: Lowest `retentionScore` → oldest `mtimeMs` → lowest `costBytes` → lexicographical `sessionKey`.

- **Sibling-pair consistency & hard-cap enforcement**:
  - `keepFilename` protects both `<keepSessionKey>.v4.json` and `<keepSessionKey>.v4.proj.json` (preserving R1-5).
  - A group is eligible for eviction iff `!group.protected` and at least one violated cap is reduced by the group (`totalBytes > maxTotalBytes`, or `indexCount > maxFiles && group.index !== undefined`, or `projCount > maxFiles && group.proj !== undefined`). This avoids destroying standalone `.v4.proj.json` entries when only `.v4.json` exceeds `maxFiles` (and vice versa).
  - When a group is selected, **all files in that group** (`.v4.json` and `.v4.proj.json` if present) are evicted together, preventing orphaned halves.
  - Production pruning and unit policy tests share a single eviction loop (`executePersistedCacheEvictions`). If unlinking a file fails with `ENOENT` (concurrent pruner already removed it), counters are still decremented to prevent over-eviction; for non-`ENOENT` errors (e.g., `EBUSY`/`EPERM`), counters are not decremented and the inner group loop immediately `break`s so the remaining sibling in the failed group stays intact rather than being orphaned, while the outer loop continues to the next eligible group to enforce hard caps (caveat: if the _second_ unlink fails after the first already succeeded, non-atomic POSIX unlinks can still leave a half-pair that the next prune cleans up).
- **Throttled touch-on-read (`mtime` refresh)**:
  - In `readAuthenticatedPersistedCacheBody`, after envelope SHA-256 verification and heap budget checks succeed (on any authenticated exact or better-prefix hit), if `Date.now() - st.mtimeMs >= 5 minutes`, `fh.utimes(nowSec, nowSec)` updates `mtime` on the already-open `O_NOFOLLOW` descriptor (with a `win32`-only `fsp.lutimes` fallback where `O_RDONLY` handles lack `FILE_WRITE_ATTRIBUTES`; best-effort, ignoring errors on read-only filesystems).
  - Frequently re-opened read-only historical huge sessions stay warm without being misclassified as stale, while genuinely unused huge sessions still age out.

### 2.3 Single-Flight Refcounted Disconnect Cancellation (`GET /transcript` & `GET /turn-index`)

- **`TranscriptSingleFlight` (`packages/cli/src/serve/routes/session/transcript-response-cache.ts`)**:
  - Wires `onAllAborted: clear` into `createSharedAbortableTask` so that when the last waiting client disconnects (waiter refcount drops to `0`), the underlying shared `AbortSignal` aborts **and** the key is removed from `this.tasks` **synchronously**, even if the underlying runner unwinds slowly or hangs.
- **`transcript-routes.ts` (`packages/cli/src/serve/routes/session/transcript-routes.ts`)**:
  - `computeSerializedWithCache` checks `computeSignal.throwIfAborted()` before `compute()`, after `compute()`, and after `canCache()` immediately before `transcriptResponseCache.set()`, ensuring a cancelled run can never pollute the response cache with stale or partial output.
  - Adds `signal.throwIfAborted()` / `computeSignal.throwIfAborted()` guards across remaining async boundaries in `readTranscriptPageResult`, `handleTranscriptRequest`, and `handleTurnIndexRequest` (after `resolveRuntime`, `resolveReaderCodec`, `readPage`, `replayTranscriptRecordPage`, and `readTurnIndexPage`) and short-circuits `catch` handlers when aborted so aborted requests never perform follow-up `getSessionLocation` disk probes.
- **`SessionTranscriptReader` (`packages/core/src/services/session-transcript-reader.ts`)**:
  - Threads optional `AbortSignal` through `AggregatedRecordReadContext`, `forEachAggregatedRecord`, `withAggregatedRecordReadContext`, `readAggregatedRecords`, and `readGoalStatePayloadBeforePosition` (checking `signal?.throwIfAborted()` per record/segment and forwarding `signal` to `openRegularTranscriptFile` and `CooperativeReadScheduler.afterUnit`).
  - Passes `options.signal` into record/goal/first-record reads in `readPage` and `readTurnIndexPage` (full-index path), plus abort checks around `mergePageTelemetry`, after `buildIndex` / `verifiedSnapshotSize` in `getCachedIndexOnce`, and after `getCachedIndex` in `readTurnIndexSnapshot` (preventing aborted builds from admitting to memory cache or persisting disk index/projection files).

## 3. Safety Invariants

1. **Shared single-flight isolation**: When `N >= 2` concurrent HTTP clients coalesce onto one `TranscriptSingleFlight` key and `1` client disconnects, the shared `computeSignal` MUST remain un-aborted and every surviving client MUST receive a complete `200 OK` response. Only when the final waiter disconnects (refcount `-> 0`) is the shared scan aborted.
2. **Zero cache pollution & zero map leaks**: An aborted single-flight removes its in-flight map entry synchronously (`inFlightCount === 0`) and never writes to `transcriptResponseCache`, in-memory `indexCache`, or disk `.v4.json` / `.v4.proj.json` caches.
3. **Strict hard caps**: Disk cache eviction enforces `indexCount <= maxFiles`, `projCount <= maxFiles`, and `totalBytes <= maxTotalBytes` across all unprotected entries regardless of file size.
4. **No symlink traversal**: Both header peeking and hit-touching operate strictly on `O_NOFOLLOW` file handles verified via `fstat.isFile()`.

## 4. Non-Goals

- No changes to the v4 serialized index or turn-projection envelope wire format (100% backward-compatible with existing on-disk `.v4.json` / `.v4.proj.json` files).
- No changes to `session-restore.ts`, `acpAgent.ts`, `run-qwen-serve.ts`, `routes/session.ts`, `acp-bridge`, `sdk-typescript`, or `web-shell`.

## 5. Verification & Acceptance Criteria

- Existing suites pass without regression:
  - `packages/core/src/services/session-transcript-index-cache.test.ts`
  - `packages/cli/src/serve/routes/session/transcript-response-cache.test.ts`
  - `packages/cli/src/serve/routes/session/transcript-routes-cache.test.ts`
- New focused unit & adversarial tests pass:
  - `packages/core/src/services/session-transcript-disk-cache-eviction.test.ts`: 120-session retention under default limits; env bounds clamping & malformed input fallback; 799 MiB vs 1 MiB cost-aware protection; 10-day stale 799 MiB eviction; hard byte/count caps; sibling pair coordination & asymmetric bucket eligibility; throttled hit-touch; unlink failure fallthrough.
  - `packages/core/src/services/session-transcript-reader-abort.test.ts`: mid-`forEachAggregatedRecord` abort on warm-index `readPage` and `readTurnIndexPage`; cold build abort leaves zero persisted disk index/projection files.
  - `packages/cli/src/serve/routes/session/transcript-routes-abort.test.ts`: synchronous `TranscriptSingleFlight` map cleanup even on hung runners; real HTTP `GET /transcript` and `GET /turn-index` single-client abort + no cache pollution on late resolution; 2-client shared single-flight survival when 1 disconnects; 2-client sequential disconnect aborts on the 2nd.
- `npm run build`, `typecheck`, ESLint/Oxlint/Prettier, and `node scripts/ts-file-size-ratchet.mjs --base 202fdcdb5a0a3278b4c82d34c6e287ff00ccc0b5` all exit 0.
