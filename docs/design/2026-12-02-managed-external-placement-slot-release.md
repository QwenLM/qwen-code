# Managed External Runtime: Release Placement Slots on Binding Retirement

[English](2026-12-02-managed-external-placement-slot-release.md) | [简体中文](2026-12-02-managed-external-placement-slot-release.zh-CN.md)

Status: implemented (H2 unit/contract checks, Checkstyle, and SpotBugs verified locally; MySQL 8.4 integration gate pending CI), 2026-12-02. Addresses item 5 of the multi-replica external Runtime tracking issue (#18945).

## 1. Problem and current state

`ExternalRuntimeProvisioner` (and its subclass `ExternalWorkspaceProvisioner`) retains every admitted external placement in two process-local maps (`placements` keyed by `RuntimeProvisionSeed` and `placementsByLease` keyed by `(runtimeInstanceId, leaseId, epoch, token)`), bounded at `MAX_PLACEMENTS = 1024`.

Today, retained entries are only removed on a conflict or permanent provisioning/reconciliation failure (`forgetPlacement`). Routine release (`release(request, lease)`) is deliberately a no-op because `RuntimeBindingProvisioning` also calls it when a CAS loser or failed attestation discards a lease that a winning operation may still own. As a result:

1. **Same-replica retirement leaks slots.** When `RuntimeDrainCoordinator`, `RuntimeProvisionLostRecovery`, or `RuntimeBindingProvisioning.recoverBinding` commits or observes a binding in `State.RELEASED`, it calls `RuntimeBindingRegistry.forgetBinding(...)` to remove the live binding entry, and `ExternalWorkspaceProvisioner.stopDrained(...)` stops the worker and returns a `RuntimeDrainReceipt`, yet neither clears the entry from `ExternalRuntimeProvisioner.placements`.
2. **Cross-replica and out-of-band retirement leaks slots.** In a multi-replica deployment sharing one SQL catalog, replica A retains a placement whenever it provisions or cold-adopts a binding through `reconcile`. When replica B drains or recovers that binding to `RELEASED`, or when `ExternalWorkspaceRetirementService` / `ExternalRuntimeBindingSettlement` retires it in SQL, or when `JdbcRuntimeRetention` later deletes a terminal row, replica A receives no local callback and holds the retired slot forever.
3. **Capacity exhaustion blocks new Sessions until restart.** Once a Broker process has seen 1,024 distinct external seeds over its lifetime, every subsequent `reserveResource`, `ensureResource`, or `reconcile` for a fresh seed fails with retryable `503 runtime_external_capacity` until the process restarts.

## 2. Goals and non-goals

### Goals

- Release a retained placement slot in `ExternalRuntimeProvisioner` as soon as its binding durably reaches a terminal state (`RELEASED` or `FAILED`) or its worker confirms a drained stop (`stopDrained`) on the local replica.
- Reclaim placement slots whose bindings were retired, failed, superseded, or purged on another replica (or directly in SQL) before rejecting a fresh seed with `503 runtime_external_capacity`.
- Preserve every existing safety invariant around CAS-loser `release(request, lease)`, active lease usability (`isUsable` / `confirm`), fail-closed DB error handling, and virtual-thread non-pinning.

### Non-goals

- **Lifting the 1,024 simultaneously-active placement ceiling per replica.** `RuntimeBindingRegistry.requireUsableLease`, `RuntimeExecutionDispatcher`, `RuntimeExecutionReconciler`, and `RuntimeBindingProvisioning` treat `!provisioner.isUsable(lease)` as worker loss and transition `READY -> LOST` in SQL. Evicting an active binding from `placements` while the local Broker still holds its lease would falsely mark a healthy binding `LOST`. Allowing more than 1,024 concurrently active external bindings per replica requires decoupling `isUsable` from the bounded placement cache and is out of scope here.
- **Stopping remote workers on `release(request, lease)` or adding a provider `release` HTTP route.** `release(request, lease)` remains a no-op on `ExternalRuntimeProvisioner`.
- **Database schema changes, background sweeping threads, or new configuration properties.**

## 3. Proposed solution

The solution combines two minimal, complementary mechanisms without altering the schema or adding background threads.

### 3.1 Immediate local slot release on terminal binding retirement

1. **Contract hook on `RuntimeProvisioner` (`contracts`):**
   Add a default no-op method:
   ```java
   /** Releases process-local placement state for a durably terminal binding; never stops a worker. */
   public default void forgetPlacement(RuntimeBindingRecord binding) {
   }
   ```
   - `ExternalRuntimeProvisioner.forgetPlacement(RuntimeBindingRecord)` is fail-closed: it ignores `null`, active bindings (`binding.isActive()`), bindings without a `provisionSeed`, or mismatched `provisionerKind`. For terminal bindings (`RELEASED` or `FAILED`), it acquires the `placements` monitor and removes the seed from `placements` and `placementsByLease` when the stored entry's request matches `binding.getRequest()`. It never makes network or provider calls.
   - `WorkspaceRuntimeProvisioner` forwards `forgetPlacement(binding)` to its delegate.
   - `RoutingRuntimeProvisioner` forwards `forgetPlacement(binding)` for terminal bindings of a supported kind, and removes `binding.getLease()` from its `issued` map (invoking `leaseReleaser`) when the delegate no longer reports the lease usable.
2. **Broker-side invocation (`runtime-broker`):**
   - `RuntimeBindingRegistry.forgetBinding(RuntimeBindingRecord binding)` removes `binding.getBindingId()` from `liveBindings` and, when `!binding.isActive()`, calls `provisioner.forgetPlacement(binding)`.
   - All terminal binding sites pass the terminal `RuntimeBindingRecord`:
     - `RuntimeDrainCoordinator.claimAndDrainBinding` immediately after the CAS to `State.RELEASED` succeeds, plus the already-`RELEASED` fast paths (`drainResourceBindings`, `retireStorageBinding`, `drainBinding`).
     - `RuntimeProvisionLostRecovery.reclaimLostBindingNow` when `recovered.getState() == State.RELEASED`.
     - `RuntimeBindingProvisioning.recoverBinding` when `recovered.getState() == State.RELEASED`.
     - `RuntimeBindingRegistry.requireReadySessionRecord` when the re-read parent binding is no longer active (`!parent.isActive()`).
3. **Drained stop confirmation (`runtime-external`):**
   - In `ExternalWorkspaceProvisioner.stopDrained(RuntimeBindingRecord)`, once the attested worker returns `drained` and the `RuntimeDrainReceipt` is constructed, release the local placement entry for `(binding.getRequest(), binding.getProvisionSeed())`. Retries of `stopDrained` validate against `validatedSavedBoot(binding)` directly and do not depend on `placements` still holding the entry.

### 3.2 Cross-replica and out-of-band SQL reclamation on capacity pressure

1. **Batched active-binding query on `RuntimeBindingRepository` (`contracts` & `persistence`):**
   Add a default method on `RuntimeBindingRepository`:
   ```java
   public default Map<String, String> findActiveProvisionRequests(Collection<String> bindingIds)
   ```
   returning active `bindingId -> provisionRequestId` pairs (rows whose state is neither `RELEASED` nor `FAILED` and whose `provision_request_id` is non-null).
   - The default implementation falls back to `findById` per ID so existing test doubles continue to work without modification.
   - `JdbcRuntimeBindingRepository` overrides it via a chunked (100 IDs per statement) read-only helper in `JdbcRepositorySupport` using `SELECT binding_id, provision_request_id FROM ma_runtime_binding WHERE binding_id IN (?, ...) AND binding_state NOT IN ('RELEASED', 'FAILED') AND provision_request_id IS NOT NULL`. This uses the unique `binding_id` index (`uk_ma_runtime_binding_business_key`), takes no row locks, and performs no ciphertext decryption.
2. **Optional repository wiring (`runtime-external`):**
   - Add overloaded constructors on `ExternalRuntimeProvisioner` and `ExternalWorkspaceProvisioner` accepting an optional nullable `RuntimeBindingRepository bindings` (all existing constructors delegate with `null`).
   - `ExternalRuntimeProviderFactory.create(...)` supplies `dependencies.bindings()` when available (falling back to `null` when a test supplies `RuntimeProviderDependencies.NONE` or a stub without a binding repository).
3. **Single-flight reclaim in `ExternalRuntimeProvisioner.admitPlacement(...)`:**
   - The normal fast path (`placements.size() < MAX_PLACEMENTS`, already-admitted seed, or conflict) does zero database work.
   - Only when a fresh seed hits `placements.size() >= MAX_PLACEMENTS` and `bindings != null`, `admitPlacement` releases the `placements` monitor and calls `reclaimRetiredPlacements(seenEpoch)`.
   - `reclaimRetiredPlacements` uses a `ReentrantLock` (`reclaimLock`) and a monotonic `reclaimEpoch` counter so concurrent callers hitting capacity together coalesce into one sweep, while any caller arriving after a sweep finishes runs a fresh sweep with no stale cooldown window.
   - Outside `synchronized (placements)`, the sweep snapshots the retained placements, validates their `bindingId` (`seed.getProvisionalRuntimeId()`), and queries `bindings.findActiveProvisionRequests(bindingIds)`.
   - Any `RuntimeException` from the repository aborts the sweep conservatively without evicting any placement.
   - Otherwise, re-acquiring `synchronized (placements)`, every snapshotted placement whose `(bindingId, provisionRequestId)` is absent from the active map is removed from `placements` and `placementsByLease` (provided the entry still belongs to the same `seed` and `request`).
   - `admitPlacement` then re-acquires `synchronized (placements)`, re-checks shutdown, seed reuse, ownership conflict, and capacity, and admits the new seed if space was freed or throws retryable `503 runtime_external_capacity` if all 1,024 retained seeds are still active.

## 4. Design decisions and rationale

- **Why not evict in `release(request, lease)`?**
  `release(request, lease)` is invoked when a CAS fails or attestation errors out while a concurrent winner may own the exact same lease. Keeping `release(request, lease)` as a no-op preserves the invariant verified by `ExternalRuntimeProvisionerTest.restoresOriginalHandleWithoutProvisioningOrStoppingWorker`.
- **Why not evict active placements with LRU?**
  Every Broker call path treats `!provisioner.isUsable(lease)` as a dead worker and transitions `READY -> LOST` in SQL. Evicting an active placement would corrupt healthy bindings across replicas. Only durably terminal (`RELEASED` / `FAILED`), superseded, or retention-purged bindings are safe to forget.
- **Why single-flight on-demand reclamation instead of a scheduled background thread?**
  On-demand reclamation introduces zero background threads, zero idle DB traffic, deterministic instant reclamation in tests and production, and at most 11 tiny indexed PK queries (`ceil(1024 / 100)`) per full sweep—only when capacity is actually reached—while `reclaimLock` + `reclaimEpoch` prevents thundering herds when capacity is genuinely full.
- **Why match both `binding_id` and `provision_request_id`?**
  In `JdbcRuntimeBindingRepository.findOrCreate`, every durable binding mints `RuntimeProvisionSeed.create(bindingId, generation)` where `provisionalRuntimeId == bindingId` and `provisionRequestId == bindingId + ":" + generation`. Matching both guarantees a placement is only kept when the exact persisted generation is still active.

## 5. Constraints, failure semantics, and risks

- **Virtual-thread safety (JDK 21):** All JDBC calls in `reclaimRetiredPlacements` run outside `synchronized (placements)` and under `ReentrantLock`, never pinning virtual-thread carriers and never blocking `isUsable(lease)` lookups.
- **Transient database errors:** If `findActiveProvisionRequests` throws, no entries are removed and the caller sees the existing retryable `503 runtime_external_capacity`.
- **Unpersisted synthetic seeds in direct unit tests:** Existing tests construct `ExternalRuntimeProvisioner` without a `RuntimeBindingRepository` (`bindings == null`), so their behavior is unchanged. When a `RuntimeBindingRepository` is supplied, every valid Broker placement is persisted by `findOrCreate` before `reserveResource` / `ensureResource` / `reconcile`; any retained seed whose binding row was purged by `JdbcRuntimeRetention` is correctly absent from the active map and reclaimed.
- **Class-size ratchet:** The batch SQL helper lives in `JdbcRepositorySupport` so `JdbcRuntimeBindingRepository` stays well below its 1,973-line ceiling, and `RuntimeBrokerService` is left untouched (or kept within its 1,909-line ceiling).
- **Remaining boundary:** A single Broker replica still cannot hold more than 1,024 _simultaneously active_ retained placements; scaling beyond 1,024 concurrent active bindings per replica requires decoupling `isUsable` from the local placement map in a future change.

## 6. Validation plan and acceptance criteria

### Validation plan

- **Unit & H2 tests:**
  - `ExternalRuntimeProvisionerTest`:
    - `forgetPlacement` frees slots for `RELEASED`/`FAILED` bindings while refusing active (`PROVISIONING`/`READY`/`DRAINING`/`LOST`/`RECOVERY_BLOCKED`/`OPERATOR_RECOVERY`) bindings and preserving `release(request, lease)` no-op semantics.
    - Full-capacity (1,024) admission reclaims retired/failed/purged bindings via `RuntimeBindingRepository` on `reserveResource`, `ensureResource`, and `reconcile`, and still returns `503 runtime_external_capacity` when all 1,024 bindings remain active.
    - Repository errors during reclaim fail closed without evicting active placements.
  - `ExternalWorkspaceProvisionerTest`:
    - `stopDrained` releases the local placement slot upon returning a valid `RuntimeDrainReceipt` and allows immediate reuse at capacity.
  - Multi-replica H2 test (two `RuntimeBrokerService` / `ExternalRuntimeProvisioner` instances sharing one `JdbcRuntimeBindingRepository`):
    - Replica A fills capacity through provisioning/adoption; replica B drains or retires a binding to `RELEASED` (and an out-of-band SQL retirement transitions another to `RELEASED`); replica A immediately reclaims those slots and admits fresh bindings without restarting.
  - `JdbcRepositoryContract` (`JdbcRepositoryTest` on H2, `JdbcRuntimeBrokerMySqlIT` / `ManagedAgentMySqlIT` on MySQL 8.4) and `JdbcRepositorySupportTest`:
    - Verify `findActiveProvisionRequests` across active states, `RELEASED`, `FAILED`, missing IDs, and >100-ID chunking.
  - `RoutingRuntimeProvisionerTest`, `WorkspaceRuntimeTest`, `RuntimeExternalWorkspaceDrainTest`, `ExternalWorkspaceFactoryTest`, `ClassSizeRatchetTest`, `ModuleArchitectureTest`.
- **Static checks:** `checkstyle:check` and `spotbugs:check` across affected modules.
- **MySQL 8.4 integration:** `JdbcRuntimeBrokerMySqlIT` covers `JdbcRuntimeBindingRepository` on MySQL 8.4 (run locally if MySQL 8.4 is available within budget; otherwise explicitly handed to CI).

### Acceptance criteria

- A binding released or retired locally frees its `ExternalRuntimeProvisioner` placement slot immediately without calling the external provider or breaking `release(request, lease)` CAS-loser safety.
- A binding retired on another replica, via `ExternalWorkspaceRetirementService` / SQL settlement, or purged by retention is reclaimed automatically when capacity is reached, without evicting any active binding.
- `packages/managed-agent-server/docs/runtime-broker.md` accurately documents the updated placement-slot retention behavior.
- All targeted unit/H2 tests, `ClassSizeRatchetTest`, `ModuleArchitectureTest`, Checkstyle, and SpotBugs pass cleanly.
