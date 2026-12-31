# Managed Harness Pull: Zero-Push Launch (P5)

[English](2026-11-30-managed-harness-pull-zero-push-launch.md) | [简体中文](2026-11-30-managed-harness-pull-zero-push-launch.zh-CN.md)

Status: proposed design, 2026-11-30, amended 2026-12-02 (mixed Harness versions, #18982). P5.0 to P5.5 are implemented. §4, §5 and §12 describe the P5.1 implementation, §6 describes P5.2, §7 and §8 describe P5.3, §10 describes P5.4, and §11 and §15 describe P5.5's gauges and reference chart. Current-state claims are checked against `main` at `1948bd1f21`, those in §7 and §8 at `56a5c36cb2`, and §10's at `b686d0837a`. This is phase P5 of the pull-scheduling proposal in #18514, which plans the first launch with zero Push members and no Push fallback. It builds on [Managed Harness Pull for Released Sessions (P1)](2026-11-27-managed-harness-pull-released-sessions.md), [Managed Harness Pull for Turn Dispatch and Live Signals (P3)](2026-11-30-managed-harness-pull-turn-dispatch-signals.md) and [Harness event ingest](2026-11-27-managed-harness-event-ingest.md). Removing the Push code is P6.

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
6. **Recovery.** The departed-placement reaper moves expired suspensions only to a member. In the P3.0 and P3.3 diagnostic runs, a holder whose polls were cut off became eligible for takeover after about 71 to 117 s, but the next Turn produced no first text, and once failed with `runtime_preparation_timeout`. P5.0 later traced that failure to its fixture and found the remaining time in claim waits (§10).
7. **Capacity.** Nothing exposes how much demand waits for a claim. The reference chart runs one application Pod with two Harness processes as static members and does not pass `QWEN_MANAGED_HARNESS_WORK_URL`.

These already work without a member: every call for a Session with a live pull holder goes through its channel; wake work, decisions, relays and cancellation record demand through the P1 gate; and the reads that `observe` routes (recovery inspection, cached attachments, stream observation) answer from a live holder, or as absent when there is none.

## 2. Goals, scope and prerequisites

### Goals

- Java starts and serves with zero configured Push members.
- The feature contract is known before Java receives public traffic, and is shared across replicas in SQL ([Shared SQL Hosted Harness Feature Contract Across Replicas](2026-12-03-managed-harness-shared-contract.md)).
- Forward-compatible Harness versions claim and hold Sessions side by side during rolling upgrades, without a Java restart (#18982).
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

| Decision              | Choice                                                                                                                                                                                                                                                                                                                 | Rationale                                                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Mode                  | Pull-only mode: `qwen.managed-agent.harness.pool.enabled` with an empty `instances` list, valid only with work pull, event ingest, first placement, the Session Store and its binding key                                                                                                                              | One configuration switch. Deployments with members keep P3 behavior until P6                                                     |
| Contract source       | Shared active contract persisted in SQL (`ma_harness_contract`), leased for 60 s in database time ([shared contract design](2026-12-03-managed-harness-shared-contract.md)). Forward-compatible pollers (`satisfies(active)`) claim immediately and promote after lease expiry; weaker pollers are refused fail-closed | Keeps all replicas converged with no feature list to maintain. Forward-compatible upgrades incur no claim brownout (#18982)      |
| Readiness             | In pull-only mode, readiness stays down until the contract is known                                                                                                                                                                                                                                                    | No public request sees a feature reported unsupported because no Harness has polled yet                                          |
| Demand                | Every acquiring selection without a live pull holder records demand and runs the claim wait. No `placesNew` condition and no age-based fallback                                                                                                                                                                        | Demand is in SQL, so pollers on every Java instance see it                                                                       |
| Claim deadline        | `qwen.managed-agent.harness-pull.claim-deadline`, default 120 s from the start of the wait. Past it, a Turn still waiting fails with `hosted_harness_capacity_unavailable`                                                                                                                                             | A bound and a code the caller can act on. Durable work other than Turns keeps waiting                                            |
| Lifecycle             | Lifecycle selections record demand. Poll claims admit Sessions pending close, archive or delete, under the operation's claim, placement-only. A close contacts only a live holder                                                                                                                                      | The checks of `takeoverForLifecycle`, run in the claim. The coordinator's lifecycle load reaches the claimer through the channel |
| Side queries          | Run on the Session's holder through the holder channel. A Session without a live holder is claimed first                                                                                                                                                                                                               | Works across Java instances with no process registry                                                                             |
| Credentials in bodies | Side-query claim tokens become HMACs of their claim, and client-files tokens HMACs of their Session and a nonce the body carries. The channel strips them and the shared store token before storage, and the delivering poll issues them again                                                                         | The writer token's pattern. `ma_harness_request` stores no secret                                                                |
| Package preparation   | Unavailable in pull-only mode                                                                                                                                                                                                                                                                                          | Archives reach 100 MiB, beyond the channel's 16 MiB limits                                                                       |
| Fallback branch       | Skipped in pull-only mode, and deleted with the rest of Push in P6                                                                                                                                                                                                                                                     | Deleting it now would change P1.1 and mixed configurations and their tests, which P6 removes anyway                              |
| Capacity signals      | Two Micrometer gauges: Sessions waiting for a claim, and the age of the oldest such demand                                                                                                                                                                                                                             | Database-wide values, identical on every Java instance                                                                           |

## 4. Pull-only mode

### Configuration

Pull-only mode is on when `qwen.managed-agent.harness.pool.enabled` is true and `qwen.managed-agent.harness.pool.instances` is empty. `HarnessConfiguration` then requires `qwen.managed-agent.harness-pull.enabled`, `qwen.managed-agent.event-ingest.enabled`, `qwen.managed-agent.harness-pull.first-placement.enabled`, the Session Store and `qwen.managed-agent.session-store.binding-key`, and refuses to start without any of them. With members configured, the 1 to 256 rule and every P3 behavior stay as they are. `HarnessPoolConnector` receives the mode at construction.

### Contract

- `recordHolderPoller` parses the poller's capabilities document into a `HarnessContract`. The document must negotiate through the SDK, name the polling process and have `event-ingest/1`, or the poller receives no claims and Java logs that once per boot.
- The active `contract` is shared across replicas in SQL (`ma_harness_contract`) with a 60 s database-time lease ([shared contract design](2026-12-03-managed-harness-shared-contract.md)). A poller whose contract satisfies the active contract (`satisfies(active)`) is eligible to claim; forward-compatible supersets log their additional capabilities once per boot and promote the shared contract once the older lease expires. Weaker or incompatible pollers are refused fail-closed (logging lacked/added capabilities once per boot) and never degrade the active contract.
- **Claims.** Before it claims a candidate, the poll asks `servesClaim`. The poller's own channel client answers from its capabilities: the features that the Session's pins and selections need, or for a lifecycle claim the protocol and profile of the operation. A candidate the poller does not serve stays for another one. This also covers a placement-only claim, which builds no load that could refuse.
- **Holders.** `channel` checks `agrees` (`event-ingest/1` and `satisfies(active)`, performing one unthrottled SQL sync on mismatch before refusing with `503 harness_pool_unavailable`), so forward-compatible holders remain reachable across replicas and weaker holders remain fail-closed rejected. Channels open under a lock of their own holder, so a holder that does not answer its negotiation delays no other poller's claims.
- **Package preparation** is advertised when the shared contract has both package-preparation features and object links are configured; `acceptsPackagePreparation` ensures the work poll delivers package work only to an eligible poller whose negotiated contract includes both features.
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
- **Runtime preparation vs. claim deadline.** Pre-admission Runtime preparation (`prepareRuntime`) keeps its own bounded readiness interval (`preparationTimeout`, failing with `runtime_preparation_timeout`) and still runs before `attach` so a cancelled or failed warm never consumes a claim. In pull-only mode, while a Turn that has not been submitted is still waiting for warm completion (or in retryable warm backoff), each pass checks Turn ownership (dispatch lease, owner and cancellation) and then checks `unclaimedDemandAgeMillis` — the database-time age of `harness_claim_requested_at` only when it is present and no live pull holder covers the Session. If unclaimed demand exists and the same `max(TurnRecord.createdAt, demandSince) + claimDeadline` bound has elapsed, the Turn fails promptly with `hosted_harness_capacity_unavailable` without cancelling the shared warm future, instead of hanging up to `preparationTimeout`. If no demand is recorded yet, a live pull holder exists, or the unclaimed demand is still within its own window when `preparationTimeout` elapses, the Turn keeps failing with `runtime_preparation_timeout` — a Runtime future expiring is never treated as proof that no Harness claimed the Session. When `prepareRuntime` returns immediately for an already-attached Session with a confirmed-fresh live binding (#23371), `attach()` immediately enforces the same `claimDeadline` through `HarnessClaimWait`.
- The wait-churn cap stays as the outer bound.
- Other callers keep their current handling. Wake recovery, decisions, the message, child-result and channel relays and the automation scanner treat the code as a wait with no terminal outcome, because their work is durable and proceeds when a claim arrives. Lifecycle operations treat it as a self-clearing wait (§6). Side queries end with their existing interruption (§7).
- A Turn that fails or is cancelled before its submission clears the Session's demand in the transaction that ends it. Candidates are served oldest demand first, so demand left behind would make pollers open Sessions for Turns that are already gone while newer Turns time out (#19580). A claim already reserved for that Turn stays on the Session, but without its demand it no longer counts against its poller's free slots, which it would otherwise do for the rest of its 30 s reservation (#21906). A poller that read the Session as a candidate before the Turn ended is refused the claim and moves on to its next candidate. A Session has one active Turn at a time, and other work waiting for the same Session records demand again when it retries. A submitted Turn that fails keeps the demand, since it can leave state that only a later open settles.
- A call that needs a Session with no journal and no active Turn, such as the MCP read of a Session never started, also records demand, and gives up after its claim wait. No Turn ends to clear that demand, so pollers kept reserving the Session, one 30 s reservation after another, for a caller long gone (#22650). Its demand therefore lasts for one whole reservation: when a poller next picks the Session and that reservation ran out unused, the claim transaction drops the demand instead of reserving again, and the poller moves on to its next candidate. The demand is not dropped when the caller gives up, because it does not say who recorded it and a retry may still use the claim. Nor is it dropped when the claim is granted, because until the create arrives only the reservation keeps the slot from being handed out twice. A caller that returns after the drop records new demand. An active Turn keeps its demand and its place, as before.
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

- **Current state.** `SdkHarnessBoundary`, which wraps every production connector, forwards neither `supportsSideQueries` nor `prepareSideQuery`, so both answer the interface defaults. A side query is therefore unsupported with any Harness, and admission refuses it with 503 `side_query_unavailable`. The process test (`HostedSideQueryProcessIT`) drives the Harness through the SDK directly and does not cover this. P5.3 forwards both, and converts failures of the target's calls as it does for a context-compression submission.
- `HarnessConnector.prepareSideQuery()` becomes `prepareSideQuery(tenant, session)`, and `ManagedSideQueryService` passes the query's Session. The single-Harness connector ignores the Session.
- With members, the pool connector keeps choosing an accepting member round robin.
- In pull-only mode the pool connector selects the Session with acquisition (§4) and returns a target bound to that selection. Its `instanceId` and `bootId` are the holder's. Its `submit`, `status` and `cancel` run through `call(selected, …)`, which queues each exchange on the Session through the holder's channel. A Session without a live holder is claimed first.
- `ManagedSideQueryService.dispatch` prepares the target on the request thread today. It moves the preparation into the task it already hands to `managedAgentExecutor`, whose virtual threads run the claim wait. The query's claim is still taken after preparation, so it names the holder.
- When the claim wait ends without a claim, the query ends as `side_query_dispatch_interrupted`, like any dispatch failure today.
- If the holder releases or loses the Session while a query runs, the query keeps running in that process and writes its result through its claim, which binds the instance and boot, not the placement. The service's status probes then fail at enqueue, because the placement moved. The service already logs probe failures and leaves the outcome to the result or the query deadline.
- `supportsSideQueries` in pull-only mode depends only on the contract feature.
- Costs: side queries run on the process that also runs the Session's Turns, and a side query on a released Session claims it, which is a passive load when the Session has a managed head.

## 8. Credentials in channel bodies

Today `HolderRequestCredentials` removes only `managedSessionStore.writerToken` before a body is stored, and the delivering poll issues it again for the placement. Side-query and client-files bodies carry three more credentials:

| Body                                 | Field         | Today                                            | P5                                                                                                              |
| ------------------------------------ | ------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Side-query submit, status and cancel | `claim.token` | Two random UUIDs; `ma_side_query` stores its key | HMAC of tenant, query, claim instance, boot and generation. The table still stores only its key                 |
| Side-query submit                    | `store.token` | The shared Harness bearer token                  | Stripped, and restored from settings                                                                            |
| Client-files `register`              | `token`       | 32 random bytes; the relay stores its SHA-256    | HMAC of tenant, Session, server ID and the registration's `tokenNonce`. The relay still stores only its SHA-256 |

- **The client-files token is not derived from the generation.** A refused registration's compensation rewinds the binding to the previous generation, so the next registration reuses the refused one's generation (`ClientFilesRelayStore.restore`). The token is the only admission of the relay's MCP leg, so a token derived from the generation would let a Runtime that installed the refused registration reach the browser of the next one. Each registration body therefore carries 16 random bytes in `tokenNonce`, which the Harness ignores and which is no secret without the binding key.
- Both HMACs use the Session Store binding key under a distinct purpose prefix, so neither can be confused with a writer token. Without a binding key, as with a single Harness on loopback, both tokens stay random. Such a deployment has no holder channel, since the pool requires the key.
- The channel recognizes the bodies by path: `POST /side-queries`, `POST /side-queries/{id}/status` and `POST /side-queries/{id}/cancel`, whose query ID is only in the path, and the `register` action of `POST /session/{id}/client-files`. It strips all four fields before it stores a body. The delivering poll restores them: the writer token as today, the store token from settings, and the two derived tokens from the fields that stay in the body or the path (query ID, claim instance, boot and generation; server ID and nonce) and the item's tenant and Session.
- Client-files registration then runs on the holder: the pool connector drops the `isChannel` refusal, and in pull-only mode a registration selects with acquisition, so a Session without a live holder is claimed before registration. An unregistration selects without acquisition, since a Session with no live holder has no registered client to drop.
- The gate's claim wait runs only on a virtual thread (§4), and a registration arrives on a request thread. `ClientFilesRelayService` therefore runs the registration's dispatch on a `managedAgentExecutor` virtual thread and waits for it. Without this, the first registration on a released Session would always fail, and the Web Shell does not retry a failed registration.
- **Session-aware capability.** `supportsClientFiles(session)` asks a reachable member whether the Session's profile admits client files: a foreground-only or profile-less Session is refused by the Harness with 409 `hosted_client_files_profile_unsupported`. With no reachable member it answers true today, so in pull-only mode it would advertise client files for every Session. The answer depends only on the Session and its Workspace storage, which every leaf connector reads alike, so without a reachable member the pool asks a leaf connector that it creates once for this and that never contacts a Harness.

## 9. Other routes

- **Reads.** The reads that `observe` routes, `inspectRecovery`, `cachedRecoveryAttachment`, `discardManagedRecovery` and `observeStream`, already answer from a live pull holder through its channel, or as absent when there is none. `inspectUnattachedRecovery` answers only for an `ACTIVE` placement. None needs a member, and P5 changes none of them.
- **Runtime-skill reads.** `runtimeSkillCandidates`, `runtimeSkillSnapshot` and `runtimeSkillArchive` require the original Runtime owner, and answer 409 `managed_extension_owner_unavailable` without a live holder, as they already do for pull-held Sessions. P5 keeps that.
- **Package preparation.** It stays unavailable in pull-only mode: `supportsPackagePreparation` keeps its value, and `packagePreparationMember` keeps answering 503 `package_preparation_unavailable` with no member. A later slice needs requests addressed to a chosen process rather than to a placement, because preparation, the archive fetch and the release must reach the same process, and a transfer path for 100 MiB archives, such as staging them as Store resources. [Pull package preparation through object links](2026-12-01-managed-harness-pull-package-preparation.md) replaces this plan: one item that any capable poller may receive runs the whole job, and the bytes move through signed object storage links.

## 10. Recovery after a poll stall or a drain

P1 §7's stall rule frees a stalled holder's writer leases, and a successor can then claim the Session. In the P3.0 and P3.3 diagnostic runs the Session became eligible for takeover, but the next Turn produced no first text. The P3.0 analysis suspected the Runtime the live holder keeps. P5 did not guess the fix and measured first.

### P5.0 findings

P5.0 (#18822, with the durable-Runtime fixture of #18828) runs two Java instances, two Harness processes and MySQL 8.4 in two arms. The **stalled** arm blocks only the holder's work polls. The **drained** arm stops the holder through its normal drain. Each checkpoint records both placement epochs and owners, the Runtime binding, the next Turn's dispatch and its terminal event, with the late-writer rejection as a control.

- **The earlier preparation timeouts came from the fixture.** It ran non-durable local Runtimes, and a Runtime Broker observes only the Workers it launched. The Java instance that had not launched the Worker therefore saw it as unknown until the 120 s preparation deadline. With durable local Runtimes, all 8 next Turns complete in both arms, ownership hands over, and every late write is refused. The stall rule and Runtime ownership need no change.
- **Stalled arm: 46–80 s from release to completion, mostly Turn retries.** The gate waits 2 s for a claim. The attempt then fails with `harness_placement_released`, and the Turn backs off from 1 to 16 s. A claim that lands between attempts finds no work there, and its claimer suspends the Session at idle 3 to 6 s later, so the next attempt finds it released again. The stall itself still takes 105 to 121 s to release.
- **Drained arm: 33–35 s, almost all one claim reservation.** The poll the holder had in flight when its drain started still counted a free slot, so Java reserved the Session for it. The holder's own load then refused the claim with 409 `hosted_harness_quiescing`, and the reservation kept every other poller out until it lapsed 30 s later.

### P5.4: the fix

Three changes. None touches the stall rule, Runtime ownership or writer fencing.

**A Turn waits for its claim in one drive.** In pull-only mode, the attach before submission can fail with the gate's claim wait (`HarnessClaimWait`). `HarnessCoordinator` then calls the gate again in the same drive, instead of failing the attempt, until a poller claims the Session or the claim deadline (§5) passes.

- Each pass waits up to 2 s, so the drive is in the gate when a claim lands. The 50 ms holder-wait tick (P3.3) hands the drive the claim on any Java instance, and its attach reaches the claimer before the claimer's idle suspension.
- Before each pass, the drive rereads the Turn. If the Turn has changed state, for example to `CANCELLING`, the drive ends and the next drive handles it. A lost dispatch lease ends it as anywhere else; the lease keeps renewing in the background meanwhile.
- At the deadline, the claim wait goes to `transientFailure`, which fails the Turn with `hosted_harness_capacity_unavailable`, as in P5.1. Runtime preparation is not repeated between passes.
- Only a Turn not yet submitted waits this way, because the claim deadline bounds no other wait. Other callers of the gate keep one 2 s wait per attempt.
- A fixed short retry would not do. Each retry records a failure, releases and reclaims the Turn, and prepares the Runtime again, and the wait-churn cap of 20 consecutive failures would end the Turn after about 40 to 50 s, before the deadline.
- With the Turn waiting in the gate, a claimed Session receives its Turn before idle suspension, so a rule against suspending a Session whose Turn waits is left out. The rerun checks that no claimed Session is suspended before its Turn (§16).

**Channel requests wait for their Session's in-flight claim load.** A claim counts as live as soon as its reservation commits. With P3.3's 50 ms holder-wait tick, a waiting caller often delivers its channel attach (`/load`) while the claimer's own claim load is still opening the Session (`openings.inFlight`). The Harness's listener then answers 409 `hosted_session_already_attached`, forcing a retry; once retry backoff reaches or exceeds the idle suspension timeout, the claimer suspends the Session between attempts and every later retry repeats the same collision. In `hosted-harness-work-poll.ts`, fresh claim loads from a poll reply now start before that reply's channel requests, and each channel request for a Session awaits any in-flight local claim load of the same Session before calling the local listener. Requests for other Sessions and placement-only claims (`load === null`) do not wait, and a channel request does not wait on a draining Harness's remote `claims:abandon` report.

**A refused claim is abandoned at once.** A claim's reservation and an acquired writer are separate authorities: the reservation keeps other pollers out until the claimer's writer acquisition consumes it, and only the writer lease fences writes. Today a Harness's poll client loads each claim through the Harness's own load route. While draining, that route answers 409 `hosted_harness_quiescing` before it reads the lifecycle authority or acquires a writer. The client only logs the refusal and leaves the reservation to lapse. With P5.4 it reports the refusal through a new internal route, `POST /internal/managed-harness-work/v1/claims:abandon`, naming the tenant, Session, placement epoch, instance and boot. Java then, in one transaction:

1. Sets `harness_claim_reserved_until` to the database time, only while the Session's placement still names that instance, boot and epoch, is `ACTIVE`, and has a live reservation.
2. If it did, expires that epoch's pending and delivered holder requests, as a release does.

Every claim advances the epoch, and writer acquisition clears the reservation (`consumeClaim`) under the same row lock. The conditions therefore identify exactly the claim still unconsumed. The update takes the `ma_session` row first, in the order takeover and release use. It leaves the demand and its timestamp, the epoch, the owner and the pull-held marker as they are. NULL would mean consumed, and the claim deadline and the candidate order read the demand timestamp. `JdbcHarnessRequestStore.enqueue` checks `harness_claim_reserved_until` under the same `ma_session` row lock and refuses with `harness_placement_released` once a reservation has lapsed or been abandoned, so no caller that selected the holder earlier can queue a request behind `abandonClaim`.

The reservation simply lapses now. A successor claims through takeover's existing lapsed-reservation path, and each Java instance's work-poll tick sees the unreserved demand rise and wakes its pollers. A caller routed to the abandoned holder's channel finds its request expired. The channel reports that as never run, and the caller retries through the gate.

- **Authentication.** The route answers 204 whether or not a claim was abandoned. It admits the Harness token like the reply route, inside the shared-token boundary (P3 §15.1).
- **Ambiguity.** The poll client reports only that answer. A load that throws or times out may have run, so the client reports nothing. A lost report leaves the reservation to lapse after 30 s, as before.
- **Late writes.** A report that arrives after writer acquisition or after a successor's claim changes nothing. Until a successor claims, a late load from the same boot can still acquire a writer at the abandoned epoch. That is still one writer: the client never retries a refused load, and an abandoned claim is no longer re-offered.
- **Not covered.** Placement-only claims (first placement) and P5.2's lifecycle loads arrive through the holder channel, where the refusal returns to the Java caller rather than to the poll client. P5.0 did not exercise that path (§18).

## 11. Capacity, deployment and launch targets

### Gauges

- `managed.harness.claim.demand`: Sessions with recorded demand and no live reservation.
- `managed.harness.claim.oldest_age`: milliseconds since the oldest such demand, in database time, or 0 when there is none.

Both come from one query on the demand index, cached for 5 s on each instance, and are registered on the Spring `MeterRegistry`. Because the values are database-wide and every Java instance reports the same numbers, aggregate them across instances with `max`, not `sum` (`sum` multiplies the signal by the replica count). Micrometer core already reaches the classpath through the actuator starter. The server POM declares it, as the module rules require for a library used directly, and keeps it optional like the actuator. The gauges are registered only with work pull enabled and Micrometer present. The oldest age is a time gauge, so each registry reports it in its base time unit, such as seconds for Prometheus. The actuator's web exposure stays `health,info` by default, and a deployment exposes the gauges through its own management endpoint.

### Deployment

- A deployment scales the application Pod out while the oldest demand age stays above a few seconds, and keeps at least one Pod. Each Pod drains its Harness processes before termination (P3 §6).
- The reference chart drops the static member list. It sets the three pull flags and passes `QWEN_MANAGED_HARNESS_WORK_URL`, the Pod's internal origin, to both Harness containers, which keep their loopback listeners for claim loads. It stays a single replica with the `Recreate` strategy and does not autoscale.
- Turn dispatch is not tied to the Pod whose Runtime Broker launched a local Worker, and a Broker cannot observe a Worker another Pod launched (§10). Scaling the application Pod out with local Runtimes therefore needs its own check before the chart runs more than one replica.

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
4. **P5.3: channel credentials, client files and side queries.** §7 and §8, including the pull-only real-process test in `HostedPublicWorkspaceIT` (§16).
5. **P5.4: claim wait and refused claims.** §10: a Turn waits for its claim in one drive, and a draining Harness abandons a claim it refused.
6. **P5.5: gauges and reference chart.** §11.
7. **P5.6: launch gate.** §16's load, no-poller, recovery and rollback runs, after P3.3, the #18807 fix and P5.1 to P5.5.

P5.0 to P5.3 and P5.5 proceed in parallel. P5 exits when §17 holds.

## 13. Compatibility, rollout and rollback

| Configuration                                                        | Behavior        |
| -------------------------------------------------------------------- | --------------- |
| Static members configured, any flags                                 | P3, unchanged   |
| Pool enabled, no members, all required flags and the binding key set | Pull-only mode  |
| Pool enabled, no members, a required flag or the binding key missing | Startup refused |

- **Harness.** Pull-only mode needs pollers that advertise `work-pull/1`, `holder-channel/1`, `event-ingest/1` and `first-placement/1` and set `QWEN_MANAGED_HARNESS_WORK_URL`. A poller without `holder-channel/1` and `event-ingest/1` receives no claims, since no member rule admits it. A holder-channel poller without `first-placement/1` claims only released Sessions that have a managed head.
- **Work and Session Store transport.** The Harness requires HTTPS for non-loopback work origins by default. To validate an independent Harness deployment on an isolated preproduction network, set `QWEN_MANAGED_HARNESS_WORK_ALLOW_INSECURE_HTTP=true` and use the internal HTTP origin in `QWEN_MANAGED_HARNESS_WORK_URL`. The pooled Harness accepts a Session Store descriptor with `allowInsecureHttp: true` only when its base URL is that same validated HTTP origin. Work requests still require the Harness bearer token. Session Store requests still require the placement-bound writer credential. HTTP carries both credentials in plaintext.
- **Version changes.** Under `Recreate`, every Harness process stops together. Pull-held Sessions' writer leases lapse within 60 s, request items expire at their deadlines, reservations lapse within 30 s, and recorded demand persists. The new version's pollers claim the Sessions through the expired-lease arm, and running Turns recover through the existing lapsed-lease paths. Rolling back to an earlier pull-only build follows the same path, as long as its schema matches.
- **The first pull-only release** has no pull-only predecessor. An earlier build needs static members, which is the P3 configuration that the launch decision excludes. A defect found after launch is therefore fixed by rolling forward.

## 14. Failure and race semantics

| Window                                                                 | Required outcome                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No poller reaches a Java instance                                      | That instance stays unready; the others serve                                                                                                                                                                                                              |
| A poller's contract differs from the active contract                   | If it satisfies the active contract (forward-compatible superset), it claims what `servesClaim` allows and promotes the shared contract after lease expiry; if weaker or incompatible, it receives no claims fail-closed; Java logs the diff once per boot |
| No eligible poller for a Turn                                          | The Turn waits; at the deadline it fails with `hosted_harness_capacity_unavailable`; its demand is cleared                                                                                                                                                 |
| A poller frees a slot before the deadline                              | It claims; the waiting caller's claim wait or next attempt reaches it through the channel                                                                                                                                                                  |
| A lifecycle operation's claim lapses between candidate read and claim  | The claim is refused with `workspace_lifecycle_claim_fenced` and skipped                                                                                                                                                                                   |
| A lifecycle claim's reservation lapses before the lifecycle load       | Another poller claims at a new epoch; the late load is fenced at writer acquisition                                                                                                                                                                        |
| Close with no live holder                                              | No Harness is contacted; the live-writer check decides                                                                                                                                                                                                     |
| A side query's holder releases the Session mid-query                   | The query writes its result through its claim; status probes fail at enqueue and are logged                                                                                                                                                                |
| No poller claims the Session of a side query                           | The query ends as `side_query_dispatch_interrupted`                                                                                                                                                                                                        |
| A client-files registration is refused after its binding advanced      | The binding rewinds; the next registration reuses the generation with a new nonce, so the refused token stays invalid                                                                                                                                      |
| No poller claims the Session of a client-files registration            | The registration fails with 503 `client_files_relay_unavailable` and the previous binding is restored                                                                                                                                                      |
| A stored request body is read from `ma_harness_request`                | It carries no token: writer, store, claim and client-files tokens are restored only at delivery                                                                                                                                                            |
| An `ACTIVE` placement that is not pull-held, with no member owner      | Its Session records demand; a poller claims it once the writer lease allows                                                                                                                                                                                |
| All Harness processes restart together                                 | Leases lapse, demand persists, new pollers claim; each running Turn settles once through the lapsed-lease paths                                                                                                                                            |
| A draining Harness's own load refuses its claim                        | It reports the refusal; Java lapses that reservation at once, and a successor claims at a new epoch                                                                                                                                                        |
| The refusal report arrives after writer acquisition or another claim   | It names a consumed or older claim and changes nothing                                                                                                                                                                                                     |
| The claim's load throws or times out, or the report is lost            | Nothing is abandoned; the reservation lapses after 30 s                                                                                                                                                                                                    |
| A caller enqueues a request after a claim reservation lapsed/abandoned | Enqueue refuses under the Session row lock with `harness_placement_released`; no item is queued                                                                                                                                                            |
| A channel request arrives while the claimer's own claim load runs      | The poll client waits for that Session's local claim load to settle before posting the request locally                                                                                                                                                     |
| The claimer stops while a delivered request waits for its claim load   | Neither run nor answered: its caller sees an unknown outcome, and a successor settles the Turn once                                                                                                                                                        |
| A Turn waiting for a claim is cancelled                                | Its drive ends at the next pass; the next drive cancels it before admission                                                                                                                                                                                |
| Runtime preparation stalls while pull-only demand goes unclaimed       | Rechecks Turn ownership and live holder; fails with `hosted_harness_capacity_unavailable` at the claim deadline if still unclaimed, or `runtime_preparation_timeout` if no demand, a live holder, or remaining claim window holds                          |

## 15. Affected files

### Control plane

- `server/.../api/ManagedSessionStoreController.java`: set `Cache-Control: no-store` via `HttpServletResponse.setHeader` on `/model-config:query` so it replaces `TenantContextFilter`'s header instead of duplicating it.
- `server/.../config/HarnessConfiguration.java`: pull-only validation, the mode passed to the connector, and the `harnessContract` contributor, registered only when the actuator is present.
- `server/src/main/resources/application.yml` and the module's `configuration-descriptions.json`: `qwen.managed-agent.harness-pull.claim-deadline`.
- `server/pom.xml`: `micrometer-core`, optional.
- `adapters/.../harness/HarnessPoolConnector.java`: the mode, the contract from pollers and holders, the gate, lifecycle selection, close routing, the side-query target, client-files selection and capability, `supportsSideQueries`, the readiness contributor, and `unclaimedDemandAgeMillis` (P5.6).
- `contracts/.../harness/HarnessConnector.java` and `adapters/.../harness/QwenHostedHarnessConnector.java`: `prepareSideQuery(tenant, session)`, and the leaf's Session-profile check for client files.
- `adapters/.../harness/SdkHarnessBoundary.java`: forwards `supportsSideQueries` and `prepareSideQuery`.
- `adapters/.../harness/HarnessRequestChannel.java`: strips a body by its path.
- `contracts/.../harness/HolderRequestCredentials.java`: the three added fields.
- `contracts/.../security/WriterCredentialPolicy.java`: the two purpose-separated HMACs.
- `control-plane/.../session/HarnessWorkPoll.java`: restoring the added fields at delivery, lifecycle candidates for `first-placement/1` pollers, the skipped code, and abandoning a refused claim (P5.4).
- `control-plane/.../session/HarnessCoordinator.java`: the claim deadline, the claim wait in one drive (P5.4), and checking unclaimed demand during pre-admission Runtime preparation (P5.6).
- `server/.../api/HarnessWorkController.java`: the `claims:abandon` route (P5.4).
- `control-plane/.../session/SessionLifecycleCoordinator.java`: the latch only on an answered close.
- `control-plane/.../session/ManagedSideQueryService.java`: preparation inside the executor task, with the Session.
- `control-plane/.../session/ClientFilesRelayService.java`: the registration nonce and derived token, and the registration's dispatch on the executor.
- `persistence/.../ManagedSideQueryStore.java`: the derived claim token.
- `persistence/.../JdbcHarnessPlacementStore.java` and `contracts/.../repository/HarnessPlacementStore.java`: lifecycle candidates and `claimForLifecycle`, the gauge query, abandoning a claim (P5.4), and `unclaimedDemandAgeMillis` (P5.6).
- `persistence/.../JdbcHarnessRequestStore.java`: refusing enqueue once a claim reservation has lapsed or been abandoned (P5.4).
- `contracts/.../harness/HarnessConnector.java` and `SdkHarnessBoundary.java`: `pullOnly()`, which the work poll reads to offer lifecycle candidates, and `unclaimedDemandAgeMillis` (P5.6).
- `server/.../config/HarnessClaimDemandGauges.java`: the gauge binder, registered by `HarnessConfiguration` next to the `harnessContract` contributor.

### Deployment

- `deploy/kubernetes/chart/templates/deployment.yaml` and `deploy/kubernetes/README.md` with its Chinese version: no member list, the pull flags, the work URL and `harnessContract` in the readiness group. The values file needs no change, because the mode is not configurable.

### Harness

- `packages/cli/src/serve/hosted-harness-session/session-open.ts`: admit `hosted-workspace-files/1` and `hosted-workspace-files/3` on `mcpManagementOnly` resident reattachment so a client-files registration after a pull claim (or on a cold control plane) can attach without hitting `hosted_tool_profile_conflict`, while `/mcp/management` still enforces its own shell/MCP profile allowlist (P5.3).
- `packages/cli/src/serve/hosted-harness-work-poll.ts`: awaiting an in-flight local claim load before running channel requests for the same Session, and reporting a claim its own load refused (P5.4).

### Tests

- Java, H2 and MySQL 8.4: `HarnessPoolConnectorTest`, `HarnessWorkPollTest`, `HarnessPlacementStoreTest`, `HarnessPlacementMySqlIT`, `HarnessRequestStoreTest`, `HarnessRequestStoreMySqlIT`, `HarnessCoordinator` tests, `SessionLifecycleCoordinator` tests, side-query and client-files tests, and `HolderRequestCredentials` tests. The registration fixture `clientfiles/dispatch-register.json`, which the CLI route test also posts, gains `tokenNonce`.
- Harness: `hosted-harness-work-poll.test.ts` and `hosted-harness-session.client-files.test.ts`.
- Real process: a pull-only fixture in `HostedPublicWorkspaceIT`.
- Chart: `deploy/kubernetes/chart.test.mjs`.

## 16. Validation plan

- **Unit and H2.**
  - Startup accepts pull-only mode only with every required setting, and keeps the 1 to 256 rule with members.
  - The contract is shared across replicas in SQL (`ma_harness_contract`); a poller that fails negotiation, lacks `event-ingest/1`, or does not satisfy the active contract gets no claims; forward-compatible supersets claim immediately and promote after lease expiry; readiness is down until a shared contract exists.
  - A Session held by a forward-compatible holder stays reachable, and a silent holder negotiating its channel delays no other poller's claims.
  - A poller skips a Session or lifecycle operation whose features it lacks, with and without a load, and claims the next candidate; linked package preparation is delivered only to pollers whose negotiated contract includes the link feature.
  - The gate records demand for a new, released, unreachable or non-pull-held Session, without `placesNew` or fallback.
  - The claim deadline fails a waiting Turn with its code near the deadline, measures a Turn queued behind earlier work from its demand, ignores demand left by an earlier failed Turn, and leaves non-Turn callers waiting.
  - Lifecycle candidates and claims; a close without a live holder contacts no Harness.
  - Credential stripping and restoration round-trip for all four fields; derived tokens verify against the stored keys.
  - Two client-files registrations at the same generation get different tokens.
  - The side-query target routes submit, status and cancel through the channel; the gauges' values.
  - The production boundary reports side queries; a registration on a released Session waits for its claim; without a reachable member, the client-files capability follows the Session's profile.
  - P5.4: a Turn waiting for a claim stays in one drive until the claim or the deadline, ends when the Turn changes state, and is the only caller that waits this way. An abandon matches only the exact live reservation, keeps the demand timestamp, expires that epoch's requests, and changes nothing after writer acquisition or a successor's claim. `JdbcHarnessRequestStore.enqueue` refuses once a reservation has lapsed or been abandoned, while still admitting live reservations and consumed claims. The poll client reports only a load refused with 409 `hosted_harness_quiescing`, and waits for an in-flight local claim load of the same Session before running its channel requests without blocking other Sessions.
  - P5.6 (`prepareRuntime` vs. `claimDeadline` barrier matrix): (1) no demand yet with warm blocked fails with `runtime_preparation_timeout`; (2) demand registered late and still within its own window does not misclassify as `hosted_harness_capacity_unavailable`; (3) a live pull holder (including one claiming mid-warm) with warm blocked fails with `runtime_preparation_timeout`; (4) actual unclaimed demand reaching `claimDeadline` while warm is blocked or in retry backoff fails promptly with `hosted_harness_capacity_unavailable` without mutating the shared warm future, while cancellation or lost Turn ownership still wins on recheck; (5) stale demand from an earlier Turn does not shorten a new Turn's wait. `HarnessPlacementStore.unclaimedDemandAgeMillis` returns age only for unreserved, non-live-holder demand (on H2 and MySQL 8.4), and `HarnessPoolConnector` and `SdkHarnessBoundary` expose it only in pull-only mode.
- **MySQL 8.4.**
  - A lifecycle claim racing the lifecycle coordinator's own selection and another poller: one placement epoch acquires a writer.
  - A claim refused after the operation's claim lapses.
  - No deadlock under the tenant-first lock order with concurrent Turn claims for the same tenant.
  - P5.4: an abandon racing the claimer's writer acquisition completes without deadlock and leaves one writer at the claim's epoch; an enqueue racing an abandon either lands before expiry or is refused with `harness_placement_released`.
- **Real process.** Two Java instances, two Harness processes, zero members, MySQL 8.4 and RocketMQ disabled, through the normal configuration path.
  - New and held Sessions: first Turn, next Turn, cancellation, approval and a queued message. Zero direct Java-to-Harness Session calls, zero private Harness event streams, public SSE replay from the same cursor, and exactly one terminal event each.
  - Session options and creation with an initial model selection right after startup.
  - No poller: stop both pollers; a Turn fails with `hosted_harness_capacity_unavailable` near the deadline and leaves no demand; restart one; the next Turn's demand is claimed, and it completes.
  - Close, archive and delete a released bound Session, including a lost claim reply and a lapsed operation claim.
  - A side query on a held and on a released Session, and a holder release during a query.
  - Client-files registration on a held and on a released Session, and no token in the stored request bodies.
  - Stalled and drained holders (P5.0), and after P5.4 the replacement completes the next Turn with one terminal event while the old writer is refused. In the drained arm, no reservation outlives the refusal. In the stalled arm, no attempt fails with `harness_placement_released` after the claim, and no claimed Session is suspended before its Turn.
- **Rolling upgrade (#18982).** One case of the shared Hosted fork runs two Java instances and three Harness processes on MySQL 8.4 and replaces the Harness processes one by one. The versions differ by one lifecycle profile; `-Dqwen.cli.previous-entry` runs the old processes from an earlier build instead. The primary establishes the older contract in SQL and the replica loads it from SQL before admitting the first upgraded poller. First Turns complete before, during and after the mixed window, a Session whose old holder drains moves to an upgraded Harness at a higher epoch with the old writer refused, and neither Java instance restarts.
- **Combined gate (P5.6).** One run on the release candidate, on the real-process fixture above with a freshly created MySQL 8.4 schema per case. It runs on demand with `-Dqwen.p5.gate=true`, like P3.0 and P5.0, because the shared Hosted fork has no budget left for it. Besides the P5.1 to P5.3 cases, it adds:
  - A lost reply to a first placement's claim. The next poll, on either Java instance, is re-offered the same epoch and deadline, the claimer acquires the writer once, both Turns end with one terminal event each, and the public stream resumes from the first Turn's cursor on the other instance.
  - A create withheld from its claimer until the reservation lapses. Another poller claims the next epoch and serves the Turn, and the withheld create, delivered late, is refused at writer acquisition with `writer_credential_invalid`.
  - An expired clean suspension of a departed holder, with a wake pending. Wake recovery records demand through the gate, another poller claims the Session at the next epoch, and the old writer's grant is refused.
  - The P5.0 stalled and drained arms without members. The next Turn must complete with exactly one terminal event, and the old writer's commit must be refused with 403.
  - A holder stopped while a same-Session request waits for its claim load. The request is neither run nor answered, its caller sees an unknown outcome, and the Turn ends with exactly one terminal event on a successor (§14).
  - Session options and creation with an initial model selection right after startup. Before any Session exists, both Java replicas answer `session-options/query` from the negotiated poller contract, and a newly created bound Session with an initial `modelId` runs its first Turn on that model.
  - Closing a released bound Session with a lost lifecycle claim reply (re-offered placement-only with the same epoch and deadline) followed by archiving the closed Session, and deleting a released bound Session whose operation claim lapses (fenced with `workspace_lifecycle_claim_fenced`, completed by a successor at the next epoch under the renewed operation claim, and the withheld stale lifecycle load refused).
  - A holder releasing a Session mid-side-query (via idle suspension). Reconcile status probes fail at enqueue without interrupting the running query, and the holder still writes the completed result through its claim while the Session remains released.
  - In every case, no direct Java-to-Harness Session call and no private Harness event stream.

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
4. **Mixed versions.** All replicas now converge on one shared SQL contract (`ma_harness_contract`, [shared contract design](2026-12-03-managed-harness-shared-contract.md)). Forward-compatible upgrades (`C2 ⊇ C1`) incur zero claim brownout and promote cluster-wide after the 60 s lease expires, while `servesClaim` checks each poller's own capabilities before claiming. Rollbacks (`C2` -> `C1`) remain fail-closed until `C2`'s 60 s lease lapses. Java must still be upgraded before the Harness processes: an older instance refuses pollers that differ from its first one.
5. **Lifecycle locks in the poll path.** A lifecycle claim takes tenant-level locks. Contention with Workspace lifecycle and tool publication for the same tenant needs measurement.
6. **Side-query cost on the holder.** A side query on a released Session loads it. If that is too costly, a later slice can route side queries to any poller instead.
7. **Refusals through the channel.** A draining Harness that refuses a placement-only create or a lifecycle load delivered through its channel still keeps the claim until it lapses (§10). That refusal reaches a Java caller, which could abandon the claim the same way. It is handled with P5.2 and P5.3.
8. **Package preparation** stays unavailable at launch.
9. **Runtime-skill reads** need a live holder.
10. **Gauge exposure.** The actuator's default exposure does not publish them. A deployment must expose them without widening public access.
11. **Trust boundary.** Unchanged from P3 §15.1: every poller shares one token inside one trusted boundary.
12. **Departure from the #18514 plan text.** The issue says to remove the fallback branch. This design skips it in pull-only mode and leaves its deletion to P6, so that P1.1 and mixed configurations keep their tested behavior until then.
