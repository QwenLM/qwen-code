# Worktree Git Index Lock Handling and Lock-Free Dirty Capture

[English](2026-12-14-worktree-git-index-lock-handling.md) | [简体中文](2026-12-14-worktree-git-index-lock-handling.zh-CN.md)

**Status**: Proposed (tracking Issue `#20546`)  
**Date**: 2026-12-14

## 1. Problem Statement

When a workspace repository contains a `.git/index.lock` file, creating a worktree session (`POST /session` with `worktree`, `POST /session/:id/worktree-handoff` to `worktree`, or `POST /session/:id/branch` with `worktree`) fails with an untyped HTTP `500` (`code: 'worktree_create_failed'`).

This causes four operational problems:

1. **Silent workspace wedge**: A stale, zero-byte `.git/index.lock` left behind by an interrupted git command causes every worktree creation request to fail indefinitely with HTTP `500`. In the field report for `#20546`, two consecutive `POST /session` attempts took `4,089 ms` and `3,204 ms` each to check out a full worktree, fail during `captureDirtyState()`, delete the worktree, and return HTTP `500`.
2. **No distinction between live and stale locks**: An active git operation holding `.git/index.lock` requires waiting and retrying, whereas an abandoned lock requires verifying no git process is running and removing the lock file. Today both produce the same untyped `500`.
3. **Host path leakage and poor UI feedback**: The current `500` echoes git's raw stderr (`Unable to create '<absolute-path>/.git/index.lock': File exists`), violating the path-redaction discipline established in `packages/cli/src/serve/routes/workspace-git-branches.ts`. In Web Shell, users only see a raw technical failure notice instead of localized, actionable guidance.
4. **Avoidable lock contention during clean-state capture**: `captureDirtyState()` runs `git stash create` directly against the source checkout's `.git/index`. On modern git builds (measured on git `2.54.0`), `git stash create` acquires `.git/index.lock` even under `--no-optional-locks`. Concurrent worktree session creations on the same dirty workspace contend for the same lock, and an interrupted daemon child process can leave behind a stale `.git/index.lock` in the user's source repository.

## 2. Current State

- `packages/core/src/services/gitWorktreeService.ts`:
  - `createUserWorktree()` first runs `git worktree add`, configures hooks and symlinks, and only afterward calls `captureDirtyState()` when `carryDirtyState === true`.
  - `captureDirtyState()` invokes `git stash create` with `carryApplyErrorDetection`. When it fails, it checks `git ls-files -u` for an unmerged index and sets `unmergedIndex`.
  - If `dirtyState.unmergedIndex` is true, `createUserWorktree()` returns `{ success: false, code: 'worktree_merge_in_progress', error }`.
  - For any other capture error, including a held or stale `.git/index.lock`, `createUserWorktree()` returns an untyped `{ success: false, error }` refusal.
- `packages/cli/src/serve/routes/session.ts`:
  - Three worktree creation routes (`POST /session`, `POST /session/:id/worktree-handoff`, and `POST /session/:id/branch`) map `invalid_worktree_root` to `400` and `worktree_merge_in_progress` to `409`, and fall through to `500` (`worktree_create_failed`) for untyped failures.
- `packages/web-shell/client/`:
  - `daemon/session/actions.ts` (`dispatchActionError`) only distinguishes `session_limit_exceeded`, `system_overloaded`, and `acp_child_capacity_exhausted`. Worktree lock failures fall through to generic `daemon.<op>.failed` notices.
  - `App.tsx` renders notice messages as toasts without localized remediation for git index locks.

## 3. Goals and Non-Goals

### Goals

