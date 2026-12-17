# Daemon Worktree Standby Pool & Fast-Path Setup

[English](daemon-worktree-standby-pool.md) | [简体中文](daemon-worktree-standby-pool.zh-CN.md)

Status: Implemented (Slice S1)

## Problem Statement

On large repositories with many tracked files and existing worktrees (observed
on the local daemon at ~15,077 tracked files and ~570 worktrees), 93% of Web
Shell `POST /session` calls request `worktree` isolation. End-to-end session
creation latency is P50 6.18 s / P90 9.47 s / Max 24.16 s, with ~98% spent
synchronously running `git worktree add` inside `POST /session` (vs. ~750–888 ms
for hot session creation without a worktree). Additionally,
`GitWorktreeService.configureHooksPath` spawns `git rev-parse --git-common-dir`
and `git config --local core.hooksPath` subprocesses on every worktree creation
even when `core.hooksPath` is already unambiguously configured in the local git
config file.

## Goals & Scope Boundaries

### In Scope (S1)

- Add a bounded, lazy background standby worktree pool
  (`WorktreeStandbyPool` / `WorktreeStandbyPoolManager`) for trusted local git
  workspaces.
- Add a local git-config fast path in `configureHooksPath` and reserve the
  `.standby-` directory prefix so standby checkouts never leak to user-facing
  worktree listings or collide with user slugs.
- Wire `POST /session` and workspace/daemon shutdown lifecycles with minimal
  changes and fail-open fallback to `GitWorktreeService.createUserWorktree`.

### Out of Scope

- ACP `session/new` / `session/cd` protocol changes (S2).
- Web Shell frontend changes (S3/S4).

## Architecture & Design

### 1. Reserved Prefix & `configureHooksPath` Fast Path

- `packages/core/src/services/git-worktree-hooks-fastpath.ts` defines
  `STANDBY_WORKTREE_PREFIX = '.standby-'` and `isStandbyWorktreeName(name)`.
  Because `GitWorktreeService.validateUserWorktreeSlug` already rejects any slug
  starting with `.`, standby directory names are strictly disjoint from user and
  ephemeral `agent-<7hex>` slugs.
- `GitWorktreeService.listWorktrees` skips `.standby-*` entries, and
  `GET /workspaces/:workspace/git/worktrees` filters out managed entries whose
  slug starts with `.standby-`.
- `readLocalGitHooksPathFast(worktreePath)` resolves `.git` / `commondir` and
  parses `<commonDir>/config` directly (bounded to 256 KiB).
  - When `[core] hooksPath` has a non-empty value and the file contains no
    `[include]`, `[includeIf]`, `[extensions] worktreeConfig`, backslash
    escapes/continuations, or malformed headers, `configureHooksPath` returns
    immediately with zero `git config` subprocesses.
  - When `[core] hooksPath` is provably unset under the same conditions, it
    skips the read subprocess and writes directly.
  - Whenever any directive or syntax cannot be evaluated with 100% certainty, it
    falls back transparently to the existing `git config --local core.hooksPath`
    subprocess flow.

### 2. Standby Worktree Pool (`packages/cli/src/serve/worktree-standby-pool.ts`)

- **Bounded & Lazy**: Default capacity is `1` per trusted local workspace
  (`DEFAULT_WORKTREE_STANDBY_POOL_SIZE = 1`); setting `size: 0`
  (`worktreeStandbyPoolSize: 0`) disables the pool completely. Daemon startup
  never spawns `git` worktree processes; replenishment begins asynchronously
  only after the first `POST /session { worktree }` succeeds (or an explicit
  `warm()` call).
- **Pre-warm Gates & Backoff**:
  - Skips warming silently when `isOverloaded()` (CPU load / event-loop lag
    admission monitor) or `isDiskConstrained()` (disk space monitor level is
    `warning` or `critical`) returns `true`.
  - Skips SSH workspaces and untrusted workspaces at the route boundary.
  - Silently backs off exponentially (10 s → 5 min cap) on non-git directories,
    unborn HEADs, containment failures, or git errors without log spam.
- **Detached Pre-warming**:
  - Creates `<worktreesDir>/.standby-<8hex>` via
    `git worktree add --detach <standbyPath> <headCommit>` so no user branch
    name is occupied.
  - Applies `ensureWorktreesGitignored(standbyName)` (and removes per-entry
    custom exclude rules on move/cleanup) so main-repo `git status` remains
    clean for both default `.qwen/worktrees` and custom `worktree.root`.
