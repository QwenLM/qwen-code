# Managed Loop and Wake-Recovery Scaling

[English](managed-loop-wake-scaling.md) | [简体中文](managed-loop-wake-scaling.zh-CN.md)

Status: T5, local implementation on top of V31. Release validation pending.

## Problem and Current State

Fixed-cadence `/schedule` and `/loop` automations moved onto indexed discovery,
bounded asynchronous dispatch, backpressure, tenant fairness, and optional
virtual-shard partitioning in T1–T4 ([capacity baseline](managed-automation-capacity-baseline.md),
[continuous dispatch](managed-automation-continuous-dispatch.md),
[sharded scheduling](managed-automation-sharded-scheduling.md)).

Self-paced `/loop` wakeups (`loop_wakeup`, committed as deferred `input.accepted`
events with `source = "loop"` and `notBefore`) and all other wake-recovery paths
(`monitor`, `channel`, `child_agent`, `workflow`, `automation`, `session_message`,
`pr_event`, `session_delegation`, and parked actions) still share the single-threaded
`WakeRecovery` scanner and the V1 `idx_ma_head_wake` index.

At deployment scale, four bottlenecks limit concurrency and reliability:

1. **Index head-of-line poisoning on `idx_ma_head_wake`.**
   `ma_session_head.is_wake_scan_pending` is true whenever `is_wake_pending = 1`
   or `wake_head_revision <> journal_revision`. Once any active Session receives
   a wake input, `JournalCommit` latches `is_wake_pending = 1` for its active
   lifetime while `wake_retry_at` stays `0` (or an older timestamp). Closing or
   archiving a Session transitions `ma_session.status` without clearing
   `is_wake_pending` or `wake_head_revision`, and `HARNESS` rows also sit at
   `is_wake_scan_pending = 1, wake_retry_at = 0`. Because `idx_ma_head_wake`
   indexes only `(is_wake_scan_pending, wake_retry_at, tenant_id, harness_session_id)`,
   every scan for due stamped `/loop` wakeups (`wake_retry_at = dueAt`) walks past
   all active, closed, and harness rows at `wake_retry_at = 0` and joins
   `ma_session` only to discard them.
2. **Crashed unstamped deferred `/loop` heads re-claim every 30 s.**
   When a Harness crashes without a clean suspension seal while holding a future
   `/loop` wakeup, `JdbcWakeRecoveryStore.hasPendingInput` proves the journal is
   deferred-only and records `deferred_until` in `ma_wake_recovery_proof`, but
   never advances `ma_session_head.wake_retry_at` past the 30 s claim delay.
   Every crashed deferred `/loop` Session re-enters `findPending`, takes a
   `ma_session FOR UPDATE` lock in `claim()`, and consumes scan capacity every
   30 s until `notBefore` arrives.
3. **Single-threaded synchronous `WakeRecovery.scan()`.**
   `WakeRecovery` fetches a hardcoded page of 8 candidates every `2s`
   (`fixedDelay`) and invokes blocking `harness.recoverForWake` sequentially on
   one scheduler thread. One slow cold open or timeout stalls every other due
   `/loop` wakeup on that replica; a synchronized batch of due `/loop` Sessions
   drains at most `4` wakes/s even with zero open latency; and lexicographic
   `(wake_retry_at, tenant_id, harness_session_id)` ordering lets one noisy
   tenant starve other tenants during bursts.
4. **Multi-replica claim collisions on bursts.**
   Every control-plane replica scans the same leading page in the same order and
   contends on `ma_session FOR UPDATE` for the same rows.

### Real MySQL 8.4.6 Baseline (100,020 Heads)

Measured on one Linux host (JDK 21, MySQL 8.4.6 `READ-COMMITTED`, 7 warm JDBC
runs) with 50,000 live `ACTIVE` Sessions owned by 20 live Harness boots, 30,000
`CLOSED` Sessions, 500 `HARNESS` rows, 19,400 future `SEALED` `/loop` Sessions,
100 due `SEALED` `/loop` Sessions (90 for `tenant-0000`, 10 for `tenant-0999`),
and 20 crashed `ACTIVE` Sessions (5 expired lease, 5 `NULL` lease, 5 expired
boot, 5 epoch-bumped boot):

