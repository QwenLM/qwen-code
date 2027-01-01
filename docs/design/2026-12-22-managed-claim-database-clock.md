# Managed Relay, Workspace, Automation and Channel Claims on Database Time

[English](2026-12-22-managed-claim-database-clock.md) | [简体中文](2026-12-22-managed-claim-database-clock.zh-CN.md)

Status: implementation design, 2026-12-22. Baseline: `main` at `a0e6306219`. Completes the follow-up that [2026-12-01-managed-turn-lease-database-clock](2026-12-01-managed-turn-lease-database-clock.md) left out of scope.

## 1. Problem and current state

Six background workers claim rows in shared tables with a lease, and all of them judge that lease by the clock of the Java instance they run on:

| Worker                     | Lease column                                       | Retry column                |
| -------------------------- | -------------------------------------------------- | --------------------------- |
| Child result relay         | `ma_operation.claim_until`                         | `ma_operation.available_at` |
| Session message relay      | `ma_delivery.claim_until`                          | `ma_delivery.available_at`  |
| Child Workspace steps      | `ma_operation.claim_until`                         | `ma_operation.available_at` |
| Session worktree steps     | `ma_operation.claim_until`                         | `ma_operation.available_at` |
| Automation scanner         | `ma_schedule.lease_until`                          | not changed (§2)            |
| Channel delivery reconcile | `ma_delivery.claimed_at` plus the configured lease | none                        |

With several Java instances, an instance whose clock runs ahead by more than the lease takes over live claims. One whose clock runs behind writes leases that are already lapsed and ignores lapsed ones for the length of its skew. The channel reconciler also mixes two clocks: `claimed_at` is written in database time, and expiry is computed from Java time.

## 2. Goals and scope

Goals:

- Every write, renewal, scan predicate and guard on the lease columns above uses database time, and so do the retry columns of the two relays and the two Workspace workers.
- No extra statement or round trip.
- No schema change.

Out of scope:

- `ma_schedule_occurrence.next_retry_at` and the slot window of the automation scanner. They belong to the tick's own time, which decides the slots that are due; a retry replays an idempotent operation.
- The 30-minute wait of the child result relay for an unread message. It compares Java time with journal timestamps and is not a lease.
- `gmt_create`, `gmt_modified` and `completed_at` keep their current source.
- Renewing a relay's claim during a step, and running relay rows in parallel.
- Other time comparisons on the Java clock that are not claims of these workers, such as the journal pack building lease.

## 3. Design

### 3.1 SQL statements

As for the Turn lease, statements use `ManagedSchemaTime.SQL_NOW` inline:

- Lease write: `claim_until = SQL_NOW + ?`, bound to the lease length.
- Expiry predicate: `claim_until <= SQL_NOW` or `claim_until < SQL_NOW`, as before.
- Retry: `available_at = SQL_NOW + ?`, bound to the delay; due predicate `available_at <= SQL_NOW`.
- Channel expiry: `claimed_at < SQL_NOW - ?`, bound to the configured lease.

The locked claim check of the child Workspace store reads `claim_until > SQL_NOW` as a column of the row it already locks.

### 3.2 Retry checks

- **Relays.** The worker used to claim a row and then drop it when its retry was still ahead. The claim statement now carries `available_at <= SQL_NOW`, so such a row is not claimed at all.
- **Child Workspace.** The worker looks at a row before it claims it. The row query now returns whether the row is due, computed by the database, and the worker reads that flag.
- **Child Workspace admission.** A new row's `available_at` is written as `SQL_NOW`. With Java time, an instance whose clock runs even slightly ahead would admit a row that is not due yet, and the admitting call could not drive it.

### 3.3 Relay write-backs

The relays' write-backs (`advance`, `scheduleRetry`, `defer`, `classify`, `retainCloseDebt`) used to require `claim_until > now`, where `now` was the start of the step. The claim itself had set `claim_until` to that same `now` plus 30 seconds, so the check always passed. With database time it would start to fail for any step longer than the lease, and the step would run again.

The check is removed. The owner and `claim_generation` conditions stay. A claim by another worker raises the generation, so a late write-back still changes nothing once the row was taken over. If nobody took the row, the result is kept, as today.

### 3.4 Contract changes

Store methods take a lease length and a retry delay in milliseconds instead of absolute times, and keep `now` only to stamp rows. `findPendingChildren`, `findPendingMessages`, `findDue` and `findArmed` no longer take a time. `findExpiredClaims` takes the lease length. `ChildWorkspaceStore.Row` gains `due`.

## 4. Design decisions

| Decision               | Choice                                    | Rationale                                                                                 |
| ---------------------- | ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| Time source            | Database time                             | The house lease pattern; one authority for every instance                                 |
| Relay write-back check | Owner and generation only                 | Keeps today's behavior. A live expiry check would repeat finished steps                   |
| Child Workspace retry  | Flag on the row, not in the claim         | A parked row costs no claim transaction, as before                                        |
| Retry delay start      | When the delay is written, not step start | The database computes it. A slow step is retried later by the time it took                |
| Parameters             | `long` milliseconds                       | Matches the Turn lease change; the parameter names state that they are lengths, not times |

## 5. Risks and constraints

- **Mixed versions.** During a rolling upgrade, old instances still use Java time. Behavior matches today while clocks agree. Upgrade every instance before relying on the fix.
- **Parameter meaning.** Several `long` parameters changed from a point in time to a length, which the compiler cannot check. Every caller was converted in the same change.
- **Existing rows.** Stored values keep their unit and stay valid.

## 6. Validation and acceptance

- H2: two callers whose clocks are ten minutes ahead and behind share one database, for both relays, the child Workspace store and the automation ledger. A live claim is not taken over, a lapsed one is, and a parked row becomes due by database time. A relay step that outlived its lease still lands, and one whose row was taken over does not.
- Existing tests that moved a Java time to expire a lease now age the row in SQL.
- MySQL 8.4: the relay, automation, worktree and query-scale `mysql-integration` cases. `EXPLAIN` of the armed-definition, expired-channel-claim, child Workspace and worktree scans shows the same index, key length and row estimate with `SQL_NOW` as with a literal.
