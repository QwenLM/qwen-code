# Worktree Stat-Dirty Index Self-Healing and On-Demand Shadow Index Cache

[English](2026-12-21-worktree-stat-dirty-stash-recovery.md) | [简体中文](2026-12-21-worktree-stat-dirty-stash-recovery.zh-CN.md)

**Status**: Proposed (P0 + P1 combined in a single PR; direct evolution of [Worktree Git Index Lock Handling and Lock-Free Dirty Capture](2026-12-14-worktree-git-index-lock-handling.md), PR `#20593`)
**Date**: 2026-12-21

## 1. Problem Statement and Root Cause Analysis

### 1.1 User-Visible Failure

When a workspace repository has stale index stat metadata (stat-dirty / content-clean), creating a worktree session via `POST /session` with `carryDirtyState: true` fails with HTTP `500` (`code: 'worktree_create_failed'`):

```text
Failed to capture the source checkout's dirty state: Error: git exited with code 1
```

Every subsequent retry deterministically hits the exact same `500` error until the user manually runs a write-capable `git status` or `git update-index --refresh` in the source checkout. In addition, the error message carries a redundant `Error: ` prefix introduced when `simple-git` wraps a plain `Error` returned by `carryApplyErrorDetection`.

### 1.2 Upstream Git Mechanism (`git stash create`)

Verified against git `2.50.1` (`builtin/stash.c`), `git stash create` executes the following sequence:

1. On entry, it calls `check_changes_tracked_files()`, which performs a pure stat comparison between working-tree files and index entries.
2. When tracked files are **stat-dirty / content-clean** — for example after a macOS volume `st_dev` change, backup/restore or metadata operation modifying `ctime`, or `touch` without content changes — `check_changes_tracked_files()` reports potential tracked modifications and enters `do_create_stash()`.
3. Inside `do_create_stash()`, git first calls `repo_refresh_and_write_index()`, re-reading and hashing the affected files and writing the refreshed stat cache back to `$GIT_INDEX_FILE`.
4. It then runs `check_changes()` against the refreshed index, finds zero actual content changes, and returns `ret = 1` with **both stdout and stderr completely empty**.

### 1.3 Triple Amplification Effect

Three individually sound mechanisms combine to turn this transient stat-cache mismatch into a persistent failure loop:

1. **Strict silent-failure detection (`carryApplyErrorDetection`)**: `carryApplyErrorDetection` treats any non-zero exit with empty output as a hard error. This is the R8-6 / R13-1 safety net preventing git builds such as git `2.39.5` (where a held `index.lock` causes `stash create` to exit `1` silently) from dropping uncommitted user changes, and it must remain intact.
2. **Throwaway temporary index copy (`prepareTemporaryIndexCopy`)**: Introduced in PR `#20593` to avoid contending on the source checkout's `.git/index.lock`, `prepareTemporaryIndexCopy()` runs `git stash create` with `GIT_INDEX_FILE=<tempIndexPath>` and deletes the temporary directory in `finally`. Git writes the refreshed stat cache only to `<tempIndexPath>`, which is immediately discarded; the source `.git/index` stays stat-dirty forever, so every retry repeats the exact same exit `1` failure.
3. **Read-only daemon status polling (`--no-optional-locks`)**: The daemon's `/workspaces/:w/git` polling calls `getGitWorkingTreeStatus()` (`packages/core/src/utils/gitDiff.ts`), which always passes `--no-optional-locks` to `git status`. Polling therefore never writes refreshed stat metadata back to the source `.git/index` either.

### 1.4 Parity Blind Spot and Large-Repo Performance Pain Point

- **Handoff blind spot**: `GitWorktreeService.createStashSnapshot()` (invoked during worktree-to-local handoff in `packages/cli/src/serve/routes/session/worktree-handoff-routes.ts`) calls `simpleGit(checkoutPath, { errors: carryApplyErrorDetection }).env(gitEnv()).stash(['create'])` directly instead of reusing `captureStashCreateSafe()`. It therefore misses both temporary-index isolation and stat-dirty recovery.
- **Large-repository latency**: In large repositories with tens of thousands of tracked files (for example `30,000–60,000` stat-dirty entries), retrying on a fresh throwaway temporary index copy without caching forces every `POST /session` call to re-read and re-hash the entire working tree from disk and throw the refreshed index away immediately afterward.

## 2. Current State

Verified against repository `HEAD` (`f31b757b6ec8a`, 2026-12-21):

- `packages/core/src/services/git-index-lock.ts` (`1,319` lines):
  - `prepareTemporaryIndexCopy()` checks `sourceLockPath` (`ENOENT`), checks `sourceIndexPath` is a regular file within `MAX_TEMP_INDEX_COPY_BYTES` (`64 MiB`), copies it to a private `fs.mkdtemp` file with `COPYFILE_EXCL`, and re-checks `sourceLockPath`.
  - `captureStashCreateSafe()` runs `captureGit.stash(['create'])` once (either on `prep.tempIndexPath` with `GIT_INDEX_FILE` + `-c core.splitIndex=false`, or directly on the source index when `prep.kind === 'fallback'`), and removes `prep.tempDir` in `finally`. It has no structured exit observation, no bounded retry, and no shadow index cache.
