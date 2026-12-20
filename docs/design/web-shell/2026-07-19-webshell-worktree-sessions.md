# Web Shell Worktree-Isolated Sessions

[English](2026-07-19-webshell-worktree-sessions.md) | [简体中文](2026-07-19-webshell-worktree-sessions.zh-CN.md)

## Background

In Web Shell, a workspace previously could only effectively run one task at a time: all sessions shared the same working tree, so agent file edits, `git add`, `git checkout`, and similar operations directly mutated the main checkout. Running two independent tasks concurrently ("fix bug A" and "implement feature B") meant both sessions could overwrite the same files with unpredictable results.

The CLI already has worktree infrastructure:

- `enter_worktree` / `exit_worktree` tools: an agent can manually create and leave a worktree inside a session, but this operates at the **tool level** — the agent must invoke it itself and track path prefixes rather than running with a session-level working directory.
- `GitWorktreeService` (`packages/core/src/services/gitWorktreeService.ts`): mature worktree lifecycle management — creation (`createUserWorktree`), slug generation and validation, branch naming (`worktree-<slug>`), session markers, symlinked directories, worktree removal (`removeWorktree(worktreePath, signal?)` for directory removal and `removeUserWorktree(slug, { deleteBranch: true })` for worktree + branch removal), and startup orphan sweeping (`cleanupStaleAgentWorktrees`).
- Agent tool `isolation: "worktree"`: subagents can run in an isolated worktree and return results through a branch.

However, those operate at the **in-session** or **subagent** level. Users want **automatic isolation on session creation** — clicking "New session" creates a session working directly inside its own worktree, keeping the main checkout clean so multiple sessions can truly run in parallel.

## Goals

- Optional "worktree isolation" when creating a session: the daemon creates a git worktree and initializes the session directly in the validated worktree directory in one step while keeping workspace-anchored state bound to the parent workspace.
- Multiple worktree sessions in the same workspace run in parallel without interfering with one another.
- Keep the main checkout clean — all agent file operations occur inside the worktree.
- Reuse existing `GitWorktreeService` capabilities rather than reimplementing worktree management.
- Distinguish worktree sessions from plain sessions in the session list and git chip.
- Bind worktree lifecycle to the session: prompt to clean up or preserve when a session ends.
- Backward compatibility: behavior is unchanged when `worktree` is omitted, and older ACP child processes fall back to post-spawn `changeSessionCwd`.

## Non-goals

- No merge-back UI (merging worktree changes back to the main branch). Agents can run `git merge` / `git rebase` in the terminal; UI merge workflows are deferred to follow-up work.
- No cross-worktree file diffing or conflict resolution UI.
- Do not change `enter_worktree` / `exit_worktree` tool behavior — they remain in-session manual worktree tools.
- No worktree isolation for non-git workspaces (worktrees are a git concept).
- No remote worktree sync (push/pull).

## Current Flow

### Session Creation

```text
Web Shell UI (createSession)
  → SDK DaemonClient.createSession({ workspaceCwd, ... })
  → POST /session  (routes/session.ts)
  → resolveRuntimeForSessionCreation(body)
      → workspaceRegistry resolves workspace runtime
  → bridge.spawnOrAttach({ workspaceCwd, ... })
  → spawnChannel: spawn(cliEntry, { cwd: workspaceCwd })
      → ACP child process spawns with workspaceCwd as its process cwd
```

Key constraint: `workspaceCwd` must be a registered workspace in `workspaceRegistry`. A worktree path (such as `<repo>/.qwen/worktrees/my-task/`) is not a registered workspace and must not replace `workspaceCwd` as the channel spawn directory or session storage root.

### Worktree Infrastructure

