# D21: Authorizing a managed Git checkout

[English](managed-git-d21-access.md) | [简体中文](managed-git-d21-access.zh-CN.md)

## Boundary

Reading files or starting a session does not authorize changes to shared Git metadata. `WorkspaceGitAccess` is an internal persistence check, not a write endpoint. It neither acquires the D20 fence nor dispatches work, enables a capability, changes the schema or permits retries. `exclusiveWriters` is the runner/supervisor process-exclusivity predicate (`supervisor::exclusive` in later wiring); it must never check `holder_id IS NULL`, because the legitimate holder's own recheck also runs it. Rejecting every symlink in the walked checkout, including tracked ones, is an intentional fail-closed v1 boundary.

## Resolution and identity

Run in a fresh `READ_COMMITTED` transaction (`requireFreshTransaction` rejects nested callers). Resolve the scope with `WorkspaceFileStore.resolveScope` without early row locks, then lock in the same order as D20 fence acquisition: ROOT OWNER (`ma_workspace` share lock) first, then for ordinary checks `ma_storage` and `ma_storage_owner` via `verifiedRoot`, then `ma_storage_owner` for held checks, and finally a `FOR UPDATE` `ma_session_worktree` row check matching `READY`, storage, physical ID and the hashed revision. This order avoids an `ma_storage`/`ma_workspace` inversion against `fence.acquire` and serializes checks against concurrent worktree block or cleanup. Require session ownership, exclusive writers, one managed LOCAL storage with a completed creation receipt, matching registration and mount, and no import, external storage or reuse. Refuse parent discovery, nested repositories, symlinks and hard-linked metadata. Limit each walk to 100000 entries and depths below 128.

Bind the actor-specific scope revision, context digest, operation family, physical storage, common directory, checkout and managed worktree ID and revision into the target. Use `LocalStorageOwners.physicalKey` for all three physical references, as expected by the journal. A READY session worktree must match its plan exactly and cannot switch branches; the target binds the operation family rather than one operation, so callers must derive it from a resolve in the same family and recheck with an operation of that family, while session worktrees refuse `switchBranch` on every path. Index and refs targets are not interchangeable. HEAD is not an authorization identity.

## Held recheck

Repeat authorization and compare the issued target. Ordinary checks refuse a Git holder. Only the held path uses `verifiedRootForRead` and locks the READY owner row against the D20 holder derived from context digest, three physical references, operation ID, positive generation and execution ID. Runtime members and pending mounts are refused. A failed post-write check is not evidence that nothing ran.

## Acceptance

Run `WorkspaceGitAccessTest` and `WorkspaceGitAccessHeldTest` plus their MySQL 8.4 variants. Cover stale registration, mount, session, workspace generation, replaced directories, revoked grants, non-true `exclusiveWriters` during held recheck, and deterministic concurrent worktree block/revision changes during recheck. Include a MySQL two-connection lock-order check showing `recheck` waits for `ma_workspace` without holding `ma_storage`. Verify the exact holder succeeds, a mismatched tuple or released holder fails, and an earlier generation cannot revalidate after reacquisition.
