# Managed automation sharded scheduling

[简体中文](managed-automation-sharded-scheduling.zh-CN.md) | [English](managed-automation-sharded-scheduling.md)

- **Status:** T4 landed on `main` (PR #23593). T4.1 follow-up adds P3 drain-violation recovery guidance, large cold-set MySQL 8.4 measurements for `findArmed`, and no-migration A/B evaluation for `deliveryBacklog` (no new Flyway migration, no production code change).
- **Scope:** Scheduled discovery, firing recovery and backlog pressure for fixed-interval Managed automations. No change to self-paced `/loop`, manual admission, public APIs or Harness execution.

## 1. Problem

Even with the [V28 indexes](managed-automation-next-fire-index.md), every replica can discover the same due page and count every firing occurrence. A replica should spend its bounded queues on its own schedules without requiring a separate scheduler or transferring durable work on membership changes.

## 2. Partitioning

V30 adds `shard_id` to `ma_schedule` and `ma_schedule_occurrence`. The first two hex digits after `asch_` select one of 256 shards. Unrecognized prefixes use shard 0. The migration backfills schedules and copies their shard to existing occurrences by tenant and schedule. A new projection sets its shard once. Editing it never changes the stored shard. New decisions copy it from the leased schedule, including manual runs. The shard is not a public field.

`qwen.managed-agent.automation.sharding-enabled` defaults to `false`. Disabled scanners neither register nor filter. When enabled, each scan reads unexpired peers from `ma_automation_scheduler` using the database clock and includes itself in its local snapshot. It publishes its heartbeat only after discovery completes. For each shard, the node with the highest signed Murmur3 x86-32 score over its UTF-8 ID, seeded by the shard number, wins. The smaller ID breaks ties. This rendezvous rule matters when heartbeats straddle a scan: if A and C see A/B/C but B sees only B/C, splitting contiguous ranges by rank would leave shards 128–169 unserved. Removing a competitor cannot displace the winner of a fixed score. Assignment is not exactly balanced. A node with no shards skips discovery but still sends a heartbeat. A single active replica uses the unfiltered queries.

Use one snapshot for due and initialization pages, recovery and backlog. Apply shard predicates before ordering and limiting, including after cursor wrap. Keep the globally ordered due cursor across ownership changes so that membership churn cannot replay a rejected first page forever. Wrap within the current shard set when the tail is empty. The V28 keyset order, initialization quota and oldest-first order stay intact. Backpressure is local to owned shards and is not a cluster-wide tenant quota. Counting still reads the matching firing entries.

Recovery filters both the schedule and its firing occurrences. MySQL may start with either table: filtering schedules alone still probes the schedule key for every ready occurrence in the cluster. The recovery index leads with outcome, shard and retry deadline, then carries tenant and schedule keys for the join. A separate, narrower index covers the grouped backlog query. Both add write and storage cost; neither makes the per-tenant aggregation constant-time.

## 3. Failover and rollout

Membership can differ briefly between replicas. A joining or recovering scanner can overlap a peer until its first successful scan publishes its membership. If a query fails every round, the last heartbeat expires even while the scanner keeps running. Healthy peers then take over. Normal queue backpressure does not invalidate membership. An expired owner may still have queued callbacks. The schedule lease, fence, definition revision, unique occurrence key and idempotent Harness operation remain authoritative. A survivor retries orphaned work on subsequent scans after membership and any schedule lease expire. Disabling or retiring a schedule does not hide unresolved occurrences. A failed membership read aborts the scan.

Drain older writers before migrating. V30 is not marked compatible. The backfill and index creation require a maintenance window sized for the ledger. Violating the drain contract causes more than admission skew: a pre-V30 writer omits `shard_id`, so MySQL fills `DEFAULT 0`. New schedules inserted by that writer land on shard 0 together with their occurrences (skewing shard 0), whereas any `firing` occurrence written for an existing non-zero-shard schedule gets `o.shard_id = 0` while `s.shard_id <> 0`. Because `findFiringSchedules` filters both sides of the semi-join (`o.shard_id` and `s.shard_id`) and nothing rewrites `ma_schedule_occurrence.shard_id` afterwards, whenever shard 0 and `s.shard_id` belong to different replicas no sharded scanner can match both sides. That `firing` occurrence remains permanently invisible to sharded recovery until sharding is turned off, the cluster drops to one active replica (unfiltered fallback), or an operator repairs the mismatch. Enable all scanners together after migration. To stop partitioning, turn the flag off on all upgraded replicas; do not downgrade the catalog. With both automation and sharding enabled, startup requires `lease` to exceed `scan-delay`. Allow several scan intervals per lease to cover query time and avoid unnecessary churn.

If an operator missed the drain step before enabling sharding, first confirm that every pre-V30 writer has stopped, then run a one-off MySQL repair `UPDATE` to realign occurrence shards to their schedules. To unblock stranded `firing` rows immediately with minimal scan scope:

```sql
UPDATE ma_schedule_occurrence o
JOIN ma_schedule s
  ON s.tenant_id = o.tenant_id
 AND s.schedule_id = o.schedule_id
SET o.shard_id = s.shard_id
WHERE o.outcome = 'firing'
  AND o.shard_id = 0
  AND s.shard_id <> 0;
```

To align all remaining mismatched occurrences (including settled historical rows; batch by `o.id` range on large tables to bound lock duration):

```sql
UPDATE ma_schedule_occurrence o
JOIN ma_schedule s
  ON s.tenant_id = o.tenant_id
 AND s.schedule_id = o.schedule_id
SET o.shard_id = s.shard_id
WHERE o.shard_id <> s.shard_id;
```

If pre-V30 writers also inserted new schedules that defaulted to `ma_schedule.shard_id = 0` and an operator wants to remove that shard-0 skew, backfill `ma_schedule.shard_id` with the V30 formula first and immediately follow with the full occurrence alignment `UPDATE` above so schedule and occurrence shards stay in agreement.

## 4. Verification and acceptance

- Upgrade a populated V28 database on H2 and MySQL 8.4. Preserve watermarks, hints, fences and occurrence keys. Verify schedule and occurrence shard agreement and the new table contract. Cover the V29 upgrade and refusal of V30 by V29 binaries. Leave V1 through V29 untouched.
- For a common snapshot, check deterministic coverage without gaps or overlaps, including more than 256 nodes. With different snapshots, tolerate overlaps but require complete coverage among live scanners. Test disabled and single-node operation, separated due and cold candidates, local pressure, recovery, cursor wrap and progress past a rejected page during churn.
- Force one scanner’s backlog query to fail across membership expiry. Verify its peer fires the slot once and the recovered scanner rejoins.
- Run two scanners against the same database, hold a delivery, expire its owner and replay the late callback. Require one logical delivery and no stranded firing decisions. Distinguish database tests with a fake Harness from real Hosted process tests.
- Verify on MySQL 8.4 that a mismatched `firing` occurrence (`o.shard_id = 0` on a schedule owned by a non-zero-shard peer) is invisible across all four sharded owners (0 rows total) while visible to unfiltered recovery (1 row), and becomes visible to the owning replica immediately after the targeted `firing` repair `UPDATE`.
- The open performance question is how much partitioning reduces reads under real tenant skew and churn. Do not infer multi-host throughput from functional tests.

## 5. Local query evidence

### 5.1 T4 due, backlog and recovery baseline

MySQL 8.4.6, READ-COMMITTED, JDK 21, one host. Seed 100,000 schedules (100 due, the rest one minute ahead) with one firing occurrence per schedule, ten schedules per tenant and every other retry ready. Run `ANALYZE TABLE` on both tables. Apply the production assignment to `node-a` through `node-d` and query each set sequentially. Their 64/63/56/73 shards returned 100 distinct due schedules without overlap; the pending and ready totals were 100,000 and 50,000. These are four logical owners, not four load-generating machines.

| Read (one warm-up, median of seven JDBC calls) | All 256 shards | `node-a`, 64 shards |
| ---------------------------------------------- | -------------: | ------------------: |
| Due discovery, page limit 100                  |        4.44 ms |             4.40 ms |
| Grouped backlog                                |       76.31 ms |            62.53 ms |
| Recovery, page limit 100                       |      812.16 ms |           190.56 ms |

`EXPLAIN ANALYZE` showed 12,402 schedule lookups for recovery on `node-a` versus 50,000 unfiltered. Backlog scanned 24,711 rather than 100,000 index entries but still grouped 9,398 tenants in a temporary table. Both due queries used the V28 index and examined 100 candidates; the node returned 18. This does not measure aggregate throughput, failover time or migration duration.

### 5.2 T4.1 cold-initialization branch on large cold sets

Same single-host MySQL 8.4.6, `READ-COMMITTED`, JDK 21, `DruidDataSource` pool, `ANALYZE TABLE ma_schedule` before each workload, four logical owners `node-a`–`node-d` (64/63/56/73 shards; `node-a` holds 64 shards including shard 0). Measure one warm-up plus median of seven JDBC calls for both end-to-end `findArmed(limit=100, initializeFirst=true)` and the cold SQL branch (`next_fire_at IS NULL ORDER BY gmt_modified, schedule_id, tenant_id LIMIT ?`) at `LIMIT 10` (reserved initialization slots on a full due page) and `LIMIT 100` (all-cold page), comparing the default optimizer plan against `FORCE INDEX (idx_ma_schedule_scan_shard)` diagnostics.

| Workload on `ma_schedule`                                                 | `findArmed(100)` ALL / `node-a` | Cold `LIMIT 10` ALL / `node-a` (FORCE `scan_shard`) | Cold `LIMIT 100` ALL / `node-a` (FORCE `scan_shard`) | `node-a` default plan (`EXPLAIN ANALYZE` rows read)           |
| ------------------------------------------------------------------------- | ------------------------------: | --------------------------------------------------: | ---------------------------------------------------: | ------------------------------------------------------------- |
| 2A: 50k all-cold, uniform `gmt_modified`                                  |            7.24 ms / `12.25 ms` |                   2.21 ms / `3.36 ms` (`145.16 ms`) |                    3.35 ms / `7.84 ms` (`155.84 ms`) | `idx_ma_schedule_scan_init` early stop (42 / 396 rows)        |
| 2B: 100k all-cold, uniform `gmt_modified`                                 |            6.53 ms / `12.20 ms` |                   1.57 ms / `4.13 ms` (`362.49 ms`) |                    3.58 ms / `7.61 ms` (`365.62 ms`) | `idx_ma_schedule_scan_init` early stop (42 / 396 rows)        |
| 2C: 100k mixed (50k cold + 50k future), uniform `gmt_modified`            |            6.80 ms / `11.54 ms` |                   2.08 ms / `3.82 ms` (`184.90 ms`) |                    2.61 ms / `7.52 ms` (`182.09 ms`) | `idx_ma_schedule_scan_init` early stop (36 / 374 rows)        |
| 2D: 100k all-cold, worst-case skew (`node-a` 25k newest behind 75k peers) |           5.50 ms / `617.01 ms` |                 1.96 ms / `635.20 ms` (`242.84 ms`) |                  2.33 ms / `527.47 ms` (`262.85 ms`) | `idx_ma_schedule_scan_init` skip-scan (75,009 / 75,099 rows)  |
| 2E: 100k mixed (100 due + 1k cold + 98.9k future), uniform                |             3.03 ms / `7.50 ms` |                     0.82 ms / `3.95 ms` (`3.83 ms`) |                      1.71 ms / `4.37 ms` (`4.42 ms`) | `idx_ma_schedule_scan_shard` + Top-N sort (248 rows for both) |

Key findings and decision:

- **Uniform large cold sets (2A–2C):** MySQL 8.4 automatically chooses V28 `idx_ma_schedule_scan_init`, scans in `gmt_modified, schedule_id, tenant_id` order, filters `shard_id` after table lookup, and stops early as soon as 10 or 100 rows match (36–42 rows for `LIMIT 10`, server time `0.37–0.52 ms`; 374–396 rows for `LIMIT 100`, server time `3.95–4.26 ms`). Forcing V30 `idx_ma_schedule_scan_shard` reads all 12,500–25,001 owned cold rows and runs a Top-N filesort, regressing latency by 20×–88× (`145–366 ms`).
- **Small cold sets (2E, routine creates/cron edits):** When only 1,000 rows are cold, the optimizer automatically switches to `idx_ma_schedule_scan_shard` (248 owned rows sorted in `2.37–2.61 ms`, JDBC median `3.95–4.37 ms`).
- **Worst-case skew tail (2D):** When tens of thousands of cold rows exist and another replica's shards hold all the oldest `gmt_modified` timestamps, `idx_ma_schedule_scan_init` still wins cost estimation and must skip 75,009–75,099 peer rows (`527–635 ms` JDBC median; even forcing `idx_ma_schedule_scan_shard` costs `243–263 ms` for 25,001 rows + Top-N sort). In live operation, peers concurrently initialize those oldest cold rows and move them out of `next_fire_at IS NULL`, so sustained 2D skew requires both a mass hint reset and prolonged peer lag.
- **Decision:** Keep the cold-branch SQL unchanged with no new migration and no index hint (a hint toward `idx_ma_schedule_scan_shard` would severely regress uniform large cold sets). Only if production ever needs sustained fast recovery from a mass hint reset under severe per-shard `gmt_modified` skew should a future migration evaluate an index on `(state, is_enabled, shard_id, next_fire_at, gmt_modified, schedule_id, tenant_id)`, weighing its extra write and storage cost on every schedule update.

### 5.3 T4.1 `deliveryBacklog` no-migration A/B evaluation

Same single-host MySQL 8.4.6, `READ-COMMITTED`, JDK 21, `DruidDataSource` pool, `ANALYZE TABLE ma_schedule_occurrence` before each dataset, four logical owners (`node-a` holds 64 shards). Every candidate returns an identical `DeliveryBacklog` (verified field-by-field for `pending`, `oldestCreatedAt`, `readyPressure`, and `byTenant` at both `capacity=104` and `capacity=2`), measured with one warm-up and median of seven end-to-end JDBC calls (including reverse-order confirmation on V0/V1c/V0-big/V3 to rule out cache-order bias):

- **V0 (current):** `GROUP BY tenant_id` over `idx_ma_occurrence_shard_backlog` (`Covering index range scan` + MySQL `Aggregate using temporary table`).
- **V1 / V1c:** `GROUP BY shard_id, tenant_id` (streaming `Group aggregate` over `idx_ma_occurrence_shard_backlog`, eliminating the MySQL temporary table) plus Java per-tenant merge (`V1`: two `HashMap<String, Long>`; `V1c`: single `HashMap<String, long[]>`).
- **V0-big (diagnostic, MySQL-only):** `SELECT SQL_BIG_RESULT ... GROUP BY tenant_id` (forces filesort + streaming aggregate instead of TempTable; not portable to H2).
- **V2:** Two-stage derived table (`GROUP BY shard_id, tenant_id` materialized, then outer `GROUP BY tenant_id`).
- **V3:** Unaggregated covering index scan (`SELECT tenant_id, gmt_create, next_retry_at`) aggregated in Java.
- **V5:** Coalesced contiguous `shard_id` predicates (`BETWEEN`/`=`) with `GROUP BY shard_id, tenant_id`.
- **V4-diag (non-equivalent breakdown):** Single-row SQL summary wrapping V0 to isolate MySQL temporary-table cost from JDBC row transfer.

| Workload (`node-a` 64 shards, ~25k rows except 3F)   | V0 ALL (256) | **V0 current** (fwd / rev) |    **V1 / V1c fwd / V1c rev** | **V0-big** (fwd / rev) |    **V2** | **V3** (fwd / rev) |    **V5** | V4-diag (1 row) | `node-a` rows → V0 groups / V1 groups |
| ---------------------------------------------------- | -----------: | -------------------------: | ----------------------------: | ---------------------: | --------: | -----------------: | --------: | --------------: | ------------------------------------: |
| 3A: 100k firing, 10k tenants (10/tenant, T4 primary) |    120.16 ms |       `88.30` / `75.51 ms` | 104.86 / `99.23` / `97.88 ms` |     95.67 / `87.08 ms` | 150.95 ms | 95.04 / `73.94 ms` | 122.01 ms |       100.87 ms |           25,015 → `9,571` / `25,015` |
| 3B: 100k firing, 1k tenants (100/tenant)             |    107.14 ms |       `84.75` / `78.17 ms` | 100.50 / `84.11` / `85.68 ms` |     85.27 / `71.67 ms` | 126.96 ms | 68.74 / `73.64 ms` | 120.57 ms |        81.26 ms |           25,012 → `1,000` / `25,012` |
| 3C: 100k firing, 100 tenants (1k/tenant)             |    101.70 ms |       `73.50` / `69.64 ms` |  59.52 / `64.92` / `53.08 ms` |     73.02 / `69.99 ms` |  61.61 ms | 63.68 / `66.04 ms` |  84.22 ms |        72.34 ms |              24,994 → `100` / `6,400` |
| 3D: 100k firing, 1 tenant (100k/tenant hotspot)      |     94.72 ms |       `49.46` / `71.61 ms` |  42.92 / `41.99` / `44.49 ms` |     64.96 / `51.10 ms` |  27.65 ms | 49.15 / `49.98 ms` |  74.57 ms |        60.86 ms |                   25,004 → `1` / `64` |
| 3E: 100k firing skewed (1 hot 50k + 5k tenants × 10) |    115.24 ms |       `75.87` / `64.47 ms` |  70.58 / `68.56` / `55.44 ms` |     85.35 / `70.52 ms` |  98.93 ms | 62.35 / `68.65 ms` |  86.66 ms |        80.63 ms |           25,007 → `4,787` / `12,571` |
| 3F: 1k firing, 200 tenants (light load)              |      1.96 ms |         `2.92` / `3.49 ms` |     3.07 / `3.41` / `3.19 ms` |       2.21 / `3.84 ms` |   3.56 ms |   3.15 / `2.04 ms` |   3.78 ms |         2.93 ms |                   254 → `158` / `254` |

Root cause and A/B analysis:

- **Why the temporary table is hard to beat without changing the schema or contract:** Because `shard_id` is derived from `schedule_id` rather than `tenant_id` (intentionally spreading a single hot tenant across all replicas), a tenant's schedules span multiple shards. On 3A (10 schedules per tenant), `node-a` scans only 25% of rows (25,015 of 100,000) but still touches 95.7% of all tenants (9,571 of 10,000; analytical expectation `1 - 0.75^10 = 94.37%`). `EXPLAIN ANALYZE` on 3A (`17.3 ms` covering range scan, `21.8 ms` after filter, `54.1–55.8 ms` through TempTable aggregation and scan), `V4-diag` (`100.87 ms` for 1 returned row), and 3C (`69.64–73.50 ms` for only 100 returned rows) confirm that MySQL server scan and temporary-table aggregation dominate over returning the grouped rows.
- **Why `V1`/`V1c` (`GROUP BY shard_id, tenant_id`) does not win on the primary 10k-tenant hotspot:** Although `EXPLAIN ANALYZE` confirms V1 eliminates the temporary table and streams `Group aggregate`, `(shard_id, tenant_id)` produces almost zero compression on 3A and 3B (25,015 groups instead of 9,571 on 3A; 25,012 groups instead of 1,000 on 3B — 2.6× to 25× more JDBC rows). Transferring and decoding those rows makes 3A slower end-to-end (`97.9–104.9 ms` vs V0's `75.5–88.3 ms`) even over loopback, and would degrade further over a real network. V1 only wins on low-tenant-cardinality workloads (3C/3D/3E).
- **Why `V3` (raw covering scan) is rejected:** Over loopback on 3A, V3 overlaps V0 (`73.9–95.0 ms` vs `75.5–88.3 ms`), while shipping every raw `firing` row to the JVM with zero SQL-side reduction (e.g., 25,004 rows instead of 1 on 3D). Across a real network under large single-tenant or multi-tenant backlogs, wire volume and JDBC memory grow linearly with total `firing` rows.
- **Why `V2`, `V0-big`, and `V5` are rejected:** V2 double-materializes when inner groups do not shrink (regressing 3A to `150.95 ms` and 3B to `126.96 ms`); `V0-big` is MySQL-specific and slower than TempTable on 3A (`87.1–95.7 ms`); coalescing ranges (`V5`) regresses every workload (`122.01 ms` on 3A) because MySQL's range optimizer already builds a sorted range array from `IN (...)`.

Decision and future architectural options:

- **Decision (T4.1):** **Keep `AutomationScheduleQueries.deliveryBacklog` unchanged.** No zero-migration SQL rewrite achieves a verified, workload-safe speedup on MySQL 8.4 while preserving H2/MySQL semantic equivalence and bounded wire transfer. Under normal light load (3F: 1,000 firing rows), the current query takes `2.9–3.5 ms`; even under an extreme 100k-row backlog, `75–88 ms` per scan remains a small fraction of the default 10-second `scan-delay` and smaller than the `190.56 ms` recovery scan.
- **Future options if sustained multi-ten-thousand `firing` backlogs ever make `deliveryBacklog` a real bottleneck:**
  1. **Materialized shard/tenant backlog counters (new Flyway migration):** Maintain per-`(shard_id, tenant_id)` pending counts atomically inside occurrence admission/settlement transactions so backlog reads scale with active tenants rather than raw `firing` rows. Trade-off: adds write amplification and row-lock contention on hot tenants, and cannot directly represent clock-dependent `readyPressure` (`next_retry_at <= now`) without additional retry-bucket tracking or fallback reads.
  2. **Decoupled admission pressure check vs. observability metrics (contract change):** When owned `readyPressure` already exceeds `2 * capacity`, `AutomationScanner` does not call `findArmed()`. A future design could separate bounded saturation detection (for example, bounded probing over `idx_ma_occurrence_shard_ready`) from periodic exact `pending`/`oldestCreatedAt` telemetry, at the cost of changing `DeliveryBacklog` semantics and scanner observability behavior.
  3. **Non-goals:** Reordering the index to `(outcome, tenant_id, shard_id, ...)` eliminates the temporary table only by losing shard prefix pruning (falling back to scanning all 100k rows, ~120 ms, slower than current 64-shard V0); changing the shard key from `schedule_id` to `tenant_id` would concentrate a single hot tenant (3D) onto one replica and defeat T4's load-spreading goal.
