# PR Watch Redundant Disk Writes and Non-Git Workspace Scan Cleanup

[English](2026-12-14-pr-watch-redundant-write-and-nongit-scan.md) | [简体中文](2026-12-14-pr-watch-redundant-write-and-nongit-scan.zh-CN.md)

## Status and scope

- Status: Implemented
- Date: 2026-12-14
- Scope:
  - `packages/cli/src/serve/server/session-pr-refresh.ts`
  - `packages/cli/src/serve/server/pr-watch-drain.ts`
  - `packages/cli/src/serve/routes/session-pr-watches.ts`
  - `packages/cli/src/serve/routes/session-pr-bindings.ts`
- Explicit boundary: `packages/cli/src/serve/routes/autofix-pr-watches.ts` is intentionally left untouched to avoid overlap with in-flight PR `#20495`.
- Companion CI repair: `packages/web-templates/src/export-html/build.mjs` only re-tracks the document export runtime budget to clear an inherited mainline build failure; it does not change PR watch behavior.

## Problem

A 12.78-hour production observation of the `qwen serve` v0.30.0 daemon exposed three recurring background I/O and log-noise hotspots in the PR watch subsystem:

1. **Terminal PR watch files rewritten on every listing refresh** (`packages/cli/src/serve/server/session-pr-refresh.ts`):
   - In `recordListedPrStates()`, every bound PR returned by `gh pr list --state all` triggered an unconditional `writePrWatchState()` (`open` temp file + `write` + `fsync` + `rename`), even when the file on disk already recorded the same terminal state (`merged` or `closed`) with no new transition.
   - Because `merged` and `closed` bindings accumulate over time across active sessions, 37 out of 38 already-terminal watch files in a 43-file directory were overwritten on every refresh tick, advancing only `observedAt` while `detailObservedAt` remained unchanged for days.
2. **No-op drain ticks rewriting every bound watch file** (`packages/cli/src/serve/server/pr-watch-drain.ts`):
   - In `drainOnePr()`, whenever `hasBinder` was true, the drain updated `current.lastBoundAt` to the current millisecond and unconditionally invoked `writePrWatchState()` at the end of the lock body — even when `pending` was empty and nothing was delivered, dropped, or mutated.
   - `lastBoundAt` exists solely to prevent deletion during partial scans within the 7-day `PR_WATCH_UNBOUND_AGE_MS` horizon, so rewriting every bound watch file every 5 minutes produced constant unnecessary atomic `fsync + rename` traffic.
3. **Non-Git workspaces emitting per-scan fail-open stderr warnings** (`packages/cli/src/serve/routes/session-pr-watches.ts`, `packages/cli/src/serve/routes/session-pr-bindings.ts`):
   - For non-Git workspaces (for example `~/Work`), `listAutofixPrWatches()` returns `{ v: 1, available: false, watches: [] }`.
   - `collectActivePrWatches()` treated every `available: false` result as a detection failure and returned `undefined` (fail-open), causing `scanWorkspaceBindings()` to log `[serve] PR bindings scan: watch detection unavailable in workspace ... (fail-open)` on every background scan (480 lines in 12.78 hours across three non-Git workspaces).
   - Furthermore, real repeated detection failures in a Git workspace logged unconditionally on every scan with no per-workspace transition deduplication.

## Goals and non-goals

Goals:

- Eliminate per-tick writes for already-terminal (`merged` / `closed`) PR watch files in `recordListedPrStates()` while preserving transition detection, `suppressTransitionFiles` retirement, `listedKeys` reporting, and `open` slow-view guard behavior.
- Eliminate per-tick writes in `drainOnePr()` when nothing in `pending`/`delivered` changed and `lastBoundAt` is already fresh within a bounded throttle window far below the 7-day `PR_WATCH_UNBOUND_AGE_MS` horizon.
- Distinguish provably non-Git directories from real watch detection failures in `collectActivePrWatches()` without touching `autofix-pr-watches.ts` and without caching negative non-Git verdicts across `git init`.
- Deduplicate genuine `watch detection unavailable` stderr warnings per workspace in `session-pr-bindings.ts` with automatic re-arm on recovery and bounded memory.

Non-goals:

- Modifying `packages/cli/src/serve/routes/autofix-pr-watches.ts` or caching `git worktree list` subprocess calls (handled independently by PR `#20495`).
- Changing the `PrWatchState` on-disk schema, `PR_WATCH_UNBOUND_AGE_MS` (7 days), or `pr-watch-observation.ts` slow-view guard rules.
- Skipping `recordListedPrStates()` writes for `open` PRs.

## Design

### 1. Skip redundant terminal listing writes in `session-pr-refresh.ts`

