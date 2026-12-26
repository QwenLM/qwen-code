# Runtime Broker provider admission

[English](2026-12-26-managed-provider-admission.md) | [简体中文](2026-12-26-managed-provider-admission.zh-CN.md)

**S4 phase 1 proposal · 2026-12-26.** This standalone refinement of the [S0 multi-tenant security proposal](2026-12-26-managed-multi-tenant-security.md) specifies decisions, not deployed controls or certification. It adds no interface, configuration, schema or runtime behavior. Slice labels S0–S5 belong to this series, separate from the [2026-12-19 status slices](2026-12-19-managed-multi-tenant-status.md).

## What the existing contracts establish

Baseline `a44af87b62482`. The [Broker contract](../../packages/managed-agent-server/docs/runtime-broker.md) separates control-plane lifecycle, Broker bindings and Harness execution. The [service](../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeBrokerService.java) exposes placement and drain operations. The [provisioner contract](../../packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/RuntimeProvisioner.java) distinguishes resource identity, observation and disposal.

- Allocation retries for one request must converge on one live resource. `reserveResource` is a bounded pre-create check, not creation. The Broker independently validates startup identity. In-process `confirm` can accept a cached lease by default; `isUsable` is a local check.
- A new process cannot adopt persisted `READY` alone. Durable adoption requires physical observation by the original provisioner and transport identity verification by the Broker. Legacy bindings without durable identity fail with `runtime_reconciliation_required`.
- [RuntimeBindingRepository](../../packages/managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/runtimebroker/RuntimeBindingRepository.java) defines `authorizeDispatch`. Under the same parent lock and transaction, the binding must be `READY` without drain, the original Session `READY`, and the execution CAS must move `DISPATCHING` to `EXECUTING`. A coordinator claim alone grants nothing.
- `external-scratch` covers Session-exclusive workers without registered Workspaces. Its provider has no `release` route; Session closure does not prove worker termination. `external-workspace` is a distinct placement for registered external storage. Neither a backend name nor a valid worker identity establishes isolation.

## Proposed responsibility and evidence scope

S1 checks static prerequisites before serving traffic. An unset profile preserves existing behavior without a compliance claim; `trusted-local` assumes one trust domain. For `enterprise`, require process, file and credential isolation, network policy, resource limits, verifiable cleanup and audit, with a strong sandbox for mutually untrusted workloads. `untrusted-saas` additionally requires a strong sandbox for every execution. Unknown workload trust cannot justify weaker isolation. Unsupported shared profiles must not start.

Existing `qwen.managed-agent.runtime-broker.isolation-class` and `qwen.managed-agent.runtime-broker.bound-session-isolation-class` select worker-sharing topology, not admission. An S4 decision applies independently of either value: `session` does not substitute for provider evidence, and `workspace` sharing must be covered by evidence for its scope and satisfy the selected profile.

S2 supplies authenticated subjects and current authorization; S3 preserves Session ownership and writer generation. The deployment enforces isolation and supplies independently verifiable evidence. The Broker decides whether the selected placement may execute. Neither caller input, provider self-report, profile selection nor a successful Runtime handshake can substitute for that evidence.

1. **Before a resource exists**, match the approved policy and workload requirements to the actual provider identity, pool and covered deployment configuration. A provider kind alone cannot identify a pool. This decision permits only the covered allocation, not execution.
2. **Once placed**, the Broker must link that coverage to the observed physical resource and its current lease identity, tenant, Session, Workspace and Workspace generation where applicable, isolation scope, binding and binding generation. Check writer authority separately. These are decision inputs, not proposed token fields. Shared infrastructure evidence may cover multiple resources only within its stated scope; an admission result never transfers between Sessions or generations.
3. **At each use**, check current coverage, validity and withdrawal status. Re-evaluate after any input changes, including policy changes and lease rotation. A cached success, operation lease or worker lifetime cannot extend evidence validity. Missing, expired, withdrawn, unverifiable or mismatched evidence denies new work, even during a temporary outage. Retry only after fresh evaluation; never downgrade or silently change providers.

## Proposed lifecycle decisions

