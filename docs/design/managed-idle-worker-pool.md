# S5.6: Bounding idle Managed physical workers

[English](managed-idle-worker-pool.md) | [简体中文](managed-idle-worker-pool.zh-CN.md)

**Local implementation, not released.** Keep the [physical pool](2026-12-27-managed-physical-worker-pool.md) and its explicit trim and detached retirement paths. The optional limit addresses excess empty processes after ordinary teardown.

## Evidence and limits

Historical observation supplied for `607147cd423e`: two workspaces shared one physical process. After the last normal unregister without trim it was still alive at 65 s. With explicit trim, exit took about 20 ms; after takeover with `closeIfEmpty`, about 16 ms. These are separate observations, not a TTL, a leak diagnosis, exit deadlines or evidence of RSS savings.

`LocalRuntimeProviderFactory`, `LocalPhysicalWorkerPool` and `LocalProcessRuntimeProvisioner` were unchanged through `fc03a26a9818` and the implementation base `b7e4cd3749e4`. The historical timing experiment was not repeated.

Local comparison: a temporary JDK 21 fixture used the durable provisioner and the actual `runManagedRuntimeAttestationWorker` entry transpiled from this checkout, not the packaged CLI. Under exclusive `flock` and loopback isolation, two tenants occupied 17 slots on two processes. One second after sequential normal drains, summed worker PSS (`smaps_rollup`) and the next `ensureResource` + `provision` latency were:

- Unset: 2 retained, 138248 KiB, reused PID, 11.93 ms.
- `0`: 0 retained, 0 KiB, new PID, 844.94 ms.
- `1`: 1 retained, 70437 KiB, reused PID, 14.59 ms.

All children exited after close. One sample per policy, no tool workload; this is neither total server memory nor a latency guarantee.

## Baseline behavior

- Under `qwen.managed-agent.runtime-broker`, `application.yml` defaults `durable-local-process` to `true` and `physical-worker-pool-enabled` to `false`; `application-managed-local.yml` enables both by default. `LocalRuntimeProviderFactory` wires `local-warm-pool-size` (default `0`) only for non-durable prewarming. Neither warm-worker expiry nor reader thread keepalive limits empty shared processes. No physical idle count or TTL setting was found.
- `LocalPhysicalWorkerPool.reserve` records a seed placement and increments `reservedSlots` under the pool lock before registration I/O. The 16-slot ceiling limits sharing, not process count. Normal confirmed unregister calls `forget`; only a matching removal decrements the count. Zero usually remains reusable; refusal, pool shutdown and explicit trim have separate cleanup paths. `trimIdleWorker` checks endpoint and zero reservations, removes under lock and requests `destroy()`; it does not wait for exit.
- `LocalProcessRuntimeProvisioner.release` stops an ephemeral lease but is a no-op for durable leases. In durable `stopDrained`, a live pool match uses PID, start identity and endpoint. It unregisters just the slot, removes ownership, saves `RETIRED` and returns a drain receipt, not proof of process exit. Durable shutdown leaves reserved workers for recovery. For a detached pooled registration, `retireDetached` uses recovery keys; the [worker](../../packages/serve/src/managed-runtime-pool-worker.ts) honors `closeIfEmpty` only with no live, closing or registering slots.
- `RuntimeHarnessLifecycle.releaseIdleBinding` checks tenant, generation, eligible `READY` binding, idle state and registered PID. `RuntimeDrainCoordinator` uses `beginIdleDrain` to recheck admission and calls trim only for `idleOnly` after the `RELEASED` CAS and cache removal, via the original provider and lease endpoint. Normal close does not request that trim. Once released, the binding is no longer an idle `READY` target. Routine turn completion is not a drain.

## Local count policy

At `b7e4cd3749e4`, use the existing YAML map `qwen.managed-agent.runtime-broker.provider-options`: `physical-worker-pool-max-idle: '1'`. `LocalRuntimeProviderFactory` validates this optional nonnegative decimal integer `N` only when physical pooling is enabled, before opening local state, and passes it through `LocalProcessRuntimeProvisioner` to `LocalPhysicalWorkerPool`. Update the generated configuration reference, not the settings interface. Absent means current behavior in both profiles; reject negative values when enabled and ignore the option when pooling is disabled. `0` retains no eligible empty workers; `1` allows one for reuse, without prewarming or replenishment. Count each physical incarnation once across all tenants, not per binding, workspace, session or lease. Leave pool enablement, request exclusions and non-pooled providers unchanged. Explicit trim remains available for a confirmed empty worker; in durable mode it matches the saved process identity rather than endpoint alone, and does not retire an unconfirmed worker.

