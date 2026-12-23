# Managed Turn Dispatch Lease on Database Time

[English](2026-12-01-managed-turn-lease-database-clock.md) | [简体中文](2026-12-01-managed-turn-lease-database-clock.zh-CN.md)

Status: implementation design, 2026-12-01. Baseline: `main` at `ab43967b27`. Fixes #14248; one of the multi-replica gaps tracked in #18945.

## 1. Problem and current state

`ma_turn.dispatch_lease_until` and `ma_turn.retry_after` are epoch-millisecond `BIGINT` columns. Every write and comparison of them uses the Java instance's `Clock` bean:

- `findDispatchable`, `findRuntimeRecoveryParked` and `findPullHeldCancels` take `now` from `HarnessCoordinator.recoverExpiredTurns`, which passes `clock.millis()`.
- `claimTurn`, `renewTurn` and the Harness hand-offs stamp `clock.millis() + lease`, and their predicates compare with `clock.millis()`.
- The owner guards compare `dispatch_lease_until` with `clock.millis()`, either in SQL (`markSubmissionAttempted`, `recordAdmission`, terminal writes and others) or in Java after a locked read (`bindHarness`, `recordRecoveryAdmission`, `retractContinuationOutput`, `parkTurnForAction` and others). Two control-plane checks do the same: the Runtime preparation loop in `HarnessCoordinator.prepareRuntime` and `HarnessEventIngest.requireOwned`.
- `HarnessCoordinator` computes `retry_after` as `clock.millis() + delay` and passes the absolute value to `scheduleTurnRetry`, `deferTurnRetry` and `parkTurnForRuntimeRecovery`. The store computes it the same way in `markTurnRecoveryBlocked`, `requestRecoveryRecheck` and `paceHeldCancel`.

The Session writer lease, `ma_operation` claims, Harness pull claims and Runtime Broker leases already use database time. With several Java instances, an instance whose clock runs ahead by more than the 60-second lease reads live claims as lapsed and takes Turns over. One whose clock runs behind stamps leases that are already lapsed, and it holds other instances' lapsed claims as live for the length of its skew. #14248 records a real two-node reproduction.

## 2. Goals and scope

Goals:

- Every write, renewal, scan predicate and owner guard on `ma_turn.dispatch_lease_until` and `ma_turn.retry_after` uses database time.
- No extra database round trip for statements that already write or scan these columns.
- No schema change.

Out of scope, recorded for follow-up:

- Other leases that still take Java time from their callers: Session message relay, child Workspace, automation ledger, channel delivery claims and Session worktree claims. Done in [2026-12-22-managed-claim-database-clock](2026-12-22-managed-claim-database-clock.md).
- The pull claim deadline, which compares `ma_turn.gmt_create`, stamped by the accepting instance, with the dispatching instance's clock.
- `wake_seal_parked_until`, which the Harness supplies and `parkTurnForAction` copies into `retry_after`.
- `gmt_modified` and event timestamps, which are not lease inputs and keep their current source.

## 3. Design

### 3.1 SQL statements

Statements that write or compare the two columns use `ManagedSchemaTime.SQL_NOW`, which is the database time in epoch milliseconds, inline instead of a bound Java time:

- Lease write: `dispatch_lease_until = SQL_NOW + ?`, bound to the lease length in milliseconds.
- Expiry predicate: `dispatch_lease_until < SQL_NOW`. Liveness guard: `dispatch_lease_until >= SQL_NOW`.
- Retry: `retry_after = SQL_NOW + ?`, bound to the delay; due predicate `retry_after <= SQL_NOW`.

The `status` prefix of `idx_ma_turn_dispatch (status, dispatch_lease_until, gmt_modified)` still bounds the dispatch scan to active Turns. `EXPLAIN` on MySQL 8.4 shows whether the lease bound narrows it further (§6). The wake scan uses the same pattern. `JdbcWorkspaceExecutionStore` already compares `ma_turn.dispatch_lease_until` with `SQL_NOW`, which mixed the two clocks until now.

### 3.2 Checks after a locked read

Methods that read the Turn row `FOR UPDATE` and then decide in Java compare the lease with `AgentStoreRows.lifecycleDatabaseTime()`. That is a table-less `SELECT`, already used by lifecycle code, on the same connection. A shared helper checks the owner first, so no time is read when another owner holds the Turn.

### 3.3 Contract changes

`TurnExecutionStore` changes as follows:

| Method                       | Before                  | After                                    |
| ---------------------------- | ----------------------- | ---------------------------------------- |
| `findDispatchable`           | `(long now, int limit)` | `(int limit)`                            |
| `findRuntimeRecoveryParked`  | `(long now, int limit)` | `(int limit)`                            |
| `findPullHeldCancels`        | `(long now, int limit)` | `(int limit)`                            |
| `scheduleTurnRetry`          | absolute `retryAfter`   | `retryDelayMillis`                       |
| `deferTurnRetry`             | absolute `retryAfter`   | `retryDelayMillis`                       |
| `parkTurnForRuntimeRecovery` | absolute `retryAfter`   | `recheckDelayMillis`                     |
| `databaseNow()`              | none                    | new: database time in epoch milliseconds |

The retry methods keep a `long` parameter, so callers pass the delay they already compute. `databaseNow()` follows `ChannelInstanceStore.databaseNow()`. Only the two control-plane checks in §1 use it.

## 4. Design decisions

| Decision         | Choice                                        | Rationale                                                                                                         |
| ---------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Time source      | Database time                                 | The house lease pattern. One authority for every instance                                                         |
| Column type      | Keep epoch-millisecond `BIGINT`               | No schema change. `SQL_NOW` yields the same unit with millisecond precision                                       |
| Statements       | `SQL_NOW` inline                              | No extra round trip; scan and claim counts are unchanged                                                          |
| Java-side checks | One table-less `SELECT` after the owner check | The decision needs a value in Java. The cost is limited to Turn transitions, preparation polls and ingest batches |
| Retry parameters | Delay in milliseconds, still `long`           | The store owns the time. Callers and mocks keep their parameter type                                              |
| Timestamps       | `gmt_modified` and events unchanged           | They are not lease inputs. Changing them would mix time sources within one Turn's events                          |
| Clock-sync rule  | Not added                                     | Database time removes the dependency instead of policing it                                                       |

## 5. Risks and constraints

- **Mixed versions.** During a rolling upgrade, old instances still use Java time. Behavior matches today while clocks agree. Upgrade every instance before relying on the fix.
- **Precision.** `SQL_NOW` has millisecond precision, the same unit as the stored values. Existing rows stay valid.
- **Extra reads.** One table-less `SELECT` runs per locked-read Turn transition, per Runtime preparation poll and per ingest batch. These paths already read or write rows in the same request.

## 6. Validation and acceptance

- H2 tests with the Java clock offset by +10 and -10 minutes from the database. Scan, claim, renewal, owner guards, retry scheduling and the Java-side checks all follow database time:
  - a live claim is neither scanned nor claimed by the ahead instance;
  - a lease stamped by the behind instance stays live;
  - a lapsed lease becomes claimable once the database time passes it.
- Existing tests that moved the Java clock to expire a lease now age the row in SQL.
- MySQL 8.4: the affected `mysql-integration` cases in CI, plus `EXPLAIN` of the dispatch scan showing a range scan on `idx_ma_turn_dispatch`.
