# Daemon Restart Recovery Continuation Parallelization and Turn Hooks Long-Tail Optimization

[English](daemon-recovery-continue-parallel-and-turn-hooks-long-tail.md) | [简体中文](daemon-recovery-continue-parallel-and-turn-hooks-long-tail.zh-CN.md)

Status: Implemented (Slice C of 0.30.0 daemon performance optimization)
Date: 2026-12-14

## Problem Statement

Production telemetry from a 7.24-hour 0.30.0 daemon run exposed two high-impact tail-latency bottlenecks:

1. **`POST /sessions/recovery/continue` serialized multi-session restoration for up to `77,561 ms` (another batch took `50,402 ms`)**:
   - Continuing 6 interrupted sessions ran a strictly sequential `for ... await` loop (`16.2s` + `13.8s` + `11.0s` + `7.6s` + `11.0s` + `17.9s`), compounding per-session cold loads end-to-end.
   - Two sessions (`167e59e1`, `63b7ca0a`) failed with permanent `-32011` (`transcript_too_large`) errors. Every subsequent user retry re-entered cold restoration and re-scanned those unchanged oversized files, repeating multi-second failures and error logs.
2. **`GET /workspaces/:workspace/session/:id/turns/:promptId/hooks` suffered `14,623 ms` p95 / `18,354 ms` max latency (`44.8s` total across 20 calls)**:
   - `resolveCompactTurnProjectionSnapshot` had no in-flight single-flight deduplication, so concurrent turn-hook queries for the same cold or freshly appended session (such as Web Shell mounting multiple `<HookStatisticsEntry>` turns simultaneously) raced on the same snapshot, duplicated disk reads / marker scans / native Rust passes, and saturated the process-global 2-slot `transcriptBuildSemaphore`.
   - Staggered fallback requests arriving while a cold `getCachedIndex` build was still in flight re-acquired `transcriptBuildSemaphore` and re-ran the full cold preflight (`coldTailSupportsCompact` + `coldSnapshotHasFailClosedMarker` / native scan) before converging on `getCachedIndex`.
   - `coldSnapshotHasFailClosedMarker` allocated a fresh 1 MiB chunk buffer and called `Buffer.concat` on every chunk (`~1.8 GiB` transient buffer churn per 900 MiB scan).

## Goals

