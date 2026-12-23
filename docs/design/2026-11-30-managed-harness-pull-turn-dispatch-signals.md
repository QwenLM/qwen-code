# Managed Harness Pull for Turn Dispatch and Live Signals (P3)

[English](2026-11-30-managed-harness-pull-turn-dispatch-signals.md) | [简体中文](2026-11-30-managed-harness-pull-turn-dispatch-signals.zh-CN.md)

Status: proposed design, 2026-11-30. Nothing in it is implemented. Current-state claims are checked against `main` at `245d03863f`, which includes #18708 and #18720. This is phase P3 of the pull-scheduling proposal in #18514. It builds on [Managed Harness Pull for Released Sessions (P1)](2026-11-27-managed-harness-pull-released-sessions.md) and [Harness event ingest](2026-11-27-managed-harness-event-ingest.md). Every slice can be implemented now; §2 sets when P3.2 may merge and when its flag may be turned on.

## 1. Problem and current state

Since #18708, with work pull and event ingest enabled, a released Session is placed by a Harness that claims it, and a claim by a `holder-channel/1` poller makes the placement pull-held. Every later call Java makes for a pull-held Session, including the next Turn's submission, decisions, relay work, cancellation and lifecycle operations, becomes a request item in `ma_harness_request` that the holder receives in its own poll (P1 §7), and the Session's Turns deliver events through ingest (P1 §8). Java needs neither the holder's address nor a configured member for it.

Three gaps remain before the Harness pool can grow with load without Java choosing a member.

1. **Java still places new Sessions.** In `HarnessPoolConnector.select`, a Session with no placement is assigned at once to an accepting member round robin (`placements.assign`), whether or not the flag is on; the P1 gate covers only takeovers of a released or unreachable pull-held placement. A new Session's first Turn, a child Session's first Turn and any other first call therefore need a configured, reachable push member, and Java picks it before it knows whether that member has capacity. The claim path cannot simply be widened. A claim is a `takeover` of an existing placement, and its payload is a passive load (`QwenHostedHarnessConnector.passiveWakeLoad`), which needs a journal that a never-created Session does not have.
2. **"Full" means only "eight cold opens in flight".** The Harness reports `freeSlots` as `HOSTED_COLD_OPEN_LIMIT` (8) minus the cold opens in flight, and 0 while it is not accepting work. Nothing counts resident Sessions, so a Harness that holds hundreds of Sessions keeps claiming whenever no open is running. The proposal's P3 exit criterion, that a full instance receives no new Session while another has capacity, has no definition of full to test against.
3. **Each signal pays the channel's polling floor, and a Turn that waits for a claim also pays a retry backoff.** Under push, a cancellation, a decision or a message is one direct HTTP call. Through the channel it is one request item:

   | Step                   | Holder's open poll on the caller's Java instance       | Holder's open poll on another instance       |
   | ---------------------- | ------------------------------------------------------ | -------------------------------------------- |
   | Delivery to the holder | At once: the insert wakes this instance's poll waiters | Found on that instance's next 500 ms recheck |
   | Reply to the caller    | The caller rechecks its item every 100 ms              | The same                                     |

   A channel exchange therefore waits up to about 600 ms longer than the direct call and costs three row writes. A Turn that needs a claim first answers the wait code `harness_placement_released`. Today that is the next Turn of a released Session; with P3 it is also a new Session's first Turn. `HarnessCoordinator` then reschedules the Turn after `qwen.managed-agent.dispatch.retry-initial-delay` (1 s, doubling), even when a poller claims within milliseconds. None of this has been measured against push yet; P1 §15.4 made it P3's exit measurement.

Calls that do not belong to one Session still need a push member: side queries (`prepareSideQuery` picks an accepting member round robin and keeps the query on it), package preparation, and lifecycle operations on a Session without a live holder (`assignForLifecycle`, `takeoverForLifecycle`).

## 2. Goals, scope and prerequisites

### Goals

- A Session with no placement is placed by a Harness that claims it with free capacity, under the same one-writer and reservation guarantees as a released Session (P1 §5).
- A Harness at its configured resident limit, or draining, claims no Session while another has capacity, and keeps receiving every call for the Sessions it holds.
- A Turn that waits for a claim proceeds as soon as the claim commits, not at its next retry.
- Cancellation, decision, message and Turn-start latency on pull-held Sessions is measured against push on the same load, and stays within budgets agreed from that baseline before P3 is turned on.
- With the new flag off, Sessions are placed as in P1.2.