**A — Allocate.** For `warm`, `warmExternalWorkspace`, first use and retries, the embedding service resolves authorized placement. Before reservation or creation the Broker checks provider coverage. On denial, make no new provisioning call. After `ensureResource` or `provisionAttested`, verify actual scope and identity before publishing a usable binding or exposing workload data or credentials. If coverage fails mid-flight, withhold admission, retain the original identity for cleanup and never stop another claimant's resource. A retry retains the original request identity.

**B — Reuse and dispatch.** The Broker checks even a local cache hit. Continuing the same authorized Session does not require wiping its live state. Before reassignment, the provider must demonstrate removal of previous temporary state and credentials while preserving persistent Workspace data; the Broker requires independent verification or quarantines the resource. This does not authorize new sharing modes. Recheck for every new execution, including queued work, independently of the placement check. Keep the atomic dispatch fence. If validity is lost before transport handoff, do not send; distinguish a known non-send from an ambiguous send. If validity cannot be enforced through handoff, the shared profile remains blocked.

**C — Recover for execution.** Under the recovery claim, the original provisioner uses `reconcile` to observe the saved handle without replacement. The Broker checks identity, current authorization and evidence again before adoption for execution. An inconclusive observation allows another observation, not dispatch. A mismatch bars adoption; reprovisioning requires a separately authorized allocation. For an ambiguous execution, `reconcileExecution` queries only the original Runtime and settles `UNKNOWN` only on a terminal answer, never by replay.

**D — Stop and clean.** Admission expiry blocks new work, not authorized containment. The control plane requests drain; the Broker fences new dispatch and allows already authorized calls to settle. Only the authorized lifecycle owner may target the saved provider, resource and generation. No current execution grant is required for cleanup; ownership, claim and generation checks still apply. Drain-time replay of a saved seed must remain confined to stopping that placement, never admitting work.

- Normal drain: check `supportsDrainedStop(binding)` and require the matching `stopDrained` receipt for physical stop. Inventory, `release`, `forgetPlacement` and elapsed time are not receipts. Unsupported stop or uncertain identity leaves the resource fenced, not reusable or cleared for storage release.
- Lost binding: `recoverBinding(bindingId, expectedGeneration)` is observation and cleanup only, not product reauthorization or worker creation. After durable stop proof, `recoverResources` clears the original holders; its managed Workspace default refuses. Only successful cleanup permits `finishLostRecovery`. On failure retain the fence and evidence for scoped retry or operator action. Stop proof alone does not prove sanitization.

For A–D, record the decision, reason, policy and evidence references, correlation ID and available scope identifiers, including generation. Keep credentials, raw evidence and file contents out of audit records. Quarantine means no new use pending verification, not a new database state.

## Acceptance plan, not test results

S5 fixtures use two synthetic tenants, different roles within one tenant, a controlled clock and a recording provider and transport. For each case compare durable binding, Session and execution records before and after, call counts by target and generation, and redacted decision records. Run the following for both shared profiles:

- **A:** Valid scope and identity yield one usable resource across duplicate requests. Missing coverage yields zero creates. Expiry after creation or a different returned resource yields zero usable admissions and zero new dispatches. A lost claim never stops the winner.
- **B:** A valid continuation dispatches once. Change tenant, role authorization, Workspace generation, workload requirement or pool individually; also expire or withdraw evidence while queued and before handoff. Each denial sends zero new calls, including to fallback providers. A concurrent drain prevents new authorization. Unverified cleanup prevents reassignment; verified cleanup removes temporary markers and credentials but preserves a persistent Workspace marker.
- **C:** After restart, matching observation, identity, authority and evidence permit adoption without creation. Repeat with only `READY`, unknown observation, stale generation or expired evidence: zero new dispatches and zero replacement creates. An ambiguous prior call receives only status queries, never a second execution.
- **D:** Expire evidence on an active binding. With authorized stop and cleanup proof, verify zero new dispatches, prior results can settle and only the saved generation retires. Repeat with a missing receipt, failed holder cleanup and a newer generation: no false retirement, storage release or stop of the successor. Retry against the original target only.

## Release blockers

Deployment owners must decide who issues and renews evidence, what qualifies as a strong sandbox, and how validity, expiry and withdrawal are determined. No issuer, sandbox technology or lifetime is assumed. Until these decisions, end-to-end enforcement and real provider evidence for isolation and cleanup exist, do not enable shared profiles. Fixtures cannot certify infrastructure. Drain affected work before switching policy; rollback must not move live Sessions to weaker pools.
