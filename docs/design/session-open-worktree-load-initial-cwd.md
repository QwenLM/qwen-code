# Worktree Session Open Performance: Direct `initialWorkingDir` Restore, Same-Directory Skip, and Repo Top-Level Cache

[English](session-open-worktree-load-initial-cwd.md) | [简体中文](session-open-worktree-load-initial-cwd.zh-CN.md)

- **Status:** Implemented (local slice S1)
- **Date:** 2026-12-19

## Problem Statement

Opening an existing worktree-bound session through `POST /session/:id/load` (or `/resume`) currently performs redundant cross-process work on every restore:

1. **Duplicate full `Config` initialization on cold worktree restore:** `packages/cli/src/acp-integration/initial-cwd.ts` and `acpAgent.ts`'s `newSessionConfig` already support starting a session directly in a validated `initialWorkingDir` (established for `newSession`), keeping session storage anchored on `workspaceCwd` while initializing working-directory subsystems in the worktree. However, `loadSession` and `resumeSession` never forward `initialWorkingDir`. Every cold worktree restore initializes `loadCliConfig` + `config.initialize()` once in the main repository `workspaceCwd`, and then `reconcileRestoredSessionWorktree` invokes `changeSessionCwd` (`relocateWorkingDirectory`), re-running `hookSystem`, `refreshHierarchicalMemory()`, `waitForMcpReady()`, and `refreshMcpServers()` a second time.
2. **Redundant `changeSessionCwd` RPC when already in the target directory:** In `reconcileRestoredSessionWorktree`, idle sessions (`!session.hasActivePrompt`) always call `runtime.bridge.changeSessionCwd(...)` even when `session.currentCwd === realTarget` (both after a direct `initialWorkingDir` cold load and on warm `attached` opens).
3. **Per-request `git rev-parse --show-toplevel` subprocess spawn:** `session-restore.ts` instantiates `new GitWorktreeService(realWorkspace).getRepoTopLevel()` on every restore, spawning a `git` child process on the critical path even when the workspace's repository root has not changed.

## Goals

- Forward a pre-validated `initialCwd` (`{ path, allowedRoots }`) through `session-restore.ts` → `acp-bridge` (`loadSession` / `resumeSession`) → `acpAgent.ts` (`loadSession` / `resumeSession`) using the existing `SESSION_INITIAL_CWD_META_KEY` protocol so cold worktree restores initialize once directly in the worktree.
- Skip `runtime.bridge.changeSessionCwd(...)` in `reconcileRestoredSessionWorktree` whenever `session.currentCwd === realTarget`, without weakening sidecar re-validation, `Worktree sidecar changed during restore`, ownership-lock, or `hasActivePrompt` guards.
- Cache `GitWorktreeService.getRepoTopLevel()` per canonical `realWorkspace` in a bounded LRU cache (`repo-top-level-cache.ts`) validated by lightweight `.git` and directory `lstat` signatures with TTL fallback.
- Preserve full backward compatibility with older ACP child processes that ignore `SESSION_INITIAL_CWD_META_KEY` during restore.

## Non-Goals & Scope Boundaries

- No changes to `session-detached-retention.ts`, `refreshedReplayFieldsFor`, or `attached` replay branches in `acp-bridge`.
- No changes to `run-qwen-serve.ts`, `routes/session.ts`, `transcript-routes.ts`, `packages/core/**`, `packages/sdk-typescript/**`, or `packages/web-shell/**`.
- No relaxation of symlink containment, folder trust, archive, ownership marker, or worktree reset/transfer serialization fences.

## Proposed Solution

### 1. Pre-Restore Opt-In Validation in `session-restore.ts`

In `restoreSessionCore`, after acquiring the worktree ownership lock (`acquireWorktreeOwnershipOp`) and reading the authoritative strict Part 4A sidecar under lock (`sidecarUnderLock`), call `resolveInitialWorktreeCwdForRestore(...)`.

`resolveInitialWorktreeCwdForRestore` is strictly opt-in and fails closed to `undefined` (never throws, preserving all existing HTTP error codes, marker-healing behavior on non-Channel restores, and detach/kill cleanup):

- Requires `runtime.trusted === true`, `runtime.provenance !== 'live-conversation'`, and non-standalone / non-`agent-host` restore source.
- Requires a strict Part 4A sidecar (`workspaceCwd !== undefined`, `supersededBy === undefined`, `worktreeRemoved === undefined`) and a held `heldWorktreeOwnershipLockKey`.
- Verifies `fs.realpathSync(sidecar.workspaceCwd) === realWorkspace`, `fs.realpathSync(sidecar.originalCwd)` is in `workspaceRoots` (`[realWorkspace, realRepoTop?]`), and `realTarget === heldWorktreeOwnershipLockKey`.
- Computes `allowedRoots` by checking `isWorktreePathInManagedRoots(realTarget, [baseDir], parsedWorktreeRoot)` per candidate `baseDir` so only containment-verified canonical managed roots are forwarded.
- Verifies `fs.promises.lstat(realTarget)` is a real directory (`isDirectory()` on `lstat`, rejecting symlinks and non-directories), preventing non-directory or missing paths from reaching ACP `initial-cwd` validation.
- Verifies `readWorktreeSessionMarkerStrict(realTarget)` returns `{ state: 'valid', sessionId: restoredStorageSessionId }`. If the marker is missing (e.g. a non-Channel restore awaiting child-side marker healing) or belongs to another session, `initialCwd` is omitted so the existing post-restore reconciliation path runs unchanged.