- `packages/core/src/services/gitWorktreeService.ts` (`6,136` lines, above the `5,000`-line hard ratchet ceiling in `scripts/ts-file-size-ratchet.mjs`):
  - `carryApplyErrorDetection` returns ``new Error(message || `git exited with code ${result.exitCode}`)``. Because this is a plain `Error` rather than a `simple-git` `GitError`, `simple-git`'s `onFatalException()` converts it via `new GitError(task, String(err))`, embedding `Error: ` into `error.message` (`Error: git exited with code 1`).
  - `captureDirtyState()` delegates to `captureStashCreateSafe()` and, when `captureError !== null`, checks `git ls-files -u` for `unmergedIndex` before calling `classifyGitIndexLockFailure()`.
  - `carryDirtyStateToWorktree()` maps `unmergedIndex` to `worktree_merge_in_progress`, `gitLock !== null` to `buildWorktreeGitLockedRefusal()`, and any other `captureError` to `Failed to capture the source checkout's dirty state: ${dirtyState.captureError}`.
  - `createStashSnapshot(checkoutPath)` bypasses `captureStashCreateSafe()` and calls `simpleGit(...).stash(['create'])` directly.
- `packages/cli/src/serve/routes/session.ts` and `packages/cli/src/serve/routes/session/worktree-handoff-routes.ts`:
  - `POST /session` handles typed worktree errors through `sendTypedWorktreeCreateError()` and falls through to HTTP `500` (`worktree_create_failed`) for untyped capture failures.
  - Worktree-to-local handoff catches errors thrown by `createStashSnapshot()` and returns HTTP `409` (`code: 'handoff_carry_failed'`).
- `packages/cli/src/serve/routes/workspace-git.ts` and `packages/core/src/utils/gitDiff.ts`:
  - `getGitWorkingTreeStatus()` runs `git --no-optional-locks status --porcelain=v1 --branch -z`.
- `packages/core/src/services/git-shadow-index-cache.ts`:
  - Does not exist yet (proposed in P1 below).

## 3. Goals and Non-Goals

### Goals

1. **Self-heal stat-dirty / content-clean captures on the same index (P0)**: Recover transparently from upstream git's silent exit-1 stat refresh inside `captureStashCreateSafe()` with a single bounded retry on the exact same `captureGit` instance (same `tempIndexPath` or same fallback source index).
2. **Preserve R8-6 / R13-1 fail-closed guarantees**: Keep rejecting persistent silent failures (such as a held `index.lock`, unwritable object store, or R8-6 / R13-1 silent-exit shim) and keep existing `worktree_merge_in_progress` and `worktree_git_locked` precedence intact.
3. **Unify snapshot entry points, clean up error formatting, and add observability (P0)**: Route `createStashSnapshot()` through `captureStashCreateSafe()`, eliminate the redundant `Error: ` prefix produced by `simple-git` wrapping, and emit structured debug telemetry for capture outcomes.
4. **Eliminate repeated full-repo hashing on large stat-dirty repos (P1)**: Add an isolated, lazy, fingerprint-validated shadow index cache (`packages/core/src/services/git-shadow-index-cache.ts`) so repeated `POST /session` and handoff calls reuse the refreshed stat cache without mutating the source `.git/index`.
5. **Respect the file-size ratchet**: Keep `gitWorktreeService.ts` within the `+30`-line hard ratchet budget by confining P0 retry/telemetry logic to `git-index-lock.ts` and P1 caching to `git-shadow-index-cache.ts`.

### Non-Goals

1. **Never mutate or lock the source `.git/index` in the background**: The daemon will not run background `git status` / `git update-index --refresh` on the source repository and will not copy temporary indices back over the source `.git/index`.
2. **No unconditional pre-refresh before `stash create`**: Healthy repositories with fresh stat caches must pay zero extra git subprocess spawns and zero cache allocation overhead.
3. **No relaxation of R8-6 / R13-1 silent-failure refusal**: Silent exit `1` is never short-circuited into a clean-tree success without a second confirming attempt on the refreshed index.
4. **No new user-facing settings or HTTP schema changes**: Cache capacity (`16` entries) is an internal bounded constant, and all existing `409` / `500` route response contracts remain unchanged.

## 4. Proposed Solution (P0 + P1 Combined Single PR)

### 4.1 P0: Same-Index Single Silent Exit-1 Self-Healing and Entry Unification

#### Structured Exit Observation and Bounded Single Retry (`packages/core/src/services/git-index-lock.ts`)

Inside `captureStashCreateSafe()`:

