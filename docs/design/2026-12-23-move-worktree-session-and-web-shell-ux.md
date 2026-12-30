# Move Worktree Sessions Across Workspaces & Web Shell Move UX

[English](2026-12-23-move-worktree-session-and-web-shell-ux.md) | [简体中文](2026-12-23-move-worktree-session-and-web-shell-ux.zh-CN.md)

Status: accepted

## Problem

`session_move_v1` (see [2026-11-30-move-session-between-workspaces.md](2026-11-30-move-session-between-workspaces.md)) rejects any session with a `<sessionId>.worktree.json` sidecar and hides the Web Shell "Move to workspace…" menu entry for all worktree-bound sessions. In Git-heavy workflows where almost every session runs in a managed worktree, users effectively cannot move sessions between workspaces—including between sibling checkouts of the same repository (e.g. linked worktrees or separate clones).

In addition, the Web Shell move UX has three friction points for multi-workspace users:

1. `MoveSessionDialog` renders a flat list of buttons with no search/filter input.
2. Sidebar multi-select supports bulk pin, archive, and delete, but not bulk move.
3. Sessions Overview (desktop table actions, desktop bulk bar, mobile action sheet, and mobile batch sheet) has no move entry.

## Goals

- Support moving idle worktree-bound sessions across registered, trusted, non-SSH, non-live workspaces via `POST /session/:id/move`, advertised by a new capability feature `session_move_worktree_v1`.
- **Same-repository workspaces** (either sharing `--git-common-dir` or separate clones of the same repository): create a new managed worktree under the target workspace (including workspaces that are repository subdirectories), carry the session's branch (when safe), exclusive commits, staged index content and unstaged working-tree changes separately, deleted-to-directory replacements, and untracked files, rebind the session (and any descendant sessions whose cwd lies inside the worktree) to the new worktree, and remove the source worktree once the target is published. Migration refuses with `worktree_conflict` when the target workspace is the source worktree or inside it, when the source holds state that carry cannot represent (non-disposable ignored files, hidden index bits, paused Git operations, populated gitlinks), or when an untracked entry cannot be enumerated, represented (for example a nested Git repository directory), or copied. The source state is snapshotted before copy and re-checked after copy and before cleanup; any change after copy preserves the source worktree and reports `preservedWorktreePath` instead of deleting it, and branch cleanup uses the expected commit SHA.
- **Different repositories** (or non-Git target, or source worktree already removed/missing): fall back to moving the conversation history only, landing the session at the target workspace root (`cwd = target.projectRoot`) with no `.worktree.json`. If the source worktree is clean (`worktreeHasWork` reports no tracked, untracked, ignored, hidden-index, pending-operation, or submodule state), has no unmerged commits, and no other registered workspace lives inside it, remove it; otherwise strip the session marker and keep the directory intact while reporting `worktreeOutcome: 'detached_kept_source'` and `preservedWorktreePath`.
- **Web Shell UX**:
  - Enable "Move to workspace…" for worktree sessions when the daemon advertises `session_move_worktree_v1`.
  - Add a workspace filter input to `MoveSessionDialog` and support both single-session and bulk move modes.
  - Add bulk move to the sidebar multi-select footer.
  - Add single-session and bulk move to Sessions Overview (desktop and mobile).

## Non-goals

- Moving busy sessions, archived sessions, managed-engine sessions, virtual subagents, channel sessions, sessions with scheduled tasks, or sessions with source-workspace uploaded attachments.
- Overwriting an existing conflicting branch in a separate-clone target repository.
- Silently discarding uncommitted changes or unmerged commits on cross-repository moves.
- Managed-mode equivalence (`session_move_worktree_v1` is `NO_MANAGED_EQUIVALENT`).

## Design

### 1. Capability advertisement