| Query (`LIMIT 16`)                                                              |                                             Baseline (`main`) |               After T5 (shipped `JdbcWakeRecoveryStore` + V33) |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------: | -------------------------------------------------------------: |
| `findPending(16)` steady state (21 live boots, 50k live `ACTIVE`, 30k `CLOSED`) |                                                   1,100.57 ms |                                          4.35 ms (253x faster) |
| `findPending(16)` dead + bounced boot (holding 2,500 live epoch-2 rows)         |                                                   1,100.57 ms | 10.02 ms (110x faster; bumped branch reads 5 rows in 0.105 ms) |
| `findPendingPage(16)` tenant-fairness (skip noisy `tenant-0000`)                |                                  monopolized by `tenant-0000` |                9.11 ms (immediately yields `tenant-0999` rows) |
| `SEALED` hinted=1 branch alone                                                  |                  (80k+ head rows, 30k wasted session lookups) |                               2.84 ms (16 index rows, no sort) |
| `ACTIVE` lease `NULL`/expired branch alone                                      |                                          (inside 1,100.57 ms) |            2.63 ms (10 index rows; skips all 50,000 live rows) |
| batched `ma_harness_boot` lookup (steady state / dead+bumped boots)             | (3-way SQL join took 897–1,151 ms via `ma_session` full scan) |       1.11 ms (0 suspect boots) / 0.99 ms + 0.11 ms range scan |

Adding indexes without clearing wake flags on closed Sessions regressed to
702.33 ms because MySQL switched to a full table scan of `ma_session`; clearing
closed flags without new indexes still took 219.43 ms because the scan still
crossed all 50,000 live `ACTIVE` rows. Both changes are required together.

## Goals and Scope

### In Scope

- Compatible schema migration `V33__compat_wake_recovery_indexes.sql` that
  backfills `is_wake_pending = 0, wake_head_revision = journal_revision` for
  already terminal Sessions (`CLOSED`, `ARCHIVED`, `DELETED`, or retired) and
  adds three non-unique wake-discovery indexes on `ma_session_head`.
- Clear `is_wake_pending = 0, wake_head_revision = journal_revision` on
  `ma_session_head` whenever a Session transitions to `CLOSED`, `ARCHIVED`, or
  `DELETED`.
- Three-branch indexed candidate discovery (`SEALED`, `ACTIVE` with `NULL`/expired
  `writer_lease_until`, and batched `ma_harness_boot` lapsed/epoch-bumped `ACTIVE`
  heads) with total `(hinted DESC, wake_retry_at ASC, tenant_id ASC,
harness_session_id ASC)` keyset cursor pagination, in-flight exclusion, and
  tenant exclusion.
- Fenced deferral of crashed unstamped deferred-only `/loop` heads to their
  proven `deferredUntil` timestamp, eliminating 30 s re-claim storms without
  losing concurrent `ma_runtime_stage` or writer changes.
- Bounded asynchronous dispatch in `WakeRecovery` (`wakeRecoveryExecutor`),
  pre-claim capacity backpressure, in-flight deduplication, multi-page drain per
  scan, fair per-tenant concurrency slices with unrestricted single-tenant
  top-up, and per-replica page-start spreading to cut multi-replica `FOR UPDATE`
  collisions.
- Configurable settings under `qwen.managed-agent.wake-recovery.*` with
  synchronized bilingual configuration reference docs.

### Out of Scope

- Changing `WakeRecoveryStore.Candidate` record shape or `wake-recovery.scan-delay`
  placeholder millisecond parsing.
- Adding a `shard_id` column or membership table for `ma_session_head`.
- Changing Harness-side `/loop` execution semantics, public APIs, or RocketMQ
  wake transport.
