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

Drain older writers before migrating. V30 is not marked compatible. The backfill and index creation require a maintenance window sized for the ledger. Violating the drain contract causes more than admission skew: a pre-V30 writer omits `shard_id`, so MySQL fills `DEFAULT 0`. New schedules inserted by that writer land on shard 0 together with their occurrences (skewing shard 0), whereas any `firing` occurrence written for an existing non-zero-shard schedule gets `o.shard_id = 0` while `s.shard_id <> 0`. Because `findFiringSchedules` filters both sides of the semi-join (`o.shard_id` and `s.shard_id`) and nothing rewrites `ma_schedule_occurrence.shard_id` afterwards, any replica whose snapshot includes only one of those two shards cannot match both sides in recovery. While a multi-replica snapshot splits shard 0 and `s.shard_id` across replicas, that `firing` occurrence is missed by `findFiringSchedules` for every scanner in the snapshot and can remain stranded if nothing else selects the schedule (for example a disabled or retired schedule whose only ready occurrence is that mismatched row). It is not permanently isolated: if due or cold discovery selects the schedule, or another shard-aligned ready occurrence makes recovery select it, the scanner's per-schedule firing lookup (`findFiring`) reads all retry-ready rows without a shard predicate and retries the mismatched row. Otherwise, with no automatic rewrite it stays stranded until sharding is turned off, a scanner falls back to single-active unfiltered discovery, membership changes so one replica owns both shard 0 and `s.shard_id`, or an operator repairs the mismatch. Enable all scanners together after migration. To stop partitioning, turn the flag off on all upgraded replicas; do not downgrade the catalog. With both automation and sharding enabled, startup requires `lease` to exceed `scan-delay`. Allow several scan intervals per lease to cover query time and avoid unnecessary churn.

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
- Verify on MySQL 8.4 that, with the mismatched `firing` occurrence (`o.shard_id = 0` on a schedule whose non-zero shard belongs to a different replica) as the only ready occurrence and the schedule not eligible for due or cold discovery, `findFiringSchedules` returns 0 rows across all four sharded owners while unfiltered recovery returns 1 row and a replica owning both shard 0 and the schedule's shard sees 1 row; also verify that selecting the schedule through due or cold discovery or another shard-aligned ready occurrence causes the scanner's per-schedule firing lookup to retry the mismatched row, and that the targeted `firing` repair `UPDATE` makes the owning replica see it in `findFiringSchedules` immediately.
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

| Workload on `ma_schedule`                                                             | `findArmed(100)` ALL / `node-a` | Cold `LIMIT 10` ALL / `node-a` (FORCE `scan_shard`) | Cold `LIMIT 100` ALL / `node-a` (FORCE `scan_shard`) | `node-a` default plan (`EXPLAIN ANALYZE` rows read)                                                 |
| ------------------------------------------------------------------------------------- | ------------------------------: | --------------------------------------------------: | ---------------------------------------------------: | --------------------------------------------------------------------------------------------------- |
| 2A: 50k all-cold, uniform `gmt_modified`                                              |            9.01 ms / `12.45 ms` |                   1.59 ms / `2.52 ms` (`125.86 ms`) |                    3.68 ms / `7.64 ms` (`123.28 ms`) | `idx_ma_schedule_scan_init` early stop (42 / 396 rows)                                              |
| 2B: 100k all-cold, uniform `gmt_modified`                                             |             4.66 ms / `9.06 ms` |                   1.46 ms / `2.66 ms` (`245.23 ms`) |                    2.71 ms / `6.16 ms` (`266.36 ms`) | `idx_ma_schedule_scan_init` early stop (42 / 396 rows)                                              |
| 2C: 100k mixed (50k cold + 50k future), uniform `gmt_modified`                        |             3.74 ms / `8.05 ms` |                   1.23 ms / `2.92 ms` (`171.52 ms`) |                    3.23 ms / `5.12 ms` (`154.21 ms`) | `idx_ma_schedule_scan_init` early stop (36 / 374 rows)                                              |
| 2D: 100k all-cold, worst-case skew (`node-a` 25,001 owned newest behind 74,999 peers) |           4.67 ms / `574.58 ms` |                 1.09 ms / `673.36 ms` (`260.36 ms`) |                  2.37 ms / `544.73 ms` (`288.47 ms`) | `idx_ma_schedule_scan_init` skip-scan (74,999 peers + 10 / 100 matches = 75,009 / 75,099 rows read) |
| 2E: 100k mixed (100 due + 1k cold + 98.9k future), uniform                            |            5.86 ms / `11.02 ms` |                     1.21 ms / `6.24 ms` (`6.18 ms`) |                      2.83 ms / `6.97 ms` (`6.25 ms`) | `idx_ma_schedule_scan_shard` + Top-N sort (248 rows for both)                                       |