- Add `session_move_worktree_v1` to `SERVE_CAPABILITY_REGISTRY` (`packages/sdk-typescript/src/daemon/capabilities.ts`), `DAEMON_CHAT_CAPABILITY_MAP` (`packages/web-shell/client/daemon/chat-capabilities.ts`), and `CAPABILITY_PARITY` (`NO_MANAGED_EQUIVALENT`).
- Web Shell keeps hiding "Move to workspace…" for worktree sessions when connected to an older daemon that advertises `session_move_v1` without `session_move_worktree_v1`.

### 2. Core storage support (`packages/core`)

- Extend `SessionMoveRefusal` with `'worktree_conflict'` and `'worktree_occupied'`.
- Extend `SessionMoveOptions` (shared by `moveSessionToProject` and the multi-session `moveSessionsToProject`) with `relocations?: ReadonlyMap<string, SessionMoveRelocation>`, where each entry is `{ cwd: string; worktreeSession: WorktreeSession | null }`:
  - `cwd` is written to the session's first transcript record and cwd sidecar (default `target.projectRoot`).
  - `worktreeSession` non-null writes the replacement `<sessionId>.worktree.json` at the target before source deletion; `null` omits the target worktree sidecar and removes the source one after publication. When the target chats directory aliases the source (shared storage), the sidecar is rewritten or removed in place.
  - Sessions without an entry keep the default worktree refusal (`worktree`) and land at the target root.
- `assertSessionMoveSupported(..., { allowWorktree })` allows the worktree sidecar check to be skipped for sessions covered by a relocation.
- The target worktree sidecar is written inside the commit sync step and removed if target publication rolls back, keeping transcript and worktree binding atomic.

### 3. Daemon worktree relocation (`packages/serve/src/server/session-move-worktree.ts`)

`moveDaemonSession` already moves a session group (`sessionIds`: the requested root plus its descendants) with per-session busy/channel guards. Worktree relocation runs for every session in the group that has a valid `<sessionId>.worktree.json`:

1. **Removed or missing source worktree** (`sidecar.worktreeRemoved !== undefined` or `worktreePath` does not exist):
   - Move conversation only to target workspace root (`relocation.cwd = target.projectRoot`, `worktreeSession = null`).
   - Return `worktreeOutcome: 'detached_missing_source'`.