When `initialCwd` is resolved, it is passed to both `runtime.bridge.loadSession(...)` and `runtime.bridge.resumeSession(...)` alongside `deferAutomaticWorkUntilCwdRestore: true`.

### 2. Protocol Pass-Through in `packages/acp-bridge`

- Extend `BridgeRestoreSessionRequest` in `packages/acp-bridge/src/bridgeTypes.ts` with optional `initialCwd?: { path: string; allowedRoots?: string[] }` (explicitly omitted from `BridgeStandaloneRestoreSessionRequest`).
- In `packages/acp-bridge/src/session-control-plane.ts` (`restoreSession`, shared by `doLoadSession` and `doResumeSession`):
  - Gate on `engine !== 'managed'` (`initialCwd` is never forwarded to managed-engine restores).
  - Forward `SESSION_INITIAL_CWD_META_KEY` in the ACP request `_meta`.
  - Extract the applied working directory via `harness.extractAppliedInitialCwd(state, restoreInitialCwd)` into `createSessionEntry(..., { effectiveCwd })`.
  - Include `currentCwd: entry.effectiveCwd` on the cold `restored` return object whenever `entry.effectiveCwd !== entry.workspaceCwd`.
  - If an older ACP child omits `_meta[SESSION_INITIAL_CWD_META_KEY]` (or returns a malformed/unsolicited value), `extractAppliedInitialCwd` returns `undefined`, leaving `effectiveCwd = workspaceCwd` and `restored.currentCwd = undefined`.

### 3. Direct Initialization & Deferred-Work Coordination in `packages/cli/src/acp-integration`

- Add `resolveRestoreCwd(...)` and `withMeta(...)` in `packages/cli/src/acp-integration/initial-cwd.ts`, reusing `resolveInitialSessionWorkingDir(...)` and `responseMeta(config, initialWorkingDir)`.
- In `packages/cli/src/acp-integration/acpAgent.ts` (`loadSessionWithProfiler` and `resumeSessionWithProfiler`):
  - After confirming `persistedSessionId` exists and before `adoptRequestSettings` / `newSessionConfig`, call `initialCwd.resolveRestoreCwd(...)`.
  - Pass `initialWorkingDir` directly to `this.newSessionConfig(...)` (which already enforces `initialCwd.assertConfigAllowed(config, initialWorkingDir)` and keeps `SessionService` anchored on `params.cwd`).
  - Pass `deferAutomaticWorkUntilCwdRestore: deferAutomaticWorkUntilCwdRestore && !initialWorkingDir` to `createAndStoreSession(...)`.
  - Merge `initialCwd.withMeta(...)` into the load/resume response (before `assertLoadResponseFitsFrame` on `loadSession`), echoing `_meta[SESSION_INITIAL_CWD_META_KEY]`.

### 4. Same-Directory `changeSessionCwd` Skip in `reconcileRestoredSessionWorktree`

- In `reconcileRestoredSessionWorktree`:
  - All strict sidecar re-read (`Worktree sidecar changed during restore`), lock-key assertion, workspace/originalCwd checks, containment verification, marker verification, and `hasActivePrompt` checks continue to execute unconditionally.
  - On the idle strict Part 4A branch: guard `runtime.bridge.changeSessionCwd(...)` with `else if (session.currentCwd !== realTarget)`. When `session.currentCwd === realTarget` (either from direct `initialWorkingDir` cold load or warm `attached` reuse), skip the RPC while still updating `setSessionWorktree`, `assertRuntimeGenerationOpen?.()`, `session.worktree`, and `session.worktreeState = 'persisted-v1'`.
  - On the legacy tool-worktree branch: likewise guard `changeSessionCwd` with `!session.hasActivePrompt && session.currentCwd !== worktree.path`.
  - If `session.currentCwd !== realTarget` (e.g. older ACP child, non-Channel marker healing, untrusted runtime, or drifted cwd), the existing `changeSessionCwd` path runs seamlessly.

### 5. Bounded Repo Top-Level Cache (`packages/cli/src/serve/server/repo-top-level-cache.ts`)

