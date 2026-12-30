# S4.6 — Managed Provider regression matrix

[English](managed-provider-regression.md) | [简体中文](managed-provider-regression.zh-CN.md)

## Scope

Test inventory at `9d8ed249d170` plus one synthetic scratch case. The [Provider design](2026-12-27-managed-provider-evidence.md) distinguishes allocation, handoff and cleanup. The [deployment gate](managed-deployment-evidence.md) covers one host-selected deployment, not placement certification. Test names below refer to `packages/managed-agent-server/verification`, not runs against four deployments.

## Shared Broker evidence

- `DeploymentEvidenceTest`: missing or mismatched evidence means zero creations. Both deadlines exclude the boundary. Withdrawal blocks reuse even after a late update, but permits release. A denied read also clears the cached snapshot; only a strictly higher version reopens admission, even if the clock moves backward or the installed version is re-delivered.
- `DeploymentDispatchEvidenceTest.handoffAfterAuthorization`: V2/V3/V4 use a synthetic binding and mock transport. Authorization alone does not permit handoff after withdrawal. `RuntimeMaintenanceRecoveryTest` checks stale-generation rejection and generation-specific cleanup after a lost binding. Neither is a per-Provider process test.
- `SpringDeploymentEvidenceTest.gatesFirstWarmAndReuseButNotDrain` uses `static`, not Local.

## Provider matrix

- **Local** — `DeploymentEvidenceTest.withdrawalAfterLocalPlaceholderAllowsSameSeedRetry` models a placeholder and seed retry, not a launch. Separately, `DurableLocalProcessRuntimeProvisionerTest` checks original Worker adoption and `drainedStopTombstonesTheExactWorkerAndConfirmsItsExit` with a local process and store. Exit does not prove erasure.
- **SSH** — `DeploymentEvidenceProviderTest` uses `SshRuntimeProvisioner`, simulated bootstrap and loopback HTTP. Withdrawal after intent prevents launch; fresh evidence preserves the handle and seed. Separately, `SshRuntimeInteropTest` covers master adoption, work, drain receipt and PID exit over loopback SSH, not a remote deployment.
- **external-scratch** — New `DeploymentEvidenceProviderTest.scratchExpiryDuringObservationDeniesReuseWithoutReplacingPlacement` uses `ExternalRuntimeProvisioner` with a simulated client and attestation. Expect zero provision calls without evidence, then one allocation. Advance the clock to the revocation deadline during live observation: `warm` must fail with `runtime_deployment_evidence_required` despite `RUNNING`. A newer snapshot must restore the same lease without another allocation. `ExternalRuntimeWorkerFaultGateTest` separately uses a CLI Worker with simulated allocation. Release or forgetting placement is not a drained stop receipt.
- **external-workspace** — `DeploymentEvidenceProviderTest` uses `ExternalWorkspaceProvisioner` with simulated registration and client. Withdrawal before provision preserves the handle and seed for retry. `ExternalWorkspaceProvisionerTest` covers original endpoint reattachment and eligible drains. `RuntimeExternalWorkspaceDrainTest.withdrawalAfterAuthorizationStillDrainsWithoutReplay` models no replay and `detach → ack → stop → cleanup`. A Worker receipt alone does not establish host termination or erasure.

## Verification boundary

Run the focused Provider and shared gate tests and both Checkstyle executions. Separate process tests do not establish gate behavior on real infrastructure. Real issuers, remote placement, independent cleanup proof before reassignment and durable data retention remain deployment checks; this matrix enables no shared profile.
