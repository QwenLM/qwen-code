# Managed Git admission and receipt ownership

[English](managed-git-admission.md) | [简体中文](managed-git-admission.zh-CN.md)

## Current boundary

`WorkspaceGitJournal.admit` restricts operations, but `move` and `verifyStop` also consume persisted rows. A non-Clone row is not necessarily a checkout write. Use the existing `WRITE` set and `cloneJob()` for transitions and proof checks. Keep other rows readable by tenant and actor, with no effect, settlement or retry. `cloneCancel` is already terminal. No schema or API change.

## G6 wiring required (not enabled)

- **C1**: Connect an authenticated caller to explicit submission and reconciliation in `ManagedWorkspaceGitConfiguration`. Do not reuse index or Clone grants. Bind a revocable grant to tenant, actor, LOCAL workspace, directory, revision, physical identities, operation, origin, full ref, HEAD and request ID. Reserve `WorkspaceGitFence` and insert running intent with execution ID in one transaction. Only the inserter may dispatch, after rechecking authority. Reject changed intent; replay only reads status.
- **C2**: Supply an isolated single-use domain with pinned configuration, bounded commands, no inherited credentials and controlled egress. Fetch one branch; pull only by fast-forward to the verified tip. Recheck at each write. No Shell or EXTERNAL fallback.
- **C3**: Separate clean branch switching and upstream grants from explicit push confirmation. Bind config, tracking state, destination and old tip. Require an atomic receive-side comparison and one new or fast-forward ref. Unknown is not absence.
- **C4**: Require a verified successful push receipt and separate confirmation of session, base and title. Reserve once per push. Verify owner, workspace generation, storage, directory and live refs. Commit the matching repository, PR URL, head SHA and base evidence with `ManagedSessionPrStore` binding under the session lock.

## Acceptance

`WorkspaceGitJournalTest` and `WorkspaceGitJournalMySqlIT` must reject even a matching checkout proof for an unowned operation and preserve the row. G6 additionally needs offline lost-reply and restart tests: no resend, no secrets in receipts, and no release until explicit reconciliation verifies permanent stop, execution-bound outcome digest and fresh observations. Settle and release atomically. Require MySQL 8.4 and isolated executor evidence before activation.