2. **Active source worktree**:
   - Attest sidecar ownership before using its paths: when `sidecar.workspaceCwd` is present it must resolve to the source workspace, `sidecar.originalCwd` must resolve to the source workspace or its repository top level, the checkout must be a linked worktree (not a repository's primary working tree) strictly inside a managed worktree root (current `worktree.root` or default `.qwen/worktrees`), and every active checkout requires a valid `.qwen-session` marker owned by this session, including for legacy sidecars. Recheck ownership before removing a checkout or releasing its marker. Any mismatch refuses with `worktree_conflict` (`409`), or `worktree_occupied` for a missing/foreign marker, before any destructive action.
   - Inspect the worktree marker (`readWorktreeSessionMarkerStrict`). If another session owns it, refuse with `worktree_occupied` (`409`).
   - Verify the checkout is registered and readable (`getRegisteredWorktreeBranch`), and check for an unmerged index (`git ls-files -u`). If unmerged, refuse with `worktree_conflict` (`409`).
   - Before same-repository migration, check for source state that dirty-state carry cannot represent (`worktreeHasWork(..., { uncarriedOnly: true })`: non-disposable ignored entries, hidden index bits such as `assume-unchanged`/`skip-worktree`, intent-to-add entries, paused merge/rebase/cherry-pick/revert/bisect operations, populated gitlinks, and nested `.git` entries found under ancestors of tracked files), and reject any target workspace whose real path is the source worktree or lies inside it. If present, refuse with `worktree_conflict` (`409`) so removing the source checkout can never silently discard that state.
   - Classify the repository relationship between source worktree and target workspace:
     - `shared_common_dir`: resolved `git rev-parse --git-common-dir` realpaths match.
     - `separate_clone`: both are Git repos with different common dirs, and either their root commits (`rev-list --max-parents=0 HEAD`) intersect or (when shallow) their normalized `origin` remote URLs match. Normalization keys include protocol, user, host, effective port (scheme default when omitted), and path, so distinct protocols, users, or ports stay separate repositories.
     - Resolve relative local origins from the Git checkout root even when the workspace is a subdirectory. Preserve literal backslashes in POSIX filenames.
     - Refuse a separate-clone move with `worktree_conflict` if the source branch name starts with a dash. Git would interpret that name as an option.
     - `different_repo`: target is not a Git repo or belongs to a different repository.
   - **Same repo (`shared_common_dir`)**:
     - Anchor the target `GitWorktreeService` at the target workspace cwd (not the repository top level) so a workspace that is a repository subdirectory gets its worktree under `<workspace>/worktree.root` and the relocated cwd remains inside the target project.
     - Allocate a non-colliding slug under the target workspace's `worktree.root` (preferring `sidecar.slug` when valid, appending a numeric suffix if occupied).
     - Snapshot the source checkout state (HEAD, branch, staged diff, unstaged diff, untracked entry identities) before copying, and immediately reject with `worktree_conflict` if the snapshot's HEAD or branch no longer equals the preflight plan's `headCommit`/`sourceBranch`. All carry and snapshot diffs pin `--no-ext-diff --no-textconv -U3 --src-prefix=a/ --dst-prefix=b/` so repository settings such as `diff.noprefix` or `diff.mnemonicPrefix` cannot strip or rewrite path prefixes.
     - Create the target worktree detached at `headCommit` and carry dirty state through the shared fail-closed carry path (separate staged and unstaged patches applied with `-p1`, deleted-to-directory replacements, untracked copies). After carry, verify that target staged paths, unstaged paths, and untracked entries match the source; mismatch throws `worktree_conflict` and rolls back the target. If creation or carry fails, source is untouched and the target worktree is rolled back.
     - Verify the source snapshot still matches after copy; write the exclusive session marker in the target worktree.
     - Build the new `WorktreeSession` sidecar (`slug`, `worktreePath`, `worktreeBranch`, `originalCwd` = target workspace cwd, `workspaceCwd` = target workspace cwd, `originalBranch` = target checkout branch, `originalHeadCommit` = target checkout HEAD, `worktreeBase` = preserved base or `headCommit`).
     - Move transcript & sidecars via `source.moveSessionsToProject(persisted, target, { relocations })` (all worktree-bound sessions in the group staged first and finalized together).
     - If `sourceBranch` is non-empty: detach the source worktree first, verify `refs/heads/<sourceBranch>` still points to `headCommit`, and atomically attach the target worktree via `git symbolic-ref HEAD refs/heads/<sourceBranch>`.
     - Best-effort remove the source worktree directory without deleting the migrated branch.
     - Return `worktree` summary and `worktreeOutcome: 'migrated'`.
   - **Same repo (`separate_clone`)**:
     - Fetch `HEAD` from `sourceWorktreeReal` into the target repository (`git fetch --no-tags <sourceWorktreeReal> HEAD`) so `headCommit` and all exclusive commits exist in the target object store.
     - Pick the target branch: use `sourceBranch` when non-empty and not already present in the target repo; otherwise stay detached (never overwrite an existing conflicting branch in target).
     - Create the target worktree at `headCommit` (detached), then carry tracked staged/unstaged changes (`git diff --cached --binary -U3 --src-prefix=a/ --dst-prefix=b/ HEAD` → `git apply -p1 --index`, `git diff --binary -U3 --src-prefix=a/ --dst-prefix=b/` → `git apply -p1`), deleted-to-directory removals, and contained untracked file copies, verifying target staged/unstaged/untracked path sets match source before cleanup. Enumeration failures, copy failures, path mismatches, nested Git repository directories, and unsupported entry types throw `worktree_conflict` before publication. If creating a target branch, attach it via `git branch <name> <headCommit>` + `git symbolic-ref HEAD refs/heads/<name>`.
     - Write marker, move transcript & sidecars, and best-effort remove the source worktree checkout (keeping any non-managed source branch safe).
     - Return `worktree` summary and `worktreeOutcome: 'migrated'`.
   - **Different repo (`different_repo`)**:
     - Move conversation only to target workspace root (`relocation.cwd = target.projectRoot`, `worktreeSession = null`).
     - Check whether the source worktree has any work (`worktreeHasWork` plus a workspace-environment `git status --ignored=matching` pass so `GIT_CONFIG_GLOBAL` excludes are honored), has commits at its actual `HEAD` unreachable from any ref other than the slug branch slated for deletion (`for-each-ref --contains <head>` anchored at `sourceWorktreeReal` and requiring `HEAD === headCommit` — never re-resolving `slug` against a possibly changed `worktree.root`), or contains another registered workspace, nested Git worktree (`git worktree list --porcelain -z` plus `.git`/`.qwen-session` checks under worktree container dirs, and nested `.git` entries under tracked-directory ancestors), or other session marker inside it.
     - If clean and unprotected: best-effort remove the source worktree (deleting a slug-owned branch only when its ref still equals the expected commit SHA) and return `worktreeOutcome: 'detached_cleaned_source'`.
     - If dirty or ahead (or check indeterminate): remove only the source worktree session marker, keep the directory intact, and return `worktreeOutcome: 'detached_kept_source'` with `preservedWorktreePath`.
   - Before transferring a branch or cleaning the source, check the source record in `git worktree list --porcelain -z`. Preserve a locked source and return `preservedWorktreePath`. If Git refuses removal during cleanup or rollback, leave the checkout in place.
   - **Cleanup preservation**: before removing a migrated source worktree, re-verify the captured snapshot, uncarried-state check, and nested-worktree/session-marker check; if any change appeared after copy, or another registered workspace or nested worktree lives inside the source worktree, keep the source directory, remove its session marker, report `preservedWorktreePath`, and leave the target detached when the shared branch stayed in the preserved source. Branch deletion always uses `update-ref -d refs/heads/<branch> <plan.headCommit>` (the commit actually migrated into target), never a later snapshot or current branch tip.
   - **Descendant sessions**: group members without their own sidecar whose first transcript record cwd lies inside a migrated source worktree are relocated to the matching path under that worktree's target location instead of the target workspace root.
   - After a partial rollback, keep the worktrees referenced by surviving target transcripts and any corresponding new sidecars. A descendant in a directory such as `..cache` still references its ancestor’s worktree. Remove unreferenced staged worktrees in reverse order. Delete a newly created target branch only after its checkout was removed and only if its tip still matches the staged commit.
   - **Aggregate result**: The response keeps `movedSessionIds` for group moves and adds the requested root session's `worktree` / `worktreeOutcome` plus the first `preservedWorktreePath` (root preferred) when any session in the group has a worktree disposition.

### 4. Web Shell UX (`packages/web-shell`)

- Extract shared target-resolution helpers in `packages/web-shell/client/utils/session-move-targets.ts` used by both `WebShellSidebar` and `SessionOverviewPanel`.
- Both bulk move entry points process selected ancestors first within each workspace, including across unselected intermediate sessions known to the UI. Skip descendants already reported in `movedSessionIds`. If an ancestor fails, keep its selected descendants with it for retry. A change of daemon or client stops further submissions. Follow a moved session only if it is still current and navigation has not changed.
- Enhance `MoveSessionDialog`:
  - Add a search input to filter target workspaces by label or path.
  - Support single-session and multi-session titles/summaries, an optional skipped-count notice for running or otherwise non-movable selected sessions, and an optional worktree behavior hint. In a multi-source bulk move, selected sessions already in the chosen target workspace are skipped as already placed.
- Sidebar (`WebShellSidebar`):
  - Allow worktree sessions in `getMoveTargets` when `session_move_worktree_v1` is advertised, preserving the drag-to-move behavior and `movedSessionIds` tracking introduced on main.
  - Add a bulk "Move" button in the multi-select action bar that opens `MoveSessionDialog` for movable selected sessions, executes moves, keeps failed items selected, refreshes affected workspaces, and switches workspace if the active session moved (single and bulk paths share updated descendant tracking and daemon-identity guards).
- Sessions Overview (`SessionOverviewPanel`, `OverviewMobileList`, `OverviewMobileBatchBar`):
  - Add single-session "Move to workspace…" action in desktop row actions and mobile row action sheet.
  - Add bulk "Move to workspace…" action in desktop selection toolbar and mobile batch action sheet.
  - Refresh overview data and affected workspaces after move, and notify navigation when the current session moved.

## Acceptance Criteria

1. Moving a worktree session between two workspaces sharing `.git` (e.g. linked checkouts) migrates branch, exclusive commits, staged/unstaged edits, and untracked files into a new worktree under the target workspace and removes the source worktree.
2. Moving a worktree session between two separate clones of the same repository fetches commits and migrates branch (when non-conflicting), staged/unstaged edits, and untracked files into a new target worktree.
3. Moving a worktree session to a different repository (or non-Git workspace) lands the session at the target workspace root; a clean source worktree is removed, while a source worktree with tracked, untracked, ignored, hidden-index, pending-operation, or submodule work (or exclusive commits) is preserved with `preservedWorktreePath` reported.
4. Moving a worktree session whose worktree was already removed lands cleanly at the target workspace root.
5. An unmerged index, uncarried source state (ignored files, hidden index bits, paused Git operations, populated gitlinks, nested `.git` under tracked directories), an unattested sidecar path (workspace mismatch, primary/out-of-root checkout), or a foreign or missing worktree marker returns `409` and leaves both workspaces untouched; a failed move rolls back any newly created target worktree.
6. Same-repository migration preserves `sidecar.slug` when free, supports target workspaces that are repository subdirectories (worktree created under the workspace), preserves staged index content separately from unstaged working-tree content, fails closed on uncopyable/nested untracked entries, and relocates descendant sessions whose cwd is inside the migrated worktree to the new worktree path.
7. Migration refuses a target workspace that is the source worktree or nested inside it; dirty patches apply to the exact original paths even with `diff.noprefix=true`; staging rejects when snapshot HEAD/branch diverges from the plan; source worktrees containing nested worktrees/session markers (including nested `.git` entries inside tracked directories) are refused or preserved, never deleted along with a nested checkout; cross-repo unmerged-commit checks run on the recorded worktree path rather than re-resolving by slug; branch deletion is conditional on `plan.headCommit`.
8. Bulk move UI deduplicates group responses via `movedSessionIds`: a selected child already moved with its parent is not requested again, its selection is cleared, and a moved current session (including an unselected open descendant moved with its parent) is followed in both the sidebar and Sessions Overview.
9. `MoveSessionDialog` filters workspaces by name or path; sidebar multi-select supports bulk move; Sessions Overview supports single and bulk move on both desktop and mobile.
10. All i18n catalogs include the new keys and pass unit tests, build, and typecheck.
11. Worktree migration git invocations disable hooks, fsmonitor, diff drivers, and clean/smudge filters and allow only the file protocol, so repository-local configuration cannot execute commands; migrations whose tracked files use repository-configured filters fail closed instead of materializing raw blobs; untracked symlinks count as work for cross-repo cleanup; shared-directory worktree sidecars swap inside the transcript publication transaction and surviving published targets keep their sidecar; a shared-common-dir target sidecar records its branch only after finalize attaches it; partial rollbacks drop only the worktrees of moves that actually rolled back (and keep an ancestor worktree still referenced by a surviving descendant); and source checkouts are revalidated immediately before removal, preserving late changes.
