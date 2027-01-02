# Daemon Usage Dashboard Incremental Ledger, Completed-Month Summaries, and Zombie Cleanup

[English](2026-12-18-daemon-usage-incremental-ledger-cache.md) | [简体中文](2026-12-18-daemon-usage-incremental-ledger-cache.zh-CN.md)

Status: Implemented and locally verified (base `812d5fc9092e`, slice head `4e65574de1db`, integrated A/B `05ab03514824`).

## Problem Statement

On a live `v0.30.6` daemon, `GET /usage/dashboard` took **18,684ms** and contributed to >1s main-thread event-loop stalls. Direct inspection of the user's on-disk usage ledgers revealed:

1. `~/.qwen/usage/token-usage-2026-12.jsonl` (current active month) reached **170.6 MiB** (403k+ lines). In `tokenUsageService.ts`, `completedMonthCache` only cached `month < currentMonth`, so every 60s dashboard TTL expiry re-read and re-parsed the entire 170 MiB file from byte 0.
2. Completed monthly ledgers (`token-usage-2026-11.jsonl`, **186.4 MiB**) were cached only in memory, forcing full cold rescans after every daemon restart.
3. `~/.qwen/usage_record.jsonl` reached **58.1 MiB** (7,724 entries) and was re-read from byte 0 on every append (488ms per refresh), and lacked cross-process append locking (producing a torn/concatenated line under concurrent writes).
4. `~/.qwen/cache/usage-summary/usage-summary.v2.json` reached **54.7 MiB** with ~6.8% zombie entries pointing to deleted transcripts, because any single project lacking a `chats/` directory (`ENOENT`/`ENOTDIR`) flipped a global `hadDiscoveryDirErrors` flag and disabled zombie pruning for the entire cache.

## Goals and Non-Goals

### Goals

- Add append-only `(dev, ino, parsedBytes)` incremental caching for the active monthly `token-usage-YYYY-MM.jsonl` ledger while keeping 100% exact parity on tokens, requests, daily buckets, and windowed `sinceLocalDate` evidence.
- Persist lightweight per-month disk summaries for completed months (`month < currentMonth`) so daemon restarts reuse verified aggregates without rescanning hundreds of MiB.
- Add incremental offset caching and cross-process locked appends for `usage_record.jsonl`, and switch `usage-summary.v2.json` zombie pruning to per-directory failure scoping.
- Stay orthogonal to open PR `#21159` (which memoizes per-pass sidecar probes in `usageHistoryService.ts`) by keeping edits to `usageHistoryService.ts` minimal (+9 net lines).

### Non-Goals

- Migrating usage storage from JSONL to SQLite (keeps full compatibility with existing CLI/SDK readers and writers).
- Changing the `/usage/dashboard` HTTP response contract.

## Proposed Design

### 1. Active-Month Incremental Ledger & Completed-Month Disk Summary (`token-usage-ledger-cache.ts`, `tokenUsageService.ts`)

- Track active-month state per `(filePath, timeZone, dev, ino)` with `parsedBytes` and dual-point anchors (128B head + 256B tail `pread` verification). Append-only updates parse only new bytes up to the last complete `\n`; truncation, inode replacement, or anchor mismatch falls back to full scan.
- Enforce `sinceLocalDate` window isolation via `mergeFilteredLedgerIds` / `mergeFilteredLedgerExecutionRows` and the existing 10,000-entry execution evidence budget so out-of-window IDs never leak into narrower queries.
- Persist completed-month summaries at `<runtimeBaseDir>/cache/token-usage-months/token-usage-YYYY-MM.v1.json` validated against `(filePath, timeZone, dev, ino, size, mtimeMs)` using `openNoFollow`, `0o700`/`0o600` permissions, atomic temp-file rename, and omitting per-row `executionRecords` when above the 10,000-entry budget (honoring `QWEN_DISABLE_USAGE_SUMMARY_CACHE`).

### 2. Incremental `usage_record.jsonl` Cache, Locked Appends, and Scoped Zombie Pruning (`usage-record-incremental-cache.ts`, `usage-summary-cache.ts`, `usageHistoryService.ts`)

- Parse `usage_record.jsonl` incrementally from `parsedBytes` with head/tail anchor validation, skipping malformed lines without breaking subsequent lines and freezing only newly appended records.
- Serialize sync appends via `appendUsageRecordsLockedSync` (`${target}.lock` with bounded 250ms retry and >5s stale-lock reclamation, graceful fallback on lock failure). Stale-lock reclaim is an atomic ownership transfer (rename to a private `.reclaim.<uuid>` path, then unlink only that path after re-verifying its identity), which guarantees a racing reclaimer's fresh lock is never deleted in the two-party race; if the rename moved a fresh lock, the restore hard-links it back under a bounded retry that re-checks the lock path, and in the residual three-party race (a third appender keeps the lock path occupied) or on filesystems without hard-link support that retry can exhaust, leaving the quarantined fresh lock in place as an inert orphan (a 0-byte file with no automatic reclamation, produced only by this rare exhaustion path) with a debug trace, rather than deleting the live holder's only lock copy. The lock's mtime is refreshed ~every 1s during a batch so a long append is not reclaimed mid-batch, and a bounded-wait acquisition failure logs a debug trace before degrading to an unlocked append.
- Replace global `hadDiscoveryDirErrors` with per-directory `failedDiscoveryDirs` (ignoring `ENOENT`/`ENOTDIR` for absent `chats/` dirs) so `pruneZombieSummaryCacheEntries` only protects entries under still-existing directories whose scan genuinely failed.

