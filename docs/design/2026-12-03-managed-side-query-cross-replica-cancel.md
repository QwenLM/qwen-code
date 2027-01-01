# Cross-Replica Side-Query Cancellation

[English](2026-12-03-managed-side-query-cross-replica-cancel.md) | [简体中文](2026-12-03-managed-side-query-cross-replica-cancel.zh-CN.md)

Status: Implemented (2026-12-03)
Related issue: [#18945](https://github.com/QwenLM/qwen-code/issues/18945)

## 1. Problem

`ManagedSideQueryService` tracks dispatched side queries (`btw` and `recap`) in a process-local `executions` map holding each query's `SideQueryTarget` and `Claim`. When a client cancels a side query on a different control-plane replica from the one that dispatched it—or after the dispatching replica restarts—SQL immediately fences the row to `state = 'cancelled'`, so subsequent Harness callbacks fail and no further results are accepted. However, `executions.get(queryId)` is `null` on the receiving replica, so no `POST /side-queries/{queryId}/cancel` is sent to the Hosted Harness immediately. The Harness keeps running its model call until either the original dispatching replica's 1-second `reconcile()` tick notices the terminal state (if that replica is still alive) or the Harness hits its next Session Store write or deadline.

## 2. Goals and Non-Goals

### Goals

- Immediately forward `POST /side-queries/{queryId}/cancel` to the live Hosted Harness holding the Session when a cancel request lands on any control-plane replica, with zero SQL schema changes.
- Preserve SQL fencing as the authoritative cancellation boundary: a failure to reconstruct the claim or reach the Harness must never fail an already-committed `cancel()` request.
- Never acquire a new placement, wait for a poller, or route a cancellation to a different Harness process if the Session has moved or lapsed.
- Keep single-instance unbound development deployments safe and unchanged.

### Non-Goals

- Moving the dispatching replica's `reconcile()` status-probe ownership or `SideQueryTarget` lifecycle into SQL.
- Adding new SQL tables or columns (`ma_side_query` already stores `claim_instance_id`, `claim_boot_id`, `claim_generation`, and `claim_token_hash`, and `releaseInput()` preserves them).
- Supporting cross-replica claim reconstruction when `session-store.binding-key` is unset (unbound single-instance mode uses random claim tokens; multi-replica deployments already require a shared binding key).

## 3. Design

### 3.1 Deterministic Claim Reconstruction (`ManagedSideQueries.claimOf`)

When `session-store.binding-key` is configured (`WriterCredentialPolicy.isBound()`), `WriterCredentialPolicy.sideQueryClaim(tenantId, queryId, instanceId, bootId, generation)` deterministically derives the claim token via HMAC-SHA256. `ma_side_query` already persists `(claim_instance_id, claim_boot_id, claim_generation, claim_token_hash)` and leaves them intact when `cancel()` transitions the row to `state = 'cancelled'` and calls `releaseInput()`.

`ManagedSideQueries` adds `default Claim claimOf(String tenant, String session, String queryId)` (defaulting to `null` so existing test doubles stay unaffected). `ManagedSideQueryStore` delegates claim issuance, reconstruction, and verification to package-private `SideQueryClaims`:

1. If `!credentials.isBound()`, return `null` immediately without querying SQL.
2. Read `(claim_instance_id, claim_boot_id, claim_generation, claim_token_hash)` from `ma_side_query` scoped by `(tenant_id, session_id, query_id)`.
3. If the row is missing or any claim field is null / `generation <= 0`, return `null`.
4. Re-derive `token = credentials.sideQueryClaim(tenant, queryId, instanceId, bootId, generation)` and verify `ManagedSchemaKeys.key(token)` equals the stored `claim_token_hash`. If they match, return `new Claim(instanceId, bootId, generation, token)`; otherwise return `null` (defending against binding-key rotation or mismatched records).

### 3.2 Targeted Best-Effort Harness Cancellation (`HarnessConnector.cancelSideQuery`)

`HarnessConnector` adds:

```java
default void cancelSideQuery(String tenantId, String sessionId, String queryId,
        String instanceId, String bootId, Map<String, Object> claim) {
}
```

- `SdkHarnessBoundary` forwards `cancelSideQuery(...)` through its SDK exception translation boundary.
- `HarnessPoolConnector` checks `!closed && supportsSideQueries()`, looks up the current placement via `placements.holder(tenant, session)` (enforcing tenant scope, pull-held state, non-`RELEASED` placement, and live writer/holder status), verifies `Objects.equals(instanceId, placement.instanceId()) && Objects.equals(bootId, placement.bootId())`, and sends the cancellation over the existing `HarnessRequestChannel` for that exact holder without acquiring or waiting for a new placement. `HolderRequestCredentials` already strips `claim.token` when enqueueing `POST /side-queries/{queryId}/cancel` into `ma_harness_request` and restores it via `policy.sideQueryClaim(...)` upon delivery to the polling Harness.
- `QwenHostedHarnessConnector` checks `supportsSideQueries()`, confirms the connected Harness's `(instanceId, bootId)` matches the claim target (using the same `instanceId == null ? bootId : instanceId` rule as `prepareSideQuery`), and invokes `selected.cancelSideQuery(queryId, claim)`.

### 3.3 Async Cross-Replica Dispatch (`ManagedSideQueryService.cancel`)

In `ManagedSideQueryService.cancel(tenant, actor, session, query)`:

1. Commit cancellation first via `Query cancelled = queries.cancel(tenant, actor, session, query)`.
2. If a local `Execution` exists in `executions`, keep the existing asynchronous `abort(execution)` behavior.
3. Otherwise, if `"cancelled".equals(cancelled.status())`, asynchronously dispatch `abortRemote(tenant, session, query)` on `managedAgentExecutor` (with inline fallback on `RejectedExecutionException`).
4. Inside `abortRemote`, call `queries.claimOf(tenant, session, query)` and, when non-null, call `harness.cancelSideQuery(...)`. Any `RuntimeException` from claim lookup or transport is swallowed so the already-committed HTTP cancel never fails.

Already-completed, failed, or interrupted queries return their existing terminal status without invoking `claimOf` or touching the Harness.

## 4. Risks and Mitigations

- **Cold holder channel on the cancelling replica:** If the cancelling replica has not yet received a poll from `(instanceId, bootId)`, `HarnessPoolConnector.channel(placement)` negotiates `/capabilities` through `ma_harness_request` before enqueuing `/side-queries/{queryId}/cancel`. Because `abortRemote` runs asynchronously on the virtual-thread executor, the HTTP cancel response returns immediately without waiting for the round-trip.
- **Session moved or holder died mid-query:** `HarnessPoolConnector.cancelSideQuery` verifies the Session is still live and pull-held by the exact `(instanceId, bootId)` before sending anything, avoiding spurious traffic or 30-second timeouts against dead pollers; SQL fencing remains authoritative.
- **Unbound mode / key mismatch:** `SideQueryClaims.reconstruct` returns `null` when unbound or when the re-derived token's hash does not match `claim_token_hash`, preventing invalid claims from ever being sent.

## 5. Validation Plan

- `ManagedSideQueryStoreTest`: verify `claimOf` reconstructs the exact deterministic claim when bound (including after `cancel()`), and returns `null` before claim, when unbound, when the binding key mismatches, or when the row does not exist.
- `ManagedSideQueryServiceTest`: verify cross-replica cancel (no local `Execution`) dispatches `harness.cancelSideQuery(...)` for `"cancelled"` queries, skips for `"completed"` queries or `null` claims, falls back inline on `RejectedExecutionException`, and does not fail the returned `Query` on claim-lookup or transport errors.
- `HarnessPoolConnectorTest`: verify `cancelSideQuery` routes through the live pull holder matching `(tenant, session, instanceId, bootId)` and safely no-ops when the holder changed, lapsed, or lacks `side-query/1`.
- `ClassSizeRatchetTest`, Checkstyle, and SpotBugs across the `packages/managed-agent-server` Maven reactor.
