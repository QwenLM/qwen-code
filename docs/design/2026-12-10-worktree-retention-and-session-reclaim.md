# Daemon Worktree Retention Hardening and Session Reclamation

[English](2026-12-10-worktree-retention-and-session-reclaim.md) | [简体中文](2026-12-10-worktree-retention-and-session-reclaim.zh-CN.md)

- **Date:** 2026-12-10
- **Status:** Slice 1 (`#19834`, `Fixes #18489`) and Slice 2 (archive-triggered reclamation, PR/archive priority ordering, shared-repo coordination) implemented; Slice 3 tracked separately
- **Related:** `#18489`, `#17237`, `#19834`, `2026-11-14-web-shell-codex-worktree-parity.md`, `2026-11-17-worktree-retention-snapshots.md`, `2026-11-21-web-shell-worktree-retention-restore.md`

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

## 3.5 Proposed Solution (Slice 2)

### 3.5.1 Archive-Triggered Worktree Reclamation and Quota Decoupling

- **Decoupled archived pool (`worktree-retention-priority.ts`):**
  - When `worktree.maxRetained > 0`, `selectWorktreeEvictionOrder` separates eligible candidates into `archived` (`chats/archive/`) and `active` (`chats/`) pools instead of letting archived sessions compete inside the `maxRetained` active quota.
  - All eligible `archived` candidates (still subject to every ownership, live-bridge, retirement-fence, pin, cron-binding, nested-workspace, external-process, and backoff veto) are evicted ahead of excess `active` candidates (oldest first, canonical path tie-break) through the existing snapshot-then-delete path (v3 delta snapshots: ~74 B for clean checkouts).
  - Unarchiving a reclaimed session moves its `.worktree.json` and snapshot pair back to `chats/`, preserving lossless restore via `restoreWorktreeFromSessionSnapshot`.
  - When `worktree.maxRetained === 0`, automatic retention stays completely disabled for both active and archived sessions.
- **Asynchronous scheduler wake-up after archive (`worktree-retention-scheduler.ts`, `session-archive.ts`):**
  - Export `triggerWorktreeRetentionSweep(registry)` (plus internal coordinator-scoped `triggerWorktreeRetentionSweepForCoordinator(coordinator)`) on the shared scheduler. Triggering while a cycle is already in flight sets `rerunRequested = true` so a single coalesced follow-up cycle runs immediately after the active cycle finishes.
  - After `archiveDaemonSessions` releases its archive and worktree locks, if at least one newly archived session has a worktree sidecar (`!areWorktreeSidecarsAbsent(service, sessionId)`), it asynchronously nudges the shared scheduler (via explicit `workspaceRegistry` when supplied or via the `coordinator`-bound registry in daemon mode; deferred with `setImmediate().unref()` when `coordinatorLockHeld` is `true`).
  - Archiving non-worktree sessions or calling `archiveDaemonSessions` without an active retention scheduler remains a strict no-op, preserving all direct unit test contracts in `session-archive.test.ts` and avoiding lock-order inversion.

### 3.5.2 Tiered Active Eviction Priority (Terminal Clean PRs First)

- Within the `active` pool (`worktree-retention-priority.ts`):
  - When `active.length <= limit`, no active candidate is evicted and neither `.pr.json` nor `worktreeHasWork` is consulted (zero extra disk or git work).
  - Only when `active.length > limit` does `selectWorktreeEvictionOrder` read `<sessionId>.pr.json` via `readSessionPrsDetailed` (fail-open: missing, corrupt, or unreadable PR sidecars are treated as having no PR metadata and never abort the sweep).
  - A candidate is placed in the lower retention tier (`0`, evicted ahead of in-progress tier `1`) **only when**:
    1. It has at least one bound PR (`prs.length > 0`) and **every** bound PR has a terminal state (`merged` or `closed`), **and**
    2. Its checkout is clean (`!(await worktreeHasWork(plan.lockKey, undefined, { worktreeRoot: plan.worktreeRoot }))`; any probe error fails closed as dirty and stays in tier `1`).
  - Sessions with no PR, any `open` or unknown-state PR, or uncommitted work remain in standard active tier `1` and preserve exact recency + canonical checkout path ordering.

### 3.5.3 Coordinated Multi-Workspace Shared-Repository Retention