- `GitWorktreeService.createUserWorktree(slug, baseBranch?, opts?)`: creates the worktree (detached with `branch: ''` when `detached: true`, or branch `worktree-<slug>`), returning `{ success, worktree: { path, branch } }`.
- Default worktree path: `<repoRoot>/.qwen/worktrees/<slug>/` (or custom `worktree.root`).
- `writeWorktreeSessionMarker(path, sessionId)`: writes the `.qwen-session` ownership marker.
- `GitWorktreeService.removeWorktree(worktreePath, signal?)` removes a worktree checkout directory without deleting a branch; `GitWorktreeService.removeUserWorktree(slug, { deleteBranch: true })` removes both the user-named worktree and its branch.
- `GitWorktreeService.cleanupStaleAgentWorktrees()`: startup orphan sweep limited to `^agent-[0-9a-f]{7}$` slugs older than 30 days (`worktreeCleanup.ts`); user-named worktrees created by `POST /session` (which uses `generateAutoSlug()` and rejects agent-shaped slugs) are reclaimed by the count-bounded retention sweeper (`worktree.maxRetained`, default `DEFAULT_RETENTION_COUNT = 15`, `worktree-retention.ts`).
- `WorktreeSession` sidecar (`worktreeSessionService.ts`): `{ slug, worktreePath, worktreeBranch, originalCwd, workspaceCwd?, originalBranch, originalHeadCommit, worktreeBase?, carriedEntries? }` stored at `<chatsDir>/<sessionId>.worktree.json` for `--resume` / reload recovery.
- `Config.relocateWorkingDirectory(newDir)`: runtime working-directory relocation (ACP skips `process.chdir` and `skipArtifactMigration: true` keeps `Storage` on the workspace); retained as a fallback for older ACP children.

### Git State Binding

- `WorkspaceGitState` (daemon, `workspace-git-state.ts`): one entry per workspace, watching branch changes via `watchRepoBranch(workspaceCwd)`.
- Web Shell wires `/diff` through `gitDiffWorkspaceCwd` (the workspace) together with `gitCwd: sessionWorktree?.path` (`App.tsx`) rather than mutating `WorkspaceGitState` itself.

## Design

### Core Approach

Add an optional `worktree` parameter to `POST /session`. Before spawning the session, the daemon creates a detached git worktree (`detached: true`, overlapping cold workspace-control channel `preheat()` with `createUserWorktree()` when no workspace-control channel is live), computes the canonical allowed worktree roots, and passes `initialCwd: { path, allowedRoots }` on `BridgeSpawnRequest` while keeping the ACP child's OS spawn directory (`spawnChannel`) fixed at `workspaceCwd`.

The bridge forwards `initialCwd` to the ACP child inside `session/new` `_meta["qwen.session.initialCwd"]` (`SESSION_INITIAL_CWD_META_KEY`, alongside `WORKTREE_MCP_DEFER_META_KEY` as a fallback hint for older children). The ACP child validates `initialCwd` before initializing the session using the same core checks as `qwen/control/session/cd`: trusted managed parent check, `stat`/`realpath`, `allowedRoots` containment, folder trust, restrictive sandbox, and remote execution environment (shell-sandboxed sessions are already refused at ACP construction). When valid, the child constructs `Config` directly with `targetDir = cwd = canonicalWorktreePath` and `storageTargetDir = workspaceCwd`, skipping the deferred-MCP relocation round trip and echoing `_meta["qwen.session.initialCwd"] = canonicalWorktreePath` in the `session/new` response.

Anchoring `storageTargetDir` on `workspaceCwd` keeps workspace-scoped durable state on the admission workspace (`Storage`, transcripts, sidecars, `SessionService`, `CronScheduler` durable task storage, `plansDir` / `getPlansAnchorTargetDir`, `ExtensionManager` `workspaceDir` activation key, `outputStyleCatalog`, workspace settings, folder-trust admission, and MCP approval ownership), while working-tree state (`targetDir`, `cwd`, `WorkspaceContext`, `FileDiscoveryService`, skills, hooks, and background MCP execution cwd) initializes once in the worktree checkout.

> **Why not the `--worktree` CLI flag?** The CLI `--worktree` startup flag (`worktreeStartup.ts`) is explicitly rejected in ACP mode (`"--worktree cannot be combined with --acp"`) because the ACP host owns per-session working directories and shares one child process across sessions in the workspace. Keeping `spawnChannel` anchored at `workspaceCwd` and passing per-session `initialCwd` via `session/new` `_meta` preserves shared-channel reuse and workspace-level storage anchoring.