### Non-goals

- Side queries, package preparation and lifecycle operations on Sessions without a live holder. They do not need P3's claims, and they move with the remaining routes in P5, which is where the proposal's migration table puts them. This replaces P1 §15.9's note that side queries wait for P3.
- Taking over a Session from a live push-placed holder. Push placements keep their owner routing until P6.
- Moving Turn dispatch out of Java. The dispatcher keeps claiming Turns and running `runClaimed`; for a pull-held Session its calls already travel through the channel (P1 §8).
- Per-instance poller identity. P3 keeps P1's shared-principal trust model and extends its reach to new Sessions (§15).
- Message-queue hints and autoscaler metrics. P3 makes the demand rows cover first placement, so a later scaling signal counts all Turn work, but P3 exposes no metric.
- Tenant fairness beyond oldest demand first.

### Prerequisites

The design can be reviewed now, and every slice can be implemented now. The P1.2 items that #18514 tracks gate merging and enabling, not writing code:

1. **Merge gate for P3.2: the P1.2 Hosted gate result.** The out-of-pool case `anOutOfPoolPollerServesTheParkedQuestionAndACancelOnlyThroughItsPollOnMySql` and the two P1.1 pull cases must pass on a full tier before P3.2 merges, because P3.2 reuses the claim, the re-offer, the channel delivery and the late-acquisition fence that those cases exercise. When this design was written, the `Hosted process fault gates` job of the approval-triggered full tier on #18708's head (`65a830f4a9`) was still running, and the push run on the merge commit used the fast tier, which skips that job. The job already fails on `main` for other cases: the 2026-11-28 and 2026-11-29 nightlies fail the same eight cases in `HostedPublicWorkspaceIT`, `HostedWorkspaceToolTurnIT` and `HostedAutomationFaultGatesIT`. The three pull cases are therefore read individually. Local real-process runs on #18708's head passed all three, which is why P3.2 is implemented before the result arrives.
2. **Enable gate: measured windows and agreed budgets.** P3.2 uses `CLAIM_RESERVATION_MILLIS` and `CLAIM_FALLBACK_MILLIS` (both 30 s) as provisional values for first placement. Before the new flag is turned on, the budgets in §7 are agreed from P3.0, and both windows are re-tuned from measured claim-to-acquire times: P3.0 measures them for released Sessions, and P3.2 for placement-only claims, whose time includes the caller's create.

P3.0 and P3.1 have no merge gate: P3.0 changes only tests, and P3.1 changes only the Harness and does nothing unless `QWEN_HOSTED_HARNESS_MAX_SESSIONS` is set.

## 3. Design decisions

| Decision                 | Choice                                                                                                                                                                                                                                                                                                                  | Rationale                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Who places a new Session | A poller that claims it, when the new flag is on and this Java instance has seen a first-placement poller with a free slot within 60 s. Otherwise push assigns at once, as today                                                                                                                                        | Only the Harness knows its capacity. Without a live poller, waiting would only add the fallback window            |
| First claim              | `claim` of an `UNASSIGNED` placement: `assign`'s admission checks plus a reservation and the pull-held marker, in one transaction                                                                                                                                                                                       | The same reservation and fence as P1; no second ownership protocol                                                |
| Claim payload            | A claim of a Session without a managed head is placement-only (`load: null`). The caller's own create or load reaches the claimer through the channel                                                                                                                                                                   | There is nothing to load yet, and the caller already builds the create; no second create implementation           |
| No-head rule             | The reservation alone protects a claim until the first writer acquisition. When it lapses without one, the next claim is placement-only again, at a new epoch                                                                                                                                                           | Covers the no-managed-head path that #18514 and #18561 deferred to P3                                             |
| Wait code                | Reuse `harness_placement_released`                                                                                                                                                                                                                                                                                      | Every caller already treats it as a pool wait (P1 §6); a new code would need the same audit again                 |
| Claim wait               | After recording demand, a caller on a virtual thread, such as the dispatcher, waits up to 2 s, woken by the wake tick (§7), and routes to the channel as soon as a live pull-held placement appears. It answers the wait code only when the wait ends without one. Sweeps on scheduler threads answer at once, as today | Removes the 1 s retry backoff from the common case without slowing sweeps that call for one Session after another |
| Capacity                 | The Harness reports `freeSlots` as the smaller of its free cold-open slots and its headroom under `QWEN_HOSTED_HARNESS_MAX_SESSIONS`, when that is set. Java already counts live reservations against `freeSlots`                                                                                                       | Defines "full" for claims; leaving it unset keeps today's count                                                   |
| Feature                  | Harness feature `first-placement/1`. Java offers placement-only claims only to holder-channel pollers that advertise it                                                                                                                                                                                                 | An older Harness rejects a claim without `load`, and with it the whole poll reply                                 |
| Opt-in                   | `qwen.managed-agent.harness-pull.first-placement.enabled` (default `false`), effective only with `harness-pull` and `event-ingest` enabled                                                                                                                                                                              | Rollback per phase, as the proposal requires                                                                      |
| Signal latency           | Measure first (P3.0). Add the shared wake tick (§7) only if the channel misses an agreed budget                                                                                                                                                                                                                         | P1 committed to adding native signals only where measurement shows the need                                       |
| Turn dispatch            | Stays in Java                                                                                                                                                                                                                                                                                                           | The channel already makes it independent of transport; moving it would duplicate recovery logic across languages  |