- **Explicit boundary between uncoordinated single-workspace calls and coordinated scheduler sweeps (`worktree-retention-shared-root.ts`, `worktree-retention-scheduler.ts`):**
  - Direct single-runtime `sweepWorktreeRetentionOnce(runtime, registry, coordinator)` calls without scheduler coordination retain their conservative fail-closed behavior (`management root is shared` whenever `holders.length !== 1`, preserving existing single-runtime contracts such as `refuses a shared root when the other limit is 0/1`).
  - In the shared retention scheduler (`startWorktreeRetention`), workspaces sharing a `repoTop` are grouped contiguously and swept serially (`concurrency = 1`) under the same fresh scope discovery snapshot.
  - A shared management root (`holders.length > 1` sharing the same canonical `scope.root`) is admitted to coordinated sweeping **if and only if** every fail-closed prerequisite holds simultaneously:
    1. Every sibling workspace in the same `repoTop` is `active` (no `draining`, `transitioning`, or `blocked` sibling), `trusted === true`, has valid settings (`settingsError === undefined`), and has a valid attested `root`.
    2. Every holder sharing `scope.root` has `limit > 0` (any sibling with `maxRetained === 0` vetoes the shared root) and is currently registered and non-stopped in the shared scheduler.
    3. All siblings in the same `repoTop` resolve to mutually distinct canonical `active` and `archived` `chats/` storage directories (`hasDistinctWorkspaceChatsDirs`).
    4. Workspaces with distinct custom `worktree.root` directories continue to sweep independently on their unique roots as long as repo-level trust/state/settings invariants hold.
  - **Cross-workspace ownership and liveness fences:**
    - Each coordinated workspace retains its own per-workspace `maxRetained` quota over sidecars owned by its `workspaceCwd`.
    - `collectEligible` builds one merged `O(S_total)` `WorktreeSidecarIndex` spanning the workspace's own `chats/` + `chats/archive/` and every same-repo sibling's `chats/` + `chats/archive/` directories, and screens live bridge sessions, retirement fences, pins, and cron bindings across all same-repo siblings (each evaluated inside `runWithWorkspaceRuntimeStorage(sibling.runtime, ...)`).
    - `verifyWorktreeCleanupOwnership` and `assertNoConflictingWorktreeOwners` accept `additionalSidecarDirs`: any sidecar in a sibling workspace naming the same checkout (including tombstones with `supersededBy`, since resets never transfer ownership across workspaces) or any unreadable sibling `.worktree.json` fails closed and preserves the checkout.
    - Before physical deletion (`beforePhysicalRemoval`), retention re-discovers scopes, verifies via `verifyCoordinatedSharedRootUnchanged` that the exact set of same-repo siblings and root holders (runtime identities, trust, settings, `limit > 0`, distinct `chats/` dirs, and active scheduler registrations) is unchanged, and performs an unindexed fresh on-disk `verifyWorktreeCleanupOwnership` scan across all sibling directories plus fresh cross-sibling live/pin/cron checks. Any drift aborts removal and cleans up according to existing contested/uncontested snapshot rules.

## 4. Constraints, Risks, and Mitigations

| Risk                                                                                             | Mitigation                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Downgrading to an older binary encounters a v3 delta snapshot                                    | Schema version bumped to `3`; older builds explicitly reject unknown versions instead of silently mis-verifying. New builds support both v2 and v3.                                                                                                                                         |
| Detached commit referenced by a delta snapshot gets pruned by `git gc`                           | Anchor unreachable detached `headCommit` under `refs/qwen-worktree-snapshots/<sessionId>` before removing the checkout; remove ref when session/snapshot is deleted.                                                                                                                        |
| Force-added ignored files (e.g. `git add -f dist/forced.txt`) become ignored after restore       | Delta verification checks every path in `known.files` and every directory in `known.directories` directly on disk in addition to `git status`.                                                                                                                                              |
| Snapshot pruning removes a fresh orphan or in-flight capture                                     | Enforce a 10-minute `mtimeMs` grace window and use file `mtimeMs` (not filename timestamp), keeping freshly written test fixtures and in-flight captures untouched.                                                                                                                         |
| `ts-file-size-ratchet` ceiling on `gitWorktreeService.ts` (`6079`) and `server.ts` (`5001`)      | Place new disposable-path logic in `worktree-disposable-paths.ts` and shared scheduling inside `worktree-retention.ts`; keep `gitWorktreeService.ts <= 6079`, `server.ts <= 5001`, and `sessionService.ts <= 7548`.                                                                         |
| Archive trigger deadlocking with `SessionArchiveCoordinator` or worktree locks (Slice 2)         | Trigger the shared scheduler asynchronously only after `archiveDaemonSessions` releases all archive and worktree locks (or via `setImmediate` when `coordinatorLockHeld`), reusing the scheduler's `worktree -> coordinator` lock order.                                                    |
| Corrupt `.pr.json` or dirty merged-PR checkout breaking active eviction (Slice 2)                | Read `.pr.json` fail-open (treat invalid/unreadable as no PR info) and check `worktreeHasWork` fail-closed (treat errors or dirty status as standard active tier `1`), only consulting PR/git status when `active.length > limit`.                                                          |
| Cross-workspace race or sibling opt-out during coordinated shared-root sweep (Slice 2)           | Require all same-root holders to be registered in the shared scheduler with `limit > 0`, all same-repo siblings active/trusted/valid with distinct `chats/` dirs, merged + fresh locked cross-sibling ownership scans, and `verifyCoordinatedSharedRootUnchanged` before physical deletion. |
| `ts-file-size-ratchet` 1500-line cap on `worktree-retention.ts` & `session-archive.ts` (Slice 2) | Extract Slice 2 logic into `worktree-retention-priority.ts` and `worktree-retention-shared-root.ts`; keep `worktree-retention.ts` and `session-archive.ts` below `1500` lines and avoid touching `routes/session.ts`.                                                                       |

