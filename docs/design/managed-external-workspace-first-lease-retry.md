# Retry the first External Workspace Worker attestation

[English](managed-external-workspace-first-lease-retry.md) | [简体中文](managed-external-workspace-first-lease-retry.zh-CN.md)

## Background and cause

In [#17383](https://github.com/QwenLM/qwen-code/issues/17383), the provider recorded the sandbox for generation 1 and then reported `GONE / worker_identity_rejected` during startup observation. The Session still showed `BLOCKED` after that Worker passed a later identity check. The reporter withdrew the claim that the binding had never been saved. A separate reproduction found that HTTP 431 could trigger an erroneous permanent rejection. The incident's probe did not record an HTTP status. [Incident evidence](https://github.com/QwenLM/qwen-code/issues/17383#issuecomment-7647281931)

On baseline `f10b39106252f8eaf9cf03449325a3aa587d2f2b`, a failed first observation can leave a `RECOVERY_BLOCKED` binding with a seed and handle and without a lease. `RuntimeBrokerService.findBindingForHarnessSession` only reads persisted state. The versioned `recoverExternalWorkspaceBinding` calls `externalRecoveryEligible`, which requires a lease and refuses startup recoveries that have no verified endpoint. The repository's Public and WebShell Session recovery recheck targets an existing Turn or Harness cleanup and requires `turnId`. An authorized host can warm directly, and a new admissible Turn also warms through `HarnessCoordinator.prepareRuntime`. [#20245](https://github.com/QwenLM/qwen-code/pull/20245) covers rechecking the original Worker on the host path. [#19246](https://github.com/QwenLM/qwen-code/pull/19246) covers a deadline that leaves the binding `PROVISIONING`. [#16520](https://github.com/QwenLM/qwen-code/issues/16520) tracks shared Worker retirement.

## Design

Give Workspace `OPERATOR`s a recovery action they can request without sending a prompt. The host product calls `POST /v1/agents/sessions/{sessionId}/runtime/retry` on behalf of the authenticated user. The request only supplies the path's Session ID. Each invocation pins the binding it resolves; a later invocation may resolve another binding. The Public API applies existing signing, actor and Session visibility checks and requires Workspace `OPERATOR`. The Session must be ACTIVE and Workspace-bound. The action runs Runtime admission resolution and the shared binding's Session-head check. An admitted shared Worker check may finish after an individual member Session closes. Its caller still needs ordinary admission to use the Worker. The host product can connect the action to its status view. The repository's Turn recovery protocol retains its existing semantics.

The Broker reads the binding for the trusted request derived from the Session. The candidate uses a shared external-workspace profile, retains a seed and a supported handle, and is `RECOVERY_BLOCKED` with no lease and `attestationGeneration == 0`. Drain, retirement and unsettled execution make a binding ineligible. Reuse the existing recovery reservation, SQL operation claim, versioned CAS, provider observation, and Worker attestation. Recheck eligibility after claiming the binding. Once attestation succeeds, verify the original seed, handle, first-lease eligibility and drain state on the renewed CAS snapshot. The SQL CAS checks the storage fence under its existing tenant placement lock, so a migration or retirement that obtained the fence first prevents publication. `GONE`, `UNKNOWN`, mismatched identity, and expired claims cannot publish a lease. This path observes the saved handle. A null lease makes the provider's reattach path unreachable. An invocation makes at most one provider observation and one attestation, with existing per-step deadlines and claim cleanup. HTTP waits asynchronously for at most 25 seconds and returns `503` on timeout. An already admitted Broker attempt remains subject to its own deadline and claim fences.

The route returns `204` for persisted readiness or after writing the first lease to the original binding. Reading an already `READY` valid binding for the same scope succeeds immediately using the durable snapshot, with no extra network check. Known ineligibility and identity conflicts return an actionable `409`. Temporary contention, storage maintenance, and timeout return `503`. When a concurrent request publishes readiness on the same binding first, a later read of that binding can return `204`. Responses expose no Broker lease, token, seed, handle or endpoint. Runtime recovery creates no Turn, binding, or new generation. The existing versioned recovery with a prior lease continues to serve its current callers.

## Before and after

```mermaid
flowchart TD
    A[First warm observes GONE and retains the original binding] --> B[RECOVERY_BLOCKED with no lease]
    B --> C[The original Worker later passes verification]
    C --> D[Baseline status still reads RECOVERY_BLOCKED]
    C --> E[An authorized user requests runtime retry]
    E --> F[Claim the original binding and verify the Worker]
    F -->|Identity matches, claim is current and storage admits the write| G[Original generation READY]
    F -->|Evidence is insufficient or the claim expired| H[Refuse this request]
```

## Tests and acceptance

| Scenario                     | Entry point and acceptance                                                                                                                                                                                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Original Worker recovers     | Script `GONE → RUNNING` through the real Broker, external-workspace provisioner and JDBC repository. Matching attestation gives the same ID, generation, seed and handle its first lease. The provider sees one provision call total and no reattach. Use H2 and MySQL 8.4.                                            |
| Failure is retryable         | `GONE`, `UNKNOWN` and mismatched Worker incarnation preserve the blocked row without a lease. A later matching result can succeed.                                                                                                                                                                                     |
| Concurrency and boundaries   | Overlapping requests for one binding yield one effective claim. Pause attestation, commit the storage fence, then release attestation and verify no lease is written. Draining, missing or insufficiently identified bindings are refused, with no replacement allocation.                                             |
| Public API and authorization | Cover `204`, request shape, unknown or cross-tenant Session, below `OPERATOR`, and authorized but ineligible requests in the API contract tests. Run the route registry contract. Regenerate WebShell types to confirm the Public-only operation stays out of them, and record the capability in the CLI parity check. |
| Product acceptance           | Request the action against the original Session in the deployed host product and read back status. Record scripted provider results, live Worker, MySQL, and pre-production acceptance separately.                                                                                                                     |

## Independent review

The first review added Runtime admission, the shared Session-head check and the Workspace role check. It distinguished initial attestation from lease-backed snapshot recovery and moved the storage-fence check into the CAS. It also specified the HTTP wait, race scenarios and shared membership-close semantics. An admitted shared Worker check may finish because closing a single member does not retire the Workspace Worker. The second round confirmed the transaction fence and membership-close semantics and required `attestationGeneration == 0` to exclude bindings that previously held a lease. The deployment integration needs to verify its pre-production UI and provider startup-verdict fix in that environment.
