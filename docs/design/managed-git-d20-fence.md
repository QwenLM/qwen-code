# Managed Git D20: physical owner fence

[English](managed-git-d20-fence.md) | [简体中文](managed-git-d20-fence.zh-CN.md)

## Problem and scope

A session idle check cannot exclude later dispatch on a reused binding. Linked checkouts share metadata. D20 coordinates managed admission only, not external processes. It adds no authorization, Git dispatch, public write path or schema change.

## Ownership and transactions

`WorkspaceGitFence` takes the tenant domain and exclusive LOCAL owner in a fresh READ COMMITTED transaction. Require an active created root, one registered alias, a ready empty owner, no competing maintenance, active turns, runtime sessions, mounts, unfinished tools or control work. Verify the root and checkout identities and reconcile real worktree entries against verified READY plans for the selected common directory. Other repositories under the root have separate inventories but share exclusion. Acquire locks all `ma_storage` alias rows of the physical storage before updating `ma_storage_owner`, matching reverse admission order (`ma_storage` then owner).

`StorageOwnerMembership.gitHolder` binds context digest, physical root, common directory, checkout, operation, generation and random execution in order. Start and settlement callbacks commit with acquire and exact release respectively. Exceptions roll back; generic maintenance cannot release this holder. D21 must independently check authority and revalidate the held target.

## Reverse admission and failure

Turn, migration, child, binding, session, mount and nonterminal tool paths check the same owner under lock. Preserve terminal replay and ordinary maintenance. Nonterminal tool replays and final dispatch authorization re-check the same owner inside repository transactions. Dispatch, control and storage-owner checks lock the storage pair without driving or locking `ma_runtime_binding` (session roots precede storage for session-isolated dispatch; `requireBindingStorage` reads immutable binding coordinates without a lock first), then lock the binding where needed and revalidate identity. Git control rows are written only for `LOCAL` storage; non-local controls keep binding and lease checks without writing Git rows. Resolve older bindings without storage through the workspace. Before MCP definitions, extension, session and recovery transport, recheck binding and lease and commit a distinct `CONTROL_DISPATCH` row in `ma_operation_work`. Release only that request on success or if dispatch throws synchronously (a null stage return is treated as a synchronous dispatch failure). An asynchronous failure, timeout or cancellation does not prove the Worker stopped. Retain the registration and reject Git acquisition even after the client stops waiting. Never hold SQL over transport. An abandoned registration blocks writes until reconciled; elapsed time is not proof of completion.

Before enabling write admission, D21 must supply reconciled cleanup for orphan registrations and assess query and lock cost while holding the tenant and owner locks (the `physical_id` predicate on `ma_operation_work` has no leading index). D20 itself keeps the conservative retention policy and opens no Git write path.

## Acceptance (pending)

Run `WorkspaceGitFenceTest` and `WorkspaceGitFenceMySqlIT` on H2 and MySQL 8.4. Check both admission orders across connections, real siblings versus unrelated repositories, identity drift, concurrent controls, failure cleanup, stale release and callback rollback. Verify architecture, size and both style gates. Process recovery evidence remains required before enabling writes.