- **Claim Invariants (`claim(...)`)**:
  - **Mutual exclusion**: Synchronous `entries.shift()` ensures no two
    concurrent requests can ever receive the same standby; `claimingSlugs`
    prevents re-entrant claims for the same slug.
  - **Never overwrite existing branch/directory**: Validates slug, root
    containment, absence of `<worktreesDir>/<slug>`, and (for named-branch
    claims) absence of `worktree-<slug>` _before_ consuming a standby slot, and
    re-checks before mutating refs or moving.
  - **Liveness & cleanliness**: Verifies `isRegisteredLinkedWorktree` and empty
    `git status --porcelain --untracked-files=all`.
  - **HEAD sync & atomic move**:
    - Named-branch mode: `git checkout -b worktree-<slug> <targetCommit>`
      (never `-B`).
    - Detached mode (`POST /session`): syncs via
      `git checkout --detach <targetCommit>` whenever standby HEAD differs or is
      not detached.
    - Moves atomically with `git worktree move <standbyPath> <finalPath>`,
      updating bidirectional `.git` pointers in one step.
  - **Post-creation setup**: Runs best-effort `configureHooksPath` and
    `symlinkConfiguredDirectories`, and shares `carryDirtyStateToWorktree` with
    `createUserWorktree` when `carryDirtyState: true`.
  - **Fail-open fallback**: Any failure cleans up the damaged standby (and any
    branch created solely by this claim) and returns `null`, letting the caller
    fall back transparently to `createUserWorktree`.
  - **Replenishment**: A successful claim resets failure backoff and schedules
    asynchronous background `warm()`.
- **Lifecycle Cleanup**:
  - First `warm()` sweeps any leftover `.standby-*` directories from prior
    crashed daemon runs.
  - `dispose()` / `disposeWorkspace()` / `disposeAll()` abort in-flight warm
    subprocesses, wait for active claims, remove tracked and leftover
    `.standby-*` worktrees (`git worktree remove --force` with `fs.rm` +
    `git worktree prune` fallback), and clean up custom exclude rules.

### 3. Daemon Wiring

- `packages/cli/src/serve/routes/session.ts`: In `POST /session`, trusted local
  workspaces try `worktreeStandbyPools.claimForWorkspace(...)` first, fall back
  to `createUserWorktree` on miss, and trigger `warmForWorkspace(...)`
  asynchronously after cold creation succeeds.
- `packages/cli/src/serve/server.ts` & `packages/cli/src/serve/run-qwen-serve.ts`:
  Resident daemon runs (`manageScheduledTaskSessions: true`) default to
  `size = 1`; direct test/embed `createServeApp` defaults to `size = 0` unless
  configured via `worktreeStandbyPoolSize` or injected `worktreeStandbyPools`.
  Workspace removal (`onWorkspaceRemoved` + runtime drain hook) calls
  `disposeWorkspace`, and daemon shutdown drain calls `disposeAll`.

## Risks & Mitigations

- **Stale standby after `HEAD` moves**: `claim()` always resolves `baseCommit` /
  `baseBranch` / `HEAD` and checks out `<targetCommit>`, so worktree content
  strictly matches the requested base.
- **Crash leaking `.standby-*` directories**: Swept on the first `warm()` after
  restart and on `dispose()`.
- **Oversized file ratchet**: Fast-path parsing and standby pool logic live in
  dedicated modules so edits to `gitWorktreeService.ts`, `server.ts`,
  `session.ts`, and `run-qwen-serve.ts` stay strictly within the repository's
  +30 net-line ratchet limit.

## Validation & Acceptance Criteria

- Dedicated unit tests in
  `packages/core/src/services/git-worktree-hooks-fastpath.test.ts` and
  `packages/cli/src/serve/worktree-standby-pool.test.ts` covering real `git init`
  repos: lazy warm, named & detached claim with HEAD advance sync, existing
  branch/directory refusal without standby loss, concurrent claim mutual
  exclusion, damaged standby cleanup & cold fallback, overload/disk/non-git
  gates, dirty-state carry & symlinks, `dispose()` & orphan sweep, worktree UI
  route filtering, and `configureHooksPath` fast path + include fallback.
- `npm run build` for `@qwen-code/qwen-code-core`, package `typecheck`,
  `node scripts/ts-file-size-ratchet.mjs`, and `prettier --check` all pass.