```text
POST /session { cwd: "/repo", worktree: { slug?: "my-task" } }
  │
  ├─ resolveRuntimeForSessionCreation  (still resolves runtime via /repo)
  │
  ├─ Cold channel overlap + create worktree
  │   If workspace-control channel is cold: start bridge.preheat() concurrently
  │   GitWorktreeService("/repo").createUserWorktree("my-task", currentBranch)
  │   → /repo/.qwen/worktrees/my-task/  (detached or branch: worktree-my-task)
  │   (If creation fails before spawnOrAttach, retire unused preheated channel)
  │
  ├─ bridge.spawnOrAttach({
  │     workspaceCwd: "/repo",          ← workspace registration / channel cwd / storageTargetDir
  │     worktree: { slug, path, branch },
  │     initialCwd: {
  │       path: "/repo/.qwen/worktrees/my-task",
  │       allowedRoots: ["/repo/.qwen/worktrees"],
  │     },
  │     onFailedSpawnTeardown,          ← gates rollback removal on definitive teardown
  │   })
  │   └─ ACP session/new { cwd: "/repo", _meta: { "qwen.session.initialCwd": { path, allowedRoots }, "qwen.session.deferMcpDiscovery": true } }
  │
  ├─ ACP child (process cwd remains "/repo")
  │   ├─ Validates initialCwd (trusted parent → stat/realpath → allowedRoots → folderTrust → sandbox)
  │   ├─ Constructs Config with targetDir/cwd = canonical worktree, storageTargetDir = "/repo"
  │   ├─ Initializes once in the worktree (background MCP, skills, memory, commands)
  │   └─ Echoes _meta["qwen.session.initialCwd"] = canonical worktree path
  │
  └─ Daemon route verifies receipt
      ├─ Receipt matches realpath(worktree.path) → skip post-spawn changeSessionCwd
      └─ Older child omits receipt → fall back to changeSessionCwd(worktree.path, allowedRoots)
```

### Data Flow Changes

```text
SDK CreateSessionRequest
  + worktree?: { slug?: string }                         [added]

BridgeSpawnRequest
  + initialCwd?: { path: string; allowedRoots?: string[] } [added] validated initial session cwd
  + onFailedSpawnTeardown?: (s: Promise<boolean>) => void  [added] failed-spawn teardown observer
  + worktree?: {                                           [added] worktree metadata
      slug: string;
      path: string;
      branch: string;
      baseCommit?: string;
      baseBranch?: string;
    }

ACP session/new _meta (request & response)
  + "qwen.session.initialCwd" (SESSION_INITIAL_CWD_META_KEY)
      request:  { path: string; allowedRoots?: string[] }
      response: string (canonical applied path receipt)

Core ConfigParameters / CLI loadCliConfig hostPolicy
  + ConfigParameters.storageTargetDir?: string            [added] anchors Storage, plansDir, ExtensionManager
  + hostPolicy.initialWorkingDir?: string                 [added] sets workingDir while keeping workspace ownership on cwd

BridgeSession
  + currentCwd?: string                                   [set on one-step receipt]
  + worktree?: { slug, path, branch, ... }                [returned to caller]

DaemonSessionSummary (SSE / REST)
  + worktree?: { slug, path, branch }                     [shown in session list]
```

### Daemon Side

#### `POST /session`, `POST /session/:id/worktree-reset`, and `create_sub_session` (`isolation: 'worktree'`)