1. Wrap the caller-supplied `errors` callback (`SimpleGitOptions['errors']`) per attempt so the wrapper records `{ exitCode: number | null; hasOutput: boolean }`, where `hasOutput` is `true` whenever `stdOut` or `stdErr` contains any non-whitespace output.
2. Execute attempt 1 on `captureGit` (which already targets either `prep.tempIndexPath` via `GIT_INDEX_FILE` or the source index in the fallback path).
3. **If and only if** attempt 1 fails with `exitCode === 1 && !hasOutput && !hadPriorError`, retry `captureGit.stash(['create'])` **once** on the **exact same `captureGit` instance** (reusing the exact same `tempIndexPath` that git just refreshed, or the same fallback source index).
4. Never retry when `exitCode !== 1`, when `hasOutput === true`, or after attempt 2 fails.

#### Two-Way Safety Analysis

| Scenario                                                                          | Attempt 1 on `captureGit`                                                      | Attempt 2 (Same Index)                              | Outcome & Safety Property                                                                        |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Stat-dirty / content-clean (no real tracked edits)                                | Refreshes `$GIT_INDEX_FILE`, finds no diff, exits `1` with empty stdout/stderr | Reads already-refreshed index, exits `0` with `""`  | Self-heals cleanly; `stashCommit === ""`, `captureError === null`.                               |
| Real tracked edits (clean stats or mixed with stat-dirty; or transient lock gone) | Produces stash commit SHA and exits `0` (or exits `1` if transient lock race)  | Not needed (or produces stash commit SHA if locked) | Full tracked overlay captured with zero data loss.                                               |
| Genuine silent failure (R8-6 / R13-1 shim, read-only object store, held lock)     | Exits `1` with empty stdout/stderr                                             | Exits non-zero again                                | Remains fail-closed; surfaces `captureError` to `unmergedIndex` / `classifyGitIndexLockFailure`. |
| Non-silent error (`hasOutput === true`) or exit code other than `1`               | Rejects with diagnostic output or non-`1` exit code                            | Not retried                                         | Fails immediately; preserves existing `409` merge/lock classification without extra latency.     |

#### Preserving the Git Index Mtime Baseline

Git's racily-clean check compares the index file's own modification time against each entry's cached mtime; a tracked file edited in place to an equal-size content within the same second matches the cached stat fields, so git relies on the index file's timestamp second to decide that it must hash content. Copying the index to a temporary file resets the copy's mtime to "now", hiding that edit. Every temporary index copy therefore restores the mtime to the source (or refreshed) index's whole second via `fs.utimes` — on the source-to-temp copy, on shadow-cache publish, and on shadow-cache lease clones (whole-second granularity is conservative for both nanosecond- and second-precision git builds). If restoring the timestamp fails, the copy is discarded and the code falls back to the source index (or skips/evicts the cache entry) rather than handing git a shifted baseline.

#### Eliminating the Redundant `Error: ` Prefix

In `simple-git`, `errorDetectionPlugin` converts a `Buffer` return value from `SimpleGitOptions['errors']` directly into `new GitError(undefined, text)`, whereas returning a plain `Error` causes `onFatalException()` to wrap it as `new GitError(task, String(err))`, prepending `Error: ` to `GitError.message` (`Error: git exited with code 1`).

