# Daemon Worktree Retention Hardening and Session Reclamation

[English](2026-12-10-worktree-retention-and-session-reclaim.md) | [简体中文](2026-12-10-worktree-retention-and-session-reclaim.zh-CN.md)

- **Date:** 2026-12-10
- **Status:** Slice 1 in implementation (`Fixes #18489`); Slices 2 and 3 planned as follow-up PRs
- **Related:** `#18489`, `#17237`, `2026-11-14-web-shell-codex-worktree-parity.md`, `2026-11-17-worktree-retention-snapshots.md`, `2026-11-21-web-shell-worktree-retention-restore.md`

## 1. Problem Statement

With `worktree.defaultForNewSessions` enabled by default (`true`), every new Web Shell session in a trusted Git workspace creates an isolated worktree on its first prompt. While `worktree-retention.ts` (`#18009`) and subsequent fixes (`#18494`, `#19215`) established count-based retention (`worktree.maxRetained`, default `15`), four production gaps remain:

1. **Unbounded full-tree snapshots and `.qwen/` archival (`#18489` Defect 2):**
   - `captureWorktreeSnapshot` archives the entire repository working tree into a `.tar.gz` even when zero tracked files changed, and re-hashes/verifies the whole tree up to three times per removal.
   - `DISPOSABLE_IGNORED_ROOTS` only excludes `node_modules`, `dist`, and `coverage`. Ignored `.qwen/worktrees/`, `.qwen/tmp/`, `.qwen/cache/` and common regenerable build caches (`.next`, `.venv`, `__pycache__`, `target/debug`, `target/release`, etc.) are archived in full, producing 1.8 GiB / 300k-file archives on real hosts.
   - There is no pre-capture file-count or byte bound to protect the daemon event loop and disk from runaway untracked trees.
2. **W² 30-second per-workspace retention timers and O(E × S) sidecar scans (`#18489` Defect 3):**
   - `server.ts` starts an independent 30-second `setInterval` per trusted workspace. Each tick runs `loadScopes` across all `W` registered workspaces (`O(W²)` `git rev-parse` spawns + noisy `retention scopes=` log lines every 30 s) and allows concurrent snapshot captures across workspaces.
   - `collectEligible` invokes `verifyWorktreeCleanupOwnership` per candidate, which re-reads every `.worktree.json` in `chats/` and `chats/archive/` (`O(E × S)` disk I/O that worsens as historical removed sidecars accumulate).
3. **Unbounded snapshot disk growth:**
   - Explicit session deletion (`SessionService.removeSession`) deletes `.worktree.json` but never removes `<sessionId>.*.worktree-snapshot.{tar.gz,json}` pairs, leaving permanent orphans.
   - Retained snapshots have no age or total-byte cap, so snapshot storage grows without bound.
4. **Follow-up gaps (Slices 2 and 3):**
   - Archiving a session (`archiveDaemonSessions`) moves files to `chats/archive/` without reclaiming the checkout, allowing archived sessions to compete with active sessions for `worktree.maxRetained` slots; shared-repo multi-workspace registrations disable retention repo-wide; and `qwen serve` daemons never run `startBackgroundHousekeeping`.

## 2. Goals and Scope Boundaries

Work is split into three independently shippable slices:

- **Slice 1 (this PR, `Fixes #18489`):**
  1. Daemon-wide shared retention scheduler (one timer per `WorkspaceRegistry`, single `O(W)` scope discovery per cycle, global serialized capture concurrency = 1, change-only `retention scopes=` logging) and `O(S)` pre-classification ownership indexing in `collectEligible`.
  2. Schema v3 delta snapshots (`WORKTREE_SNAPSHOT_SCHEMA_VERSION = 3`) with full backward compatibility for reading, restoring, and verifying legacy v2 full-tree snapshots. Clean checkouts produce a ~74-byte empty-root `.tar.gz`; dirty checkouts archive only modified/added/untracked/non-disposable-ignored files and empty directories.
  3. Expanded disposable ignored exclusions (`DISPOSABLE_IGNORED_ROOTS` + `DISPOSABLE_IGNORED_SUBPATHS` including `.qwen/worktrees`, `.qwen/tmp`, `.qwen/cache`, custom `worktree.root`, `target/debug`, `target/release`) shared identically between `worktreeHasWork` and `readSnapshotExclusions` (preserving invariant R6-1).
  4. Explicit pre-capture bounds (`DEFAULT_SNAPSHOT_MAX_FILES = 25_000`, `DEFAULT_SNAPSHOT_MAX_BYTES = 512 MiB`) and periodic event-loop yielding during directory scans/checks so background retention never starves `/health`.
  5. Snapshot lifecycle reclamation: delete pre-existing owned snapshots in `SessionService.removeSession` (while preserving post-delete rescue snapshots written by `deleteDaemonSessions` for dirty checkouts), plus throttled per-workspace age/size snapshot pruning (`30 days` max age, `1 GiB` per-workspace cap, `10 minutes` safety grace window).
  6. Best-effort git ref anchoring (`refs/qwen-worktree-snapshots/<sessionId>`) for unreachable detached commits retained by delta snapshots, cleaned up when the session or snapshot is removed.