- Keyed by resolved canonical `realWorkspace` in a bounded LRU map (`maxEntries = 128`, `ttlMs = 60_000`).
- **Invalidation signature:**
  - For positive hits (`repoTop !== null`), snapshots every directory from `realWorkspace` up to `repoTop`: directory `lstat` (`dev:ino`, rejecting symlinks/non-directories) plus `.git` `lstat`:
    - `.git` directory: `dev:ino:mode` plus `.git/HEAD` presence/kind (branch switches rewriting `HEAD` do not bust the cache, while removing `.git` or `.git/HEAD` invalidates immediately).
    - `.git` regular file (worktree/submodule gitfile, ≤ 4 KiB): `lstat` fields, raw file content, and `lstat` + `HEAD` kind of the resolved `gitdir:` target directory.
    - `.git` symlink: `lstat` fields, `readlink` target, and `stat` of the target.
  - Ordinary file edits inside `realWorkspace` do not alter directory `dev:ino` or `.git`, keeping hits warm.
  - Initializing a nested `.git` in `realWorkspace` or any intermediate ancestor changes that ancestor's `.git` state from `absent` to present and invalidates immediately.
  - Negative (`null`) results are cached only when the walk reaches the filesystem root with zero `.git` entries along the chain; transient `null` values when a `.git` entry exists and rejected promises are never cached.
  - Unverifiable or symlinked paths bypass caching safely.
  - Before/after snapshots ensure races occurring during `git` execution are not cached.

## Design Decisions & Rationale

1. **Why still send `deferAutomaticWorkUntilCwdRestore: true` alongside `initialCwd` and disarm it in the child?**
   An older ACP child ignores `SESSION_INITIAL_CWD_META_KEY` during `loadSession` / `resumeSession` while still honoring `DAEMON_DEFER_AUTOMATIC_WORK_UNTIL_CWD_RESTORE_META_KEY`. Keeping the flag in the request protects older children from running automatic turns in `workspaceCwd`, while a newer child that successfully initializes in `initialWorkingDir` disarms `cwdRestorePending` because no post-restore `session/cd` will arrive to call `releaseAutomaticWorkAfterCwdRestore()`. Meanwhile, `session-restore.ts` keeps `automaticWorkDeferred = true` so the `Worktree sidecar changed during restore` fail-closed guard still fires if the sidecar mutates during load.
2. **Why require on-disk directory `lstat` and marker verification before forwarding `initialCwd`?**
   Skipping marker verification would let an unowned worktree run `config.initialize()` before `reconcileRestoredSessionWorktree` rejects it. Requiring `lstat(realTarget).isDirectory()` prevents regular-file or deleted paths from producing ACP `directory_not_found` errors with raw host paths instead of redacted 409 worktree errors, and avoids redundant marker reads on synthetic non-disk paths.
3. **Why keep `acpAgent.ts` and `session-control-plane.ts` diffs minimal?**
   Both files exceed 5,000 lines and are protected by the repository's TypeScript file-size ratchet (`scripts/ts-file-size-ratchet.mjs`). Extracting helpers into `initial-cwd.ts` and `repo-top-level-cache.ts` keeps net growth strictly under +25 lines in each large file.

## Constraints, Risks & Mitigations

- **TOCTOU between pre-restore check and child `loadSession`:** Mitigated by holding `acquireWorktreeOwnershipOp` across the entire restore, re-checking `fs.realpath`, `allowedRoots` containment, and folder trust inside `acpAgent.ts` (`initial-cwd.ts`), and re-reading both sidecar and marker in `reconcileRestoredSessionWorktree`.
- **Managed / standalone / agent-host sessions:** Explicitly excluded in both daemon (`session-restore.ts` / `acp-bridge`) and child (`initial-cwd.ts`) layers.
- **Ratchet & file boundaries:** Verified via `node scripts/ts-file-size-ratchet.mjs --base 202fdcdb5a0a3278b4c82d34c6e287ff00ccc0b5`.

## Validation Plan & Acceptance Criteria

1. Cold `load` and `resume` of a valid Part 4A worktree session forward `initialCwd`, initialize `loadCliConfig` directly in `initialWorkingDir`, echo `_meta[SESSION_INITIAL_CWD_META_KEY]`, disarm `cwdRestorePending`, call `changeSessionCwd` 0 times, and invoke `GitWorktreeService.getRepoTopLevel` at most once across pre-restore, reconcile, and subsequent restores.
2. Older ACP child omitting `_meta[SESSION_INITIAL_CWD_META_KEY]` transparently falls back to `changeSessionCwd` (1 call) with `deferAutomaticWorkUntilCwdRestore` preserved.
3. Warm `attached` restore already in `realTarget` skips `changeSessionCwd` (0 calls) for both strict Part 4A and legacy sidecars while retaining strict validation.
4. Adversarial fail-closed coverage passes: symlink escaping `allowedRoots`, untrusted folder trust, restrictive sandbox, wrong-owner marker, missing marker on Channel vs non-Channel, regular-file target, untrusted runtime, foreign workspace, superseded sidecar, and mid-restore sidecar deletion.
5. `repo-top-level-cache` unit tests verify cache hits, `.git` dir/HEAD/gitfile/gitdir target invalidation, nested `git init` invalidation, non-git `null` caching + `git init` invalidation, transient error non-caching, bounded LRU eviction, and TTL expiry.
6. Build, typecheck, focused vitest suites (existing + new), ESLint/Oxlint/Prettier, and `ts-file-size-ratchet.mjs` all exit 0.
