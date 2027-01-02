# Daemon 0.30.0 Performance Optimization (Slice E): Watches Validation, Git Caches, Live-State Batching, and Generation Abort Logging

[English](2026-12-14-daemon-0300-poll-git-watches-trim.md) | [简体中文](2026-12-14-daemon-0300-poll-git-watches-trim.zh-CN.md)

Status: Implemented and merged in [#20495](https://github.com/QwenLM/qwen-code/pull/20495) (`ef1ea8aed4ac`).
Date: 2026-12-14
Baseline: `d5c5d3df46279bb0c850eea74b6e5ce154845d1e`

## Problem Statement

A 7.24-hour production profile of the 0.30.0 `qwen serve` daemon serving 23 workspaces and hundreds of linked git worktrees identified four orthogonal sources of unnecessary latency, subprocess churn, duplicate HTTP requests, and log noise:

1. **`POST /autofix-pr/watches` multi-worktree validation fan-out**: 340 calls, `106.3s` total, `312ms` avg, `1,102ms` p95, `4,706ms` max. Although `cloneWatchesCache` caches scan snapshots for `300s`, every cache hit re-runs `readdir(<worktree>/.qwen/tmp)` across every worktree of the clone (over 400 worktrees on `qwen-code`), scanning thousands of unrelated scratch filenames. On cache misses, `vouchedScanRootsAsync` vouches every worktree (`lstat` + read `.git` + `realpath` × 2) even when only a handful contain watch files, and concurrent callers do not coalesce cache validation or `git worktree list`.
2. **Short TTLs and serial ref listing in workspace git routes**:
   - `GET /workspaces/:workspace/git` (90 calls, `421ms` avg, `428ms` p50, `2,734ms` max): linked worktrees expire `worktreeStatusCache` after `WORKTREE_GIT_CACHE_TTL_MS = 2_000` with no git metadata fingerprint validation or write-route invalidation, so nearly every poll cold-spawns `git status`.
   - `POST /workspaces/:workspace/git/check-ignore` (107 calls, `385ms` avg, `1,640ms` p95, `3,246ms` max): `git-ignored.ts` already verifies full repo, config-graph, index, `HEAD`, and ancestor `.gitignore` fingerprints on every hit, yet expires cached verdicts after only `GIT_IGNORED_CACHE_TTL_MS = 10_000` and lacks single-flight coalescing across concurrent misses.
   - `GET /workspaces/:workspace/git/branches` (4 calls, `3,042ms` avg): `git-branches-cache.ts` already verifies full ref/HEAD/config fingerprints and is invalidated on every git write route, yet expires after `GIT_BRANCHES_CACHE_TTL_MS = 10_000`. Cold misses run a single serial `git for-each-ref` across `refs/heads/`, `refs/remotes/`, and `refs/tags/` (15,000+ refs on `qwen-code`) while evaluating upstream/push tracking fields on every remote ref and tag (~2.6s).
3. **Same-millisecond duplicate `POST /sessions/live-state` requests**: 7,300 calls over 7.24h (highest call volume of any route), firing two requests back-to-back on every 5-second poll cycle. Both `POST /sessions/live-state` (`MAX_BATCH_WORKSPACES = 20`) and Web Shell's `workspace-session-live-state.ts` (`SESSION_LIVE_STATE_BATCH_MAX_WORKSPACES = 20`) cap a batch at 20 workspaces, so a 23-workspace daemon unconditionally splits every tick into two synchronous POSTs (20 + 3).
4. **Expected `generation/start` cancellation WARN stack dumps**: 38 multi-line `[WARN]` dumps in `daemon.log` (top WARN source). When `qwen/control/session/generation/cancel` (or `workspace/generation/cancel`) aborts an in-flight `generation/start`, `acpAgent.ts` lets `AbortError` escape `extMethod`. `@agentclientprotocol/sdk`'s `Connection.#processMessage` catches the rejection and writes `console.error("Error handling request", message, response.error)` to child stderr, which `spawnChannel.ts` forwards as `[WARN]` lines into `daemon.log`.

## Goals

- Cut steady-state multi-worktree `POST /autofix-pr/watches` hit latency well below `30ms` while preserving immediate watch create/edit/delete visibility, unrelated `.qwen/tmp` scratch immunity, and cross-clone safety invariants.
- Reduce redundant `git` subprocess spawns across `GET /workspaces/:workspace/git`, `POST /workspaces/:workspace/git/check-ignore`, and `GET /workspaces/:workspace/git/branches`, and cut cold `fetchGitBranches` wall-clock latency by ~50%+ without changing its response shape.
- Halve `POST /sessions/live-state` request count on >20-workspace daemons (2 → 1 request per cycle for up to 100 workspaces) while remaining backward-compatible with older daemons capped at 20.
- Eliminate multi-line `[WARN]` dumps for client-cancelled `session/generation/start` and `workspace/generation/start` requests by logging expected cancellations at `DEBUG`, while preserving error propagation and warning logs for timeouts and real failures.

## Scope and Orthogonal Boundaries

In scope (Slice E):

- `packages/cli/src/serve/routes/autofix-pr-watches.ts` and `packages/cli/src/commands/autofix-pr/state.ts`
- `packages/cli/src/serve/routes/workspace-git.ts`, new `packages/cli/src/serve/routes/worktree-git-cache.ts`, `packages/cli/src/serve/routes/workspace-git-branches.ts`, `packages/cli/src/serve/server/git-ignored.ts`, `packages/cli/src/serve/routes/git-branches-cache.ts`, and `packages/core/src/utils/git-branches.ts`
- `packages/cli/src/serve/workspace-route-runtime.ts`, `packages/cli/src/serve/routes/session.ts` (`POST /sessions/live-state` schema only), `packages/cli/src/serve/routes/capabilities.ts`, `packages/cli/src/serve/types.ts`, `packages/sdk-typescript/src/daemon/capabilities-types.ts`, `packages/web-shell/client/session-catalog/workspace-session-live-state.ts`, `packages/web-shell/client/session-catalog/use-app-workspace-live-state.ts`, `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx`, and `packages/web-shell/client/components/SessionOverviewPanel.tsx`
- `packages/cli/src/acp-integration/acpAgent.ts`, new `packages/cli/src/acp-integration/generation-cancel.ts`, and `packages/acp-bridge/src/session-control-plane.ts`

Strictly out of scope (owned by sibling slices):

- Slice A: `session-list*`, `session-catalog.ts`, `acp-bridge` live timestamps, Web Shell sidebar `/sessions/catalog` consolidation.
- Slice B: `packages/core/vendor/session-scan/`.
- Slice C: `session-restart-recovery*`, `turns/:turnId/hooks`.
- Slice D: `acpAgent.ts` `newSession` / hibernation.

## Proposed Solution

### 1. `POST /autofix-pr/watches` Multi-Worktree Validation Optimization

1. **`stat`-first `.qwen/tmp` validation with a racy-mtime guard (`RACY_TMP_DIR_WINDOW_MS = 2_000`)**:
   - Capture `stat(tmpPath)` **before** `readdir(tmpPath)` during scans so the stored directory signature (`ino:size:mtimeMs:ctimeMs`) and `dirLatestMs = mtimeMs` cannot mask a concurrent mid-scan write.
   - On cache hits, `stat(tmpPath)` runs first:
     - Absent directory (`ENOENT`/`ENOTDIR`) or regular file matching `TMP_DIR_ABSENT` succeeds in one `stat` with zero `readdir`.
     - Existing directory whose signature is unchanged **and** outside the 2-second racy-mtime window (`observedAtMs - dirLatestMs >= 2_000`) succeeds in one `stat` with zero `readdir`, zero `getdents`, and zero filename regex allocations. The signature-equality and age-guard terms are each pinned by their own committed test.
     - Changed signature or fresh directory within the racy window falls back to `observeTmpWatchNames(tmpPath)`: unchanged watch names (unrelated scratch churn) update `dirSig`/`dirLatestMs`/`observedAtMs` in place and keep the cache hit; changed watch names invalidate immediately.
2. **Per-`commonDir` single-flight coalescing**:
   - Coalesce concurrent cache validations (`inFlightCloneValidations`, keyed per cached entry via `WeakMap`) alongside existing cold-scan coalescing (`inFlightCloneScans`) and batch clone-group deduplication.
   - Each caller keeps its own workspace generation assertion, worktree containment check (`isPathWithinOrEqual`), and fresh time-refreshed view computation.
3. **Watch-only worktree vouching on cold scans**:
   - Add an optional `onlyRoots?: ReadonlySet<string>` filter to `vouchedScanRootsAsync` in `packages/cli/src/commands/autofix-pr/state.ts`.
   - `filterNonNestedRoots` still runs across the full `worktrees` list (pure in-memory path check) so nested-worktree forgery defenses remain identical; filesystem vouching (`lstat`/`readFile`/`realpath`) then runs only for the primary worktree and siblings with discovered watch files.
4. **Live-verified negative memoization for confirmed non-git workspaces**:
   - When `resolveGitCommonDirAsync` cleanly traverses the ancestor chain up to `/` (or mount boundary without `GIT_DISCOVERY_ACROSS_FILESYSTEM`) finding zero `.git` entries and zero bare repos (`definitelyNotRepo: true`), and the first `cloneWorktreesOf` probe agrees (`[]`), record `realCwd` in a bounded LRU (`nonGitWorkspaceCache`, 128 entries, 300s TTL).
   - Subsequent polls still run `resolveGitCommonDirAsync` live; only when it again confirms `definitelyNotRepo: true` do they skip `git worktree list`, so `git init` in any workspace or ancestor takes effect immediately with zero staleness.

### 2. Workspace Git, Check-Ignore, and Branches Cache Optimization

1. **Linked-worktree Git status cache (`worktree-git-cache.ts` + `workspace-git.ts`)**:
   - Raise `WORKTREE_GIT_CACHE_TTL_MS` from `2_000` to `10_000` and introduce `WORKTREE_SUPPORT_CACHE_TTL_MS = 30_000` for `isBranchWorktreeCreationSupported`.
   - Extract `packages/cli/src/serve/routes/worktree-git-cache.ts` to compute an async, `O_NOFOLLOW | O_NONBLOCK`, bounded git metadata fingerprint covering `<gitDir>/HEAD`, `<gitDir>/index`, `<gitDir>/logs/HEAD`, `<commonDir>/packed-refs`, `<commonDir>/refs/stash`, `<commonDir>/config`, `<gitDir>/config.worktree`, `<commonDir>/info/exclude`, `<commonDir>/reftable/tables.list`, `<gitDir>/reftable/tables.list`, the current branch ref, its upstream remote-tracking ref (resolved from `branch.<name>.remote/merge` in the git config), and in-progress operation markers (`MERGE_HEAD`, `REBASE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_LOG`).
   - The derived upstream ref path is memoized per `(commonDir, gitDir, headRef)` keyed by the two config files' `statSigAsync` signatures, so warm hits do not re-read or re-parse git config; only the upstream ref stat stays in the per-poll stat set. Config parsing follows Git on case-insensitive section names with case-sensitive subsections, legacy `[branch.x]`, first `branch.<name>.merge` wins, unquoted inline comment stripping, `remote = .` local upstreams, and per-worktree `config.worktree`.
   - Capture the fingerprint **before** calling `getGitWorkingTreeStatus(gitCwd)` so mid-flight git mutations cannot poison the cache. Any metadata fingerprint mismatch (including a background fetch advancing the upstream remote-tracking ref) invalidates immediately within the 10s TTL window; `wait=1` always bypasses cache.
   - Expose `invalidateWorktreeGitCache(cwd)` and invoke it alongside `invalidateGitBranchesCache(cwd)` from git write routes in `workspace-git-branches.ts` (checkout, create branch, push, pull, commit).
2. **`git-ignored.ts` (`POST /workspaces/:ws/git/check-ignore`)**:
   - Raise `GIT_IGNORED_CACHE_TTL_MS` from `10_000` to `300_000` (5 minutes), matching `AUTOFIX_PR_WATCHES_CACHE_TTL_MS`, because every hit already validates the complete repo/config/index/`HEAD`/ancestor-`.gitignore` fingerprint.
   - Add ref-counted single-flight coalescing across concurrent identical uncached `git check-ignore` queries: shared probes abort only when all waiters abort, and aborted results are never cached.
3. **`git-branches-cache.ts` & `packages/core/src/utils/git-branches.ts` (`GET /workspaces/:ws/git/branches`)**:
   - Raise `GIT_BRANCHES_CACHE_TTL_MS` from `10_000` to `300_000` (5 minutes), backed by existing full ref/HEAD/config fingerprint validation and write-route invalidation.
   - Parallelize `fetchGitBranches` into two concurrent `git for-each-ref` invocations alongside `git reflog`:
     - `refs/heads/` with full branch + upstream/push tracking format.
     - `refs/remotes/` and `refs/tags/` with a lightweight format omitting `%(HEAD)`, `%(upstream:*)`, and `%(push:*)` (always empty for remote refs and tags in Git).
   - Produce byte-for-byte equivalent `GitBranchesResult` output while cutting cold wall-clock time on large repositories by more than half.

### 3. Single-Request `POST /sessions/live-state` Batching

1. **Dedicated live-state batch cap (`MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES = 100`)**:
   - Define `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES = 100` in `packages/cli/src/serve/workspace-route-runtime.ts`, matching `MAX_AUTOFIX_PR_WATCHES_BATCH_WORKSPACES = 100`, while leaving `MAX_BATCH_WORKSPACES = 20` unchanged for `POST /sessions/catalog` and `POST /sessions/restart-recovery`.
   - Use `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES` in `POST /sessions/live-state` (`packages/cli/src/serve/routes/session.ts`).
   - Advertise `limits.maxSessionLiveStateBatchWorkspaces` from `GET /capabilities` (`packages/cli/src/serve/routes/capabilities.ts`, `packages/cli/src/serve/types.ts`, `packages/sdk-typescript/src/daemon/capabilities-types.ts`).
   - Update `docs/developers/qwen-serve-protocol.md`, `docs/developers/daemon/13-sdk-daemon-client.md`, and contract tests accordingly.
2. **Capability-aware Web Shell chunking with safe downgrade**:
   - Add optional `maxBatchWorkspaces?: number` to `useWorkspaceSessionLiveState` and wire `capabilities?.limits?.maxSessionLiveStateBatchWorkspaces` from `WebShellSidebar.tsx`, `use-app-workspace-live-state.ts`, and `SessionOverviewPanel.tsx`. Any configured value `>= 1` is honored (`1` disables batching and uses single-workspace reads).
   - Default to `SESSION_LIVE_STATE_BATCH_MAX_WORKSPACES = 20` when the field is absent (older daemons remain 100% compatible).
   - If a chunk larger than 20 ever receives HTTP 400 `invalid_session_live_state_batch_request`, dynamically downgrade the effective batch limit to 20 and retry the split chunks without failing the poll cycle.

### 4. Expected `generation/start` Abort Log Downgrade

1. Extract `packages/cli/src/acp-integration/generation-cancel.ts` with `isExpectedGenerationAbort(controllerSignal, error)` and `CLIENT_GENERATION_CANCEL_REASON`:
   - The cancel RPC handlers abort the generation controller with the frozen `CLIENT_GENERATION_CANCEL_REASON` marker; teardown aborts (`beginManagedShutdown`/`closeSession`/`disposeSessions`) keep their original reasons without the marker.
   - Returns `true` **only** when `controllerSignal.aborted === true` with `controllerSignal.reason === CLIENT_GENERATION_CANCEL_REASON` (client/session-initiated cancel, never `AbortSignal.timeout` or teardown) **and** `error` matches `controllerSignal.reason`, `isAbortError(error)`, or an abort error in its `.cause` chain (bounded depth 4).
2. In `acpAgent.ts` (`sessionGenerationStart` and `workspaceGenerationStart`):
   - When `isExpectedGenerationAbort(controller.signal, err)` is `true`, log once via `debugLogger.debug(...)` and resolve cleanly with `{ sessionId, requestId, cancelled: true }` / `{ requestId, cancelled: true }` instead of throwing into `@agentclientprotocol/sdk`.
   - All timeouts (`controller.signal.aborted === false`) and non-abort errors continue to reject and log normally.
3. In `packages/acp-bridge/src/session-control-plane.ts`:
   - In both `startSessionGeneration` and `generateWorkspaceContent`, if an unsettled response carries `cancelled === true`, close the queue cleanly without throwing the branch's malformed-completion error (`Malformed generation completion` for session, `Malformed workspace generation completion` for workspace).

## Design Decisions and Rationale

- **Racy-mtime guard instead of blind trust window on `autofix-pr-watches`**: A blind short trust window (e.g. 2–5s) would break immediate-visibility guarantees for external CLI writes and still miss Web Shell's 15s/60s polling cadence. A `stat`-first check with a 2s racy-mtime guard achieves zero `readdir` overhead on settled worktrees while guaranteeing immediate invalidation on every write and preserving unrelated scratch-file immunity.
- **No `fs.watch` on hundreds of worktrees**: Watching `.qwen/tmp` across 400+ worktrees would consume hundreds of Linux `inotify` watches and risk exhausting the host's `fs.inotify.max_user_watches` limit.
- **Dedicated `MAX_SESSION_LIVE_STATE_BATCH_WORKSPACES` instead of raising `MAX_BATCH_WORKSPACES`**: Preserves strict orthogonality with Slice A (`POST /sessions/catalog`) and Slice C (`POST /sessions/restart-recovery`), whose disk-scanning payloads intentionally remain bounded at 20, while `POST /sessions/live-state` reads only in-memory bridge state.
- **Handling expected cancel in `acpAgent.ts` rather than parsing stderr in `spawnChannel.ts`**: `@agentclientprotocol/sdk` prints multi-line `util.inspect` dumps via `console.error`, while `spawnChannel.ts` forwards stderr line-by-line. Resolving expected cancels cleanly at the JSON-RPC handler removes the root cause without fragile multi-line text filtering or risk of suppressing real errors.

## Constraints and Risks

- **TS file-size guard**: `session.ts`, `acpAgent.ts`, and `session-control-plane.ts` sit near the diff-scoped TS file-size guard ceiling with tight headroom. New logic must live in dedicated small modules (`worktree-git-cache.ts`, `generation-cancel.ts`) and new tests in topic-split test files.
- **Unstaged file edits in linked worktrees**: Raising `WORKTREE_GIT_CACHE_TTL_MS` from 2s to 10s means purely unstaged file edits (which do not touch `.git/index` or `.git/HEAD`) may take up to 10s to reflect on unforced `GET /workspaces/:ws/git` reads; `wait=1` and git metadata changes (`add`/`commit`/`checkout`/`stash`) remain immediate.
- **Upstream derivation config coverage**: `include.path` includes and custom `remote.<name>.fetch` refspecs are not resolved when deriving the upstream ref path, so a background fetch routed through them can lag up to the same 10s TTL ceiling; the standard config shapes (quoted and legacy sections, case-variant section names, inline comments, `remote = .`, per-worktree config, first `merge` wins) are covered by tests.
- **Mixed-version daemon/Web Shell deployments**: Older daemons do not advertise `limits.maxSessionLiveStateBatchWorkspaces`, so Web Shell defaults to 20 and additionally downgrades on 400 `invalid_session_live_state_batch_request`.

## Validation Plan

1. **Unit & contract tests**:
   - New & existing tests for `autofix-pr-watches` (`stat`-first racy guard, single-flight coalescing, watch-only vouching), `worktree-git-cache`, `workspace-git`, `workspace-git-ignored`, `git-branches-cache`, `git-branches`, `workspace-session-live-state`, `capabilities`, `multi-workspace-sessions`, `rest-integration-docs-contract`, `generation-cancel`, `acpAgent`, and `session-control-plane`.
2. **Real-process interleaved A/B benchmark** (isolated `HOME` + temporary port, never touching the host's running daemon):
   - Measure baseline `d5c5d3df4627` vs optimized build on real multi-worktree git fixtures for `POST /autofix-pr/watches`, `GET /workspaces/:ws/git`, `POST /workspaces/:ws/git/check-ignore`, `GET /workspaces/:ws/git/branches`, `git` subprocess spawn counts, Web Shell 23-workspace `POST /sessions/live-state` request counts, and `generation/start` cancel WARN count.
   - Run targeted mutation witnesses to verify new assertions catch regressions.
3. **Repository gates**:
   - `npm run build && npm run typecheck`, targeted vitest suites, `scripts/tests/ts-file-size-ratchet.test.js`, `eslint`, and `prettier`.

## Acceptance Criteria

- Multi-worktree `POST /autofix-pr/watches` warm hit runs with zero `readdir` on settled `.qwen/tmp` dirs and `<30ms` latency, while preserving immediate watch invalidation and cross-clone safety.
- `GET /workspaces/:ws/git`, `POST /workspaces/:ws/git/check-ignore`, and `GET /workspaces/:ws/git/branches` reuse fingerprint-validated caches across steady polling with zero redundant `git` spawns, invalidate immediately on mutations/fingerprints, and cold `fetchGitBranches` runs `refs/heads/` and `refs/remotes/ + refs/tags/` in parallel with identical output.
- 23-workspace Web Shell polling sends 1 `POST /sessions/live-state` per cycle instead of 2 when capabilities advertise `maxSessionLiveStateBatchWorkspaces: 100`, and falls back safely to 20 on older daemons.
- Client-cancelled `session/generation/start` and `workspace/generation/start` produce 0 `[WARN]` / `console.error("Error handling request", ...)` lines while logging at `DEBUG`, whereas timeouts and real errors still reject and log as warnings/errors.
- All unit, contract, ratchet, lint, typecheck, and build gates pass.
