# D29: Witnessing LOCAL Git termination

[English](managed-git-d29-supervisor.md) | [简体中文](managed-git-d29-supervisor.zh-CN.md)

## Boundary

The journal requires an independent stop verifier. A worker reply or parent exit cannot establish that descendants stopped. This slice adds `LocalGitSupervisor` in contracts, `LinuxGitSupervisor` in runtime-local and `WorkspaceGitWitness` in persistence. It registers no factory, Bean, Clone path or write endpoint.

## Execution and proof

Require a dedicated non-root Linux account, exclusive cgroup v2 delegation and a trusted, immutable, root-owned read-only image mount without submounts. Deployment must exclude other writers and mount changes. Recheck host and mount identity before launch. Release the bootstrap gate only for the sole enrolled process. Bubblewrap isolates networking and exposes a read-only checkout; only a single-use write domain binds its ordinary `.git` directory writable.

The delegated cgroup root is dedicated to Git supervision, not shared with runtime broker groups or other writers. The delegated cgroup root and its `cgroup.procs` belong to that service account and the service process runs inside that subtree. The read-only image is a root-level read-only filesystem mount (mountinfo mount root `/`) rather than a subdirectory bind of a writable filesystem, and deployments must not expose that filesystem writable elsewhere; it contains a pre-created `/checkout` mountpoint directory. Host policy must allow the non-root account to create bubblewrap user namespaces without denying sandbox capabilities; missing prerequisites fail closed at startup or dispatch.

Wait up to 2 seconds for the original group to become empty after successful exit, then require successful directory removal. Cleanup cannot certify a stop. On the claiming thread, match operation, generation, execution, host, bootId and isolation against the running journal entry and sealed domain. `begin` mints a fresh random `executionId` inside the witness and never accepts one from a caller; the claiming thread writes `attempt.executionId()` into the journal claim facts and proofs. Another thread therefore cannot mint a matching `Attempt` from journal fields, either before the claim is recorded or after `end()`. Cancellation permanently blocks dispatch and proves non-dispatch only before isolation is recorded. Lost witnesses or ambiguous outcomes must retain the fence; stop alone does not establish success.

## Integration and acceptance

D28 integration must recheck authority, physical identities and v1 worker capabilities before writing, then compare independent actual state with the prior plan. Requests passed to `read` and `dispatch` address the sandbox checkout at `/checkout` (`root` `/checkout`, `allowedRoots` `/checkout`, non-overlapping `stateDirectory` under `/tmp` and host-stat `localRootIdentity`, which bind mounts preserve). D30 must select the verified session-exclusive local provider, exclude pooling and combine this witness with the clone stop verifier for the journal: this witness attests only non-job `running` `exited` and `notDispatched` proofs, never clone `cancelling` or `reboot` proofs, so lost witnesses and reboots retain the fence. No fallback. D32 must demonstrate delayed empty notification, persistent population, identity loss, forged proofs, cancellation and real isolated index and refs operations. Supervisor and witness behavior has been verified on delegated Linux cgroup v2 with bubblewrap; end-to-end D28 runner integration remains for D28 and D32.
