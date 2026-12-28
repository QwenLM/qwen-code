# D29: Witnessing LOCAL Git termination

[English](managed-git-d29-supervisor.md) | [简体中文](managed-git-d29-supervisor.zh-CN.md)

## Boundary

The journal requires an independent stop verifier. A worker reply or parent exit cannot establish that descendants stopped. This slice adds `LocalGitSupervisor` in contracts, `LinuxGitSupervisor` in runtime-local and `WorkspaceGitWitness` in persistence. It registers no factory, Bean, Clone path or write endpoint.

## Execution and proof

Require a dedicated non-root Linux account, exclusive cgroup v2 delegation and a trusted, immutable, root-owned read-only image mount without submounts. Deployment must exclude other writers and mount changes. Recheck host and mount identity before launch. Release the bootstrap gate only for the sole enrolled process. Bubblewrap isolates networking and exposes a read-only checkout; only a single-use write domain binds its ordinary `.git` directory writable.

Wait up to 2 seconds for the original group to become empty after successful exit, then require successful directory removal. Cleanup cannot certify a stop. On the claiming thread, match operation, generation, execution, host, boot and isolation against the running journal entry and sealed domain. Cancellation permanently blocks dispatch and proves non-dispatch only before isolation is recorded. Lost witnesses or ambiguous outcomes must retain the fence; stop alone does not establish success.

## Integration and acceptance

D28 integration must recheck authority, physical identities and v1 worker capabilities before writing, then compare independent actual state with the prior plan. D30 must select the verified session-exclusive local provider, exclude pooling and share one witness with the journal. No fallback. D32 must demonstrate delayed empty notification, persistent population, identity loss, forged proofs, cancellation and real isolated index and refs operations. Linux evidence and the final D28 interface are pending.