## Design Decisions, Constraints, and Risks

- **Zero format breakage**: On-disk JSONL files remain byte-compatible; corrupted lines are tolerated identically across cold and incremental reads.
- **Non-regular files**: Non-regular targets (e.g., FIFOs) bypass incremental caching and fall back directly to `accumulateMonthByDay`.
- **Append-only contract**: Incremental validation checks `(dev, ino, size, mtime/ctime)` and fixed head/tail anchors; it never re-reads already-committed middle bytes. A same-length in-place rewrite of middle bytes outside those anchors is out of contract **with or without an accompanying append**: incremental resume from the committed offset misses the edited middle bytes until an inode/anchor/size/mtime change or a process restart forces a full re-scan. Completed-month disk summaries are unaffected because they invalidate on `mtime`; all in-repo writers only append.
- **Symlinked chats directories**: Per-directory pruning resolves a failed `chats/` directory with `stat`, so a symlink whose target exists (even if unreadable) keeps its cached entries, while a dangling symlink (`ENOENT`/`ENOTDIR`) is treated as missing and pruned.
- **Cold-path overhead (accepted tradeoff)**: Building the incremental state and anchors makes the first (cold) scan slower than a base full read — measured on a 40 MiB active-month ledger: JS byte-range cold `516.72ms` vs base `369.89ms`, native Rust cold `40.24ms` vs `28.86ms`. This is accepted because steady-state hits and appends are far faster (unchanged refresh `0.80ms` with zero reads; an append-only refresh reads just the appended bytes), which is the dominant dashboard workload.
- **Conflict minimization**: Heavy logic lives in two new sibling helpers (`token-usage-ledger-cache.ts`, `usage-record-incremental-cache.ts`), leaving `usageHistoryService.ts` at +9 net lines.

## Validation Plan and Acceptance Criteria

- Unit tests (`packages/core`): 24 usage test suites (591/591 passed at the round-12 closure head), including `token-usage-ledger-cache.test.ts`, `token-usage-ledger-cache.invalidation.test.ts` and `usage-record-incremental-cache.test.ts` covering incremental parity, partial trailing lines, truncation/inode swap fallback, 10,000-row mid-month windowing, completed-month disk summary hits/invalidations (incl. strict calendar-day validation rejecting out-of-month, malformed same-month, non-leap Feb 29, and orphan `latestDayRecords` forgeries while accepting valid leap days), locked appends with bounded-retry reclaim and identity-gated mtime refresh, scoped zombie pruning, and symlinked `chats/` directory semantics.
- Real-volume packaged A/B (copied 186.4 MiB `2026-11` + 170.6 MiB `2026-12` + 58.1 MiB `usage_record.jsonl`; 250,059,598,082 tokens / 894,243 requests, **100% exact parity**): active-month refresh after 50-line append drops `137.9ms → 10.3ms` (**13.4×**), steady hit `156.9ms → 5.7ms` (**27.5×**), cold restart `307.1ms → 215.9ms`, and `usage_record.jsonl` refresh after 1-line append drops `487.7ms → 1.3ms` (**375×**).

## Follow-up Work

- Coordinate minor merge with `#21159` if both touch `usageHistoryService.ts` around discovery/sidecar probing.
- **Tracked (after `#21159` lands): de-duplicate the sibling byte-range helpers.** `appendHeadAnchor`/`appendRollingAnchor` are byte-for-byte identical in `token-usage-ledger-cache.ts` and `usage-record-incremental-cache.ts`, and the chunk/`0x0a` carry loop is structurally the same, while the exact-range readers have already diverged (`readExactRange` returns a truncated Buffer on short read; `readExactHandleRange` returns `undefined`). Any future fix to the offset/anchor arithmetic must currently land twice. Consolidate into a shared record-agnostic byte-range utility (a per-line callback parameterizes the parse/freeze/dropped differences). This is deliberately deferred to avoid conflicting with the open `#21159`, which touches the same sibling-helper region; the reviewer accepted a tracked follow-up rather than a refactor in this PR.
- The active-month `bytesRead === stats.size` cache guard (mid-scan truncation race) and the concurrent newer-history cache guard (overlapping-reader race) are deferred without deterministic fixtures: neither race can be reproduced without injecting scheduler hooks, and no production seam is added solely for tests.
- Mutation coverage on the unchanged ledger paths still has four survivors — the disk-summary read's file-mode check (`L-S2-file-mode-off`) and hard-link count check (`L-S2-hardlink-off`), the active-month timezone resume guard (`I-tz-resume-guard-off`), and the ENOENT debug-trace silence on cold disk-summary reads (`L-new-disk-read-enoent-silence-off`); they are disclosed as coverage gaps and deferred to a follow-up rather than pinned in this PR.
