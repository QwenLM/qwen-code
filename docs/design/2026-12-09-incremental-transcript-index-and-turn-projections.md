# Incremental Append Indexing and Compact Turn/Hook Projections for Large Transcripts

[English](2026-12-09-incremental-transcript-index-and-turn-projections.md) | [简体中文](2026-12-09-incremental-transcript-index-and-turn-projections.zh-CN.md)

**Status:** Implemented ([#19595](https://github.com/QwenLM/qwen-code/issues/19595))
**Date:** 2026-12-09

## Problem Statement

Long-running coding sessions regularly grow past 50–269 MiB and accumulate tens of thousands of JSONL records (mostly `system:ui_telemetry`, `system:custom_title`, and `system:session_source` alongside relatively few user turns). On `main` (`833e2a4b575`), profiling `SessionTranscriptReader` against a real 269.3 MiB transcript (62,466 records, 17 navigation turns) reveals three compounding bottlenecks:

1. **Serial prefix verification fallback on cross-process appends (`941 ms` vs `73 ms`)**: Persisted `.v3.json` index caches omit `chunkState` completely because `tailMidstate` can hold up to 63 raw transcript tail bytes. When a second process (or a cold in-memory cache after TTL expiry/eviction) extends a persisted base after a few kilobytes are appended, `verifyIncrementalBasePrefix` falls back to `verify-prefix --expected-sha256` (single-core serial linear SHA-256: `941.4 ms` on 269.3 MiB) instead of parallel chunked SHA-256 (`verify-prefix --expected-chunk-root`: `73.4 ms`).
2. **Bloated full index on disk (`26.09 MiB`) and in memory (`91.3 MiB`)**:
   - `branchPointRecords` (`inc.bpr`) stores a record for every conversation UUID (`52,727` entries = `6.63 MiB` JSON / ~`18 MiB` RAM), even though `resolveBranchPoints` only needs `message.parts` and `branch_checkpoint` `systemPayload` beyond `{ uuid, parentUuid, type, subtype }` already in `byUuid`.
   - `physicalRecords` (`5.73 MiB`), `runtimeUuids` (`1.96 MiB`), `replayUuids` (`1.96 MiB`), and `byUuid` (`9.81 MiB`) repeat 36-byte UUID strings up to seven times per record and emit trailing `null` tuple slots.
   - As a result, a cold-memory read from disk blocks the daemon main thread for `643 ms` to SHA-256 + `JSON.parse` + hydrate `26.09 MiB`, and a +1.7 KiB cross-process append takes `2,433 ms` (slower than a `1,949 ms` cold full scan) while a warm-memory +1.7 KiB append still takes `863 ms` because it re-serializes and rewrites all `26.09 MiB` synchronously.
3. **Full-index hydration for lightweight turn-index and turn-hook queries**: `qwen serve` routes `GET /session/:id/turn-index`, `GET /workspaces/:workspace/session/:id/turn-index`, `GET /session/:id/turns/:promptId/hooks`, and `GET /workspaces/:workspace/session/:id/turns/:promptId/hooks` only need `navigationTurns` (~2 KiB for 17 turns), active turn prompt IDs (~1 KiB), and active `hook_lifecycle` record byte offsets (~1–5 KiB). Yet every cache miss or +2 KiB append hydrates all `62,466` records (`91.3 MiB` heap) and rewrites `26.09 MiB` on disk, causing multi-second daemon event-loop stalls (measured in 40h daemon logs: `turn-index` avg `750 ms` / max `9.8 s`, `turns/:pid/hooks` avg `229 ms` / max `13.1 s`, `/daemon/status` max `9.6 s`).

## Goals

1. **Fast cross-process incremental append**: Persist only one-way SHA-256 chunk hashes (`chunkSize`, `chunkRoot`, `fullChunkHashes`) — never raw `linearMidstate` or `tailMidstate` bytes — so cross-process and post-eviction appends verify prefixes via parallel `verify-prefix --expected-chunk-root` (`~73–90 ms` instead of `~941 ms`) and reconstruct the `< 1 MiB` partial tail chunk in `< 1 ms` with cryptographic self-verification against `chunkRoot`.
2. **Compact full index representation (v4)**: Eliminate redundant `branchPointRecords` entries and compact the persisted full-index JSON (`.v4.json`) via UUID table indexing, subtype string interning, trailing-`null` trimming, segment-derived `physicalRecords` reconstruction, and run-length `runtimeUuids`/`replayUuids` encoding, cutting the 269.3 MiB transcript cache from `26.09 MiB` to `~6 MiB` (`6.08 MiB` measured, 4.3× smaller).
3. **Compact turn & hook projections with pure append-only tail updates**: Add a lightweight projection cache (`.v4.proj.json` on disk + bounded in-memory `turnProjectionCache`) holding only turn-navigation hints, active turn prompt IDs, active hook record byte segments, a 0%-false-negative UUID Bloom filter (20 bits/item with growth headroom), and one-way prefix chunk hashes (`~4 KiB` up to `~2.8 MiB` depending on distinct-UUID count — the Bloom is capped at `PROJECTION_UUID_BLOOM_MAX_BYTES = 2 MiB` and persisted base64-encoded, so it alone reaches ~2.79 MB once `selectProjectionBloomByteLength` hits that cap at **209,716 distinct UUIDs** — the sizer targets `max(2x, x+4096)` items at 2.5 bytes/item, so the 2× growth headroom means the cap arrives at ~210k UUIDs, not ~420k; `1,045 KiB` for the 62,466-record / 269.3 MiB transcript is the low end of that range, 25.6× smaller than `26.09 MiB`). Serve `readTurnIndexPage` and `readTurnHooksPage` directly from this projection and extend it append-only across newly appended tail bytes (including sibling and chained `custom_title` / `session_source` metadata re-anchors) without decoding or rewriting the multi-megabyte full index.
4. **Zero native binary, ACP protocol, or `acp-bridge` changes**: Reuse the existing vendored `qwen-session-scan` binary (`verify-prefix --expected-chunk-root` and `prune-transcript --initial-tail-midstate`) with pure TypeScript fallback parity.
5. **Preserve every existing security, trust, heap-budget, and fail-closed invariant**:
   - Zero raw transcript bytes persisted in either `.v4.json`, `.v4.proj.json`, or `.prompt-time.json`.
   - `allowPersistedIndexCache: false` (untrusted secondary workspaces) performs zero disk reads, writes, or directory creation for either cache file.
   - Any prefix tampering, non-linear rewind/fork, duplicate UUID or Bloom filter hit, malformed line, `managed_session_header`, foreign `sessionId`, `side_task` `session_source`, or `deleted_telemetry` append fails closed cleanly to the exact full `getCachedIndex` path.
   - Respect current-process heap budgets (`SessionTranscriptTooLargeError` after envelope SHA-256 authentication and before body decode) and the single build semaphore permit across disk decode and incremental append.

## Non-Goals

- Changing the vendored Rust `qwen-session-scan` binary or cross-compiling new platform binaries.
- Skipping cryptographic prefix verification on append (in-place prefix rewrites followed by appends must still be detected and fail closed to a full rebuild from offset 0).
- Serving Managed sessions (`managed_session_header`) from the compact projection (Managed sessions continue to route through full `TranscriptIndex` and Managed projection).
- Persisting decoded `hookTurns` or `managedProjections` bodies across processes.

## Proposed Architecture

### 1. Sparse `branchPointRecords` and O(1) No-Checkpoint Fast Path

- `appendSparseBranchPointRecord` in `packages/core/src/services/branch-points.ts` (replacing the former dense `appendBranchPointRecord` that lived in `session-transcript-reader.ts`) only inserts/retains an entry in `branchPointRecords` when `projectBranchPointParts(record)` is non-empty or the record carries a valid `branch_checkpoint` `systemPayload`.
- When duplicate UUID fragments arrive where an earlier fragment had no parts/payload and a later fragment does, the sparse entry inherits first-wins `{ parentUuid, type, subtype }` from `byUuid.get(record.uuid)` so fragment semantics remain bit-for-bit identical.
- During `buildIndex`, if `branchPointRecords` contains no `branch_checkpoint` entry, `branchPointsByAssistantUuid` resolves directly to an empty `Map` in O(1) without materializing a `replayUuids`-length array. When a `branch_checkpoint` is present, `activeChain` combines `{ uuid, parentUuid, type, subtype }` from `byUuid` with optional `{ message, systemPayload }` from sparse `branchPointRecords`.

### 2. One-Way Chunk Digest Persistence and `chunk_only` Verification (`session-transcript-prefix-hash.ts`)

- Introduce `PrefixChunkDigest`:
  ```ts
  export interface PrefixChunkDigest {
    readonly chunkSize: number;
    readonly totalLength: number;
    readonly fullChunkHashes: Buffer;
    readonly chunkRoot: string;
  }
  ```
  (`PrefixChunkState extends PrefixChunkDigest { readonly tailMidstate: Sha256Midstate; }`).
- Persist `{ cs: chunkSize, cr: chunkRoot, fch: fullChunkHashes.toString('hex') }` in the persisted incremental state alongside optional `sha: prefixSha256`. Every field is a one-way SHA-256 digest or integer — zero raw transcript bytes.
- Extend `VerifiedIncrementalPrefix` with `{ kind: 'chunk_only'; chunkState: PrefixChunkState }`:
  - When `verifyIncrementalBasePrefix` receives `chunkDigest` (without `linearMidstate`/`tailMidstate`), it verifies `[0 .. baseSize)` via existing Rust `verify-prefix --expected-chunk-root` (or native OpenSSL `verifyPrefixChunkRoot` in JS fallback).
  - After verification passes, `reconstructPrefixChunkStateFromDigest` reads only the final partial chunk `[(fullChunkHashes.length / 32) * chunkSize .. baseSize)` (`< 1 MiB`) through an `O_NOFOLLOW` regular-file handle, computes `tailMidstate`, verifies the trailing `\n`, and cross-checks `computePrefixChunkRoot(chunkSize, baseSize, fullChunkHashes, tailMidstate) === chunkRoot` (failing closed on any concurrent rewrite).
  - `TranscriptDeltaHasher` and `tryRunRustTranscriptIndexPass` accept `kind: 'chunk_only'` (passing only `--initial-tail-midstate` to `prune-transcript` for `>= minBytes` deltas, or updating only `PrefixChunkAccumulator` for `< minBytes` deltas), emitting `{ prefixSha256: '', chunkState }` so subsequent appends stay on the parallel `--expected-chunk-root` fast track.
  - `.prompt-time.json` (`session-prompt-time-sidecar.ts`) also accepts an optional one-way `prefixChunkDigest` when `prefixSha256` is absent after a `chunk_only` cross-process append, allowing `getLastUserPromptAt` to stay on `sidecar_exact` / `sidecar_tail` instead of falling back to `lightweight_scan`.

### 3. Compact Persisted Full-Index Codec v4 (`session-transcript-index-cache.ts`)

- Bump `PERSISTED_INDEX_CACHE_VERSION` from `3` to `4` (`.v4.json`; `prunePersistedIndexCacheDir` sweeps legacy `.v3.json` / `.v3.proj.json` files and enforces `maxFiles` per v4 file kind — up to 32 `.v4.json` + 32 `.v4.proj.json` = 64 files for 32 cached sessions — while both kinds share the single 128 MiB `maxTotalBytes` directory budget).
- Encode `byUuid` entries as an ordered array `by[0..N-1]` where:
  - `parentUuid` is stored as an integer index into `by` when present (raw string only for missing/gap parents, `null` for root).
  - `subtype` is interned into a top-level string table `subs: string[]` and referenced by integer index.
  - Trailing `null` fields on each `by[i]` tuple are omitted.
- Reconstruct `physicalRecords` losslessly from `by[i].segments[].sequence` using `pl: physicalRecords.length` plus optional `po` overrides only when a duplicate-UUID physical fragment has a different `parentUuid`/`type`/`subtype` from `by[uuidIdx]`.
- Encode `runtimeUuids` (`rt`) as run-length `[startIdx, count]` pairs (or single indices), and omit `replayUuids` (`rp: null`) when identical to `rt`.
- Encode `inc.bpr` UUIDs by integer index into `by` (while `buildIndex` only populates sparse entries).
- Keep the existing 2-line authenticated NDJSON envelope (`header\nbody\n`), strict schema validation, `0o600` permissions, `O_NOFOLLOW` regular-file checks, publish lockfile, and `sha256` payload verification.

### 4. Compact Turn & Hook Projection Cache and Append-Only Extension (`session-transcript-turn-projection.ts`)

- Companion persisted file `<hash>.v4.proj.json` in the same `transcript-index/` cache directory (reusing the same atomic write, lockfile, `0o600`, `O_NOFOLLOW`, SHA-256 envelope, `allowPersistedIndexCache`, `minBytes`, and kill-switch machinery).
- Stores only:
  - Snapshot metadata: `fp`, `id`, `sz`, `lu`, `leaf`, optional `abl` / `ad` (trailing `custom_title` / `session_source` metadata re-anchor base leaf and depth), `st`, `rst` (`rawStartTime`), `src` (`sourceReadComplete`), `gaps` (`hasGaps`), `mng` (`hasManagedHeader`), `rl` (`replayLength`), `pl` (`physicalRecordCount`), `cpt` (`currentPromptTurnIndex`), `crt` (`currentRealtimeTurnIndex`).
  - `nav`: navigation turn tuples including `turnId`, `replayPosition`, `kind`, `promptId`, `historyPromptId`, `finalAssistantRecordId`, `turnSegments`, `finalAssistantSegments`.
  - `tp`: active `turnPromptIds` array (for `404 turn_not_found` vs `coverage: 'unrecorded'`).
  - `hk`: active hook record segments grouped by `promptId` (`[promptId, [[uuid, flatSegments], ...]]`).
  - `inc` (only when extendable, non-Managed, newline-terminated, and verified): one-way `sha` / `cs` / `cr` / `fch` plus a dedicated power-of-2 UUID Bloom filter (`bloom`, 20 bits/item with `max(2×, +4096)` growth headroom, `k = 14`, capped at 2 MiB / 1,000,000 distinct UUIDs, 0% false negatives; reusing the hash primitives from `session-prompt-time-sidecar.ts`).
- In-memory `turnProjectionCache`: dedicated lightweight LRU (64 entries, 32 MiB cap, 5-minute TTL) storing `CompactTurnHookProjection` and bounded per-turn `HookTurnAggregate` results, refusing Managed projections at admission, and cleared alongside `indexCache` by test reset helpers.
- Query flow in `SessionTranscriptReader.readTurnIndexPage` and `readTurnHooksPage`:
  1. If an exact match is already warm in `indexCache`, serve from `indexCache` at zero cost (preserving all existing small-file and `hookTurns` cache accounting semantics).
  2. Check exact match in `turnProjectionCache`; if hit, read only the selected turn/hook byte ranges via `forEachAggregatedRecordFromSegments` (which preserves `O_NOFOLLOW`, `AbortSignal`, and `snapshotSize` checks).
  3. Otherwise, if a warm compact base exists in `turnProjectionCache` OR persisted disk cache is eligible (`allowPersistedIndexCache && snapshotSize >= minBytes && !disabled`), acquire a single `transcriptBuildSemaphore` permit:
     - Authenticate the envelope SHA-256 first, then enforce heap budget against header `est` (compact projection estimate) before decoding body (`SessionTranscriptTooLargeError`, `bodyDecodes === 0`).
     - On exact `.v4.proj.json` hit: decode the compact file (`~4 KiB` up to `~2.8 MiB` at the 2 MiB base64-encoded Bloom cap), verify snapshot signature, cache in `turnProjectionCache`, and serve without touching `.v4.json`.
     - On prefix base (`base.snapshotSize < snapshotSize`, preferring warm in-memory compact base without reading disk): verify `[0 .. base.snapshotSize)` via `verifyIncrementalBasePrefix` (parallel Mode A `~73–90 ms`), scan only `[base.snapshotSize .. snapshotSize)`, validate all pure-tail-append invariants (valid JSON + `uuid`, matching `sessionId`, no `managed_session_header`, no `side_task` `session_source`, no `deletedTelemetry`, `!uuidBloom.mayContain(uuid) && !deltaSeenUuids.has(uuid)`, linear `parentUuid` chaining onto the active leaf or pre-anchor base leaf across sibling/chained `custom_title`/`session_source` re-anchors), advance turns/hooks/Bloom/chunkState, persist ONLY `.v4.proj.json` (`~1–3 ms`), and serve.
     - On any invariant miss, Managed header, corruption, or prefix tamper: release permit and fall through transparently to full `getCachedIndex`, which rebuilds and refreshes both `.v4.json` and `.v4.proj.json`.
- Whenever `getCachedIndex` writes `.v4.json` for a non-Managed transcript, it also writes `.v4.proj.json` so subsequent daemon `turn-index` and `turns/:promptId/hooks` queries immediately hit the compact projection.

## Constraints and Risks

- **File-size ratchet**: `packages/core/src/services/session-transcript-reader.ts` is pinned at `7,368` lines in `scripts/ts-file-size-ratchet.json` (currently `7,338`). New compact projection types, codec, LRU cache, and append logic live in the dedicated module `packages/core/src/services/session-transcript-turn-projection.ts` so `session-transcript-reader.ts` remains within its pin.
- **Bloom filter capacity**: `PROJECTION_UUID_BLOOM_MAX_ITEMS` is `1,000,000` (capped at `2 MiB` / 16.78M bits, sized at ~20 bits/item with `max(2×, +4096)` growth headroom and `k = 14`, giving `< 0.01%` per-record FP rate while `>= 20 bits/item` up to ~600k–870k distinct UUIDs and `~0.035%` worst-case at the 1,000,000-UUID ceiling; any FP safely fails closed to a full rebuild). Transcripts exceeding `1,000,000` distinct UUIDs omit the Bloom filter and fail closed cleanly to the compact v4 full-index incremental path (which still benefits from the 4.3× smaller v4 cache and 10.5× faster parallel Mode A prefix verification).
- **Cache directory file count vs byte budget**: `prunePersistedIndexCacheDir` applies `maxFiles` (default `32`) independently per v4 file kind (`.v4.json` and `.v4.proj.json`, up to 64 files total for 32 cached sessions) while enforcing the single shared `128 MiB` `maxTotalBytes` directory budget and sweeping legacy `.v3.*` files.
- **Large-delta Rust fallback parity**: When `deltaBytes >= getRustTranscriptIndexMinBytes()` and Rust `prune-transcript` fails on a small-base ratio (`baseSize < 16 * deltaBytes`), `tryExtendCompactTurnHookProjection` fails closed to `getCachedIndex` so existing `#19341` fallback guarantees hold.
- **Concurrent cache divergence**: `.v4.proj.json` may advance to `S2 > S1` while `.v4.json` remains at `S1`. Full-index consumers (`readRestoreProjection`, `readPage`) treat `.v4.json` at `S1` as a valid prefix, verify `[0 .. S1)` via parallel Mode A, scan `[S1 .. S2)`, and bring both files to `S2`.

## Validation Plan and Acceptance Criteria

1. **Unit & contract tests**:
   - `session-transcript-prefix-hash.test.ts`: `verifyPrefixChunkRoot`, `reconstructPrefixChunkStateFromDigest` (valid, tampered tail), `verifyIncrementalBasePrefix` `chunk_only` Mode A + JS fallback, `TranscriptDeltaHasher` & `tryRunRustTranscriptIndexPass` with `chunk_only`.
   - `session-transcript-index-cache.test.ts`: v4 lossless round-trip (including heterogeneous duplicate-UUID `physicalRecords` overrides, missing parent gaps, `rt !== rp`, sparse `bpr`, `chunkDigest` persistence with zero raw tail bytes), decompression-bomb rejection, tamper rejection, prune handling of `.v3.json` / `.v4.json` / `.v4.proj.json`.
   - `session-transcript-turn-projection.test.ts`: exact parity between compact projection (disk hit + multi-step linear append + hook turns + realtime/scheduled/prompt turns) and full `TranscriptIndex`; fail-closed fallback on rewind/fork, duplicate UUID, malformed line, foreign `sessionId`, `side_task` `session_source`, `deleted_telemetry`, `managed_session_header`, 0-conversation-record base, symlink swap, and prefix tampering; zero raw tail bytes in `.v4.proj.json`.
   - `branch-points.test.ts`, `session-transcript-reader.test.ts`, `session-hook-history.test.ts`, and `packages/cli/src/serve/routes/session-persisted-index-trust.test.ts`: sparse branch-point semantics, all existing suites green, plus HTTP route parity and untrusted-workspace zero-disk-access assertions for `.v4.proj.json`.
2. **Real-transcript A/B benchmark** on a `/tmp` copy of the 269.3 MiB transcript (`62,466` records, `17` turns, ~`4,800` hook lifecycle events across 7 turns). The table below was produced by an **ad-hoc isolated-daemon harness that is not committed**: it starts `packages/cli/dist/index.js serve` against a throwaway runtime directory holding the transcript copy and times real HTTP requests across process restarts. The committed suites are deliberately not that harness — most fixtures force `setSessionTranscriptPersistedIndexCacheMinBytesForTest(0)` (the `.v4.proj.json` activation test is the exception: it restores the real default 1 MiB gate on purpose), and the Rust legs stub or disable the scanner, so they pin behaviour and parity on small fixtures rather than reproducing these magnitudes:

| Metric                                                                | Baseline (`main` `833e2a4b575`) |                           After | Speedup / Reduction |
| --------------------------------------------------------------------- | ------------------------------: | ------------------------------: | ------------------: |
| Persisted full-index cache on disk                                    |        `26.09 MiB` (`.v3.json`) |         `6.08 MiB` (`.v4.json`) |    **4.3× smaller** |
| Persisted turn/hook projection on disk                                |          N/A (read `26.09 MiB`) |   `1,045 KiB` (`.v4.proj.json`) |   **25.6× smaller** |
| Resident `indexCache` on cold build                                   |                     `91.34 MiB` |                     `74.58 MiB` |       **-16.8 MiB** |
| Cross-process prefix verify (`verifyIncrementalBasePrefix`)           |      `941.4 ms` (Mode B serial) |     `89.7 ms` (Mode A parallel) |    **10.5× faster** |
| Cold-memory / warm-disk `readTurnIndexPage`                           |     `643.3 ms` (`91.3 MiB` RAM) |  `16.2 ms` (`0 B` `indexCache`) |    **39.7× faster** |
| Cold-memory / warm-disk `readTurnHooksPage`                           |      `~643 ms` (`91.3 MiB` RAM) |   `9.8 ms` (`0 B` `indexCache`) |     **~65× faster** |
| Warm-memory +3.5 KiB append `readTurnIndexPage`                       |  `1,805.5 ms` (`182.5 MiB` RAM) | `129.5 ms` (`0 B` `indexCache`) |    **13.9× faster** |
| Cross-process +1.7 KiB append `readTurnIndexPage`                     |                    `2,433.1 ms` | `146.5 ms` (`0 B` `indexCache`) |    **16.6× faster** |
| Real `qwen serve` HTTP restart warm-disk `turn-index`                 |                               — |                       `58.1 ms` |     `.v4.json` idle |
| Real `qwen serve` HTTP restart + sibling `custom_title` + turn + hook |                               — |                      `172.4 ms` |     `.v4.json` idle |
| Real `qwen serve` HTTP +2,001-record burst append                     |                               — |                      `191.4 ms` | 0 Bloom FP fallback |
| Turn-index output parity vs fresh full rebuild                        |                               — |                     Exact match |            Verified |

3. **Repository checks**: `npm run build`, `npm run typecheck`, `npm run lint`, Prettier formatting, and TS file-size ratchet (`session-transcript-reader.ts` at `7,338` lines <= `7,368` pin) all pass.
