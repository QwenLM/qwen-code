# Managed Harness Pull: Zero-Push Launch (P5)

[English](2026-11-30-managed-harness-pull-zero-push-launch.md) | [简体中文](2026-11-30-managed-harness-pull-zero-push-launch.zh-CN.md)

Status: proposed design, 2026-11-30. P5.0, P5.1 and the P5.5 gauges are implemented; §4, §5 and §12 record how P5.1 was built, and §11 and §15 how the gauges were. Current-state claims are checked against `main` at `1948bd1f21`. This is phase P5 of the pull-scheduling proposal in #18514, which plans the first launch with zero Push members and no Push fallback. It builds on [Managed Harness Pull for Released Sessions (P1)](2026-11-27-managed-harness-pull-released-sessions.md), [Managed Harness Pull for Turn Dispatch and Live Signals (P3)](2026-11-30-managed-harness-pull-turn-dispatch-signals.md) and [Harness event ingest](2026-11-27-managed-harness-event-ingest.md). Removing the Push code is P6.

## 1. Problem and current state

With work pull, event ingest and first placement enabled, a Harness that claims a Session serves all of its later calls through its own poll (P1 §7, P3 §4). Java still requires a configured Push member, and the 30-second fallback still covers several cases that Pull does not handle by itself:

1. **Startup.** `HarnessConfiguration` refuses work pull without `qwen.managed-agent.harness.pool.enabled`, and refuses a static pool without 1 to 256 instances.
2. **Feature contract.** `HarnessPoolConnector` sets its `contract` only when it negotiates a static member, and `feature()` answers false while the contract is null. With no member, every `supports*` method answers false:
   - Session creation refuses an initial model selection with 409 `unsupported_feature`, and the Session options report plan mode, attachments and Session skills as unsupported.
   - `HarnessCoordinator` submits Turns without requesting event ingest, because `supportsEventIngest()` is false.
   - The holder channel skips its contract comparison, because it compares only when `contract` is set.
3. **Demand.** A Session with no placement records demand only while this Java instance has seen a first-placement poller with a free slot within 60 s (`placesNew`). Otherwise `select` assigns a member at once, and with none it answers 503 `harness_pool_unavailable` without recording demand. Demand older than `CLAIM_FALLBACK_MILLIS` skips the claim wait and looks for a member. An `ACTIVE` placement that is not pull-held and whose owner is not a member never enters the gate.
4. **Bound on waiting.** `HarnessCoordinator` treats `harness_placement_released` and `harness_pool_unavailable` as pool waits that do not charge the retry budget. The only bound is the wait-churn cap: 20 consecutive failures with the default settings, about 15 minutes of backoff capped at 1 minute, after which the Turn fails with the generic `hosted_harness_unavailable`.
5. **Routes that pick a member.**
   - Lifecycle operations select with an `OperationRecord`, skip the gate and run `assignForLifecycle` or `takeoverForLifecycle` for a member. Poll claims admit only `ACTIVE` Sessions, so a Session in `CLOSING`, `ARCHIVING` or `DELETING` cannot be claimed.
   - Side queries: `prepareSideQuery` picks an accepting member round robin and keeps the query's submit, status and cancel on that process. `supportsSideQueries` requires a member.
   - Client-files registration is refused on the holder channel, because its token is random and cannot be issued again at delivery. It also selects without acquisition, so with zero members a Session without a live pull holder is refused.
   - Package preparation (`preparePackage`, `inspectPackage`, `previewPackage`) picks a member. Its archives reach 100 MiB.
