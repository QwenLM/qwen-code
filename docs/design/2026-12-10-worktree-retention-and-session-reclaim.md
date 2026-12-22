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

### 3.5.4 Post-Merge Review Follow-up Hardening

Landed separately after Slice 2 merged, closing the six non-blocking review findings raised on that PR:

- **Same-repo trust veto on the unique-root path:** `evaluateSharedRootCoordination` now refuses before returning `unique` when any same-`repoTop` sibling is untrusted. A sibling that loses trust drops its workspace settings layer, so its effective root can fall back to the default and leave the remaining trusted holder as the sole holder of a custom root while the untrusted sibling's sidecars still name checkouts under it. This makes the repo-level trust invariant claimed in §3.5.3 point 4 actually enforced on the independent-sweep path, not only in the coordinated branch.
- **Single shared fail-closed predicate:** `repoSiblingsSweepable` and `rootHoldersSweepable` are now the one fence definition, delegated to by scheduler pre-computation (`computeCoordinatedSharedRoots`), per-scope evaluation (`evaluateSharedRootCoordination`), pre-removal re-verification (`verifyCoordinatedSharedRootUnchanged`), and the locked pre-capture sibling re-check in `removeRetainedCheckout`. The pre-capture check re-reads sibling settings through `refreshSiblingRetentionSettings` and applies the full fence, so a sibling losing trust after admission vetoes removal **before** spending a snapshot capture instead of only at the post-binding physical gate.
- **Unique-root sibling lifetime and cleanup:** each scope retains its admitted same-`repoTop` sibling descriptors. The unique physical gate rejects any admitted-workspace-id drift, including a sibling removed by `completeDrain`, and computes the union of admission-time and fresh active/archived `chats/` directories. That same union governs the final ownership scan and all later rejected-binding/redundant-snapshot cleanup, so a contested sibling record preserves both the checkout and its attempt snapshot pair; an uncontested refusal still discards only the redundant pair.
- **One pinned checker per removal:** `removeRetainedCheckout` builds `createPinnedAcrossHoldersChecker(effectiveHolders)` once and reuses it at all three call sites (entry, `beforeRemoval`, `beforePhysicalRemoval`); the one-shot `isSessionPinnedAcrossHolders` wrapper is removed. Freshness is unchanged because `isSessionPinnedStrict` re-reads state on every call.
- **Single import path for scheduler symbols:** the `getActiveRetentionSchedulerCountForTesting` / `triggerWorktreeRetentionSweep` re-export block is dropped from `worktree-retention.ts`; tests import them from `worktree-retention-scheduler.js`, matching the production archive path.
- **Probe contracts pinned by tests:** the within-limit case now spies on `readSessionPrsDetailed` and `worktreeHasWork` and asserts neither is called (the zero-probe contract of §3.5.2), and a new case makes the dirty probe reject for a clean terminal-PR candidate to pin the fail-closed partition: that candidate stays in the active tier, the sweep continues with `issues: []`, and the older active session is still evicted.
- **Ratchet regression from the merged slice repaired:** the merged slice had pushed `sessionService.ts` two lines past the ceiling it previously met exactly, turning the `ts-file-size-ratchet` gate red on `main`. The two-state worktree sidecar cleanup body moved into `worktree-snapshot-prune.ts` as `removeWorktreeSidecarsAndSnapshotsSync` — the module that already owns snapshot lifecycle cleanup — leaving the session service a single delegating call. Behaviour is preserved (missing sidecars stay silent, other unlink failures warn without aborting, snapshot pairs are still removed per state). The `sessionService.ts` ceiling was lowered from `7339` to `7324` in that follow-up, so the recovered headroom cannot be silently re-consumed; the tree at `804ea8b5` measured `7321` lines against that `7324` pin and `85143a62` measured `7323` (a `+1` line edit to `7322` still passes, while growing past the pin to `7325` fails `node scripts/ts-file-size-ratchet.mjs`). At `804ea8b5` the ratchet passed with `4213` production files measured and `35` pins; `85143a62` measured `4245` files after the merged main lineage (§5.10), and the latest snapshot (§5.11) measures the same `4245` files and `35` pins.

### 3.5.6 Durable ownership after workspace removal

The admission-time sibling list alone is insufficient: `completeDrain` removes a workspace from the registry but deliberately leaves its transcripts and worktree sidecars on disk. On the next sweep, and after a daemon restart with only the surviving workspace, fresh discovery would otherwise forget the removed workspace's `chats/` directories and permit deletion of a checkout they still reference. A process-local cache cannot close either window.

1. **Durable claim format.** Before completing a workspace removal, the daemon scans the removed runtime's active and archived strict worktree records. For each still-existing referenced checkout, it writes a versioned `<checkoutGitDir>/qwen-retention-claims/<sha256(workspaceCwd + NUL + sessionId + NUL + nonce)>-<sha256(sidecarDirs.join(NUL))>.json` claim — the second hash binds the ordered source sidecar-directory list, and `readClaim` rejects any basename that does not match both recomputed parts — containing the source workspace, session id, canonical checkout path, both source `chats/` directories, and a per-drain nonce. These files are in the per-worktree Git administrative directory, not the tracked work tree: they do not mark a checkout dirty and do not survive its successful physical removal. Capture uses a bounded optimistic stability fence: write the read snapshot, re-read both archive states, and retry any changed set or record (up to three times); continuing churn aborts removal rather than silently skipping a moved record.
2. **Removal transaction and rollback.** Normal dynamic removal performs this write after its admission/busy checks and before unregistering the workspace. Managed quarantine writes before dispose/completeDrain. Forgetting a persisted registration does **not** freeze, unload, or terminate an active runtime or its sessions: it records initial claims, forgets persistence, and keeps that runtime advertised and usable until restart, as the public protocol promises. A committed forget is also retained as a pending-shutdown marker. After every bridge has shut down during daemon drain, `flushPersistedForgetClaims()` performs one final stable capture before restart; a capture failure joins the lifecycle error aggregate instead of permitting a silent lossy restart. A failed store deletion or 404 rolls back only their own nonce and leaves that still-active runtime alone, with no drain state to re-open. Because the nonce is part of the claim filename as well as its content, a repeated forget or normal runtime removal can never atomically replace an earlier committed claim: it creates another nonce path, and failed rollback can remove only the writer's own files. An explicit runtime `DELETE` still performs its own normal drain and snapshot capture; failed retries preserve the pending-forget marker and all other committed nonce-owned claims. Claim directories must be real directories beneath the resolved checkout gitdir; the JSON file is small, regular, one-link, no-follow, atomically replaced with mode `0600`, and validated again when read. A write or validation failure prevents the logical removal from completing. A cancelled/failed drain removes only claims carrying that drain's nonce; a valid later writer or claim is not deleted, and failed rollback leaves conservative protection rather than weakening it.
3. **Read-side ownership.** Every ownership verification, including the advisory candidate gate and both final physical gates, resolves claims from the checkout gitdir. A readable live claim preserves the checkout even with no current sibling registry entry and after a fresh registry is constructed for restart. Missing claim directories mean no history; unreadable gitdirs, corrupt claims, unsafe claim paths, read errors, or unreadable source sidecars preserve instead of making absence look authoritative.
4. **Stale-claim release.** A claim does not pin a checkout forever. The reader rebuilds the source active/archived sidecar index. For claims that are not deferred by the live-source rule in §3.5.7, every source record is foreign to the candidate workspace, so even a supersession tombstone there remains ownership proof instead of earning a direct-predecessor/liveness rebate. Only after no source record (including such tombstones) still claims the checkout may it unlink the claim and make the session eligible again. Stale-file unlink failure and ambiguous replacements remain preservation cases.
5. **Early-snapshot preservation.** The unique path carries both admission and freshly discovered sibling directories into rejected-attempt cleanup before any early physical-gate refusal. `scopeDiscovery` starts each physical gate as `unread`, so a deterministic controller stop keeps its normal rollback rules. It becomes `uncertain` before calling discovery, resets any previous successful `fresh` state, and only then can a missing result or thrown error block both rejected-binding and snapshot cleanup for unique **and coordinated** paths. A clean error propagates as `failed` with failure backoff, while a clean refusal is `skipped`; a completed result becomes `complete` and permits normal cleanup. Thus an unknown rival never becomes a reason to discard the pair, but a discovery exception is not hidden as a silent skip either. `beginDrain`/`sharedWithNonActive` therefore retains an existing sibling-record snapshot pair in the same way as `completeDrain`; uncontested refusals still discard only the redundant pair.
6. **Upgrade boundary.** The durable writer protects removals performed by the new version. If an older version already removed a workspace and no runtime or persisted claim remains, its former directories cannot be reconstructed from an empty registry. Such legacy checkouts need an explicit ownership review before the first upgraded sweep; no fictitious tombstone is manufactured and the existing session-record formats are unchanged.

### 3.5.7 Live-source deferral, filesystem integrity, and host-owned finalization

The initial durable-claim implementation still left an active workspace entangled in reputational disputes caused by its own pending claim, an ACP caller without a live-source predicate, a pending-removal retry that bypassed admission gates, and two independent shutdown owners. This follow-up keeps the original unclaimed-workspace and foreign-workspace protections while closing those transitions:

1. **Activation is scoped, not path-name coincidence.** A claim delays taking ownership only when its canonical source workspace matches the candidate's canonical owner workspace and the _current_ registry still resolves that source as active. A foreign, unknown, draining, transitioning, blocked, or removed source continues to protect the checkout. This prevents a live workspace from self-pinning and preventing its own retention. Actual HTTP session deletion supplies a registry-backed probe; ACP mounts also provide one, with a secondary mount requiring the current runtime object, not a stale generation. Primary retirement uses generation replacement, not an invalid primary `beginDrain`. A last persisted-registration forget retains `restartRequired: true` and an active runtime until restart; removing an alias while another active registration remains creates no removed-workspace claim and no pending final drain.
2. **Writes are stable compiler-independent facts, not process-local caches.** The writer captures active and archived strict worktree records, acquires every involved checkout ownership lock in canonical-path order, publishes versioned nonce-keyed claims into the real checkout gitdir, re-reads both sidecar states under those locks, and requires equality before returning. A changed record set, content, archive move, or unstable result aborts after at most three attempts. Only paths belonging to the writer's nonce can be rolled back; a committed earlier claim never becomes collateral damage. The locks synchronize cooperating in-process cleanup and archive operations. They are not claimed to be an inter-process mutex for arbitrary hosts editing Git state.
3. **Reading also proves identity and containment.** Claims must have two absolute sidecar paths, an absolute workspace and checkout path, a canonical checkout matching the current candidate, and a payload whose workspace/session/nonce tuple **and ordered sidecar-directory list** hash to the actual filename. Invalid types, oversized data, symbolic links, hard-linked claims, cross-checkout claims, or a changed parent identity fail closed. Directory enumeration is tied to the opened directory on Linux through `/proc/self/fd`, with normal identity comparisons otherwise. A directory that was not present when first opened means no historical claim; an already-open directory that subsequently disappears or changes identity is unsafe, including an empty replacement. On Linux, descriptor-relative file operations prevent a renamed nominal directory or replacement symlink from redirecting writes, rollback, or stale unlink into another directory. Other platforms have identity checks rather than the same descriptor-relative guarantee and are not claimed to have identical race coverage.
4. **Cleanup rechecks at the physical-removal boundary.** Explicit session deletion performs the final ownership check in `executeWorktreeCleanup.beforePhysicalRemoval`, after snapshot capture and repository/workspace qualification checks. The post-delete mode may accept absence only for the explicitly deleted session's own sidecar and marker. It still rejects competing markers, corrupt or unreadable records, live/pinned sessions, foreign and unknown claims, invalid roots, and registered nested workspaces. This mode is not permission to ignore another session that now owns the checkout. Both REST and ACP session-deletion paths use exactly that final gate, so a foreign claim published after the advisory read cannot be truncated by the later physical removal. Claim file open is nonblocking: a FIFO introduced between `lstat` and `open` is rejected by the opened-descriptor type/identity check instead of hanging session deletion, retention draining, or an update restart.
5. **Removal and retry preserve logical ownership.** Ordinary removal and pending-forget retry retain pending membership across capture failure while re-executing all idempotent admission gates before commit. A registry already in `draining` can prove that this is a continuation, but cannot prove the controller or ACP mount had actually been drained. A failed gate cancels only successfully entered gates on an initial or pending-forget retry attempt. Managed quarantine marks claims committed after registry-generation commit and before disposal/complete-drain; once that generation is irrevocably closed, a later dispose failure can no longer justify deleting the sole durable protection and pretending the workspace is active again. Aggregate failures are reported only after in-flight cleanup, including rollback where that rollback is still allowed. Fresh sibling discovery merges active and historical directories only for the current `repoTop`, so a corrupt sidecar in an unrelated repository cannot veto cleanup here; an active late sibling is also visible to coordinated rejected-attempt snapshot cleanup.
6. **One host owns bridge shutdown, and finalization follows it.** The serve host disposes workspace bridge runtimes with `daemon_shutdown`, awaits remaining bridge/process-registry shutdown, and only then invokes the workspace-management finalizer with any bridge-related shutdown errors. `finishDrain({ bridgeShutdownErrors })` deliberately performs no second bridge shutdown; it flushes final pending registration-forget claims and preserves unknown-shutdown refusal semantics. The default server-managed lifecycle retains its direct shutdown path. An external lifecycle owner must call this finalizer after its own bridge disposal rather than receive an implicit second close. Because the finalizer now follows the process-registry wait, it cannot photograph records while those processes are still being torn down. A failure of pending-flush isolation or an unresolved bridge/pending-workspace shutdown becomes `WorktreeRetentionFlushError`, nested in ordinary lifecycle aggregates as needed, and blocks the best-effort update-restart fallback. An alias-only forget, successful final capture, or ordinary tolerated failure outside that pending set does not acquire the new fatal restart gate.