- Validate the git repository, worktree root, slug, runtime generation, and load admission before creating the checkout.
- For `POST /session` and `POST /session/:id/worktree-reset`, when the workspace-control channel (`isWorkspaceControlLive?.() ?? isChannelLive?.()`) is cold, kick off `bridge.preheat()` concurrently with `createUserWorktree()`. If worktree creation fails before reaching `spawnOrAttach`, retire the newly preheated idle channel via `getIdleChannelCandidate()` + `reclaimIdleChannel()` so a failed request does not leave a session-less child resident when `channelIdleTimeoutMs` is `0`. `create_sub_session` (`isolation: 'worktree'`) currently spawns without this preheat overlap.
- Pass `initialCwd: { path, allowedRoots }` and `onFailedSpawnTeardown` to `bridge.spawnOrAttach(...)` (for `POST /session`, `create_sub_session` with `isolation: 'worktree'`, and `initialCwd` on `worktree-reset` replacement spawns).
- After `spawnOrAttach` resolves, check whether `session.currentCwd` already landed at `realpathSync(worktree.path)`. If so, skip `changeSessionCwd`; if `currentCwd` is unset or still equals `workspaceCwd` (older ACP child or stub), fall back to `changeSessionCwd`; if `currentCwd` is an unexpected path, fail closed (returning `500 worktree_relocate_failed` on `POST /session`, or rejecting and rolling back the child session + worktree on `create_sub_session`).
- Enforce one unified rollback ownership rule across all post-spawn and failed-spawn error paths (`session_id_not_honored`, generation close, relocation failure, persistence failure, timed-out / abandoned `newSession`, unregistered-session cleanup, `startup_config_rejected`, `approvalMode` failure): once a child may have entered the worktree, remove the checkout only after a definitive session/channel teardown, and log when teardown is inconclusive and the checkout must be preserved.

#### ACP Child & Config Anchoring

- `spawnChannel` keeps spawning the ACP child with `cwd: workspaceCwd` (unchanged).
- `resolveInitialSessionWorkingDir` validates `_meta["qwen.session.initialCwd"]` only when `isTrustedManagedParent()` is true; untrusted parents are silently ignored.
- When `initialWorkingDir` is accepted, `deferMcpDiscovery` is disabled so MCP discovery starts once asynchronously in the background with the worktree as execution cwd while MCP approval lookup and settings stay anchored on `workspaceCwd`.
- `Config` anchors `Storage`, `CronScheduler` durable task storage, `plansDir`, `getPlansAnchorTargetDir()`, `ExtensionManager` (`workspaceDir`), and stale-agent-worktree sweep root to `storageTargetDir ?? targetDir`, and `loadCliConfig` keeps `loadOutputStyleCatalog` on the admission `cwd`.

#### Worktree Cleanup & Retention

User-named worktrees created by `POST /session` are reclaimed by the daemon's count-bounded retention sweeper (`worktree.maxRetained`, default `DEFAULT_RETENTION_COUNT = 15`, `packages/cli/src/serve/server/worktree-retention.ts`), which snapshots checkouts before removal so sessions remain restorable (`worktreeRemoved` / `canRestore`). Separate startup orphan sweeping (`cleanupStaleAgentWorktrees`, `worktreeCleanup.ts`) applies only to `^agent-[0-9a-f]{7}$` slugs older than 30 days.

### SDK Side

```ts
// DaemonClient.ts
export interface CreateSessionRequest {
  // ... existing fields
  /** Create a worktree-isolated session. Slug is optional and auto-generated when omitted. */
  worktree?: { slug?: string };
}

// DaemonWorktreeInfo (session list / SSE events)
export interface DaemonWorktreeInfo {
  slug: string;
  path: string;
  branch: string;
  baseCommit?: string;
  baseBranch?: string;
  worktreeRemoved?: boolean;
  canRestore?: boolean;
}
```

### Web Shell Side

_(Existing Web Shell surface; not modified by the one-step daemon initialization PR.)_

#### New Session UI

Web Shell creates sessions lazily: clicking "New session" only clears frontend state (`clearSession`), and the daemon session is created on the first submitted prompt (`ensureSessionForPrompt` → `createAndAttachSessionForPrompt` → `sessionActions.createSession`). The worktree option flows through that path: `createNewSession` remembers whether the next session should use worktree isolation, and `ensureSessionForPrompt` passes `worktree` to `createSession`.

Add a worktree option next to the "New session" button in two possible forms:

**Minimal option (recommended first)**: when the workspace is a git repository, automatically send `worktree: {}` (auto slug) on new session creation so every new session is isolated by default.

**Optional toggle**: add a dropdown/toggle next to "New session" letting users choose between a plain session and a worktree-isolated session.

Start with the minimal option, controllable via settings or a workspace-level toggle.

#### Session List

Worktree sessions display a worktree badge in the session list (`POST /session` creates detached checkouts with `branch: ''` until explicitly branched via `POST /session/:id/worktree-branch`, so the badge falls back to the slug or short SHA):

```text
┌─────────────────────────────────────────┐
│ 💬 Fix login bug                        │  ← plain session
│    main                                 │
├─────────────────────────────────────────┤
│ 💬 Add dark mode  ⑂ add-dark-mode       │  ← detached worktree session (slug / short SHA)
│    add-dark-mode                        │
└─────────────────────────────────────────┘
```

#### Git Chip

A worktree session's git chip falls back to the worktree slug or short SHA while detached (or shows the branch name after explicit branching), and queries git status against the session's `worktree.path` (`gitCwd: sessionWorktree?.path`) while `WorkspaceGitState` (`workspace-git-state.ts`) continues watching `watchRepoBranch(workspaceCwd)`.

> **Existing foundation**: the daemon also exposes `POST /session/:id/cd` and emits `session_cwd_changed` (`bridge.changeSessionCwd`), which Web Shell mappers do not consume. With one-step `initialCwd`, worktree sessions do not need a post-spawn cd event; returning `worktree.path` and `currentCwd` in the session creation response lets Web Shell query git status directly against the worktree path.

#### `/diff`

In a worktree session, `/diff` keeps `gitDiffWorkspaceCwd` on the admission workspace and passes `gitCwd: sessionWorktree?.path` (`App.tsx`) so diffs inspect the worktree rather than the main checkout.

### Refresh Strategy

Git status refresh for worktree sessions matches plain sessions (focus / branch changes / 30s polling), passing `gitCwd: sessionWorktree?.path` while `workspace-git-state.ts` watches `watchRepoBranch(workspaceCwd)` (which shares `.git` reflog updates).

## Compatibility

- **Old daemon + new client**: client passes `worktree`, old daemon ignores unknown fields and creates a plain session (graceful degradation without error).
- **New daemon + old client**: `worktree` is omitted, behavior is unchanged.
- **New daemon + old ACP child**: old child ignores `SESSION_INITIAL_CWD_META_KEY`, honors `WORKTREE_MCP_DEFER_META_KEY`, omits the receipt, and the daemon falls back to post-spawn `changeSessionCwd`.
- **Non-git workspace**: passing `worktree` returns `400 worktree_not_git_repo`; client surfaces the error to the user.
- **Worktree creation failure** (disk full, permissions, branch conflict, merge in progress): returns `400`/`409`/`500`, no session is created, and any cold preheat started for the request is retired.
- **Abnormal session exit** (daemon crash, `kill -9`): user-named worktrees remain under `.qwen/worktrees/` until reclaimed by the count-bounded retention sweeper (`worktree.maxRetained`, default `15`); `cleanupStaleAgentWorktrees` sweeps only `^agent-[0-9a-f]{7}$` slugs after 30 days.

## Key Changes

