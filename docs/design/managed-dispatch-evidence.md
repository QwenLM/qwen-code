# Deployment evidence at Runtime handoff (S4.3c)

[English](managed-dispatch-evidence.md) | [简体中文](managed-dispatch-evidence.zh-CN.md)

## Gap and scope

[Allocation evidence](managed-deployment-evidence.md) can expire while a cached session waits for a slot or channel. Keep the [provider evidence](2026-12-27-managed-provider-evidence.md) scope fixed by the host, the atomic `authorizeDispatch` transaction and drain rules. No protocol, schema or sharing level change.

## Decision

`RuntimeExecutionDispatcher` obtains the optional `DeploymentEvidence` from `RuntimeBindingRegistry` after authorization. Non-recovery `control` and publisher/publication credential or channel installation use the same local check-and-handoff serialization; recovery, observation and cleanup remain exempt. The MCP-owner listing also uses the enforcing handoff without an exemption. Prepare arguments first. Admission checks read a volatile snapshot without waiting for a handoff; `replace` and `handoff` remain serialized by that deployment's lock. Serialize the final clock and coverage check and synchronous `execute`, `executeV3` or `executeV4` call with `replace`. For the external Shell lane, open the worker channel inside that handoff before the invocation continuation, so a local refusal opens no channel and a later update cannot recall the handoff. When the Broker's publication-install handoff already opened that channel, the dispatcher receives its id and does not repeat the admission check. Renewal starts before waiting for the deployment handoff. The handoff returns only the raw transport stage; response handling and result polling are registered after unlock. The check linearizes admission: an earlier update wins. Synchronous transport setup may delay updates. Register continuations outside the lock; never wait for completion under it. This orders local handoff, not network delivery or other replicas.

Under the handoff lock, each gated dispatch runs one `claimDispatch` transaction before sending. It locks the execution row and checks the lease against database time. A live claim stays unchanged. An expired `EXECUTING` claim becomes `UNKNOWN` even if no other Broker has tried to take over. After the transaction, the dispatcher checks ownership, generation, authorization and Broker shutdown. It checks both evidence deadlines again because waiting for the row lock can outlast either one. Closing the Broker while the dispatch waits prevents the send and allows an owned, live claim to settle as `not_started`.

The Broker rechecks evidence after the SQL mount operation begins and before it hands off an initial mount, a cached session reclaim or a saved session reclaim. It checks the publisher lease before the final evidence check. Withdrawal during either step must prevent the transport call.

When an external Shell outlives its Broker, a repeated start with the original verified grant may reconnect to that execution's channel. The replacement Broker must acquire the expired dispatch claim before observing the result and moving the output. This recovery path cannot launch a command. Opening a channel for a new execution still requires current evidence.

## Settlement and acceptance

Only a local refusal before invocation, including ownership lost while waiting for the deployment handoff, proves `not_started`. Use existing owned settlement and background sibling cleanup, with sibling cleanup only after the owning settlement succeeds, without polling or acknowledging during the refused dispatch. Independent drain still applies existing SSH and external Workspace acknowledgements to persisted rows. An error code alone is not trusted proof for skipping cleanup. Lease loss or storage failure cannot override durable fences. Preserve uncertain outcomes, observation, cleanup and opt-out behavior. Test with a controlled clock and JDBC fixtures: valid calls enter once; withdrawal, scope mismatch or equality at either deadline after authorization yield zero transport calls and durable settlement. Lost answers must not replay. Real deployment verification remains separate.
