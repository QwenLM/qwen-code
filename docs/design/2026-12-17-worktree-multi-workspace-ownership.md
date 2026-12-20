# Multi-Workspace & Full-Session Ownership for Worktrees (Slice S1)

[English](2026-12-17-worktree-multi-workspace-ownership.md) | [简体中文](2026-12-17-worktree-multi-workspace-ownership.zh-CN.md)

**Status:** Implemented (Slice S1)  
**Date:** 2026-12-17

## Problem Statement

When multiple registered Qwen Code daemon workspaces share a single Git repository (for example, a main checkout plus one or more linked worktrees or monorepo subdirectories registered as separate workspaces), the Worktrees listing and Web Shell cleanup flow suffer from two severe failure modes:

1. **Cross-workspace deletion hazard:** `GET /workspaces/:workspace/git/worktrees` previously set `isWorkspace` by comparing each entry solely against the requested `runtime.workspaceCwd`. Any sibling registered workspace sharing the same repository was emitted with `isWorkspace: false`, causing Web Shell to expose its remove button and classify it as `isSafeToClean` when clean.
2. **Session-attribution blindness (~84.8% unseen sessions):** Web Shell inferred session attachment, running state, PR merge/close status, and 7-day staleness solely from a single client-side page (`listWorkspaceSessions({ pageSize: 100 })`) scoped to the current workspace's active sessions. Active sessions beyond item 100, archived sessions, and sessions belonging to sibling workspaces were invisible — misclassifying owned or active worktrees as orphan (`noSession`) and hiding terminal PR or running-session signals.

## Current State

- `POST /workspaces/:workspace/git/worktrees/remove` already protects all registered workspaces via `workspaceRegistry.listAllEntries()` (`409 worktree_is_workspace`) and counts live sessions across all managed runtimes via `countLiveSessionsIn()` (`409 worktree_in_use` when `force` is false).
- `GET /workspaces/:workspace/git/worktrees` only checked `samePlace(entry.path, runtime.workspaceCwd)` and returned no session or workspace ownership metadata.
- `GitWorktreesDialog` joined `list.worktrees` against at most 100 active client sessions from the currently open workspace and rendered every worktree in the repository in one flat scope.

## Goals and Scope Boundaries

### Goals (Slice S1)

- Report `isWorkspace: true` on `GET /workspaces/:workspace/git/worktrees` for **every** registered workspace (via canonical realpath and subdirectory containment across `workspaceRegistry.listAllEntries()`), matching the server removal gate without mislabeling an unregistered main worktree.
- Emit `ownerWorkspaceCwd` and a lightweight, authoritative `sessionSummary` per listed worktree aggregated across all registered sibling workspaces sharing the repository (active sessions, archived sessions, and live bridge state) without running `git status` subprocesses.
- Consume `sessionSummary` and `ownerWorkspaceCwd` first in Web Shell while preserving legacy client-side fallback when talking to older daemons.
- Never classify any `isWorkspace: true` worktree (current or sibling) or any worktree with a running session or another workspace's active session as `isSafeToClean`.
- Provide a compact `This workspace` vs `All in repo` scope toggle only when multiple workspaces share the repository (zero extra vertical chrome for single-workspace repos).
- Support opening the primary session on click, forwarding `workspaceCwd` when targeting a sibling workspace while preserving the 1-argument callback shape for same-workspace clicks.

### Non-Goals (Deferred to S2 / S3)

- Changing `POST /workspaces/:workspace/git/worktrees/remove` refusal semantics or introducing cross-workspace removal routing.
- Changing session pagination limits or adding full per-worktree session drawer inspection (S2/S3 stack on `DaemonGitWorktree.sessionSummary` and `ownerWorkspaceCwd`).

## Proposed Solution

### Wire and SDK Type Contract

New types live in `packages/sdk-typescript/src/daemon/worktree-ownership-types.ts` and are re-exported from `git-worktree-types.ts`, `types.ts`, and `index.ts`:

```ts
export type DaemonGitWorktreeTerminalPrState = 'merged' | 'closed';

export interface DaemonGitWorktreeSessionSummary {
  totalCount: number;
  activeCount: number;
  archivedCount: number;
  runningCount: number;
  activeWorkspaceCwds?: string[];
  primarySessionId?: string;
  primarySessionWorkspaceCwd?: string;
  primarySessionTitle?: string;
  latestActivityAt?: string;
  terminalPrState?: DaemonGitWorktreeTerminalPrState;
  hasOpenPr?: boolean;
}
```

`DaemonGitWorktree` adds two optional fields (backward-compatible with older daemons):

- `ownerWorkspaceCwd?: string` — owning registered workspace root when known (registered workspace match > deepest managed worktree root owner > `sessionSummary.primarySessionWorkspaceCwd` > nested blocking workspace fallback).
- `sessionSummary?: DaemonGitWorktreeSessionSummary` — authoritative cross-workspace and active+archived summary; always populated by S1+ daemons (including zero counts) so clients can distinguish an authoritative zero from an older daemon.

### Backend Ownership & Session Aggregation

Implemented in sibling module `packages/cli/src/serve/routes/workspace-git-worktrees-ownership.ts` and wired into `GET /workspaces/:workspace/git/worktrees`:

1. **Canonical indexing:** Resolves `realpathOnDiskOrSelfAsync` once per path (request-scoped cache) and sorts worktrees deepest-first for containment matching.
2. **Registered workspace matching:** Checks `workspaceRegistry.listAllEntries()` against all listed worktrees. Each registered workspace binds to its deepest enclosing worktree (`isWorkspace: true`); non-main outer worktrees enclosing a nested registered workspace are also marked `isWorkspace: true` (matching `POST /remove`), while an unregistered main worktree is never mislabeled because of a linked worktree underneath it.
3. **Sibling repo discovery (zero extra `git` subprocesses):** Because `listGitWorktrees` already enumerates every checkout sharing the repository's Git common dir, any managed runtime whose canonical `workspaceCwd` equals or sits inside a listed worktree shares the same repo. Live bridge sessions are additionally scanned in-memory across `workspaceRegistry.listManaged()`, covering cross-workspace live sessions and `enter_worktree` sidecars.
4. **Lightweight sidecar scanning:** For each same-repo runtime, scans `active` and `archived` chats directories via `workspaceChatsDirs(runtime)` with bounded concurrency (`16`). Only `*.worktree.json` files matching a listed worktree (and backed by a `.jsonl` transcript unless currently live) trigger targeted reads of existing `.pr.json`, `.title.json`, and `.prompt-time.json` sidecars (falling back to transcript `stat.mtime`). Orphan `.worktree.json` sidecars without a transcript or live entry are ignored.
5. **Deterministic aggregation:** Deduplicates per-workspace `(active > archived)` and merges live bridge state (`runningCount` honors `hasActivePrompt`, `pendingPromptCount`, `activeWorkState === 'active'`, `hasRunningBackgroundTasks`, `backgroundTurn`, `isWaitingForPermission`, `isWaitingForUserQuestion`, and `pendingInteractionCount`). `primarySessionId` ranks `running > active > archived`, then latest activity timestamp, then current workspace, then lexical session id. PR state ignores `source: 'review'` bindings when owned PRs exist.

### Web Shell Governance & Multi-Workspace UI

- `worktree-cleanup/worktree-ownership-scope.ts`: centralizes path comparison, workspace short-name extraction, scope membership (`belongsToWorkspaceScope`), foreign active-session detection (`hasOtherWorkspaceActiveSession`), and row session chip/counter projection (`buildWorktreeSessionDisplay`).
- `worktree-cleanup/worktree-cleanup-model.ts`: extends `WorktreeSafetyBlockReason` with `'other_workspace'` and `'other_workspace_session'`. When `worktree.sessionSummary` is present, governance derives running state, session counts, terminal PR state, and 7-day staleness from it directly; when absent, it falls back to client-side `sessions`.
- `worktree-cleanup/WorktreeScopeToggle.tsx` + `GitWorktreesDialog.tsx`: renders a compact `This workspace (N)` / `All in repo (M)` toggle inside the existing toolbar **only** when worktrees belonging to other workspaces exist (defaulting to `This workspace`). Governance counts, filter chips, and safe batch cleanup operate strictly over the active scope. Sibling workspaces display `workspace: <name>` (never `this workspace`) with disabled checkboxes and no remove button; foreign-owned worktrees display `in <name>`.
- `GitDialog.tsx` + `App.tsx`: widens `onOpenSession` to `(sessionId: string, workspaceCwd?: string) => void`, passing the owning `workspaceCwd` only for cross-workspace clicks while keeping same-workspace clicks single-argument.
- `worktree-cleanup/worktree-ownership-messages.ts` spread into `daemon-ops-messages.ts`: provides complete translations across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) while preserving `daemon-ops-messages.transcript-stub.ts`.