## 5. Validation Plan and Acceptance Criteria

### 5.1 Slice 1 Verification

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

### 5.2 Slice 2 Verification

1. **Priority and archive reclamation unit tests (`worktree-retention-priority.test.ts`):**
   - Archived sessions evict ahead of excess active sessions without occupying `maxRetained` active slots (even when archived is newest or total sessions are below `maxRetained`), while `maxRetained === 0`, pins, and cron bindings continue to protect archived checkouts.
   - `archiveDaemonSessions` on a worktree session wakes the shared scheduler asynchronously, releases the checkout with a v3 snapshot in `chats/archive/`, and survives full `unarchiveDaemonSessions` → `restoreWorktreeFromSessionSnapshot` byte-for-byte recovery; archiving non-worktree sessions does not wake the scheduler; mid-cycle triggers coalesce into an immediate follow-up cycle.
   - Clean active sessions whose bound PRs are all `merged`/`closed` evict ahead of older in-progress sessions when over `maxRetained`; dirty merged-PR checkouts, mixed `merged`+`open` PRs, unknown-state PRs, corrupt/unreadable `.pr.json` files, and under-limit sessions stay protected, with equal-recency canonical path tie-breaking preserved.
2. **Shared-repo coordination unit tests (`worktree-retention-shared-root.test.ts`):**
   - Two active trusted monorepo subdirectory workspaces sharing the default `.qwen/worktrees` root sweep serially under the shared scheduler with independent positive `maxRetained` quotas, while uncoordinated single-runtime sweeps and partial registrations continue to refuse with `management root is shared`.
   - All fail-closed fences hold under coordinated mode: sibling `maxRetained = 0`, `untrusted`, `draining`/`transitioning`/`blocked`, malformed sibling settings, symlink-shared `chats/` directories, competing sibling sidecars/cross-workspace tombstones/corrupt sibling sidecars, cross-sibling live/pin/cron bindings, nested registered workspaces inside checkouts, and mid-capture sibling stop / competing sidecar / newly registered sibling workspace.
3. **Regression and repository gates:**
   - All existing retention, scheduler, restore, orphan-cleanup, custom-root, workspace-service, and session-archive test suites remain green without weakening any existing safety test.
   - `npm run build && npm run typecheck`, ESLint, Prettier, and `node scripts/ts-file-size-ratchet.mjs` (0 violations on all touched/added files) pass cleanly.

## 6. Post-merge Regression Hardening

The follow-up to merged `#19834` closes the additional pruning, recovery, and
anchor-lifecycle boundaries without changing the retention configuration or the
snapshot formats:

1. **Pruning accounting:** `freedBytes` reports actual successful unlinks, while
   the capacity calculation also charges files that already disappeared with
   `ENOENT`. A partially failed group can retain an anchor; only a group whose
   files are all gone may be considered for unanchoring. A 500-byte cap over two
   400-byte groups with an injected disappearance must preserve the later
   referenced-active pair, rather than treating it as excess.
2. **Legacy verification:** A surviving original checkout may match an older v3
   archive whose recorded empty ancestors are now suppressed disposable
   directories. The exception is restricted to those observed suppressed
   directories; other empty-directory drift, extra files, non-regular entries,
   and protected case variants still fail closed. A fresh detached restore
   remains a positive control.
3. **Deletion and anchors:** After the session record removal and cleanup,
   retain a detached anchor only while a core-parsed regular active/archive
   snapshot file still exists or the scan cannot establish that all artifacts
   are gone. The delete operation removes available snapshot files even when
   ownership is rejected; that rejection alone must not pin an otherwise
   orphaned ref forever. A real rescue pair or an unreadable snapshot directory
   still preserves its anchor. On the cleanup-plan path, only the explicit
   runtime supplies the workspace context whose existing preclassification
   already bounds `originalCwd` and permits unanchoring. If runtime is omitted,
   this branch does not infer repository identity from sidecar coordinates and
   does not un-anchor; it does not add a second repository-identity rule. An
   owned clean deletion with a supplied runtime can still release its anchor.
   The absent/corrupt-sidecar fast paths retain their prior behavior and are
   not broadly declared fixed here.