7. **Registration publication is serialized with checkout cleanup.** Publishing a workspace acquires the same canonical checkout ownership ops for every strict worktree-marker ancestor of its cwd, in sorted order, then re-checks that the workspace directory still exists before `registry.add`. Explicit session deletion also consults the registry's nested-workspace containment at the ownership gate, so a checkout holding another registered workspace is preserved even when no claim or sibling sidecar names it. A registration that loses the race to a completed cleanup fails instead of publishing a ghost root.
8. **Snapshot pruning re-reads live bindings.** Before pruning, the pruner rebuilds the set of `worktreeRemoved.archiveKey` references from the current active/archived sidecars and unions it with any caller-supplied references. A binding written by the current sweep is therefore not treated as an orphan because the caller's pre-capture set was stale. An unreadable sidecar aborts pruning rather than silently dropping unknown references.
9. **Ordinary shutdown can retry a failed final capture.** When a pending registration-forget final capture fails, the host rejects the in-flight close promise (rather than leaving it pending), keeps the listener available, and does not exit. A later signal or update-restart attempt re-enters a fresh drain and can succeed after the storage fault is repaired. The real daemon rig verifies first SIGTERM preserves listener/checkout, repair plus second SIGTERM persists the claim, and a restarted daemon still preserves the checkout.

Claim payload schema and the configured retention tiers remain unchanged; the claim filename is now the concatenation `<sha256(workspaceCwd + NUL + sessionId + NUL + nonce)>-<sha256(sidecarDirs.join(NUL))>.json`, so it binds the ordered sidecar-directory list as a second hash component rather than folding it into the first. The strict reader accepts valid versioned nonced claims already written by this branch; malformed data which the writer never legitimately emitted is preserved, not silently discarded. Older installations that removed workspaces before durable claims existed still require explicit ownership review and do not receive invented tombstones.

### 3.5.8 R3/R4 review closure

The durable-ownership review and follow-up verification left six reachable gaps, now closed without weakening the fail-closed direction:

1. **Quarantine capture failure is reversible before commit.** Managed quarantine cancels the registry drain when claim capture fails before `commitDrain`; only a committed generation keeps its claims through a later dispose failure.
2. **Explicit deletion does not self-pin on its own sidecar.** The claim reader canonicalizes `currentWorkspaceCwd`, exempts the exact sidecar paths under deletion, and retires a stale claim only after a confirming second sidecar scan in reverse directory order (`[archived, active]` after `[active, archived]`). This closes the single archive/unarchive move window; it is not claimed as a kernel-atomic lock against an external process continuously moving files back and forth across repeated scans.
3. **Re-registration retires forgotten claims.** Publishing or promoting a workspace cancels its pending-forget marker and acquires sorted ownership locks before removing its own removed-workspace claims, so a forget followed by re-registration before restart does not latch protection.
4. **Deterministic opt-out clears a rejected binding only on an unchanged admission topology.** `admittedRuntimes` is captured at scope admission (before acquiring the cleanup lock). When `maxRetained` becomes 0 after binding and every registry entry remains `active` with the exact `admittedRuntimes` set, the rejected attempt binding is cleared while the attempt snapshot pair is preserved; any workspace joining, replacing, draining, or departing since scope admission keeps discovery `uncertain` and protects both the binding and the contested snapshot pair.
5. **Pending-forget retry keeps its marker and rolls back.** A refused `beginDrain` or failed store write keeps the pending marker, rolls back the drains opened by the attempt, and replays admission gates on retry, so the runtime returns to active and is not stranded in a permanent 409.
6. **Per-app pending-forget isolation and shutdown extraction.** `persistedForgetAwaitingRestart` is scoped per `registerWorkspaceManagementRoutes` instance rather than module-global, so separate serve apps cannot contaminate each other's `hasPendingForgetClaims()` or `finishDrain()`. Host bridge shutdown and retention drain finalization are extracted into `workspace-shutdown.ts`, keeping `run-qwen-serve.ts` below its ratchet ceiling after merging `origin/main`.

### 3.5.9 R5 review closure

The follow-up review (`6311835568`) and sandboxed verification surfaced four critical bugs and nine hardening items, all closed here:

1. **Locked sidecar re-read propagated to destructive cleanup (R4-1).** Removed the shadowing `const current = sidecar` after the lock re-read in `verifyWorktreeCleanupOwnership`, so `plan.sidecar = current` publishes the locked `worktreeBase`, `carriedEntries`, and related fields into snapshot capture and cleanup metadata.
2. **Post-registration stderr logging cannot abort publication (R4-2).** Wrapped `writeStderrLine` in `retireForgottenWorkspaceClaims`'s catch block so an EPIPE/closed stderr never rejects an already-registered `publishOwnedRuntime` or skips `runtimeAdded`.
3. **Registration containment closes marker-removal and vanished-directory races (R4-3).** Exported `listActiveWorktreeOwnershipRoots()` from `worktree-ownership-op.ts` and converged on `(marker ancestors) ∪ (active ownership roots covering canonicalCwd)` with `canonicalizeExistingAncestor`, followed by an unconditional `fs.stat(canonicalCwd)` directory check. Concurrent cleanup unlinking `.qwen-session` before subdirectories still serializes and rejects vanished roots, while present unmarked directories publish normally.
4. **Snapshot pruning tolerates benign `nlink === 2` crash residues and concurrent disappearances (R4-4).** Switched `readCurrentReferencedArchiveKeys` to the lenient `readWorktreeSession` with `onInvalid`, preserving `worktreeRemoved.archiveKey` references on `nlink === 2` link-then-unlink residues while aborting with the full `sidecarPath` on genuinely corrupt or unreadable sidecars.
5. **Reader handle safety, capture transient retries, and clean retry semantics (R4-8, R4-10, R4-12).** Moved `claimDirectory.entries()` inside the `try/finally` that closes `claimDirectory`; added `[5, 10, 20]` ms backoff retries in `readStableSnapshotCandidates` for non-permanent strict-read failures (sharing `PERMANENT_SIDECAR_CORRUPTION_REASONS` from `worktree-sidecar-index.ts`) and included `sidecarPath` in errors; removed the three dead `persistedForgetAwaitingRestart.add(runtime)` lines in `DELETE /workspaces/:workspace` failure branches because the entry never deletes the marker until `convergeCommittedRemoval`.

### 3.5.10 R6 review closure

The round-5 sandboxed verification at `804ea8b5` measured one new High finding, one flaky changed test file, and two evidence corrections. All are closed here, plus one regression that this round's CI attribution surfaced:

1. **Benign crash residue no longer aborts durable-claim capture (Verify Finding 1).** R4-4 taught snapshot pruning to tolerate the documented `nlink === 2` link-then-unlink residue, but claim capture still read through `readWorktreeSessionStrict` and threw `unsafe sidecar file type`, so `DELETE /workspaces/:id` returned 500 and the shutdown flush wrote no claims for that workspace. The retry loop and the residue fallback now live in one shared `readSidecarForDaemonDecision` helper in `worktree-sidecar-index.ts`: transient strict-read states are retried at `[5, 10, 20]` ms, and a residue that survives them is read through the lenient `readWorktreeSession`, which still `lstat`s the path and refuses symlinks and non-regular files itself. The fallback therefore applies the lenient reader's contract — a regular file with valid content — rather than an exact `nlink === 2` ceiling: the documented crash shape is the motivating case, and a higher link count with valid content is equally safe because identity is re-fenced and destructive decisions re-validate ownership. The helper keeps the strict reader's total contract — the lenient reader's I/O and inconclusive-identity throws become a named `invalid` record instead of escaping into callers that screen states rather than catch. Claim capture, cleanup preclassification, the locked ownership re-read, the sibling scan, and the sibling index all use it, so one crashed session creation no longer disables reclamation for its whole workspace. The archive-move lock deliberately keeps its own strict, retry-only inspection: a record mutation must fail closed on an unsafe sidecar rather than proceed, and a committed case pins that for `nlink === 2`, so the residue tolerance is scoped to the decisions where a benign residue would otherwise permanently disable the decision.
2. **The concurrent-publication fixture is deterministic (flakiness gate).** The containment serialization test asserted a fixed `first, second` publication order, but two publications started together race through their async marker walk and reach the FIFO ownership tail in either order: 200 repeated pairs at the previous head produced 193 `first,second` and 7 `second,first`, with zero lock leaks. The fixture now starts the second publication only after a transparent `importOriginal` wrapper observes the first caller's synchronous enqueue, so the order assertion is preserved and deterministic (200/200 identical, still zero leaks).
3. **The post-drain busy refusal has its own witness (Verify "Not covered").** The existing pending-forget busy case is refused by the pre-drain admission gate, so it never reached the later `workspace_busy` branch that runs after the registry/controller drains started. A new case makes activity appear only between the two gates and pins that the reversible refusal rolls the drains back, keeps the runtime active, and preserves the pending-forget marker for a successful retry.
4. **Worktree containment does not gate the virtual Conversations root (CI regression, A/B attributed).** `Linux unit tests (shard 2/2)` failed `server.test.ts > passes the boot-resolved export channel (desktop)` with 503 instead of 200. Local A/B: the head arm reproduces both variants and logs `Conversations runtime boot failed … <- workspace directory vanished before registration`; reverting this PR's modified CLI production files to the merge base passes with zero such lines. The R4-3 existence gate was applied to every `publishOwnedRuntime` provenance, including the daemon-owned `live-conversation` root, which is not a worktree checkout and whose integrity is already pinned by `revalidate()`'s device+inode identity (`createConversationRootIdentity` mkdirs and validates it before publication). That call site now skips worktree containment for `live-conversation`, matching the two provenance exemptions already in the same function; the containment function's contract and every other registration path are unchanged.
5. **Evidence corrections.** The 21-file matrix total is 621 cases, of which the platform-gated `preserves a hidden sparse deletion with non-UTF-8 directory bytes` case skips on filesystems that reject non-UTF-8 directory bytes (`EILSEQ`/`EINVAL`/`ENOTSUP`): this machine's tmpfs lane runs it (621 passed, 0 skipped) while the verification lane measured 620 passed, 1 skipped. The ratchet's production-file count is measured at the PR head's merge base (4213); a lane whose base tip is newer measures more main-lineage files (4216), which is not a PR delta.

### 3.5.11 R7 review closure

Round 6's review posted fifteen findings (three Critical, twelve Suggestion). All are addressed here except one disclosed witness gap.