1. **Establish emptiness.** Only consider a live, locally spawned and attested `ActiveWorker` still in this open pool, with zero reservations, no placement or in-flight work and no unresolved ownership. No turns, zero CPU, an empty broker map after restart or `remainingContexts` alone cannot prove this. The baseline `confirmUnregister` only checked the count range. A contradictory reply or ambiguous registration, close or rollback must exclude the worker until reconciled; never drop a reservation on timeout to meet the limit.
2. **Commit before eviction.** With the cap enabled, keep a durable placement reserved from the start of registration through the successful `RETIRED` save, then finalize `forget` once for that seed and worker. A placement-save failure retains the reservation for retry or drain; retries persist the placement again before registering. Without the limit it still releases before the save. On write failure preserve the original retry target, including when a sibling finishes first. Do not move store I/O under the pool lock. For ephemeral workers use confirmed unregister. Include proven empty rollback and unused spawn publication; do not treat every `forget` as confirmation. Leave drain receipts, binding CAS and explicit trim ordering intact.
3. **Bound on transition.** At each eligible transition to zero, under the same lock as `reserve`, count eligible workers in the existing queue, stopping at `N + 1`. If over budget remove the newly empty object immediately, reusing the locked check-and-remove logic of trim. No idle list, clock, scheduled thread, extra RPC or hot-path SQL. This scans at most the pool on teardown, not on every turn. Starting empty, each transition adds at most one; concurrent completions serialize.
4. **Resolve races by removal.** If reservation wins, the nonzero count vetoes removal. If removal wins, allocation must reuse another worker or spawn. Only the successful remover signals the captured `Process` outside the lock; never look it up again by PID or endpoint. Explicit trim and shutdown must not select it again. Never republish on signal failure or convert a committed slot retirement into a failed drain.

## Ownership and non-guarantees

During shutdown, a durable reservation protects the worker throughout the first placement write and every retry. Shutdown discards reservations whose write has already failed. A retry takes its reservation out of that set under the pool lock before starting I/O.

If the last unregister succeeds and the `RETIRED` rename becomes visible before directory sync fails, a new provider may find the original process still running. On a drain retry with verified process identity and recovery keys, it repeats the authenticated unregister with `closeIfEmpty`. The worker checks for siblings. This extra request is best effort and cannot invalidate a committed retirement.

The budget is volatile, not a new ownership source. Never import detached, foreign or unverifiable processes into the count or kill them by PID. Preserve recovery, key rotation and unconfirmed-stop errors. No changes to `LocalRuntimeStore` format, SQL schema, tokens, protocol, tenant authorization or workspace isolation. A tenant can release only its own eligible binding; any sibling reservation protects the process. No tenant-visible process inventory or cross-tenant eviction control.

The bound applies to **eligible retained workers**, not all live PIDs, pending exits, active capacity, orphan cleanup, memory or time to exit. An allowed spare may remain indefinitely. A small limit can increase cold starts. No new sweeper, forced termination or automatic release of quiet bindings.

## Acceptance plan and open questions

Existing `LocalPhysicalWorkerPoolTest` covers sharing, expansion at slot 17, reuse, explicit trim and restart with key rotation. `RuntimeHarnessDrainTest` covers idle admission and turn/hold rechecks. Retain these as baselines; add the following checks before implementation ships:

- With the setting absent, verify reuse in both modes and unchanged profile defaults. With pooling off, no effect. Reject negative input. With 17 simultaneous slots on two workers, release all normally in both orders: retain zero for `N = 0`, one for `N = 1`; verify reuse without another spawn and explicit trim below the cap.
- Share across two tenants. Release one, verify the sibling still serves requests and reject a foreign release. Count distinct process identities, not rows. Use barriers for both reservation orders, parallel last releases, trim and shutdown. Assert no double decrement, duplicate signal or assignment after removal.
- Inject lost replies, rollback, failed `RETIRED` write with concurrent sibling release, stale endpoint reuse, unknown ownership and restart. Check retry convergence, no unsafe signal, detached last-slot closure only when safe, and no new SQL or scheduler. Observe exit separately from removal with a bounded test wait, not the historical timings.

With a limit, a registration attempt invalidates prior zero evidence. Concurrent unregister replies may arrive out of order: accept a zero only within the same registration generation, and only act after every reservation clears. An overlapping registration can therefore delay reclamation until another confirmed empty transition. Neither automatic eviction nor explicit trim acts on that unconfirmed worker until then. A `REGISTERED` record left by an interrupted save can restore its missing reservation only on the matching local worker; retrying an already visible `RETIRED` record finishes the release after a successful save.

Open: measure repeated cold starts and memory under realistic load before considering a default. Decide how to report failed exit requests without exposing identities.