4. **Scheduler and indexing contracts:** Keep registration bursts coalesced,
   discover a workspace registered mid-discovery in a fresh pass without first
   sweeping it against stale scopes, and clear the scope-log signature while all
   registrations are disabled so re-enabling emits one new observation. The
   sidecar index must still be used when the archive directory does not exist.
5. **Measured follow-up evidence:** The independent 500-byte race probe changed
   from deleting the referenced-active pair before the fix to preserving it and
   reporting 200 actual freed bytes, while the no-injection control remained at
   400 bytes. Legacy surviving-original and fresh-restore verification both pass
   after the fix. Real bare-repository probes independently cover unknown/null
   repository identity, and a same-repository missing-marker case isolates
   ownership rejection with mutation witnesses. A real two-workspace daemon also
   demonstrates aggressive-GC
   recovery (`load` 409 followed by restore 200), byte-identical dirty content,
   a 74-byte clean archive containing only `./`, zero snapshot files after
   explicit deletion, conservative preservation after failed ownership checks,
   clean owned unanchoring, and one shared scope-log line. Direct platform
   validation is Linux-only; no Windows/macOS behavior change is claimed.
6. **Review-driven anchor reclamation corrections:** The further review
   distinguishes consumerless refs from anchors needed by actual rescue files.
   A real archived record, orphan base and cleanup-generated pair verify that
   ownership rejection followed by deletion of both snapshot files releases
   the anchor. A second real-capture case throws after anchoring and confirms
   that the surviving artifact still preserves its ref. A separate
   directory-read fault confirms that unknown snapshot state cannot justify
   unanchoring. The optional runtime-less repository-probe branch was later
   removed; missing runtime now conservatively withholds a cleanup-plan
   unanchor. Explicit runtime cwd still has its actual-unanchor assertion with
   post-cleanup probe checks, using its original preclassification containment.
   At the first hardening head (`94a2c415`), the two focused suites passed
   178/178, including the eight anchor lifecycle cases; all seven scheduler
   cases also passed.
   Its GC and byte-level restore assertions remain intact, while final explicit
   deletion now requires the second rescue pair and ref to disappear together.
   The old keep-on-ownership-failure branch fails both real-file scenarios.
   All six targeted reversions of this correction are also killed. The file-read fault is explicitly test injection, not
   a claim of mock-free daemon verification. Previously disclosed legacy
   fallback paths and non-Linux platforms are not broadly declared fixed.
7. **Review-round consolidation of snapshot attribution and caller scope:** The
   surviving-artifact scan now uses core `isWorktreeSnapshotFileForSessionSync`,
   so CLI and pruning share the same basename parsing and regular-file checks.
   A misleading `<sessionId>.notes.worktree-snapshot.json` regular file and a
   directory named like a snapshot archive remain on disk but cannot pin a
   consumerless ref. Core's focused fixture checks exact session matches,
   malformed stems, missing files, directories, and non-ENOENT error propagation.
   A real archived capture creates its pair under `chats/archive`; the injected
   post-capture failure then preserves both that pair and the real orphan ref,
   rather than only an unanchor spy. The genuine ownership-rejection check now
   observes that the ownership verdict is actually false, not just the mocked
   coordinates. The optional repository-probe code is gone instead of becoming
   a competing identity rule. Omitted runtime cannot authorize a cleanup-plan
   unanchor; the shipped explicit-runtime callers retain their existing
   preclassification containment checks. Previously disclosed fast paths for
   absent or corrupt sidecars remain a distinct legacy concern, not a false
   guarantee covered by this revision. Targeted CLI suites pass **188/188**
   (170 session-archive tests, 11 anchor-lifecycle tests and seven scheduler
   tests), while the two full core snapshot suites pass **105/105**. The real production daemon restores byte-identical work after aggressive GC, releases the archived orphan anchor after its pair is deleted, and releases the owned clean ref while both misleading artifacts remain on disk. Dropping
   the archived scan, restoring prefix/suffix matching, and dropping the
   explicit-runtime requirement each produce the intended real assertion
   failures. Full build, bundle and root typecheck including integration pass.
