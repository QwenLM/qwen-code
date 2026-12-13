# Managed Harness Boot Lease

[English](2026-12-13-managed-harness-boot-lease.md) | [简体中文](2026-12-13-managed-harness-boot-lease.zh-CN.md)

Status: proposed, 2026-12-13. Not implemented. Current-state claims are checked against `main` at `c25990053e`. This is the writer-renewal item of #20215. It amends the liveness rules of [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.md) and keeps the journal fencing of [journal lease recovery](2026-10-18-managed-journal-lease-recovery.md) unchanged.

## 1. Problem and current state

### Measured cost

On 2026-12-13 the resident-Turn probe measured an idle window at `main@72db76c0f1`, after #20206 and #20223 (#20215, comment 7666017613). It used one Java replica and one Harness on MySQL 8.4, with 10 and 30 resident Sessions and no Turns:

| Source              | Per resident Session | Fixed per Java replica |
| ------------------- | -------------------: | ---------------------: |
| Writer renewal      |    0.42 JDBC calls/s |                     ~1 |
| Background scanners |                    0 |                     46 |
| Work-poll tick      |                    0 |                     34 |
| Work polls          |                    0 |                    1.5 |

Writer renewal is the only idle cost that grows with resident Sessions. Each Session renews once every 20 s, and each renewal is 9.0 JDBC calls. Scaled to 2,000 resident Sessions that is about 100 renewals/s and, by the measured per-Session cost, about 820 JDBC calls/s, with or without Turns. That scaled figure is an estimate.

### Why renewals are this frequent

- **Lease lengths.** The Hosted Store client asks for a 60 s writer lease (`DEFAULT_LEASE_DURATION_MS`); the contract allows 1–300 s. Session open passes the same value as the activation lease.
- **Cadence.** The writer renews every half lease (30 s). The activation renews every third of its lease (20 s), and an activation renewal extends the writer lease in the same transaction. So each Session renews once every 20 s.
- **What a renewal does.** `JournalWriterLifecycle.renewWriter` checks the writer credential, locks the registered root, reads the placement and the head, checks for a lifecycle claim, reads the activation record and updates the head and the activation row. #20072 merged the two head writes and evaluated batching renewals; it rejected batching because one transaction over many Sessions holds their locks against Turn commits.

### What the short leases buy

Leases are short because they are the only signal that a holder is gone:

- Java counts a pull holder as live while its writer lease lasts (`LIVE` in `JdbcHarnessPlacementStore`). Unless the holder released the Session, a successor's claim is admitted only when the writer lease has lapsed and the activation has lapsed or was released or revoked (`findClaimCandidates`, `reserveClaim`).
- Recovery and lifecycle code reads the same columns. About 25 places in some 15 persistence classes compare `writer_lease_until` with the database clock, in SQL or after reading it, and 7 classes read the activation expiry: wake recovery, Workspace lifecycle and migration, retirement, tool publication, Runtime staging, transport consumers and Turn execution.
- A Harness whose work poll fails for 45 s stops renewing the writers of the Sessions it holds (`STALL_MS` in `hosted-harness-work-poll.ts`), so its leases lapse at most one lease later and another Harness can claim those Sessions.

Leases do not protect journal writes. A stale writer's commit is refused by its writer generation and the head revision, and a writer whose lease lapsed during an outage re-acquires and settles its pending append ([journal lease recovery](2026-10-18-managed-journal-lease-recovery.md)). Lease timing decides when a successor may take over and whether Java treats a holder as live. A lapse is also durable: a writer whose lease lapsed must re-acquire before it commits again, and that acquisition is fenced against whatever happened meanwhile.

### The activation lease is part of the journal

The activation's expiry is recorded in the journal. The install record carries `expiresAt`. A renewal raises `ma_session_journal_tx.activation_lease_until` and copies it to `ma_session_head.activation_expires_at`. `JournalStoreRows.activationLeaseRow` treats a stored expiry below the record's, or a head that disagrees with the row, as a corrupt journal. An activation lease can therefore grow, but nothing may shorten it after the fact.

## 2. Goals and scope

### Goals

- Cut idle writer renewals per resident Session by at least 5× without a contract change, and by about 30× in a second phase.
- Keep takeover after a Harness crash at today's bound: about 60 s after the holder's last sign of life.
- Never let a reader treat a live writer as dead, including a reader the change forgets to update.
- Keep a lapse durable: a writer whose liveness lapsed re-acquires before it commits again, as today.
- Leave the journal record format, the activation invariants and journal fencing unchanged.

