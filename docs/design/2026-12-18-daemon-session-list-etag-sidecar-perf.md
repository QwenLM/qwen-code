# Daemon Session List Fast-ETag and Sidecar Mask Performance

[English](2026-12-18-daemon-session-list-etag-sidecar-perf.md) | [简体中文](2026-12-18-daemon-session-list-etag-sidecar-perf.zh-CN.md)

Status: Implemented and locally verified (merged latest `origin/main` `00b38be88083`, integrated A/B `05ab03514824`).

## Problem Statement

Production profiling of a 4.9-hour `v0.30.6` daemon serving 24 workspaces showed `GET /workspaces/:ws/sessions` consuming over 55% of all non-SSE HTTP latency (1,846 requests totaling 800s; `qwen-code` workspace alone: 1,103 `200 OK` responses, P50 666ms, P95 1,154ms, Max 3,162ms) alongside `POST /sessions/catalog` (851 requests totaling 139s).

Three compounding bottlenecks were verified on `origin/main`:

1. `session-list-etag.ts` refused to memoize `fastEtagEntries` whenever any row on the returned page had `sourceType === 'scheduled_task'`. Because active workspaces routinely contain scheduled task rows on page 1 (4 in top 50, 14 in top 200), conditional `If-None-Match` polls and `POST /sessions/catalog` bypassed the fast 304 path 100% of the time and rebuilt the full sorted, enriched response before comparing body ETags.
2. Even when `fastEtagEntries` hit (pages without `scheduled_task`), `worktreeTargetsStillMatch` issued full ancestor-directory `lstat` chains for every worktree row independently. The reproducible quantity is the delta, not absolute totals (those depend on counting scope and page size): at 20 worktree targets head and base issue the same count (one 32-worker wave, no delta); at 64 targets with a page that returns all 64 rows, head issues exactly 8 fewer shared-ancestor `lstat`s than base (one per shared ancestor per extra concurrency wave), because the request-scoped dedupe only manifests across waves beyond the 32-worker batch. Two independent harnesses measured the same 8-lstat delta with different absolute totals (200 vs 208 at page 64-counting scope; 136 vs 144 at page-100 scope).
3. In `session-list.ts`, when `WATCHED_PERSISTED_SIDECAR_TTL_MS` (15s) elapsed, `readPersistedSidecars` deleted `persistedSidecarMasks` without ever rebuilding the presence bitmask, permanently degrading subsequent reads into full `ENOENT` sidecar probes for absent `.goal.json` / `.artifacts.json` / `.worktree.json` files until the next full catalog rescan.

## Goals and Non-Goals

### Goals

- Enable `fastEtagEntries` 304 short-circuiting on pages containing `scheduled_task` sessions while preserving immediate invalidation when the workspace cron tasks file changes.
- Eliminate redundant ancestor-directory `lstat` syscalls during single-request worktree target capture and validation without weakening per-request symlink-replacement checks.
- Rebuild `persistedSidecarMasks` after a 15s watchdog full sidecar probe whenever the directory watcher remains healthy and no concurrent dirty event raced the probe.

### Non-Goals

- Changing `packages/core/src/services/sessionService.ts` archived catalog cold-scan (`archive-meta.jsonl` streaming) — tracked separately as follow-up work.
- Introducing cross-request stat caching for worktree paths that could mask symlink swaps between requests.

## Proposed Design

### 1. Cron Tasks File Stamp Fencing for `scheduled_task` Pages

- Replace the blanket `scheduled_task` opt-out in `session-list-etag.ts` with a no-follow `lstat` stamp on `getCronFilePath(workspaceCwd)` (covering both present regular files with `(dev, ino, nlink, size, mtimeNs, ctimeNs)` and absent files with parent-directory identity).
- Any symlink or unreadable stat fails closed (`undefined`), skipping fast-ETag memoization; a transient `readCronTasks` failure during `markPendingTaskSessions` also calls `onCatalogVersionsObserved(undefined)` so incomplete `scheduledTaskPending` projections are never memoized.
- Enforce a capture-before / record-after TOCTOU fence and `COARSE_FS_CLOCK_TICK_MS` (50ms) settle check matching existing worktree marker semantics; invalidate immediately on any stamp drift during `checkFastSessionListNotModified` for both `GET /workspaces/:ws/sessions` and `POST /sessions/catalog`.