8. **Legacy archive retention, diagnostics and bounded deletion cost:** The
   pruning grammar still recognizes only its numeric generation stems, but the
   recovery selector also accepts valid nonnumeric stems such as `older`.
   Before deleting the session anchor, inspect both active and archived
   directories asynchronously. Keep the ref for a recognized regular snapshot
   member, an actual regular archive that cannot be dismissed as meaningless
   metadata, or unknown snapshot state. A lone misleading notes JSON file and
   snapshot-shaped directories or symlinks do not by themselves pin the ref;
   this is not a claim that prefix matching alone proves recoverability.
   Unknown directory state now records the session, bounded sanitized
   directory and error through the existing preserve channel with an explicit
   snapshot-anchor subject. Their independently bounded fields stop either
   one from erasing the other inside the generic reason limit. On a formed
   cleanup plan, omitted runtime also logs
   the runtime-unavailable reason for keeping that ref there. Existing
   checkout-preservation logs stay unchanged; no unbounded path logging or
   broadened global log limit is required. A real pre-existing legacy pair is selectable before deletion and
   remains selectable and byte-restorable after aggressive Git GC; deleting
   this new preservation check causes the previous real-ref failure instead
   of testing only a mock invocation.

   The new post-cleanup scan prefilters entries by the exact session prefix. Its
   directory reads and legacy-archive lstat calls are asynchronous; per-candidate
   membership stats stay synchronous and bounded by the filtered candidate count.
   Its clean-delete regression observes no additional repository-root probes.
   The existing core sidecar deletion still performs its own synchronous
   directory reads; they are not silently claimed away, nor is a stale
   pre-capture cache used as proof that cleanup generated no new archive.
   Ordinary archive membership and symlink rejection have independent real
   filesystem witnesses. The focused CLI suites pass **189/189** and the core
   snapshot suites pass **106/106**, including a direct real-ref failure
   before the legacy preservation check. The preservation test creates the
   pair with the real capture API before deletion and verifies tracked edits,
   a tracked deletion, and binary untracked content after aggressive GC.
   The directory-read fault is explicitly injected at the asynchronous fs
   layer, not described as an operating-system permission failure. Platform
   execution is Linux only; the filesystem symlink test skips Windows.

9. **Complete anchor lifecycle across deletion and pruning:** Follow-up
   adversarial review confirmed that protecting only the formed cleanup-plan
   branch was insufficient. All paths whose session-record removal is reported
   as successful now use the same active/archive snapshot check before
   releasing an anchor. That includes the sidecar-absent fast path and an
   unavailable cleanup plan, not just a formed plan. This also closes the
   previously disclosed consumerless-ref fast-path leak. The
   fast and fallback paths also require an explicit runtime before deleting a
   ref; they do not fall back to a service-derived repository root for
   authorization. The formed-plan containment rule is unchanged.

   Core owns the shared predicate for recognized numeric members and regular
   legacy archives; pruning's deletion grammar remains numeric. Unknown regular
   archives, including a damaged or metadata-free legacy artifact, are an
   intentional fail-closed reason to preserve their ref, not a proof that they
   are restorable or can be discarded safely. Metadata-only notes, directories
   and symlinks alone still cannot pin an anchor. After removing eligible
   numeric groups, pruning reads each configured directory once for the
   post-deletion check, instead of once per removed session. A legacy pair that
   survives alongside a pruned numeric sibling therefore keeps its base ref.
   Non-ENOENT directory or member read failures reject pruning and surface
   through the existing `snapshot prune failed` maintenance issue; neither an
   initial scan nor the post-deletion scan treats those failures as empty
   storage. The existing partial-unlink accounting is unchanged.

   On the formed-plan path, anchor inspection and release are awaited inside
   the existing worktree lock. A regression observes that an asynchronous scan
   yields without first releasing that lock; removing the await must fail its
   lock-lifetime assertion. On the preceding head, the expanded CLI and core
   focused suites each reproduced three failures before this correction. The
   CLI cases cover a legacy pair with no cleanup plan, an undeletable numeric
   archive and sidecar-absent reclamation. Core cases use real detached
   captures to prove that mixed-stem retention remains selectable and restores
   after aggressive GC, while both post-deletion `readdir` and `lstat` failures
   preserve the surviving legacy artifact and its ref. The CLI unknown-state
   case creates a real directory-read failure by replacing a snapshot
   directory with a regular file; it is not presented as a mocked permission
   failure. Platform execution remains Linux-only.