| Action       | File                                                                                            | Description                                                                                                                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Modify       | `packages/core/src/config/config.ts`                                                            | Add `storageTargetDir` to anchor `Storage`, `plansDir`, `getPlansAnchorTargetDir`, `ExtensionManager`, and stale-worktree sweep on the workspace while `targetDir`/`cwd` point at the worktree                                                                           |
| Modify       | `packages/cli/src/config/config.ts`                                                             | Add `hostPolicy.initialWorkingDir` to set `workingDir` (`targetDir`, `cwd`, `FileDiscoveryService`) while keeping `storageTargetDir`, `outputStyleCatalog`, settings, trust, and MCP approvals on `cwd`                                                                  |
| Modify       | `packages/acp-bridge/src/bridgeTypes.ts`                                                        | Add `SESSION_INITIAL_CWD_META_KEY`, `BridgeSpawnRequest.initialCwd` (`{ path, allowedRoots? }`), `onFailedSpawnTeardown`, and `worktree`                                                                                                                                 |
| Modify       | `packages/acp-bridge/src/channel-harness.ts` & `session-control-plane.ts`                       | Forward `initialCwd` in `session/new` `_meta`, parse canonical receipt into `effectiveCwd`/`currentCwd`, keep `spawnChannel` at `workspaceCwd`, and notify `onFailedSpawnTeardown` on async/inconclusive spawn failures                                                  |
| Add / Modify | `packages/cli/src/acp-integration/initial-cwd.ts` & `acpAgent.ts`                               | Validate `initialCwd` from trusted managed parents (mirroring `session/cd`), pass `initialWorkingDir` to `loadCliConfig`, skip `deferMcpDiscovery`, and echo canonical receipt in `NewSessionResponse._meta`                                                             |
| Add / Modify | `packages/cli/src/serve/routes/worktree-initial-cwd.ts`, `session.ts` & `create-sub-session.ts` | Handle worktree creation/reset and worktree sub-session spawns with one-step `initialCwd`, `changeSessionCwd` fallback, unified definitive-delete rollback, and (for `POST /session` / `worktree-reset`) cold workspace-control `preheat()` overlap + failure retirement |
| Modify       | `packages/sdk-typescript/src/daemon/DaemonClient.ts`                                            | Add `worktree` to `CreateSessionRequest`                                                                                                                                                                                                                                 |
| Modify       | `packages/sdk-typescript/src/daemon/types.ts`                                                   | Add `worktree` to `DaemonSessionSummary`                                                                                                                                                                                                                                 |
| Modify       | `packages/web-shell/client/App.tsx`                                                             | Pass `worktree` in `createSession`; follow session cwd for git status                                                                                                                                                                                                    |
| Modify       | Session list & git chip components                                                              | Display worktree badge (falling back to slug / short SHA while detached) and follow session active cwd                                                                                                                                                                   |

## Test Plan

### Unit Tests

- Core `Config` & CLI `loadCliConfig`: `storageTargetDir` / `hostPolicy.initialWorkingDir` direct `targetDir`/`cwd`/`WorkspaceContext`/`FileDiscoveryService` to the worktree while anchoring `Storage`, `SessionService`, `plansDir` (including absolute workspace `plansDirectory`), `ExtensionManager` activation overrides, and `outputStyleCatalog` on the admission workspace; `provisionalWorkspace`, `agentHostReadOnly`, and SSH workspaces suppress `initialWorkingDir`.
- ACP `initial-cwd` & `acpAgent`: validates trusted-parent gating, symlinked `path`/`allowedRoots`, containment (`rel !== '..'` and symlink escape), `directory_not_found`, `folderTrust`, `restrictive_sandbox`, remote execution environments, MCP-defer bypass, and canonical receipt echo.
- `acp-bridge` (`channel-harness` & `session-control-plane`): sends `SESSION_INITIAL_CWD_META_KEY` alongside `WORKTREE_MCP_DEFER_META_KEY`, records `currentCwd` on receipt, leaves `currentCwd` unset for older children, and reports teardown settlement via `onFailedSpawnTeardown`.
- `POST /session`, `POST /session/:id/worktree-reset`, & `create_sub_session` (`isolation: 'worktree'`): one-step spawn skips `changeSessionCwd`, legacy stub falls back to `changeSessionCwd`, unexpected `currentCwd` fails closed and rolls back, and failed-spawn / generation-close / `session_id_not_honored` / `startupConfig` rollbacks follow the definitive-delete rule. Cold `isWorkspaceControlLive() === false` overlaps `preheat()` with `createUserWorktree()` and retires on pre-spawn failure (covered for `POST /session` and `worktree-reset`; `create_sub_session` has no preheat overlap yet).
- `GitWorktreeService.createUserWorktree`, SDK `createSession({ worktree })`, and Web Shell `createSession`: existing coverage retained.