- **Slice 2 (follow-up PR):** Archive-triggered worktree reclamation, prioritized eviction ordering (merged PR → archived → active), and coordinated retention across workspaces sharing a repository.
- **Slice 3 (follow-up PR):** Wire daily `startBackgroundHousekeeping` into `qwen serve` daemon lifecycle, idle session LRU eviction before returning `503` at `maxSessions`, and lossless cold session tiering.

**Non-goals for Slice 1:**

- Do not change the on-disk snapshot pair naming contract (`<sessionId>.<createdAt>.<pid>.worktree-snapshot.{tar.gz,json}`) or `WorktreeRemovalState.archiveKey` format so `session-list-etag.ts`, `session-list.ts`, `worktree-snapshot-pairs.ts`, `worktree-snapshot-binding.ts`, and Web Shell UI remain wire-compatible.
- Do not auto-delete session transcripts (`.jsonl`).
- Do not weaken any fail-closed ownership, symlink containment, hidden-index-bit, submodule, or pending-git-operation guards.

## 3. Proposed Solution (Slice 1)

### 3.1 Shared Disposable Ignored Geometry (`worktree-disposable-paths.ts`)

Extract disposable ignored path classification into `packages/core/src/services/worktree-disposable-paths.ts` (re-exported from `gitWorktreeService.ts` for backward compatibility):