Inside `recordListedPrStates()`, `keys.add(key)` continues to run before the write loop so `listedKeys` always reflects every PR covered by the listing (keeping `closed` PRs excluded from unnecessary `gh pr view` calls in `pr-watch-observation.ts`).

Inside the per-PR lock, after reading `existing` and computing `detection`, `writePrWatchState()` is skipped if and only if **all** of the following hold:

1. `existing.kind === 'state'` (absent files must still be created; invalid files must still be logged and re-initialised).
2. `existing.state.state === state` (any state transition — `open -> closed`, `open -> merged`, `closed -> open` reopen, or missing `state` — still writes).
3. `state !== 'open'` (applies only to `merged` and `closed`).
4. `existing.state.observedAt !== undefined` (legacy state files lacking `observedAt` still write once to backfill it).
5. `(detection?.transitions.length ?? 0) === 0` and `(base.pending?.length ?? 0) <= PR_WATCH_PENDING_CAP` (guarantees no newly detected transition or cap trim is skipped).
6. `base.headSha !== undefined || !prWatch.suppressTransitionFiles?.has(stem)` (when a slim-only file without `headSha` is explicitly named for post-switch retirement in `suppressTransitionFiles`, allow the single write that retires `stem`; wildcard `PR_WATCH_SUPPRESS_ALL` does not match `has(stem)` and therefore does not force repeated writes).

#### Slow-view guard safety (`pr-watch-observation.ts`)

`pr-watch-observation.ts` rejects a stale full view when `startedAt < Date.parse(previous.observedAt)`.

- For `open` PRs, listing writes are **not** skipped, so the existing `open -> open` `observedAt` advancement contract and slow-view guard semantics remain completely unchanged.
- For `merged` and `closed` PRs, the transition into `merged` or `closed` (`existing.state.state !== state`) still writes and advances `observedAt` to the transition time `T_terminal`. Any view that started before `T_terminal` is already blocked by `T_terminal`. Once recorded as `merged` (or `closed` while covered by `listedKeys`), ordinary observation skips the PR, so repeatedly bumping `observedAt` past `T_terminal` adds no protection. For `linked` PRs that intentionally continue receiving views after closing/merging, leaving `observedAt` untouched avoids unnecessarily racing ahead of those views.

### 2. Throttle `lastBoundAt` refreshes and skip no-op writes in `pr-watch-drain.ts`

Define an exported constant:

```ts
export const PR_WATCH_LAST_BOUND_REFRESH_MS = 6 * 60 * 60 * 1000;
```

6 hours is 1/28 of `PR_WATCH_UNBOUND_AGE_MS` (7 days), leaving a 6.75-day safety margin against partial-scan expiry while eliminating per-tick writes during normal operation.

In `drainOnePr()`:

- Do not mutate `current.lastBoundAt` before inspecting `pending`.
- Determine whether `lastBoundAt` needs a refresh on its own:
  - `hasBinder === true` and (`lastBoundAt === undefined`, or `Date.parse(lastBoundAt)` is non-finite, or `Math.abs(nowMs - Date.parse(lastBoundAt)) >= PR_WATCH_LAST_BOUND_REFRESH_MS`). Using `Math.abs` avoids writes on tiny NTP backward adjustments while self-healing grossly future-skewed timestamps.
- Track actual queue/delivery mutations across the `pending` loop:
  - `pendingChanged`: true if the file stored an explicit empty `pending: []` array to normalize away, if any pending entry expired (`dropped`), if any entry completed (`outcome.done`), or if any remaining entry's `served` group list changed compared to its pre-drain value.
  - `deliveredChanged`: `current.delivered !== initialDelivered` (`recordKey()` always assigns a new sliced array, capturing both new admissions and `mark.admitted` write-only retries even when the 64-entry delivered ring is full).
- If `!pendingChanged && !deliveredChanged && !refreshLastBound`:
  - Clear any already-persisted keys from `state.inFlight` and return without calling `writePrWatchState()`.
- Otherwise (a write is genuinely required):
  - When `hasBinder` is true, also stamp `current.lastBoundAt = new Date(nowMs).toISOString()` at zero extra I/O cost.
  - Execute `writePrWatchState()` and clear `state.inFlight` on success.

### 3. Distinguish confirmed non-Git directories and deduplicate failure warnings

#### Confirmed non-Git check in `session-pr-watches.ts`

In `collectActivePrWatches(workspaceCwd)`:

