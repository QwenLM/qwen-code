# Managed Git controls (D25)

[English](managed-git-d25.md) | [简体中文](managed-git-d25.zh-CN.md)

## Scope

The existing Web Shell dialog reads repository history and inspects session changes. Neither grant permits mutation. Extend the handwritten client and provider only; no generated API, Clone, synchronization or production enablement. The server must reauthorize every request.

## Decisions

`use-managed-git-dialog` binds optional `gitOperations` to the discovered target. Intersect grants with provider methods in `ManagedWorkspaceGitDialog`. A session requires a matching ready worktree; never substitute a workspace. Preserve independent read and inspect revocation. Cancel obsolete requests and discard drafts when the target changes.

`CommitChanges` requires preview plus a permitted action. Send selected file versions or a confirmed staged patch's preview identifier and one-time identity. `BranchesRemotes` requires refs; confirm individual mutations and allow switching only with fresh clean status. Retry uncertain mutations with the original payload and `requestId` before refreshing; a successful manual Refresh establishes a new baseline and intentionally retires that handle. Deterministic HTTP 400/409 from a write offer Refresh, not a replay; failed Refresh reads preserve the uncertain write's retry. Once visited, write panels stay mounted while hidden across tab switches and transient status/detached changes so uncertain writes and their original `requestId` survive; changing target remounts and aborts them. Status failures retain tabs and offer a status retry without hiding loaded snapshots; Refresh also retries status when preview/refs fails. HTTP 401/403/404 from preview/index or refs operations revokes only that panel's local controls, not the other panel. Narrowing `gitOperations` removes ungranted actions without remounting unaffected panels or aborting in-flight writes. An open confirmation with a revoked grant stays open with Confirm disabled until closed, then restores focus to Refresh when focus is unclaimed or held by the outer dialog container (never stealing from other controls). Panel copy, aria labels and action names use `useI18n` in English and Simplified Chinese. Detached HEAD hides Index entry buttons and remembers that detached state across a later failed status refresh for the same target, so stale Index controls do not reappear until a non-detached status succeeds. After nested confirmation, focus falls back to Refresh when the outer dialog container owns focus (FocusScope close fallback) as well as when focus is unclaimed, while never stealing focus from another visible control. Preview text and branch/upstream/remote strings escape C0/C1 controls, bidi embeddings/overrides and invisible directional marks (`U+061C`, `U+200E`, `U+200F`; ZWJ/ZWNJ/BOM/zero-width spaces remain untouched for tool text and spreadsheet checks); commit identities match worker edge-character rules. Status refreshes on preview/refs attempts.

## Acceptance

Exercise missing methods, partial grants, revocation, incomplete previews, delayed responses and retries in focused tests. Check keyboard focus, nested confirmation, narrow and desktop layouts in an isolated browser. Server enforcement and end-to-end persistence require separate backend verification.
