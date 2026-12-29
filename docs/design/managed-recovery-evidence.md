# Deployment evidence at Runtime recovery (S4.4)

[English](managed-recovery-evidence.md) | [简体中文](managed-recovery-evidence.zh-CN.md)

## Boundary

For [C/D](2026-12-26-managed-provider-admission.md), the [allocation](managed-deployment-evidence.md) and [dispatch](managed-dispatch-evidence.md) gates separate execution from observation. A saved `READY` is not permission. A new Broker must reconcile the original handle and attest identity. Admission can lapse after the session check while the SQL mount operation is being obtained.

## Decision

The parent Broker rechecks evidence at the existing handoff sites after the SQL mount operation begins, before initial acquisition, ordinary cached-session reclaim and saved-session reclaim hand off to transport. After merging main's `RuntimeMountOperations.reclaim` refactor, that shared helper receives the Broker registry and invokes `handoffDeployment`; S4.4 adds no second wrapper or constructor field. This slice retains cross-Broker restart regression coverage and this design record.

Result collection (including resumed Shell polling), observation, drain, stop and cleanup of an existing started resource, and terminal-hold settlement keep their independent authority; a recovery step that would create or start an unstarted resource still requires current evidence. Refusal finishes the mount operation normally; it does not undo claim fencing, retire the session or authorize a replacement. Existing identity, authority and generation checks still apply. No new SQL, RPC, resident resources, schema or protocol changes apart from the dispatch ownership read under the handoff lock recorded in [dispatch evidence](managed-dispatch-evidence.md); default behavior stays opt-in and shared tiers remain disabled.

## Acceptance

Restart against synthetic JDBC state. Withdraw evidence while the SQL mount claim is acquired: ordinary and recovery reclaim must fail without mount-handoff transport calls, and the claim fence must remain. Renew and reclaim the original generation without creating a Worker. Keep `UNKNOWN` observation-only through the existing reconciliation coverage; do not replay it. With admission closed, reject a different generation and retain occupancy after failed cleanup; release only after stopped writers and successful cleanup of the saved target. Fixtures do not certify real isolation; MySQL and process recovery require separate evidence.