## 4. First placement by claim

### Gate

In `HarnessPoolConnector.select`, with `mayAcquire`, no lifecycle operation, work pull enabled with ingest, and the new flag on, a Session with no placement no longer goes straight to `assign` when this Java instance has received, within the last 60 s, a poll from a holder-channel poller that advertises `first-placement/1` and reported at least one free slot. The instance already keeps each holder-channel poller's capabilities document for 60 s (`holderPollers`); the gate reads the same map, which also records whether each poller's last poll advertised `first-placement/1` with a free slot. The gate then:

1. records demand on the Session row (`recordDemand`, unchanged) and wakes this instance's poll waiters;
2. while the demand is younger than `CLAIM_FALLBACK_MILLIS`, runs the claim wait (§5), which ends in the channel or in 409 `harness_placement_released`;
3. otherwise assigns as today. `assign` now also clears `harness_claim_requested_at`, as the P1 fallback takeover already does.

When this instance has seen no such poller, `select` assigns at once without recording demand. A deployment whose pollers stopped or last reported no free slot, and a Java instance that no poll reached, therefore behave as P1.2. In a deployment without push members, the assignment answers `harness_pool_unavailable`, which is already a pool wait.

### Claim

A second candidate query, `findFirstPlacementCandidates`, also admits `UNASSIGNED` rows with demand, under the same admission predicate as `findClaimCandidates`, and reports whether each candidate has a managed head. `HarnessWorkPoll` uses it only for a holder-channel poller that advertises `first-placement/1`, so candidates a poller could not take never crowd its batch; every other poller keeps `findClaimCandidates` and today's reply shape.

For an `UNASSIGNED` candidate, `claim` runs under `lockEligible`, applies `assign`'s Session-id collision check (`harness_session_scope_ambiguous`), and requires the row to be still `UNASSIGNED`; otherwise it answers `harness_placement_changed`, which the poll skips. In one update it sets the instance, the boot, epoch 1, `ACTIVE`, `harness_claim_reserved_until = now + CLAIM_RESERVATION_MILLIS` and `is_harness_pull_held = TRUE`. As for every claim, the demand stays until writer acquisition. A candidate with a placement but no managed head, left by an earlier claimer whose reservation lapsed, goes through the existing `takeover` CAS, whose head check finds no head, and gets the same reservation and marker.

### Placement-only offers

A claim of a Session without a managed head carries `load: null`, and so does each re-offer while the Session still has no managed head. Everything else follows P1 §4: the epoch, the reservation deadline, and a re-offer in every poll while the reservation is live. Java no longer builds a payload first to vet the Session; the caller's create reports any refusal, as it does under push.

The caller that recorded the demand, typically the dispatcher, sees the claim in its claim wait, selects the pull-held placement, and makes through the channel the call it would have made to a push member; for a new Session that is the create. The placement's writer token is restored at delivery (P1 §7). The create's writer acquisition consumes the reservation and the demand. Until the create arrives, the claim costs the claimer nothing but the slot Java counts for it.

