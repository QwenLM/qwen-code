# D8: Session Git inspection

[English](managed-git-d8-inspect.md) | [简体中文](managed-git-d8-inspect.zh-CN.md)

## Boundary

`git/read` does not establish the creation commit. Add `POST /api/agent/web-shell/v1/workspaces/git/inspect` for a visible Session with Workspace create access and a verified `READY` worktree on `LOCAL`. No Workspace locator, SSH dispatch, writes, UI or worker implementation. Keep read unchanged.

## Contract

Accept only `sessionId` (matching `^[A-Za-z0-9._:-]{1,128}$`) and `operation` (`changes`, or `patch` with a required lowercase 64-hex `snapshot`). `WorkspaceGitInspector` (a persistence collaborator sharing `WorkspaceFileStore` scope resolution within its ratchet line budget) derives `baseCommit` from the creation plan and `scopeVersion` as a lowercase 64-hex SHA-256 digest of the bound Session proof, root and identity. Recheck authorization, worktree revision and identity in a fresh transaction after the probe; discard late results. Never hold the transaction across worker execution.

`WorkspaceFileProcess` requires `workspaceGitInspect:1`. Limit the complete UTF-8 response including envelope and final LF to 2 MiB. The controller serializes the HTTP body once with the configured `ObjectMapper`, enforces 2 MiB on the exact serialized bytes and sends those bytes; exceeding it returns `409 workspace_git_too_large`. Reject malformed replies, stale snapshots and partial patches. Destination paths must be unique; `oldPath` is validated separately so rename chains stay valid. Return only `operation` and `data` with no caching. Register the surface, capture and capability together; reuse identical OpenAPI responses to keep the document below 1 MiB and regenerate Web Shell types.

## Acceptance

Test missing actor, Workspace READER, hidden Session, unsupported storage, changed revision, forged fields, exact byte boundary and legacy workers. The operation is marked `implemented` because the server route is complete; runtime use is gated by `workspaceGitInspect:1` and Session capability discovery.
