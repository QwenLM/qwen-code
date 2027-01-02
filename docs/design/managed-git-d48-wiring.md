# D48: Optional LOCAL Clone authorization

[English](managed-git-d48-wiring.md) | [简体中文](managed-git-d48-wiring.zh-CN.md)

## Gap and decision

[D45](managed-git-d45-egress.md) validates local leases and [D47](managed-git-d47-capacity.md) checks a fixed partition. Neither authenticates its inputs. Explicitly import `CloneAuthorizationConfiguration` in trusted server code only. Reuse [D30b settings](managed-git-d30b-clone.md) as selectors, not evidence. `ManagedGitCloneConfiguration` accepts only one paired `CloneAuthorization` for both production checks, not arbitrary independent beans. No default import, new property, API, SQL, Worker or relay change.

## Ownership and lifecycle

A protected launcher supplies independent Binding and Expected. Require matching boot and compare host and boot with the actual supervisor. Before subscribing to the authenticated manager, acquire exclusive restart authority for that inventory, instance and generation. Its external durable owner must reconcile old work and atomically reject reuse, rollback or overlap. Both subscriptions must return live handles and signal loss immediately; the first D45 renewal must arrive before subscription returns. If `subscribe` throws after partial registration, the adapter must tear down that partial registration itself. No channel I/O during grants. `WorkspaceGitCloneJobs.Grant` checks supervisor availability before authorization so loss during that probe is observed. Check the lease again after bounded capacity reads. Failure of either proof latches denial. If the channel Bean is not created, the instance closes authorization before releasing handles. Revoke before releasing subscriptions on startup failure or destruction. Closing a handle never authorizes the next generation.

## Acceptance and outstanding work

`CloneAuthorizationTest` covers missing dependencies, rejected acquisition, renewal, drift and cleanup. Follow the [operations guide](../../packages/managed-agent-server/README.md#optional-local-clone-authorization) before isolated Linux, synthetic TLS, real partition and MySQL 8.4 qualification. Require no dispatch or publication on observed loss. Cancellation is not exit; retain Journal, HEAD and transaction checks. Drain in-flight commits before declaring withdrawal complete. Trusted launcher, durable fence, authenticated manager adapter and D46 stream enforcement remain external and unverified. Keep disabled.
