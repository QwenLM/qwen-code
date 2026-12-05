# Hosted integration-test database isolation

[English](2026-10-20-hosted-it-database-isolation.md) | [简体中文](2026-10-20-hosted-it-database-isolation.zh-CN.md)

## Problem

The `hosted-harness-mysql` profile runs `Hosted*IT` classes sequentially within
each Failsafe fork. Each fork uses one disposable MySQL schema. A class closes its Spring
contexts, but its durable rows remain. The next class's recovery coordinators
therefore discover operations and Turns belonging to earlier classes. Their
Runtime credentials and Workspace mounts belong to a different fixture, so
recovery cannot complete. See [#14850](https://github.com/QwenLM/qwen-code/issues/14850).

Production recovery deliberately spans tenants. Changing its predicates to
accommodate test fixtures would weaken the production coverage.

## Decision

Enable a test-only JUnit extension through service discovery in the
`hosted-harness-mysql` profile. Before each top-level test class, it connects to
the supplied `mysql.url` and truncates every `ma_` base table in that catalog.
It preserves table definitions, indexes, constraints, and `flyway_schema_history`.
The catalog must be a dedicated application catalog; missing and MySQL system
catalogs are refused.

The full Hosted profile requires a MySQL server. Supply a `jdbc:mysql://` URL
and `-Dmysql.user`. The profile sets the JUnit configuration parameter
`qwen.hosted.mysql.isolation` to `true`, which takes precedence over
`-Dqwen.hosted.mysql.isolation=false` on the Maven command line. MariaDB
timings in test budget comments record earlier measurements.

Foreign-key checks are disabled and restored on the same short-lived connection
as the truncation. A cleanup failure fails class setup before Spring or a
recovery scanner starts. Cleaning before class setup also removes leftovers
from a failed earlier class or an earlier invocation.

The profile pins one fork and disables JUnit parallel execution. Existing class
teardowns remain responsible for closing their contexts and child processes.
The extension skips nested class contexts and never runs between test methods,
so a fixture's restart and recovery scenarios retain their durable state.

## Scope and tradeoffs

The extension is inactive in the normal unit suite, `mysql-integration`, and
other profiles. No production query, lifecycle behavior, or migration changes.
The selected database is exclusively disposable test data: all `ma_` rows are
deleted, including Session, Turn, operation, Broker, and automation state.
Unrelated tables are left alone.

Central class setup avoids a cleanup call in every fixture and avoids repeating
schema migrations in a fresh catalog for every class. It relies on sequential
execution and existing resource teardown. Each parallel job needs its own
database and process resources.

## CI shards

The SDK Java workflow uses three Hosted MySQL jobs for Workspace,
Runtime and Session Relay, and Workflow and Extensions. Replaying the original
35-class roster against the successful
[baseline](https://github.com/QwenLM/qwen-code/actions/runs/47022279235)
projects about 41, 38 and 43 minutes of Failsafe execution for these groups.
The estimate excludes job setup, queueing and the auxiliary gates.

Each job checks that the shard manifest assigns every Hosted IT source exactly
once. The report checker produces an exact class-only selector before running
Maven. It then requires that same selector and complete shard coverage in the
Failsafe XML, and rejects other selectors and failed tests. The reusable
workflow succeeds only if all three jobs succeed. An immutable release ref
that predates the manifest runs the complete original suite on the Workspace
job.

Each shard uses its own MySQL container, host port and cgroup. The Workspace
job checks the latency report and runs the O4 gate. The Runtime and Session
Relay job runs the Broker fault gates, and Workflow and Extensions runs the
Hosted admission gates. The auxiliary gates keep running after a failed
Hosted verification when their setup succeeded. Each job uploads its Hosted
reports before an auxiliary Maven clean can remove them.

## Validation and acceptance

- Two independent Hosted classes each create a pending CLOSE operation. Each
  recovery scan must return only that class's tenant, in either execution order
  and on repeated runs against the same database.
- Regression coverage must verify operation and Turn cleanup, preservation of
  Flyway history and schema validation, and retention of state inside a class.
- Verify the profile activates the extension automatically and keeps execution
  sequential. Run module verification and the CI profile contract tests.
- Compare the combined Failsafe class, case and skip identities to the unsharded
  suite at the same source revision. Check that each auxiliary gate runs once.
- The complete Linux/cgroup Hosted fault suite remains CI validation; a macOS
  MySQL regression run does not establish those process-recovery guarantees.