P0 eliminates this duplicate prefix inside `captureStashCreateSafe()`'s `errors` wrapper / error-extraction path (for example converting a plain `Error` returned by the caller's `errors` callback into `Buffer.from(detected.message)` so `simple-git` builds `GitError` directly, or stripping the redundant prefix when capturing `captureError`) without changing `carryApplyErrorDetection`'s exported `Error`-returning contract verified by `gitWorktreeService.test.ts`. As a result, `captureError` reports `git exited with code 1` directly and `carryDirtyStateToWorktree()` formats `Failed to capture the source checkout's dirty state: git exited with code 1` without a double `Error: ` prefix.

#### Entry-Point Unification (`GitWorktreeService.createStashSnapshot`)

Update `GitWorktreeService.createStashSnapshot(checkoutPath)` in `packages/core/src/services/gitWorktreeService.ts` to delegate to `captureStashCreateSafe(checkoutPath, carryApplyErrorDetection)`:

- When `captured.captureError !== null`, throw `new Error(captured.captureError)` so worktree-to-local handoff (`worktree-handoff-routes.ts`, returning HTTP `409` `handoff_carry_failed`) and the R13-1 integration tests retain identical throw behavior.
- Otherwise return `captured.stashCommit`.
- `createStashSnapshot()` delegates straight into `captureStashCreateSafe()`, keeping `gitWorktreeService.ts` within the `+30`-line hard ratchet budget (about `+25` net lines across all hardening rounds).

#### Structured Debug Logging

Emit structured debug log records via `createDebugLogger` in `captureStashCreateSafe()` at the points actually instrumented:

- Shadow cache hit (debug): `captureStashCreateSafe shadow cache hit: ... usedTempIndex=true fromShadowCache=true retried=false exitCode=0 durationMs=... statRefreshRecovered=false`.
- Stat-refresh recovery success (info): `captureStashCreateSafe recovered after silent exit 1: usedTempIndex=... fromShadowCache=... retried=true exitCode=0 durationMs=... statRefreshRecovered=true`.
- Retry failure (warn): `captureStashCreateSafe retry failed: stage=stash_create usedTempIndex=... fromShadowCache=... retried=true exitCode=... durationMs=... statRefreshRecovered=false`.

Ordinary first-attempt success and non-retried errors do not emit log lines; their outcome is returned to the caller as `CaptureStashCreateResult` (`stashCommit`, `captureError`, `gitLock`, `statRefreshRecovered`, `fromShadowCache`).

### 4.2 P1: On-Demand Shadow Index Cache (`packages/core/src/services/git-shadow-index-cache.ts`)

Create a standalone `kebab-case.ts` module `packages/core/src/services/git-shadow-index-cache.ts` consumed by `prepareTemporaryIndexCopy()` and `captureStashCreateSafe()` in `git-index-lock.ts`.

#### 1. Lazy Trigger (Zero Cost on Healthy Repositories)

- Shadow cache entries are written **only** when `captureStashCreateSafe()` succeeds via stat-dirty self-healing (`statRefreshRecovered === true`) while operating on a temporary index copy (`usedTempIndex === true`), the refreshed index passes the stable stat-baseline check, and the repository trusts `ctime` (see section 5 below).
- Repositories with fresh stat caches never trigger stat-dirty recovery, so the cache directory is never created and zero disk or memory entries are allocated.

#### 2. Strong Source-Index Fingerprinting (`SourceIndexFingerprint`)

Key the cache by resolved (`path.resolve`) `sourceIndexPath` and validate every hit against a 5-tuple `bigint` `lstat` fingerprint read with `fs.lstat(sourceIndexPath, { bigint: true })`:

```ts
export interface SourceIndexFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}
```

Because git updates `.git/index` by writing `.git/index.lock` and atomically replacing `.git/index` via `rename(2)`, any write-type git operation in the source repository (`git add`, `git commit`, `git checkout`, `git reset`, `git status` refreshing the index, etc.) mutates `ino`, `mtimeNs`, `ctimeNs`, and/or `size`. On the next capture, the fingerprint mismatch immediately invalidates and evicts the cached shadow file.

#### 3. Concurrency Isolation and TOCTOU Double-Checks

- A cached shadow file is **never** passed directly as `GIT_INDEX_FILE` to a git subprocess, preventing concurrent `POST /session` calls from contending on the shadow file.
- **On cache hit**:
  1. Verify `sourceLockPath` is absent (`ENOENT`) and capture the pre-clone `SourceIndexFingerprint` of `sourceIndexPath`.
  2. Look up the cache entry for `sourceIndexPath` and verify exact equality across all five `bigint` fingerprint fields (`dev`, `ino`, `size`, `mtimeNs`, `ctimeNs`).
  3. Clone the cached shadow file into the call's private `tempIndexPath` inside `fs.mkdtemp`, prioritizing `COPYFILE_FICLONE` (combined with `COPYFILE_EXCL` for exclusive creation, falling back to plain `COPYFILE_EXCL` byte copy when reflink is unsupported by the filesystem or OS).
  4. **Post-clone double-check**: verify `sourceLockPath` is still absent (`ENOENT`) and re-read `SourceIndexFingerprint` on `sourceIndexPath`.
     - If `sourceLockPath` now exists (or `lstat` errors with non-`ENOENT`), discard `tempDir` and return `{ kind: 'locked', lockPath: sourceLockPath }`.
     - If `sourceIndexPath`'s fingerprint changed during the clone, evict the now-stale shadow entry, remove `tempDir`, and fall back to copying the current `sourceIndexPath` (with the same pre/post lock check) so a concurrent index update is never missed.
  5. **Content digest verification**: recompute SHA-256 over the cloned temporary index and compare it with the digest recorded when the entry was published. Any mismatch (for example a bit-flipped `CE_VALID` flag or altered bytes in a parseable index that git would otherwise read as clean) evicts the entry, removes `tempDir`, and returns `{ kind: 'miss' }` so capture rebuilds from the source index instead of trusting a corrupted cache file.
  6. **Timestamp restoration**: restore the cloned file's mtime to the cached refreshed index's whole second before handing it to git (see 4.1).
- **On cache publish (after `statRefreshRecovered === true`)**:
  - Before persisting the refreshed `tempIndexPath` to the shadow cache, verify `sourceLockPath` is still absent (`ENOENT`) and `sourceIndexPath` still matches the pre-capture `SourceIndexFingerprint`. If either changed during `git stash create`, skip caching so an already-superseded snapshot is never stored.
  - Record the refreshed index's SHA-256 digest and mtime second in the cache entry, and preserve the mtime on the stored copy.

#### 4. Atomic Replacement, Bounded LRU, Process Cleanup, and Fail-Open Policy

- **Atomic replacement**: Publish a refreshed shadow index under a freshly generated unique filename inside the process-private cache directory (using `COPYFILE_FICLONE` with `COPYFILE_EXCL` fallback), storing its SHA-256 digest and refreshed mtime second, update the in-memory map entry to point to the new path and fingerprint, and unlink the superseded shadow file afterward. Concurrent readers that already opened or cloned the previous file are never exposed to partial writes or truncation.
- **Bounded LRU eviction**: Maintain an LRU cap defaulting to `16` entries (`DEFAULT_SHADOW_INDEX_CACHE_MAX_ENTRIES = 16`). Accessing a hit refreshes recency; inserting past the cap evicts the least-recently-used entry and unlinks its backing shadow file best-effort.
- **Process exit cleanup**: Register a best-effort synchronous cleanup hook on process exit to remove the process-owned shadow cache directory under `os.tmpdir()`, preventing orphaned temp files across daemon restarts.
- **Fail-open everywhere**: Every cache lookup, clone, publish, eviction, and cleanup step catches filesystem errors (including digest mismatches and mtime-restore failures) and degrades transparently to the standard `prepareTemporaryIndexCopy()` copy from `sourceIndexPath`. A cache I/O failure can only cost latency, never correctness or availability.
- **Bounded retry budget on cached paths**: Cache corruption (including digest mismatches detected during lease before git runs) invalidates the entry and falls back to a fresh source copy. For git-level failures on a warm-cache lease, the same bounded single retry applies: a silent exit `1` retries once on the refreshed leased copy, and a successful retry re-publishes the refreshed index when it passes the stable-baseline check. There is no recursive fallback pass, so persistent silent exit `1` spends at most two `stash create` invocations on both cold and warm-cache paths.
- **Follow-up read-only status uses the refreshed lease**: The post-capture `git --no-optional-locks status --porcelain -z` call used to detect file→directory removals runs inside `withRefreshedShadowIndex()`, which leases the cached refreshed shadow index for the command and deletes the temporary directory afterwards. This covers both `captureDirtyState()` during worktree creation and `removeDeletedToDirectoryFiles()` during worktree-to-local handoff, so cache hits do not re-read stale-stat files against the source index on either path.

#### 5. Stable Stat Baseline and Policy Gates

- **Stable baseline required on publish**: Before caching, `analyzeIndexStatBaseline()` scans the refreshed index entries (v2/v3/v4, SHA-1 or SHA-256 `objectFormat`, requiring NUL-terminated paths, bounded aligned offsets, exact extension/trailer boundaries, and a valid index checksum, while rejecting split-index `link` extensions and malformed buffers). The snapshot is cached only when every entry's `ctime` second and `mtime` second is strictly older than both the capture scan's start second (recorded before the first `stash create`) and the refreshed index's write second. The scan-start check prevents caching a refresh that began in an entry's second, paused (for example on a slow clean filter), and wrote the index in the next second after a same-second equal-size overwrite. Entries still inside the scan or refresh second (for example just `touch`ed or `cp -p`ed) or carrying future mtimes stay uncached; the next capture after that second passes re-validates from the source index once, producing a snapshot whose timestamps are strictly newer than those entries and is then cached. Subsequent leases therefore restore a non-racy timestamp and git performs zero content re-reads (clean-filter invocations drop to zero), while same-second edit protection stays intact until the window closes.
- **Any explicitly configured `core.trustctime` value outside Git's canonical true spellings (for example `false`, `00`, `0x0`, or empty) or `core.checkStat=minimal` bypasses the cache**: `resolveShadowCachePolicy()` reads `core.trustctime`, `core.checkStat`, and `extensions.objectFormat` via one `git config -z --includes --get-regexp` invocation (conservatively bypassing the cache on query failure). `core.trustctime` enables caching only when its effective value is one of Git's canonical true spellings (`true`, `yes`, `on`, `1`); every other present spelling, including numeric zero forms Git parses as false, conservatively bypasses. When ctime is not trusted or full stat checking is disabled, existing entries are evicted and neither lease nor store runs, so equal-length old-mtime `cp -p` overwrites cannot be judged clean from a cached stat baseline.
- **Handoff deletion probe uses the refreshed lease**: `GitWorktreeService.removeDeletedToDirectoryFiles()` wraps its `git --no-optional-locks status --porcelain -z` deletion probe in `withRefreshedShadowIndex()` using the source worktree's layout index path, matching `captureDirtyState()`.

#### 6. End-to-End Capture Flow

```text
captureStashCreateSafe(cwd, errors, options)
  ├── Check sourceLockPath (ENOENT) + lstat(sourceIndexPath, { bigint: true }) -> fingerprint
  ├── Cached entry exists && (core.trustctime false || core.checkStat=minimal)?
  │     └── Yes: evict entry, skip cache
  ├── Shadow cache hit (fingerprint matches)?
  │     ├── Yes: clone shadow -> tempIndexPath (COPYFILE_FICLONE, fallback COPYFILE_EXCL)
  │     │        restore mtime baseline (whole second) + re-check sourceLockPath & fingerprint
  │     │        verify SHA-256 digest matches published entry (mismatch -> evict + miss)
  │     └── No:  copy sourceIndexPath -> tempIndexPath (COPYFILE_EXCL)
  │              restore source-index mtime baseline (whole second) + re-check sourceLockPath
  ├── Run attempt 1: captureGit.stash(['create']) [observing { exitCode, hasOutput }]
  │     ├── Success -> return stashCommit
  │     ├── Failure with exitCode === 1 && !hasOutput && !hadPriorError:
  │     │     └── Run attempt 2 on SAME captureGit (same tempIndexPath / fallback)
  │     │           ├── Success (statRefreshRecovered = true):
  │     │           │     ├── If usedTempIndex && trustctime && sourceLock absent && fingerprint unchanged
  │     │           │     │   && entry ctime/mtime seconds < scan start second && < refreshed index write second:
  │     │           │     │     publish tempIndexPath + SHA-256 digest + mtime second (unique file + LRU)
  │     │           │     └── return stashCommit ("" or SHA)
  │     │           └── Failure -> return captureError (fail-closed, R8-6 / R13-1 preserved)
  │     └── Other failure -> return captureError immediately (unmergedIndex / gitLock chain)
  └── finally: remove per-call tempDir + emit structured debug log

