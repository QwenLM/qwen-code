# Deployment evidence at Runtime handoff (S4.3c)

[English](managed-dispatch-evidence.md) | [简体中文](managed-dispatch-evidence.zh-CN.md)

## Gap and scope

[Allocation evidence](managed-deployment-evidence.md) can expire while a cached session waits for a slot or channel. Keep the [provider evidence](2026-12-27-managed-provider-evidence.md) scope fixed by the host, the atomic `authorizeDispatch` transaction and drain rules. No protocol, schema, sharing level or S4.4 change.

## Decision

`RuntimeExecutionDispatcher` obtains the optional `DeploymentEvidence` from `RuntimeBindingRegistry` after authorization and channel readiness. Non-recovery `control` and publisher/publication credential or channel installation use the same local check-and-handoff serialization; recovery, observation and cleanup remain exempt. Prepare arguments first. Serialize the final clock and coverage check and synchronous `execute`, `executeV3` or `executeV4` call with `replace` on that deployment. The check linearizes admission: an earlier update wins; a later one cannot recall a handoff. Synchronous transport setup may delay updates. Register continuations outside the lock; never wait for completion under it. This orders local handoff, not network delivery or other replicas. No extra normal-path SQL, RPC or thread.

## Settlement and acceptance

Only a local refusal before invocation proves `not_started`. Use existing owned settlement and background sibling cleanup, without polling or acknowledging during the refused dispatch. Independent drain still applies existing SSH and external Workspace acknowledgements to persisted rows. An error code alone is not trusted proof for skipping cleanup. Lease loss or storage failure cannot override durable fences. Preserve uncertain outcomes, observation, cleanup and opt-out behavior. Test with a controlled clock and JDBC fixtures: valid calls enter once; withdrawal, scope mismatch or equality at either deadline after authorization yield zero transport calls and durable settlement. Lost answers must not replay. Real deployment verification remains separate.
