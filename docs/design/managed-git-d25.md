# Managed Git controls (D25)

[English](managed-git-d25.md) | [简体中文](managed-git-d25.zh-CN.md)

## Scope

The existing Web Shell dialog reads repository history and inspects session changes. Neither grant permits mutation. Extend the handwritten client and provider only; no generated API, Clone, synchronization or production enablement. The server must reauthorize every request.

## Decisions

`use-managed-git-dialog` binds optional `gitOperations` to the discovered target. Intersect grants with provider methods in `ManagedWorkspaceGitDialog`. A session requires a matching ready worktree; never substitute a workspace. Preserve independent read and inspect revocation. Cancel obsolete requests and discard drafts when the target changes.

`CommitChanges` requires preview plus a permitted action. Send selected file versions or a confirmed staged patch's preview identifier and one-time identity. `BranchesRemotes` requires refs; confirm individual mutations and allow switching only with fresh clean status. Retry uncertain mutations with the original payload and `requestId` before refreshing; a successful manual Refresh establishes a new baseline and intentionally retires that handle. Deterministic HTTP 400/409 failures offer Refresh, not a doomed replay. Status failures do not unmount an active retry. Narrowing `gitOperations` removes ungranted actions without remounting an unaffected panel or aborting an in-flight write. Preview text, branch names and upstreams escape control and bidi characters; commit identities match worker edge-character rules, and detached HEAD does not expose index writes. Status refresh follows a successful preview/refs read.

## Acceptance

Exercise missing methods, partial grants, revocation, incomplete previews, delayed responses and retries in focused tests. Check keyboard focus, nested confirmation, narrow and desktop layouts in an isolated browser. Server enforcement and end-to-end persistence require separate backend verification.