1. Still call `listAutofixPrWatches(workspaceCwd)` first.
2. If `listing.unreadable` is non-empty, always return `undefined` (fail-open).
3. If `!listing.available`, check `await isConfirmedNonGitDirectory(workspaceCwd)`:
   - Resolve `realCwd = await realpath(workspaceCwd)` and verify `(await stat(realCwd)).isDirectory()`. Any failure (`ENOENT`, `EACCES`, non-directory, synthetic paths like `'/ws'`) returns `false` so the caller stays fail-open (`undefined`).
   - Walk upward from `realCwd` to the filesystem root (`parent === dir`), checking every ancestor without stopping early at mount boundaries (so an outer Git repo reachable under `GIT_DISCOVERY_ACROSS_FILESYSTEM` is never missed):
     - `lstat(join(dir, '.git'))`: must fail with `ENOENT`. Any existing file, directory, symlink (including broken symlink), or non-`ENOENT` error (such as `EACCES`) returns `false`.
     - Bare / linked-gitdir check: `lstat(join(dir, 'HEAD'))` — if `ENOENT`, this directory cannot be a Git metadata directory. Otherwise (non-`ENOENT` error returns `false`; if `HEAD` exists, check both `lstat(join(dir, 'objects'))` and `lstat(join(dir, 'commondir'))` and return `false` unless both are confirmed `ENOENT`, covering files, reftable, and linked worktree gitdirs).
   - Return `true` only when every ancestor up to the root passes cleanly.
   - No permanent negative cache is kept: each check performs a few dentry-cached `lstat` calls and immediately detects a newly created `.git` after `git init`.
4. When `isConfirmedNonGitDirectory(workspaceCwd)` returns `true`, treat the autofix listing as legitimately empty and continue into the existing `readCronTasks(workspaceCwd)` verify-pr watch inspection (so scheduled verify-pr tasks, malformed cron files, unparseable gates, and unresolvable remote hosts keep their exact existing fail-open guarantees).

#### Deduplicated stderr warning in `session-pr-bindings.ts`

In `scanWorkspaceBindings()`:

- When a workspace has no bound PR rows (`rows.size === 0`), skip `collectActivePrWatches()` entirely (there are no entries to annotate with `watching`) and clear any prior unavailable latch for `runtime.workspaceCwd`.
- Maintain a bounded module-level `Set<string>` (`MAX_WARNED_WATCH_UNAVAILABLE_WORKSPACES = 4096`) tracking workspaces currently in the `watch detection unavailable` state.
- When `watches === undefined`: emit the existing stderr warning only on transition into unavailable (`!warned.has(workspaceCwd)`), recording `workspaceCwd` in the set (evicting the oldest entry if the cap is reached).
- When `watches !== undefined`: delete `workspaceCwd` from the set so a subsequent failure re-arms and logs again.

## Verification and acceptance criteria

- Unit tests cover:
  - `session-pr-refresh.terminal-write.test.ts` (plus existing `session-pr-refresh.test.ts`): already-`merged` and already-`closed` watch files skip `writePrWatchState()` while still populating `listedKeys`; state transitions (`open -> merged`, `closed -> open`), missing `observedAt`, and explicit slim-only `suppressTransitionFiles` retirement still write while wildcard suppression does not force rewrites; `open -> open` keeps advancing `observedAt` for slow-view guard parity.
  - `pr-watch-drain.write-skip.test.ts` (plus existing `pr-watch-drain.test.ts` and `pr-watch-drain.scenario.test.ts`): empty `pending` with fresh `lastBoundAt` performs zero writes; missing, stale (`>= 6h`), or grossly future-skewed `lastBoundAt` writes; explicit empty `pending: []` normalizes once; pending delivery/drop/served-group progress/`mark.admitted` write-only retry (even when the 64-entry delivered ring is full) immediately writes; no-binder partial scan with empty `pending` performs zero writes; dormant no-op pending (`wakeDormant: false`) with fresh `lastBoundAt` performs zero writes.
  - `session-pr-watches.test.ts`: real non-Git directory returns a defined empty `Map` (still honoring cron tasks and failing open on corrupt cron or unreadable state files); `git init` in a previously non-Git directory (and nested subdirectories under it) is observed immediately; bare Git repo (`HEAD` + `objects`), linked worktree gitdir (`HEAD` + `commondir`), broken `.git` symlink, regular file, and nonexistent path remain fail-open (`undefined`).
  - `session-pr-bindings.test.ts`: empty-binding workspace skips `collectActivePrWatches()` with zero stderr; genuine watch detection failure (`undefined`) logs once across repeated scans, re-arms after recovery, and logs again on a subsequent failure.
- Full quality gates pass: `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, `process-env-guard.test.ts`, ESLint/Prettier, and focused Vitest suites.
- Local real-environment verification (isolated `HOME`, 40 terminal `merged`/`closed` watch files + non-Git workspace) measures before/after:
  - Terminal listing rewrites per tick: `40 -> 0` (mtime unchanged on all 40 terminal files).
  - No-op drain rewrites per tick: `40 -> 0`.
  - Non-Git workspace `watch detection unavailable` stderr warnings across repeated scans: `N -> 0`.