follow-up read-only status (captureDirtyState + removeDeletedToDirectoryFiles)
  └── withRefreshedShadowIndex(): trustctime gate -> lease refreshed shadow copy
        -> git --no-optional-locks status --porcelain -z -> delete leased tempDir
```

## 5. Key Constraints and Rejected Alternatives (Rationale)

Four alternative approaches were evaluated and explicitly rejected:

1. **Rejected: Running `git status` or `git update-index --refresh` in the background against the source repository**
   - Verified in upstream git source (`read-cache.c:repo_refresh_and_write_index` and `builtin/update-index.c`): both invoke `repo_hold_locked_index()` to acquire the source `.git/index.lock` **before** scanning and hashing the working tree. On large repositories, this holds `.git/index.lock` for seconds to over ten seconds, blocking the user's own git commands and triggering concurrent HTTP `409` (`worktree_git_locked`) failures.
2. **Rejected: Copying the refreshed temporary index back over the source `.git/index`**
   - Leaves an unguarded TOCTOU window between the initial copy and the write-back. Any concurrent `git add`, `git reset`, or IDE staging operation executed by the user in the source checkout during `stash create` would be silently overwritten and lost.
3. **Rejected: Unconditionally running `git update-index --refresh` before every `git stash create`**
   - Incurs an extra git subprocess spawn on every healthy repository whose stat cache is already fresh, adding unnecessary latency to the common path.
4. **Rejected: Relaxing the R8-6 / R13-1 silent-failure refusal policy (`carryApplyErrorDetection`)**
   - Treating an empty-output exit `1` directly as a clean tree (`""`) would re-open the R8-6 and R13-1 data-loss regressions (such as git `2.39.5` exiting `1` silently under a held `index.lock`), silently dropping uncommitted tracked changes during worktree creation or handoff.

## 6. Operational Constraints and Risks

- **File-size ratchet (`scripts/ts-file-size-ratchet.mjs`)**: `packages/core/src/services/gitWorktreeService.ts` is `6,136` lines at `f31b757b6ec8a`, exceeding `HARD_LIMIT_LINES = 5000` (`HARD_MAX_NET_GROWTH = 30`). Placing P0 retry/telemetry inside `git-index-lock.ts`, P1 caching inside `git-shadow-index-cache.ts`, and follow-up status leasing behind `withRefreshedShadowIndex()` keeps `gitWorktreeService.ts` net growth within the `+30` hard limit (~25 lines after all hardening rounds).
- **Large index size cap (`MAX_TEMP_INDEX_COPY_BYTES = 64 MiB`)**: Repositories whose `.git/index` exceeds `64 MiB` continue falling back to direct source-index capture (`usedTempIndex === false`). P0's same-index single retry still heals them transparently, while P1's shadow cache activates only when `usedTempIndex === true`.
- **Cross-platform filesystem semantics**: `COPYFILE_FICLONE` yields copy-on-write clones on APFS, btrfs, and XFS (with reflink) and falls back cleanly to `COPYFILE_EXCL` byte copies on filesystems or platforms without reflink support. Pairing `dev`, `ino`, `size`, `mtimeNs`, and `ctimeNs` (`bigint` `lstat`) handles coarse-timestamp filesystems because git atomically renames a new inode when updating `.git/index`. Whole-second mtime restoration is conservative on both nanosecond- and second-precision git builds.
- **Bounded temporary disk footprint**: At most `16` shadow files (`<= 64 MiB` each in the worst case), allocated lazily only for repositories that actually encounter stat-dirty recovery, and cleaned up on eviction and process exit.
- **Bounded retry and cache-integrity risk controls**: Cache corruption (including parseable bit-level tampering) is rejected by SHA-256 verification during lease before git executes, falling back to a fresh source copy; warm-cache git failures follow the same bounded single retry (which can re-publish a stable refreshed entry) with no recursive fallback, so persistent silent failures consume at most two `stash create` calls on both cold and warm paths.
- **Stat-baseline poisoning and racy re-read controls**: Cache publish requires every entry's ctime/mtime second to be strictly older than both the capture scan's start second (recorded before the first `stash create`) and the refreshed index's write second; a refresh that starts in an entry's second and crosses into the next second (for example paused on a slow clean filter) is therefore never cached. Only canonical true spellings of `core.trustctime` enable caching; any other present value (such as `00`) or `core.checkStat=minimal` bypasses the cache entirely. Together these prevent old-mtime `cp -p` equal-size overwrites (including those landing while a refresh is in flight) from being masked by a cached stat baseline and stop same-second entries from triggering clean-filter re-reads on each lease.
- **No external contract churn**: HTTP `409` (`worktree_git_locked`, `worktree_merge_in_progress`, `handoff_carry_failed`) and `500` (`worktree_create_failed`) payloads remain backward-compatible; only the redundant `Error: ` prefix in untyped failure messages is removed.

## 7. Bidirectional Validation Plan and Acceptance Criteria

### 7.1 Positive Test Cases (Recovery, Parity, and Cache Lifecycle)

1. **Stat-dirty / content-clean worktree creation**: Create worktrees (`createUserWorktree({ carryDirtyState: true })`) from a checkout whose tracked files have stale stat metadata (`touch` without content changes), including checkouts with untracked files and consecutive worktree creations — all succeed without modifying the source `.git/index`.
2. **Tracked edits combined with stat-dirty entries (`tracked + stat-dirty`)**: Modify a tracked file while other tracked files are stat-dirty — `captureDirtyState()` captures the real tracked edits and overlays them completely into the new worktree without loss.
3. **Worktree-to-local handoff (`createStashSnapshot`)**: Invoke `createStashSnapshot()` on a stat-dirty / content-clean checkout (returns `""`) and on a stat-dirty checkout with tracked modifications (returns a valid stash commit SHA).
4. **Fallback path recovery**: Force `prepareTemporaryIndexCopy()` into `{ kind: 'fallback' }` (e.g., index exceeding cap or copy error) on a stat-dirty checkout — P0's single retry on the fallback `captureGit` still recovers cleanly.
5. **Shadow index cache hit, invalidation, eviction, and fail-open (`git-shadow-index-cache.test.ts` + integration)**:
   - Healthy stat-fresh repo performs zero shadow cache writes (lazy trigger);
   - After first stat-dirty recovery populates the shadow cache, subsequent `captureStashCreateSafe()` hits the cache, clones via `COPYFILE_FICLONE` (with `COPYFILE_EXCL` fallback), and succeeds on attempt 1 with `retried: false`;
   - Mutating the source index (`git add`, `git commit`, `git reset`, or `git status` refreshing `.git/index`) changes `SourceIndexFingerprint` and automatically invalidates and evicts the cached shadow file;
   - Concurrent `index.lock` creation or fingerprint drift during clone aborts cleanly without returning a stale snapshot;
   - Exceeding the `16`-entry LRU limit evicts the oldest entry and unlinks its shadow file; atomic publish deletes the replaced file; simulated cache I/O failures fail open to standard temporary copy without failing capture.
6. **Same-second equal-size edit (`racily-clean` baseline)**: Editing a tracked file in place to equal-size content within the same second as the index entry remains visible to git and is captured by `createStashSnapshot()` (returns a stash SHA whose file content is the edited content) without touching the source `.git/index`.
7. **Follow-up read-only status uses the refreshed lease**: After self-heal populates the cache, `withRefreshedShadowIndex()` leases a refreshed index whose `diff-files` reports clean while the stale source index still reports the file, and deletes the leased temp directory once the callback settles.
8. **Refresh-second stability and handoff deletion probe reuse**: With 8 tracked files carrying a passthrough clean filter, a same-second touch plus refresh publishes no cache entry (`size === 0`); after crossing the second boundary the next capture re-validates once, publishes a stable entry, and subsequent `captureStashCreateSafe()` and `withRefreshedShadowIndex()` status runs invoke zero clean-filter reads. In a detached linked worktree, `removeDeletedToDirectoryFiles()` likewise completes with zero clean-filter reads while still detecting and removing a tracked file replaced by a directory.
9. **Baseline parser coverage**: `analyzeIndexStatBaseline()` handles v2/v3/v4 layouts plus SHA-1 and SHA-256 object sizes, requires NUL-terminated paths, aligned/bounded offsets, exact extension/trailer boundaries, and the matching SHA-1/SHA-256 index checksum, and returns `null` for malformed or truncated buffers or split-index `link` extensions so unsupported layouts conservatively skip caching.

### 7.2 Negative Test Cases (Fail-Closed Safety Guards and Constraints)

1. **R8-6 / R13-1 persistent silent exit-1 shim**: A git shim that exits `1` with empty stdout and stderr on every `stash create` invocation is still rejected after the single retry by both `createUserWorktree({ carryDirtyState: true })` and `createStashSnapshot()`, never misclassified as a clean tree.
2. **Held or stale `.git/index.lock`**: Continues returning `code: 'worktree_git_locked'` (HTTP `409`) across preflight probing, pre/post copy/clone double-checks, and catch-path classification.
3. **Unmerged index (in-progress merge or rebase)**: Continues taking precedence and returning `code: 'worktree_merge_in_progress'` (HTTP `409`).
4. **No duplicate `Error: ` prefix**: Untyped capture error strings surfaced by `captureStashCreateSafe()`, `carryDirtyStateToWorktree()`, and `createStashSnapshot()` contain no redundant `Error: ` wrapping (for example `Failed to capture the source checkout's dirty state: git exited with code 1`, never `: Error: git exited with code 1`).
5. **File-size ratchet gate**: `node scripts/ts-file-size-ratchet.mjs` passes with `packages/core/src/services/gitWorktreeService.ts` net growth within the `+30`-line hard limit.
6. **Tampered cached shadow index**: Flipping bits in the cached shadow index on disk (including a parseable `CE_VALID` flip that raw git reads as clean) fails SHA-256 verification during lease, evicts the entry, falls back to the source index, and still carries newer edits into the worktree (verified by checking the carried file content).
7. **Warm-cache retry budget**: With a warm cache and a persistent silent exit-1 shim, `captureStashCreateSafe()` invokes `stash create` exactly twice and returns the fail-closed error without recursive fallback.
8. **Old-mtime equal-size overwrite and trustctime policy**: Overwriting a tracked file via `cp -p` with an old mtime and equal-size edited content in the refresh second never populates the cache, and the later capture (verified via stash content and the created worktree file content) carries the edit; with `core.trustctime=false`, `core.trustctime=00`, or `core.checkStat=minimal`, cache publishing/leasing is bypassed (`size === 0`) and the overwrite is still detected; cache store rejects entry ctime/mtime seconds that are not older than the scan start, lie in the refresh second, or are in the future, as well as malformed indexes and split-index buffers.
9. **Cross-second in-flight refresh window**: While a slow passthrough clean filter pauses a refresh until the next second, overwriting a tracked file in the scan's start second with an equal-size old-mtime `cp -p` edit publishes no cache entry (`size === 0`); the next independent capture returns a stash whose file content is the edited content, and worktree creation carries the edit.