10. **Exact siblings and partial-prune consistency:** The legacy fallback
    excludes every filename that parses as a numeric snapshot. A dotted
    session prefix therefore cannot borrow another session's numeric archive:
    `foo.bar.2.1` belongs to `foo.bar`, not `foo`, while the same file remains
    recognized for its exact owner. Unrecognized nonnumeric regular archives
    still follow the intentional fail-closed preservation policy.

    A post-deletion scan failure now carries a partial report with the actual
    unlinked groups, files and bytes, preserves the original cause and filesystem
    error code, and is not reported as a fully successful prune. Retention
    consumes that typed error by logging the actual counters, invalidating the
    active/archived workspace session-list cache and notifying the bridge of a
    catalog change. Earlier scan failures with no partial cleanup do not claim
    those effects. A focused regression fires the read failure only after the
    expired numeric pair has actually disappeared, then asserts the surviving
    legacy files and ref, one issue, actual unlink accounting and the cache
    notification. The sibling regression has both exact-owner and unrelated
    prefix cases, preserving a legitimate legacy fallback case as its positive
    control.

    The four affected CLI suites pass **284/284** and the two complete core
    snapshot suites pass **110/110** for this follow-up. The lock witness also
    passes with the awaited form and rejects the await-removal mutant, with the
    temporary source edit restored byte-for-byte.

11. **Shared consumers, ordered ref operations and retry lifecycles:** Before
    deleting an anchor, the coordinator checks the current workspace's own
    active/archived chats, the same-repository locatable active/draining
    workspaces, and the persisted snapshot-consumer directories left by removed
    workspaces. The existing workspace-registration store, scoped to its daemon
    primary owner, records only the Git common-dir key and active/archive
    directory pair, not a live bridge or activation authority. Registry writes
    and reader-side anchor operations are serialized per registry and common
    dir. Reconciler initialization captures the store before a build or disposal
    can discard the old runtime, and registers the then-current active and
    archived consumer directories before applying the first snapshot. Thus a
    blocked retry built with a different session runtime base directory still
    preserves the old directory's recovery evidence. Primary replacements never
    depend on the active primary getter, which transitioning or blocked state
    may make unavailable. Legacy JSON or an
    unknown configuration has no complete history proof and cannot authorize
    removal; neither does missing resolver, blocked/transitioning runtime,
    failed directory inspection, or unavailable registry/topology state.
    - Capture, prune and archive moves form anchor check, write and deletion
      operations on a common-dir-keyed in-process serial queue. Membership
      changes first persist their consumer directories and then change live
      state in the membership lane. An intent is pending until that whole
      mutation finishes or fails, so an arriving registration is not hidden by
      an earlier directory scan. A missing Git backend is unknown rather than
      proof of a non-Git workspace and marks history incomplete. This remains
      process-local coordination, not a cross-daemon filesystem lock.
    - Before an otherwise authorized unanchor, save the existing Git object
      name. If another membership intent arrives during the asynchronous
      `update-ref -d`, restore that object before leaving the membership lane;
      the subsequent registration can only proceed after old recovery evidence
      is present again. No saved object name means no unfounded deletion.
      Read/restore failures go to bounded preservation diagnostics or the typed
      partial-prune error rather than being misreported as completed cleanup.
    - A partially age-pruned group may still occupy size budget in the next
      phase. Recompute its files and bytes from the members that actually
      remain, count a group only at its first successful unlink, and carry
      shared-directory discovery failures through the typed partial-prune
      report. Repeated metadata growth or ephemeral `ENOENT` must not double-
      count either real bytes or report counters. Shared-directory inspection
      does not add another workspace's bytes to the local size budget.
    - When removal fails but proves that the checkout remains intact, the
      attempted snapshot pair is redundant. Both explicit-unlink successes
      are required before releasing its newly created detached anchor through
      the shared consumer check. Orphan rollback entry points forward their
      selected runtime CWD rather than deriving authority from a service root
      or an unverified sidecar coordinate.

    Linked-workspace regression coverage places a valid legacy pair in another
    registered runtime's archive directory. A local-only control loses its
    ref; the registry-backed check keeps it, and the real detached base still
    restores tracked edits, tracked deletion and untracked binary content
    after aggressive Git GC. Core's legacy-prune/GC case likewise locates the
    surviving pair only through `withSnapshotConsumers`. A registration begun
    while Git deletion is pending restores the captured object before that
    registration publishes, then also verifies actual post-GC recovery. Separately, failed-attempt
    coverage verifies ref release with no survivor and ref preservation with
    a legacy survivor. The two complete core snapshot suites pass **114/114**
    for this increment. Unit fault injection is not presented as real OS
    permission denial or multi-daemon synchronization; exact-head daemon
    verification remains a separate execution requirement.

