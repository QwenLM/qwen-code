# Reduce Managed Agent Java CI time

[English](2026-12-14-managed-agent-java-ci.md) | [简体中文](2026-12-14-managed-agent-java-ci.zh-CN.md)

## Test ownership

JUnit discovers inherited test methods in every concrete subclass. Sharing a
database setup through a test class repeated the same assertions and database
initialization. Move the shared setup into test-free fixtures. Keep the
existing database lifecycle, per-class JVM isolation and CI selectors.

| Test family           | Owner of the shared cases                                            | Fewer H2 runs | Fewer MySQL runs |
| --------------------- | -------------------------------------------------------------------- | ------------: | ---------------: |
| Workspace files       | `WorkspaceFileStoreTest` and `WorkspaceFileMySqlIT`                  |             0 |               26 |
| Recovery settlement   | `RecoverySettlementStoreTest` and `RecoverySettlementStoreMySqlIT`   |             6 |                6 |
| Publication retention | `ToolPublicationCollectorTest` and `ToolPublicationCollectorMySqlIT` |            48 |               24 |

Both workspace read suites and the lock and resource collection suites keep
their own tests. For retention, run `-Dtest=ToolPublicationCollectorTest`
locally. It inherits all 24 cases from the now abstract
`ToolPublicationRetentionStoreTest`. The O4 MySQL and OSS gates still inherit
the collector suite. Keep the real database, MQ, restart and fault cases
that exercise different behavior.

## Hosted shard balance