### Integration / Browser Verification

- Create a worktree session → initializes once in the worktree (1 `available_commands_update`, 0 `session_cwd_changed`, MCP starts once in worktree cwd) → main checkout stays clean, transcripts/sidecars/plans/extension overrides remain workspace-anchored, and restart `POST /session/:id/load` restores in the worktree.
- Create two worktree sessions concurrently → isolated from each other.
- Reset a worktree session (`POST /session/:id/worktree-reset`) → one-step initialization with worktree-only skills reflected immediately.
- Cold secondary workspace worktree `POST /session` → `preheat()` overlaps `git worktree add`, measurably reducing cold latency.
- Session exit → clean worktree auto-removed; dirty worktree preserved with user prompt.
- Git chip and `/diff` reflect worktree branch and diff.
- Non-git workspace returns a clear `400` error; daemon restart sweeps orphan `agent-*` worktrees.

## Risks and Controls

- **Risk**: Worktree creation and cold child startup add latency to `POST /session`. **Control**: Initialize directly in the worktree in one step via `SESSION_INITIAL_CWD_META_KEY` (eliminating double initialization and synchronous post-spawn MCP relocation) and overlap cold workspace-control `preheat()` with `createUserWorktree()` (retiring unused preheated channels on pre-spawn failure).
- **Risk**: Pointing `targetDir` at the worktree during spawn could accidentally shift workspace-anchored state or allow rollback to delete a checkout under a live/abandoned child session. **Control**: Anchor `Storage`, `plansDir`, `ExtensionManager`, `outputStyleCatalog`, settings, trust, and MCP approvals on the admission workspace (`storageTargetDir` / `cwd`), and gate all worktree rollback removals on definitive session/channel teardown (logging a warning when preserved).
- **Risk**: Leftover worktrees consume disk space. **Control**: User-named worktrees created by `POST /session` are bounded by the retention sweeper (`worktree.maxRetained`, default `DEFAULT_RETENTION_COUNT = 15`, `worktree-retention.ts`, snapshotting before removal so `worktreeRemoved`/`canRestore` remain actionable); `cleanupStaleAgentWorktrees` sweeps `^agent-[0-9a-f]{7}$` slugs after 30 days.
- **Risk**: Branch collision between the worktree and the main checkout. **Control**: `POST /session` passes `detached: true` (`createUserWorktree` returns `branch: ''`), avoiding branch collisions until a user explicitly creates a branch via `POST /session/:id/worktree-branch`.
- **Risk**: Users cannot tell which worktree holds their changes. **Control**: Session summaries and the session list display worktree slug/path metadata (and branch name once explicitly branched).
- **Risk**: Under `sessionScope: 'single'`, a second `POST /session` would attach to an existing main-checkout session and ignore `worktree`. **Control**: Worktree sessions force `sessionScope: 'thread'`.

## Phased Rollout

### Phase 1: Daemon + SDK (Core Pipeline)

1. Add `storageTargetDir` (`core`), `hostPolicy.initialWorkingDir` (`cli`), `SESSION_INITIAL_CWD_META_KEY` / `BridgeSpawnRequest.initialCwd` / `onFailedSpawnTeardown` (`acp-bridge`), and `initial-cwd` validation (`acp-integration`).
2. Wire one-step `initialCwd` (with `changeSessionCwd` fallback), cold workspace-control `preheat()` overlap + retirement, and unified rollback in `POST /session` and `POST /session/:id/worktree-reset`.
3. Add `worktree` to SDK `CreateSessionRequest` and `DaemonSessionSummary`.
4. Unit and end-to-end tests.

### Phase 2: Web Shell UI

1. Pass `worktree` in `createSession`.
2. Route git chip and `/diff` to the session's active cwd.
3. Show worktree badges in the session list.
4. Browser verification.

### Phase 3: Lifecycle Management (Follow-up)

1. Worktree cleanup policy on session exit.
2. Leftover worktree listing and manual cleanup UI.
3. Agent-side merge-back assistance for worktree sessions.