12. **Recovery bookkeeping versus trust containment:** An inability to persist
    initial consumer directories must not preserve an old trusted runtime after
    a known trust decrease. Mark that registry's history unavailable in memory,
    best-effort persist `complete:false`, and report the original error. Further
    policy application may contain a trust decrease, but may not perform a trust
    increase. A blocked retry or replacement activation still needs membership
    history storage; a persistent write error leaves it blocked with no current
    runtime rather than skipping registration or preserving the old authority.
    If the latest policy revision changes before activation while the history is
    unavailable, carry that revision forward but stop the replacement and leave
    it blocked for a fresh plan. Do not rebuild the candidate under a new trusted
    decision. A known history retains the existing retry-and-replan behavior.
    There is no claim that an incomplete history becomes complete automatically.

    After quarantine disposal, an adapter `completeDrain` failure is recorded
    independently. It does not prevent the registry's `completeDrain` and removal
    notification, and the aggregate quarantine result still reports the adapter
    failure. A regression removes this catch and observes the registry callback
    disappearing; the restored implementation completes both independent
    responsibilities.

    Additional review gaps have explicit negative controls. A captured
    non-disposable empty directory that is removed, as well as a fresh empty
    directory absent from capture, must fail delta verification; the initial
    unchanged checkout uses its actual captured branch and verifies true. A
    whole pair disappearing between scan and unlink contributes only capacity
    credit, not reported unlinks or groups, while the later referenced pair
    survives and the released detached ref is queried directly. The adapter
    physically removes the pair before returning ENOENT, rather than leaving the
    artifacts behind to trigger a misleading post-delete preservation check.
    These tests are deterministic filesystem adapters, not claims of a real
    cross-process race, cross-daemon synchronization, or OS permission denial.

13. **Follow-up lifecycle hardening:** A registration acquires its pending
    consumer intent after canonicalizing its repository and before creating the
    runtime, writing registration state, or awaiting publication validation.
    The intent is unresolved until Git identifies its common directory; a
    resolved intent protects only that common directory. Anchor cleanup may
    conservatively defer for an unresolved intent, but releases its current lock
    and anchor operation before waiting. Once the intent resolves, it reevaluates
    unanchoring against the resolved repository instead of retaining a ref solely
    because an unrelated repository was busy. This is in-process coordination,
    not a multi-daemon or filesystem lock.

    Successful initialization writes do not by themselves prove complete
    history. The trust reconciler reads its persisted completeness afterward:
    unavailable or incomplete history prevents a trust increase while a known
    safe decrease still drains and disposes its old runtime. A `parent-process`
    runtime without an optional `effectiveEnv` uses the actual process
    environment; an overlay without one does not inherit host paths. A non-Git
    workspace has no snapshot ref and produces no spurious preservation warning.
    File-only archive and unarchive moves also continue when the Git executable
    itself is missing, while genuine ref or storage errors still preserve
    anchors or return a typed partial-prune error.

    A failed restore of an existing ref is retained by registry, common
    directory, and ref. The next membership operation retries that restore
    before recording consumers or publishing a runtime. A different, stale, or
    failing registration cannot publish with the old ref missing. If consumer
    recording fails after runtime disposal, quarantine retains a process-local
    disposed marker and retries finalization only for the same registered
    runtime; workspace deletion propagates the error rather than reporting a
    false success, and preserves the committed-removal retry context. This
    in-memory retry marker is not a promise of quarantine recovery after a
    daemon restart.

    The registration tests cover a held publication validation, an unrelated
    known repository intent, and an unresolved intent becoming known. They
    observe real refs and detached objects before and after aggressive Git GC,
    not just callback counts. The restore-failure control also runs through a
    real temporary Git executable. Removing the queued restore makes the same
    witness observe a missing ref before publication. These route and filesystem
    witnesses supplement, rather than replace, full built-daemon HTTP, restart,
    and restore checks on the eventual submitted commit. Multi-process anchor
    exclusion, native non-Linux behavior, and recovery from unknown archive or
    incomplete history remain outside the claimed guarantees.

