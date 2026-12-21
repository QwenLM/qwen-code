# Empty Project and Temp Directory Reclamation

[English](empty-project-dir-reclamation.md) | [简体中文](empty-project-dir-reclamation.zh-CN.md)

**Status:** Implemented (Issue #19600; landed in #19614)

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
3. Run empty-project reclamation automatically from background housekeeping
   without introducing a new user setting or CLI subcommand. Two trigger
   surfaces exist today: the interactive `startBackgroundHousekeeping` pipeline
   and the serve daemon's own housekeeping/cleanup passes.
4. Keep every sweep bounded in concurrency, subtree depth, and per-project
   subtree node count.

## Non-Goals and Scope Boundaries

- **Trigger surfaces (updated after this design landed):** The original slice
  wired only the interactive `startBackgroundHousekeeping` pipeline, which is
  gated on `config.isInteractive()` (matching `file-history`, `debug-logs`, and
  `subagents`). Daemon-side housekeeping and cleanup have since landed
  independently and call the same two entry points, so serve-only hosts are now
  covered as well: `packages/cli/src/serve/daemon-housekeeping.ts` calls
  `cleanupEmptyProjectDirs()` (passing an `AbortSignal` so a shutdown stops the
  sweep before further inspection or removal), and
  `packages/cli/src/serve/daemon-cleanup.ts` calls `cleanupOldToolResults()`,
  which additionally supports a `dryRun` preview and reports `completed` for
  enumeration failures. Those caller-side features are owned by the daemon
  housekeeping work, not by this reclamation design; this document records them
  so the scope statement stays accurate.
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

Add `Storage.getProjectsDir()` in `packages/core/src/config/storage.ts`, share
`getErrnoCode()` next to `isNodeError()` in `packages/core/src/utils/errors.ts`,
share the deletion guards `safeRealpath()` and `verifyNoSymlinkAncestors()` in
`packages/core/src/utils/fs-safety.ts` so both cleanup modules import one copy,
publish the storage anchor `projectRoot` (`config.storage.getProjectRoot()`) in
`session-registry.ts` alongside a fail-closed read-only
`listSessionStorageRoots()` helper, add `ENOENT` directory self-healing to
`ChatRecordingService`, and provide `cleanupEmptyProjectDirs(options)` in
`packages/core/src/services/project-dir-cleanup.ts` (exported solely via the
`@qwen-code/qwen-code-core/services/project-dir-cleanup.js` subpath).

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
- **Registered session, storage-anchor, and unregistered-writer protection:**
  - `excludeProjectDirs` protects explicitly provided project directory paths
    (including nested paths such as `<projectsDir>/<slug>/chats`, resolved via
    both `path.resolve` and `fs.realpath` when available).
  - `excludeProjectRoots` protects both `sanitizeCwd(root)` and
    `getProjectKey(root)` (and their `realpath` variants when resolvable).
  - `listSessionStorageRoots()` reads `<QWEN_HOME>/sessions/` read-only without
    sweeping, skips only `missing` (`ENOENT`) records, excludes `cwd` and
    `projectRoot` for every live local session (including peer `'own'` slots
    and worktree storage anchors) as well as every foreign PID-namespace and
    foreign-boot record (shared `$HOME` / containers), and **throws** on any
    non-`ENOENT` directory error, per-record `read-error`, present-but-corrupt
    `unreadable` record, or unknown newer schema version so
    `cleanupEmptyProjectDirs` fails closed (`completed: false`, zero deletions).
  - Because headless runs, ACP sessions with cross-session messaging disabled,
    sessions that have not finished registering, or sessions using a separate
    runtime base do not appear in the local registry, `ChatRecordingService`
    re-checks `fs.existsSync(chatsDir)` in `ensureChatsDir()` and retries
    `createConversationFile()` once after `fs.mkdirSync(..., { recursive: true })`
    on `ENOENT`, preventing silent transcript write failures even if an old
    empty `chats/` shell was reclaimed.
- **Atomic bottom-up `rmdir` only:** Removal never calls `fs.unlink` or
  `fs.rm({ recursive: true })`. Empty subdirectories are removed deepest-first
  via `fs.rmdir()`, followed by `<projectDir>`. If a concurrent writer creates
  a file or subdirectory between inspection and removal, the kernel atomically
  rejects `rmdir` with `ENOTEMPTY`/`EEXIST`/`EBUSY`, stopping cleanup for that
  project with zero data loss.
- **Symlink safety:** Uses `dirent.isDirectory()` and `fs.lstat()` throughout
  and calls the shared `verifyNoSymlinkAncestors()` from
  `packages/core/src/utils/fs-safety.ts` to re-validate every path component
  from the managed root down to the target (plus `realpath` parent containment,
  whose semantics are owned by the existing `isSubpath()` helper in
  `packages/core/src/utils/paths.ts`) immediately before each `fs.rmdir()`,
  blocking both `readdir`→`lstat` and scan→`rmdir` intermediate symlink swaps.
  Containment is never silently skipped: an unresolvable managed root returns
  `'error'` from the guard, and both sweeps fail closed at the root level
  (zero removals, `completed: false`) when `safeRealpath(root)` yields
  `undefined`. Because Node.js lacks
  `unlinkat(AT_REMOVEDIR)`, a concurrent same-user swap inside the single POSIX
  `rmdir(path)` syscall itself remains an accepted platform limit (bounded to
  empty directories only).
- **Bounded traversal and completion semantics:** Enforces
  `MAX_SUBTREE_DEPTH = 4` (project root is depth 0), `MAX_SUBTREE_DIRS = 32`
  (project root counts as 1, allowing up to 31 nested subdirectories), and
  `SWEEP_CONCURRENCY = 20`, reading entries via `fs.opendir()` and closing the
  directory handle before removing any directory so directory iteration never
  overlaps with `rmdir`. Returns `{ scanned, removed, skipped, errors, completed }`,
  where `completed` is `false` on root-level failures (invalid `cutoffDate`,
  unreadable `projectsDir`, or unreadable/newer-schema session registry) and
  `true` once the listing finishes so a persistent single-entry `EACCES` error
  does not disable the 24-hour throttle forever.

### 2. Empty Hash-Directory Reclamation in `~/.qwen/tmp` (`packages/core/src/utils/toolResultCleanup.ts`)

Extend `cleanupOldToolResults(globalTempDir, maxAgeMs)` (the daemon caller has
since added a third `options` argument carrying `dryRun`; see the trigger-surface
note above) to:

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
  `session-writer-locks`, etc.). Writers recreate `<hash>/` on demand via
  `mkdir(..., { recursive: true })`.
