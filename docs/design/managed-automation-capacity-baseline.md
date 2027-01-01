# Managed automation capacity baseline

[简体中文](managed-automation-capacity-baseline.zh-CN.md) | [English](managed-automation-capacity-baseline.md)

- **Status:** T0.1 measured locally on MySQL 8.4.6 (READ-COMMITTED), JDK 21.
- **Scope:** Managed fixed-interval `/loop` and schedule definitions handled by the scanner, not route latency.
- **Sampling:** One session, shared Druid pool (32 connections in this run). After one warm-up read per size, time five reads. After one four-thread warm-up tick, collect three batches per configuration. Use four threads per competing scanner. Exclude schema setup, seeding and validation. `firesByScanner` shows the split; `firesPerSecond` measures the batch including executor shutdown, not sustained throughput with the scheduler delay.
- **Reproduction:** Run `mvn -Pmysql-integration -Dqwen.ci.mysql-integration-only=true -Dit.test=ManagedAutomationCapacityMySqlIT -Dmanaged.automation.capacity.enabled=true verify` from `packages/managed-agent-server` with task-owned MySQL properties. Set a new `managed.automation.capacity.output` filename for each run.
- **Non-scope:** Production scheduler changes, `/loop` self-paced wakeup, model execution capacity, and external channel schedulers.

## 1. Problem

Managed Agent already has correctness coverage for automation claims, fences, lost Harness answers, process crashes, and multi-scanner races. It does not have a repeatable real-MySQL measurement of scanner discovery cost, row-pool throughput, or contention when multiple scanners observe the same definitions.

Without that baseline, a change such as `next_fire_at`, scanner decoupling, or partition ownership cannot be evaluated against the current behavior. A synthetic SQL benchmark is insufficient because `AutomationScanner.tick()` also performs row claims, occurrence writes, Harness calls, and settles.

## 2. Current behavior to measure

- `AutomationScanner.scan()` uses a fixed-delay Spring scheduler; the default delay is 10 seconds.
- `AutomationScanner.tick(now)` reads at most `SCAN_LIMIT = 100` armed definitions and at most 100 firing definitions per query.
- Each candidate is submitted to the bounded row executor, and the tick waits for every submitted task before returning.
- `AutomationScheduleQueries.findArmed(...)` filters live, enabled, unblocked definitions whose lease is free or expired, then orders by `gmt_modified, schedule_id`.
- The durable ledger and occurrence uniqueness remain the correctness authority; the fake Harness in this test only provides a deterministic settled response and does not measure model execution.

## 3. T0 goals

1. Measure armed-definition discovery against explicit dataset sizes on MySQL 8.4.
2. Measure one scanner tick with a deterministic Harness response under row-pool sizes 1, 4, and 8.
3. Measure multiple scanners racing on the same due definitions and prove that the baseline still produces one terminal occurrence per logical slot.
4. Emit a machine-readable report that records the environment, test configuration, elapsed times, fired count, maximum connector concurrency, and duplicate/terminal counts.
5. Establish a baseline only; do not set a performance pass/fail threshold before collecting representative CI and production-like results.

## 4. Test design

Add `packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/automation/ManagedAutomationCapacityMySqlIT.java`.

The regular MySQL integration suite checks that a full page of due schedules reserves ten of its 100 slots for initialization. It also checks that a full page of rejected deliveries leaves the next page reachable and that one tenant at its backlog limit cannot prevent another tenant from delivering. Only the capacity benchmark requires `managed.automation.capacity.enabled=true`. Each benchmark run owns one `IsolatedManagedSchemaMySqlTestDatabase`, resets the tenant's schedules and occurrences between samples with new fixtures, then closes the pool before dropping the schema. Each completed tick round or discovery size flushes a cumulative snapshot to `<filename>.jsonl`. Only the final JSON marks success. Neither file is overwritten.

### 4.0 Local observations

Use `-Dmanaged.automation.capacity.schedule-sizes=100,1000,10000,100000` and JDBC `rewriteBatchedStatements=true`. The 100 most recently modified definitions fire every minute; all others fire at noon UTC. At 10:01:01 UTC, median first-page reads took 3.01, 7.21, 48.98 and 674.84 ms. `dueInPage` was 100, 0, 0 and 0 out of `dueTotal=100`. This deliberately adverse ordering measures selection, not eventual loss. Reads do not advance the page.