1. **Prevent lock contention when no lock exists**: Run `git stash create` inside `captureDirtyState()` against a private temporary copy of the source index (`GIT_INDEX_FILE` + `-c core.splitIndex=false`) when the source repository has no `index.lock`.
2. **Fail fast when a source `index.lock` exists**: Probe the source checkout's `index.lock` before running `git worktree add` when `carryDirtyState === true`, avoiding wasted multi-second checkouts and rollbacks. Also classify lock failures in the `captureDirtyState()` catch path to handle races (TOCTOU) and silent non-zero exits (such as git `2.39.5`).
3. **Conservatively distinguish live vs. stale locks**: Classify an existing `index.lock` as `stale: true` only when conservative checks pass; classify uncertain, recent, non-empty, held, or vanished locks as `stale: false`.
4. **Return typed, redacted HTTP `409` responses**: Emit `code: 'worktree_git_locked'` with `{ error, code, stale, lockPath, ageMs? }` across all three worktree creation routes, using a repo-relative redacted `lockPath` (such as `.git/index.lock`) on the wire and keeping absolute paths in server-side logs only.
5. **Surface localized, actionable UI guidance in Web Shell**: Distinguish live lock ("wait and retry") from stale lock ("verify no git process is running, remove the lock file, and retry") across all five Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

### Non-Goals

1. **No automatic deletion of `.git/index.lock`**: The daemon must never remove the user's `.git/index.lock` automatically. Git lock files do not embed holder PIDs, and an external tool, IDE, hook, different-UID process, or network-mounted peer may hold or be writing the lock. Refusing with an actionable `409` eliminates the silent wedge without risking repository index corruption.
2. **No new user-facing configuration flags**: The staleness age threshold (`5` minutes) is an internal conservative constant, not a setting.
3. **No changes to `DaemonClient.ts` transport methods**: `DaemonHttpError` already exposes `status` and parsed JSON `body`.

## 4. Proposed Solution

### 4.1 Core Lock Inspection Module (`packages/core/src/services/git-index-lock.ts`)

Add a dedicated `kebab-case.ts` helper module so `gitWorktreeService.ts` (over the 5,000-line ratchet ceiling) stays within the net-growth budget.

#### Lock Path Resolution and Redaction