- Never follow symlinked `tool-results/` directories, and call the same shared
  `verifyNoSymlinkAncestors()` to re-validate every path component from
  `globalTempDir` down to the target (plus `realpath` parent containment)
  immediately before each `fs.rmdir()`.

### 3. Background Housekeeping Integration (`packages/cli/src/services/housekeeping/scheduler.ts`)

Add `empty-projects-cleanup` to the existing serial interactive
`runHousekeeping` pipeline in `packages/cli/src/services/housekeeping/scheduler.ts`:

- This pipeline runs only for interactive sessions
  (`startBackgroundHousekeeping` is gated on `config.isInteractive()`, matching
  `file-history`, `debug-logs`, and `subagents`). Non-interactive coverage comes
  from the separate daemon housekeeping/cleanup callers described above, not
  from this pipeline.
- Throttled at most once per 24 hours per `projectsDir` via `runThrottledOnce`
  using a hashed marker `.empty-projects-cleanup-<sha256-16>` under
  `Storage.getGlobalQwenDir()`.
- Included in `getFirstPassDelay()` catch-up marker checks so existing backlogs
  trigger catch-up after 60 seconds instead of 10 minutes.
- Uses
  `emptyProjectCutoff = new Date(Math.max(cutoffDate.getTime(), Date.now() - DEFAULT_EMPTY_PROJECT_DIR_MAX_AGE_MS))`
  so default `cleanupPeriodDays = 30` reclaims zero-file empty shells older than
  24 hours, while `cleanupPeriodDays = 0` clamps to 1 hour.
- Excludes the current session's `storage.getProjectDir()`, its
  `projectRoot` and `workingDir`, and all registered session storage roots.
  Returns `false` only when `!result.completed` (root-level failures) so
  persistent per-entry errors still engage the 24-hour throttle.

## Risks and Mitigations

