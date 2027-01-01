# Managed automation continuous dispatch

[简体中文](managed-automation-continuous-dispatch.zh-CN.md) | [English](managed-automation-continuous-dispatch.md)

- **Status:** T2–T3.2 locally verified on MySQL 8.4.6 and JDK 21.
- **Scope:** Non-blocking scans, bounded queues, optional paging, durable handoff and recovery under overload.
- **Non-scope:** Adaptive timing, global hard quotas, `next_fire_at` changes and public API changes.

## 1. Evidence and boundary

The existing scanner uses a bounded row pool but joins every submitted row before `tick()` returns. This protects the direct `tick()` contract but makes the one-thread scheduled driver wait for the slowest Harness call. Removing the join everywhere would break existing callers and would allow repeated scheduled scans to enqueue the same row before its task reaches `claim()`.

T2.1 therefore separates the caller contracts:

- `tick(now)` waits for all accepted tasks. If the pool fills, the caller then runs the remaining rows synchronously and includes them in the result. A shutdown rejection is reported after the accepted tasks finish.
- scheduled `scan()` submits work and returns immediately.

## 2. Design

`AutomationScanner` maintains a process-local in-flight key set containing `tenant_id + NUL + schedule_id`. A row enters the set before submission and leaves it in the task's `finally` block. The set spans scheduled scans, so an in-flight or queued row is not submitted again. The existing same-tick armed/firing deduplication remains in place.

The production row executor has a finite queue. `scanner-queue-capacity` defaults to 100 and must be positive when automation is enabled. If a scheduled scan fills the queue, the executor rejects the task before `claim()` and the scanner removes its in-flight key. The scanner logs the rejection and leaves the schedule eligible for the next scan.

Asynchronous row failures are logged by the row task. Synchronous `tick()` still observes and aggregates failures through its existing join path. The row task always releases its in-flight key even when claim, Harness, or settlement fails.

## 3. Reliability invariants

1. A row that `scan()` cannot submit takes no lease and creates no occurrence.
2. A queued task has the same in-flight identity as a running task, so fixed-delay scans do not create duplicate queue entries.
3. The in-flight set is only an optimization guard; lease, fence, occurrence uniqueness and Harness idempotency remain the correctness authority.
4. Process restart clears the set and durable scan/firing state drives recovery.
5. Direct `tick()` keeps its existing synchronous return, join, interruption, failure aggregation and test semantics.
6. Shutdown does not interrupt a running row task; the existing executor shutdown policy remains unchanged.

## 4. Configuration

Add `qwen.managed-agent.automation.scanner-queue-capacity`, defaulting to 100, and `scanner-pages-per-scan`, defaulting to 1. The queue setting is a bound, not a concurrency setting; `scanner-threads` still controls active row workers. Pages are fetched with the keys already seen in the current scan excluded, so a second page cannot repeat an in-flight row. The default remains one discovery page; increasing it is an explicit backlog-draining choice.

The scan delay remains fixed. Full pages can trigger another read within the page budget.

### T3.1 Durable handoff

The scan time bounds the slot window. Delivery reads the clock again when it starts a fire and when an attempt fails, so time spent waiting in either queue or waiting for the Harness cannot consume the retry delay.

For a single scheduled slot, `AutomationScanner` records the admitted `firing` decision and updates coverage before releasing the lease. A separate bounded executor in `ManagedArtifactConfiguration` uses the same thread and queue limits per pool. It claims again at execution time and delivers through the existing retry path. A rejected handoff or restart leaves the occurrence discoverable without consuming a retry. Scheduled recovery is submitted before new work. No new table or timer is needed.

Due retries, multiple slots and overlap reconciliation use the delivery pool for the original ordered pass, so one decision can still observe the previous answer. Direct `tick()` and manual runs stay synchronous. The pools isolate different schedules, not concurrent claims on one schedule. Acceptance requires a blocked delivery not to prevent a second durable decision, and a fresh scanner to recover rejected work exactly once in the test.

### T3.2 Backlog protection

Let C be the worker count plus queue capacity. `JdbcAutomationLedgerStore` groups `firing` occurrences by tenant. All outstanding records count toward the tenant's 2C soft threshold; a saturated tenant is excluded before pagination. Global pressure sums only ready records, capped at C per tenant, against a 2C budget. Backoff therefore cannot exhaust another tenant's budget. Two or more busy tenants can still exhaust the shared pool. Recovery only retries existing work. When there is room and new candidates exist, recovery takes at most half the delivery capacity (rounded up, at most one page). Otherwise it may use a full page. Recheck the budget next scan; never erase or advance a deferred definition merely to shed load.

This is a shared soft threshold, not an atomic quota. Concurrent replicas, queued work, manual runs and multi-slot passes can overshoot. During a prolonged outage normal lookback and misfire rules still apply. Logs show pending count, oldest age, submission pressure and time from recording to delivery attempt. Verify saturation and takeover using a held delivery executor and a fresh scanner on MySQL. No throughput claim follows from this deterministic fault probe.

### Review follow-up

Scheduled inserts require the same live, enabled and unblocked revision under the lease. A stale answer cannot re-pin a scheduled slot at or before a new arming boundary. Manual runs retain their own admission rules. Each scanner remembers the last visited due key (time, schedule, tenant), seeks past it on the next page and wraps at the end. This volatile cursor is not a watermark: a rejected handoff remains eligible. The MySQL probe measures grouped backlog reads separately from candidate discovery.

On local MySQL 8.4.6 (READ-COMMITTED), five warmed JDBC samples per size gave median grouped reads of 4.05, 48.66 and 543.65 ms for 100, 1,000 and 10,000 tenants respectively (ten outstanding records per tenant, half in backoff). The 100,000-definition due page alone took 3.62 ms median. Each replica repeats the grouping; these separate measurements do not represent end-to-end latency. Profile aggregation cost before increasing replica count or scan frequency.

## 5. Tests

`ManagedAutomationCapacityMySqlIT` held delivery at a fixed clock. With one worker and one queue slot, four decisions remained pending and two definitions stayed eligible. After partial release, both recovery and new admissions progressed. With two scanner instances in one JVM reading the same empty snapshot, four workers and eight queue slots per node, pending reached 48 against a soft threshold of 24. It stayed at 48 for 20 blocked rounds. All 100 definitions delivered once after takeover, including replay of stale callbacks. This is an observed overshoot, not a cluster-wide maximum.

`HostedAutomationSpringCrashIT` separately exercised real Spring and Harness processes. The watermark fixture now intercepts the hint-aware write only after a durable decision. Killing Spring there or before the Harness reply and restarting produced one committed run and one accepted input per tested slot. For lease takeover, the test waits for the stale writer's release attempt before unblocking the new writer, then waits for a fired occurrence and a released delivery lease.

Focused coverage:

- scheduled `scan()` returning while a row fire is blocked;
- in-flight deduplication across two scheduled scans;
- queue rejection releasing the key and allowing a later scan to retry;
- asynchronous task failure releasing the key;
- direct `tick()` still joining every row and preserving failure/interrupt behavior;
- production executor queue capacity and positive-value validation.

## 6. Acceptance criteria

- A blocked Harness call does not hold the `managedAutomationScheduler` thread.
- The same schedule is not queued twice while its first task is running or waiting.
- Queue saturation creates no claim, occurrence, or silent loss; the next scan can retry.
- Existing synchronous scanner, recovery, schema and automation tests stay green.
- No new external dependency, schema field, public route, or public API is introduced.