### 2. Request-Scoped Worktree Ancestor `lstat` Deduplication

- Introduce a strictly request-scoped `DirectoryAncestorStampCache` used inside `worktreeTargetsStillMatch` and ETag recording so sibling worktrees sharing `.qwen/worktrees` resolve each shared ancestor path once per request instead of once per row.
- Isolate caller `AbortSignal` handling at the outer `runWorktreeStatSingleFlight` boundary so one cancelled caller cannot poison another sibling check.

### 3. Safe `persistedSidecarMasks` Rebuild After 15s Watchdog Refresh

- Pass an `onObservedFile` callback through the five sidecar readers (PR, worktree, artifacts, goal, prompt-ledger) so both existing files and non-abort read failures set their mask bit (fail-safe: never mark an unreadable file as absent).
- Track scanner-masked eligibility via `sidecarMaskEligibleSessions` (`WeakSet`) and a module-level monotonic `sidecarMaskDirtyEpoch` counter. After a full sidecar probe (`activeMask === undefined`), write the rebuilt bitmask back to `persistedSidecarMasks` only for scanner-masked summaries when `isWatcherHealthy()` holds, the load reference is still current, and `sidecarMaskDirtyEpoch` did not advance during the probe. Summaries produced by the JS fallback path keep their existing repeat-page worktree revalidation contract.

## Design Decisions, Constraints, and Risks

- **No cross-request symlink caching**: `DirectoryAncestorStampCache` lives strictly inside one validation or recording pass, preserving per-request symlink swap protection.
- **Coarse filesystem clock fence**: Newly written `scheduled_tasks.json` files settle for 50ms before fast-ETag memoization; requests inside that window still succeed with normal 200/304 responses.
- **File size constraint**: `session-list.ts` sits near 4,950 lines (within ratchet limits with zero advisories); future changes to `session-list.ts` should extract sibling helpers first.

## Validation Plan and Acceptance Criteria

- Unit tests (`packages/cli`): the focused `session-list` set runs 29 test files / 374 tests (including `session-list.test.ts` and the new `session-list-etag.s1-perf.test.ts` + `session-list-etag.s1-perf.sidecar-mask.test.ts`, 12 tests) covering `scheduled_task` fast-304 hit, cron mutation/read-failure invalidation, worktree ancestor `lstat` deduplication with symlink-swap invalidation, and 15s sidecar mask rebuild with race fencing and JS-fallback eligibility separation. All six load-bearing guards are pinned by committed single-point mutation witnesses that turn the suite red: the 50ms settle fence, no-follow `lstat`, `onReadFailed` fence, WORKTREE fail-safe bit, the request-scoped ancestor cache at BOTH call sites (the fast-304 validation path measured on a confirmed fast 304 with 64 rows at `size=100`, and the record path measured on a slow-path 304 after `clearSessionListEtagCache()` with 64 worktree targets, whose recording step runs the ancestor cache), and the cron stamp-equality fence via a direct record-boundary adjudication fixture that models the coarse-clock case (stamp read before a settled inode swap, settle reference placed after it). The GOAL/ARTIFACTS `onObservedFile` presence-bit observations are additionally pinned by a direct enrichment-call witness: the rebuilt mask's GOAL/ARTIFACTS bits are not consumed by list probing (only the WORKTREE bit gates the warm-hit worktree revalidation), so they are asserted at the observation site.
- Build, typecheck, ESLint, Prettier, and `scripts/ts-file-size-ratchet.mjs` all pass.
- Packaged Daemon A/B headline `12.7ms` → `3.6ms` (3.5×) was measured on the integrated six-slice bundle `05ab03514824` vs base `812d5fc9092e` (page with 4 `scheduled_task` rows); that bundle is not an object in this repository, so the figure must not be attributed to this slice alone. This slice's own compiled-route measurement (4-task + 40-worktree page): median 304 latency `20.265ms` → `8.626ms` (2.35×), with the mechanism pinned at 0 vs 5 fast-path lookups.

## Follow-up Work

- Profile and optimize `archiveState=archived&sortBy=archivedAt` cold scan inside `packages/core/src/services/sessionService.ts` (`archive-meta.jsonl` streaming and cold `enrichPromptTimes` reads) in a separate core slice.
