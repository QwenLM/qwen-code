# D8: Session Git inspection

[English](managed-git-d8-inspect.md) | [简体中文](managed-git-d8-inspect.zh-CN.md)

## Boundary

`git/read` does not establish the creation commit. Add `POST /api/agent/web-shell/v1/workspaces/git/inspect` for a visible Session with Workspace create access and a verified `READY` worktree on `LOCAL`. No Workspace locator, SSH dispatch, writes, UI or worker implementation. Keep read unchanged.

## Contract

Accept only `sessionId` and `operation` (`changes`, or `patch` with a required lowercase 64-hex `snapshot`). `WorkspaceFileStore` derives `baseCommit` from the creation plan and `scopeVersion` as a lowercase 64-hex SHA-256 digest of the bound Session proof, root and identity. Recheck authorization, worktree revision and identity in a fresh transaction after the probe; discard late results. Never hold the transaction across worker execution.

`WorkspaceFileProcess` requires `workspaceGitInspect:1`. Limit the complete UTF-8 response including envelope and final LF to 2 MiB. Reject malformed replies, stale snapshots and partial patches. Return only `operation` and `data` with no caching. Register the surface, capture and capability together; reuse identical OpenAPI responses to keep the document below 1 MiB and regenerate Web Shell types.

## Acceptance

Test missing actor, hidden Session, unsupported storage, changed revision, forged fields, exact byte boundary and legacy workers. Check contract version, generated types and capability parity. H verifies Java; real interoperability requires D4. Publication waits for the corrected parent baseline.