A placement-only re-offer does not end a long poll by itself. In P1 the claimer is busy loading, and Java answers each poll with the re-offer at once. Here the claimer has nothing to do until the caller's request arrives, so the poll keeps waiting. It returns the re-offer with that request, with a new claim, or when the wait elapses. A claimer whose claim reply was lost learns of the claim from the first such reply.

### Harness side

- Advertise `first-placement/1` together with `holder-channel/1`.
- Accept a claim whose `load` is `null`; it starts no load.
- Keep polling while the last reply carried a placement-only claim, even with no free slot, because the request that creates the Session arrives through the poll.
- Count every Session that it received a request for, and still holds, as held for the 45 s stall rule (P1 §7). In P1.2 every held Session came from a claim load; the Session of a placement-only claim becomes resident through a request instead.

### No-head reservation rule

| State                                          | Same poller polls                               | Another poller polls                      | Push path                                                       |
| ---------------------------------------------- | ----------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------- |
| `UNASSIGNED`, demand recorded                  | Claims (epoch 1)                                | Claims; the first CAS wins                | Records demand, waits, answers the wait code until the fallback |
| `ACTIVE`, reservation live, no managed head    | The same claim, placement-only                  | Nothing                                   | Routes its call to the claimer through the channel              |
| `ACTIVE`, reservation expired, no managed head | May claim again, placement-only, at a new epoch | May claim, placement-only, at a new epoch | Records demand, because the holder is unreachable (P1 §7)       |
| `ACTIVE`, writer acquired                      | Nothing; it holds the Session                   | Nothing; writer-lease rules apply         | Routes to the holder (P1.2)                                     |

A create from an earlier epoch's claimer is refused at writer acquisition with `harness_placement_changed`, like any late grant. A fallback `assign` and a claim lock the same row. When the claim wins, `assign` returns the claimer's placement, and the caller's next selection reaches it through the channel.

## 5. Claim wait

For a caller on a virtual thread, both gates wait for the claim before they answer the wait code: P1's gate for a released or unreachable pull-held placement, and §4's gate for a Session with no placement.

- While the demand is younger than the fallback, the caller waits up to 2 s, and checks `placements.holder` whenever the wake tick (§7) finds a live pull holder holding the Session.
- When it finds a live pull-held placement, `select` returns the channel for it at once.
- When the wait ends without one, it answers the wait code as today. Demand older than the fallback is assigned at once, without a wait.
- A caller on a platform thread does not wait. Wake recovery and the message and child-result relays run on scheduler threads and call the connector for one Session after another, so a wait there would add up to 2 s per waiting Session to each pass. They answer the wait code at once, as today, and retry on their next pass.

The wait needs no measurement to justify it: a Turn whose selection answers the wait code waits at least the 1 s retry delay, which alone exceeds the first-visible-text budget proposed in §7. A wake caller that finds the claim sends its passive load through the channel, and the load converges on the resident that the claim loaded (P1 §6). The wait runs before any connector call and outside the caller's transaction: no class that calls the connector opens a transaction around it, and the read-only transactional services reach `select` only for reads, which never record demand. The dispatcher's `managedAgentExecutor` runs each task on a virtual thread, so a burst of waiting callers holds no platform thread. A caller whose wait times out leaves the demand recorded; its later retry finds the claim, which stays reserved for 30 s.

Two seconds covered four of the poll's 500 ms rechecks on another Java instance. With the wake tick (§7), a claim committed on any instance reaches the wait within about 50 ms; the bound stays at 2 s until the exit measurement shows it can shrink.

## 6. Capacity and drain

