# Managed Agent Acquire-Path Latency: Poll Ticks, JDBC Spans, Repeated Lookups

[English](2026-12-16-managed-agent-acquire-latency.md) | [简体中文](2026-12-16-managed-agent-acquire-latency.zh-CN.md)

Status: implemented on `dev/managed-agent`, pending pre-production measurement.

## Problem

Pre-production traces of DataAgent sessions show roughly 100 ms of Java-side
overhead per Harness request and per tool-session acquisition that is not
spent in any remote call:

- A Harness `/session/:id/load` took 138.9 ms, of which the Harness itself
  spent 0.69 ms. The request waited 78 ms to be pulled and about 45 ms between
  the Harness writing its reply and the Java caller returning.
- A `tool-sessions:acquire` spent 95.5 ms outside its five Worker calls. The
  Broker's own SQL is not traced, so this time cannot be attributed to pool
  waits, statements, or commits.
- Reading the code suggested that the external storage registration is read
  many times per acquisition (an estimate of 16 lookups across three
  verifications).

## Current state

- `HarnessWorkPoll` delivers queued requests to the Harness long poll. A request
  queued on the instance that holds the poll wakes it at once
  (`onRequestQueued`). A request queued on another instance is found only by the
  holder's tick, which ran every 50 ms when these traces were taken and now runs
  every 250 ms on `dev/managed-agent`.
- `HolderWaits` wakes Java callers waiting for a reply or a claim. A reply
  recorded on the caller's instance wakes it at once (`requestAnswered`). A
  reply recorded on another instance is found only by the caller's 50 ms tick.
- The Harness long poll and its replies reach the Java instances through a load
  balancer, so with more than one replica most hops cross instances and pay up
  to one tick plus a query.
- Managed Agent persistence uses `JdbcTemplate` and plain JDBC over a Druid pool
  named `managedAgentDataSource`. Only the host's MyBatis calls are traced.

## Goals

- Cut the cross-instance tick wait on the request and reply paths without
  adding cross-replica messaging.
- Make Managed Agent SQL visible in traces so the remaining Java-side time
  (including about 200 ms of Hook-record transaction time per turn) can be
  attributed before it is optimized.
- Decide the repeated-lookup work from measurement instead of estimates.

Out of scope: changing transaction boundaries, adding a cross-replica
notification channel, and DataAgent-side changes.

## Design

### Poll ticks

- `HolderWaits` ticks every 10 ms instead of 50 ms. Its tick reads nothing while
  no caller waits, and one batched primary-key read serves every waiting caller,
  so the extra reads are bounded by the time callers actually wait.
- `HarnessWorkPoll` ticks every 10 ms. Each tick runs the pending-request read
  (`findPendingBoots`, served by `idx_ma_harness_request_delivery`). The claim
  demand count and the unaddressed-preparation probe run every 25th tick
  (250 ms), keeping their current interval, because claims are rarer than
  requests and the demand count scans more of `ma_session`. If a delivery
  attempt throws, tick-driven pending retries for that waiter back off for
  250 ms so a store or credential outage does not spin `deliver`/`undeliver`
  writes and warnings every 10 ms.
- Every work-poll check, including a poll's first check, the reply-driven
  preparation refresh, and the rerun of a skipped check, runs on the attempt
  executor (now also on base). The tick's single thread only runs the tick, so
  a store read that blocks one check delays neither the tick nor another poll.
- The safety rechecks (5 s), the liveness check (500 ms), and every in-process
  wake are unchanged.

Expected effect: the average cross-instance wait per hop drops to about 5 ms,
from about 25 ms at the 50 ms tick the traces measured (and about 125 ms for
request delivery at the current 250 ms work-poll tick). A Harness request has
two such hops, request delivery and reply, so against the traces it saves about
40 ms when both cross instances.

Cost: while any Harness poll is open, each Java instance runs up to 100
pending-request reads per second instead of 4 (20 at the traced 50 ms tick).
Each read is one indexed lookup bounded by the polling boots. Demand and
preparation reads stay at 4 per second.

### JDBC spans

A Druid filter (`ManagedJdbcTracingFilter`) records client spans for the
Managed Agent pool:

| Span                                                   | Covers                                             |
| ------------------------------------------------------ | -------------------------------------------------- |
| `jdbc.connection.acquire`                              | Borrowing a pooled connection, including pool wait |
| `<OPERATION> <table>`, for example `SELECT ma_storage` | One statement execution                            |
| `COMMIT` / `ROLLBACK`                                  | Ending a transaction                               |

