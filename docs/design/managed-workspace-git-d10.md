# D10: Managed session changes in Web Shell

[English](managed-workspace-git-d10.md) | [简体中文](managed-workspace-git-d10.zh-CN.md)

## Scope and decision

D4 provides a standalone view. Add it to the existing Git dialog, not to workspace navigation or a new menu. Require an inspection method and a ready worktree matching the session, workspace and relative directory. Embedded opt-in requires explicit `gitInspect: true` in the summary. Discovery requires a positive D13 grant for the exact worktree ID and revision. Its summaries need no capability flag: an explicit denial or conflicting list entry cancels inspection, but a positive row cannot grant it. The server certifies LOCAL eligibility; the browser cannot infer it from a path. Do not change generated contracts, credentials, mutations or backend code.

## Data and lifecycle

Resolve the menu target from live summaries. Keep the last network list entry per session across pages, search and pagination — including archived network list, search and pagination responses forwarded as raw response rows rather than merged-cache replays — ignoring strictly older `updatedAt` rows so cached detail cannot undo a revocation. Require agreement on identity, revision and eligibility when both exist. Escape literal paths in the file list, reject non-object or partial entries, and distinguish only HTTP 409 `workspace_git_too_large` from transient failures without displaying raw server messages. Reset only the Session changes view when worktree id, revision, base commit or eligibility changes; unrelated metadata updates preserve the panel, focus and in-flight requests. On demand the managed client posts only `sessionId` and `operation` to `/workspaces/git/inspect`, adding the displayed `snapshot` for `patch`. Require matching operation, v1 and the expected base. Keep D4 download validation and cancellation. A stale or failed export requires refresh, never an automatic retry or another checkout. The server owns scope validation and the 2 MiB envelope limit.

## Acceptance and rollout

Exercise missing capability, mismatched identity, changes, patch, stale response and cancellation with isolated components. Verify Escape restores the menu trigger and workspace Git still behaves as before. Embedded deployment depends on G5 enablement and the server advertising G6 for eligible worktrees; discovery deployment instead relies on D15 capabilities and server-side inspect support without enabling G5 credentials.