In nine sampled runs where all three Hosted shards succeeded, median job
times excluding queueing were 89.47 minutes for workspace, 67.28 for
runtime-relay and 85.32 for workflow-extensions. In [one run](https://github.com/QwenLM/qwen-code/actions/runs/49099421249/job/151036832663),
`HostedPublicWorkspaceIT` alone took 3,242 seconds.

Move the independent O4 MySQL gate and report upload to runtime-relay.
Keep a fresh O4 database, the workspace latency producer and check together,
and the unsharded workspace fallback for older releases. If Hosted verification
fails after setup, O4 must still run unless the workflow is cancelled.

Give `HostedPublicWorkspaceIT` its own fourth shard. Move the session relay
fault, shell lifecycle recovery and automation fault classes to workspace.
The replay uses all 36 original classes. A manifest-only edit selects background
coverage for the full suite on approval. Older release refs retain their
three-shard or single-job layout.

Replaying the O4 move alone puts the median longest Hosted job at 85.32
minutes. Four shards project 65.58 minutes, adding 13.63 Hosted runner
minutes per run. Scale the measured class times from the linked run to each
sample's verification step after subtracting fixed Maven overhead. Give the
new job the median start time and setup cost of its peers. Extra queueing
and contention on the runner pool could reduce the benefit.

## Reduce repeated Hosted work

Only the pull-only close and delete case shortens the successor's idle
timeout from 60 to 5 seconds. Both sessions must reach `RELEASED` first.
For normal, crashed-worker and shell-profile close, keep one real file
turn per API surface and check the workers, history, files and release
receipts. These three setups now expect 24 model requests in total,
down from 76. The dedicated file and approval tests still run the full
permission, replay and cancellation flows.

Check cancellation and its same-key retry on one run, including the
operation ID and replay flag. Scan an empty schedule table and then
trigger a definition with the same Spring process. Keep independent
processes for the crash tests.

The ordinary MySQL job runs 19 cleanup cases in `CleanupRetentionMySqlIT`
and all six rounds of `ConcurrentTurnBurstMySqlIT`. Give the burst its own
database on the assigned fork, including the lock monitor, and close the
Spring context before dropping it. The two remaining cases in
`HostedCleanupRetentionMySqlIT` use their own fixtures and no longer
initialize the inherited database. Each of the 35 remaining Hosted
classes belongs to exactly one shard. Check both jobs' reports, including
the Linux-only close cases, before comparing completion times. The replay
above predates these changes.

## Unit and H2 concurrency

In the CI deduplication profile, let two test classes run concurrently in
Surefire's default execution. Keep one fresh JVM per class, with each heap
capped at 25% of available memory. The SQL guard scans each module's
`src/main/java` to avoid transient files in other forks' build directories.
The separate native producer execution and local defaults stay unchanged.

Only four of the nine samples had all 12 SDK Java jobs pass. Keeping the
other jobs' observed finish times, the fourth shard alone advances the
last finish by a median of 1.03 minutes over the O4-only plan. At an assumed
1.5× speedup for the default Surefire test classes, the projected gain is
14.55 minutes. Use their [observed share](https://github.com/QwenLM/qwen-code/actions/runs/49145605812/job/151208556692)
of the Maven step (81.95%) and leave compilation, fork startup and other
steps unchanged. These estimates exclude gains from removing duplicate cases.

## Ordinary MySQL integration

In [one CI run](https://github.com/QwenLM/qwen-code/actions/runs/49099421249/job/151036832738),
112 classes reported 1,947 cases including seven skips. The class times add
up to 106.8 minutes over 55.2 minutes of execution. Both forks were busy.
On a local MySQL 8.4.11 sample, the same 100 cases passed in 129 seconds
with two forks and 197 seconds with three.

Split ordinary MySQL across two CI jobs. Each keeps two Failsafe JVMs and
one MySQL instance per JVM because lock tests read server-wide deadlock
counters. Derive whole-class selectors from source. Assign the 58 classes
under `com.alibaba.qwen.code.managedagent.persistence` to persistence and
the remaining 56 to integration, including the 20 cases moved from Hosted.
Keep the packaging and opt-in exceptions. Run embedding checks once. Use
distinct container and artifact names. Older refs without the selector run
the full suite in integration and skip persistence.

Check the exact selector recorded in each XML report. Fail on missing,
fully skipped, failed or unexpected classes. Compare the union against
the ordinary source roster. In Linux CI compare method names, parameter
indexes and skips with the unsplit run. Track the additional build, runner
queueing and host contention alongside the last shard's completion time.

## MySQL test content

The inherited quarantine case replaced its MySQL publication with an H2
fixture before the first projection was checked. Create only the quarantined
publication on the selected data source. Read the item ID from that same
session and check the data source, HTTP response and persisted quarantine flag.

The 24 tool detail cases read committed journal messages. Seed a real session,
turn and materialized tool call without publishing artifacts. Preserve the
two journal transactions, workspace grants, byte limits and integrity checks.
Keep publication, projection and artifact reads in the artifact cases. Give
each tool detail case its own data and application objects.

Move 12 rule checks from eight database suites into database-free tests.
Each rule must still run once. Keep the SQL, concurrency and rollback tests
on both engines. Compare the same selected MySQL methods before and after
and check the H2 and MySQL reports for all 37 API cases. Full Linux CI must
confirm the remaining integration coverage and elapsed time.

## MySQL schema reuse

The two Workspace lifecycle suites and 38 other suites explicitly opt in
to serial execution of inherited cases within each class. The suites cover
API reads, broker drain, publication, workspace, journal and store contracts.
Each class owns a randomly named database created on first use. Before
each subsequent inherited case, delete the rows from every table in
`ManagedSchemaContract.TABLES` in one committed transaction scoped to that
database. Fail setup on cleanup errors. Each case gets a fresh data source,
stores and session. The baseline has no seed rows or foreign keys. These
cases use business keys and do not require auto-increment values to restart.

Initialize and validate the shared schema once in the test extension. Five
suites retain initialization in their existing fixtures, which validate the
catalog again on reuse. Preserve the original database collation and create
fresh H2 schemas in the H2 data source factories. The drain fixture acquires
its data source during construction, so acquisition is lazy.

Methods declared directly by the MySQL classes still get their own databases
for races, locking, snapshots, time zones and triggers. Keep dedicated schema
and migration tests, multi-database fixtures and Spring-managed databases
outside this extension. The extension never clears the configured admin
database. Compare identical selections by method and parameter, count
database creation and removal, and compare class times on two independent
MySQL 8.4 instances. Verify rollback on a failed reset, isolation from an
unrelated table of the same name and cleanup after the class.

## Validation

Compare Surefire reports by method and parameter index, including skips.
Run the affected MySQL cases on MySQL 8.4. In full CI, check that every
integration class still reports, that exactly one shard runs and uploads O4,
and that the latency check receives its baseline. Verify the native producer
tests and coverage reports, and track peak memory, queue time, runner minutes,
the longest Hosted job and the final Java completion time.