| Risk                                                                                                                                                              | Mitigation                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TOCTOU race: a session writes a file right after emptiness scan                                                                                                   | Removal uses bottom-up `fs.rmdir()` only; any file causes atomic `ENOTEMPTY`/`EEXIST` and aborts that project cleanly.                                                                                                                     |
| Removing an empty `chats/` directory held by another registered session (including peer slots, worktree sessions, or container/NFS peers)                         | `listSessionStorageRoots()` excludes both `cwd` and `projectRoot` for all live local sessions plus all foreign-`pidNs`/foreign-boot records, and fails closed if the registry or any record is unreadable or uses an unknown newer schema. |
| Unregistered sessions (headless, ACP with messaging off, pre-registration, or separate runtime base) whose empty `chats/` aged past the >= 1h floor (24h default) | `ChatRecordingService.ensureChatsDir()` verifies `fs.existsSync(chatsDir)` and `createConversationFile()` retries once after `mkdirSync(..., { recursive: true })` on `ENOENT`, so transcripts never silently fail to persist.             |
| Symlink traversal escaping `projects/` or `tmp/`                                                                                                                  | Every entry is checked with `dirent.isDirectory()` and `fs.lstat()`; symlinks (including `readdir`→`lstat` swaps) are treated as non-empty and never followed or unlinked.                                                                 |
| Non-project directories under `~/.qwen/tmp/` removed                                                                                                              | Only `/^[0-9a-f]{64}$/` hash directories are eligible for empty-dir `rmdir`.                                                                                                                                                               |
| Event-loop stall, fd exhaustion, or infinite retry on persistent `EACCES`                                                                                         | Asynchronous bounded worker pool (`SWEEP_CONCURRENCY = 20`), closed `fs.opendir()` handle before any `rmdir`, and per-entry errors do not suppress the 24h throttle marker.                                                                |

## Validation Plan and Acceptance Criteria

- Unit tests in `packages/core/src/services/project-dir-cleanup.test.ts` covering:
  empty dirs and nested empty subdirs (`chats/`, `workflows/`, `chats/archive/`),
  uniform handling regardless of `/tmp` vs non-`/tmp` names, preservation of any
  file/dotfile/metadata/symlink (including `Dirent`→`lstat` and scan→`rmdir`
  intermediate symlink swaps, both to an external tree and to a decoy inside
  `projectsDir` so the symlink clause is pinned independently of `realpath`
  containment)/recent-child/deep-tree/wide-tree/excluded-dir/excluded-root,
  live local + worktree `projectRoot` + foreign-`pidNs` + foreign-`bootId`
  protection, fail-closed `EACCES` (registry dir and per-record `chmod 000`
  `read-error`), present-but-corrupt JSON (`unreadable`), and newer-schema
  registry handling, 1-hour safety floor clamp, invalid date/root fail-closed
  behavior, per-entry `EACCES` completing cleanly, and concurrent `ENOTEMPTY`
  race safety.
- Unit tests in `packages/core/src/services/chatRecordingService.chatsDirRecovery.test.ts`
  covering direct `ensureChatsDir()` recovery after `chats/` removal,
  `recordUserMessage` recovery after latch, and single `ENOENT` retry in
  `createConversationFile`.
- Unit tests in `packages/core/src/utils/toolResultCleanup.test.ts` covering:
  `bytesFreed` + `dirsRemoved` tracking with a real write + >24h aging timeline,
  reclaiming pre-existing old empty hash dirs, preserving fresh hash dirs,
  non-empty hash dirs (`checkpoints/`, `shell_history`, fresh files), non-hash
  dirs (`clipboard`, `gh-pr-watch`), symlink safety (including scan→`rmdir`
  intermediate hash-dir swap), and invalid `maxAgeMs` (`NaN`, `-1`) against a
  real expired regular file.
- Unit tests in `packages/core/src/utils/fs-safety.test.ts` covering the shared
  guard directly: `ok` for real nested and `..`-prefixed child names, `unsafe`
  for the root itself / parent escapes / absolute outside paths / leaf and
  intermediate symlinks / non-directory components / a resolved parent outside
  the resolved managed root, `missing` for `ENOENT`, `error` for a non-`ENOENT`
  `lstat` failure, and `safeRealpath` resolution plus `undefined` on failure.
- Registration-wiring tests in `startInteractiveUI.test.tsx`,
  `start-opentui-ui.test.tsx`, `acpAgent.test.ts`, and `config.test.ts`
  verifying `projectRoot` (`storage.getProjectRoot()`) publication.
- Unit tests in `packages/core/src/config/storage.test.ts` for
  `Storage.getProjectsDir()`.
- Unit tests in `packages/cli/src/services/housekeeping/scheduler.test.ts`
  covering empty-project housekeeping execution, active-project & `projectRoot`
  protection, per-runtime-dir marker throttling, catch-up delay,
  `cleanupPeriodDays = 0` vs default behavior, root-level failure skipping the
  marker, and per-entry `EACCES` still writing the marker and restoring the
  10-minute delay.
- Isolated end-to-end verification in a temporary `QWEN_HOME`/`QWEN_RUNTIME_DIR`
  confirming empty project dirs and empty temp hash dirs are reclaimed while
  non-empty project dirs, registered sessions, and bytes-saved accounting remain
  intact.
