# Shared SQL Hosted Harness Feature Contract Across Replicas

[English](2026-12-03-managed-harness-shared-contract.md) | [简体中文](2026-12-03-managed-harness-shared-contract.zh-CN.md)

Status: implemented on `feat/managed-harness-shared-contract` (after [#18948](https://github.com/QwenLM/qwen-code/pull/18948)), 2026-12-03. Tracks [#18945](https://github.com/QwenLM/qwen-code/issues/18945) item 7 (per-replica pull contract pinning) and removes the readiness deadlock blocking item 3 (separated multi-replica `server` and `harness` Deployments).

## 1. Problem and Current State

After [#18948](https://github.com/QwenLM/qwen-code/pull/18948) unifies Hosted Harness scheduling on pull mode, `HarnessPoolConnector` still stores the negotiated Harness feature contract (`features`, `titleProtocolVersion`, `lifecycleProtocolVersion`, `lifecycleV2Profiles`) only in process memory (`private volatile Contract contract`) and pins it write-once on the first poller or channel negotiation to reach that replica:

1. **Readiness deadlock on scale-out and replacement:** `awaitsContract()` returns `contract == null`, which drives the `harnessContract` health contributor. When `server` and `harness` run in separate Kubernetes Deployments behind a ClusterIP Service (`publishNotReadyAddresses: false`), a newly started `server` Pod is `NotReady`, receives no work-polls through the ClusterIP, and stays `NotReady` indefinitely.
2. **Cross-replica split brain during rolling Harness upgrades:** When `v1` (`C1`) and `v2` (`C2`) Harnesses overlap during a rollout, Replica A pins `C1` and rejects every `v2` poller and channel (`503 harness_pool_unavailable`), while Replica B pins `C2` and rejects every `v1` poller and channel.
3. **Permanent pinning after convergence:** Even after every `v1` Harness drains and exits, Replica A keeps `C1` pinned until the Java process restarts.

## 2. Goals and Non-Goals

### Goals

- Persist the active Hosted Harness feature contract in MySQL (`ma_harness_contract`), scoped by `capability_digest` and leased in database time (`ManagedSchemaTime.SQL_NOW`), so every control-plane replica observes the same contract.
- Allow newly started or restarted replicas to load the active contract from SQL immediately (at startup, on periodic maintenance sweeps, and on demand in `awaitsContract()`), clearing `harnessContract` readiness without waiting for a direct poll.
- Support zero-brownout forward-compatible Harness rolling upgrades (`v1` -> `v2` where `C2 ⊇ C1`): `v2` pollers immediately claim work and serve channels under `C1` without renewing `C1`'s lease, and automatically promote the cluster contract to `C2` once all `v1` pollers drain and `C1`'s 60-second lease expires.
- Preserve fail-closed safety: a weaker or incompatible poller that does not satisfy the active contract never degrades the cluster contract and receives no claims or reoffers.
- Support bounded rollback (`v2` -> `v1`) once `v2` pollers stop and the active lease lapses, without restarting Java replicas.
- Keep steady-state SQL overhead minimal through per-replica throttling.

### Non-Goals

- Changing Kubernetes Helm chart manifests or `publishNotReadyAddresses` on the internal Service (handled in the follow-up multi-replica Helm chart PR).
- Changing Hosted Harness CLI (`packages/cli`) work-poll protocol or endpoints.
- Adding V2+ Flyway migrations (the table is added in place to `V1__managed_schema.sql`).

## 3. Design Decisions

| Decision                                        | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                | Rationale                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Storage shape                                   | Single row per `capability_digest` in `ma_harness_contract` (`capability_digest`, `contract_hash`, `contract_json`, `lease_until`, `generation`, `gmt_create`, `gmt_modified`, surrogate `id`)                                                                                                                                                                                                                                                        | Avoids per-poller row churn and GC, isolates distinct capability digests, and limits steady-state DB traffic to throttled single-row PK reads and renewals.                                                                                                                                                  |
| Canonical hashing                               | Fixed-key JSON (`features`, `lifecycleProtocolVersion`, `lifecycleV2Profiles`, `titleProtocolVersion`) with lexicographically sorted sets, hashed via `DigestUtils.sha256Hex`                                                                                                                                                                                                                                                                         | Guarantees identical capability sets produce identical `contract_hash` across replicas regardless of input ordering.                                                                                                                                                                                         |
| Compatibility predicate                         | `HarnessContract.satisfies(required)`: `features.containsAll(required.features)`, `lifecycleV2Profiles.containsAll(required.lifecycleV2Profiles)`, and matching `titleProtocolVersion` / `lifecycleProtocolVersion` whenever required is non-zero                                                                                                                                                                                                     | Lets forward-compatible `v2` (`C2 ⊇ C1`) pollers serve immediately under `C1` during rollout overlap with zero brownout, while continuing to reject weaker or incompatible pollers.                                                                                                                          |
| Lease renewal and promotion                     | `contractLeaseMillis = max(60_000, writerLeaseDuration + 15_000)` (covering one full renewal throttle window beyond `writer-lease-duration`). Only exact `contract_hash` matches renew `lease_until`. Once `lease_until <= SQL_NOW`, the next valid poller atomically replaces the row and increments `generation`; cached holder channels re-validate `agrees(contract)` on use so promoted contracts cannot route to an incompatible cached channel | Every alive `v1` poller (including draining pollers with `freeSlots = 0`) keeps `C1` renewed past its writer lease even under the 15s renewal throttle; once `C1` expires, `v2` promotes cleanly to `C2` and both cache-hit and cache-miss replicas enforce the same fail-closed compatibility boundary.     |
| Deadlock-free SQL write path                    | Non-locking existence check; on cold start `INSERT IGNORE` (with `FOR SHARE` current read on duplicate-key loss in MySQL/MariaDB, plain read in H2); on steady-state renewal or expired promotion single-row `SELECT ... FOR UPDATE` on `capability_digest`                                                                                                                                                                                           | Eliminates InnoDB gap-lock deadlocks on empty-table cold start and secondary-unique-index S-to-X lock-upgrade deadlocks across concurrent cold-start losers, while avoiding `AUTO_INCREMENT` churn during steady-state renewals.                                                                             |
| Transient all-poller outage vs. 0->1 cold start | Empty table returns `null` (`awaitsContract() == true`); an expired row still returns the last-known contract (`live = false`) so `awaitsContract()` stays `false`                                                                                                                                                                                                                                                                                    | Preserves the P5 guarantee on a fresh catalog (in Kubernetes, PR A3 sets `publishNotReadyAddresses: true` on the internal Service so the first poll reaches a booting Pod), while preventing a transient Harness restart from flapping all Java Pods to `NotReady` and re-deadlocking the ClusterIP Service. |
| Per-replica throttling                          | Renew matching contract at most every `15_000 ms`, probe mismatch promotion at most every `5_000 ms`, sync on startup and every `5_000 ms` maintenance pass, on-demand sync throttled to `1_000 ms` in `awaitsContract()` when `contract == null`, and one unthrottled sync on channel mismatch before throwing `503 harness_pool_unavailable`                                                                                                        | Keeps DB load near zero while ensuring prompt readiness and rollout convergence across replicas.                                                                                                                                                                                                             |

## 4. Downstream Consumers and Boundaries

- `HarnessPlacementStore` (`contracts`): defines `HarnessContract` (with `satisfies`), `SharedContract`, `findContract(String capabilityDigest)`, and `observeContract(String capabilityDigest, HarnessContract offered, long leaseMillis)`.
- `ManagedSchemaContract` (`contracts`), `V1__managed_schema.sql` (`persistence`), `ManagedSchemaTest`, and `ManagedSchemaTimeContractTest`: register `ma_harness_contract` and its business key / unsigned-ms timestamp columns.
- `JdbcHarnessPlacementStore` (`persistence`): implements `findContract` and `observeContract` using `ManagedSchemaTime.SQL_NOW`, canonical JSON serialization, `DigestUtils.sha256Hex`, `INSERT IGNORE` + `FOR SHARE` on cold-start conflict, and single-row `SELECT ... FOR UPDATE` for steady-state renewals and promotions.
- `HarnessPoolConnector` (`adapters`): synchronizes local `contract` from `HarnessPlacementStore` at startup, during maintenance, on demand in `awaitsContract()` / `channel()`, and on throttled `recordHolderPoller()` calls; switches `agrees()` and `holderPoller()` from `.equals()` to `.satisfies()`. Transient DB failures retain the last valid in-memory contract instead of clearing it.
- `HarnessConfiguration`, `HarnessWorkPoll`, `HarnessCoordinator`, `application.yml`, and `packages/cli`: unchanged.

## 5. Validation Plan

- **Schema gates (`ManagedSchemaTest`, `ManagedSchemaTimeContractTest`, `ManagedSchemaCatalogTest`):** verify `ma_harness_contract` DDL, unique business key, unsigned millisecond timestamp columns, and table catalog membership.
- **Store unit and MySQL 8.4 integration tests (`HarnessPlacementStoreTest`, `HarnessPlacementMySqlIT`):**
  - Empty catalog returns `null` from `findContract`.
  - Concurrent `observeContract` cold-start threads settle cleanly on one row (`generation = 1`) with no deadlock.
  - Exact-hash poll renews `lease_until` monotonically without bumping `generation`; differing-hash poll while live neither overwrites the row nor extends `lease_until`.
  - Expired row (`lease_until <= SQL_NOW`) stays readable via `findContract` (`live = false`), renews in place for the same hash (preserving `generation`), and promotes atomically (`generation + 1`) on a new hash.
  - Distinct `capability_digest` scopes remain isolated.
- **Multi-replica connector tests (`HarnessPoolConnectorTest`):**
  - Peer replica receiving zero direct polls reads the contract written by the polling replica and reports `awaitsContract() == false` with matching `supports*()`.
  - Forward rolling upgrade (`C2 ⊃ C1`): `v2` pollers claim, reoffer, and open channels under `C1` while `C1` is live while both replicas advertise `C1`; once `C1` expires, `v2` promotes to `C2` (`generation = 2`) and both replicas converge to `C2`.
  - Weaker poller (`C0` missing `model-selection/1`): refused (`acceptsWorkPullClaims == false`, `acceptsWorkPullReoffers == false`, channel throws `503`), `supportsModelSelection()` stays `true`.
  - Rollback (`C2` -> `C1`): `v1` refused while `C2` is live, then promotes cleanly (`generation = 3`) once `C2` expires, and both replicas converge to `C1`.
  - Transient all-poller outage: `awaitsContract()` stays `false` when the stored row expires.
- **Architecture and static gates:** `ClassSizeRatchetTest`, `ModuleArchitectureTest`, Checkstyle, and SpotBugs across all Maven modules.

## 6. Acceptance Criteria

- Two or more `HarnessPoolConnector` replicas sharing one database converge to the same `HarnessContract` even when only one replica receives work-polls.
- A forward-compatible Harness upgrade (`C2 ⊇ C1`) incurs zero claim brownout during rollout overlap and promotes cluster-wide to `C2` automatically after `C1`'s lease expires.
- A weaker or incompatible poller never degrades the active contract and receives zero claims or reoffers.
- All schema, unit, architecture, Checkstyle, and SpotBugs checks pass locally (with `HarnessPlacementMySqlIT` verified on MySQL 8.4 in CI).