- Changing T4 `deliveryBacklog` tenant aggregation (separate T4.1 work).

## Design

### 1. Compatible Migration (`V33__compat_wake_recovery_indexes.sql`) and Terminal Cleanup

`V33__compat_wake_recovery_indexes.sql` leaves V1 through V31 untouched and
satisfies the compatible-migration contract (`V<n>__compat_<description>.sql`):
it adds no tables, no columns, no `UNIQUE` keys, and no `CHECK` constraints, so
V30 and V31 distributions can still boot against a V33 database during rolling
upgrades or rollbacks.

- **Backfill**: clears `is_wake_pending = 0, wake_head_revision = journal_revision`
  on `head_kind = 'MANAGED_SESSION'` rows whose `ma_session` is permanently
  terminal (`status IN ('CLOSED', 'ARCHIVED', 'DELETED') OR retired_at IS NOT NULL`).
  `CLOSING`, `IMPORTING`, and `ACTIVE` rows are untouched.
- **Ongoing cleanup**: `AgentLifecycleOperations` (on `CLOSE` and `ARCHIVE`
  completion/admission), `WorkspaceCreationStore` (on orphan `CLOSED`),
  `JdbcSessionImportStore` (on failed import retirement), and
  `ToolPublicationRetentionStore` (on `DELETE`, alongside `is_wake_pending = 0`)
  clear `is_wake_pending = 0, wake_head_revision = journal_revision` under the
  existing `ma_session -> ma_session_head` lock order.