1. **An aborted update restart keeps its listener.** `closeDaemonForUpdateRestart` accepts and forwards `deferCloseUntilDrain`, and the host passes the same pending-forget predicate the SIGTERM path uses. Previously the abort threw after `closeListener()` had already run in the same `Promise.allSettled`, leaving a daemon that neither restarted nor accepted connections while the client had already received 202. A successful flush still closes the listener before `execve()`.
2. **Descriptor-relative claim traversal is Linux-only.** The darwin/BSD `/dev/fd/<fd>` arm is removed: fdesc resolves only the numeric entry at its mount root and binds the resulting vnode to an error, so every child path was unopenable even though opening the descriptor alone succeeded. Those platforms take the path-based fallback, where `assertIntact()` still fences dev/ino identity. The fallback degrades rather than throws.
3. **A `git` spawn failure is not a vanished checkout.** Claim capture decides the skip by `lstat`ing the checkout itself and continues only on `ENOENT`/`ENOTDIR`; every other `resolveCheckoutGitDir` failure aborts the capture. A missing `git` on the daemon's `PATH` previously produced the same `ENOENT` as a removed worktree, so the capture resolved with an empty claim set and the removal committed while protecting nothing.
4. **Claim evaluation cannot escape the ownership gate.** The call site converts a rejection into a blocking reason, never `undefined`, so the session-record delete this function documents as never blocked stays unblocked.
5. **Gitdir resolution is filesystem-only in the common case.** A linked worktree's `.git` file (`gitdir: <path>`) or a main repository's `.git` directory proves the root without spawning git; `runGit` remains the fallback and still refuses a non-root path. The fast path short-circuits only when the resolved directory carries a regular-file `HEAD` (`lstat`, so symlinked-HEAD shapes stay on the fallback) — the signature git itself requires — so a stale or crafted pointer to a non-repository falls through to git instead of publishing claims into an unrelated directory. It does not replicate git config overrides: a per-worktree `core.worktree` naming another directory is caught only by the fallback (§5.11). This removes two `rev-parse` spawns per checkout per verification from both the ownership and the retirement paths, and retirement now treats an unresolvable checkout as "nothing to retire here" silently, reserving the loud failure for a claim directory that exists but cannot be read.
6. **The disabled opt-out reclaims its own snapshot pair.** With retention off no sweep will ever prune, so the `disabled` branch runs the same ownership-re-proving discard gate as the generic path, in the same order (binding gone before the pair is dropped).
7. **The disabled classification compares registry entries, not scopes.** Retention scopes omit workspaces with no Git root, so a plain-directory workspace made the topology equality permanently false and stranded the attempt binding. The comparison now uses the `workspaceId → runtime` map captured at admission.
8. **Fresh discovery unions sibling directories instead of replacing them**, keeping admission-time non-active siblings in the set that governs the final authoritative ownership scan, as §3.5.4 requires. The load-bearing inclusion is `mergeRepoSiblingDirs` collecting fresh scopes' `nonActiveRepoSiblings`: dropping it reds five named existing cases. The union term itself, the inner merge in `freshUniqueSiblingSidecars`, and the admission-time inclusion in `collectRepoHistorySidecarDirs` each survive their own mutation because the fresh-side merge re-adds the same directories; they are kept as the documented contract and local defense-in-depth, not as independently load-bearing mechanisms (§5.11).
9. **Fixture honesty.** The late-sibling state assertions moved out of the capture mock (whose rejection production swallows), and the containment tests key their held lock with `fs.realpathSync` as the ownership module requires, so a symlinked `TMPDIR` no longer bypasses the serialization under test.
10. **Wiring witnesses.** The REST session delete now has a route-level case asserting both ownership gates are supplied and live; the daemon close path has a case asserting the deferral is forwarded and a retention-flush rejection surfaces without force-exiting. The double-SIGTERM retry remains covered by the real `--retry-signal` daemon chain rather than in-process, because the lifecycle controller short-circuits a repeat close.
11. **The result-equivalent tolerant read is reverted.** The `ownSidecarRemoved` site keeps strict inspection: the caller already unlinked its sidecar, so a present record is a race rather than the benign crash shape, and the tolerant read changed only the refusal's wording.
12. **Documentation corrected in both languages.** The claim filename recipe is the two-hash concatenation the writer emits and `readClaim` validates; the R6 mutation ledger says eleven new witnesses (12 + 1 + 11 = 24); and the residue fallback is described as the lenient reader's regular-file contract rather than an exact `nlink === 2` ceiling.

## 4. Constraints, Risks, and Mitigations

| Risk                                                                                        | Mitigation                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Downgrading to an older binary encounters a v3 delta snapshot                               | Schema version bumped to `3`; older builds explicitly reject unknown versions instead of silently mis-verifying. New builds support both v2 and v3.                                                                                                                                                                                                                        |
| Detached commit referenced by a delta snapshot gets pruned by `git gc`                      | Anchor unreachable detached `headCommit` under `refs/qwen-worktree-snapshots/<sessionId>` before removing the checkout; remove ref when session/snapshot is deleted.                                                                                                                                                                                                       |
| Force-added ignored files (e.g. `git add -f dist/forced.txt`) become ignored after restore  | Delta verification checks every path in `known.files` and every directory in `known.directories` directly on disk in addition to `git status`.                                                                                                                                                                                                                             |
| Snapshot pruning removes a fresh orphan or in-flight capture                                | Enforce a 10-minute `mtimeMs` grace window and use file `mtimeMs` (not filename timestamp), keeping freshly written test fixtures and in-flight captures untouched.                                                                                                                                                                                                        |
| `ts-file-size-ratchet` ceiling on `gitWorktreeService.ts` (`6079`) and `server.ts` (`4962`) | Place new disposable-path logic in `worktree-disposable-paths.ts` and shared scheduling inside `worktree-retention.ts`; keep `gitWorktreeService.ts <= 6079`, `server.ts <= 4962`, and `sessionService.ts <= 7324`.                                                                                                                                                        |
| Archive trigger deadlocking with `SessionArchiveCoordinator` or worktree locks (Slice 2)    | Trigger the shared scheduler asynchronously only after `archiveDaemonSessions` releases all archive and worktree locks (or via `setImmediate` when `coordinatorLockHeld`), reusing the scheduler's `worktree -> coordinator` lock order.                                                                                                                                   |
| Corrupt `.pr.json` or dirty merged-PR checkout breaking active eviction (Slice 2)           | Read `.pr.json` fail-open (treat invalid/unreadable as no PR info) and check `worktreeHasWork` fail-closed (treat errors or dirty status as standard active tier `1`), only consulting PR/git status when `active.length > limit`.                                                                                                                                         |
| Cross-workspace race or sibling opt-out during coordinated shared-root sweep (Slice 2)      | Require all same-root holders to be registered in the shared scheduler with `limit > 0`, all same-repo siblings active/trusted/valid with distinct `chats/` dirs, merged + fresh locked cross-sibling ownership scans, and `verifyCoordinatedSharedRootUnchanged` before physical deletion.                                                                                |
| `ts-file-size-ratchet` growth of `worktree-retention.ts` & `session-archive.ts` (Slice 2)   | Extract Slice 2 logic into `worktree-retention-priority.ts` and `worktree-retention-shared-root.ts`; the tree at `804ea8b5` measured `worktree-retention.ts` at `1536` lines and `session-archive.ts` at `1609` lines (`85143a62` measured `1567` and `1609`, unchanged at the §5.11 head), both below the global ratchet threshold, without touching `routes/session.ts`. |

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

### 5.3 Post-Merge Follow-up Verification

Covers only the follow-up change of §3.5.4, before durable removal claims. The Slice 1 and Slice 2 counts above stay as recorded for those changes; the execution totals for §3.5.6 are in §5.4.

1. **Initial discriminating cases (4):** unique custom root refused once a same-repo sibling loses trust; coordinated removal vetoed before capture when a sibling loses trust after admission; within-limit sweep performs zero PR-sidecar and git-status probes; a rejecting dirty probe keeps the clean terminal-PR candidate in the active tier while the sweep continues. `worktree-retention-priority.test.ts` remains 15/15.
2. **Additional shared-root discriminating cases (10, bringing `worktree-retention-shared-root.test.ts` to 24 executed cases):** malformed sibling settings after admission produce a clean `report.skipped` entry with no `report.issues` and no capture; a same-repo sibling that does not hold the root loses trust; a unique-root sibling loses trust during capture while its sidecar still names the checkout; a trusted sibling retargets during capture while its sidecar still names the checkout; a unique-root sibling loses trust during capture with no sibling record naming the checkout; and three independent post-admission holder cases make the sibling inactive, set its limit to zero, or replace its runtime while also opting out; and two `completeDrain` cases remove an admitted sibling before capture, with and without a surviving record that names the checkout.
3. **Mutation witnesses (each restored and hash-verified):** the initial four remain as recorded at that earlier verification point — dropping the unique-path trust veto evicts a checkout; reverting the pre-capture check to a holder-`limit === 0`-only form captures once; hoisting tier ranking above the within-limit early return calls `readSessionPrsDetailed` twice; rethrowing from the dirty-probe catch produces a non-empty `issues` array. The eight current-review mutations are also all killed: deleting the settings-refresh catch turns the clean skip into an issue; substituting admission descriptors for the live-sibling veto permits capture after inactivation; dropping the holder-limit arm permits capture after opt-out; replacing workspace-id holder matching with runtime identity permits capture after replacement-plus-opt-out; suppressing the unique physical trust arm removes the checkout even with no sibling record naming it; severing the fresh-directory handoff to cleanup deletes a contested snapshot pair while preserving the checkout; dropping the admitted-id-set check permits removal after `completeDrain` when no sibling record remains; and growing `sessionService.ts` from its 7324-line pin to 7325 fails the ratchet.
4. **Suites and gates (historical snapshot):** at that follow-up point `worktree-retention-priority.test.ts` 15/15 and `worktree-retention-shared-root.test.ts` 24/24 were green, plus the full nine-suite retention/archive/restore set, `npm run build`, `npm run typecheck`, ESLint, Prettier, and the TS file-size ratchet (4125 production files, 35 pins). The shared-root suite now executes 34 cases; the current measurements are recorded in §5.8.

### 5.4 Durable Removal-Claim Verification

Covers §3.5.6 rather than restating the earlier pre-durable totals.

1. **Persistent lifecycle cases (`worktree-retention-claims.test.ts`, historical 7/7; current 20/20 in §5.8):** a removal performed after recording the foreign sidecar preserves the checkout before restart and again behind a newly constructed registry; deleting that source record unlinks the stale claim and allows subsequent reclamation while retaining the newest checkout. Independent cases prove a corrupt JSON claim and a symlinked claim directory containing otherwise valid claims both remain fail-closed, two sequential writers roll back only their own nonces, and an unsafe claims directory fails the drain before writing through it. A foreign supersession tombstone also stays protective instead of being rebated as a predecessor, and a real archived-to-active sidecar move during enumeration is re-read until the claim snapshot and confirmation agree.
2. **Early-cleanup cases (`worktree-retention-shared-root.test.ts`, historical 29/29; current 34/34 in §5.8):** `completeDrain` with a surviving record, `completeDrain` without one, and `beginDrain` during an active capture are independent scenarios. The two record-bearing cases retain both snapshot files, while the no-record case still rejects admitted-id drift yet discards the uncontested pair. A new sibling joining before a failed fresh discovery also preserves its contested attempt pair.
3. **Mutation witnesses (14/14 killed across the durable increments, byte-restored and SHA-256 verified):** the original four cases delete the claim ownership check, force a non-stale result, disable nonce matching, or sever unmatched snapshot cleanup. Five later cases prove that rebating a foreign tombstone deletes its checkout, bypassing snapshot confirmation loses the moved target claim while retaining the unrelated probe claim, ignoring unavailable fresh discovery discards the contested pair, propagating rollback failure stalls `sealAndWait`, and skipping registration-forget rollback leaves a claim after both a 404 and a thrown store error. Final compatibility checks prove that dropping nonce from marker filenames can overwrite a predecessor, treating a failed later discovery as complete deletes a contested pair, downgrading thrown discovery to a pure skip loses backoff, truncating quarantine failure inputs omits the rollback member, and draining an active runtime on forget breaks the active-until-restart contract.
4. **Related suites and gates (historical snapshot):** the 14-file retention/priority/scheduler/shared-root/durable-claim/restore/archive/registration/ownership/workspace-management set totalled 592/592 green on that merged tree, including registration-forget rollback and managed quarantine lifecycle evidence. The merged core sessionService/search suites totalled 356/356 at that point. Current ratchet, file-line, expanded CLI matrix, and core prune counts are recorded in §5.8.