14. **Registration failures and history durability:** A consumer-intent
    probe that rejects registration releases its unresolved or repository-bound
    intent. The HTTP registration cleanup covers intent acquisition as well as
    runtime creation and publication, so a failed probe cannot permanently hold
    the workspace's in-flight operation or the daemon's active-operation count.
    Other Git errors reject the request without leaking state. A confirmed
    non-Git backend may release its intent immediately. A genuinely missing Git
    executable instead retains an unresolved intent through runtime creation
    and publication; the HTTP cleanup releases it after the attempt finishes,
    and the safe fallback records incomplete history.

    An absent history store is not proof of an empty consumer set. Its public
    read result is incomplete, including after a previously written store is
    lost. Under the store's write lock, a new store records `pending`
    initialization provenance only when a mutation actually writes the store,
    so an empty no-op preserves first-record eligibility. A pre-existing store
    without history records `legacy`. Store loss with a pending marker, or an
    explicit unavailable-history declaration even with no content change,
    retires it to `legacy`. An ordinary registration may leave the marker
    pending; the next explicit first consumer record may establish complete
    initial history and consumes it as `recorded`. It cannot be replayed after
    the store is lost. Legacy, recorded, missing-history, or unusable marker state
    does not authorize reinitialization. Ordinary updates cannot consume
    pending provenance or declare lost history complete. A recreated store
    remains incomplete even after unrelated registration or ordering adds
    directory entries; the marker is evidence against assuming lost history
    was empty, not a claim that it is reconstructible. A removed consumer's
    anchor must survive deletion and aggressive GC while that history is
    unknown, and become recoverable again through explicit re-registration.

    Once workspace persistence deletion has committed, runtime promotion may
    not recreate that registration until committed-removal finalization has
    completed. The conflict is reported as removal in progress. Retrying the
    deletion preserves its committed context, completes exactly the pending
    cleanup, and does not perform another registration addition.

    Coverage uses a real malformed Git configuration followed by a successful
    retry, the HTTP deletion-failure / promotion / deletion-retry sequence,
    and actual removed-store refs with aggressive GC and restoration after
    re-registration. It does not infer cross-process atomicity or recovery of
    an unknown archive from those witnesses. These cases start with a complete
    snapshot pair and a detached anchor. They do not make capture-file creation
    atomic with Git ref creation, prove crash recovery before that anchor
    exists, or coordinate an independently invoked `git gc`.

15. **Backend classification, ref restoration, and batched cleanup:** A
    confirmed non-Git workspace has no snapshot refs and follows the repo-local
    silent path. An existing workspace whose Git executable is unavailable is
    instead unknown: file-only registration, archive, and deletion can finish,
    but consumer history is degraded to incomplete. It must not be presented as
    a confirmed non-Git root or leave stale history complete enough to authorize
    another consumer's ref release. Other Git discovery errors remain failures,
    not a license to infer either condition.

    A consumer-history write failure marks the in-memory history unknown and,
    by default, does not turn a successful runtime registration into a destroyed
    runtime that stays registered. The registration/scratch paths therefore
    continue without inventing a complete consumer list. Committed removal and
    quarantine explicitly opt into throwing after their mutation has finished:
    drain completion and removal notifications still run before the original
    storage error is reported. This controls only the history-write path; other
    validation and runtime failures retain their existing error handling. A
    persist-failed unknown marker is not claimed to be crash-atomic or to
    reconstruct lost history after a daemon restart.

    A pruned aggregate or its `WorktreeSnapshotPruneError.cause` retains each
    typed ref-restore failure with its repository, session, ref, and previous
    object. Pending restoration is drained before recording consumers or
    publishing runtimes even when history is unknown. Unknown history prevents
    new unanchoring, but cannot erase an already owed restoration. The original
    pruning error and its partial file counters still propagate unchanged.
    Concurrent per-ref failures are isolated rather than being reduced to an
    arbitrary first error or a bare raw Git exception.

    Batch releases are grouped within a single request by the resolved Git
    common directory, with unresolved repositories kept separate; this is not
    an indefinite Git-root cache. If an identity probe fails and a later inner
    lookup resolves a Git repository, the group stays unresolved rather than
    treating that repository as authorization for release. Each group shares
    one consumer operation and
    its directory-list cache with releases for that repository. Ownership locks
    taken by the original per-session cleanup remain held until that group's
    inspection and restoration work completes, and every deferred release runs
    in `finally`. An ownership-rejected path instead releases its original lock
    without joining the deferred phase. Both record mutations and repo releases
    settle before a batch failure is propagated, so draining or cleanup errors
    do not strand deferred ownership locks. A common directory captured for
    grouping is verified again under the repo lock; if it changed, that group
    must not release against a different repository. Directory reads are cached
    only within one consumer operation:
    a retry after unresolved membership intent clears the cache and reads again
    so a newly captured pair cannot be erased by stale listings. Refs are still
    checked individually against live snapshot members and the membership
    guard. These guarantees concern cooperating daemon operations, not arbitrary
    writers in other daemons or an independently scheduled external GC.

    Creating a required detached anchor is part of the destructive-cleanup
    safety condition, not a best-effort decoration. Failure to create that ref
    propagates before `removeUserWorktree`, preserving the checkout and rescue
    snapshot. The new real-Git witnesses cover detached anchor-write failure,
    actual ref deletions followed by typed restore failures, and fresh captures
    during a retry. They supplement real store writes, ownership checks, and
    eventual built-daemon verification rather than promising atomic capture and
    ref creation or unknown-archive recovery.
