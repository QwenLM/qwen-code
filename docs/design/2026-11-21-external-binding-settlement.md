# Settle historical external bindings

[English](2026-11-21-external-binding-settlement.md) | [简体中文](2026-11-21-external-binding-settlement.zh-CN.md)

## Problem and scope

Historical EPHEMERAL bindings can block placement after their platform resource terminated or their original request was rejected before allocation. Current executable profile admission cannot reconstruct historical boot bytes. This change settles original bindings; it does not admit historical profiles for execution or replace live Workers.

## Decisions

Terminal retirement validates the saved provider, seed, request and handle identity structurally. The trusted host must independently reobserve the exact original allocation as terminated. Existing workspace-wide idle, ownership, version, slot and storage fences remain in place.

Historical developer-process-group Workers saved their managed extension configuration in the version 1 handle. Terminal validation accepts that saved shape and checks the original configuration without rebuilding the boot. Their public Shell Sessions may remain attached when the existing workspace-wide idle checks pass.

Terminal settlement of a LOST original requires registered EPHEMERAL storage and verified termination. The broker's normal LOST recovery continues to own durable storage and any original that still has a live operation claim.

Never-allocated cancellation is separate and, like `retire()`, is a trusted embedding-host API rather than an in-repository caller. Against the MAS-managed binding, slot and storage rows it releases only the original and refuses any state a later placement could still adopt. It does not by itself refuse later allocation: under the same allocation mutex the host persists an immutable REJECTED cancellation tombstone for the exact original request, and every later allocation checks that tombstone before contacting the platform. An existing allocation receipt, including an unknown result, prevents cancellation. MAS cannot record that tombstone on the provision path in this revision because acknowledging an allocation after the release no longer finds the original, so a host that skips its tombstone check is out of contract.

MAS accepts a trusted cancellation verifier, not client evidence. It checks OWNER, registered EPHEMERAL storage, exact workspace and binding generations/version, PROVISIONING or RECOVERY_BLOCKED state, no lease, no attestation, no live binding operation, no runtime-session/tool history and no storage holder owned by this binding. It releases only the original binding and its exact slot. A newer binding/slot, foreign holder, workspace state and business sessions remain unchanged.

Cancellation keeps the Workspace ACTIVE and stores the version fenced on the original binding. Terminal retirement drains the Workspace until the trusted host records retirement of the original allocation and resumes it.

Both paths store immutable, distinct proof types in the existing WORKSPACE_RETIREMENT audit. Cancellation uses a version 2 plan and NEVER_ALLOCATED_AND_CANCELLED proof; it never fabricates a Sandbox or Terminated observation. No schema migration is needed. Host tombstone commit precedes MAS release. After a failure between commits, the host re-observes the same tombstone with a fresh observation time and the original audit identity.

## Risks and validation

Absence of a receipt is insufficient without a durable future-allocation fence. Unknown platform results refuse cancellation. Cancellation refuses a free slot whose last generation is the original generation as the same fail-closed 409: the repository only clears `ma_runtime_slot` together with the original binding becoming inactive, so that combination survives only as historical evidence that needs operator reconciliation against the host's authoritative allocation record before settlement.
Stale versions, wrong identities, active execution and wrong ownership refuse all native release writes. Executable profile admission remains unchanged.

Focused regressions cover historical terminal identity without executable admission, idempotent cancellation, stale/invalid proofs, execution/attestation refusal and preservation of a different READY binding. The MySQL `mysql-integration` cases in `ExternalBindingSettlementMySqlIT` exercise the settlement writes on InnoDB: terminal retirement, never-allocated cancellation from both source states with successor placement and receipt replay, idempotent replay across overlapping cancellation requests, retirement refusal for an inactive registration and for a durable registration the service's own ephemeral-only fence rejects, and a historical four-key handle. The overlapping cancellation test verifies replay against a single committed receipt. It does not exercise placement-vs-cancellation lock order or deadlocks. That verification must demonstrate that cancellation is durable before native release, delayed allocation of the cancelled request is refused, the original binding reaches RELEASED, and unrelated READY bindings remain unchanged. A subsequent Worker must reach actual READY; accepting a creation request alone does not satisfy this check.

## Status

Extracted from #18114 for main with focused retirement, cancellation and provider regression coverage. The MySQL cases exercise terminal retirement, cancellation from both pre-allocation states, retirement refusal for an inactive registration and for a durable registration the service's own ephemeral-only fence rejects, and idempotent replay across overlapping cancellation requests. Acceptance on a deployed host with a real Worker is tracked separately.