### 5.5 Follow-up closure verification (§3.5.7)

Measured on the follow-up working tree before merge, not on the earlier §5.4 baseline:

- Expanded CLI daemon/retention matrix: 20 files, 601 passed, 0 failed.
- Core snapshot prune suite (`worktree-snapshot-delta-prune.test.ts`): 17 passed, including current-binding preservation and unreadable-sidecar abort.
- Real isolated daemon rig: default durable chain and `--retry-signal` chain both exit 0; the retry chain proves first SIGTERM keeps listener/checkout while capture is blocked, repair plus second SIGTERM persists the claim, and restart preserves the checkout.
- `npm run lint`, workspace `typecheck`, and the TypeScript file-size ratchet pass.

Platform boundary: descriptor-relative claim I/O is exercised on Linux. macOS/BSD use `/dev/fd` but were not real-machine verified here; other platforms fall back to identity checks and are not claimed to have identical race coverage.

### 5.6 R3 closure verification (historical snapshot at `29cf3dd4`)

Measured on the tree merged with `origin/main` `f197feea` before the R4 audit follow-up:

- Expanded CLI daemon/retention matrix: 20 files, 606 passed, 0 failed (shared-root 34/34, durable claims 15/15, quarantine 2/2, pending-delete 4/4, registration-forget 6/6, drain-rollback 4/4, flush-isolation 2/2).
- Core snapshot prune suite (`worktree-snapshot-delta-prune.test.ts`): 17 passed.
- Mutation witnesses: 6/6 killed, each byte-restored and SHA-256 verified.
- Ratchet at that head: 4168 production files, 35 pins; `server.ts` 4957 <= 4962, `sessionService.ts` 7322 <= 7324, `worktree-retention.ts` 1535, `session-archive.ts` 1609.

### 5.7 R4 audit and merge-sync verification (historical snapshot at `79178f70`)

Measured on `79178f70` after merging `origin/main` `7f3d5d9e73a`:

- Expanded CLI daemon/retention matrix: 20 files, 608 passed, 0 failed, 0 skipped.
- Core snapshot prune suite: `packages/core/src/services/worktree-snapshot-delta-prune.test.ts` — 17 passed, 0 failed.
- Mutation witnesses: 8/8 killed (M1–M8), byte-restored and SHA-256 verified.
- Real isolated `qwen serve` daemon rig: 3 chains (default durable, `--retry-signal`, `--reregister`) exited 0.
- Ratchet at that head: 4197 production files, 35 pins (`run-qwen-serve.ts` 11840 <= 11878, `server.ts` 4909 <= 4962, `sessionService.ts` 7321 <= 7324, `worktree-retention.ts` 1536, `session-archive.ts` 1609).

### 5.8 R5 review closure verification (historical snapshot at `804ea8b5`)

Measured at `804ea8b5` (merge base `origin/main` `3f693f4d2b4`):

- **Exact 21-file CLI daemon/retention matrix (621 passed, 0 failed, 0 skipped):**
  - `src/serve/acp-http/worktree-claim-liveness.test.ts`: 2
  - `src/serve/daemon-update-restart.flush-claims.test.ts`: 3
  - `src/serve/routes/workspace-management.drain-rollback.test.ts`: 4
  - `src/serve/routes/workspace-management.flush-isolation.test.ts`: 3
  - `src/serve/routes/workspace-management.forget-claims.test.ts`: 7
  - `src/serve/routes/workspace-management.pending-delete.test.ts`: 5
  - `src/serve/routes/workspace-management.quarantine-claims.test.ts`: 2
  - `src/serve/routes/workspace-management.test.ts`: 169
  - `src/serve/serve-app-lifecycle.test.ts`: 18
  - `src/serve/server-workspace-service.test.ts`: 10
  - `src/serve/server/session-archive.test.ts`: 170
  - `src/serve/server/workspace-shutdown.test.ts`: 3
  - `src/serve/server/worktree-orphan-cleanup.test.ts`: 43
  - `src/serve/server/worktree-registration-containment.test.ts`: 4
  - `src/serve/server/worktree-retention-claim-directory.test.ts`: 11
  - `src/serve/server/worktree-retention-claims.test.ts`: 20
  - `src/serve/server/worktree-retention-priority.test.ts`: 15
  - `src/serve/server/worktree-retention-scheduler.test.ts`: 7
  - `src/serve/server/worktree-retention-shared-root.test.ts`: 34
  - `src/serve/server/worktree-retention.test.ts`: 90
  - `src/serve/server/worktree-sibling-scope-filter.test.ts`: 1
- **Core snapshot prune suite:** `packages/core/src/services/worktree-snapshot-delta-prune.test.ts` — 18 passed, 0 failed (including `nlink === 2` hard-linked residue tolerance with referenced-archive preservation and full `sidecarPath` error diagnostics).
- **R5 mutation witnesses (12/12 killed on green baseline, each byte-restored and SHA-256 verified):** locked sidecar re-read shadowing (R4-1), unguarded stderr in `retireForgottenWorkspaceClaims` (R4-2), dropping active ownership roots in registration containment (R4-3a), gating unconditional `fs.stat` on `heldRoots.size > 0` (R4-3b), reverting prune to `readWorktreeSessionStrict` (R4-4), removing containment lock acquisition (R4-6), removing active-self-claim exemption (R4-7), moving `claimDirectory.entries()` outside `try/finally` (R4-8), dropping `|| continuePersistedDrain` from `persistedRegistrationRemoved` (R4-11), disabling transient strict-read retry in claim capture (R4-12), switching confirming scan from reverse to forward order (Verify F5), and removing sorted ownership locks in `clearRemovedWorkspaceRetentionClaimsForWorkspace` (Verify F6).
- **Real isolated `qwen serve` daemon rig (3 chains, all exit 0 against freshly built `packages/cli/dist/index.js`):**
  1. Default durable chain: registration forget → post-forget live session → repeated forget preserves nonce → bridge shutdown finalizes post-forget claim → restart preserves foreign-claimed checkout → source-record deletion releases stale claim → unsafe claim directory rejects removal without losing workspace → repair and retry succeeds.
  2. `--retry-signal` chain: first SIGTERM keeps listener and checkout while capture is blocked → storage repair + second SIGTERM persists claim → restart preserves checkout.
  3. `--reregister` chain: forget writes claim → re-register retires own claim immediately → SIGTERM shutdown flush does not resurrect claim → restart retains re-registered workspace without stale claim.
- **Repository gates:** `npm run build`, `npm run typecheck`, ESLint, Prettier, diff-scoped `check-test-file-size` (0 red; `workspace-management.test.ts` +27 <= +30), and `node scripts/ts-file-size-ratchet.mjs` pass (**4213** production files, **35** pins). Current line counts: `run-qwen-serve.ts` **11840** <= 11878, `server.ts` **4909** <= 4962, `sessionService.ts` **7321** <= 7324, `worktree-retention.ts` **1536**, `session-archive.ts` **1609**.

Platform boundary is unchanged from §5.5 (Linux descriptor-relative claim I/O exercised; macOS/BSD `/dev/fd` and Windows left to CI).

### 5.9 R6 review closure verification (historical snapshot at `1250d7a250c`)

Measured at `1250d7a250c` (merge base `origin/main` `3f693f4d2b4`):

- **Exact 23-file CLI daemon/retention matrix — 23 files, 633 passed, 0 failed, 0 skipped (633 cases):** the 21 files of §5.8 plus `src/serve/routes/workspace-management.owned-containment.test.ts` (3) and `src/serve/server/worktree-sidecar-residue.test.ts` (7); `worktree-retention-claims.test.ts` grows 20 → 21 and `workspace-management.pending-delete.test.ts` 5 → 6.
- **Per-file counts (junit-enumerated):**
  - `src/serve/daemon-update-restart.flush-claims.test.ts`: 3
  - `src/serve/serve-app-lifecycle.test.ts`: 18
  - `src/serve/server-workspace-service.test.ts`: 10
  - `src/serve/acp-http/worktree-claim-liveness.test.ts`: 2
  - `src/serve/routes/workspace-management.drain-rollback.test.ts`: 4
  - `src/serve/routes/workspace-management.flush-isolation.test.ts`: 3
  - `src/serve/routes/workspace-management.forget-claims.test.ts`: 7
  - `src/serve/routes/workspace-management.owned-containment.test.ts`: 3
  - `src/serve/routes/workspace-management.pending-delete.test.ts`: 6
  - `src/serve/routes/workspace-management.quarantine-claims.test.ts`: 2
  - `src/serve/routes/workspace-management.test.ts`: 169
  - `src/serve/server/session-archive.test.ts`: 170
  - `src/serve/server/workspace-shutdown.test.ts`: 3
  - `src/serve/server/worktree-orphan-cleanup.test.ts`: 43
  - `src/serve/server/worktree-registration-containment.test.ts`: 4
  - `src/serve/server/worktree-retention-claim-directory.test.ts`: 11
  - `src/serve/server/worktree-retention-claims.test.ts`: 21
  - `src/serve/server/worktree-retention-priority.test.ts`: 15
  - `src/serve/server/worktree-retention-scheduler.test.ts`: 7
  - `src/serve/server/worktree-retention-shared-root.test.ts`: 34
  - `src/serve/server/worktree-retention.test.ts`: 90
  - `src/serve/server/worktree-sibling-scope-filter.test.ts`: 1
  - `src/serve/server/worktree-sidecar-residue.test.ts`: 7
