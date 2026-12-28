# Managed Git controls (D25)

[English](managed-git-d25.md) | [简体中文](managed-git-d25.zh-CN.md)

## Scope

The existing Web Shell dialog reads repository history and inspects session changes. Neither grant permits mutation. Extend the handwritten client and provider only; no generated API, Clone, synchronization or production enablement. The server must reauthorize every request.

## Decisions

`use-managed-git-dialog` binds optional `gitOperations` to the discovered target. Intersect grants with provider methods in `ManagedWorkspaceGitDialog`. A session requires a matching ready worktree; never substitute a workspace. Preserve independent read and inspect revocation. Cancel obsolete requests and discard drafts when the target changes.

`CommitChanges` requires preview plus a permitted action. Send selected file versions or a confirmed staged patch's preview identifier and one-time identity. `BranchesRemotes` requires refs; confirm individual mutations and allow switching only with fresh clean status. Retry uncertain mutations with the original payload and `requestId` before refreshing; a successful manual Refresh establishes a new baseline and intentionally retires that handle. Deterministic HTTP 400/409 from a write offer Refresh, not a replay; failed Refresh reads preserve the uncertain write's retry. Status failures keep tabs and the active write panel mounted, and Refresh retries status even if preview/refs fails. Narrowing `gitOperations` removes ungranted actions without remounting unaffected panels or aborting in-flight writes; an open confirmation with a revoked grant stays open with Confirm disabled until closed, then moves focus to Refresh. Preview text, branch, upstream, remote names and URLs escape control and bidi characters; commit identities match worker edge-character rules, and detached HEAD does not expose index writes. Status also refreshes on preview/refs attempts.

## Acceptance

Exercise missing methods, partial grants, revocation, incomplete previews, delayed responses and retries in focused tests. Check keyboard focus, nested confirmation, narrow and desktop layouts in an isolated browser. Server enforcement and end-to-end persistence require separate backend verification.
