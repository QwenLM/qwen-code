# Deployment evidence at Runtime recovery (S4.4)

[English](managed-recovery-evidence.md) | [简体中文](managed-recovery-evidence.zh-CN.md)

## Boundary

For [C/D](2026-12-26-managed-provider-admission.md), the [allocation](managed-deployment-evidence.md) and [dispatch](managed-dispatch-evidence.md) gates already separate execution from observation. A saved `READY` is not permission. A new Broker must reconcile the original handle and attest identity. Admission can still lapse while obtaining the mount operation after the session check.

## Decision

For `ACQUIRE` only, `RuntimeMountOperations` uses the Broker registry’s optional `DeploymentEvidence.handoff` after obtaining the operation and before ordinary or recovery mount reclaim. Serialize synchronous invocation with replacement, excluding the Broker’s `begin`, `finish` and the wait for asynchronous completion. Synchronous transport work, including any internal SQL, can delay replacement. Refusal finishes the operation normally; it does not undo claim fencing, retire the session or authorize a replacement. Existing identity, authority and generation checks still apply.

Leave initial allocation, result collection (including resumed Shell polling), drain, stop and cleanup unchanged. No new SQL, RPC, resident resources, schema or protocol changes. Default behavior stays opt-in; shared tiers remain disabled.

## Acceptance

Restart against synthetic JDBC state. Withdraw evidence during mount acquisition: neither reclaim may reach transport. Renew and reclaim the same generation without creating a Worker. Keep `UNKNOWN` observation-only. With admission closed, reject a different generation and retain occupancy after failed cleanup; release only after stopped writers and successful cleanup of the saved target. Fixtures do not certify real isolation; MySQL and process recovery require separate evidence.
