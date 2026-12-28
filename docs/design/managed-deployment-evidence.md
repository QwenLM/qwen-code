# Managed Broker deployment evidence (S4.3b)

[English](managed-deployment-evidence.md) | [简体中文](managed-deployment-evidence.zh-CN.md)

## Boundary

[Provider evidence](2026-12-27-managed-provider-evidence.md) is not implied by a live lease. Before serving traffic, a trusted Java host can opt a `RuntimeBrokerService` into one fixed deployment. It must guarantee the actual Provisioner, pool, deployment revision, approved policy revision and workload trust requirement for **all** routes and reusable bindings. Neither request fields nor provider kind establish this. Do not opt in an ambiguous router. Drain before changing scope. Existing constructors and Spring defaults remain unchanged.

## Decision and limits

The host verifies issuer and updates, restores the version floor across restarts and coordinates replicas. `DeploymentEvidence` starts closed. Publish a strictly higher positive version with an immutable snapshot. Any update whose version is not strictly higher — null, equal, lower or invalid — withdraws the current snapshot without lowering the version floor; re-delivering the installed version closes admission until a higher version arrives. Both host-adjusted validity and revocation trust deadlines are exclusive. `RuntimeBindingRegistry` and `RuntimeBindingProvisioning` check local evidence on allocation and reuse. Cleanup of an existing resource by observation, stop or release (including retiring parked MCP connections) stays exempt; any recovery step that could create or start a resource remains checked. Evidence denial before first startup preserves retryable `PROVISIONING` state, and the seed and handle where applicable, under the provider's existing startup-retry rules. Existing terminal result and cleanup callbacks bypass only the deployment-evidence gate and keep the Harness Session lifecycle fence on `ma_session_head`. Maintenance recovery/observation and cleanup do not authorize new traffic; transport handoff checks remain S4.3c. No new I/O or cached decision.

## Acceptance and follow-up

Use a controlled clock and counting fixtures: exact match permits allocation, mismatch creates nothing, both deadlines and withdrawal deny reuse, late versions cannot reopen, and default behavior and release still work. This does not certify isolation, authorize shared profiles, attest physical placement or fence transport handoff (S4.3c). Real deployment verification remains outstanding.