### Non-goals

- Batching renewals across Sessions (rejected in #20072).
- Writers other than pull-mode Hosted Harness processes: CLI and daemon writers, and Harnesses that do not negotiate the feature, keep today's leases.
- Per-Turn statements, the work-poll tick and the background scanners, which #20215 tracks separately.

## 3. Options considered

| Option                                  | Idea                                                                                         | Outcome                                                                                                                                                                                                         |
| --------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Boot lease replaces Session leases   | Stop renewing Sessions; a head is live while its Harness boot's lease lasts                  | Rejected. Stored leases go stale, so any reader that is not updated treats a live writer as dead, and there are about 30 such readers. A boot that loses track of one Session would hold it for its whole life. |
| B. Long leases, shortened on boot death | Renew rarely; when a boot dies, Java rewrites its Sessions' leases to now                    | Rejected. The activation lease cannot be shortened (§1), and a successor's claim also waits for the activation.                                                                                                 |
| C. Long leases alone                    | Ask for 300 s leases                                                                         | Rejected. Takeover after a crash would take up to 300 s.                                                                                                                                                        |
| D. Batched renewal in Java              | Renew a boot's Sessions together                                                             | Rejected in #20072: one transaction would hold many Sessions' locks against Turn commits.                                                                                                                       |
| E. Cheaper renewal                      | Fewer statements per renewal at the same cadence                                             | Independent of this design and at most about half the cost. Not pursued here.                                                                                                                                   |
| **F. Boot-bounded leases**              | Long Session leases, a short lease per Harness boot, and a head is live only while both last | **Chosen.**                                                                                                                                                                                                     |

F keeps every stored lease truthful as an upper bound and adds a second, earlier bound. A reader that ignores the boot lease sees only the long Session lease. It recovers more slowly, but it never treats a live writer as dead. The activation lease still only grows, so the journal is untouched.

## 4. Design

### 4.1 Boot lease record

A new table `ma_harness_boot` holds one row per Harness process: `boot_id` (primary key), `instance_id`, `lease_until` in database-clock epoch milliseconds, `lease_epoch`, and creation and modification times. The row exists only for boots that negotiated `boot-lease/1` (§4.6). `ma_session_head` gains `writer_boot_epoch`, which an acquisition by a boot-bounded writer sets to its boot's current `lease_epoch` and which is `NULL` otherwise. The V1 baseline is edited in place, as the schema policy requires until the first release.

### 4.2 Renewal by the work poll

The work poll is already a per-boot heartbeat: an idle Harness polls at least every 20 s (`MAX_WAIT_MILLIS`), and its retry backoff is capped at 5 s.

- Each authenticated poll from a boot that advertises `boot-lease/1` inserts or extends its row to `NOW + 60 s` (`BOOT_LEASE_MILLIS`), never lowering `lease_until`. When the row had already lapsed, the same statement increments `lease_epoch`.
- A Java instance skips the write when it extended the same boot's row within the last 15 s. Each instance keeps that time in memory, so a busy Harness that polls several times a second still writes at most once per 15 s per instance.
- 60 s matches today's writer lease, so takeover after a crash keeps today's bound. It covers two missed idle polls plus backoff.
- The skip cannot hide a lapse: a row lapses only after 60 s without any poll, so no instance wrote it in the last 15 s.

### 4.3 Liveness predicate

One helper defines liveness, both as an SQL fragment and as a Java check on a head row read in the same statement:

- **Writer live:** `h.writer_lease_until > NOW`, and either `h.writer_boot_epoch IS NULL` or the `ma_harness_boot` row with `boot_id = h.writer_id` has `lease_until > NOW` and `lease_epoch = h.writer_boot_epoch`.
- **Activation live:** `h.activation_expires_at > NOW` under the same boot condition.
- **Lapsed** is the negation of live, used by recovery, claim admission and retirement.

The boot condition applies only to heads acquired by a boot-bounded writer. Hosted Harness writers use their boot id as `writer_id`, and session open refuses any other. Heads of CLI and daemon writers and of older Harnesses keep `writer_boot_epoch` `NULL`, so their liveness is unchanged.

The epoch makes a lapse durable. Once a boot's row lapses, every head it acquired stays lapsed even after the boot polls again, because the poll moves the row to a new epoch. Each such writer re-acquires before it commits, exactly as a writer with a lapsed lease does today, and the acquisition records the new epoch. A successor's claim, a recovery action or a lifecycle operation that acted on the lapse therefore cannot be overtaken by a returning boot.

Every read site in §1 moves to the helper. `JournalFencing.requireWriter` uses it for the writer's own commits and renewals, and gets the boot lease through a join in the head read it already makes, so a commit costs no extra statement. A guard test fails when production code compares `writer_lease_until` or `activation_expires_at` with the clock outside the helper.

### 4.4 Lease lengths

- **Phase 1.** A Store client whose grant advertises `bootLease` (§4.6) asks for 300 s writer leases from its next renewal onward, the contract maximum. An activation installed after that acquisition uses 300 s too. The activation renewal then runs every 100 s instead of 20 s, and one renewal per Session per 100 s is a 5× cut. No contract bound changes.
- **Phase 2.** The contract maximum rises to 30 min for writers whose grant advertises it, and renewals run every 10 min, about 30× fewer than today. Phase 2 is decided after phase 1's measurement and the open questions in §9.

The stored lease still bounds a Session that a live boot loses track of: 300 s in phase 1, 30 min in phase 2, against 60 s today.

### 4.5 Harness behaviour

- The 45 s stall rule stays. It is shorter than the boot lease, so a Harness that cannot poll stops renewing before Java considers it dead.
- A renewal or commit refused because the boot lapsed comes back as an expired writer lease. The Store client already treats that as an unsettled append and re-acquires (journal lease recovery). The re-acquisition succeeds once the Harness polls again and no successor has taken the Session. This also covers a control-plane outage longer than the boot lease: every boot lapses, and each writer re-acquires on its next renewal or append after the outage, as today.
- A crashed or partitioned Harness's Sessions lapse 60 s after its last poll that Java saw, whatever their stored leases say. A successor then claims them as today.

### 4.6 Negotiation and compatibility

- The Harness adds `boot-lease/1` to its poll features. Java creates boot rows only for such boots.
- Java advertises `bootLease` in a writer grant only when the writer id has a live boot row, the same way grants advertise ephemeral text deltas today. Only such a grant makes the client lengthen its leases.
- An older Harness never advertises the feature: it has no boot row and keeps 60 s leases. An older Java never advertises `bootLease`, so a newer Harness keeps 60 s leases. Neither combination changes takeover timing.
- Boot rows that expired more than the maximum stored lease ago are deleted by an existing periodic sweep. A head whose row is gone reads as lapsed, which is already true of its stored lease by then.

## 5. Failure and race semantics

| Case                                    | Behaviour                                                                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Harness crashes                         | Its boot row lapses 60 s after its last poll. Every head it wrote reads as lapsed, its claims become admissible, and recovery proceeds as today.                                                        |
| Harness polls fail but it keeps running | It stops renewing at 45 s, and Java declares the boot lapsed at 60 s. If a successor claims a Session, the old writer's later commits are refused by generation, as today.                              |
| Polls resume after the boot lapsed      | The row is extended at a new epoch. Every head the boot acquired stays lapsed until its writer re-acquires through the existing path, which fails where a successor took over.                          |
| A renewal races the boot's lapse        | The renewal checks the boot under the head lock and is refused once the row has lapsed. A renewal that committed just before the lapse only extended a stored lease, which the lapsed row still bounds. |
| A control plane outage outlasts 60 s    | Every boot lapses. After the outage each boot polls at a new epoch, and each writer re-acquires on its next renewal or append, as writers with lapsed leases do today.                                  |
| A live boot loses track of a Session    | Its stored lease bounds the hold: 300 s in phase 1. Requests still route to the holder, which can re-acquire its own live lease.                                                                        |
| Uncertain suspension teardown           | The reconcile gate is derived from the lease (`suspensionReconcileMs`), so it becomes 340 s for boot-bounded Sessions in phase 1. Phase 2 needs a different rule (§9).                                  |
| A Java instance does not know the table | Not possible inside one catalog: the schema policy recreates catalogs on baseline changes.                                                                                                              |
| A reader was not moved to the helper    | It sees only the stored lease. Its recovery is slower, but it never treats a live writer as dead.                                                                                                       |

## 6. Cost

Estimates for 2,000 resident Sessions on 20 Harness boots, scaled from the 12-13 probe:

| Item                 | Today |                 Phase 1 |                 Phase 2 |
| -------------------- | ----: | ----------------------: | ----------------------: |
| Session renewals/s   |   100 |                      20 |                     3.3 |
| Renewal JDBC calls/s |  ~820 |                    ~165 |                     ~30 |
| Boot lease writes/s  |     0 | ≤ 1.3 per Java instance | ≤ 1.3 per Java instance |

The JDBC rows scale the measured per-Session cost by the renewal rate. The boot condition adds a primary-key lookup to reader queries that already read the head. Renewals and commits get the boot lease through the head read they already make.

## 7. Affected files

- `persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`: the `ma_harness_boot` table and `ma_session_head.writer_boot_epoch`. Also the schema projection (`ManagedSchemaProjection`) and catalog gates that enumerate tables and columns.
- `persistence/.../JournalFencing.java`, `JournalWriterLifecycle.java`, `JournalStoreRows.java`: the liveness helper, `requireWriter`, the epoch recorded on acquisition, the boot check in renewals, and the grant advertisement.
- Every read site from §1: `JdbcHarnessPlacementStore`, `JdbcWakeRecoveryStore`, `JdbcWorkspaceLifecycleStore`, `WorkspaceRecoveryStore`, `WorkspaceMigrationStore`, `WorkspaceIdentityReattestationStore`, `ManagedSessionRetirementStore`, `ToolPublicationStore`, `ToolPublicationEvidence`, `ToolPublicationRetentionStore`, `JdbcRuntimeStageStore`, `JdbcTransportConsumerStore`, `AgentTurnExecution` and `AgentLifecycleOperations`.
- `control-plane/.../HarnessWorkPoll.java`: renews the boot lease on authenticated polls and accepts the optional feature. A store method for the insert-or-extend and the expired-row sweep.
- `server/.../ManagedSessionStoreController.java` and `ManagedSessionStoreModels`: `bootLease` on `WriterGrant`.
- `packages/core/src/managed-runtime/http-managed-session-store.ts` and its wire types: adopt the long lease when a grant advertises `bootLease`.
- `packages/cli/src/serve/hosted-harness-work-poll.ts` and `hosted-harness-session/session-open.ts`: advertise `boot-lease/1`, and use the store's lease for the activation.

## 8. Validation plan

- **Unit.** The helper's SQL and Java forms agree on every combination of stored lease, boot row, epoch and clock. The guard test rejects a raw clock comparison. The poll renews at most once per 15 s per boot and instance.
- **H2 and MySQL ITs.** A lapsed boot makes claim candidates, `reserveClaim` and wake recovery admit its Sessions while their stored leases are still live. A live boot keeps a head live. A renewal under a lapsed boot is refused. After the boot polls again, the head stays lapsed until its writer re-acquires, and the re-acquisition fails when a successor claimed the Session meanwhile. Older-Harness heads keep today's rules.
- **Hosted real processes.** Kill a Harness with SIGKILL: a second Harness claims its Sessions within about 65 s. Block one Harness's polls: renewals stop at 45 s and takeover follows at about 60 s. Run the mixed-version cases with an older Harness and with an older control plane.
- **Probe.** Rerun the 10- and 30-Session idle windows. Per-Session renewal cost should fall from 0.42 to at most 0.1 JDBC calls/s in phase 1.

## 9. Acceptance criteria and open questions

### Acceptance criteria

- Phase 1 probe: per-Session idle renewal cost at most 0.1 JDBC calls/s, with no new per-Session cost elsewhere.
- Takeover after a Harness SIGKILL within 70 s at p95 in the Hosted fault case.
- No production code compares a lease column with the clock outside the helper.
- The mixed-version Hosted cases pass, and older Harnesses keep 60 s leases.

### Open questions

1. **Phase 2 and suspension.** The uncertain-teardown gate waits out the stored lease. With 30 min leases it needs another resolution, for example a gate derived from the boot lease, before phase 2 can land.
2. **Lost Sessions on a live boot.** Phase 1 raises the bound from 60 s to 300 s. Is a Harness-side report of held Sessions in the poll worth adding before phase 2?
3. **Option E.** A cheaper renewal statement would help phase 1 further. Should it follow as its own change?
4. **Core readers.** Core installs a new activation without judging the previous one's expiry; Java decides admission. Implementation should confirm that no TypeScript reader compares another worker's lease with the clock.