### 7.3 Acceptance Criteria

- `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, and targeted core/cli unit and integration test suites (`git-index-lock.test.ts`, `git-index-lock.integ.test.ts`, `git-index-lock.review-hardening.test.ts`, `git-index-lock.stat-dirty.integ.test.ts`, `git-index-lock.stat-dirty.review.integ.test.ts`, `git-shadow-index-cache.test.ts`, `git-shadow-index-cache.review-hardening.test.ts`, `gitWorktreeService.dirty-carry.integ.test.ts`, and affected serve route tests) pass.
- All positive and negative test cases above pass with zero regressions on R8-6, R13-1, `worktree_git_locked`, and `worktree_merge_in_progress`.
- Review-hardening regressions pass: same-second equal-size edits stay captured via the restored mtime baseline, tampered cached indices are rejected by digest verification and carry newer file content through the source fallback, warm-cache persistent silent failures are bounded to two `stash create` calls, and follow-up status commands lease the refreshed shadow index and clean up their temporary directory.
- Second-round review hardening passes: same-second refreshed entries are not cached and re-validate once after the window with zero clean-filter reads on subsequent stash/status/handoff deletion probes; `cp -p` old-mtime equal-size overwrites (same-second, `core.trustctime=false`, or `core.checkStat=minimal`) are never masked by the cache and their edited content reaches the created worktree.
- Third-round review hardening passes: a refresh paused across the second boundary after a same-second old-mtime overwrite is not cached and the next independent capture/worktree carries the edited content; `core.trustctime` values Git parses as false such as `00` bypass caching and still detect the overwrite.
- Fourth-round review hardening passes: truncated indexes ending at an entry path boundary and corrupted trailing checksums are rejected by the baseline parser, while real SHA-1 and SHA-256 v2/v3/v4 indexes remain accepted and cache hits still work.
- Real-git verification confirms consecutive `POST /session` (`carryDirtyState: true`) calls against a stat-dirty / content-clean repository succeed without locking or rewriting the source `.git/index`, with the second call hitting the shadow cache without retrying.
- Both English and Simplified Chinese design documents remain synchronized, pass Prettier formatting checks, and resolve all relative links.