- Attributes: `db.system.name` (the pool's database type), `db.operation.name`,
  `db.collection.name` (extracted with Druid's SQL parser from the statement AST
  — handling function `FROM` clauses such as `EXTRACT`/`TRIM`/`SUBSTRING`,
  CTEs, leading comments, and schema-qualified or quoted table names — and
  failing closed to `jdbc.statement` with no operation/table attributes on
  parse errors or mixed-operation batches). The SQL text and its parameters are
  never recorded.
- Spans start only under an active span. Background ticks, the noise-filtered
  work-poll route, and other untraced work return after a single context check,
  with no SQL parsing or attribute map allocation. The existing sampler governs
  volume.
- The filter is installed only when `qwen.managed-agent.telemetry.enabled=true`,
  by a `BeanPostProcessor` that unwraps and attaches it to the bean named
  `managedAgentDataSource` before initialization (and calls `filter.init` if
  the pool was already initialized). This covers the standalone server,
  `managed-local`, and an embedding host that supplies its own Druid pool
  (directly or wrapped) under that name.
- A host pool that is not Druid, or that was initialized with physical
  connections or cached Druid filter chains inside its factory method, gets
  partial or no span coverage (including acquire, statement, commit, and
  rollback spans) on pre-existing connections and cached chains. Full coverage
  requires the filter to be present before the pool initializes and creates
  filter chains.

### Repeated registration lookups

Measured instead of estimated: a counting registry, run once against the
restart-acquisition case in `ExternalWorkspaceProvisionerTest` and not
committed, shows that one `verifyAcquisition` reads the
registration twice (once to rebuild the saved boot document and once for the
storage evidence check), not five times. Since #20699 pins the Hook's first
acquisition to the warmed binding, an acquisition runs two verifications, which
is four indexed lookups.

Removing the duplicate read would save about two indexed lookups per
acquisition. Doing so means threading the registration through the base
provisioner's boot validation, which every external placement path shares.
That is not justified by a few milliseconds. The change is deferred until JDBC
spans show the lookups are material.

The three Worker-instance reads per provider `observe()` happen in the DataAgent
provider (`ManagedRuntimeClient`), outside this repository, and are tracked
there.

## Risks

- Faster ticks raise the steady read rate on `ma_harness_request`. The reads are
  indexed and small, but deployments with many Java replicas should watch
  database CPU after rollout.
- Statement spans add trace volume on sampled requests. Commit-heavy routes
  such as Hook-record commits can add tens of spans per request.

## Validation

- `ManagedJdbcTracingFilterTest`: spans for pool wait, insert, update, select,
  commit and rollback are children of the active span with the expected
  attributes and no SQL text; Druid AST parsing handles `EXTRACT`/`TRIM`/
  `SUBSTRING` function `FROM` clauses, CTEs, leading comments, and
  schema-qualified or backtick-quoted tables, and fails closed to
  `jdbc.statement` on unparseable SQL or mixed-operation batches; a failed
  statement is marked as an error; no span is recorded without an active span;
  an untraced batch never builds its batch SQL, while a traced one is recorded;
  `ManagedTelemetryConfiguration` installs the filter only on
  `managedAgentDataSource` when telemetry is enabled, skips other Druid beans,
  unwraps wrapped data sources, and initializes the filter for pre-initialized
  pools.
- `HarnessWorkPollCadenceTest`: while a poll is held, the pending-request read
  runs every tick, and the demand and preparation reads run at most once every
  twenty ticks; a failing delivery backs off tick-driven retries while
  pending-request reads continue and recovers once the store succeeds; the tick
  keeps running while a poll's first check is blocked in the store.
- Existing `HarnessWorkPoll*Test`, `HarnessPoolConnectorTest`, and
  `ManagedTelemetryIntegrationTest` pass with the new ticks and filter.
- Pre-production: with two or more replicas, compare the `/load` and prompt
  `queued → delivered` and `replied → returned` gaps before and after, and
  confirm that SQL spans appear under `tool-sessions:acquire` and
  `transactions:commit`.

## Acceptance criteria

- The median cross-instance gap between a Harness reply and its Java caller
  returning is at most 15 ms (from about 45 ms).
- The median gap between queueing a request and the Harness receiving it,
  excluding Harness poll re-arm time, is at most 15 ms.
- A sampled `tool-sessions:acquire` trace shows every Managed Agent SQL
  statement, pool wait and commit as child spans.

## Open questions

- Whether the Hook-record commit time (about 22 ms per commit on the server)
  is lock wait, statement time or commit time. The JDBC spans are meant to
  answer this before any protocol change.
