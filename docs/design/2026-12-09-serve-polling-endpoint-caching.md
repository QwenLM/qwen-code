# Caching and Non-Blocking Execution for High-Frequency `qwen serve` Polling Endpoints

[English](2026-12-09-serve-polling-endpoint-caching.md) | [简体中文](2026-12-09-serve-polling-endpoint-caching.zh-CN.md)

- **Status:** Landed in `main` via [#19609](https://github.com/QwenLM/qwen-code/pull/19609) (`4de99ef4384`) and its review follow-up [#19670](https://github.com/QwenLM/qwen-code/pull/19670) (`7c23b8ea28d`). The watch-cache cadence and churn-immunity follow-up ([#19754](https://github.com/QwenLM/qwen-code/issues/19754)) is specified in Section 4 below and supersedes the TTL and directory-signature bullets of Section 3. The standalone-session listing slice remains deferred.
- **Date:** 2026-12-09
- **Tracking Issue:** [#19597](https://github.com/QwenLM/qwen-code/issues/19597)
- **Related Routes / Modules:**
  - `POST /workspaces/:workspace/git/check-ignore` — `packages/cli/src/serve/server/git-ignored.ts`
  - `GET /session/:id/stats` — `packages/acp-bridge/src/session-stats-cache.ts`, `packages/acp-bridge/src/session-control-plane.ts`
  - `GET /autofix-pr/watches`, `POST /autofix-pr/watches` — `packages/cli/src/commands/autofix-pr/{state,fix,status}.ts`, `packages/cli/src/serve/routes/autofix-pr-watches.ts`

## Problem Statement

A 40-hour production daemon trace (~710k requests across 23 workspaces, ~6 req/s steady polling even while idle) showed three conflict-free polling and lookup endpoints repeating expensive subprocess, cross-process RPC, or synchronous filesystem work on every call:

1. **Git ignore batch lookup (`POST /workspaces/:workspace/git/check-ignore`)**: 599 calls, avg 97 ms, max 900 ms. Every call spawns a fresh `git check-ignore -z --stdin` subprocess even when repeated requests query overlapping file sets in the same repository without ignore-rule or index changes.
2. **Live session stats polling (`GET /session/:id/stats`)**: 3,588 calls, peaking at 10.0 s HTTP 500 timeouts when the agent child is busy or in GC. `TokenUsagePanel` (2 s cadence), `ComposerUsageStats` (1 s min refresh gap on `refreshSignal`, 5 s running poll), and multiple tabs send uncoalesced cross-process `qwen/status/session/stats` RPCs on every poll.
3. **Autofix PR watch status listing (`GET/POST /autofix-pr/watches`)**: 580 calls, avg 194–209 ms, max 6.4 s. Every non-concurrent poll spawns `git worktree list --porcelain -z`, vouches every sibling worktree, scans `.qwen/tmp`, and reads watch state/gate/fix files via synchronous `fs.*Sync` calls on the daemon's main event loop.

## Scope and Non-Goals

- **In scope**:
  1. Per-path fingerprint-validated cache for `getGitIgnoredPaths`.
  2. Per-`SessionEntry` short-TTL cache with single-flight coalescing and turn/work-settlement invalidation for `getSessionStatsStatus`.
  3. Async status file reading (`runStatusAsync`) and fingerprint-validated clone watch cache for `autofix-pr-watches`.
- **Out of scope / Deferred**:
  - `GET /standalone/sessions` ETag / `304 Not Modified` and list concurrency (`packages/cli/src/serve/conversations/standalone-session-service.ts`, `packages/cli/src/serve/routes/standalone-sessions.ts`): deliberately deferred to avoid overlapping open PR #19539, following both the tracking issue note and `qwen-triage` scope guidance.
  - No REST contract changes, no new external dependencies, and no changes to `Cache-Control: no-store` on `GET /session/:id/stats`.

## Proposed Solution and Invalidation Stories

### 1. Git Ignore Batch Lookup Cache (`packages/cli/src/serve/server/git-ignored.ts`)

- **Granularity**: Per-repo/cwd/env bucket holding per-path verdicts (`path -> { ignored, dirGitignoreSig }`). Overlapping batches (for example `[a.ts]` followed by `[a.ts, b.log]`) hit cached paths and only spawn `git check-ignore` for cache misses, returning deduplicated results in input order.
- **Cache key**: Canonical `(realCwd, gitDir, commonDir, envKey)` where `envKey` isolates `HOME` (plus `USERPROFILE` on Windows) and `PATH` — the only variables affecting `git check-ignore` after `gitEnv()` scrubs `XDG_CONFIG_HOME` and `GIT_*`.
- **Invalidation story**:
  - **Repository & global fingerprint (`repoFingerprint`)** via async `statSigAsync` (`ino:size:mtimeMs:ctimeMs` or `'missing'`):
    - `<gitDir>/index` (because `git check-ignore` without `--no-index` treats tracked files as non-ignored, so `git add` / `git rm` / `git checkout` change verdicts immediately) and `<gitDir>/HEAD` (so `[includeIf "onbranch:..."]` flips invalidate immediately even on HEAD-only updates such as `git symbolic-ref HEAD`).
    - `<commonDir>/info/exclude`, `<commonDir>/info/sparse-checkout`, `<commonDir>/config`, `<gitDir>/config.worktree` (unconditionally in both main and linked worktrees, since Git honors `.git/config.worktree` in the main worktree whenever `extensions.worktreeConfig=true`), and when `gitDir !== commonDir` also `<gitDir>/info/exclude` and `<gitDir>/info/sparse-checkout`.
    - System and global gitconfig/excludes: `/etc/gitconfig` (POSIX), `<effectiveHome>/.gitconfig`, `<effectiveHome>/.config/git/config`, and `<effectiveHome>/.config/git/ignore`.
    - Explicit `core.excludesFile` targets parsed from every existing config file above, plus bounded `[include]` / `[includeIf]` `path` following (max depth 2, max 16 included files, max 64 KiB per regular config file via non-blocking `O_NONBLOCK` open + `handle.stat().isFile()`, preserving symlinked dotfile configs while `.git` and `commondir` pointers use `lstat` + `O_NOFOLLOW`). Parsed config graphs are memoized per `(repoRoot, realCwd, gitDir, commonDir, effectiveHome)` (bounded LRU 64) and reused with zero config file `open`/`read`/parse overhead whenever all config file stat signatures match. Both each included config file and every resolved `core.excludesFile` target are statted in `repoFingerprint`. Any unreadable, oversized, or deeper config chain fails open (bypasses the cache).
  - **Per-path nested `.gitignore` fingerprint (`dirGitignoreSig`)**: Collects unique ancestor directories from `repoRoot` down to `realCwd` and down to each queried path's parent directory (capped at `MAX_ANCESTOR_GITIGNORE_STATS = 128`; exceeding the cap fails open). Each ancestor's `<dir>/.gitignore` is statted with `statSigAsync(..., false)`. Creating, editing, or deleting a root or nested `.gitignore` invalidates affected paths immediately.
  - **TTL & memory bounds**: `GIT_IGNORED_CACHE_TTL_MS = 10_000` (bounds rare filesystem topology changes such as converting a path into a symlink/submodule/directory without touching `.gitignore` or `<gitDir>/index`), max 64 repo buckets (LRU), max 1,024 paths per bucket (LRU).
  - **Incomplete results never cached**: Aborted requests, non-git directories (`resolveGitDirsAsync` returns `null`), or bisection runs that exhaust the 32-probe cap are never written to the cache.

### 2. Live Session Stats Cache (`packages/acp-bridge/src/session-stats-cache.ts`, `session-control-plane.ts`)

- **Cache scope & lifetime**: Instance-scoped `SessionStatsCache` keyed by live `SessionEntry` identity via `WeakMap<object, SessionStatsCacheState>`. Closing or recreating a session discards prior cache state automatically.
- **Liveness before cache**: `getSessionStatsStatus(sessionId)` runs the exact `byId.get(sessionId)` and `!info || info.harness.isDying` checks _before_ consulting the cache, so closed or dying sessions immediately reject with `SessionNotFoundError`.
- **Fresh TTL & stuck-child bound**:
  - `SESSION_STATS_CACHE_TTL_MS = 2_000` — equal to `TokenUsagePanel`'s `POLL_INTERVAL_MS` (2,000 ms) and strictly below `ComposerUsageStats`'s `RUNNING_POLL_MS` (5,000 ms).
  - Consequently, a genuinely stuck agent child is **never masked for longer than the client's shortest poll interval (2,000 ms)**: the first poll after 2 s probes the child directly and surfaces `BridgeTimeoutError` / transport failure without caching errors.
- **Single-flight coalescing & generation invalidation**:
  - Concurrent `getSessionStatsStatus` calls at the same `generation` share a single in-flight `qwen/status/session/stats` RPC.
  - `sessionStatsCache.invalidate(entry)` increments `generation` and clears both `snapshot` and the joinable `inFlight` reference whenever work completes: prompt slot release (`releasePromptSlot`), side request completion (`beginSideRequest`), automatic/goal turn settlement, `child_idle` active-work transitions, and both rewind settlement paths.
  - This guarantees post-turn callers such as `packages/cli/src/serve/session-agents/adapters/qwen-acp.ts` (`tokensAfter`) and post-turn `/stats` commands never observe pre-turn cached stats or join a stale pre-completion in-flight RPC.

### 3. Autofix PR Watches Async I/O and Fingerprint Cache

- **Async status reading (`packages/cli/src/commands/autofix-pr/{state,fix,status}.ts`)**:
  - Extract pure `parseStateJson` and `parseGateCursorJson` parsers shared between sync (`readState`, `readGateCursor`) and new async (`readStateAsync`, `readGateCursorAsync`) readers to eliminate validation drift.
  - Add `readRegularFileAsync` using `fs.promises.open` with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `handle.stat().isFile()`, and `handle.readFile('utf8')`, preserving FIFO/symlink non-blocking protections off the main thread.
  - Add `readFixMarkerAsync` and `runStatusAsync` (for daemon `git: false` watch listing), returning both the `StatusOutcome` and the observed file signatures plus time inputs (`every`, `lastCheck`, `fixMarker`) captured while reading.
  - Keep `serve` imports strictly within `scripts/serve-boundary-allowlist.json` (`commands/autofix-pr/state.ts` and `commands/autofix-pr/status.ts` only; no direct `serve` import of `fix.ts`).
- **Fingerprint-validated clone cache (`packages/cli/src/serve/routes/autofix-pr-watches.ts`)**:
  - Keyed by canonical `commonDir` (LRU max 64 clones, `AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 10_000` — superseded by Section 4).
  - **Invalidation story**:
    - Before serving a cache hit for a request's `realCwd`, verifies:
      1. `realCwd` is contained within cached `realWorktrees` (preserving clone membership verification).
      2. `statSigAsync(join(commonDir, 'worktrees'), false)` matches (catches `git worktree add/remove/prune` immediately).
      3. `statSigAsync(join(wt, '.qwen', 'tmp'), true)` matches for every cached worktree (bounded concurrency 16; catches newly created/deleted/renamed watch files in any sibling worktree immediately, including symlinked `.qwen/tmp`) — superseded by Section 4, which compares watch-state file names instead of the directory signature.
      4. `statSigAsync` matches for every discovered watch's `statePath`, `gatePath`, `checkedPath`, `fixPath` (non-following `lstat`), and `snapshotPath`, `fixSnapshotPath`, `worktreePath` (following `stat` matching their readers).
    - Any mismatch or non-ENOENT stat error fails open to a full async scan.
    - **TOCTOU & cross-repo guard on write**: Captures `worktreesDirSig` before `cloneWorktreesOf`, `tmpDirSigs` before `readdir` (superseded by Section 4, which captures `tmpWatchNames` there instead), and watch-file sigs before reading each watch's files, and verifies `worktrees[0]` still resolves to the same `commonDir` before storing so concurrent mutations or `.git` swaps can never poison a clone cache entry.
    - **Dynamic time fields on hit**: Recomputes `now`, `checkedRecently`, and `fix.fresh` against the current `Date.now()` using the cached time inputs without touching disk.
    - **Generation & trust boundaries**: `listAutofixPrWatches` checks `assertGenerationOpen()` at entry, before returning on cache hit, and after `cloneWorktreesOf` and `coalesceCloneScan` on cache miss; `POST /autofix-pr/watches` enforces workspace currency and trust checks on every member before and after cache lookup.

### 4. Watch-Cache Cadence and Churn Immunity (`#19754` follow-up)

Section 3 shipped a cache that a steady Web Shell poll could never hit. Two independent causes, both measured on the real shared clone (357 worktrees, 51 with a `.qwen/tmp`, 1 holding watch state):

1. **TTL below the poll cadence.** `AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 10_000` is checked as `now >= entry.expiresAt` before any signature validation, and `touchLru` reorders the LRU without extending `expiresAt`. The Web Shell polls every 60 s ambient (`AUTOFIX_PR_WATCHES_BACKGROUND_RELOAD_MS`) and every 15 s while the PR Watches page is visible (`AUTOFIX_PR_WATCHES_RELOAD_MS`), scheduling the next poll only after the previous one completes. Both intervals strictly exceed 10 s, so the steady-state hit rate was **0%** at either cadence and every poll paid a full cold scan (measured avg 55.5 ms at 15 s and 52.1 ms at 60 s, one `git worktree list` each; see the results table below).
2. **Directory-signature validation is not watch-specific.** A shared clone's sibling worktrees write unrelated scratch into their own `.qwen/tmp`. Any such write moves that directory's mtime, which Section 3 treated as a watch change and answered with a whole-clone rescan. Reproduced directly: one unrelated file written into a sibling's `.qwen/tmp` forced a fresh `git worktree list` on the next poll.

**Changes:**

- **TTL aligned to the cadence.** `AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 300_000` — five times the slowest ambient cadence, so a steady poll lands inside the window instead of expiring on every poll. It remains a hard ceiling from store time (not a sliding window) and remains only a backstop: every hit still re-validates clone membership, per-worktree watch-state names, and every watch file's stat signature.
- **Watch-state names instead of directory signatures.** `observeTmpWatchNames(tmpPath)` reads the directory once and returns its sorted `STATE_FILE_RE` names joined by `\0`; `ENOENT`/`ENOTDIR` reads as a distinct `TMP_DIR_ABSENT` sentinel, and any other `readdir` error whose path still stats as a directory reads as no names. Absent and present-but-empty must not collapse: `git worktree move` rewrites the admin entry's `gitdir` without touching the admin directory's signature, so a worktree directory disappearing is the only signal that the cached worktree list went stale. The scan captures these names for every worktree before vouching and reading (the same pre-scan TOCTOU guard as before), stores them as `tmpWatchNames`, and reuses them to pick the siblings worth reading — replacing the separate `hasWatch` `readdir` pass. A hit re-reads the names and compares. Unrelated scratch no longer invalidates; a watch state file appearing, disappearing, or being renamed in any sibling still invalidates immediately, including through a symlinked `.qwen/tmp`. A directory that can be stat'ed but not listed (mode `0300`, a search-only ACL, a network-backed directory) reads as no names, which is what the listing could read from it anyway — `runStatusAsync` skips a non-primary root it cannot list — so one such sibling on a shared clone cannot disable the clone's cache. Only a path that cannot be stat'ed at all, such as a self-referential symlink, is unobservable (`null`) and refuses to cache the scan.
- **A selected root that could not be listed refuses the cache.** Name validation no longer sees a directory's `ctime`, which the directory signature used to catch: a sibling that was listable at pre-scan, selected for reading, and then vanished or became unlistable while `runStatusAsync` ran contributes neither a watch nor a file signature, so the next poll would see unchanged names and nothing to compare, hiding the watch until the ceiling. `runStatusAsync` now marks the snapshot uncacheable when a non-primary root it was handed fails to list, for any reason including `ENOENT` — a non-primary root is only handed in because the caller saw watch state there. A root already unreadable at pre-scan is never selected, so it does not trigger this. Keying the refusal on the read failure itself rather than on "contributed no signature" is load-bearing: selection matches the file name while the reader additionally requires a safe-integer PR number, so a sibling holding only a name the reader filters out is read successfully and legitimately contributes nothing, and a contribution-based rule would disable that clone's cache permanently.
- **Unchanged.** The single `git worktree list`, `vouchedScanRootsAsync`, the realpath fan-out, the store-side guards, dynamic time recomputation, and every generation/trust check stay as Section 3 specifies. They now run on a genuine membership or watch change rather than on every poll.

**Cost shape after the change.** A steady poll is a cache hit: no `git` subprocess, no vouching, no realpath fan-out. Validation remains O(worktrees) — one `readdir` per worktree, which fails with `ENOENT` for the hundreds that hold no `.qwen/tmp` — because a watch can appear in a sibling that had none, and only that sibling's own directory reveals it. Detecting that case without reading it would trade the immediacy guarantee for latency, which this change does not do.

**What still forces a cold scan.** An actively running watch rewrites its own state, gate-cursor, checked and fix files on its rounds, and every hit revalidates those files' stat signatures, so a poll landing after such a write misses and rescans. That is correct — the listing's content genuinely changed — and it is the one case where the cold path still runs at a poll cadence. Directory timestamps no longer participate at all, so unrelated scratch in a sibling's `.qwen/tmp` cannot reintroduce it.

## Constraints and Risks

- **Coarse filesystem timestamp granularity**: Same-millisecond, same-inode, same-byte-length in-place edits rely on the TTL ceiling. Section 3 set it to 10 s (matching `git-branches-cache.ts` and `session-list-etag.ts`); Section 4 widens it to 300 s to cover the 60 s poll cadence, so on a filesystem with coarse timestamps such an edit can stay invisible for up to 5 minutes instead of 10 seconds. Filesystems with nanosecond timestamps (ext4, XFS, Btrfs, APFS) are unaffected in practice, and every other change class is still caught by signature validation on the very next poll.
- **Unlisted `git worktree move`**: Modifying `.git/worktrees/<name>/gitdir` without changing `.git/worktrees` directory mtime leaves the membership signature unchanged — measured: the admin directory's `ino:size:mtimeMs:ctimeMs` is byte-identical before and after `git worktree move`. Section 4 closes the shapes where the moved worktree had a `.qwen/tmp`, whether it held watches (the name set shrinks) or only scratch (present-empty becomes absent). The remaining shape is a moved worktree that never had a `.qwen/tmp` at all: absent stays absent, so a watch started at the new path stays invisible for up to one ceiling. The directory-signature version had the same blindness for that shape; what changed is that a 10 s ceiling below every poll cadence made it unobservable in practice, while a 300 s ceiling with real hits does not.
- **Vouching is not re-run on a hit**: a sibling whose `.git` pointer is rewritten to another repository after the snapshot was stored keeps being listed until the ceiling, because neither the membership signature, the watch-state names, nor the watch file signatures move. This is pre-existing — the directory-signature version did not re-vouch on a hit either — and the wider ceiling makes it reachable in steady state rather than only inside a 10 s window.
- **A sibling that cannot be stat'ed at all refuses every store**: a worktree under another user's private home, an unsearchable ancestor, or an NFS mount returning `ESTALE` makes both `readdir` and `stat` fail, so the scan is unobservable and never cached — measured, one `git` spawn per poll indefinitely. The listing stays correct; only the caching benefit is lost. This is pre-existing and unchanged: the directory-signature version's `statSigAsync` threw on the same paths and refused the same way. It is a coverage gap of the cache on multi-user clones, not a regression, and it is deliberately left fail-closed rather than collapsed into "no names", because the existing unobservable-directory arm pins that refusal.
- **Git-layer failures are invisible to hit validation**: a hit runs no git command, so a change that makes git itself refuse the repository — `chown` on `.git` triggering dubious-ownership, a removed or broken git binary — leaves every recorded signature unchanged and keeps serving the cached listing until the ceiling, while a cold scan would answer `available: false`. Pre-existing class, bounded by the ceiling; the 300 s ceiling widens it from 10 s.
- **TS file-size ratchet**: `packages/acp-bridge/src/session-control-plane.ts` is pinned at 18,364 lines; keeping the stats cache implementation in `packages/acp-bridge/src/session-stats-cache.ts` keeps control-plane growth minimal (+21 net lines, 18,307 / 18,364).

## Validation Plan and Acceptance Criteria

1. **Unit tests**:
   - `packages/acp-bridge/src/session-stats-cache.test.ts` (unit + real `createAcpSessionBridge` integration coverage): TTL hit/expiry, stuck-child error surfacing after 2 s TTL, single-flight coalescing, error non-caching, generation invalidation on prompt/side-request/rewind completion (no stale join), dead/dying session immediate `SessionNotFoundError`.
   - `packages/cli/src/serve/routes/workspace-git-ignored.test.ts`: cache hit avoiding `execFile`, partial-batch hit/miss, immediate invalidation on root `.gitignore`, nested `.gitignore`, `git add -f` (`<gitDir>/index`), `.git/info/exclude`, `.git/info/sparse-checkout`, `core.excludesFile`, `[include]` config target, worktree `config.worktree`, env `HOME` isolation, non-caching of aborted/truncated queries, TTL expiry.
   - `packages/cli/src/serve/routes/autofix-pr-watches.test.ts` + `packages/cli/src/commands/autofix-pr/status.test.ts`: `runStatusAsync` parity with `runStatus` (including FIFO/symlink rejection and unreadable entries), zero `fs.*Sync` usage in daemon scan path, sequential cache hits with zero extra `git worktree list` / `vouchedScanRootsAsync`, immediate invalidation on new/edited/deleted watch files, `git worktree add/remove`, `worktreePath` creation/removal, dynamic `now`/`checkedRecently`/`fix.fresh` updates on cache hit, TTL expiry, and generation-closure rejection on cache hit. Section 4 adds: unrelated sibling `.qwen/tmp` scratch writes leave the cache intact while a watch state file appearing in or disappearing from that same directory invalidates immediately; a sibling whose `.qwen/tmp` can be stat'ed but not listed still allows caching; a sibling selected for reading that becomes unlistable or disappears mid-read refuses the cache and is listed on the next poll; a `git worktree move` of a scratch-holding sibling invalidates and the watch started at the new path is listed; a sibling holding only a state-file name the reader filters out still allows caching; and each Web Shell cadence (15 s and 60 s) is replayed at fixed spacing across a whole ceiling window with exactly one cold scan, then expires at the absolute ceiling rather than a hit-refreshed one.
2. **Static gates**:
   - `npm run build && npm run typecheck`
   - `node scripts/check-serve-boundary.mjs`
   - `node scripts/ts-file-size-ratchet.mjs`
   - `packages/cli/src/serve/process-env-guard.test.ts`
   - ESLint & Prettier on all touched files.
3. **Real-environment benchmark / verification**:
   - Measure cold vs warm latency and subprocess/RPC counts for `getGitIgnoredPaths` and `listAutofixPrWatches` on the real `qwen-code` repository (with live worktrees) and for `getSessionStatsStatus` under concurrent polling.

## Verified Results (Linux x64 Local Benchmark on `qwen-code`, 337 Live Worktrees)

| Surface                                               | Cold / Uncached | Warm / Cached | Speedup / Reduction | Parity / Notes                                    |
| ----------------------------------------------------- | --------------: | ------------: | ------------------: | ------------------------------------------------- |
| `getGitIgnoredPaths` (9 real repo paths)              |        50.49 ms |       2.54 ms |               19.9x | Exact parity (`4/4` ignored), 0 `git` spawns warm |
| `listAutofixPrWatches` (337 live worktrees)           |        67.31 ms |       6.48 ms |               10.4x | Exact parity (`1` watch), 0 `git` / 0 sync reads  |
| `SessionStatsCache` (20 concurrent + 20 warm callers) |     40 RPCs est |         1 RPC |               40.0x | 20 warm hits total `0.05 ms`                      |

## Verified Results for Section 4 (`#19754`, Linux x64, Same Shared Clone, 357 Live Worktrees)

Measured against the built route module on the real shared clone: a `PATH` shim counts actual `git` spawns (no module mocks), and each poll cadence is simulated by advancing `Date.now` between calls, so twelve polls of a 60 s cadence are measured without waiting twelve minutes. Both arms were built in the same worktree at `origin/main` `70bd0f9087c` and measured back to back, the baseline arm by temporarily restoring the pre-change route source. The clone is shared with other active sessions, so absolute latency moves with load; hit rate and spawn counts are deterministic and are the load-bearing evidence.

| Arm    | Cadence |  Hit rate | `git` spawns / 12 polls |      avg |      p50 |       p95 |
| ------ | ------: | --------: | ----------------------: | -------: | -------: | --------: |
| Before |    15 s |        0% |                      12 | 55.48 ms | 55.05 ms |  65.05 ms |
| After  |    15 s |  **100%** |                   **0** | 10.08 ms |  9.84 ms |  13.72 ms |
| Before |    60 s |        0% |                      12 | 52.06 ms | 51.75 ms |  55.86 ms |
| After  |    60 s | **83.3%** |                   **2** | 35.71 ms | 14.64 ms | 178.29 ms |

- A repeat of the after arm under lighter load measured 15 s avg 8.91 ms / p50 7.61 ms and 60 s avg 16.10 ms / p50 7.58 ms, with the same 100% / 83.3% hit rates and 0 / 2 spawns. The 60 s p95 is the one poll per TTL ceiling that still pays a cold scan; under load that single scan can exceed the before arm's p95, which is the honest cost of keeping a hard ceiling rather than a sliding window.
- Churn immunity, measured by writing one unrelated file into a sibling worktree's `.qwen/tmp` between two polls: before, the next poll spawned `git` and rescanned (64.44 ms); after, it stayed a cache hit with 0 spawns (6.66 ms).
- Parity: every arm returned the same single watch and `available: true`; the 39 tests in `autofix-pr-watches.test.ts` and the 25 in `commands/autofix-pr/status.test.ts` pass on the merged tree, including all pre-existing invalidation, TOCTOU, unobservable-directory, and generation-closure arms.
- Mutation witnesses, each reverted and the suite re-run green: dropping the `STATE_FILE_RE` filter from `observeTmpWatchNames` fails the churn arm (`parseWorktreePaths` called 2 times, expected 1); restoring `AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 10_000` and trimming the ceiling to `90_000` each fail both cadence arms on the stated relation (`expected 10000 to be greater than or equal to 300000` and `expected 90000 to be greater than or equal to 300000`); refreshing `expiresAt` on a hit (a sliding window) fails both cadence arms at the absolute expiry step (`parseWorktreePaths` called 1 time, expected 2); treating a stat-able but unlistable sibling as unobservable fails the unlistable-sibling arm (`parseWorktreePaths` called 2 times, expected 1); dropping the uncacheable mark for a selected root that could not be listed fails both mid-read arms (`expected [ 7 ] to deeply equal [ 7, 42 ]`), which the pre-change directory-signature code passed because `chmod` moves `ctime`; collapsing `TMP_DIR_ABSENT` back into the empty string fails the `git worktree move` arm the same way; and keying the refusal on "contributed no signature" instead of on the list failure fails the filtered-name arm (`parseWorktreePaths` called 2 times, expected 1), which is the regression that keying was chosen to avoid.
