# Managed automation sharded scheduling

[简体中文](managed-automation-sharded-scheduling.zh-CN.md) | [English](managed-automation-sharded-scheduling.md)

- **Status:** T4, local integration on the V28 scanner. Release validation pending.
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

Drain older writers before migrating. V30 is not marked compatible. The backfill and index creation require a maintenance window sized for the ledger. Old writes default to shard 0 and can skew admission. Enable all scanners together after migration. To stop partitioning, turn the flag off on all upgraded replicas; do not downgrade the catalog. With both automation and sharding enabled, startup requires `lease` to exceed `scan-delay`. Allow several scan intervals per lease to cover query time and avoid unnecessary churn.

## 4. Verification and acceptance

- Upgrade a populated V28 database on H2 and MySQL 8.4. Preserve watermarks, hints, fences and occurrence keys. Verify schedule and occurrence shard agreement and the new table contract. Cover the V29 upgrade and refusal of V30 by V29 binaries. Leave V1 through V29 untouched.
- For a common snapshot, check deterministic coverage without gaps or overlaps, including more than 256 nodes. With different snapshots, tolerate overlaps but require complete coverage among live scanners. Test disabled and single-node operation, separated due and cold candidates, local pressure, recovery, cursor wrap and progress past a rejected page during churn.
- Force one scanner’s backlog query to fail across membership expiry. Verify its peer fires the slot once and the recovered scanner rejoins.
- Run two scanners against the same database, hold a delivery, expire its owner and replay the late callback. Require one logical delivery and no stranded firing decisions. Distinguish database tests with a fake Harness from real Hosted process tests.
- The open performance question is how much partitioning reduces reads under real tenant skew and churn. Do not infer multi-host throughput from functional tests.

## 5. Local query evidence

MySQL 8.4.6, READ-COMMITTED, JDK 21, one host. Seed 100,000 schedules (100 due, the rest one minute ahead) with one firing occurrence per schedule, ten schedules per tenant and every other retry ready. Run `ANALYZE TABLE` on both tables. Apply the production assignment to `node-a` through `node-d` and query each set sequentially. Their 64/63/56/73 shards returned 100 distinct due schedules without overlap; the pending and ready totals were 100,000 and 50,000. These are four logical owners, not four load-generating machines.

| Read (one warm-up, median of seven JDBC calls) | All 256 shards | `node-a`, 64 shards |
| ---------------------------------------------- | -------------: | ------------------: |
| Due discovery, page limit 100                  |        4.44 ms |             4.40 ms |
| Grouped backlog                                |       76.31 ms |            62.53 ms |
| Recovery, page limit 100                       |      812.16 ms |           190.56 ms |

`EXPLAIN ANALYZE` showed 12,402 schedule lookups for recovery on `node-a` versus 50,000 unfiltered. Backlog scanned 24,711 rather than 100,000 index entries but still grouped 9,398 tenants in a temporary table. Both due queries used the V28 index and examined 100 candidates; the node returned 18. This does not measure aggregate throughput, failover time or migration duration.