- **Three non-unique indexes on `ma_session_head`** (key widths each under 1.2 KB —
  well below InnoDB's 3,072 B limit):
  - `idx_ma_head_wake_state (head_kind, is_wake_scan_pending, compacted_through_revision, is_wake_pending, state, wake_retry_at, tenant_id, harness_session_id)`
  - `idx_ma_head_wake_active_lease (head_kind, is_wake_scan_pending, compacted_through_revision, is_wake_pending, state, writer_lease_until, wake_retry_at, tenant_id, harness_session_id)`
  - `idx_ma_head_wake_writer (head_kind, is_wake_scan_pending, compacted_through_revision, is_wake_pending, state, writer_id, writer_boot_epoch, wake_retry_at, tenant_id, harness_session_id)`

### 2. Three-Branch Indexed Discovery and Cursor Pagination (`WakeRecoveryQueries`)

`WakeRecoveryStore` keeps `Candidate` unchanged and adds `WakeCursor(boolean
hinted, long wakeRetryAt, String tenantId, String sessionId)`,
`PendingPage(List<Candidate> candidates, WakeCursor nextCursor)`,
`SuspectBoot(String bootId, long leaseEpoch, long leaseUntil)`, and
`suspectBoots()`. A scan tick reads the suspect-boot snapshot once and passes it
to every `findPendingPage` call; simple stores default to no suspect boots.

For a priority tier (`hinted = true`, then `hinted = false` only while the page
still has room), `WakeRecoveryQueries` queries three narrow branches and merges
them in Java by `(wake_retry_at, tenant_id, harness_session_id)` before taking
`limit`:

1. **`SEALED` branch**: range scan on `idx_ma_head_wake_state` with
   `state = 'SEALED' AND wake_retry_at <= NOW`.
2. **`ACTIVE` lease-expired / `NULL` branch**: range scan on
   `idx_ma_head_wake_active_lease` with
   `state = 'ACTIVE' AND (writer_lease_until IS NULL OR writer_lease_until <= NOW) AND wake_retry_at <= NOW`.
3. **`ACTIVE` boot-lapsed / epoch-bumped branch (batched boot lookup)**:
   - `ma_harness_boot` supplies every suspect boot where `lease_until <= NOW`
     or `lease_epoch > 1`; the full suspect set is consumed in batches of up to
     64 boots and is never truncated.
   - Each batch queries `ma_session_head` via `idx_ma_head_wake_writer` with
     `writer_id = ? AND (writer_boot_epoch <> ? OR capturedLeaseUntil <= NOW)`
     plus `NOT bootLive(h)`. Live Sessions acquired under the boot's current
     epoch are skipped by the index range; a boot that expires between
     discovery and the head query (captured lease time now past) still matches
     heads of any epoch.
   - **Boot-sweep invariant**: `JdbcHarnessBootLeaseStore.sweep` never deletes a
     boot row until `MAX_LEASE_MILLIS` after `lease_until`, by which point every
     Session acquired under that boot already has `writer_lease_until <= NOW`
     and is discovered by Branch 2. Therefore a head with a future writer lease
     cannot be stranded by a swept boot row, and batching covers any number of
     expired or epoch-bumped boots.

Seek pagination uses expanded keyset predicates
`(h.wake_retry_at > ? OR (h.wake_retry_at = ? AND (h.tenant_id > ? OR (h.tenant_id = ? AND h.harness_session_id > ?))))`
so MySQL 8.4 avoids row-value comparison materialisation; the `SEALED` branch
seeks the ordered keyset directly, while the range branches apply the cursor
after their index range without scanning preceding rows.

### 3. Fenced Deferral of Crashed Unstamped `/loop` Heads

`JdbcWakeRecoveryStore.hasPendingInput(candidate)` remains side-effect free on
`ma_session_head`. When it proves the full journal through
`candidate.journalRevision()` contains only future deferred `/loop` inputs, the
cached proof already holds `proof.deferredUntil`.

- `store.deferredUntil(candidate)` returns that proven `deferredUntil` in O(1)
  (or `0` when the proof is partial, settled, due, or not deferred).
- `WakeRecovery` then invokes `store.deferUntil(candidate, deferAt)`: inside a
  transaction locking `ma_session FOR UPDATE` (matching `claim` and
  `JdbcRuntimeStageStore.stageBatch` lock order), it verifies no wake-worthy
  `ma_runtime_stage` row exists and updates `ma_session_head` with
  `is_wake_pending = TRUE, wake_retry_at = ?` fenced on
  `journal_revision = candidate.journalRevision()`, `compacted_through_revision = 0`,
  `wake_seal_revision IS NULL OR wake_seal_revision <> journal_revision`,
  `wakeAtMillis > SQL_NOW` (preventing tight spin loops under app-behind-DB clock
  skew), and `UNOWNED`.
- Concurrent `acquireWriter` (`LEAST(wake_retry_at, now + RETRY_MS)`),
  `JdbcRuntimeStageStore.stageBatch`, and `AgentActionParking.unparkForApprovalChange`
  all pull `wake_retry_at` back down immediately if new work arrives before
  `deferAt`.

### 4. Bounded Async Dispatch, Backpressure, Tenant Fairness, and Burst Spreading

`WakeRecovery` gains a dedicated `wakeRecoveryExecutor` (`ThreadPoolTaskExecutor`,
prefix `wake-recovery-worker-`) configured from `qwen.managed-agent.wake-recovery.*`:

| Property            | Default | Constraint     | Purpose                                                                                                                                          |
| ------------------- | ------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `threads`           | `4`     | `>= 1`         | Concurrent recovery worker threads                                                                                                               |
| `queue-capacity`    | `64`    | `>= 1`         | Bounded queued claims (`maxInFlight = threads + queueCapacity`)                                                                                  |
| `page-size`         | `16`    | `>= 1`         | Candidates fetched per discovery page                                                                                                            |
| `pages-per-scan`    | `4`     | `>= 1`         | Maximum pages drained per tick while slots remain                                                                                                |
| `claim-retry-delay` | `30s`   | `0 < d <= 30s` | Durable retry delay written by `claim()`; capped at 30s so writer acquisition's `LEAST(wake_retry_at, now + 30s)` never lowers a claim-set delay |

`qwen.managed-agent.wake-recovery.scan-delay` (`2s`) stays a `@Scheduled`
placeholder so its existing bare-number millisecond parsing is unchanged.

Per scan tick:

1. Return immediately if `!harness.isAvailable()`; otherwise read the
   suspect-boot snapshot once for the tick and pass it to every
   `findPendingPage` call. The fetch loop also stops when
   `reserved >= maxInFlight`.
2. **Pre-claim backpressure**: reserve an execution slot, an `inFlight` key
   `(tenantId, sessionId)`, and a per-tenant counter BEFORE dispatching the
   task to the executor. The worker claims the candidate in SQL
   (`store.claim(candidate, claimRetryDelayMs)`) when it starts and returns
   immediately if the claim is lost to another replica or a terminal transition.
   Release immediately if submission is rejected; release in `finally` when the
   worker finishes. Never dispatch work when no execution slot is available, so
   a saturated replica delays no unclaimed row and a queued task that outlives
   the retry delay cannot reload a Session another replica already finished.
3. **Tenant fairness without single-tenant underutilization**: fairness applies
   at every legal `pages-per-scan` value, including `1`. During the fair pass,
   each tenant may hold up to `Math.max(1, threads)` in-flight wakes. Once a
   tenant reaches that slice, it enters `saturatedTenants` and the next page
   excludes it from `cursor = null` so waiting tenants are discovered on the
   same tick. If excluding `saturatedTenants` yields 0 rows (no other tenant has
   due work), the scan switches to an unrestricted top-up pass so a single busy
   tenant still uses all `threads + queueCapacity` slots. Fairness re-queries
   and top-up fetches share up to two extra fetches beyond `pages-per-scan`
   (`maxFetches = pagesPerScan + 2`).
4. **Multi-replica burst spreading**: the `@Autowired` production constructor
   seeds a non-zero replica offset so concurrent replicas iterate a fetched due
   page from distinct starting offsets (wrapping within the page), slashing
   `FOR UPDATE` collisions on synchronized `/loop` bursts without adding a
   membership table. The legacy 4-arg constructor keeps inline `Runnable::run`
   and offset `0` for deterministic unit tests.

### 5. Low-Cardinality Observability and Harness Capacity Backoff (T5.1)

To expose scaling behavior in production without introducing new configuration
knobs or high-cardinality tags, `WakeRecovery` reuses
`ManagedMetrics.recordRecovery("wake", outcome)` (exported by
`MicrometerManagedMetrics` as `managed.turn.recovery{kind="wake", outcome=...}`
with strictly bounded tags and never tenant, session, or turn identifiers):

| `outcome`          | Trigger condition                                                                      |
| ------------------ | -------------------------------------------------------------------------------------- |
| `ok`               | Existing: `harness.recoverForWake` succeeded                                           |
| `deferred`         | Existing: `harness.recoverForWake` threw and the claim will retry later                |
| `backpressure`     | Scan stopped or skipped claiming because `threads + queueCapacity` or executor is full |
| `fair_yield`       | A tenant hit its fair slice and the scan switched to an excluded page on the same tick |
| `deferred_loop`    | An unstamped future `/loop` head was fenced-deferred via `deferUntil` to `notBefore`   |
| `capacity_backoff` | A worker hit a transient Harness capacity/unavailability refusal or scan hit cooldown  |

#### Replica-Wide Short Capacity Backoff

When `harness.recoverForWake` fails with a replica-wide transient capacity or
unavailability refusal, continuing to claim up to 64 due Sessions in the same
scan would push all of them forward by `claimRetryDelay` (30 s) for no benefit.
`WakeRecovery` maintains a lightweight, lock-free replica-wide cooldown deadline
(`AtomicLong capacityBackoffUntilMillis`) whose duration is derived from the
existing retry setting as `Math.min(claimRetryMs, 5_000L)`:

- **Transient capacity refusal classification**:
  - Treated as capacity/unavailability refusals:
    - direct transient Harness failure types: `HarnessCapacityFailure`,
      `HarnessTransportFailure` (including saturated HTTP executor and
      pre-contract 404 while starting), and `HarnessGenerationFailure`
      (boot generation moved);
    - `ManagedAgentException` with HTTP `503` or `429` (explicitly excluding
      `HarnessClaimWait`, which is normal pull-mode demand registration on
      platform threads), and retryable `RuntimeBrokerException` with HTTP
      `503` or `429`;
    - `HarnessHttpFailure` / `HarnessSessionRefusedFailure` (including when
      nested in cause chains such as `HarnessMutationUnknownFailure`) with
      HTTP `503` or `429`, explicit overload codes
      `hosted_session_open_busy` / `hosted_harness_quiescing`, or
      `managed_session_open_failed` with reason `tenant_guard_contended`
      (transient store-guard contention, matching load-readiness retries);
    - non-JSON transport `IOException` causes (such as load timeout or
      connection reset) wrapped by `HarnessMutationUnknownFailure`.
  - Excluded (never trigger global cooldown): per-session business, data, or
    conflict errors such as HTTP `400`, `404`, generic `409` (including
    `hosted_session_closing` and `managed_session_writer_conflict`), HTTP `500`,
    non-retryable `RuntimeBrokerException`, `HarnessClaimWait`, plain
    `managed_session_open_failed` (writer fencing or corrupt history),
    `HarnessProtocolFailure` and JSON parse failures (including Jackson
    `JsonProcessingException`), and plain `IllegalStateException`.
- **Cooldown behavior**:
  - On a capacity refusal, the worker advances `capacityBackoffUntilMillis` via
    `accumulateAndGet(now + backoffMs, Math::max)` and records
    `capacity_backoff`.
  - While `now < capacityBackoffUntilMillis`, `scan()` entry returns immediately
    without SQL discovery and any scan already in its page loop stops at its
    next guard check, recording `capacity_backoff`. Queued workers that dequeue
    while the cooldown is armed also skip their SQL claim and release their
    slot without writing `wake_retry_at`. Candidates already claimed and inside
    `recoverForWake` before the refusal was observed still complete that attempt
    and record `deferred`; once the flag is observed no further dispatch or
    claim is issued.
  - Any worker completing `harness.recoverForWake` with `ok` immediately clears
    `capacityBackoffUntilMillis` to `0` so full-speed scanning resumes at once;
    otherwise probing resumes automatically once the short window expires.

## Rollout and Risk

- **Migration**: `V33__compat_wake_recovery_indexes.sql` creates three indexes
  and updates terminal heads on `ma_session_head`. Schedule an index-creation
  window on large databases; V30 and V31 replicas remain compatible once migrated.
- **Residual tradeoffs**:
  - Three extra indexes add write overhead to `ma_session_head` updates, which
    is bounded and already dwarfed by journal commits.
  - Burst spreading reduces multi-replica `claim()` collisions on pages of
    synchronized due `/loop` Sessions, but replicas still share discovery reads
    rather than statically partitioning `ma_session_head`. If future deployments
    exceed multi-replica discovery capacity, shard partitioning can layer on top
    without reversing T5.
  - `wake-recovery` fairness bounds concurrency per replica, not as a cluster-wide
    tenant quota.
  - Capacity backoff is replica-local and capped at 5 s (or `claimRetryDelay`
    when shorter) without adding new configuration properties; if a single
    Harness in a multi-Harness pool returns a transient overload error, an
    in-flight success on a healthy Harness clears the cooldown immediately.
  - The boot-lapsed branch scans every suspect boot (`lease_until <= NOW` or
    `lease_epoch > 1`) in bounded batches with no truncation, so its cost grows
    linearly with the number of suspect boots per tier. On MySQL 8.4.6 with
    1,070 suspect boots (70 expired + 1,000 epoch-bumped live boots), 50,000 live
    epoch-2 heads and 7 detectable stale heads, a full `findPending(16)` pass
    measured 239 ms; the tick-scoped snapshot reads `ma_harness_boot` once per
    scan tick, but the batched `ma_session_head` scans are still issued on every
    page fetch (and each fetch may evaluate both priority tiers), so a tick's
    boot-branch cost is up to `maxFetches` × the single-pass cost — roughly 1.4 s
    at 1,070 suspect boots with `maxFetches = pagesPerScan + 2 = 6` under the
    shipped defaults. Expired boot rows leave the suspect set after the
    `MAX_LEASE_MILLIS` sweep window, whereas active boot rows with a bumped epoch
    remain in it.

## Acceptance Criteria

1. **V31 → V33 compatibility and backfill**: upgrading a populated V31 database
   on H2 and MySQL clears `is_wake_scan_pending` for `CLOSED`/`ARCHIVED`/`DELETED`/retired
   Sessions, keeps active due/future `/loop` Sessions intact, and passes
   `ManagedSchemaCompatibleMigrationTest` and `ManagedLocalH2CrossVersionUpgradeSmokeTest`.
2. **Terminal cleanup**: closing, archiving, or deleting an active Session clears
   `is_wake_scan_pending = 0` on `ma_session_head`.
3. **3-branch discovery parity**: `SEALED`, `ACTIVE` lease expired/`NULL`,
   `ACTIVE` dead boot, and `ACTIVE` epoch-bumped boot are all discovered (even
   when more than 64 suspect boots exist) in
   `(hinted DESC, wake_retry_at ASC, tenant_id ASC, harness_session_id ASC)`
   order while live `ACTIVE` Sessions (including new-epoch Sessions on a bounced
   boot) are skipped; keyset pagination across pages neither drops nor duplicates rows,
   and one multi-page scan tick reads the suspect-boot snapshot once.
4. **Crashed deferred `/loop` deferral**: proving an unstamped deferred-only
   head advances `wake_retry_at` to `notBefore`, skips claim-retry re-claims
   until due, refuses to defer when a concurrent wake-worthy `ma_runtime_stage`
   row or live writer exists, and recovers once due.
5. **Async concurrency, backpressure, and fairness**: one slow/blocked
   `recoverForWake` does not block sibling due `/loop` Sessions; claims never
   exceed `threads + queueCapacity`; a noisy tenant burst does not starve another
   tenant; a single-tenant burst still saturates the pool; and concurrent
   scanners on MySQL 8.4 claim each due Session once without duplicate delivery.
6. **Low-cardinality wake metrics and capacity backoff (T5.1)**: `WakeRecovery`
   emits `backpressure`, `fair_yield`, `deferred_loop`, and `capacity_backoff`
   under `managed.turn.recovery{kind="wake", outcome=...}` with no
   high-cardinality tags while preserving existing `ok`/`deferred` behavior;
   transient Harness capacity/unavailability refusals (including
   `HarnessCapacityFailure`, `HarnessTransportFailure`, `HarnessGenerationFailure`,
   HTTP `503`/`429`, cold-open `hosted_session_open_busy`, quiescing, and
   `tenant_guard_contended`) arm the `min(claimRetryMs, 5_000)` ms replica
   cooldown and stop further dispatch and claims once observed (candidates
   already claimed or in flight when the refusal occurs may still complete that
   attempt, while queued workers skip claiming during the cooldown); non-capacity errors
   (including `HarnessClaimWait`, `400`/`404`/generic `409`, plain
   `managed_session_open_failed`, protocol/JSON parse failures, and plain
   `IllegalStateException`) do not trigger global backoff; a single worker `ok`
   clears the cooldown immediately; and natural expiry resumes probing.
7. **Configuration & checks**: new properties validate on startup, configuration
   reference docs match `--check`, and both Checkstyle configs,
   `ModuleArchitectureTest`, `ClassSizeRatchetTest`, Flyway uniqueness, and
   immutability checks pass.
