# D21: Authorizing a managed Git checkout

[English](managed-git-d21-access.md) | [简体中文](managed-git-d21-access.zh-CN.md)

## Boundary

Reading files or starting a session does not authorize changes to shared Git metadata. `WorkspaceGitAccess` is an internal persistence check, not a write endpoint. It neither acquires the D20 fence nor dispatches work, enables a capability, changes the schema or permits retries. Integration with D20 is pending.

## Resolution and identity

In a fresh transaction reuse `WorkspaceFileStore.scope()` for the exact locator. Require the current ROOT OWNER and, for a session, its owner. Require exclusive writers, one managed LOCAL storage with a completed creation receipt, matching registration and mount, and no import, external storage or reuse. Refuse parent discovery, nested repositories, symlinks and hard-linked metadata. Limit each walk to 100000 entries and depths below 128.

Bind the actor-specific scope revision, context digest, operation family, physical storage, common directory, checkout and managed worktree ID and revision into the target. Use `LocalStorageOwners.physicalKey` for all three physical references, as expected by the journal. A READY session worktree must match its plan exactly and cannot switch branches. Index and refs targets are not interchangeable. HEAD is not an authorization identity: the caller must check content separately.

## Held recheck

Repeat authorization and compare the issued target. Ordinary checks must refuse a Git holder. Only the held path may use `verifiedRootForRead` and it must lock and match the READY owner row against the D20 holder derived from the context digest, three physical references, operation ID, positive generation and execution ID. Never accept runtime members or a pending mount. D20 must allow session worktree identity lookup without granting ordinary writer admission. A failed post-write check is not evidence that nothing ran.

## Acceptance

Run `WorkspaceGitAccessTest` and `WorkspaceGitAccessHeldTest` plus their MySQL 8.4 variants with real temporary checkouts and D20. Reject stale registration, mount, session, workspace generation, replaced directories and revoked grants. Verify the exact holder succeeds, a mismatched tuple or released holder fails, and an earlier generation cannot revalidate after reacquisition. No execution evidence is claimed here.