- **Resident limit.** `QWEN_HOSTED_HARNESS_MAX_SESSIONS`, a positive integer, caps resident and opening Sessions for claims. `freeSlots` becomes the smaller of the free cold-open slots and the limit minus resident and opening Sessions, floored at 0, and stays 0 while the Harness is not accepting work. Leaving it unset keeps today's value. The limit gates claims only: a push member at its limit still accepts a push create, as today.
- **Reservations count once on each side.** Java subtracts every live reservation it re-offers from `freeSlots` (P1 §4), placement-only claims included. The Harness's own count includes a claim's open once it starts, so a claim counts twice while its open runs and the Harness under-claims; that is the safe direction.
- **Signals keep flowing.** A Harness at its limit, or draining, reports 0 free slots and keeps polling while it holds Sessions (P1.2), and requests are not capacity-gated. P3 adds no mechanism here; it verifies the behavior under load (§13).
- **Drain.** The Harness stops claiming, keeps serving and releases each Session as it goes idle (#18404). A drain that times out falls back to crash recovery.

## 7. Signal latency

### Budget

The proposal requires budgets agreed from the push baseline before P3 is turned on. This design proposes the following for review:

| Signal                    | Measured from → to (public observables)                               | Proposed budget (p95, pull minus push) |
| ------------------------- | --------------------------------------------------------------------- | -------------------------------------- |
| Runnable to start         | Turn accepted → the Turn's first public event                         | ≤ 500 ms                               |
| First visible text, held  | Turn on a held Session accepted → first `item.output_text.delta`      | ≤ 500 ms                               |
| First visible text, new   | First Turn of a new Session accepted → first `item.output_text.delta` | ≤ 500 ms                               |
| Cancellation              | Cancel accepted → `turn.cancelled`                                    | ≤ 250 ms                               |
| Approval                  | Decision accepted → the resumed Turn's next public event              | ≤ 250 ms                               |
| Message to a running Turn | Message accepted → its `item.input.added`                             | ≤ 250 ms                               |

Each signal is measured on the same host and load in three modes: push with streams, push with ingest (P4), and pull. MySQL query rate and row-lock wait time are recorded in every mode. They carry no fixed budget, but any rise is explained before P3 is turned on.

On the structural floor in §1, a cross-instance channel exchange alone can exceed 250 ms, so the cancellation and approval budgets are expected to need the wake tick. P3.0 confirms or refutes that before any production code is written.

### Wake tick

P3.0 missed every pull budget, and the holder's log put the cost on the channel's rechecks: a Turn on a held Session reaches the Harness as two exchanges in a row, and when the holder polls another Java instance each exchange waits for that poll's next 500 ms recheck (#18514). Two ticks, one on each side of the channel, replace the per-waiter rechecks:

- **Work poll.** Every 50 ms while this instance has an open poll, one query finds the boots among them with a `PENDING` item within its deadline (`idx_ma_harness_request_delivery`), and one reads a mark of the claim demand that no live reservation covers: how many Sessions have it, and when the latest was recorded (`idx_ma_harness_claim_demand`). A pending item wakes its boot's poll; a changed mark wakes every open poll, since any of them may claim. The mark, not the presence of demand, decides: demand that no poller can claim yet, such as demand under a live writer lease, would otherwise wake every poll on every tick. A lapsed reservation leaves its demand uncovered, so it changes the mark too.
- **Callers.** Every 50 ms while a caller on this instance waits, one query finds which of the waited items are no longer `PENDING` or `DELIVERED`, by `(tenant_id, request_id)`, and one finds which of the Sessions that claim waits are for a live pull holder now holds, by `(tenant_id, session_id)`. Only those callers wake. A reply recorded on the caller's own instance wakes it at once, which answers P1 §7's open question.
- **Safety net.** A woken waiter runs its existing check. Each waiter still checks on its own every 5 s, which covers a failed tick and what no tick reads, such as a writer lease that lapses under recorded demand; that takeover already waits out the lease. From 2026-12-18 a waiter on a Session item skips its own check while the 500 ms batched ownership check, which reads the writer lease too, keeps finding the item open and its holder live ([request deadline amendment](2026-12-05-managed-harness-request-delivery-deadline.md)). A capability negotiation keeps its 100 ms recheck, because the polled document that can answer it is held in memory. The claim wait keeps its 2 s bound.
- **Missed wakes.** A process's poll checks never overlap. A wake that comes while one is running would otherwise be lost until the 5 s recheck, so it is recorded, and the running check looks again when it ends.
- **Cost.** At most four queries per instance per tick, 80 per second, and none while nothing waits, independent of the number of pollers and callers. Before P3.3 each open poll rechecked every 500 ms with three queries, and each waiting caller every 100 ms.

RocketMQ hints stay out of P3: the full flow must pass with the broker disabled, and the tick serves deployments without one.

## 8. Turns and signals on pull-held Sessions

P3 changes no route of P1.2's channel. It adds acceptance coverage and a latency measurement for each call P1.2 already routes:

- **Next Turn.** The dispatcher's submission travels through the channel, and the Harness takes the Turn through ingest (P1 §8).
- **Cancellation.** `HarnessCoordinator.cancel` delivers `cancelOriginalTurn` at once; the 1 s sweep and the 5 s pace re-send it until the terminal event is ingested.
- **Decisions.** Decision admission delivers through `ActionResponseCoordinator.dispatch` at once; the 1 s recovery sweep covers misses.
- **Messages and relay work.** A message queued while a Turn runs is read by the Harness itself from the Session Store between two model calls, the same way in every mode; one queued while the Session is idle becomes its next Turn. Relays call the connector, which routes through the channel.
- **A full or draining holder** receives all of these, because requests are not capacity-gated.

## 9. Slices

1. **P3.0 — baseline measurement (tests only).** `HostedPublicWorkspaceIT.measuresTurnAndSignalLatencyUnderTheSameLoadOnMySql` runs the same load in three modes on that fixture's two Java replicas and two Harness processes: push with streams, push with ingest, and pull. It reuses the out-of-pool case's topology, so pull Sessions become pull-held the way that case does it: a question parks on the push member A and the out-of-pool poller B claims the released Session. `HostedProcessCrashIT`'s measurement fixture runs one Harness with no pool, work poll or out-of-pool poller, so it does not host P3.0. Four Sessions each run ten rounds of a text Turn, a cancelled Turn, an approved Turn and a Turn that receives a queued message, so every signal gets 40 samples and a p95 is not the largest of a dozen. A fourth mode turns first placement on and runs 40 new Sessions: the first Turn of a new Session is measured there and in the push modes, and the claim-to-acquire time of placement-only claims, which includes the caller's create, is recorded for P3.2 (§2). Pull mode records demand-to-claim and claim-to-acquire times of released Sessions, and ends with one sample of P1's poll-stall rule (§13). The case is opt-in (`-Dqwen.p3.measure=true`) and prints one `P3_LATENCY` line per mode. Agree the budgets in §7 from the result.
2. **P3.1 — resident limit (Harness only).** §6. Without the variable, behavior is unchanged.
3. **P3.2 — first placement and claim wait.** §4 and §5, the feature, the flag and the poller-liveness condition. The claim wait also applies to P1's gate; it changes when a waiting caller proceeds, not where its call goes. Record the claim-to-acquire time of placement-only claims. P3.2 merges after the Hosted gate result (§2).
4. **P3.3 — wake tick.** §7. P3.0 missed every pull budget, and the channel's rechecks were the cost.

P3.0, P3.1 and P3.2 proceed in parallel. P3 exits when §14 holds with the budgets agreed in P3.0.

## 10. Compatibility and rollout

| Control plane                | Harness                                                         | Behavior                                                                                     |
| ---------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| New flag off                 | any                                                             | P1.2: a Session with no placement is assigned at once by push                                |
| New flag on                  | no `first-placement/1` poller with a free slot seen within 60 s | P1.2, on that Java instance                                                                  |
| New flag on                  | `first-placement/1` pollers                                     | First placement by claim; push fallback after 30 s                                           |
| New flag on, no push members | `first-placement/1` pollers                                     | Every Session is placed by a claim; without a claim, its caller keeps waiting as a pool wait |
| any                          | `first-placement/1` without `QWEN_HOSTED_HARNESS_MAX_SESSIONS`  | Claims are gated by cold-open slots only, as today                                           |

- **Enable.** Roll out the control plane with P3.2 first, then the Harness with `first-placement/1`, then turn the flag on once the enable gate in §2 holds. The poller-liveness condition makes the order forgiving: until a poll with the feature reaches a Java instance, that instance assigns by push.
- **Disable.** New Sessions are assigned by push at once. Placement-only reservations lapse within 30 s. Sessions already created through claims stay pull-held until they release or their holder dies, as in P1.2.
- **Harness rollback.** A Harness without the feature receives no placement-only claim.

## 11. Failure and race semantics

| Window                                                                 | Required outcome                                                                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Placement-only claim reply lost                                        | The re-offer arrives with the caller's create, or with the next reply; other pollers get nothing until the reservation expires     |
| Claimer dies before the create arrives                                 | The reservation expires and the demand stays; another poller claims at a new epoch, placement-only; the caller's create reaches it |
| Create delivered, claimer dies before acquiring                        | The caller sees an unknown outcome and retries; the reservation expires as above; the dead claimer's late acquisition is fenced    |
| Two pollers on different Java instances claim one `UNASSIGNED` Session | The row lock admits one; the other skips the Session                                                                               |
| Fallback `assign` and a claim race                                     | One placement exists; the push path's next selection reaches its owner                                                             |
| A caller's claim wait times out just before the claim                  | Its retry finds the claim within the 30 s reservation                                                                              |
| The caller never retries                                               | The reservation lapses and the Session is claimable again; repeated lapses are measured as churn                                   |
| Pollers fill up after reporting free slots                             | Demand ages to the fallback, and push assigns; where no push member exists, the caller keeps waiting                               |
| This Java instance has seen no poller with a free slot                 | Push assigns at once                                                                                                               |
| An older Harness polls                                                 | It receives no placement-only claim                                                                                                |
| A holder at its limit receives a cancellation                          | Delivered through its poll; the Turn settles with one terminal event                                                               |

## 12. Affected files

### Control plane

- `adapters/.../harness/HarnessPoolConnector.java`: the first-placement gate, the claim wait for both gates, the poller-liveness condition read from `holderPollers`, whether each poller's last poll could take a first placement, and no claim load for a Session without a managed head.
- `persistence/.../JdbcHarnessPlacementStore.java`: `claim` of an `UNASSIGNED` placement, candidate and re-offer queries that admit `UNASSIGNED` demand and report a managed head, and demand clearing in `assign`.
- `contracts/.../repository/HarnessPlacementStore.java` and `contracts/.../harness/HarnessConnector.java`: the matching signatures.
- `control-plane/.../session/HarnessWorkPoll.java`: placement-only offers only to `first-placement/1` holder-channel pollers, and placement-only re-offers that do not end a poll by themselves.
- `server/src/main/resources/application.yml` and `configuration-descriptions.json`: `qwen.managed-agent.harness-pull.first-placement.enabled`.
- P3.3: the work poll's tick in `HarnessWorkPoll.java`; the callers' tick and the local reply wake in the new `adapters/.../harness/HolderWaits.java`, which `HarnessRequestChannel.java` and `HarnessPoolConnector.java` wait on; the batched reads in `persistence/.../JdbcHarnessRequestStore.java` and `JdbcHarnessPlacementStore.java`; and the reply hook on `HarnessConnector`.

### Harness

- `packages/cli/src/serve/hosted-harness-contract.ts` and its contract tests: `first-placement/1`.
- `packages/cli/src/serve/hosted-harness-work-poll.ts`: claims without `load`, polling while one is pending, and Sessions held through requests.
- `packages/cli/src/serve/hosted-harness-session.ts` and `hosted-harness-session/session-open.ts`: `QWEN_HOSTED_HARNESS_MAX_SESSIONS` in the free-slot count.

### Tests

- Java, H2 and MySQL 8.4 (`HarnessPlacementStoreTest`, `HarnessPlacementMySqlIT`, `HarnessWorkPollTest`, `HarnessPoolConnectorTest`): the no-head matrix in §4, the `UNASSIGNED` claim CAS, the collision refusal, the fallback race, the claim wait, the liveness condition, and offers withheld from pollers without the feature.
- TypeScript (`hosted-harness-work-poll.test.ts`): placement-only claims, polling while one is pending, the stall rule for Sessions created through requests, and the resident limit.
- Real process (`HostedPublicWorkspaceIT`): §13.

## 13. Validation plan

- **Baseline first (P3.0).** Push with streams, push with ingest, and pull on pull-held Sessions; two Java instances, two Harness processes, MySQL 8.4, RocketMQ disabled; the same load in each mode; at least 40 operations per mode and signal. In the push modes both Harness processes are pool members and the Sessions are spread across them; under pull, B holds all of them. Report p50 and p95 for every signal in §7, demand-to-claim and claim-to-acquire times, and MySQL query rate and row-lock waits. One sample measures P1's poll-stall rule (P1 §7, deferred to P3 by P1 §15.4): B stays alive while its polls stop reaching Java. Recovery takes the 45 s stall window, plus what remains of the writer lease (60 s by default), plus the takeover. The sample reports the time from B's last poll reply to the Session becoming eligible for takeover, and to the first text of a Turn submitted then. This fixture has no second out-of-pool poller, so A takes the Session over through the 30 s push fallback instead of a claim; that part is the fallback window, and a claim's share is demand-to-claim plus claim-to-acquire.
- **No-head matrix**, on H2 and MySQL 8.4: hold A's placement-only claim reply, let B poll before and after the deadline, then deliver A's create late, which must be fenced. Let A acquire through the caller's create just before the deadline; B then gets nothing.
- **Gate.** New flag off: an unplaced Session is assigned at once. Flag on with no poller seen: assigned at once. Flag on with a poller seen: demand, a claim, no Java-to-Harness HTTP call, events through ingest. Pollers that report free slots but claim nothing: the push fallback after 30 s. Pollers that report no free slot: assigned at once. No push members: the Turn completes through a claim.
- **Claim wait.** A claim committed within the wait leaves the Turn's retry count unchanged and adds no retry delay.
- **Capacity.** Two pull Harness processes, one at its resident limit: new Sessions go only to the other. The full one still receives a cancellation, an approval and a next Turn for Sessions it holds, and each settles once. Then drain one Harness under load: its active Turns complete, it claims nothing, and its Sessions release as they go idle.
- **Compatibility.** A Harness without `first-placement/1` polling the same Java receives valid replies throughout and claims only released Sessions.
- **Exit measurement.** Repeat the baseline with P3.2, and with P3.3 if it landed, including the first Turns of new Sessions.

## 14. Acceptance criteria

- With the new flag off, behavior is P1.2's. With it on and no first-placement poller with a free slot seen by a Java instance, that instance assigns unplaced Sessions at once.
- With the flag on and pollers running, a new Session's first Turn is placed by a claiming poller that is not in Java's configuration, Java makes no HTTP call to it, and the Turn's events arrive through ingest.
- A lost placement-only claim reply never leads to a second claim within the reservation, and a create from an earlier epoch never acquires a writer.
- A Harness at its resident limit claims no Session while another has capacity, and still receives cancellations, decisions, messages and Turns for the Sessions it holds.
- The budgets agreed in P3.0 hold for every signal in §7, with RocketMQ disabled.
- No public route or projection changes. No schema changes.

## 15. Risks and open questions

1. **Trust.** P3 hands the writer tokens of brand-new Sessions to any holder of the shared Harness token, which widens P1 §15.3 from released Sessions to all Sessions. P3 therefore runs only in the shared-principal mode inside one mutually trusted boundary, and mixed-trust deployment stays prohibited. Per-instance identity that binds the poll, the writer grant and the reply to the instance is the condition #18514's reviewers set for crossing that boundary. It is a prerequisite for P5's independent scheduling, not part of P3.
2. **Budget numbers.** The values in §7 are proposals. P3.0 may show that the push baseline itself varies more on one host than they allow.
3. **Fallback for new Sessions.** The liveness condition covers pollers that stopped and pollers that were all full when they last polled. A poller that filled up since its last poll still makes a new Session wait the full 30 s before push assigns it, a longer delay on a first Turn than P1's on a released Session. The 30 s is provisional; re-tune it from P3.0 and P3.2 before the flag is turned on (§2).
4. **Reservation length for creates.** The claim-to-acquire time of a placement-only claim includes the caller noticing the claim and the delivery and start of the create. Until P3.2 measures it, 30 s is a provisional value (§2).
5. **Callers that do not retry promptly.** A relay whose retry interval exceeds the reservation lets each placement-only claim lapse. Measure the churn.
6. **Pure-pull deployments** still need a push member for side queries, package preparation and lifecycle operations on Sessions without a live holder, until P5.
7. **Claim wait and locks.** The wait must never run while a transaction or row lock is held (§5).
8. **Wake tick cost.** Index use of the tick's queries at production scale is unmeasured, as #18431 notes for its event tail.
9. **Fairness.** Oldest demand first does not stop one tenant from filling every free slot with new Sessions.