6. **Recovery.** The departed-placement reaper moves expired suspensions only to a member. In the P3.0 and P3.3 diagnostic runs, a holder whose polls were cut off became eligible for takeover after about 71 to 117 s, but the next Turn produced no first text, and once failed with `runtime_preparation_timeout`. Where recovery stops is not yet known (#18514).
7. **Capacity.** Nothing exposes how much demand waits for a claim. The reference chart runs one application Pod with two Harness processes as static members and does not pass `QWEN_MANAGED_HARNESS_WORK_URL`.

These already work without a member: every call for a Session with a live pull holder goes through its channel; wake work, decisions, relays and cancellation record demand through the P1 gate; and the reads that `observe` routes (recovery inspection, cached attachments, stream observation) answer from a live holder, or as absent when there is none.

## 2. Goals, scope and prerequisites

### Goals

- Java starts and serves with zero configured Push members.
- The feature contract is known before Java receives public traffic, and equals the contract a pool would negotiate.
- Every Session that needs a Harness records demand, on whichever Java instance receives the call.
- A Turn that no poller claims ends within a configured deadline, with a specific public error code.
- Lifecycle operations, side queries and client-files registration work with zero members.
- After a poll stall or a drain, a Pull successor completes the next Turn and the old writer is fenced.
- Demand waiting for a claim is measurable, so a deployment can scale on it.
- Launch targets are absolute numbers, agreed before the load gate runs.

### Non-goals

- **Package preparation.** With zero members it keeps answering 503 `package_preparation_unavailable` (§9).
- **Independently scheduled Harness Pods and per-instance poller identity.** The launch keeps the Harness in the application Pod, inside the shared-token trust boundary (P3 §15.1).
- **Removing Push code.** The fallback, the reaper and member selection stay for deployments with members until P6.
- **An autoscaler policy, and more than one replica in the reference chart.**
- **RocketMQ hints and tenant fairness.**

### Prerequisites

1. P3.3 (#18808) before the load gate: the targets in §11 assume its 50 ms wake tick.
2. A fix for #18807, the back-to-back Turn-start tail, before the load gate.
3. The stall experiment (P5.0, §10) before the recovery fix is designed.

Slices P5.1, P5.2, P5.3 and P5.5 can be implemented now.

## 3. Design decisions

| Decision              | Choice                                                                                                                                                                                      | Rationale                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Mode                  | Pull-only mode: `qwen.managed-agent.harness.pool.enabled` with an empty `instances` list, valid only with work pull, event ingest, first placement, the Session Store and its binding key   | One configuration switch. Deployments with members keep P3 behavior until P6                                                     |
| Contract source       | The first holder-channel poller whose capabilities this instance receives, by poll or channel negotiation. Every later poller and holder must match it                                      | The homogeneity rule the pool already applies to members. No feature list to configure and keep in sync                          |
| Readiness             | In pull-only mode, readiness stays down until the contract is known                                                                                                                         | No public request sees a feature reported unsupported because no Harness has polled yet                                          |
| Demand                | Every acquiring selection without a live pull holder records demand and runs the claim wait. No `placesNew` condition and no age-based fallback                                             | Demand is in SQL, so pollers on every Java instance see it                                                                       |
| Claim deadline        | `qwen.managed-agent.harness-pull.claim-deadline`, default 120 s from the start of the wait. Past it, a Turn still waiting fails with `hosted_harness_capacity_unavailable`                  | A bound and a code the caller can act on. Durable work other than Turns keeps waiting                                            |
| Lifecycle             | Lifecycle selections record demand. Poll claims admit Sessions pending close, archive or delete, under the operation's claim, placement-only. A close contacts only a live holder           | The checks of `takeoverForLifecycle`, run in the claim. The coordinator's lifecycle load reaches the claimer through the channel |
| Side queries          | Run on the Session's holder through the holder channel. A Session without a live holder is claimed first                                                                                    | Works across Java instances with no process registry                                                                             |
| Credentials in bodies | Client-files tokens and side-query claim tokens become HMACs of their binding. The channel strips them and the shared store token before storage, and the delivering poll issues them again | The writer token's pattern. `ma_harness_request` stores no secret                                                                |
| Package preparation   | Unavailable in pull-only mode                                                                                                                                                               | Archives reach 100 MiB, beyond the channel's 16 MiB limits                                                                       |
| Fallback branch       | Skipped in pull-only mode, and deleted with the rest of Push in P6                                                                                                                          | Deleting it now would change P1.1 and mixed configurations and their tests, which P6 removes anyway                              |
| Capacity signals      | Two Micrometer gauges: Sessions waiting for a claim, and the age of the oldest such demand                                                                                                  | Database-wide values, identical on every Java instance                                                                           |

## 4. Pull-only mode

### Configuration

Pull-only mode is on when `qwen.managed-agent.harness.pool.enabled` is true and `qwen.managed-agent.harness.pool.instances` is empty. `HarnessConfiguration` then requires `qwen.managed-agent.harness-pull.enabled`, `qwen.managed-agent.event-ingest.enabled`, `qwen.managed-agent.harness-pull.first-placement.enabled`, the Session Store and `qwen.managed-agent.session-store.binding-key`, and refuses to start without any of them. With members configured, the 1 to 256 rule and every P3 behavior stay as they are. `HarnessPoolConnector` receives the mode at construction.

### Contract

- `recordHolderPoller` parses the poller's capabilities document into the `Contract` that member negotiation builds. When `contract` is null, the first one sets it. A later poller whose contract differs is not recorded as a holder poller, so it receives no claims, and Java logs the mismatch once per boot.
- `channel` sets `contract` from the negotiated capabilities when it is still null, and keeps refusing a holder whose contract differs, as today.
- The instance keeps the contract for its lifetime, as it keeps a member's.
- **Readiness.** A health contributor, `harnessContract`, is registered when the actuator is on the classpath, since the server keeps the actuator optional. A pull-only deployment adds it to the readiness group it configures (`management.endpoint.health.group.readiness.include`); the reference chart sets that group itself and adds the contributor in P5.5. The packaged `application.yml` leaves the group alone, because naming `readinessState` there fails startup wherever health probes are off. In pull-only mode it reports down until `contract` is set; otherwise it reports up. In the reference topology each Harness process polls its own Pod's Java over loopback, so the Pod becomes ready after the first poll, a few seconds after start.

A Java instance that no poller reaches stays unready. That suits the in-Pod launch topology. A topology where Harness processes poll through a load balancer must route polls to instances that are not yet ready (§18).

### Gate

In pull-only mode, `select` with `mayAcquire`:

1. routes the call to the holder's channel when the Session has a live pull holder, as today;
2. otherwise records demand, for lifecycle selections too, wakes this instance's poll waiters, and runs the claim wait on a virtual thread (P3 §5);
3. answers 409 `harness_placement_released` when the wait ends without a claim, or at once on a platform thread.

There is no `placesNew` condition and no fallback age. A placement that is not pull-held and whose owner is not a member counts as an unreachable holder: its Session records demand, and a poller claims it through the takeover CAS once the writer lease allows. The departed-placement reaper finds no member to move a placement to and stays inert. Wake recovery reaches expired suspensions through the gate instead.

## 5. Claim deadline

- `qwen.managed-agent.harness-pull.claim-deadline`, default 120 s and provisional, applies in pull-only mode.
- When a Turn that has not been submitted fails with `harness_placement_released`, `HarnessCoordinator` measures its wait from the later of the Turn's acceptance (`TurnRecord.createdAt`) and the Session's current demand (`harness_claim_requested_at`). The gate reports that demand's age, in database time, with the wait refusal it raises in pull-only mode, and the coordinator counts the age back from its own clock, so no query is added. A `harness_placement_released` refusal raised elsewhere, such as by a request enqueued after a release, carries no age and stays a plain pool wait; its next attempt reaches the gate. A Turn queued behind earlier work, or on a Session that lost its holder later, starts waiting only when the demand is recorded, and demand left by an earlier failed Turn does not shorten a new Turn's wait. Past the deadline, it fails the Turn with `hosted_harness_capacity_unavailable` and the message "No Hosted Harness claimed the Session in time." Before the deadline, the failure stays an uncharged pool wait, and its retry delay is capped at the time left before the deadline, so the Turn fails close to it rather than up to a minute later.
- The wait-churn cap stays as the outer bound.
- Other callers keep their current handling. Wake recovery, decisions, the message, child-result and channel relays and the automation scanner treat the code as a wait with no terminal outcome, because their work is durable and proceeds when a claim arrives. Lifecycle operations treat it as a self-clearing wait (§6). Side queries end with their existing interruption (§7).
- The demand stays when a Turn fails. A poller that claims the Session later loads it, finds no work, and releases it at idle suspension.
- The deadline must exceed the time the deployment needs to add capacity, and is tuned in the load gate.
- Turn error codes are not enumerated in the public OpenAPI contract, so the new code needs no contract change. The README documents it with the configuration key.

## 6. Lifecycle operations

### Calls

- The calls that need the Session open, `settleLifecycle`, `prepareLifecycleResources`, `settleLifecycleResources`, `detachLifecycle` and `runLifecycleChildOperation`, go through `lifecycleCall`, whose selection carries the `OperationRecord`. In pull-only mode the gate (§4) runs for them. A live pull holder receives the call through its channel. Otherwise demand is recorded and the caller waits for a claim. The leaf connector then loads the Session for the lifecycle (`loadLifecycleAttachment`, with `forLifecycle(operationId, claimGeneration, version)`) through the channel, and that load's writer acquisition consumes the reservation, as for any claim.
- `closeSession(operation)` only asks the holder to drop the Session; it opens nothing. In pull-only mode it goes to a live pull holder through the channel. Without one, it contacts no Harness and returns no answering boot. The coordinator then relies on its live-writer check, as it does today when a Harness that does not hold the Session answers, and sets its "settle reached the Harness" latch only when a Harness answered.

### Candidates and claims

- **Candidates.** In pull-only mode the candidate query of `first-placement/1` holder-channel pollers also admits Sessions whose status is `CLOSING`, `ARCHIVING` or `DELETING`, with the same head conditions as `ACTIVE` ones, while their open operation of that kind is leased and its claim has not expired. The candidate carries that operation's claim: its ID, kind, claim generation, owner and lifecycle protocol version. Such a candidate, and a reservation of one offered again, is always placement-only, because the coordinator's own load carries the lifecycle authority.
- **Claim.** The poll claims such a candidate with `claimForLifecycle`, which runs the takeover, or the assignment for a Session with no placement, through `lockEligible` with the candidate's operation claim: the tenant's lifecycle and tool-publication locks, then the Session row, then `requireLifecycleClaim`. These are the checks `takeoverForLifecycle` runs. An operation whose claim lapsed or moved since the candidate read refuses the claim with `workspace_lifecycle_claim_fenced`, which the poll adds to its skipped codes.
- **Lock order.** For lifecycle candidates only, the poll claim takes the tenant locks before the Session row, the order `assignForLifecycle` uses.

### Coordinator

`SessionLifecycleCoordinator` already treats `harness_placement_released` as a pool wait (`HarnessCoordinator.isPoolWait`), like the 503 `harness_pool_unavailable` that a lifecycle selection answered before. The wait does not spend the operation's retry budget, and past the budget the operation is published as `recovery_blocked` with that code, so an operation waiting for capacity stays visible. The coordinator changes only the latch: it records that the settle reached the Harness when a close returns an answering boot.

## 7. Side queries

- `HarnessConnector.prepareSideQuery()` becomes `prepareSideQuery(tenant, session)`, and `ManagedSideQueryService` passes the query's Session. The single-Harness connector ignores the Session.
- In pull-only mode the pool connector selects the Session with acquisition (§4) and returns a target bound to that selection. Its `instanceId` and `bootId` are the holder's. Its `submit`, `status` and `cancel` run through `call(selected, …)`, which queues each exchange on the Session through the holder's channel. A Session without a live holder is claimed first.
- `ManagedSideQueryService.dispatch` prepares the target on the request thread today. It moves the preparation into the task it already hands to `managedAgentExecutor`, whose virtual threads run the claim wait. The query's claim is still taken after preparation, so it names the holder.
- When the claim wait ends without a claim, the query ends as `side_query_dispatch_interrupted`, like any dispatch failure today.
- If the holder releases or loses the Session while a query runs, the query keeps running in that process and writes its result through its claim, which binds the instance and boot, not the placement. The service's status probes then fail at enqueue, because the placement moved. The service already logs probe failures and leaves the outcome to the result or the query deadline.
- `supportsSideQueries` in pull-only mode depends only on the contract feature.
- Costs: side queries run on the process that also runs the Session's Turns, and a side query on a released Session claims it, which is a passive load when the Session has a managed head.

## 8. Credentials in channel bodies

Today `HolderRequestCredentials` removes only `managedSessionStore.writerToken` before a body is stored, and the delivering poll issues it again for the placement. Side-query and client-files bodies carry three more credentials:

| Body                                 | Field         | Today                                            | P5                                                                                              |
| ------------------------------------ | ------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Side-query submit, status and cancel | `claim.token` | Two random UUIDs; `ma_side_query` stores its key | HMAC of tenant, query, claim instance, boot and generation. The table still stores only its key |
| Side-query submit                    | `store.token` | The shared Harness bearer token                  | Stripped, and restored from settings                                                            |
| Client-files `register`              | `token`       | 32 random bytes; the relay stores its SHA-256    | HMAC of tenant, Session, server ID and generation. The relay still stores only its SHA-256      |

- Both HMACs use the Session Store binding key under a distinct purpose prefix, so neither can be confused with a writer token.
- The channel strips all four fields before it stores a body. The delivering poll restores them: the writer token as today, the store token from settings, and the two derived tokens from the fields that stay in the body (query ID, claim instance, boot and generation; server ID and generation) and the item's tenant and Session.
- Client-files registration then runs on the holder: the pool connector drops the `isChannel` refusal, and in pull-only mode `clientFilesOperation` selects with acquisition, so a Session without a live holder is claimed before registration.

## 9. Other routes

- **Reads.** The reads that `observe` routes, `inspectRecovery`, `cachedRecoveryAttachment`, `discardManagedRecovery` and `observeStream`, already answer from a live pull holder through its channel, or as absent when there is none. `inspectUnattachedRecovery` answers only for an `ACTIVE` placement. None needs a member, and P5 changes none of them.
- **Runtime-skill reads.** `runtimeSkillCandidates`, `runtimeSkillSnapshot` and `runtimeSkillArchive` require the original Runtime owner, and answer 409 `managed_extension_owner_unavailable` without a live holder, as they already do for pull-held Sessions. P5 keeps that.
- **Package preparation.** It stays unavailable in pull-only mode: `supportsPackagePreparation` keeps its value, and `packagePreparationMember` keeps answering 503 `package_preparation_unavailable` with no member. A later slice needs requests addressed to a chosen process rather than to a placement, because preparation, the archive fetch and the release must reach the same process, and a transfer path for 100 MiB archives, such as staging them as Store resources.

## 10. Recovery after a poll stall

P1 §7's stall rule frees a stalled holder's writer leases, and a successor can then claim the Session. In the P3.0 and P3.3 diagnostic runs the Session became eligible for takeover, but the next Turn produced no first text. The P3.0 analysis suspects the Runtime the live holder keeps, which a successor cannot use. P5 does not guess the fix.

**P5.0, tests only.** With two Java instances, two Harness processes and MySQL 8.4, run the same Session and workload in two arms:

- **Stalled.** Block only the holder's work polls, as the P3.0 sample does.
- **Drained.** Stop the holder through its normal drain, so its Runtime is released.

At each checkpoint, record both placement epochs and owners, the Runtime binding's identity, generation and state, its Runtime Session owner when there is one, the next Turn's acceptance and dispatch, and its first terminal event or typed preparation failure. Keep the late-writer rejection as a control.

- If the drained arm recovers and the stalled arm does not, the fix belongs in the Runtime ownership transition.
- If both fail, the dispatch and preparation path needs its own trace.

**P5.4** implements the fix. This design is amended with it before code is written. The fix must not force-release a live Runtime or weaken writer fencing.

## 11. Capacity, deployment and launch targets

### Gauges

- `managed.harness.claim.demand`: Sessions with recorded demand and no live reservation.
- `managed.harness.claim.oldest_age`: milliseconds since the oldest such demand, in database time, or 0 when there is none.

Both come from one query on the demand index, cached for 5 s on each instance, and are registered on the Spring `MeterRegistry`. Because the values are database-wide and every Java instance reports the same numbers, aggregate them across instances with `max`, not `sum` (`sum` multiplies the signal by the replica count). Micrometer core already reaches the classpath through the actuator starter. The server POM declares it, as the module rules require for a library used directly, and keeps it optional like the actuator. The gauges are registered only with work pull enabled and Micrometer present. The oldest age is a time gauge, so each registry reports it in its base time unit, such as seconds for Prometheus. The actuator's web exposure stays `health,info` by default, and a deployment exposes the gauges through its own management endpoint.

### Deployment

- A deployment scales the application Pod out while the oldest demand age stays above a few seconds, and keeps at least one Pod. Each Pod drains its Harness processes before termination (P3 §6).
- The reference chart drops the static member list. It sets the three pull flags and passes `QWEN_MANAGED_HARNESS_WORK_URL`, the Pod's internal origin, to both Harness containers, which keep their loopback listeners for claim loads. It stays a single replica with the `Recreate` strategy and does not autoscale.

### Launch targets

The proposed targets apply on the launch topology, with P3.3 and the #18807 fix in place, measured as p95 over at least 40 operations per signal. They sit above the P3.3 diagnostic measurements from one CI runner: medians of 26 to 38 ms for holder-channel delivery, about 0.46 s from Turn accepted to `turn.started` and about 630 ms for cancellation; 787 ms from demand to claim for new Sessions; and a p95 of 136 ms from claim to writer acquisition.

| Signal                            | From → to                                                      | Proposed p95   |
| --------------------------------- | -------------------------------------------------------------- | -------------- |
| Turn start, held Session          | Turn accepted → `turn.started`                                 | ≤ 1 s          |
| Turn start, new Session           | First Turn accepted → `turn.started`                           | ≤ 3 s          |
| Cancellation                      | Cancel accepted → `turn.cancelled`                             | ≤ 1 s          |
| Approval                          | Decision accepted → the resumed Turn's next public event       | ≤ 1 s          |
| Demand to claim, with a free slot | Demand recorded → claim committed                              | ≤ 1.5 s        |
| Claim to writer acquisition       | Claim committed → reservation consumed                         | ≤ 1 s          |
| No eligible poller                | Start of the wait (§5) → `hosted_harness_capacity_unavailable` | Deadline + 5 s |
| Unexpected errors and timeouts    | Any failure outside the designed outcomes                      | 0              |

First visible text and message pickup include model latency. They are reported in every run and not gated.

## 12. Slices

1. **P5.0: stall experiment (tests only).** §10. It runs on the existing fixture now.
2. **P5.1: pull-only mode.** §4 and §5: configuration, contract and readiness, the gate and the claim deadline. No SQL change. Lifecycle selections keep their current path until P5.2, which makes their Sessions claimable and routes them through the gate (§6).
3. **P5.2: lifecycle claims.** §6: candidate and claim SQL, close routing and the coordinator's wait. Needs MySQL evidence for the lock order.
4. **P5.3: channel credentials, client files and side queries.** §7 and §8.
5. **P5.4: recovery fix.** After P5.0, with the amendment to §10.
6. **P5.5: gauges and reference chart.** §11.
7. **P5.6: launch gate.** §16's load, no-poller, recovery and rollback runs, after P3.3, the #18807 fix and P5.1 to P5.5.

P5.0 to P5.3 and P5.5 proceed in parallel. P5 exits when §17 holds.

## 13. Compatibility, rollout and rollback

| Configuration                                                        | Behavior        |
| -------------------------------------------------------------------- | --------------- |
| Static members configured, any flags                                 | P3, unchanged   |
| Pool enabled, no members, all required flags and the binding key set | Pull-only mode  |
| Pool enabled, no members, a required flag or the binding key missing | Startup refused |

- **Harness.** Pull-only mode needs pollers that advertise `work-pull/1`, `holder-channel/1`, `event-ingest/1` and `first-placement/1` and set `QWEN_MANAGED_HARNESS_WORK_URL`. A poller without `holder-channel/1` and `event-ingest/1` receives no claims, since no member rule admits it. A holder-channel poller without `first-placement/1` claims only released Sessions that have a managed head. P5 changes no Harness code, unless the recovery fix (P5.4) does.
- **Version changes.** Under `Recreate`, every Harness process stops together. Pull-held Sessions' writer leases lapse within 60 s, request items expire at their deadlines, reservations lapse within 30 s, and recorded demand persists. The new version's pollers claim the Sessions through the expired-lease arm, and running Turns recover through the existing lapsed-lease paths. Rolling back to an earlier pull-only build follows the same path, as long as its schema matches.
- **The first pull-only release** has no pull-only predecessor. An earlier build needs static members, which is the P3 configuration that the launch decision excludes. A defect found after launch is therefore fixed by rolling forward.

## 14. Failure and race semantics

| Window                                                                | Required outcome                                                                                                |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| No poller reaches a Java instance                                     | That instance stays unready; the others serve                                                                   |
| A poller's contract differs from the instance's                       | It receives no claims; Java logs the mismatch once per boot                                                     |
| No eligible poller for a Turn                                         | The Turn waits; at the deadline it fails with `hosted_harness_capacity_unavailable`; the demand stays           |
| A poller frees a slot before the deadline                             | It claims; the waiting caller's claim wait or next attempt reaches it through the channel                       |
| A lifecycle operation's claim lapses between candidate read and claim | The claim is refused with `workspace_lifecycle_claim_fenced` and skipped                                        |
| A lifecycle claim's reservation lapses before the lifecycle load      | Another poller claims at a new epoch; the late load is fenced at writer acquisition                             |
| Close with no live holder                                             | No Harness is contacted; the live-writer check decides                                                          |
| A side query's holder releases the Session mid-query                  | The query writes its result through its claim; status probes fail at enqueue and are logged                     |
| No poller claims the Session of a side query                          | The query ends as `side_query_dispatch_interrupted`                                                             |
| A stored request body is read from `ma_harness_request`               | It carries no token: writer, store, claim and client-files tokens are restored only at delivery                 |
| An `ACTIVE` placement that is not pull-held, with no member owner     | Its Session records demand; a poller claims it once the writer lease allows                                     |
| All Harness processes restart together                                | Leases lapse, demand persists, new pollers claim; each running Turn settles once through the lapsed-lease paths |

## 15. Affected files

### Control plane

- `server/.../config/HarnessConfiguration.java`: pull-only validation, the mode passed to the connector, and the `harnessContract` contributor, registered only when the actuator is present.
- `server/src/main/resources/application.yml` and the module's `configuration-descriptions.json`: `qwen.managed-agent.harness-pull.claim-deadline`.
- `server/pom.xml`: `micrometer-core`, optional.
- `adapters/.../harness/HarnessPoolConnector.java`: the mode, the contract from pollers and holders, the gate, lifecycle selection, close routing, the side-query target, client-files selection, `supportsSideQueries`, and the readiness contributor.
- `contracts/.../harness/HarnessConnector.java`, `adapters/.../harness/QwenHostedHarnessConnector.java`, `SdkHarnessBoundary.java` and `UnavailableHarnessConnector.java`: `prepareSideQuery(tenant, session)`.
- `contracts/.../harness/HolderRequestCredentials.java`: the three added fields.
- `contracts/.../security/WriterCredentialPolicy.java`: the two purpose-separated HMACs.
- `control-plane/.../session/HarnessWorkPoll.java`: restoring the added fields at delivery, lifecycle candidates for `first-placement/1` pollers, and the skipped code.
- `control-plane/.../session/HarnessCoordinator.java`: the claim deadline.
- `control-plane/.../session/SessionLifecycleCoordinator.java`: the latch only on an answered close.
- `control-plane/.../session/ManagedSideQueryService.java`: preparation inside the executor task, with the Session.
- `control-plane/.../session/ClientFilesRelayService.java`: the derived registration token.
- `persistence/.../ManagedSideQueryStore.java`: the derived claim token.
- `persistence/.../JdbcHarnessPlacementStore.java` and `contracts/.../repository/HarnessPlacementStore.java`: lifecycle candidates and `claimForLifecycle`, and the gauge query.
- `contracts/.../harness/HarnessConnector.java` and `SdkHarnessBoundary.java`: `pullOnly()`, which the work poll reads to offer lifecycle candidates.
- `server/.../config/HarnessClaimDemandGauges.java`: the gauge binder, registered by `HarnessConfiguration` next to the `harnessContract` contributor.

### Deployment

- `deploy/kubernetes/chart/templates/deployment.yaml`, `deploy/kubernetes/chart/values.yaml` and `deploy/kubernetes/README.md` with its Chinese version: no member list, the pull flags, the work URL and `harnessContract` in the readiness group.

### Harness

- None, unless P5.4 needs it.

### Tests

- Java, H2 and MySQL 8.4: `HarnessPoolConnectorTest`, `HarnessWorkPollTest`, `HarnessPlacementStoreTest`, `HarnessPlacementMySqlIT`, `HarnessCoordinator` tests, `SessionLifecycleCoordinator` tests, side-query and client-files tests, and `HolderRequestCredentials` tests.
- Real process: a pull-only fixture in `HostedPublicWorkspaceIT`.
- Chart: `deploy/kubernetes/chart.test.mjs`.

## 16. Validation plan

- **Unit and H2.**
  - Startup accepts pull-only mode only with every required setting, and keeps the 1 to 256 rule with members.
  - The contract comes from the first poll or channel negotiation; a different contract gets no claims; readiness is down until then.
  - The gate records demand for a new, released, unreachable or non-pull-held Session, without `placesNew` or fallback.
  - The claim deadline fails a waiting Turn with its code near the deadline, measures a Turn queued behind earlier work from its demand, ignores demand left by an earlier failed Turn, and leaves non-Turn callers waiting.
  - Lifecycle candidates and claims; a close without a live holder contacts no Harness.
  - Credential stripping and restoration round-trip for all four fields; derived tokens verify against the stored keys.
  - The side-query target routes submit, status and cancel through the channel; the gauges' values.
- **MySQL 8.4.**
  - A lifecycle claim racing the lifecycle coordinator's own selection and another poller: one placement epoch acquires a writer.
  - A claim refused after the operation's claim lapses.
  - No deadlock under the tenant-first lock order with concurrent Turn claims for the same tenant.
- **Real process.** Two Java instances, two Harness processes, zero members, MySQL 8.4 and RocketMQ disabled, through the normal configuration path.
  - New and held Sessions: first Turn, next Turn, cancellation, approval and a queued message. Zero direct Java-to-Harness Session calls, zero private Harness event streams, public SSE replay from the same cursor, and exactly one terminal event each.
  - Session options and creation with an initial model selection right after startup.
  - No poller: stop both pollers; a Turn fails with `hosted_harness_capacity_unavailable` near the deadline; restart one; the demand is claimed; the next Turn completes.
  - Close, archive and delete a released bound Session, including a lost claim reply and a lapsed operation claim.
  - A side query on a held and on a released Session, and a holder release during a query.
  - Client-files registration on a held and on a released Session, and no token in the stored request bodies.
  - Stalled and drained holders (P5.0), and after P5.4 the replacement completes the next Turn with one terminal event while the old writer is refused.
- **Load gate.** The §11 targets on the launch topology, with steady and burst load, new and held Sessions, full and draining Harnesses, poll stalls and a period with no free slot. Report p50 and p95, errors, timeouts, the gauges, MySQL query rate and row-lock waits, and use them to tune the claim deadline and the 30-second reservation.
- **Rollback drill.** Recreate the deployment with pull-held Sessions and live reservations present. Every in-flight Turn ends with one terminal event, and no Session has two effective writers.

## 17. Acceptance criteria

- Java starts with zero Push members and exposes the same feature contract as with a pool, before it reports ready.
- Every new and released Session records demand on whichever Java instance receives its call.
- A Turn that no poller claims fails with `hosted_harness_capacity_unavailable` by its deadline; a poller that frees a slot before then serves it.
- Lifecycle operations, side queries and client-files registration succeed with zero members; package preparation answers `package_preparation_unavailable`.
- After both a poll stall and a normal drain, a Pull successor completes the next Turn with one terminal event, and the old writer is fenced.
- `ma_harness_request` never stores a token.
- The agreed launch targets hold in the load gate, with RocketMQ disabled.
- The rollback drill ends every in-flight Turn once.
- With static members configured, behavior is P3's.

## 18. Risks and open questions

1. **Deadline length.** 120 s is a placeholder. Too short fails Turns that new capacity would have served; too long hides an outage from users.
2. **Leftover demand.** A Turn that fails at the deadline leaves its demand, so a later claim opens a Session with no work. The cost is one cold open per failed Turn; measure it in the no-poller run.
3. **Polling through a load balancer.** Readiness depends on a poll reaching the instance. Such a topology must route polls to instances that are not ready, or the contract needs a shared source.
4. **Mixed versions.** The contract rule refuses a holder from another version. `Recreate` avoids that; a rolling update across Pods would make a newer instance unable to serve Sessions held by older Harness processes until they release.
5. **Lifecycle locks in the poll path.** A lifecycle claim takes tenant-level locks. Contention with Workspace lifecycle and tool publication for the same tenant needs measurement.
6. **Side-query cost on the holder.** A side query on a released Session loads it. If that is too costly, a later slice can route side queries to any poller instead.
7. **Recovery fix.** Unknown until P5.0 reports. It may need a Harness or Runtime Broker change.
8. **Package preparation** stays unavailable at launch.
9. **Runtime-skill reads** need a live holder.
10. **Gauge exposure.** The actuator's default exposure does not publish them. A deployment must expose them without widening public access.
11. **Trust boundary.** Unchanged from P3 §15.1: every poller shares one token inside one trusted boundary.
12. **Departure from the #18514 plan text.** The issue says to remove the fallback branch. This design skips it in pull-only mode and leaves its deletion to P6, so that P1.1 and mixed configurations keep their tested behavior until then.