1. Cut multi-session `POST /sessions/recovery/continue` wall time via bounded concurrency while preserving deterministic response order, per-session error isolation, same-session serialization, and HTTP disconnect cancellation.
2. Short-circuit repeat continuation attempts for permanently unrecoverable oversized/structural transcript errors (`-32011` / `-32012`) bound to the exact file fingerprint `(sessionId, dev, ino, size, mtimeMs)`, automatically invalidating as soon as the file changes (for example after compaction in PR #20463).
3. Eliminate redundant scans and semaphore head-of-line blocking on `GET .../turns/:promptId/hooks` (and `GET .../turns`) so concurrent and warm-disk queries complete in milliseconds rather than 14–18s.
4. Stay strictly orthogonal to concurrent PRs and file-size ratchets: zero changes to `session-transcript-reader.ts`, `sessionService.ts`, `session-list*`, `session-catalog.ts`, `packages/core/vendor/session-scan/`, `acpAgent.ts`, `autofix-pr-watches.ts`, `workspace-git.ts`, or `packages/web-shell/`.

## Scope and Non-Goals

- **In scope**:
  - `packages/cli/src/serve/routes/session-restart-recovery-continue.ts` (new): bounded batch runner, permanent transcript failure classifier, and file-fingerprint circuit-breaker cache.
  - `packages/cli/src/serve/routes/session.ts`: wire `POST /sessions/recovery/continue` to the extracted batch runner, disconnect `AbortController`, and per-daemon permanent failure cache (net zero or negative line delta).
  - `packages/core/src/services/session-transcript-turn-projection-flight.ts` (new): waiter-refcounted `SharedAbortableTask` single-flight registry and bounded exact-snapshot fallback memo.
  - `packages/core/src/services/session-transcript-turn-projection.ts`: integrate single-flight deduplication, exact-snapshot fallback memo, and zero-allocation reusable buffer in `coldSnapshotHasFailClosedMarker`.
- **Out of scope**:
  - Transcript compaction / `/compact` / read-side 413 self-healing (owned by PR #20463).
  - Wire-format changes to `DaemonRestartRecoveryContinueResult` or Web Shell UI changes.
  - Rust scanner binary changes.

## Proposed Solution

### 1. `POST /sessions/recovery/continue` Bounded Concurrency & Fingerprint Circuit Breaker

#### Bounded Concurrency (`RESTART_RECOVERY_CONTINUE_CONCURRENCY = 3`)

- Replace the serial `for ... await` loop with `runRestartRecoveryContinueBatch` backed by existing `runWithConcurrency(..., 3, ..., { signal })`.
- Pre-allocate `results[index]` so response order always matches `req.body.sessions` regardless of completion order.
- Chain items sharing the same canonical `sessionId.toLowerCase()` so duplicate entries in a single batch execute sequentially in input order instead of racing into artificial `restore_in_progress` conflicts.
- Attach a request-scoped `AbortController` to `req.once('aborted')` and `res.once('close')` (when `!res.writableEnded`), matching `POST /sessions/recovery`. Propagate `signal` to `runWithConcurrency`, `inspectRestartRecoverySession`, and `restoreSessionCore`'s `isCancelled` callback so client disconnects stop dispatching queued items and cancel in-flight restores.

#### Permanent `-32011` / Structural Failure Short-Circuit

- Classify permanent failures strictly via `isPermanentRecoveryTranscriptFailure(error, { boundedPageExhausted })`:
  - **Cached (permanent for unchanged file)**:
    - JSON-RPC `-32011` with `data.errorKind === 'transcript_too_large'`, `data.dimension !== 'replay'`, and `data.retryable !== true` (e.g. >1 GiB snapshot ceiling or non-retryable index ceiling).
    - JSON-RPC `-32012` with `data.errorKind === 'transcript_page_too_large'`, `data.retryable !== true`, when either `data.reason === undefined` (per-line cap) or `boundedPageExhausted === true` (even bounded retry failed).
    - In-process `SessionTranscriptTooLargeError` (`retryable !== true`, `dimension !== 'replay'`) or `SessionTranscriptPageTooLargeError`.
  - **Never cached**:
    - Any error with `data.retryable === true` (transient heap pressure).
    - Replay-dimension rejections (`dimension === 'replay'` or unpaged `reason: 'bytes' | 'updates'`) before bounded-page retry settles.
    - Non-transcript errors (`session_not_found`, `RestoreInProgressError`, `DaemonDrainingError`, `SessionArchivingError`, generic errors).
- Fingerprint binding (`RecoveryTranscriptFingerprint`):
  - Before invoking `restoreSessionCore` on a cold session (`!loaded`), `lstat` `<activeChatsDir>/<sessionId>.jsonl`. If missing or non-regular (e.g. symlink), fail open and delete any stale cache entry.
  - Cache key: `${filePath}\0${sessionId}` storing `{ dev, ino, size, mtimeMs, code, errorKind }` in a bounded LRU (`maxEntries = 256`) scoped to each `registerSessionRoutes` daemon instance.
  - **Race immunity**: Record permanent failures under the **pre-attempt** fingerprint captured before `restoreSessionCore` started. If the file is concurrently compacted/replaced while `restoreSessionCore` is failing, the next request sees the new `(ino, size, mtimeMs)` and immediately invalidates the cache entry instead of poisoning the compacted file.
  - **Auto-invalidation**: Any change to `dev`, `ino`, `size`, or `mtimeMs` (such as PR #20463 compaction or file replacement), file deletion, or a successful restore immediately clears the cached entry.
  - **Compatibility**: First attempt always runs `restoreSessionCore` (never pre-emptively rejecting >1 GiB before attempt #1), keeping full compatibility with PR #20463 read-side auto-compaction. Short-circuited hits return the exact existing wire result `{ workspace, sessionId, status: 'error', code: 'continue_failed' }` and emit an `info` log instead of repeating `error` logs.

### 2. `GET .../turns/:promptId/hooks` Long-Tail Elimination

#### Waiter-Refcounted Single-Flight (`inFlightTurnProjections`)

- Wrap `resolveCompactTurnProjectionSnapshot` (after synchronous `memory_hit` check) in a `SharedAbortableTask` keyed by `(filePath, dev, ino, snapshotSize, lastUpdated, runtimeBaseDir, allowPersistedIndexCache, isFrozen ? 'F' : 'L')`.
- Concurrent requests for the same snapshot share one `transcriptBuildSemaphore` permit, one disk probe / body decode, one prefix verification / cold preflight / native Rust scan, one persisted cache publish, and one fallback decision.
- Persisted disk cache body decoding remains gated by `acquireBuildPermit` (preserving the existing heap-budget / build-semaphore invariant pinned by `session-transcript-reader.test.ts`), while single-flight prevents N concurrent turn-hook queries for the same session from queuing N duplicate permits or duplicating body decodes and full-file scans.
- Aborting one caller detaches only that waiter; underlying work aborts (`SIGTERM` to native helper) only when active waiters reach zero.
- Caller-specific `verifyFrozenMatch(projection)` executes per caller after receiving the shared projection so mismatched frozen `expectedLeafUuid` values still fail closed per caller without poisoning sibling callers.

#### Bounded Exact-Snapshot Fallback Memo

- When a single-flight execution deterministically falls back (`undefined`) after running disk/incremental/cold checks, memoize that exact snapshot key (including runtime config knobs: persisted/rust min bytes, disable flags, helper availability) for `60s` (LRU max 128 entries).
- Staggered requests arriving while `getCachedIndex` is still building bypass redundant marker/native scans and immediately attach to `getCachedIndex`'s single-flight task.
- `putCachedTurnProjection` immediately invalidates matching fallback entries when `getCachedIndex` heals the projection; `clearTurnProjectionCache` clears both in-flight and fallback state.

#### Zero-Allocation `coldSnapshotHasFailClosedMarker`

- Replace per-chunk `fillSnapshotWindow` + `Buffer.concat` with a single reusable buffer of size `Math.min(snapshotSize, 4 MiB) + COLD_MARKER_MAX_OVERLAP`, reading directly into `buf` at offset `overlapLen` across legal short reads and copying only the trailing 17 overlap bytes between chunks. Eliminates `~1.8 GiB` of transient allocations per 900 MiB scan while preserving short-read safety and zero-spawn rewind/fork preflight contracts.

## Design Decisions and Trade-Offs

- **Why `concurrency = 3` instead of unbounded `Promise.all`?** Up to 10 sessions may be submitted per batch. Unbounded concurrency risks heap spikes across ACP children and disk thrashing; concurrency 3 achieves ~2.5–3× speedup on 6-session batches while staying within safe memory bounds.
- **Why keep `code: 'continue_failed'` on short-circuit?** Existing REST/SDK types (`DaemonRestartRecoveryContinueResult`) and Web Shell clients expect `status: 'error', code: 'continue_failed'`; preserving wire shape keeps Slice C strictly orthogonal to `packages/web-shell/`.
- **Why not pre-emptively reject `size > 1 GiB` before attempt #1?** PR #20463 introduces read-side auto-compaction during session load; letting attempt #1 execute ensures auto-compaction can heal the file, while unhealed permanent failures short-circuit all subsequent attempts.
- **Why keep `session-transcript-reader.ts` untouched?** It is a hot file in PR #20463 and near its TS ratchet ceiling (`7336/7368`). Placing single-flight, fallback memo, and buffer reuse inside `session-transcript-turn-projection*` avoids merge conflicts completely.
- **Why keep persisted projection decoding inside `acquireBuildPermit`?** `session-transcript-reader.test.ts` explicitly enforces that persisted disk cache body decodes respect `transcriptBuildSemaphore` alongside active builds to bound peak heap. Coalescing concurrent callers into a single flight eliminates duplicate permit contention and duplicate scans without weakening that memory invariant.

## Risks and Mitigations

- **Risk: Caching a transient error as permanent.** Mitigated by strict allowlist (`-32011` non-replay `transcript_too_large`, `-32012` unrecoverable `transcript_page_too_large`), explicit `retryable !== true` guard, and failing open when `lstat` fails or sees a non-regular file.
- **Risk: Stale fallback memo hiding a newly written cache.** Mitigated by keying on exact `(filePath, dev, ino, snapshotSize, lastUpdated)` plus runtime thresholds/flags, invalidating on `putCachedTurnProjection` / `clearTurnProjectionCache`, and capping TTL at 60s.

## Validation Plan and Acceptance Criteria

1. Unit tests:
   - `session-restart-recovery-continue.parallel-circuit.test.ts`: bounded concurrency (`<= 3`), deterministic result ordering, per-session error isolation, duplicate same-session serialization, client-disconnect abort propagation, `-32011` / `-32012` same-fingerprint short-circuit, `retryable: true` / `dimension: 'replay'` / `session_not_found` non-caching, pre-attempt fingerprint race immunity, and auto-invalidation on size/mtime/inode change.
   - `session-transcript-turn-projection.flight-and-fast-path.test.ts`: concurrent single-flight deduplication (1 scan / 1 permit across N concurrent hook queries, including disk-cached lookups), partial waiter abort isolation vs all-waiter abort propagation, per-caller frozen `expectedLeafUuid` validation, fallback memo for staggered requests + invalidation on `putCachedTurnProjection`, and cross-chunk 4 MiB split marker detection.
   - All existing `session-restart-recovery-continue.test.ts`, `session-transcript-turn-projection*.test.ts`, `session-hook-history.test.ts`, and `session-transcript-reader.test.ts` suites remain green.
2. Real isolated `qwen serve` A/B benchmark (interleaved order, baseline `d5c5d3df4627` vs optimized) measuring:
   - 6-session `POST /sessions/recovery/continue` first-round wall time and second-round repeat time (including permanent `-32011` oversized session + post-compaction recovery).
   - Concurrent & staggered `GET /workspaces/:workspace/session/:id/turns/:promptId/hooks` latencies on large transcripts (cold linear & cold fallback).
   - Mutation witnesses confirming tests kill regressions when concurrency cap, short-circuit, invalidation, single-flight, or fallback memo are disabled.
3. Repo gates: `npm run build`, `npm run typecheck`, `scripts/tests/ts-file-size-ratchet.test.js`, `eslint`, and Prettier checks all pass.
