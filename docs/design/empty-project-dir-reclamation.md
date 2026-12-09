# Empty Project and Temp Directory Reclamation

[English](empty-project-dir-reclamation.md) | [简体中文](empty-project-dir-reclamation.zh-CN.md)

**Status:** Implemented (Issue #19600)

## Problem Statement

On actively used development machines, `<runtimeBaseDir>/projects/` (default
`~/.qwen/projects/`) grows without bound because ephemeral workspaces, test
sandboxes, and removed worktrees leave behind empty directory shells (such as
`<projectDir>/chats/` or `<projectDir>/workflows/` containing zero files).
Global enumerations such as usage history reconstruction, `/insight`, and
cross-project runtime status lookup scan every entry under `projects/`, paying
linear directory-scan overhead across thousands of dead entries.

Similarly, `<runtimeBaseDir>/tmp/` (default `~/.qwen/tmp/`) accumulates empty
64-character SHA-256 project hash directories because `cleanupOldToolResults`
deletes expired files inside `<hash>/tool-results/` and `<hash>/*.output`
without removing the empty directories left behind.

A census on the host that triggered issue #19600 (2026-12-09) showed:

- `10,461` directories under `~/.qwen/projects/`, of which `6,184` (`59.1%`)
  contained **zero files** anywhere in their subtree (`6,137` with only an
  empty `chats/` directory and `47` with only an empty `workflows/` directory).
- `663` SHA-256 hash directories under `~/.qwen/tmp/`, of which `546` (`82.4%`)
  were completely empty.

## Goals

1. Safely and deterministically reclaim empty project directory trees under
   `<runtimeBaseDir>/projects/` with zero risk of silent data loss.
2. Reclaim empty `tool-results/` and empty SHA-256 `<hash>/` directories left
   behind under `<runtimeBaseDir>/tmp/` while tracking both `bytesFreed` and
   `dirsRemoved`.
3. Run empty-project reclamation automatically in background housekeeping
   without introducing a new user setting or CLI subcommand.
4. Keep every sweep bounded in concurrency, subtree depth, node count, and
   per-pass entry count, and support clean cancellation via `AbortSignal`.

## Non-Goals and Scope Boundaries

- **No deletion of non-empty project directories:** Any project directory
  containing any file, symlink, FIFO, socket, or metadata artifact (such as
  `.jsonl` transcripts, `meta.json`, `extract-cursor.json`,
  `session-transcript-cursor-key`, `*.runtime.json`, or `workflows/*.json`) is
  never deleted. Reclaiming non-empty transcripts or metadata requires an
  explicit user command and retention policy and is out of scope here.
- **No slug reverse-parsing:** `sanitizeCwd()` is lossy and non-injective;
  cleanup never parses directory slugs to guess source workspace paths.
- **No `/tmp` prefix discrimination:** Real user workspaces can live under
  `/tmp/...`. All project directories are evaluated uniformly regardless of
  name.
- **No directory-`mtime` pruning in `usageHistoryService`:** On POSIX
  filesystems, appending to an existing `.jsonl` transcript updates the file's
  `mtime` without updating the parent `chats/` directory's `mtime`. Pruning
  non-empty project directories by directory `mtime` would silently drop
  resumed sessions from usage aggregation.

## Proposed Solution

### 1. Core Empty-Project Directory Reclaimer (`packages/core/src/services/project-dir-cleanup.ts`)

Add `Storage.getProjectsDir()` in `packages/core/src/config/storage.ts` and a
dedicated `cleanupEmptyProjectDirs(options)` helper in
`packages/core/src/services/project-dir-cleanup.ts` (exported via
`@qwen-code/qwen-code-core/services/project-dir-cleanup.js` and the core package
index).

Safety and boundedness invariants:

- **Zero-file requirement:** A top-level directory under `projectsDir` is
  reclaimable only if every entry in its entire subtree is a real directory
  (never a file, symlink, FIFO, socket, or unknown entry type).
- **Subtree `mtime` age check with hard floor:** Every directory in the empty
  subtree (both `<projectDir>` and every nested empty subdirectory) must have
  `lstat.mtimeMs < effectiveCutoffMs`. The default retention window is
  `DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000` (24 hours), and
  `effectiveCutoffMs` is always clamped to at most
  `now - MIN_EMPTY_PROJECT_DIR_AGE_MS` (`1 hour`) so newly initialized sessions
  are never touched even if a caller passes a newer cutoff.
- **Active session and workspace protection:**
  - `excludeProjectDirs` protects explicitly provided project directory paths
    (including nested paths such as `<projectsDir>/<slug>/chats`, resolved via
    both `path.resolve` and `fs.realpath` when available).
  - `excludeProjectRoots` protects both `sanitizeCwd(root)` and
    `getProjectKey(root)` (and their `realpath` variants when resolvable).
  - When `excludeLiveSessions` is enabled (default `true`), live sessions from
    `listLiveSessions()` have both their `sanitizeCwd(cwd)` and
    `getProjectKey(cwd)` directories excluded so active `fs.watch` handles and
    cached `chatsDirEnsured` state remain undisturbed.
- **Atomic bottom-up `rmdir` only:** Removal never calls `fs.unlink` or
  `fs.rm({ recursive: true })`. Empty subdirectories are removed deepest-first
  via `fs.rmdir()`, followed by `<projectDir>`. If a concurrent writer creates
  a file or subdirectory between inspection and removal, the kernel atomically
  rejects `rmdir` with `ENOTEMPTY`/`EEXIST`/`EBUSY`, stopping cleanup for that
  project with zero data loss.
- **Symlink safety:** Uses `dirent.isDirectory()` and `fs.lstat()` throughout;
  symlinks are never followed and never unlinked.
- **Bounded traversal:** Enforces `MAX_SUBTREE_DEPTH = 4`,
  `MAX_SUBTREE_DIRS = 32`, and `SWEEP_CONCURRENCY = 20`, reading entries via
  `fs.opendir()` (stopping early when optional `maxEntries` is set) and closing
  the directory handle before removing any directory so directory iteration
  never overlaps with `rmdir`. Returns
  `{ scanned, removed, skipped, errors, completed }`, where `completed` is
  `true` only when not aborted, not capped by `maxEntries`, and `errors === 0`.

### 2. Empty Hash-Directory Reclamation in `~/.qwen/tmp` (`packages/core/src/utils/toolResultCleanup.ts`)

Extend `cleanupOldToolResults(globalTempDir, maxAgeMs, options?)` to:

- Add `dirsRemoved: number` to `CleanupResult` alongside `filesDeleted`,
  `bytesFreed`, and `errors`, and log both `bytesFreed` and `dirsRemoved` when
  reclamation occurs.
- Guard invalid `maxAgeMs` (`!Number.isFinite(maxAgeMs) || maxAgeMs < 0`) by
  failing closed.
- Capture `lstat` for `<hash>/` and `<hash>/tool-results/` **before** deleting
  expired files so old directories emptied by the current sweep are eligible for
  removal even though unlinking updates their parent directory `mtime`, while
  fresh directories (`now - mtimeMs < maxAgeMs`) are never removed.
- Only attempt atomic `fs.rmdir()` on empty `tool-results/` and empty
  64-character lowercase hex SHA-256 directories (`/^[0-9a-f]{64}$/`),
  preserving non-hash directories (`clipboard`, `gh-pr-watch`,
  `session-writer-locks`, etc.) and any directory matching optional
  `options.excludeProjectTempDir`.
- Never follow symlinked `tool-results/` directories.

### 3. Background Housekeeping Integration (`packages/cli/src/services/housekeeping/scheduler.ts`)

Add `empty-projects-cleanup` to the existing serial `runHousekeeping` pipeline
in `packages/cli/src/services/housekeeping/scheduler.ts`:

- Throttled at most once per 24 hours per `projectsDir` via `runThrottledOnce`
  using a hashed marker `.empty-projects-cleanup-<sha256-16>` under
  `Storage.getGlobalQwenDir()`.
- Included in `getFirstPassDelay()` catch-up marker checks so existing backlogs
  trigger catch-up after 60 seconds instead of 10 minutes.
- Uses `emptyProjectCutoff = new Date(Math.max(cutoffDate.getTime(), Date.now() - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS))`
  so default `cleanupPeriodDays = 30` reclaims zero-file empty shells older than
  24 hours, while `cleanupPeriodDays = 0` clamps to 1 hour.
- Excludes the current session's `storage.getProjectDir()`, its
  `projectRoot` / `workingDir`, and all live sessions. Returns `false` when
  `!result.completed` so throttled runs can retry/continue on the next pass.

## Risks and Mitigations

| Risk                                                                                             | Mitigation                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TOCTOU race: a session writes a file right after emptiness scan                                  | Removal uses bottom-up `fs.rmdir()` only; any file causes atomic `ENOTEMPTY`/`EEXIST` and aborts that project cleanly.                                      |
| Removing an empty `chats/` directory watched by a live session (`fs.watch` or `chatsDirEnsured`) | Excludes current session dir/root, excludes all live sessions from `session-registry`, and enforces a >= 1 hour subtree `mtime` floor (24h default).        |
| Symlink traversal escaping `projects/` or `tmp/`                                                 | Every entry is checked with `dirent.isDirectory()` and `fs.lstat()`; symlinks are treated as non-empty and never followed or unlinked.                      |
| Non-project directories under `~/.qwen/tmp/` removed                                             | Only `/^[0-9a-f]{64}$/` hash directories are eligible for empty-dir `rmdir`.                                                                                |
| Event-loop stall or fd exhaustion on 10k+ directory hosts                                        | Asynchronous bounded worker pool (`SWEEP_CONCURRENCY = 20`), closed `fs.opendir()` handle before any `rmdir`, optional `maxEntries` cap, and `AbortSignal`. |

## Validation Plan and Acceptance Criteria

- Unit tests in `packages/core/src/services/project-dir-cleanup.test.ts` covering:
  empty dirs and nested empty subdirs (`chats/`, `workflows/`, `chats/archive/`),
  uniform handling regardless of `/tmp` vs non-`/tmp` names, preservation of any
  file/dotfile/metadata/symlink/recent-child/deep-tree/excluded-dir/excluded-root/live-session,
  1-hour safety floor clamp, invalid date/maxEntries fail-closed behavior,
  `maxEntries` pagination (`completed: false`), `AbortSignal` cancellation, and
  concurrent `ENOTEMPTY` race safety.
- Unit tests in `packages/core/src/utils/toolResultCleanup.test.ts` covering:
  `bytesFreed` + `dirsRemoved` tracking, reclaiming pre-existing old empty hash
  dirs and hash dirs emptied by expired file deletion, preserving fresh hash
  dirs, non-empty hash dirs (`checkpoints`/`shell_history`/fresh files),
  non-hash dirs (`clipboard`/`gh-pr-watch`), `excludeProjectTempDir`, symlink
  safety, and invalid `maxAgeMs`.
- Unit tests in `packages/core/src/config/storage.test.ts` for
  `Storage.getProjectsDir()`.
- Unit tests in `packages/cli/src/services/housekeeping/scheduler.test.ts`
  covering empty-project housekeeping execution, active-project protection,
  per-runtime-dir marker throttling, catch-up delay, and `cleanupPeriodDays = 0`
  vs default behavior.
- Isolated end-to-end verification in a temporary `QWEN_HOME`/`QWEN_RUNTIME_DIR`
  confirming empty project dirs and empty temp hash dirs are reclaimed while
  non-empty project dirs and bytes-saved accounting remain intact.
