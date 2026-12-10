# Caching and Non-Blocking Execution for High-Frequency `qwen serve` Polling Endpoints

[English](2026-12-09-serve-polling-endpoint-caching.md) | [简体中文](2026-12-09-serve-polling-endpoint-caching.zh-CN.md)

- **Status:** Landed in `main` via [#19609](https://github.com/QwenLM/qwen-code/pull/19609) (`4de99ef4384`) and its review follow-up [#19670](https://github.com/QwenLM/qwen-code/pull/19670) (`7c23b8ea28d`). The standalone-session listing slice remains deferred.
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
  - Keyed by canonical `commonDir` (LRU max 64 clones, `AUTOFIX_PR_WATCHES_CACHE_TTL_MS = 10_000`).
  - **Invalidation story**:
    - Before serving a cache hit for a request's `realCwd`, verifies:
      1. `realCwd` is contained within cached `realWorktrees` (preserving clone membership verification).
      2. `statSigAsync(join(commonDir, 'worktrees'), false)` matches (catches `git worktree add/remove/prune` immediately).
      3. `statSigAsync(join(wt, '.qwen', 'tmp'), true)` matches for every cached worktree (bounded concurrency 16; catches newly created/deleted/renamed watch files in any sibling worktree immediately, including symlinked `.qwen/tmp`).
      4. `statSigAsync` matches for every discovered watch's `statePath`, `gatePath`, `checkedPath`, `fixPath` (non-following `lstat`), and `snapshotPath`, `fixSnapshotPath`, `worktreePath` (following `stat` matching their readers).
    - Any mismatch or non-ENOENT stat error fails open to a full async scan.
    - **TOCTOU & cross-repo guard on write**: Captures `worktreesDirSig` before `cloneWorktreesOf`, `tmpDirSigs` before `readdir`, and watch-file sigs before reading each watch's files, and verifies `worktrees[0]` still resolves to the same `commonDir` before storing so concurrent mutations or `.git` swaps can never poison a clone cache entry.
    - **Dynamic time fields on hit**: Recomputes `now`, `checkedRecently`, and `fix.fresh` against the current `Date.now()` using the cached time inputs without touching disk.
    - **Generation & trust boundaries**: `listAutofixPrWatches` checks `assertGenerationOpen()` at entry, before returning on cache hit, and after `cloneWorktreesOf` and `coalesceCloneScan` on cache miss; `POST /autofix-pr/watches` enforces workspace currency and trust checks on every member before and after cache lookup.

## Constraints and Risks

- **Coarse filesystem timestamp granularity**: Same-millisecond, same-inode, same-byte-length in-place edits rely on the 10 s TTL ceiling (matching `git-branches-cache.ts` and `session-list-etag.ts`).
- **Unlisted `git worktree move`**: Modifying `.git/worktrees/<name>/gitdir` without changing `.git/worktrees` directory mtime is bounded by the 10 s TTL ceiling.
- **TS file-size ratchet**: `packages/acp-bridge/src/session-control-plane.ts` is pinned at 18,364 lines; keeping the stats cache implementation in `packages/acp-bridge/src/session-stats-cache.ts` keeps control-plane growth minimal (+21 net lines, 18,307 / 18,364).

## Validation Plan and Acceptance Criteria

1. **Unit tests**:
   - `packages/acp-bridge/src/session-stats-cache.test.ts` (unit + real `createAcpSessionBridge` integration coverage): TTL hit/expiry, stuck-child error surfacing after 2 s TTL, single-flight coalescing, error non-caching, generation invalidation on prompt/side-request/rewind completion (no stale join), dead/dying session immediate `SessionNotFoundError`.
   - `packages/cli/src/serve/routes/workspace-git-ignored.test.ts`: cache hit avoiding `execFile`, partial-batch hit/miss, immediate invalidation on root `.gitignore`, nested `.gitignore`, `git add -f` (`<gitDir>/index`), `.git/info/exclude`, `.git/info/sparse-checkout`, `core.excludesFile`, `[include]` config target, worktree `config.worktree`, env `HOME` isolation, non-caching of aborted/truncated queries, TTL expiry.
   - `packages/cli/src/serve/routes/autofix-pr-watches.test.ts` + `packages/cli/src/commands/autofix-pr/status.test.ts`: `runStatusAsync` parity with `runStatus` (including FIFO/symlink rejection and unreadable entries), zero `fs.*Sync` usage in daemon scan path, sequential cache hits with zero extra `git worktree list` / `vouchedScanRootsAsync`, immediate invalidation on new/edited/deleted watch files, `git worktree add/remove`, `worktreePath` creation/removal, dynamic `now`/`checkedRecently`/`fix.fresh` updates on cache hit, TTL expiry, and generation-closure rejection on cache hit.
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