- **`DISPOSABLE_IGNORED_ROOTS`:** `node_modules`, `dist`, `coverage`, `.next`, `.nuxt`, `.vite`, `.parcel-cache`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.venv`, `.gradle`.
- **`DISPOSABLE_IGNORED_SUBPATHS`:** `.qwen/worktrees`, `.qwen/tmp`, `.qwen/cache`, `target/debug`, `target/release`, plus the normalized configured `worktreeRoot` (when provided).
- **Collapsed ignored ancestor handling:** When `.gitignore` ignores an entire directory such as `.qwen/` or `target/`, `git status --porcelain --ignored=matching -z` emits a single collapsed `!! .qwen/` entry. Both `worktreeHasWork` and `readSnapshotExclusions` expand collapsed ancestors of disposable subpaths identically:
  - `readSnapshotExclusions` adds the disposable subpaths under that ignored directory to `matcher.dirs` while keeping sibling ignored files (e.g., `.qwen/settings.local.json`) eligible for capture.
  - `worktreeHasWork` waives a collapsed ignored ancestor directory only when every immediate entry inside it is either a disposable subpath/root or a symlink (fail-closed on any read error or unrecognized sibling).
  - Tracked or force-added files are never emitted as `!!` and are never excluded.

### 3.2 Schema v3 Delta Snapshots and Capture Bounds (`worktree-snapshot-service.ts`)

- **Schema version:** Bump `WORKTREE_SNAPSHOT_SCHEMA_VERSION` from `2` to `3`.
  - `readWorktreeSnapshotMeta` accepts both `version === 2` (legacy full-tree) and `version === 3` (delta). Older builds reject `version: 3` cleanly instead of mis-verifying a delta archive as a full tree.
  - `restoreWorktreeSnapshot` requires no structural change: the caller checks out `meta.headCommit` (or `meta.branch`) via `git worktree add`, then `restoreWorktreeSnapshot` clears conflicting HEAD targets, removes pure `meta.dirty.deleted` paths and empty unarchived ancestors, extracts archive members, and recreates hardlinks/symlinks.
- **Capture path (v3 delta):**
  1. Verify `.git` and collect `matcher` + git status records (`git status --porcelain --untracked-files=all --ignored=matching -z`).
  2. Walk non-excluded directories asynchronously (yielding via `setImmediate` every `1000` entries) to detect empty directories (suppressing empty ancestors created solely by excluding disposable subpaths under collapsed or per-file `/**` globs), non-regular entries (FIFOs/sockets/devices), on-disk case-variant protected paths (`.git`, `.qwen-session`), and non-UTF-8 symlink targets while skipping `.git`, `.qwen-session`, and `matcher.dirs` in `O(1)`.
  3. Build the exact delta entry list: modified/added/renamed/typechanged tracked files present on disk, untracked files/symlinks (excluding `.qwen-session`), non-disposable ignored files/symlinks, and non-excluded empty directories, plus their parent directories.
  4. Enforce pre-capture bounds before `tar.create`:
     - `DEFAULT_SNAPSHOT_MAX_FILES = 25_000` (delta files + symlinks + empty directories)
     - `DEFAULT_SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024` (512 MiB deduplicated by device/inode so hardlinks are counted once)
     - Exceeding either throws `WorktreeSnapshotBoundExceededError` before creating any temp file; retention preserves the checkout and triggers existing exponential backoff.
  5. Invoke `tar.create({ cwd, file: tmp, gzip: true, portable: true, noMtime: true, jobs: 1, noDirRecurse: true }, ['.', ...sortedDeltaEntries])`. Clean worktrees pass only `['.']`, producing a valid 74-byte `.tar.gz`.
- **Verification path (`checkoutMatchesCapture` / `verifyRestoredWorktreeSnapshot`):**
  - For `meta.version === 3`: verify `HEAD`, `branch`, every member in the delta tar (file blob hash + exec bit, symlink target, hardlinks, directories), every current dirty/untracked/non-disposable-ignored entry from `git status`, every path in `known.files` / `known.directories` (preserving force-added ignored file and late-FIFO checks), pure deletions (`meta.dirty.deleted` minus archived entries), and empty directories.
  - For `meta.version === 2` or omitted `version`: preserve existing full-tree verification unchanged.
- **Detached commit GC protection:** When `worktree-orphan-cleanup.ts` captures a snapshot for a detached worktree whose `headCommit` is not reachable from any branch/tag/remote ref, anchor it at `refs/qwen-worktree-snapshots/<sessionId>` (best-effort) so `git gc` cannot collect the base commit needed for delta restore. Clean up the ref when deleting the session or pruning the snapshot.

### 3.3 Daemon-Wide Retention Scheduler and O(S) Ownership Index (`worktree-retention.ts`)

- **Single shared scheduler per `WorkspaceRegistry`:**
  - Keep `startWorktreeRetention(runtime, registry, coordinator, intervalMs?)` exported signature and `WorktreeRetentionController` contract intact so `server.ts` and existing lifecycle tests remain compatible without growing `server.ts`.
  - Internally attach registrations to a `WeakMap<WorkspaceRegistry, SharedRetentionScheduler>` holding **one** timer per registry, discovering scopes once per cycle (`O(W)` instead of `O(W²)`), executing workspace sweeps sequentially (`concurrency = 1`), and clearing the timer when the last workspace stops.
  - Deduplicate `qwen serve: retention scopes=...` logs by emitting only when the serialized scope summary changes since the previous cycle.
- **`O(S)` pre-classification in `collectEligible`:**
  - Read all `.worktree.json` files across `chats/` and `chats/archive/` once per sweep into an in-memory canonical-path ownership index (`ownersByPath`, `invalidSidecars`).
  - Pre-filter ownership conflicts in `O(1)` per candidate instead of calling `verifyWorktreeCleanupOwnership` (`O(S)` directory walk) inside the candidate loop.
  - Keep full locked on-disk `verifyWorktreeCleanupOwnership` verification immediately before every physical worktree removal.

### 3.4 Snapshot Lifecycle Reclamation

1. **Session deletion (`SessionService.removeWorktreeSidecars`):**
   - Call `removeWorktreeSnapshotsForSessionSync(chatsDir, sessionId)` alongside removing `<sessionId>.worktree.json` in both `chats/` and `chats/archive/`.
   - Because `deleteDaemonSessions` runs `service.removeSession` **before** `executeWorktreeCleanup(cleanupPlan)`, deleting a previously retained session removes its old snapshots cleanly, while deleting a session with an active dirty worktree removes stale historical snapshots and still writes the new post-delete rescue snapshot.
2. **Throttled snapshot pruning (`pruneWorktreeSnapshots`):**
   - Run at most once per hour per workspace during retention ticks across `chats/` and `chats/archive/`.
   - Never touch any snapshot file whose `mtimeMs` is within a `10-minute` safety grace window (`DEFAULT_SNAPSHOT_PRUNE_GRACE_MS = 10 * 60 * 1000`), protecting in-flight captures, concurrent restores, and fresh rescue snapshots.
   - Remove complete or orphaned snapshot pairs older than `30 days` (`DEFAULT_SNAPSHOT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000`).
   - Enforce a `1 GiB` per-workspace total snapshot size cap (`DEFAULT_SNAPSHOT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024`), evicting oldest-mtime eligible pairs (unreferenced orphans first, then archived, then oldest active) until under budget.

## 4. Constraints, Risks, and Mitigations

| Risk                                                                                        | Mitigation                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Downgrading to an older binary encounters a v3 delta snapshot                               | Schema version bumped to `3`; older builds explicitly reject unknown versions instead of silently mis-verifying. New builds support both v2 and v3.                                                                 |
| Detached commit referenced by a delta snapshot gets pruned by `git gc`                      | Anchor unreachable detached `headCommit` under `refs/qwen-worktree-snapshots/<sessionId>` before removing the checkout; remove ref when session/snapshot is deleted.                                                |
| Force-added ignored files (e.g. `git add -f dist/forced.txt`) become ignored after restore  | Delta verification checks every path in `known.files` and every directory in `known.directories` directly on disk in addition to `git status`.                                                                      |
| Snapshot pruning removes a fresh orphan or in-flight capture                                | Enforce a 10-minute `mtimeMs` grace window and use file `mtimeMs` (not filename timestamp), keeping freshly written test fixtures and in-flight captures untouched.                                                 |
| `ts-file-size-ratchet` ceiling on `gitWorktreeService.ts` (`6079`) and `server.ts` (`5001`) | Place new disposable-path logic in `worktree-disposable-paths.ts` and shared scheduling inside `worktree-retention.ts`; keep `gitWorktreeService.ts <= 6079`, `server.ts <= 5001`, and `sessionService.ts <= 7548`. |

## 5. Validation Plan and Acceptance Criteria

1. **Core unit tests (`packages/core`):**
   - All existing `worktree-snapshot-service.test.ts` and `worktreeCleanup.test.ts` cases pass (covering v2 backward compatibility, hardlinks, symlinks, tracked deletions, force-added ignored files, empty directories, protected case-variants, A/B/A race detection, and bounded decompression ratios).
   - New tests verifying:
     - Clean checkout v3 snapshot contains only `./` (~< 512 bytes) and restores/verifies cleanly;
     - Dirty v3 snapshot excludes unchanged tracked files and excludes `.qwen/worktrees/`, `.qwen/tmp/`, `.qwen/cache/` (both individually ignored and under collapsed `!! .qwen/`) while preserving `.qwen/settings.local.json`;
     - Legacy v2 full-tree snapshots still read, restore, and verify cleanly;
     - `maxFiles` and `maxTotalBytes` capture bounds reject before creating an archive;
     - `removeWorktreeSnapshotsForSessionSync` removes owned snapshots and `pruneWorktreeSnapshots` enforces grace window, age TTL, and total-byte cap (orphans first).
2. **CLI / Serve unit tests (`packages/cli`):**
   - All existing `worktree-retention.test.ts`, `worktree-orphan-cleanup.test.ts`, `session-worktree-restore.test.ts`, `session-archive.test.ts`, and `server-workspace-service.test.ts` pass.
   - New tests verifying:
     - Registering `W` workspaces on one `WorkspaceRegistry` creates a single timer, executes `O(W)` scope discovery once per tick (not `O(W²)`), serializes captures across workspaces, and suppresses duplicate `retention scopes=` logs when unchanged;
     - Deleting a previously retained session removes its snapshot pair; deleting a session with a dirty checkout still writes its rescue snapshot;
     - Detached commits ahead of base are anchored and restorable after `git gc --prune=now`.
3. **Repository checks:**
   - `npm run build && npm run typecheck` passes cleanly.
   - `scripts/tests/ts-file-size-ratchet.test.js` passes cleanly.
   - Benchmark measurement on a real 21k-file checkout confirming clean/small-dirty capture latency and archive size drop by orders of magnitude.