- **Platform-gated skip:** `preserves a hidden sparse deletion with non-UTF-8 directory bytes` runs on this machine's tmpfs lane and skips on filesystems that reject non-UTF-8 directory bytes (`EILSEQ`/`EINVAL`/`ENOTSUP`). The §5.8 21-file subset therefore measures 621 passed / 0 skipped here versus 620 passed / 1 skipped on the verification lane; the 23-file total above is 633 on this lane.
- **Core snapshot prune suite:** `packages/core/src/services/worktree-snapshot-delta-prune.test.ts` — 18 passed, 0 failed.
- **R6 mutation witnesses — 24/24 killed on a green baseline, each byte-restored and SHA-256 verified:** the twelve R5 witnesses re-run at this head (R4-1, R4-2, R4-3a, R4-3b, R4-4, R4-6, R4-7, R4-8, R4-11, R4-12 re-aimed at the shared helper, Verify F5, Verify F6) plus R4-10b (early-busy marker deletion), and eleven new ones (12 + 1 + 11 = 24): residue fallback removed (R6-1), fallback swallowing unsafe shapes (R6-1b), claim capture made residue-fatal again (R6-1c), lenient throw escaping the helper (R6-1d), post-drain busy marker deletion (R6-2), the `live-conversation` containment carve-out removed (R6-5) and widened to every provenance (R6-5b), each newly tolerant read site reverted to the strict reader individually — preclassify (R6-3a), locked verify (R6-3c), sibling index (R6-3d) — and the archive lock made to tolerate the residue (R6-3b), which reds both the committed fail-closed case and the new exclusion witness.
- **Flakiness gate closure:** 200 repeated concurrent publication pairs at `804ea8b5` produced 193 `first,second` and 7 `second,first` with zero lock leaks; after arrival-gating the fixture, 200/200 produced `first,second` with zero leaks, and the containment file is green on repeated runs.
- **Real isolated `qwen serve` daemon rig (4 chains, all exit 0 against freshly built `packages/cli/dist/index.js`):** the three §5.8 chains (default durable lifecycle, `--retry-signal` SIGTERM recovery, `--reregister` claim retirement) plus a new `--residue` chain that hard-links a live sidecar to `nlink === 2`, asserts the residue is still on disk immediately before both the forget capture and the shutdown flush, forgets the registration (claim written), creates and archives post-forget work, SIGTERMs (flush writes the claim through the residue), restarts, and asserts the foreign-claimed checkout and the newest checkout both survive a retention tick. This demonstrates end-to-end the shutdown consequence the round-5 report could only infer.
- **Executing-layer real-environment A/B for the residue fix:** with the fallback disabled in the built `packages/cli/dist/src/serve/server/worktree-sidecar-index.js` (the file the daemon actually loads), the `--residue` chain fails at the real HTTP boundary — `DELETE /workspace-registrations/<id>` returns 500 `workspace_registration_store_error`, exit 1, zero PASS. After a byte-exact restore (SHA-256 `568b45f2…` verified before and after), the same chain exits 0 with all three PASS lines. Verdict: DISCRIMINATING.
- **CI regression A/B (`Linux unit tests (shard 2/2)` at `804ea8b5`):** the single failing case `server.test.ts > passes the boot-resolved export channel (desktop)` (503 vs 200) was attributed with three arms — merge-base CLI production files pass; this PR's head fails both `it.each` variants and logs `Conversations runtime boot failed … <- workspace directory vanished before registration` twice; after the provenance carve-out both variants pass. The `Test (ubuntu-latest, Node 22.x)` job is the derivative aggregator (`BUILD_RESULT=success && SHARDS_RESULT=failure`), and the eleven `route` reds are Qwen Autofix concurrency cancellations.
- **Repository gates:** `npm run build`, `npm run typecheck`, ESLint on every changed file (verified non-vacuous via `--format json` per-file entries), Prettier, diff-scoped `check-test-file-size` (**0 red**; `workspace-management.test.ts` stays at +27 <= +30 because the new witnesses live in new topic files), and `node scripts/ts-file-size-ratchet.mjs` (**4213** production files, **35** pins at this merge base; a lane with a newer base tip measures 4216 main-lineage files). Current line counts: `run-qwen-serve.ts` **11840** <= 11878, `server.ts` **4909** <= 4962, `sessionService.ts` **7321** <= 7324, `worktree-retention.ts` **1536**, `session-archive.ts` **1609**, `worktree-orphan-cleanup.ts` **1169**, `worktree-sidecar-index.ts` **158**.

Platform boundary is unchanged from §5.5 (Linux descriptor-relative claim I/O exercised; macOS/BSD `/dev/fd` and Windows left to CI). `listActiveWorktreeOwnershipRoots()` remains process-global, so cross-process containment is not claimed.

### 5.10 R7 review closure verification (historical snapshot at `85143a62`)

Measured at `85143a62` (merge base `01c3f7fa17b2`); §5.9 is the historical R6 snapshot and §5.11 the latest one.

- **Exact 26-file CLI daemon/retention matrix — 26 files, 650 passed, 0 failed, 0 skipped (650 cases):** the 23 files of §5.9 plus `worktree-retention-disabled-scope.test.ts` (2), `run-qwen-serve.retention-close.test.ts` (1) and `session-worktree-custom-root.test.ts` (6). The platform-gated non-UTF-8 sparse-deletion case runs on this machine's tmpfs lane and skips where the filesystem rejects those bytes.
- **Core snapshot prune suite:** 18 passed, 0 failed.
- **Mutation witnesses — 34/34 killed on a green baseline, each byte-restored and SHA-256 verified, every anchor unique:** the 24 R6 witnesses re-run at this tree (24/24) plus ten R7 witnesses — update-restart deferral dropped (R7-C1), darwin `/dev/fd` arm restored (R7-C2), ENOENT skip restored (R7-C3), claim evaluation unguarded (R7-S4), gitdir fast path removed (R7-S5), disabled pair kept (R7-S6), scope-set comparison restored (R7-S7), late-sibling transition made a no-op (R7-S9), REST gate dropped (R7-S13), close deferral dropped (R7-S12). All kills are assertion-level, not compile errors.
- **Non-vacuity controls added this round:** the disabled-scope cases assert the snapshot pair existed (`pairAtDisable === 2`) at the moment retention is switched off, after an earlier fixture that paused on the cleanup lock was found to pause _before_ the capture and was replaced; the late-sibling state assertions now run after the sweep instead of inside the swallowed capture mock.
- **Real isolated `qwen serve` daemon rig:** 4 chains, all exit 0 against the rebuilt final `packages/cli/dist/index.js` — default durable lifecycle, `--retry-signal` SIGTERM recovery, `--reregister` claim retirement, and `--residue` (claim written through a benign `nlink === 2` residue, flushed at shutdown, preserved across restart).
- **Repository gates:** full-repository build, `tsc --noEmit` for cli and core (both exit 0), ESLint on every changed file, Prettier, diff-scoped `check-test-file-size` (**0 red**), and the TS file-size ratchet (**4245** production files, **35** pins measured on this tree).
- **Disclosed gaps:** the sibling-directory union (§3.5.11 item 8) has no reachable fixture in this tree and is contract-backed only; the double-SIGTERM retry is covered by the real `--retry-signal` chain rather than in-process, because the lifecycle controller short-circuits a repeat close; macOS/BSD `/dev/fd` behaviour is settled from the fdesc source and exercised here by platform injection, not on a darwin host; Windows and cross-process containment remain out of scope as before.

### 5.11 R9 main-merge and carried-finding closure (historical snapshot at `86d15fbf654b`)

Measured at `86d15fbf654b` (merge base `origin/main` `8b7c0261e223`); §5.10 is the historical R7 snapshot.

