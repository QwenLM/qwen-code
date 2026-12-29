# D13: Managed Git discovery

[English](managed-git-d13-discovery.md) | [简体中文](managed-git-d13-discovery.zh-CN.md)

## Gap and contract

Boot and list responses do not authorize Git. D7 requests `operation: capabilities` on `POST /api/agent/web-shell/v1/workspaces/git/read` only for the selected `{workspaceId, cwdRelative}` or `{sessionId}`. No new route, credential grant, write permission or client capability input. An old server rejects the operation. A successful no-store response contains `operation: capabilities` and `data` with `v: 1`, `gitRead: true`, `gitInspect`, resolved `workspaceId`, `cwdRelative`, and when applicable `sessionId`, `worktreeId`, `worktreeRevision`. Match the full target, invalidate on actor or binding changes and close on failure. Never retry a Session as a Workspace.

## Authority and cost

Reuse WorkspaceFileStore Git scope before and after worker negotiation: Workspace reader or visible Session with create access, files enabled, valid storage and worktree identity. Use the existing four read permits and bounded selected worker help, not status, history or a fleet scan. LOCAL and SSH_LOCAL require `workspaceGit: 1`; only READY LOCAL Session worktrees can expose D10 inspection with independent `workspaceGitInspect: 1` and D8 server support. This is a hint, not repository detection or an authorization lease. Actual operations repeat all checks.

For SSH Git discovery the server sets `readOnlyCwd: true` on the internal identity probe. The selected directory must be readable and traversable. Ordinary probes and storage root checks still require write access. Older workers ignore the flag and can refuse discovery on a read-only subdirectory.

Before worker negotiation, discovery validates the target directory with `WorkspaceFileStore.validPath` using the path relative to the verified Session worktree root (or `cwdRelative` directly for a Workspace target). Non-`.` paths containing reserved segments such as `.git`, `.qwen-child-workspaces`, `.qwen-managed-*` (case-insensitive), backslashes, control characters or length over 1024 fail with 409 `workspace_git_scope_invalid` without probing the worker; this still checks path shape, not repository existence.

## Integration and acceptance

D13 regenerates Web Shell types against the combined D8 and D13 OpenAPI. A worktree ID and revision must travel together with a Session ID; inspection requires all three. H verifies mixed grants, revocation during probing, old and malformed workers, missing D8, ordinary Sessions, remote targets and changed worktree revisions. Only matching positive results may enable menus. Check the contract stays below 1 MiB and existing reads remain unchanged.