## Design Decisions and Rationale

- **Always emit `sessionSummary` on S1+ daemons (including zeros):** Lets Web Shell reliably tell "authoritatively 0 sessions" apart from "legacy daemon without `sessionSummary`".
- **Use `listAllEntries()` for `isWorkspace`:** Keeps list-level UI protection strictly aligned with `POST /remove`'s `worktree_is_workspace` guard (covering draining, transitioning, blocked, and internal workspaces as well as active ones).
- **Zero transcript parsing and zero `git status` during listing:** Scanning only `*.worktree.json` entries and reading auxiliary sidecars only when present in the directory listing keeps `GET /workspaces/:workspace/git/worktrees` fast even with hundreds of archived sessions.
- **Keep oversized files minimal:** Extracting ownership logic, scope helpers, messages, and tests into sibling `kebab-case` modules avoids bloating `workspace-git-worktrees.ts`, `sdk-typescript/src/daemon/types.ts`, and `GitWorktreesDialog.tsx`.

## Constraints and Risks

- **Legacy sessions without `.title.json`:** Older archived sessions without a title sidecar omit `primarySessionTitle`, and Web Shell falls back to the 8-character session id prefix instead of reading large JSONL transcripts.
- **Nested submodules inside a main worktree:** A separate Git repository registered inside a subdirectory of the main checkout will appear inside `entriesByDepthDesc` during runtime discovery, but its worktree sidecars point outside the parent repo's `entries` and are filtered out by `entryByRealKey`.
- **Cross-platform path casing:** macOS and Windows comparisons fold case via `normalizePathKey` while preserving original casing for wire output and slugs.

## Validation Plan and Acceptance Criteria

- SDK unit tests verify round-trip serialization of `ownerWorkspaceCwd` and `sessionSummary`, plus backward compatibility when omitted.
- CLI route tests (mocked + real Git) verify:
  - All registered sibling workspaces (including symlinks) receive `isWorkspace: true` and `ownerWorkspaceCwd`, while unregistered main worktrees are not mislabeled.
  - Active, archived, >100 sessions, merged/closed/open/review PRs, orphan sidecar filtering, and sibling-workspace live/`enter_worktree` sessions aggregate accurately into `sessionSummary`.
  - `POST /remove` blocks registered sibling workspaces (`409 worktree_is_workspace`) and live sessions counted across every managed runtime (`409 worktree_in_use`) at **every** force level: `force: true` overrides dirty/locked/unmerged/status refusals but never a live session, while a worktree with no live session is still force-removable.
- Web Shell unit & component tests verify:
  - Server `sessionSummary` eliminates 100-item and archived blindness; legacy fallback works when absent.
  - When `sessionSummary` is absent, a worktree whose session picture the current workspace cannot prove complete (no summary, no current-workspace ownership, no current-workspace session in its bucket) is `sessions_unknown` and never force-eligible; an authoritative zero summary and the legacy archived-only case stay force-eligible.
  - Sibling workspaces and foreign active/running sessions are never `isSafeToClean` and never included in `Safe remove`.
  - Single-workspace repos render no scope toggle; multi-workspace repos default to `This workspace`, switch cleanly to `All in repo`, render accurate badges, and pass `workspaceCwd` on cross-workspace session clicks.
  - All 5 locale packs pass parity, non-English, zh-TW glyph, and transcript-stub tests.
- Typecheck passes cleanly across `@qwen-code/sdk`, `packages/cli`, and `@qwen-code/web-shell`.