- Resolve the source checkout's index path with `git rev-parse --git-path index` (and `index.lock` as `${indexPath}.lock`, resolved against `cwd`). This supports main repositories, subdirectories, linked worktrees (`.git/worktrees/<name>/index.lock`), and submodules (`.git/modules/<name>/index.lock`), and does not rely on `--path-format=absolute` (git `< 2.31`).
- Also parse git error messages for `Unable to create '<path>': File exists` when `<path>` ends with `index.lock` (POSIX `/` or Windows `\`) so transient lock races that clear before `lstat` still classify cleanly.
- Compute a safe client-facing `lockPath` (`formatSafeGitLockPath`):
  - Normalize separators to `/`.
  - If the path contains a `/.git/` segment (or starts with `.git/`), slice from `.git/` onward (for example `.git/index.lock` or `.git/worktrees/<name>/index.lock`).
  - Otherwise fall back to `index.lock`.
  - Never expose absolute host prefixes on HTTP responses. Preserve `absoluteLockPath` only for server-side `daemonLog`.

#### Conservative Live vs. Stale Classification

`inspectGitIndexLock()` applies five sequential gates:

| Condition                                                                                                                                                                                          | Result (`stale`) | Notes                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lock vanished (`ENOENT`) after git lock error                                                                                                                                                      | `false`          | Transient race; `ageMs: 0`.                                                                                                                                      |
| Not a regular file (symlink, directory, etc.)                                                                                                                                                      | `false`          | Never suggest removing non-regular entries.                                                                                                                      |
| `sizeBytes !== 0`                                                                                                                                                                                  | `false`          | Only 0-byte locks match the interrupted-creation signature from `#20546`.                                                                                        |
| `ageMs < 300_000` (5 minutes) or negative clock skew (`mtimeMs > now`)                                                                                                                             | `false`          | Fast path: skips `lsof`/`ps` subprocesses. Future timestamps clamp `ageMs` to `0`.                                                                               |
| Open file descriptor holder detected (`lsof -F p -- <lockPath>` exits `0` with `p<pid>`)                                                                                                           | `false`          | Definitive live holder (even non-git tools like libgit2/IDEs).                                                                                                   |
| Relevant running git process detected (`ps -eo pid=,args=` on POSIX; `tasklist /FI "IMAGENAME eq git.exe" /FO CSV /NH` on Windows)                                                                 | `false`          | Excludes long-lived non-locking daemons (`fsmonitor--daemon`, `credential-*`) and `git -C <dir>` invocations targeting a different repository outside `repoTop`. |
| Process probe unavailable or failed (cannot verify absence of live git processes)                                                                                                                  | `false`          | Fail conservative.                                                                                                                                               |
| Regular file, `0` bytes, `ageMs >= 5 min`, no open handle detected (`lsof` reports none or unavailable on Windows/minimal containers), and process probe confirms zero relevant live git processes | `true`           | Classified as stale lock.                                                                                                                                        |

#### Structured Result on `CreateWorktreeResult`

Extend `CreateWorktreeResult` in `packages/core/src/services/gitWorktreeService.ts`:

```ts
export interface WorktreeGitLockDetails {
  /** Safe repo-relative lock path for client surfacing (e.g. `.git/index.lock`). */
  lockPath: string;
  /** Absolute lock path for server-side logs only; routes must not emit it on the wire. */
  absoluteLockPath?: string;
  /** True only when conservative checks confirm an abandoned stale lock. */
  stale: boolean;
  /** Lock age in milliseconds at probe time, when available. */
  ageMs?: number;
}
```

Add `gitLock?: WorktreeGitLockDetails` to `CreateWorktreeResult`. When returning `code: 'worktree_git_locked'`, populate `gitLock` and set `error` to an actionable, path-redacted message:

- Live lock (`stale: false`):
  `Git index lock (<lockPath>) is currently held by another git operation. Wait for it to finish, then try again.`
- Stale lock (`stale: true`):
  `Git index lock (<lockPath>, <age> old) appears to be stale and is blocking worktree creation. Verify no git process is running, remove the lock file, and try again.`

### 4.2 Lock-Free Dirty Capture and Fast Fail (`packages/core/src/services/gitWorktreeService.ts`)

1. **Pre-check before `git worktree add`** (only when `options?.carryDirtyState === true`):
   - Inspect the dirty-state source checkout (`options.dirtyStateSource ?? this.sourceRepoPath`) with `probeExistingGitIndexLock()`.
   - When no `index.lock` exists, the check is a single `lstat()` (`ENOENT`) costing `< 1 ms` (reusing `rawGitDir` when `dirtyStateSource` matches `this.sourceRepoPath`).
   - When `index.lock` exists, immediately classify and return `{ success: false, code: 'worktree_git_locked', gitLock, error }` without creating and deleting a worktree checkout.
2. **Temporary `GIT_INDEX_FILE` copy during `captureDirtyState()`**:
   - When a regular source `index` file exists, its size is within `MAX_TEMP_INDEX_COPY_BYTES` (`64 MiB`), and no source `index.lock` exists:
     - Copy the source `index` to a private `fs.mkdtemp` file (`COPYFILE_EXCL`).
     - Re-check `lstat(sourceIndexLockPath)` right after copying; if a concurrent writer acquired the lock during the copy, abort capture and return the lock info instead of using a racing snapshot.
     - Run `git stash create` via `simpleGit` with `config: ['core.splitIndex=false']`, `allowConfig: ['core.splitIndex']`, `allowEnvironment: ['GIT_INDEX_FILE']`, and `.env({ ...gitEnv(), GIT_INDEX_FILE: tempIndex })`.
     - Remove the temporary directory in `finally`.
   - Passing `-c core.splitIndex=false` prevents git from writing orphan `sharedindex.*` files into the source `$GIT_DIR` when `core.splitIndex` is enabled (verified empirically on git `2.54.0`).
   - If the source index cannot be resolved (for example in unit tests mocking `simpleGit`), fall back to the existing `captureGit.stash(['create'])` path.
3. **Catch-path lock classification**:
   - If `stash create` fails and `unmergedIndex` is false, run `classifyGitIndexLockFailure(sourceRepoPath, captureError)` to catch TOCTOU races and silent non-zero lock exits.

### 4.3 Serve Route Mapping (`packages/cli/src/serve/routes/session-worktree-create-error.ts`)

Extract a shared helper `sendTypedWorktreeCreateError()` and replace the three duplicated `invalid_worktree_root` / `worktree_merge_in_progress` blocks in `packages/cli/src/serve/routes/session.ts`:

- `POST /session`
- `POST /session/:id/worktree-handoff` (includes `sessionId`)
- `POST /session/:id/branch`

Response contract for `code === 'worktree_git_locked'`:

- HTTP Status: `409 Conflict`
- JSON Body:
  ```json
  {
    "error": "Git index lock (.git/index.lock, 45h old) appears to be stale and is blocking worktree creation. Verify no git process is running, remove the lock file, and try again.",
    "code": "worktree_git_locked",
    "stale": true,
    "lockPath": ".git/index.lock",
    "ageMs": 162000000
  }
  ```
  (`sessionId` is included on `POST /session/:id/worktree-handoff`, matching `worktree_merge_in_progress` and `invalid_worktree_root`.)
- Server log (`daemonLog?.warn`): logs `route`, `workspaceCwd`, `slug`, `code`, `stale`, `lockPath: absoluteLockPath ?? lockPath`, and `ageMs`.
- Net line count in `packages/cli/src/serve/routes/session.ts` decreases.

### 4.4 Web Shell UI Surfacing

- `packages/web-shell/client/daemon/session/httpErrors.ts`: add `getWorktreeGitLockedError(error)` extracting `{ stale, lockPath, ageMs? }` from `409` `DaemonHttpError` with `code === 'worktree_git_locked'`.
- `packages/web-shell/client/daemon/session/types.ts`: add optional `gitLock` metadata to `DaemonSessionNotice`.
- `packages/web-shell/client/daemon/session/actions.ts`: in `dispatchActionError()`, apply `buildWorktreeGitLockedNoticeOverride(error)` once so `createSession`, `branchSession`, and `handoffWorktree` all emit `code: 'worktree_git_locked'`, `gitLock`, and `severity: gitLock.stale ? 'error' : 'warning'`.
- `packages/web-shell/client/daemon/session/worktree-lock-error.ts`: add `buildWorktreeGitLockedNoticeOverride(error)` and `formatWorktreeGitLockedMessage(t, gitLock)` formatting localized guidance and compact age strings (`<1m`, `Nm`, `Nh`, `Nd`).
- `packages/web-shell/client/App.tsx`: render `formatWorktreeGitLockedMessage(t, notice.gitLock)` in the notice-to-toast effect and in `reportError()`.
- Add localized keys in a dedicated interactive-only catalog (`packages/web-shell/client/daemon/session/worktree-lock-messages.ts`, stubbed out by `worktree-lock-messages.transcript-stub.ts` in `packages/web-shell/vite.lib.config.ts` so the document export renderer bundle pays zero extra bytes), spread into all five Web Shell language catalogs (`i18n.tsx`, `i18n-zh-cn.ts`, `i18n-zh-tw.ts`, `i18n-ru.ts`, `i18n-ar.ts`), and pin them in `i18n.test.ts`:
  - `daemon.worktree.gitLockedLive`
  - `daemon.worktree.gitLockedStale`
  - `daemon.worktree.gitLockedStaleWithAge`

## 5. Design Decisions and Rationale

1. **Why not auto-delete stale `.git/index.lock`?**
   Unlike internal daemon locks (`autofix-pr` state lock, `supervisor.lock`), `.git/index.lock` is shared with external user tools and carries no owner PID. Automated deletion risks corrupting an index owned by another user, container, or slow process. Conservative classification + actionable `409` removes the silent wedge while keeping repository safety absolute.
2. **Why combine temporary `GIT_INDEX_FILE` with pre-check + catch classification?**
   Pre-checking and classifying handles locks created by external tools or prior crashes. Using a temporary `GIT_INDEX_FILE` copy when no lock exists eliminates lock contention between concurrent `POST /session` calls and ensures a killed daemon child process never leaves a stale `.git/index.lock` in the user's repository.
3. **Why scope the process probe to the target repository (`-C` and POSIX process `cwd`)?**
   Empirical testing on macOS and parallel test workers showed unrelated `git` commands running in other repositories concurrently (both with `-C <other-repo>` and without `-C`). Filtering out `git` processes whose `-C <dir>` or resolved POSIX working directory (`/proc/<pid>/cwd` on Linux, `lsof -a -d cwd` on macOS) sits outside `repoTop` (as well as non-locking `fsmonitor--daemon` and `credential-*` daemons) avoids false live classifications while staying conservative whenever a living process's directory cannot be resolved, uses `--git-dir`, runs `git worktree`, or targets the same repository.
4. **Why redact `lockPath` on the HTTP wire?**
   Follows `packages/cli/src/serve/routes/workspace-git-branches.ts` so host filesystem prefixes never leak to remote browser clients, while `.git/index.lock` or `.git/worktrees/<name>/index.lock` gives users the exact path relative to the repository.

## 6. Constraints and Risks

- **File-size ratchet (`scripts/ts-file-size-ratchet.mjs`)**: `gitWorktreeService.ts`, `session.ts`, and `App.tsx` exceed the 5,000-line hard limit (`<= +30` net lines). Extracting `git-index-lock.ts`, `session-worktree-create-error.ts`, and `worktree-lock-error.ts` keeps net edits minimal or negative.
- **Static `process.env` guard (`packages/cli/src/serve/process-env-guard.test.ts`)**: New serve helpers must not read `process.env`.
- **Web Shell five-locale parity and Traditional Chinese glyph checks**: All new i18n keys must exist across all five locales without simplified-only glyphs in `zh-TW`.
- **Large repositories**: Copying `.git/index` is capped at `64 MiB` (on `qwen-code`'s ~23,000-file repository, the index is `~2–3 MiB` and copies in `~5 ms`). Larger repositories gracefully fall back to direct `stash create` while keeping pre-check and catch-path lock classification.

## 7. Validation Plan and Acceptance Criteria

### Unit and Integration Tests

1. **Core (`git-index-lock.test.ts` + `git-index-lock.integ.test.ts`)**:
   - Path parsing (POSIX, Windows, non-index lock ignored) and redaction (main repo, linked worktree, submodule, host prefix stripped).
   - Live vs. stale classification: fresh lock (`< 5m`), future mtime, non-zero byte lock, symlink, open file descriptor holder, active same-repo git process, unrelated `-C <other>` git process, `fsmonitor--daemon` ignored, unavailable probe fails conservative, vanished lock (`ENOENT`) returns `stale: false`.
   - Real git repo integration: stale `index.lock` returns `worktree_git_locked` (`stale: true`, fast fail, no leftover worktree); fresh/held `index.lock` returns `worktree_git_locked` (`stale: false`); removing lock restores success; concurrent `createUserWorktree({ carryDirtyState: true })` calls succeed without contending on `.git/index.lock`.
2. **CLI/Serve (`session-worktree-create-error.test.ts` + route tests)**:
   - `POST /session`, `POST /session/:id/worktree-handoff`, and `POST /session/:id/branch` return `409` with `{ error, code: 'worktree_git_locked', stale, lockPath, ageMs? }` (plus `sessionId` on handoff) and never leak host absolute paths.
3. **Web Shell (`httpErrors.test.ts`, `worktree-lock-error.test.ts`, `actions.worktree-lock.test.ts`, `App.worktree-lock.test.tsx`, `i18n.test.ts`)**:
   - Structured parsing, notice emission (`error` for stale, `warning` for live), localized rendering in `App`, and five-locale catalog parity.

### Local Real-Daemon E2E Verification

Run an isolated `qwen serve` instance against a temporary git repository under `.qwen/tmp/`:

1. Plant a 0-byte `.git/index.lock` backdated `> 5` minutes → `POST /session` with `worktree: {}` returns `409`, `code: 'worktree_git_locked'`, `stale: true`, redacted `lockPath: '.git/index.lock'`, `ageMs > 0`, and actionable recovery guidance.
2. Plant a fresh / open-FD-held `.git/index.lock` → `POST /session` returns `409`, `code: 'worktree_git_locked'`, `stale: false`, and wait-and-retry guidance.
3. Remove `.git/index.lock` → `POST /session` returns `200` immediately without restarting the daemon.

### Acceptance Criteria

- `npm run build`, `npm run typecheck`, `node scripts/ts-file-size-ratchet.mjs`, `process-env-guard.test.ts`, and all targeted core/cli/web-shell unit tests pass.
- No regressions in existing dirty-carry, unmerged-index (`worktree_merge_in_progress`), or custom-worktree-root tests.
- Real-daemon E2E probes verify `409` (`stale: true`), `409` (`stale: false`), and `200` recovery.