With 100 due definitions and 5 ms simulated delivery, median batch rates for 1, 4 and 8 threads were 19.3, 72.3 and 129.6 fires/s. Two four-thread scanners in one JVM reached 117.2 fires/s combined. All 12 measured batches had 100 distinct matching deliveries and fired ledger entries. Three samples per configuration do not establish tail latency or scaling across hosts.

### 4.1 Discovery scenario

Seed active Sessions and armed schedules at a fixed timestamp. For each configured dataset size, call `JdbcAutomationLedgerStore.findArmed(now, limit)` with a bounded limit and record elapsed time, returned rows, and row count. This measures the current candidate query; it does not claim rows or imply that a full tick processes more than 100 candidates.

### 4.2 Row-pool scenario

Seed 100 due schedules, create one scanner per configured pool size, and use a deterministic connector that optionally sleeps for a fixed delay before returning `{state: settled}`. Record tick duration, fired count, connector calls, and observed maximum connector concurrency. The test asserts that all 100 occurrences are terminal and that each logical occurrence is fired at most once.

### 4.3 Scanner-race scenario

Seed one batch of due schedules. Start two or more scanners simultaneously against the same MySQL schema. Every scanner may read the same candidate page; the ledger claim/fence guard must decide the winner. Record total ticks, elapsed time, fired count, connector calls, terminal occurrences, and duplicate occurrence count. The test asserts exactly one terminal occurrence per seeded schedule.

## 5. Report contract

The report is written to `packages/managed-agent-server/verification/target` and refuses to overwrite an existing file. The filename is supplied by `managed.automation.capacity.output` and must be a simple `.json` filename.

The top-level report includes:

- `scope`: explicitly says this is a MySQL scanner capacity baseline, not end-to-end model capacity;
- `serverVersion`;
- `datasetSizes`, `poolSizes`, `scannerCount`, `harnessDelayMs`;
- `discovery`, `rowPool`, and `scannerRace` arrays;
- `createdAt` and `durationMs` for each case;
- `fired`, `connectorCalls`, `terminalOccurrences`, `duplicateOccurrences`, and `maxConnectorConcurrency` where applicable.

## 6. Constraints and risks

- H2 is not accepted as evidence for this baseline. If MySQL 8.4 or the required credentials are unavailable, the test remains pending and the report must not be described as a capacity result.
- The fake connector removes provider/model variability. It measures scanner and ledger behavior, not model latency, Harness network latency, or Runtime Worker capacity.
- The current scanner is intentionally unchanged. The first report may expose that the 100-row page and tick-wide join dominate latency; that is a finding for T1/T2, not a test failure.
- The test is opt-in to preserve the normal verification budget and avoid requiring MySQL for ordinary unit tests.

## 7. Validation

Run the focused Java test with the `mysql-integration` profile and a task-specific MySQL database URL. Also run the existing automation unit and MySQL concurrency tests to ensure the new measurement harness does not replace correctness evidence.

Required local checks for this increment are the new focused test when MySQL is available, Java formatting/compile checks, and a diff audit. Full Hosted fault gates remain CI evidence and are not duplicated by this baseline.

## 8. Acceptance criteria

1. The new IT is skipped unless explicitly enabled.
2. It creates and removes only task-owned MySQL schemas.
3. It reports discovery, row-pool, and scanner-race measurements with explicit configuration.
4. It proves one terminal occurrence per seeded logical slot in both pool and race scenarios.
5. It never overwrites a prior report and never labels fake-Harness measurements as model or end-to-end capacity.
6. No production scheduler, schema, route, or dependency is changed by T0.

## 9. Open questions for T1+

- Whether `next_fire_at` can replace the current broad armed scan without weakening watermark, catch-up, gate, or revision semantics.
- Whether scanner ticks should stop joining the entire row batch and instead use a continuously replenished bounded dispatcher.
- Whether logical partitions and shard leases are needed after representative multi-node results, rather than before them. See the [T4 design](managed-automation-sharded-scheduling.md) for V30 partitions with node heartbeats.