Key findings and decision:

- **Uniform large cold sets (2A–2C):** MySQL 8.4 automatically chooses V28 `idx_ma_schedule_scan_init`, scans in `gmt_modified, schedule_id, tenant_id` order, filters `shard_id` after table lookup, and stops early as soon as 10 or 100 rows match (36–42 rows for `LIMIT 10`, server time `0.33–0.45 ms` on `node-a`; 374–396 rows for `LIMIT 100`, server time `3.6–4.1 ms`). Forcing V30 `idx_ma_schedule_scan_shard` reads all 12,500–25,001 owned cold rows and runs a Top-N filesort, regressing latency by 16×–92× (`123–266 ms`).
- **Small cold sets (2E, routine creates/cron edits):** When only 1,000 rows are cold, the optimizer automatically switches to `idx_ma_schedule_scan_shard` (`EXPLAIN` confirms 248 owned rows sorted in ~2.3 ms server time; JDBC median `6.24–6.97 ms`).
- **Worst-case skew tail (2D):** When tens of thousands of cold rows exist and another replica's shards hold all the oldest `gmt_modified` timestamps, `idx_ma_schedule_scan_init` still wins cost estimation; it passes 74,999 peer rows before reaching the owned rows, examining 75,009–75,099 rows in total for the two limits (`545–673 ms` JDBC median; even forcing `idx_ma_schedule_scan_shard` costs `260–288 ms` for 25,001 rows + Top-N sort). In live operation, peers concurrently initialize those oldest cold rows and move them out of `next_fire_at IS NULL`, so sustained 2D skew requires both a mass hint reset and prolonged peer lag.
- **Decision:** Keep the cold-branch SQL unchanged with no new migration and no index hint (a hint toward `idx_ma_schedule_scan_shard` would severely regress uniform large cold sets). A disposable diagnostic adding `(state, is_enabled, shard_id, next_fire_at, gmt_modified, schedule_id, tenant_id)` on 2D was still not selected by the MySQL 8.4 optimizer (it kept `idx_ma_schedule_scan_init`, `569–596 ms` on `node-a`), so adding that index alone would not fix the skew without also solving plan selection. Only if production ever needs sustained fast recovery from a mass hint reset under severe per-shard `gmt_modified` skew should a future change evaluate an explicit shard-scoped cold-scan strategy or optimizer-aware migration, weighing its write, storage and uniform-workload costs.

### 5.3 T4.1 `deliveryBacklog` no-migration A/B evaluation

Same single-host MySQL 8.4.6, `READ-COMMITTED`, JDK 21, `DruidDataSource` pool, `ANALYZE TABLE ma_schedule_occurrence` before each dataset, four logical owners (`node-a` holds 64 shards). Every equivalent candidate returns an identical `DeliveryBacklog` (verified field-by-field for `pending`, `oldestCreatedAt`, `readyPressure`, and `byTenant` against V0 at both `capacity=104` and `capacity=2` on all six workloads, plus an empty-table case), measured with one warm-up and median of seven end-to-end JDBC calls (including reverse-order confirmation on V0/V1c/V0-big/V3 to rule out cache-order bias):

- **V0 (current):** `GROUP BY tenant_id` over `idx_ma_occurrence_shard_backlog` (`Covering index range scan` + MySQL `Aggregate using temporary table`).
- **V1 / V1c:** `GROUP BY shard_id, tenant_id` (streaming `Group aggregate` over `idx_ma_occurrence_shard_backlog`, eliminating the MySQL temporary table) plus Java per-tenant merge (`V1`: two `HashMap<String, Long>`; `V1c`: single `HashMap<String, long[]>`).
- **V0-big (diagnostic, MySQL-only):** `SELECT SQL_BIG_RESULT ... GROUP BY tenant_id` (forces filesort + streaming aggregate instead of TempTable; not portable to H2).
- **V2:** Two-stage derived table (`GROUP BY shard_id, tenant_id` materialized, then outer `GROUP BY tenant_id`).
- **V3:** Unaggregated covering index scan (`SELECT tenant_id, gmt_create, next_retry_at`) aggregated in Java.
- **V5:** Coalesced contiguous `shard_id` predicates (`BETWEEN`/`=`) with `GROUP BY shard_id, tenant_id`.
- **V4-diag (non-equivalent breakdown):** Single-row SQL summary wrapping V0 to isolate MySQL temporary-table cost from JDBC row transfer.

