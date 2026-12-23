# Managed Relays Work Session Families in Parallel

[English](2026-12-23-managed-relay-parallel-processing.md) | [简体中文](2026-12-23-managed-relay-parallel-processing.zh-CN.md)

Status: implementation design, 2026-12-23. Baseline: `main` at `1984ee8da0`. Changes how the child result relay ([2026-10-07-managed-child-session-runtime](2026-10-07-managed-child-session-runtime.md)) and the Session message relay ([2026-10-10-managed-session-message-runtime](2026-10-10-managed-session-message-runtime.md)) work through a page. What each step does is unchanged.

## 1. Problem and current state

Each relay scans every two seconds and works its page of up to 50 rows on the scheduler's one thread, one row after another. A step calls the Harness, and one call can wait up to 120 s for a Session to load and 30 s more for the request.

- **One slow Session stops all others.** While a step waits, no other row of any tenant moves, and the next scan does not start.
- **The delay adds up.** A child run moves one state per scan (`creating`, `binding`, `watching`, `delivering`), so it can meet a stalled scan at least four times.

These come from reading the code. A test in which one parent hangs reproduces the first one on the baseline for both relays. The effect in production was not measured.

## 2. Goals and scope

Goals:

- A slow Session delays only the rows of its own family.
- Rows of one family are worked in the same order as today.
- Several instances still never work one row at the same time while its claim is live.
- No extra statement and no schema change.

Out of scope:

- Renewing a claim during a step. A step longer than the 30 s lease can still be taken over and repeated by another instance, as today. This is the next change.
- Moving a child through several states in one scan.
- Fairness between tenants.

## 3. Design

### 3.1 One pool per relay, one task per family

A scan reads its page as before, groups the rows by family, hands each family to the relay's pool as one task, and returns without waiting. A task works its rows in page order and logs a failed row without stopping the others, as the loop did.

| Relay           | Family                              | Source                                                             |
| --------------- | ----------------------------------- | ------------------------------------------------------------------ |
| Child result    | The parent Session                  | Already in the row                                                 |
| Session message | The Session tree, named by its root | `ma_session.root_session_id`, or the sender itself when it is null |

The message page query joins `ma_session` on its business key to read the root. Both directions of a parent-child edge then fall into one family at any depth. The runtime admits one level of children today, so the tree is the parent and its children.

Each pool has four platform threads.

### 3.2 A family runs once per instance

An instance may claim its own live rows again. Without a guard, the next scan would start a running row a second time. `LeaseRenewalRunner.dispatchOnce` keeps one task per family in the process. Rows of a running family are skipped, and a later scan finds them again.

### 3.3 Backlog

If families of an earlier page still wait for a thread, the scan does nothing. The queue therefore never holds more than one page. A row is claimed when its turn comes, so a queued row holds no lease.

### 3.4 Several instances

Nothing changes between instances. The claim statement lets one instance win a row, and the claim generation makes a late write-back change nothing. Two instances can work different rows of one family at the same time, as today; the checks on older messages and commands in the database keep a sender's order.

### 3.5 A Harness without free open slots

A Harness process opens at most eight Sessions at once and answers `hosted_session_open_busy` beyond that. Parallel steps meet this answer more often. The message relay already waits for the next heartbeat. The child result relay counted a failed attempt, except while stopping a message turn, and an attempt budget spent on waiting would end in `unknown`. It now waits as well.

### 3.6 Shutdown

The pools use the same shutdown defaults as the schedulers that ran this work before. A step cut off by a shutdown leaves its claim behind, and another instance continues once the lease lapses.

## 4. Design decisions

| Decision            | Choice                        | Rationale                                                                                                                                              |
| ------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unit of parallelism | A family, not a row           | The Harness writes one Session's records one at a time, so parallel rows of a family would only hold more threads. A younger message would be held 5 s |
| Joining the tasks   | No                            | The automation scanner joins its rows, and one slow row then delays its next tick. That is the problem this change removes                             |
| Pool size           | Four per relay, not a setting | Two relays on one instance then stay within the eight opens of one Harness process. A setting can follow if load shows a need                          |
| Two pools           | Yes                           | A stalled relay must not stop the other                                                                                                                |
| Thread type         | Platform                      | On a virtual thread, each call waits up to two seconds for a Harness to claim the Session, while the family holds a thread                             |
| Key for messages    | Root Session                  | The route is not a column. The sender's parent alone would split one edge across two families below the first level                                    |

## 5. Risks and constraints

- **Four slow families fill a pool.** Other families of that relay then wait, as all of them do today behind one.
- **One family can fill the page.** Its due rows stay on the page while it runs. A parent has at most four active children, so this is very unlikely in the child result relay. A Session tree with more than 50 due messages in one domain can hold back others until its task moves on.
- **Harness load.** Each instance can have eight relay steps in flight instead of two. With several instances the total can exceed one Harness process's open limit; the answer is a wait (§3.5).
- **Database connections.** Up to eight relay threads share the instance's connection pool. A relay holds no connection while it waits for the Harness.
- **Tests that pause the relay.** Parking the scheduler no longer stops work already handed over. The test hold now parks the pool as well.

## 6. Validation and acceptance

- Unit, both relays: a family that hangs does not stop another across several scans, and its own rows keep page order. A scan with a waiting family reads no page. On the baseline, the first test fails for both relays.
- Unit: `hosted_session_open_busy` spends no attempt in the child result relay.
- H2: the message page names the root for a root, a child and a grandchild, from both page queries.
- MySQL 8.4: two instances with their own pools work one ledger; every command runs once and in order. The test fails when the in-process guard or the claim condition is removed.
- MySQL 8.4 `EXPLAIN` with 20,000 Sessions and 40,000 records: the added join reads one row by the `ma_session` business key per result, and every other access path is unchanged.
- CI: the Hosted relay fault gates and the two-instance gates pass.