- **Conflict resolution:** the only overlapping file with the incoming five main commits was `scripts/tests/hosted-process-ci.test.js`, where `#20236` landed the same one-line build-invocation pin this PR already carried. The resolution keeps this PR's superset (that line, its two comments, and the `QWEN_CI_TEST_TREE: '1'` value pin), and all three pins were re-verified against the merged `scripts/ci-build-cache.mjs` that `#20236` rewrote. Suite: 103/103.
- **Gitdir fast path now matches git's own refusal (round-8 Finding 1, reproduced then fixed):** a linked worktree whose `.git` file points at an existing non-repository directory was accepted by the filesystem-only fast path while `git rev-parse --absolute-git-dir` exits 128, so claims were published into an unrelated directory. The fast path now short-circuits only when the resolved gitdir carries a regular-file `HEAD` (`lstat`, so symlinked HEAD shapes stay on the git fallback); everything else falls through to the unchanged `runGit` fallback, which still refuses a non-root path. No guard was removed and no refusal beyond git's own was added. Two new cases pin the two arms (`R9-1` pointer→non-repository, `R9-2` empty `.git` directory) and a third pins the symlinked-HEAD shape (`R9-4`).
- **Post-delete strict read pinned (round-8 Finding 4 / round-6 Suggestion 1):** `R9-3` constructs the state the code comment describes — the caller unlinked its own sidecar and a racing publish left a complete record at `nlink === 2` — and asserts the refusal names `unreadable sidecar (unsafe sidecar file type)` rather than `sidecar reappeared after delete`. Both readers refuse and the checkout is preserved either way; the pin is on diagnostic fidelity.
- **R5-15 load-bearing site identified:** four mutations across the five sibling/shared-root suites (59 cases) separate the mechanism from its redundant re-assertions. Dropping fresh scopes' `nonActiveRepoSiblings` from `mergeRepoSiblingDirs` is killed by five named existing cases; dropping the outer union term, the inner merge in `freshUniqueSiblingSidecars`, or the admission-time inclusion in `collectRepoHistorySidecarDirs` each survive, because the fresh-side merge re-adds the same directories. The union stays as the §3.5.4 contract and local defense-in-depth; it is not claimed to be independently load-bearing, and no existing mechanism was removed.
- **Exact 26-file CLI daemon/retention matrix — 26 files, 655 passed, 0 failed, 0 skipped (655 cases):** the §5.10 set with `worktree-retention-claims.test.ts` 23 → 27 and `worktree-sidecar-residue.test.ts` 7 → 8.
- **Core snapshot prune suite:** 18 passed, 0 failed.
- **Mutation witnesses — 8 of 11 rows killed on a green baseline, each byte-restored and SHA-256 verified, every anchor unique:** six gitdir rows (both arms unguarded, file arm only, directory arm only, helper always true, helper always false — killed by the zero-spawn contract `R7-S5` + `R9-5` — and `lstat` reverted to a following `stat`, killed by `R9-4` alone), the own-sidecar lenient-read swap (killed by `R9-3` alone, the other 50 cases in the residue + orphan-cleanup suites green), and the four sibling-dir rows above (`N3` killed by five named cases; `N1`, `N2`, `N4` survive as the disclosed redundant re-assertions). The per-arm and per-clause rows name their own fixture, so no call site is pinned only by its sibling.
- **Real isolated `qwen serve` daemon rig:** four chains, all exit 0 against `packages/cli/dist/index.js` rebuilt from the committed source, with the fix confirmed present in that artifact (`hasGitHead` and the `lstat` HEAD check) before the chains ran — default durable lifecycle, `--retry-signal` SIGTERM recovery, `--reregister` claim retirement, `--residue` benign `nlink === 2` capture.
- **One rig race exposed and removed (no product change):** the first `--reregister` pass failed because the rig archives its session and then expects the checkout to survive forget → re-register, while `selectWorktreeEvictionOrder` evicts every archived candidate regardless of `maxRetained` (slice 2's archive-releases-worktree contract). A scheduler tick in that window legitimately releases the checkout and the rig's next `git -C <cwd>` fails with `spawnSync git ENOENT`. Attribution: this round's only production file is `worktree-retention-claims.ts`, the incoming main commits touch no worktree/retention/archive file, and `git diff 85143a6282b6..HEAD` over `worktree-retention-priority.ts`, `worktree-retention.ts`, `worktree-orphan-cleanup.ts` and `session-archive.ts` is empty — the eviction policy is byte-identical to the head where all four chains passed. A second full pass at the rebuilt artifact passed all four. The scenario now keeps its session active (prompt sent, no archive), so `active.length <= maxRetained` yields no eviction and the assertions observe retirement rather than racing a release; the deterministic set re-ran all four chains plus three extra `--reregister` repeats, all exit 0.
- **Repository gates:** full-repository `npm run build` and `npm run typecheck` (both exit 0), ESLint per-file JSON entries on the three changed TypeScript files (0 errors, 0 warnings), Prettier clean on all six changed files, diff-scoped `check-test-file-size` (**red = []**; three pre-existing >1000-line yellow advisories, none new this round), `node scripts/ts-file-size-ratchet.mjs` (**4245** production files, **35** pins), and `scripts/tests/hosted-process-ci.test.js` **103/103** against the merged rewritten build-cache script. Full `npm run test:scripts:unit`: 6265 passed / 32 failed / 22 skipped, the 32 failures being the same ten files one-for-one as the pre-merge run at `85143a6282b6` — host-environment limits (Python 3.6 for the five `verify-pr-vm-*` suites, Node 26 `MODULE_TYPELESS_PACKAGE_JSON` against an empty-stderr assertion, this host's git `pre-push` hook output and `spawnSync bash ETIMEDOUT` under load), not PR regressions.
- **Residual, disclosed:** the fast path does not replicate git config overrides. With `extensions.worktreeConfig=true` and a per-worktree `core.worktree` naming another directory, `git rev-parse --show-toplevel` reports that other directory while `--absolute-git-dir` is unchanged, so the fallback's root check would refuse and the fast path accepts. Reproduced with real git; the consequence is bounded because the writer and every reader share this resolver (claim protection stays internally consistent) and the actual working tree lives at the configured directory, not at the removed checkout. Reaching it requires a hand-edited per-worktree config; `git worktree add` does not write one. Replicating git's config semantics (includes, extensions, environment) in the fast path would add a larger correctness surface than the two `rev-parse` spawns it saves, so the divergence is documented rather than parsed around. macOS/BSD `/dev/fd` behaviour, Windows, and cross-process containment remain out of scope as before; the double-SIGTERM retry stays covered by the real `--retry-signal` chain rather than in-process.

### 5.12 Second main sync within R9 (historical snapshot at `63c8a45bc232`)

Measured at `63c8a45bc232`, the merge of `origin/main` `e851b1a341d3` into the R9 tree. `origin/main` had advanced past `8b7c0261e223` through six further commits, two of which touch files this PR also changes (`routes/session.ts`, `run-qwen-serve.ts`), so the sync was audited for semantic interaction rather than assumed safe from a clean textual merge.

- **Merge:** no conflicts. The three-dot net delta against the new base is still exactly the same 50 files, so no upstream content was dropped or reverted.
- **Interaction audited — #19848 (slice 3 housekeeping + LRU idle eviction):** upstream passes `serveAppLifecycle` into `attachServeDaemonHousekeeping` and adds `stopSafely('daemon housekeeping', …)` to the shutdown sequence. Housekeeping's only use of the controller is `addAppDrain(stop)` (`daemon-housekeeping.ts:594,611`) — it registers a drain callback and never calls `close`, so it runs inside the existing drain ordering that the final pending-forget capture follows, and cannot bypass the `deferCloseUntilDrain` deferral. Both deferral wirings in `run-qwen-serve.ts` and the `isClaimWorkspaceActive` / `workspaceRegistry` arguments in `routes/session.ts` survive the merge unchanged. Upstream added no new `serveAppLifecycle.close()` site. Its `empty-projects` sweep is also compatible with durable ownership: `project-dir-cleanup.ts` reclaims only subtrees that are entirely empty and older than the effective cutoff, and explicitly preserves peer slots and worktree `projectRoot` storage anchors, so it cannot remove a sidecar a claim still depends on.
- **Repository gates:** full-repository `npm run build` and `npm run typecheck` both exit 0; `node scripts/ts-file-size-ratchet.mjs` passes with **4273** production files and **35** pins (up from 4245 because the incoming commits add 28 production files), `run-qwen-serve.ts` **11822** <= 11878 after upstream's housekeeping wiring, `server.ts` 4905, `sessionService.ts` 7323, `worktree-retention.ts` 1567, `dispatch.ts` 6732; diff-scoped `check-test-file-size` **red = []**; `scripts/tests/hosted-process-ci.test.js` **103/103**. This PR's own `maxSessions` fixtures use integers (20 and 1), so upstream's `assertSessionCap` tightening does not reach them.
- **Exact 26-file matrix:** 26 files, 655 passed, 0 failed, 0 skipped — unchanged from §5.11, so the six incoming commits (including slice 3's housekeeping and LRU idle eviction) do not perturb this PR's suites.
- **Real isolated `qwen serve` rig:** four chains, all exit 0, run against the merged tree's rebuilt `packages/cli/dist/index.js` with housekeeping attached (the default profile is not `hosted-harness`) (deterministic scenario set; the reregister scenario keeps its session active, see §5.11).
- **Production closure:** no production or test file of this PR changed after `86d15fbf654b`; the two later commits are the bilingual §5.11 snapshot and its label anchoring, and this one is the merge plus §5.12. Every mutation row and rig observation in §5.11 therefore still describes the shipped production code.

### 5.13 R10 — the fast path now proves git's structure rule, not just HEAD (historical snapshot at `65bd1d08ac8d`)

Round-12 sandboxed verification at `557e1bc8` reported one non-blocking Suggestion, measured with real git 2.39.5 against the real capture entry point: the R9 guard `hasGitHead` required only a regular-file `HEAD`, which is **broader** than git's acceptance rule. Three sibling shapes were still accepted and received durable claims — a `.git` file pointing at a directory holding only a regular `HEAD`, a `.git` directory replaced by such a directory, and a pointer to a directory with `HEAD` + `objects/` + `refs/` but an invalid `HEAD` payload. git exits 128 for all three. The report also measured the acceptance boundary directly: HEAD-only 128, HEAD+objects 128, HEAD+refs 128, HEAD+objects+refs 0, garbage-HEAD+objects+refs 128.

- **Fix:** `hasGitHead` is replaced by `isProvableGitDir`, a conservative subset of git's rule that never exceeds it: a regular-file `HEAD` (`lstat`) whose payload is `ref: refs/…` or a 40/64-hex object id, plus `objects/` and `refs/` directories in the **common** gitdir, reached through `commondir` for a linked worktree. Anything it cannot prove falls through to the unchanged `runGit` fallback, which stays authoritative — so a misclassification costs two `rev-parse` spawns and can never produce a wrong acceptance. The zero-spawn fast path is preserved for real main repositories and linked worktrees.
- **Three new permanent fixtures** pin the reported shapes: `R9-6` (file arm → HEAD-only directory), `R9-7` (directory arm → HEAD-only directory), `R9-8` (invalid HEAD payload with `objects/` and `refs/` present). Each asserts real git refuses, capture rejects, and no claim directory is published.
- **Mutation witnesses — 8 of 8 rows killed:** eight rows on a green nine-case baseline, each byte-restored and SHA-256 verified. The first driver's `P1`/`P3` rows replaced only the structure check's `return`, leaving its `lstat(objects/refs)` to throw into the `catch` — that is not the defect being modelled, and `P3` survived for that reason. The corrected driver replaces the whole structure half; P1 then reds exactly R9-6/R9-7/R9-8 and P3 exactly R9-6/R9-7, while P2 isolates the payload clause (R9-8 alone), P4 the commondir clause (the zero-spawn contract R7-S5/R9-5), P5 the lstat clause (R9-4 alone), P7 the file arm (R9-1/R9-4/R9-6/R9-8) and P8 the directory arm (R9-2/R9-7).
- **Suites:** claims 30/30, residue 8/8, orphan-cleanup 42 passed / 1 platform-gated skip — 81 passed together, unchanged benign behaviour.
- **Gates and rig:** full-repository build and typecheck exit 0; exact 26-file matrix **658 passed / 0 failed / 0 skipped** (claims 27 → 30); real isolated `qwen serve` rig **4/4 chains exit 0** against the rebuilt dist with the new predicate confirmed present; ratchet **4278 production files / 35 pins**; diff-scoped `check-test-file-size` **red = []**; Prettier and ESLint clean on both changed files; `hosted-process-ci.test.js` **103/103**. Third main sync (`origin/main` `c25990053efc`, 11 commits / 140 files) merged cleanly with the delegation and the `7339 → 7324` pin edit intact and disjoint hunks. **Zero-headroom disclosure:** `sessionService.ts` measures **7324** against its **7324** pin on the merged tree — passing with no headroom, because upstream added a line since the R9 measurement (7323). This PR reduces that file, so it is not the cause, but a further upstream line before merge would turn the merge-ref ratchet red independently of this PR.
- **Carried rows the report did not re-measure:** R5-14 and R5-15 are listed as "inferred" / "unpinned" in the round-12 table because that round carried them; §5.11 records the measurements that supersede those labels (`R9-5` pins zero spawns on retirement and evaluation; `N3` reds five named cases for the load-bearing sibling inclusion). R5-12's double-SIGTERM retry remains covered by the real `--retry-signal` chain rather than in-process, and the `core.worktree` residual of §5.11 is unchanged — the new predicate proves repository structure, not git config semantics.

### 5.14 R10 follow-up — the predicate's own trim was an over-acceptance (historical snapshot at `19a3e1b0de22`)

An adversarial pass over the §5.13 fix found that the adopted predicate read `HEAD` and `commondir` with `.trim()`, while git reads both from offset zero. A nine-shape real-git probe on a real linked worktree isolated exactly one wrong acceptance: a `HEAD` payload with leading whitespace (`  ref: refs/heads/main`) is refused by git with 128 but was accepted by the trimmed match. The uppercase-shape divergence is the safe direction (refuse → fall back to git). `commondir` has the same exposure because git reads it as a path from offset zero too.

- **Fix:** both reads strip only a trailing `\r?\n`. Nothing unproven is accepted; the authoritative `runGit` fallback is unchanged, so the only over-refusal costs two `rev-parse` spawns.
- **Two new fixtures:** `R9-9` (intact structure, leading-whitespace `HEAD`) and `R9-10` (intact structure, leading-whitespace `commondir`), each asserting real git refuses, capture rejects and no claim directory is published. Claims 32/32; claims + residue + orphan-cleanup 83 passed (claims 32, residue 8, orphan-cleanup 43 on this tmpfs lane; the verification lane measures 42 + 1 platform-gated skip for the same file).
- **Mutation witnesses — 10 of 10 rows killed** at the final code, each byte-restored and SHA-256 verified: the §5.13 eight rows plus `Q1` (restore `.trim()` on the HEAD read → R9-9 alone) and `Q2` (restore `.trim()` on the commondir read → R9-10 alone). Per-clause attribution: P2 → R9-8/R9-9, P3 → R9-6/R9-7/R9-10, P4 → R7-S5/R9-5, P5 → R9-4, P7 → the six file-arm fixtures, P8 → R9-2/R9-7.
- **Gates and rig:** full-repository build and typecheck exit 0; exact 26-file matrix **660 passed / 0 failed / 0 skipped**; real isolated `qwen serve` rig **4/4 chains exit 0** against the rebuilt dist with `isProvableGitDir` confirmed present; ratchet **4278 production files / 35 pins**; diff-scoped `check-test-file-size` **red = []**; Prettier and ESLint clean on both changed files; `hosted-process-ci.test.js` **103/103**. The `sessionService.ts` zero-headroom state of §5.13 is unchanged (7324 against its 7324 pin).
- **Residuals unchanged:** the `core.worktree` config-override divergence of §5.11 still stands (the predicate proves repository structure, not git config semantics), and R5-12's double-SIGTERM retry stays covered by the real `--retry-signal` chain.

### 5.15 R11 — commondir validity is proved, not guessed (historical snapshot at `7217f3320436`)

Rounds 13 and 14 of the sandboxed verification measured the `commondir` dimension of the same fast path. Round 13 (`36496608`) reported three shapes — an empty `commondir` file, a whitespace-only value, and a `commondir` that is a directory; the trailing-newline-only fix of §5.14 closed the whitespace one. Round 14 (`2619d590`) re-measured and confirmed the other two still published claims where git exits 128, because the `catch` assumed "no commondir file" for **every** read failure and an empty value fell through to `common = gitDir`.

- **Fix:** `commondir` is now proved rather than guessed. `lstat` must show a regular file; a read error is treated as "main repository, no commondir" **only** for `ENOENT`; and the newline-stripped value must be non-empty and free of leading/trailing whitespace. Every other outcome returns `false` and falls through to the authoritative `runGit`, so the predicate can only over-refuse.
- **Four new fixtures:** `R9-11` (empty `commondir` file, directory arm), `R9-12` (`commondir` is a directory, directory arm), `R9-13` (whitespace-only value, file arm), `R9-14` (unreadable `commondir` on a complete-looking `.git` directory, permission-gated). Each asserts git refuses or names another gitdir, capture rejects, and no claim directory is published. Claims suite **36/36**.
- **Mutation witnesses — 15 rows, 14 killed, one disclosed redundancy:** the §5.14 ten rows re-run at this code plus `F1` (revert to the round-14 defect → R9-11/R9-12), `F2` (swallow commondir read errors → R9-14), `F3` (drop the content check → R9-11), `F4` (drop the `isFile` check → **SURVIVED**), `F5` (drop both commondir guards → R9-12/R9-14). `F4` is redundant with the strict `ENOENT`-only catch: for a non-regular `commondir`, `readFile` itself fails with `EISDIR`/`ENOENT`, so either guard alone refuses. `F5` proves the disjunction is pinned. The `isFile` guard is kept as an explicit, cheap statement of intent and disclosed as not independently load-bearing.
- **Fixture-fidelity correction, disclosed:** the first `R9-14` used a real linked worktree's gitdir, which has no `objects/`/`refs/` of its own, so the structure check refused before the swallowed read error mattered and `F2` survived. Reworking it to a complete-looking `.git` directory with an unreadable `commondir` isolates the clause, and `F2` then reds exactly `R9-14`.
- **Gates and rig:** full-repository build and typecheck exit 0; exact 26-file matrix **664 passed / 0 failed / 0 skipped** (claims 32 → 36); real isolated `qwen serve` rig **4/4 chains exit 0** against the rebuilt dist with `isProvableGitDir` confirmed present; ratchet **4278 production files / 35 pins**; diff-scoped `check-test-file-size` **red = []**; Prettier and ESLint clean on both changed files; `hosted-process-ci.test.js` **103/103**.
- **Residuals unchanged:** the `core.worktree` config-override divergence (§5.11) and R5-12's real-chain-only double-SIGTERM retry coverage stand; the `sessionService.ts` zero-headroom state (§5.13) is unchanged.

### 5.16 R12 — the commondir whitespace clause gets its own discriminating fixture (historical snapshot at `d470deb91026`)

Round-15 verification (`bff2f310`) measured a coverage gap rather than a behavioural defect: the `commondir !== commondir.trim()` clause was load-bearing but unpinned. Its two measurements are reproduced here. Removing only that clause kept all 36 claims tests green while a git-refused shape flipped to accepted-with-a-claim; and `R9-10`/`R9-13` also pass on the reverted control predicate, because on a **real linked worktree** gitdir the per-worktree directory has no `objects/`/`refs/`, so the structure check falls back to git and refuses for a different reason.

- **Fixture:** `R9-15` builds the discriminating shape — a `.git` **directory** with a valid `HEAD`, `objects/` and `refs/`, and a **padded** `commondir` (`" ../..\n"`) whose normalized target resolves back to that same gitdir. Neither the structure check nor a git walk-up refuses it, so only the whitespace clause does. It asserts git refuses or names another gitdir, capture rejects, and no claim directory is published. Claims suite **37/37**.
- **Clause isolation, three rows, all killed:** `G1` drops only the trim comparison → **R9-15 alone**; `G2` drops only the non-empty check → **R9-11 alone**; `G3` drops the whole content check → R9-11 and R9-15. Each row byte-restored and SHA-256 verified. The §5.15 disclosure that named only `isFile` as redundant is therefore extended: the content check's two sub-clauses are now each independently witnessed.
- **Gates:** exact 26-file matrix **665 passed / 0 failed / 0 skipped** (claims 36 → 37); `check:serve-boundary` **PASS** (58 imports / 58 allowlist); ratchet **4278 files / 35 pins**; diff-scoped `check-test-file-size` **red = []**; Prettier clean. Production code is unchanged since `7217f3320436`, so the §5.15 rig and mutation evidence still describes the shipped predicate; this round adds a test only.
- **Also closed this round:** the self-inflicted `check:serve-boundary` red at `bff2f310` — `R9-14` imported `arePermissionBitsEnforced` from `cli/src/test-utils`, which the #19476 boundary gate forbids on the serve side. It now imports from `@qwen-code/serve/support/test-utils/permission-bits.js`, the path the sibling residue suite already uses; the allowlist was not widened.

### 5.17 Fourth main sync — deferral wiring preserved across an upstream move, ratchet cleared by extraction (historical snapshot at `010ac55bd62b`)

`origin/main` advanced to `68d0b1e9109a` with eleven files overlapping this PR. The merge had one textual conflict and one silent-loss hazard, both resolved explicitly.

- **Silent loss caught:** upstream `#19907` moved the `restartForUpdate` construction out of the startup path into a lazy-import factory. Git flagged the old location as a conflict whose upstream side was empty; taking that side alone would have dropped this PR's `deferCloseUntilDrain` wiring while leaving the new location without it. The old block is removed and the wiring re-applied at the new site, where `runtimeApp`/`runtimeAppForCleanup` are in scope (the same factory already reads them) and `hasPendingForgetClaimsForApp` is imported. Both deferral sites are present after the merge.
- **Ratchet:** the merged tree failed with `routes/session.ts` at 14217 against its 14212 ceiling. Measured attribution: upstream `#19907` (`36e6088dffe2`) grew that file 14200 → 14214, already two lines over main's own ceiling, and this PR's three gate-argument lines made it five. Per the gate's own instruction ("ceilings only go down; extract helper modules instead"), the cohesive media-block validation group — `isSvgMimeType`, `MediaBlockParseResult`, `parseMediaContentBlock`, `mediaBlockParseError`, 78 lines — is extracted verbatim into `routes/session-media-block.ts`. A normalized comparison against the upstream source confirms the moved text is identical apart from added `export` keywords. The merged file is now **14143** lines, 69 under the ceiling; the ratchet passes with **4301** production files and **35** pins. `sessionService.ts` fell to 7322 through upstream `#20147`, so the §5.13 zero-headroom state is resolved.
- **Measurement artifact disclosed:** before the merge was committed, the diff-scoped test-size gate reported `core/client.test.ts` at +51 lines. That was the runner's `merge-base HEAD origin/main` still pointing at the pre-merge base, so the diff carried upstream's own growth. After committing the merge the gate reports **red = []**; no test file of this PR crosses the hard gate.
- **Net delta:** 51 files — the previous 50 plus the new helper module; nothing dropped.
- **Gates and rig:** full-repository build and typecheck exit 0; exact 26-file matrix **665 passed / 0 failed / 0 skipped**; real isolated `qwen serve` rig **4/4 chains exit 0** on the merged tree; ratchet **4301 production files / 35 pins** with `routes/session.ts` at **14143** against its 14212 ceiling; `check:serve-boundary` **PASS**; diff-scoped `check-test-file-size` **red = []**; Prettier and ESLint clean on the three touched files.

### 5.18 R13 — two review Criticals closed, and the duplicate extraction retired (historical snapshot at `e65155aa5011`)

Round-6 review posted two Criticals. Both are fixed here with discriminating fixtures; the fifth main sync also retired this branch's duplicate extraction.

- **R5-5 — the disabled branch stranded the capture-window pair.** The pair is captured inside the first guard pass, before `beforeRemoval` assigns `attemptSnapshot`, so requiring a binding (`attemptSnapshot !== undefined && …`) made `cleared` false in exactly the window that matters; with retention off no later sweep prunes the pair. The gate now treats "no binding written yet" as cleared. No guard is removed: `discardPreservedAttemptSnapshot` still re-preclassifies, refuses a sidecar carrying `worktreeRemoved`, re-verifies ownership and restricts deletion to this attempt's exact pair. Fixture `R13-1` flips `maxRetained` inside `captureWorktreeSnapshot` (pair written, binding not yet), and mutant `H1` (restore the binding requirement) reds **R13-1 alone** while R7-S6/R7-S7 stay green — the earlier fixtures flip after the binding, which is why they never covered this window.
- **R6-1 — the retention-abort retry could not converge.** `ProcessRegistry.shutdown()` caches its rejection for the instance's life, so when the abort's failing input is a teardown rejection the retry replays it forever, and the `shuttingDown = false` reset kept the force-exit branch unreachable. The synthesized teardown-derived error is now a distinct subclass, `WorktreeRetentionUncertainTeardownError`, and the signal handler escalates the next signal to the force path when that subclass aborted the close. A genuine flush failure stays retryable, because a storage fault is repairable — the case the real `--retry-signal` chain exercises. The synthesis itself is unchanged, so the update-restart path keeps its fail-closed uncertainty. Mutants `I1` (drop the escalation condition) and `I2` (drop the flag assignment) red `R13-2`; `I3` (revert the subclass at the synthesis site) reds the flush-isolation assertion that pins the synthesized type.
- **Fixture-fidelity corrections, disclosed.** Two early versions of `R13-2` were vacuous and are recorded as such: emitting a real `process.emit('SIGTERM')` also fires vitest/tinypool's own handlers and tore the worker down, so the handler is now captured and invoked directly; and a drain mock that _returns_ the error goes through `finish()`, which leaves `shuttingDown` true so a repeat signal already force-exits — the retryable abort is the _thrown_ path, so the mock throws. A third version asserted on `killAllSync`, which is unobservable because the first close already disposed the runtime bridges; the discriminator is the force path's own `forcing exit` warning.
- **Fifth main sync — duplicate extraction retired.** Upstream extracted the same media-block group into `routes/session-media-blocks.ts` and added `MEDIA_CONTENT_MAX_BLOCKS`. A normalized comparison shows the two extractions are identical, so this branch takes upstream's module, deletes its own `session-media-block.ts`, and keeps the new block-count bound. The ratchet passes at **4329** production files / **35** pins.
- **Gates and rig:** full-repository build and typecheck exit 0; exact 26-file matrix **668 passed / 0 failed / 0 skipped**; real isolated `qwen serve` rig **4/4 chains exit 0**; ratchet **4329 production files / 35 pins**; `check:serve-boundary` **PASS**; diff-scoped `check-test-file-size` **red = []**; ESLint 0 errors / 0 warnings on all four changed production/test files; Prettier clean. Mutation witnesses at this tree: `H1` reds R13-1 alone; `I1`/`I2` red R13-2; `I3` reds the flush-isolation synthesis assertion. The escalation fixture is deferred-runtime so it stays deterministic under parallel matrix load — an eager-start version passed alone but took the graceful path in the full matrix, and that fragility is recorded rather than hidden.

### 5.19 R14 — the escalation recurses through error wrappers (historical snapshot at `1137b37924dd`)

Round-17 verification returned **✅ merge-ready with no new finding** (11/11 scripted assertions, 544 targeted gate tests), confirmed both round-6 Criticals fixed with mutation-killed witnesses, and judged the fifth-sync merge resolution faithful. It recorded one _inferred residual, not a defect at head_: the escalation used a bare `instanceof WorktreeRetentionUncertainTeardownError`, which does not recurse through an `AggregateError` wrapper the way `isWorktreeRetentionFlushError` does. The only producer emits the subclass directly today, so the flag sets on the real path — but a later wrapping change would silently disable escalation.

- **Hardening:** `isWorktreeRetentionUncertainTeardownError` mirrors the flush predicate's recursion, and the signal path uses it. This is additive: no guard is removed and the genuine-flush retry is unchanged.
- **Fixture:** `R13-4` throws the subclass wrapped in an `AggregateError` and asserts the next signal still force-exits. Retention-close suite **4/4**.
- **Mutation:** `J2` drops only the recursion clause from the predicate and reds **R13-4 alone**. An earlier draft `J1` replaced the call site with a bare `instanceof`, which left the class unimported and failed at runtime — an unfaithful mutant, discarded and recorded rather than claimed.
- **Gates:** full-repository build and typecheck exit 0; exact 26-file matrix **669 passed / 0 failed / 0 skipped**; real isolated `qwen serve` rig **4/4 chains exit 0** on the deterministic set; ratchet **4329 production files / 35 pins**; `check:serve-boundary` **PASS**; diff-scoped `check-test-file-size` **red = []**; ESLint 0 errors / 0 warnings on the three changed files; Prettier clean.
- **Second rig race of this class, disclosed and removed.** The default chain's post-forget session was archived, leaving it evictable in the window before the shutdown flush writes its claim; a sweep tick there legitimately deleted the checkout (`retention candidates … count=1` → `worktree cleanup snapshotted checkout action=delete`) and the rig's next `git -C <cwd>` failed with `spawnSync git ENOENT`. Same root cause as the §5.11 reregister race: `selectWorktreeEvictionOrder` evicts every archived candidate regardless of `maxRetained`. The scenario now keeps that session active (prompt sent, no archive); the deterministic set re-ran **4/4 exit 0**. No product code changed in response — the eviction policy files are untouched by this round.

### 5.20 Follow-up PR #20406 — one traversal for both retention predicates (consistency hardening, not a fix)

The §5.19 hardening was pushed after `#19873` had already been merged, so it ships separately from current `main`. Triage traced the chain independently and confirmed the reading recorded above: the only producer pushes the subclass straight into the drain error list, the drain helper rethrows that element unchanged, and the signal handler is attached to that same rejection. Nothing wraps the error **on the escalation's own input** at head, so this diff changes no observable behavior today. The scope matters: `ServeAppLifecycleController` does wrap — its `throwErrors` builds a plain `AggregateError` when two or more drains reject together — but that is the rejection of the outer `handle.close()`, whereas the signal handler is attached to the host drain, whose rejection the drain helper throws as the bare element. The recursive predicates are what keep the escalation correct if that outer aggregate ever reaches it. The PR is therefore framed as consistency hardening rather than a fix for an observed failure; there is no reproduction to link and none is claimed.

- **Shared traversal (R1-1):** both predicates call one `containsError(error, matches)` helper instead of carrying two copies of the same recursion. The invariant the escalation relies on — `uncertain ⇒ flush`, because the signal path gates on the flush predicate first — is now structural rather than a comment. Evaluation order is unchanged: `matches` first, then `AggregateError.errors.some(…)`.
- **Independent oracle (R1-2):** the retention-close helper asserts `rejects.toBe(error)` rather than `rejects.toSatisfy(isWorktreeRetentionFlushError)`, so the precondition no longer moves in lockstep with the predicate it polices. Exactly one drain rejects there and the rethrow is as-is.
- **Traversal fixture (R1-3):** a predicate unit test classifies the subclass direct, off index 0, two aggregate levels deep, and three levels deep, with negatives (a plain flush error, an unrelated aggregate, `undefined`) and the `uncertain ⇒ flush` invariant. `R13-4` now wraps two elements with the subclass off index 0. The third level was added by this round's undirected audit: the case is named "any aggregate depth" but only pinned two, and a depth guard is one of the drifts R1-1 names.
- **Mutation witnesses, and which fixture kills which.** All six mutants are **KILLED** with byte-exact restore verified by SHA-256, but the discriminating fixture depends on the mutation's surface. `N4`/`N5` degrade **only the subclass predicate** — the drift R1-1 describes — so the flush gate still passes and the abort stays retryable: `N4` (`errors[0]`-only) reds **R13-4 and the new unit test**, `N5` (single-level only) reds the unit test alone, since one level suffices for the two-element fixture. `N1`/`N2`/`N3`/`N7` degrade the **shared traversal**, so the flush gate fails too and the error goes through `finish()`, which leaves `shuttingDown` true and force-exits on the next signal regardless: R13-4 stays green there and the **new unit test** is the discriminator (`N3` additionally reds the flush-rethrow assertion; `N7` caps the traversal at two aggregate levels and is killed by the three-level case). `N7` is this round's depth-cap mutant; the sandboxed verify report uses `N6` for a different mutant (call-site escalation disabled), so the labels are kept distinct. This round's interim pass attributed `N1`/`N2` to R13-4; that was wrong and is corrected here. Round 1's `J2` is a different mutant — it removed the subclass predicate's descent entirely, which does red R13-4 — so no correction is owed to §5.19.
- **First-signal liveness pin (R2-1).** The shared retention-close helper asserted the rejection and the drain count but never that the first close left the process alive, so a handler that force-exits immediately was invisible: the later signal force-exits anyway and every case stayed green. The helper now asserts `expect(exitSpy).not.toHaveBeenCalled()` right after the drain count. Measured both arms: with the assertion the force-exit-in-handler mutant is **KILLED** (`expected "spy" to not be called at all, but actually been called 1 times`); with the assertion removed the same mutant **SURVIVES** at 4/4; the assertion alone on unmodified source is green at 8/8. This round's mutant exits for both retention shapes, so it also reds R13-3 — a broader regression than the reviewer's teardown-only variant, disclosed rather than equated. An earlier draft of the mutant dropped `rej(err)`, which made the close promise never settle and killed the cases by 60s timeout instead of by assertion; that unfaithful form was discarded and re-run.
- **Second-signal effect oracle (R4-1).** `R13-3` pinned only the absence of the `forcing exit` warning as its oracle for "no force-kill on a genuine flush failure", so a regression that deletes the `isWorktreeRetentionFlushError` early-return in `onSignal`'s catch falls through to `process.exit(1)` — no SIGKILL sweep of the `qwen --acp` children and no warning emitted — while the case stayed green. The test now also asserts `expect(exitSpy).not.toHaveBeenCalled()` after the second signal. Measured on the retention-close suite with the early-return block deleted (`-214` bytes, SHA-256-verified byte-exact restore): with the new assertion **KILLED** (`expected "spy" to not be called at all, but actually been called 1 times`, the spy called with `1` while `forcedExitLogged()` stayed false); with the original assertions the same mutant **SURVIVED** at 4/4; the assertion alone on unmodified source is green at 4/4. The graceful re-entry itself remains pinned by the real `--retry-signal` daemon chain, as before.
- **Negatives at depth.** Every teardown error is also a flush error, so an inner recursion that matched the flush class would still satisfy every positive case. The predicate case now also asserts that a flush-only error is **not** the subclass when wrapped one and two levels deep. Measured both arms: with those negatives the inner-recursion-matches-flush mutant is **KILLED**; without them it **SURVIVES** at 8/8; the negatives alone on unmodified source are green at 8/8.
- **Cyclic aggregates are not constructible from the producer.** The synthesis site builds `new WorktreeRetentionUncertainTeardownError(errors)` and then pushes into `errors`; the guarded array already holds at least one element at construction. `AggregateError` snapshots its iterable at construction, so the snapshot freezes the pre-push elements and never contains the error itself; the traversal cannot meet a cycle from this path. The traversal has no cycle guard, exactly as before this change.
- **Gates at this tree:** full-repository build and typecheck exit 0; the five suites touching these classifiers **33 passed / 0 failed**, and the wider three-file daemon run **600 passed / 0 failed**; real isolated `qwen serve` rig **4/4 chains exit 0** (default durable lifecycle, `--retry-signal`, `--reregister`, `--residue`); the repo-wide TS file-size ratchet was replaced upstream by a diff-scoped guard (`#20461`), so the earlier counts are kept only as labelled observations — **4350** production files at `03de4cc`, **4364** at `1ddb29cb9f43`, **4374** after the next main sync, pins fixed at **35**, gate green at each; the current guard passes on this PR's **two** changed production files when run with an explicit base (`--base origin/main --head HEAD`), and reports a vacuous "0 changed production files" pass if `BASE_SHA` is absent; `check:serve-boundary` **PASS**; diff-scoped `check-test-file-size` **red = []**; ESLint 0 errors on the four changed TypeScript files (two production, two test); Prettier clean.
- **Real-source A/B, no mocks.** A probe imports each arm's real `workspace-shutdown.ts` and constructs the error from that arm's own classes (sharing one arm's class across both would make every `instanceof` false — the first draft did exactly that and is recorded as a fixture defect). On the direct subclass, the only shape any producer emits today, main's bare call-site test and this branch's predicate both fire; on a wrapped subclass off index 0 and two levels deep, main does not fire and this branch does; on a genuine flush failure neither fires, so the repairable retry is preserved.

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
      A typed restore failure from the anchor-release wrapper must escape its
      ordinary preservation catch so the membership queue retains the owed
      restore for the next operation. Other unreadable-state errors remain
      best-effort preservation diagnostics or the typed partial-prune error
      rather than being misreported as completed cleanup.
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
    false success, and preserves the committed-removal retry context. Retrying
    that committed removal reuses the pending context and skips already
    completed drain/removal notifications while retrying consumer persistence.
    A newer anchor already present when a pending restore's compare-and-swap
    fails satisfies the obligation instead of retaining stale restoration work.
    A vanished workspace directory takes the repository-local quiet path
    without persisting registry-wide unavailable history while its known chats
    directories remain conservative consumers for every repository scan. A
    restore whose object no longer exists surfaces a non-retryable failure once
    and is not requeued. Retrying committed removal does not reconstruct
    persisted completeness already marked incomplete. This in-memory retry
    marker is not a promise of quarantine recovery after a daemon restart.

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

    A failed initial-history registration is retried rather than permanently
    memoized: the initial probe failure stays process-local and does not write
    a durable incomplete marker, while registration and removal mutations keep
    their stored fail-closed marker. An attempt that never created a store does
    not synthesize a legacy marker for consumer history that never existed.
    First-history markers are written only after the store write they describe
    succeeds, so a failed first store write does not consume the scope's only
    initialization chance. Recording validates the active/archive directory
    pair with the parser's rules before writing and bounds the stored list to
    the workspace ceiling; overflow drops unregistered entries and older
    entries and sets `complete:false` in the same mutation, while the parser
    rejects an over-cap list. After successful
    writes, only the process-local unavailable marker is cleared; the trust
    reconciler still reads persisted completeness before admitting an
    increase. Persisted legacy or incomplete history therefore remains
    fail-closed and cannot be promoted by clearing an in-memory flag. The
    activation gate also throws after its history mutation when a trust
    decrease has already disposed the previous candidate, preventing
    continuation with an unavailable store. Registration containment validates
    ownership for the immediate registry add; consumer-history mutation
    surrounds that add, not the preceding validation wait.

    A pruned aggregate or its `WorktreeSnapshotPruneError.cause` retains each
    typed ref-restore failure with its repository, session, ref, and previous
    object. Pending restoration is drained before recording consumers or
    publishing runtimes even when history is unknown. Unknown history prevents
    new unanchoring, but cannot erase an already owed restoration. The original
    pruning error and its partial file counters still propagate unchanged.
    Concurrent per-ref failures are isolated rather than being reduced to an
    arbitrary first error or a bare raw Git exception. Recovery traverses prune
    wrappers and nested `AggregateError.errors`, so a batch aggregate containing
    prune errors cannot hide its typed ref-restoration obligations behind an
    outer wrapper. The original aggregate and its partial counters still
    propagate unchanged.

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

    Before a generation commit is attempted, a preflight failure may cancel the
    drain and roll back captured claims. Once that commit may have closed the
    generation guard, the entry must stay draining and retain its durable
    claims until registry removal is completed; cancel and rollback cannot
    reconstruct an unproven lifecycle. Blocked entries re-evaluate containment
    from the retained runtime rather than being forced to `decrease=false`.
    Repeating an already known trust decrease or its disposal containment is
    not blocked by an unrelated history write failure. Activation instead uses
    the actual candidate's `trusted` value for history strictness, so an
    untrusted fallback outside a committed decrease can finish with unknown
    history rather than disposing itself and blocking the workspace.

    An owed ref restoration never overwrites an existing ref, including a
    newer capture using the same session id. When the ref is absent, restoration
    uses Git's `update-ref` with the object as the new value and a zero expected
    old value, so creation is an atomic compare-and-swap even if another capture
    publishes after the existence check. A ref published by the intervening
    capture supersedes that old pending obligation; the author may not force
    the stale object back into the ref and make the new object eligible for GC.

    The snapshot registration store uses the ordinary store's own
    `resolveConfigPathLite(qwenHome)` normalization. It does not reinterpret a
    relative `QWEN_HOME` from inside the workspace. Relative homes therefore use
    the same process-base resolution as the normal registration store and its
    existing legacy files, without deriving a second history location from the
    workspace itself. Empty `HOME`-component entries are ignored rather than
    treated as the process working directory. An explicit worktree configuration
    overrides that home during prompt capture; its legacy list is authoritative
    and does not fall back to `QWEN_HOME` when an entry is absent.

    Every trusted activation also re-reads persisted history completeness before
    registry activation. The successful `initializedConsumers` memo is not a
    durable authorization to reuse after an activation-time write has made the
    store incomplete. Ordinary directory recording, including a duplicate
    directory or a write that no longer throws, is not promoted into proof of
    completeness. `false` still rejects the grant; `undefined` retains only the
    already-established non-Git/deleted-root quiet path. An available untrusted
    fallback is not evidence that a later grant can bypass this check.

    **Initial persistence failure.** First registration persistence precedes
    consumer-directory recording. On a noncommitted error, retain the existing
    repository-scoped intent beyond the request, keyed by exact workspace and
    Git common directory. Release it only after that same workspace's history
    mutation finishes. Only the explicit registration-publication mutation, after directory recording,
    releases that intent. Do not turn this into registry-wide history
    unavailability: unrelated repositories must remain releasable. If the
    repository identity cannot be established, preserve the global fail-closed
    behavior instead of authorizing removal. Direct Git discovery errors other
    than the two tolerated classes still fail; the shared anchor-operation
    wrapper runs a filesystem-only operation unlocked for a non-infrastructure
    probe failure instead of skipping it, without classifying the workspace. A
    batch delete propagates `DaemonDrainingError` before any aggregate and
    reports each repository group's release failure against every participating
    session while preserving the successful removals in the same result.
    Committed registrations and runtime publication keep their existing
    sequence.