| Workload (`node-a` 64 shards, ~25k rows except 3F)   | V0 ALL (256) | **V0 current** (fwd / rev) |   **V1 / V1c fwd / V1c rev** | **V0-big** (fwd / rev) |   **V2** | **V3** (fwd / rev) |   **V5** | V4-diag (1 row) | `node-a` rows → V0 groups / V1 groups |
| ---------------------------------------------------- | -----------: | -------------------------: | ---------------------------: | ---------------------: | -------: | -----------------: | -------: | --------------: | ------------------------------------: |
| 3A: 100k firing, 10k tenants (10/tenant, T4 primary) |     75.95 ms |       `58.51` / `54.65 ms` | 60.64 / `56.11` / `57.61 ms` |     85.63 / `55.89 ms` | 84.77 ms | 40.06 / `38.08 ms` | 75.50 ms |        53.39 ms |           25,015 → `9,571` / `25,015` |
| 3B: 100k firing, 1k tenants (100/tenant)             |     70.17 ms |       `44.93` / `56.43 ms` | 58.88 / `60.43` / `56.36 ms` |     59.84 / `46.97 ms` | 72.33 ms | 50.13 / `44.95 ms` | 78.77 ms |        43.17 ms |           25,012 → `1,000` / `25,012` |
| 3C: 100k firing, 100 tenants (1k/tenant)             |     70.20 ms |       `51.82` / `44.03 ms` | 43.27 / `33.93` / `38.91 ms` |     48.76 / `50.76 ms` | 38.12 ms | 40.67 / `42.50 ms` | 74.10 ms |        45.52 ms |              24,994 → `100` / `6,400` |
| 3D: 100k firing, 1 tenant (100k/tenant hotspot)      |     84.60 ms |       `54.91` / `61.20 ms` | 24.48 / `25.68` / `23.31 ms` |     68.42 / `42.48 ms` | 23.72 ms | 36.60 / `35.45 ms` | 42.26 ms |        37.41 ms |                   25,004 → `1` / `64` |
| 3E: 100k firing skewed (1 hot 50k + 5k tenants × 10) |     76.70 ms |       `65.07` / `78.61 ms` | 49.59 / `44.14` / `46.64 ms` |     55.45 / `50.22 ms` | 58.30 ms | 41.81 / `44.66 ms` | 81.39 ms |        45.71 ms |           25,007 → `4,787` / `12,571` |
| 3F: 1k firing, 200 tenants (light load)              |      2.35 ms |         `2.49` / `2.08 ms` |    3.21 / `3.32` / `2.10 ms` |       3.16 / `2.80 ms` |  3.38 ms |   1.75 / `1.88 ms` |  3.59 ms |         2.18 ms |                   254 → `158` / `254` |

Root cause and A/B analysis:

- **Why the temporary table is hard to beat without changing the schema or contract:** Because `shard_id` is derived from `schedule_id` rather than `tenant_id` (intentionally spreading a single hot tenant across all replicas), a tenant's schedules span multiple shards. On 3A (10 schedules per tenant), `node-a` scans only 25% of rows (25,015 of 100,000) but still touches 95.7% of all tenants (9,571 of 10,000; analytical expectation `1 - 0.75^10 = 94.37%`). `EXPLAIN ANALYZE` on 3A (`15.4 ms` covering range scan, `19.3 ms` after filter, `42.1–43.4 ms` through TempTable aggregation and scan), `V4-diag` (`53.39 ms` for 1 returned row), and 3C (`44.03–51.82 ms` for only 100 returned rows) confirm that MySQL server scan and temporary-table aggregation dominate over returning the grouped rows.
- **Why `V1`/`V1c` (`GROUP BY shard_id, tenant_id`) does not win on the primary 10k-tenant hotspot:** Although `EXPLAIN ANALYZE` confirms V1 eliminates the temporary table and streams `Group aggregate` (3A server aggregation `28.2 ms`), `(shard_id, tenant_id)` produces almost zero compression on 3A and 3B (25,015 groups instead of 9,571 on 3A; 25,012 groups instead of 1,000 on 3B — 2.6× to 25× more JDBC rows). On loopback V1/V1c roughly matches V0 on 3A (`56.1–60.6 ms` vs `54.7–58.5 ms`) while transferring 2.6× more rows, so over a real network it is a regression risk; it wins on low tenant counts (3C/3D) or strong skew (3E, where 4,787 visible tenants exceed 3B's 1,000 but one hot tenant contributes half the rows); in those three cases grouped output compresses from ~25k raw rows to 6,400 / 64 / 12,571 groups.
- **Why `V3` (raw covering scan) is rejected:** On loopback V3 can be faster in some runs (e.g., 3A `38.1–40.1 ms` vs V0 `54.7–58.5 ms`; 3D `35.5–36.6 ms` vs `54.9–61.2 ms`; 3E `41.8–44.7 ms` vs `65.1–78.6 ms`) because it skips server-side aggregation, but it is rejected because it ships every raw `firing` row to the JVM with zero SQL-side reduction (25,015 rows instead of 9,571 on 3A; 25,004 instead of 1 on 3D; 24,994 instead of 100 on 3C). Across a real network, that raw row transfer and JVM-side reduction scale linearly with backlog size and become an unbounded wire-memory risk.
- **Why `V2`, `V0-big`, and `V5` are rejected:** V2 double-materializes when inner groups do not shrink, regressing 3A (`84.77 ms`) and 3B (`72.33 ms`) despite winning on low-cardinality 3C/3D; `V0-big` is MySQL-specific and mixed on 3A (`55.89–85.63 ms` vs V0 `54.65–58.51 ms`); coalescing ranges (`V5`) regresses most workloads (`75.50–81.39 ms` on 3A/3B/3E, `74.10 ms` on 3C, `3.59 ms` on light-load 3F), because MySQL's range optimizer already builds a sorted range array from `IN (...)`.

Decision and future architectural options:

- **Decision (T4.1):** **Keep `AutomationScheduleQueries.deliveryBacklog` unchanged.** No zero-migration SQL rewrite achieves a verified, workload-safe speedup on MySQL 8.4 while preserving H2/MySQL semantic equivalence and bounded wire transfer. Under normal light load (3F: 1,000 firing rows), the current query takes `2.1–2.5 ms`; even under an extreme 100k-row backlog, `55–59 ms` per scan on `node-a` (`76 ms` across all 256 shards) remains a small fraction of the default 10-second `scan-delay` and smaller than the `190.56 ms` T4 baseline recovery scan.
- **Future options if sustained multi-ten-thousand `firing` backlogs ever make `deliveryBacklog` a real bottleneck:**
  1. **Materialized shard/tenant backlog counters (new Flyway migration):** Maintain per-`(shard_id, tenant_id)` pending counts atomically inside occurrence admission/settlement transactions so backlog reads scale with active tenants rather than raw `firing` rows. Trade-off: adds write amplification and row-lock contention on hot tenants, and cannot directly represent clock-dependent `readyPressure` (`next_retry_at <= now`) without additional retry-bucket tracking or fallback reads.
  2. **Decoupled admission pressure check vs. observability metrics (contract change):** When owned `readyPressure` already reaches `2 * capacity`, `AutomationScanner` does not call `findArmed()`. A future design could separate bounded saturation detection (for example, bounded probing over `idx_ma_occurrence_shard_ready`) from periodic exact `pending`/`oldestCreatedAt` telemetry, at the cost of changing `DeliveryBacklog` semantics and scanner observability behavior.
  3. **Non-goals:** Reordering the index to `(outcome, tenant_id, shard_id, ...)` eliminates the temporary table only by losing shard prefix pruning, so a 64-shard query would still scan all tenants' `outcome = 'firing'` entries before filtering shard IDs (the ~76 ms figure in 3A is the unfiltered V0 `ALL` reference, not a measurement of the reordered index with the 64-shard filter); changing the shard key from `schedule_id` to `tenant_id` would concentrate a single hot tenant (3D) onto one replica and defeat T4's load-spreading goal.
