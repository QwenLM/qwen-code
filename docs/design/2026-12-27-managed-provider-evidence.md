# Managed Runtime: provider capabilities and evidence

[English](2026-12-27-managed-provider-evidence.md) | [简体中文](2026-12-27-managed-provider-evidence.zh-CN.md)

**S4.1 inventory and S4.2 proposal · 2026-12-27.** Baseline `63d5183f531a`. This supplements the S4 admission design from #22631. It does not enable shared profiles, certify a provider or add settings, APIs or storage.

## S4.1 — What the Broker can establish today

The [Runtime Broker contract](../../packages/managed-agent-server/docs/runtime-broker.md) distinguishes observing an existing resource from creating one. Check the actual binding, not just the provider kind. The following is a source inventory, not deployment test evidence.

| Provider implementation                               | Recovery evidence                                                                                                         | Normal drain boundary                                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LocalProcessRuntimeProvisioner`                      | In durable mode, consult local registration and verify the original process.                                              | `supportsDrainedStop()` requires a store. Process exit or cgroup stop is not proof of data cleanup.                                                                                     |
| `SshRuntimeProvisioner`                               | Observe the selected node and recheck the original resource identity.                                                     | `supportsDrainedStop(binding)` requires the matching kind, managed context and admitted isolation class and capability digest. Check the remote retirement evidence.                    |
| `ExternalRuntimeProvisioner` (`external-scratch`)     | Observe the original request and boot identity.                                                                           | No normal drained-stop receipt. `release` or forgetting placement does not prove physical stop.                                                                                         |
| `ExternalWorkspaceProvisioner` (`external-workspace`) | Check the stored boot and storage description. Reconnection to an original endpoint is conditional, not a new allocation. | Check routing and `supportsDrainedStop(binding)` separately. Ephemeral storage has additional restrictions. A Worker receipt alone does not establish host termination or sanitization. |

None of these facts independently establishes process, filesystem, credential or network isolation, resource limits or strong sandboxing. A shared Harness pool remains compatible with this design. Registering tenants reserves no new processes.

## S4.2 — Proposed evidence contract

The deployment owner approves policy and designates an evidence issuer and verifier independent of the workload. The Broker makes the decision. The following are logical inputs, not new wire fields.

1. **Before allocation:** match approved policy revision, workload trust requirements, provider identity, pool and deployment revision against independently verified coverage. Unknown trust cannot lower requirements. A match permits allocation only. If the target pool cannot be established before creation, deny allocation for the requested shared profile.
2. **Before exposure:** bind observed resource and lease identity to that coverage and to the authorized tenant, session, applicable registered workspace and generation, isolation scope, binding and generation. Do not infer a registered workspace from a Store namespace. Withhold workload data and credentials until these checks pass and the Broker confirms that coverage is still valid and has not been revoked. If bootstrap cannot be separated from delivery, that route is ineligible.
3. **Before each dispatch:** keep atomic `authorizeDispatch` and check policy, coverage, validity and revocation again at transport handoff. A lease, `READY` or an earlier decision cannot extend validity. Re-evaluate after changes or recovery. An uncertain send is not permission to replay.
4. **Before reassignment:** require independently verifiable removal of prior transient data and credentials, preserving persistent workspace data. A continuing session need not erase its own active state. Expiry denies new work but not separately authorized stop and cleanup of the original generation.

## Cost and failure semantics

Prefer an immutable, locally verified coverage snapshot per deployment scope, not a per-tenant process or a cached allow decision. Reuse existing binding and placement reads. Do not add a synchronous remote lookup per dispatch. An update must replace the snapshot as a unit; reject stale revisions. If freshness or revocation coverage through handoff cannot be demonstrated locally, deny new work. Do not switch providers or relax the profile. This is a constraint on future implementation, not a measured performance result.

Audit the decision, reason, policy revision, evidence reference, correlation ID and applicable generation. Exclude credentials, raw evidence and file contents.

## Acceptance and release decisions

Use a controllable clock and recording provider and transport fixtures. Count creations, data and credential deliveries, dispatches, stops and cleanup independently.

- Missing pool coverage: zero creations. Changed identity after creation: zero workload or credential deliveries and zero dispatches, even when creation succeeded.
- After successful creation, keep the resource and lease identities unchanged. Apply a snapshot revoking pool coverage before the first delivery attempt. Repeat with the older, unexpired snapshot arriving between revocation and that attempt. The Broker must reject the older snapshot. Both runs must record zero workload data deliveries, zero credential deliveries and zero dispatches.
- Valid same-session reuse: one authorized dispatch, no extra allocation or evidence RPC. Change tenant, generation or policy, or revoke coverage while queued: no dispatch under the old decision and no fallback.
- Expired evidence: separately authorized cleanup targets only the original generation. Missing stop or cleanup evidence prevents reassignment. A persistent workspace marker survives successful cleanup.

Before enabling `enterprise` or `untrusted-saas`, decide who issues and refreshes evidence, which controls qualify as a strong sandbox and how validity, clock uncertainty and revocation propagation are bounded. Require real provider evidence for each eligible route. Synthetic tests alone cannot qualify a deployment. Unset and `trusted-local` behavior remains unchanged.
