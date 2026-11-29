# Managed Harness Pull for Released Sessions (P1)

[English](2026-11-27-managed-harness-pull-released-sessions.md) | [简体中文](2026-11-27-managed-harness-pull-released-sessions.zh-CN.md)

Status: proposed design, 2026-11-27. Current-state claims are checked against `main` at `8327d40b17`, which includes #18557. This is phase P1 of the pull-scheduling proposal in #18514. It builds on [suspension placement release](2026-11-26-managed-suspension-placement-release.md) and [Harness event ingest](2026-11-27-managed-harness-event-ingest.md). Its first slice does not depend on ingest; its second slice does.

## 1. Problem and current state

Since #18404, a clean idle suspension or Action park leaves a Session in a defined released state: the placement is `RELEASED`, the head is `SEALED`, and a release receipt exists for the placement epoch. Any member can take such a Session over without waiting for a lease.

Who takes it over is decided by Java, inside `HarnessPoolConnector.select`. When a call needs the Session and the placement is not `ACTIVE`, Java picks an accepting member round robin, runs `JdbcHarnessPlacementStore.takeover` for it, and then calls that member. Every work source for a released Session ends in that call:

| Work                                  | Java path today                                                                                                                                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wake input (seal-time stamp or input) | `WakeRecovery.scan` (every 2 s) and `TransportWakeActivator` call `recoverForWake`, a passive load. The loaded Session's wake pump runs the inputs                                                           |
| Parked Action decision                | Decision admission unparks the Turn. `ActionResponseCoordinator` calls `resolveAction`, which loads on a cache miss. The `HarnessCoordinator` sweep claims the Turn and runs its recovery path on the stream |
| Relay work                            | `SessionMessageRelay`, `ChildResultRelay`, `ManagedChannelService` and others call `runMessageOperation`, `runChildOperation` or `runChannelOperation`; each answer drives the relay's state machine         |

Three problems follow.

1. **Java places before it knows capacity.** A member at its cold-open limit (`HOSTED_COLD_OPEN_LIMIT`, 8 concurrent cold opens by default) answers 409 `hosted_session_open_busy`. The Session then waits on that member, and an idle member gets the Session only when round robin reaches it.
2. **Assignment and admission share one validity interval.** When a takeover consumes a release receipt, it cuts the sealed writer's lease to the current time (`takeover`, "A successor that never acquires a writer must not inherit the released writer's lease"). The next takeover then passes through the expired-lease arm at once. Under push this is harmless, because the Java instance that assigned the member calls it immediately. Under pull, the claim response can be lost and other pollers keep polling, so another poller could displace a claimer before it acquires the writer. The fence still holds, since the displaced claimer's acquisition fails on the placement epoch, but the Session churns. The comment on #18514 that raised this proposes a bounded reservation between assignment and writer acquisition.
3. **Java must know and reach every Harness.** Every call goes over HTTP to a member from the static pool list, so a Harness that Java has not been configured with, or cannot reach, can never hold a Session. Pull scheduling is meant to remove that: a Harness only needs to reach Java.

## 2. Goals and scope

### Goals

- A released Session with pending work is placed by a Harness that claims it with free capacity, not by Java round robin.
- One claim per assignment: a lost claim response, a retried poll, a second poller and a late write from an earlier holder never produce a second effective writer, and a claimer that loses its response keeps its claim for a bounded time.
- A Session held through a claim is served without Java knowing or reaching the holder's address. Every call Java makes for it, including decisions, relay work, cancellation, the next Turn and lifecycle operations, reaches the holder through the holder's own poll, and no Turn on it needs a Harness event stream.
- Wake work for a released Session runs without any Java-to-Harness call.
- With the flag off, behavior is today's. With it on, a released Session waits for a claim no longer than the fallback window.

### Non-goals

- Placing Sessions that have no placement yet, such as a new Session's first Turn. That stays with the push pool until P3, which also needs a reservation rule for a Session with no head. Side queries also keep picking a push member.
- Taking over a Session from a live push-placed holder. Push placements keep their owner routing.
- Java-side reads (P5), removing the private Harness listener or the static pool (P6).
- Per-instance poller identity such as mTLS. Until it exists, P1 requires every Harness that holds the token to be equally trusted (§15).
- Message-queue hints, tenant fairness beyond oldest-first, and latency-specific signals for cancellation and decisions. P3 measures the channel against today's direct calls and adds native signals only where it misses the budget.

## 3. Design decisions

| Decision                      | Choice                                                                                                                                                                                                                           | Rationale                                                                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Who places a released Session | The poller that claims it. Push paths stop assigning one                                                                                                                                                                         | Only the Harness knows whether it has a free slot                                                                                                                        |
| Work derivation               | A push path that would take over a placement that is not `ACTIVE` records claim demand on the Session row (`harness_claim_requested_at`). Writer acquisition or the push fallback clears it                                      | Reuses every work source's own durable record and retry loop. No per-kind predicate, and the same column is the scaling signal                                           |
| Route                         | `POST /internal/managed-harness-work/v1/poll` on the internal listener                                                                                                                                                           | The Harness calls out; any Java instance behind the internal origin serves it                                                                                            |
| Poller authentication         | The Harness bearer token. Compatibility is checked on every poll against Java's configured capability digest and required features. No member list                                                                               | Java does not need to know which Harness instances exist. The token does not show which instance polls, so every Harness that holds it is trusted with every claim (§15) |
| Claim                         | The existing `takeover` CAS and a reservation, in one transaction                                                                                                                                                                | No second ownership protocol; the Store's placement fence is unchanged                                                                                                   |
| Reservation                   | 30 s of database time. A same-boot poll gets the same claim back. Writer acquisition consumes it under the placement lock. Expiry reopens the Session to any poller                                                              | The assignment-to-admission contract from #18514, bounded without a new registry                                                                                         |
| Claim payload                 | The passive load request Java would have sent a member                                                                                                                                                                           | One load implementation; the Harness reads no Session configuration itself                                                                                               |
| Calls to a held Session       | A placement claimed by pull is marked pull-held. Every connector call for it becomes a request item in SQL, delivered in the holder's poll and answered by the holder (§7)                                                       | Java never needs the holder's address. The connector and SDK logic run unchanged over a different transport                                                              |
| Event streams                 | A Turn on a pull-held Session never opens a Harness stream. Where the dispatcher would open one, it hands the Turn to the holder and asks it to push from the cursor (§8)                                                        | A stream is the one exchange a request item cannot carry                                                                                                                 |
| Cancellation                  | On a pull-held Session, cancel is delivered to the holder as a request; the Turn stays with the Harness, which ingests the terminal                                                                                              | A take-back would need a stream                                                                                                                                          |
| Long poll                     | Up to 20 s. The handler rechecks SQL every 500 ms and wakes early when its own instance records demand or a request                                                                                                              | Works across Java instances without a message queue                                                                                                                      |
| Capacity                      | The poll reports free cold-open slots; Java returns at most that many claims, oldest demand first. Requests for held Sessions are not capacity-gated                                                                             | A full Harness stops claiming but keeps serving what it holds                                                                                                            |
| Liveness fallback             | Demand unclaimed for 30 s lets the push path assign as today                                                                                                                                                                     | A poller outage cannot strand work while push members exist                                                                                                              |
| Opt-in                        | `qwen.managed-agent.harness-pull.enabled` (default `false`) and the Harness feature `work-pull/1`. The holder channel also requires `qwen.managed-agent.event-ingest.enabled` and, from the claiming Harness, `holder-channel/1` | Rollback per deployment                                                                                                                                                  |
| Clock                         | Reservation, demand and request deadlines use database time (`ManagedSchemaTime.SQL_NOW`)                                                                                                                                        | Many instances read and write them; the Turn-lease clock problem (#14248) is not repeated                                                                                |

## 4. Work pull protocol

### Request

```json
{
  "instanceId": "harness-b",
  "bootId": "1f0c…",
  "capabilityDigest": "sha256:…",
  "features": ["work-pull/1", "holder-channel/1", "event-ingest/1"],
  "freeSlots": 3,
  "waitMillis": 20000
}
```

The request carries `Authorization: Bearer <harness token>`. `freeSlots` is the cold-open limit minus the cold opens in flight. A Harness polls while it has a free slot or holds any pull-held Session; a quiescing Harness reports no free slot and keeps polling for the Sessions it holds.

### Handling

1. **Authenticate.** Compare the bearer token with `qwen.managed-agent.harness.token` in constant time. Require `capabilityDigest` to equal `qwen.managed-agent.harness.capability-digest` and `features` to include `work-pull/1` and the features this Java instance requires of any Harness. Validate `instanceId` and `bootId` with the existing identifier rules. Otherwise answer 403 `harness_work_poller_refused`. No member list is consulted, except by the transitional rule that lets a poller held to P1.1 claim only as a configured member (§9).
2. **Requests.** Deliver the pending request items for Sessions this instance and boot hold at their current epoch (§7). They are not counted against `freeSlots`. A poll reply carries at most 32 items and 16 MiB of request bodies, which travel base64-encoded; the rest stay `PENDING` for the next poll, which follows at once.
3. **Re-offer.** Return every Session whose placement is `ACTIVE` for this instance and boot with an unconsumed, unexpired reservation. The epoch, token and deadline stay as they are. These count against `freeSlots`.
4. **Claim.** Read candidates oldest demand first: `harness_claim_requested_at IS NOT NULL` and no live reservation. For each candidate, run the claim transaction (§5). The takeover CAS decides eligibility exactly as today: a released placement with its receipt, or an expired writer lease with a known activation. A refusal (`harness_owner_still_live`, `harness_placement_changed`, `harness_placement_not_admitted`) skips the candidate.
5. **Build the payload.** For each claim, build the passive load request a member connector would send for `recoverForWake`, under a pool call that carries the new placement and its writer token, and return it instead of sending it.
6. **Wait.** With nothing to return and time left, wait until this instance records demand or a request, or 500 ms pass, then go back to step 2.

### Reply

```json
{
  "claims": [
    {
      "tenantId": "…",
      "sessionId": "…",
      "placementEpoch": 8,
      "reservedUntil": 1764260000000,
      "load": {
        "sessionId": "…",
        "managedSessionStore": { "…": "…" },
        "harnessPlacement": { "…": "…" },
        "passiveManagedRuntimeRecovery": true
      }
    }
  ],
  "requests": [
    {
      "requestId": "…",
      "sessionId": "…",
      "placementEpoch": 8,
      "method": "POST",
      "path": "/session/…/actions/…",
      "headers": { "content-type": "application/json" },
      "body": "…",
      "deadline": 1764260030000
    }
  ]
}
```

Empty lists mean the wait elapsed. The Harness polls again at once.

### Harness side

- The poll loop runs in the `hosted-harness` profile when `QWEN_MANAGED_HARNESS_WORK_URL` is set, with `QWEN_HOSTED_HARNESS_INSTANCE_ID` and `QWEN_SERVER_TOKEN`. The URL is the control plane's internal origin, plain HTTP only on loopback. Startup refuses it without an instance ID, and with TLS on the Harness listener, which claims are loaded through. The Harness advertises `work-pull/1` only while the URL is set, so every pool member sets it, since a pool requires identical capabilities.
- Each claim runs its `load` body through the existing load handler, as if Java had posted it: the Harness posts it to its own loopback listener at `/session/{sessionId}/load`. It takes a cold-open slot like any load. The load refuses a descriptor that does not name this process as writer and placement owner, as today. That check guards only this load path (§15).
- The load's writer acquisition consumes the reservation. If the load fails, the Harness logs it and lets the reservation lapse.
- A reply that carries claims lists each live reservation of the process, so a claim is new only when the last such reply did not carry it. An empty reply changes nothing, because a poll's deadline can pass while a claim for it is being committed, which the next poll then re-offers. A re-offer of a claim whose load is running or failed is not loaded again. A reply that carries only such re-offers is followed by a one-second pause, not an immediate poll, because Java answers it at once until the writer acquires.
- The Harness polls only while it has a free cold-open slot, and a draining Harness has none: a re-offer it received could not load without a slot anyway. The reported slots exclude cold opens in flight, claim loads included, so once a claim's load holds its slot, the claim is counted twice until its writer acquires. The Harness under-claims by one for that window; that is the safe direction.
- Each request runs through the Harness's own HTTP handler in process. The Harness builds it from the item's method, path, headers and body, adds `Authorization: Bearer` with its own `QWEN_SERVER_TOKEN`, the token Java sends a member today, and recomputes the framing headers. It posts the status, the response headers on a fixed allowlist of those the SDK client reads, `X-Qwen-Harness-Boot-Id` among them, the body and its own `instanceId` and `bootId` to `POST /internal/managed-harness-work/v1/requests/{requestId}:reply`. The reply route checks the bearer token like the poll (step 1).
- Transport failures and other failed polls, such as a 404 while the control plane's flag is off, back off from one second, doubling up to five seconds, well inside the fallback window. A 403 backs off for a minute and is logged, because it means the Harness and Java disagree on the contract. A failure is logged when it first occurs or changes, and recovery once.

## 5. Claim reservation

`ma_session` gains three columns in the V1 baseline (edited in place, as this module requires before its first release): nullable `harness_claim_requested_at` and `harness_claim_reserved_until`, both milliseconds of database time, and `is_harness_pull_held`, default `FALSE`. An index on `(harness_claim_requested_at)` serves the candidate query.

**Claim transaction.** Under the existing placement lock order, run `takeover` for the poller's instance and boot against the placement just read, then, in the same update, set `harness_claim_reserved_until = now + 30 s` and `is_harness_pull_held` to whether the holder channel is enabled and the poller advertises `holder-channel/1`. A claim writes the marker either way, so a poller without the feature that claims a placement that was pull-held leaves it served by push. When the takeover consumes a release receipt, it still cuts the sealed writer's lease as today; the reservation, not that lease, now protects the claimer.

**Takeover.** `takeover` gains one refusal: an `ACTIVE` placement with `harness_claim_reserved_until > now` answers `harness_owner_still_live`, whatever the head says. The push path's takeover and the departed-placement reaper go through the same CAS, so they respect it too. A takeover by the push path sets `is_harness_pull_held = FALSE`. A release leaves the marker as it is; the next takeover or claim rewrites it.

**Consumption.** `JournalWriterLifecycle.acquireWriter` already locks the placement row in `requirePlacement` before it touches the head. In the same transaction it clears `harness_claim_reserved_until` and `harness_claim_requested_at` for the placement epoch it verified. From then on the existing writer-lease and recovery rules decide every takeover.

| Placement state                                   | Same instance and boot polls                      | Another poller polls                                | Push path                                                                        |
| ------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------- |
| `RELEASED`, demand recorded                       | Claims (new epoch)                                | Claims; the first CAS wins                          | Records demand and answers `harness_placement_released`, up to the fallback (§6) |
| `ACTIVE`, reservation live, no writer acquired    | The same claim again: no new epoch, same deadline | Nothing                                             | Reaches the claimer; a takeover is refused with `harness_owner_still_live` (§6)  |
| `ACTIVE`, reservation expired, no writer acquired | May claim again (new epoch)                       | May claim through the expired-lease arm (new epoch) | Reaches a reachable claimer; otherwise takes over at once (§6)                   |
| `ACTIVE`, writer acquired (reservation consumed)  | Nothing; it holds the Session                     | Nothing; writer-lease rules apply                   | Reaches the holder (§6)                                                          |

A grant from an earlier epoch is refused at acquisition with `harness_placement_changed`. A claimer that acquires just before the deadline keeps the Session under the writer lease; the deadline never authorizes taking over a live writer.

## 6. Push-side gate and fallback

In `HarnessPoolConnector.select`, with `mayAcquire`, no lifecycle operation and the flag on, a takeover of a placement that is not `ACTIVE` no longer goes to round robin; §7 adds a pull-held placement whose holder is unreachable. The gate runs before `select` looks for an accepting member, so demand is recorded even when no push member is reachable, and within the gate only the fallback in step 3 can answer `harness_pool_unavailable`, as today. Every other selection keeps today's path. A Session with no placement, such as a new Session's first Turn, is assigned at once, because a claim is a `takeover` of an existing placement and no poller could claim it (§2). A takeover of an `ACTIVE` placement from an unreachable or quiescing member also stays as today. In P1.1 the gate also requires `work-pull/1` in the pool contract, because only members can claim. In P1.2 it does not consult the pool, because pollers need not be members.

1. If `harness_claim_requested_at` is null, set it to now (`IS NULL` CAS) and wake this instance's poll waiters.
2. If the demand is younger than 30 s, throw 409 `harness_placement_released`.
3. Otherwise assign as today, and clear `harness_claim_requested_at` in the same transaction, so pollers stop seeing the Session as a candidate while the push member opens it. The fallback keeps work moving when no poller is running; its count is a rollout metric.

A claim whose reservation lapses before writer acquisition does not wait a second time. In P1.1 the claimer's placement is `ACTIVE`, which the gate does not cover. In P1.2 the demand predates the claim, so it is already past the fallback. Either way, a push path that finds the claimer unreachable takes over at once, through the same CAS that admits pollers (§5). While the reservation is live, that takeover is refused with `harness_owner_still_live`, which `HarnessCoordinator` already treats as a pool wait.

`harness_placement_released` already reaches callers today when an owner releases between selection and call. `HarnessCoordinator` treats it as a pool wait that does not charge the retry budget, and `WakeRecovery` has already pushed `wake_retry_at` 30 s ahead when it claimed the candidate. The implementation confirms that `ActionResponseCoordinator`, the message, child-result and channel relays and the automation scanner retry it without a terminal outcome, and adds the code where one does not.

After a claim, the next attempt of each push path finds an `ACTIVE` placement owned by the claimer. A push-placed owner is called over HTTP as today. A pull-held owner is called through the holder channel (§7). A call that reaches the claimer while its own claim load is still running converges on one resident, under the same attachment rules (#17521) that make today's decision-delivery load and dispatch load converge.

## 7. Holder channel

**Routing.** When `select` returns a pull-held placement, `call` runs the same `QwenHostedHarnessConnector` logic against an SDK client whose HTTP exchange is the channel instead of a socket. The SDK client takes an injected `HttpClient`, and the channel implements it: an exchange becomes a request item, and the item's reply becomes the response. The channel client negotiates capabilities like any client, through a request item, so a Java instance that never saw the holder's poll still learns its contract. Routing covers every connector method that resolves its owner through `select`, not only `call`: the `observe` family (`inspectRecovery`, `cachedRecoveryAttachment`, `discardManagedRecovery`), `inspectUnattachedRecovery`, `clientFilesOperation`, the runtime-skill owner calls, `releaseOwnership`, and `prepareContextCompression` together with the submission it returns. Today the `select(..., false)` callers among them find no member for a holder outside the pool and take their no-owner path, and `prepareContextCompression` calls the selected member directly instead of going through `call`. `observeStream` is a stream, which the channel refuses (Limits).

**Holder liveness.** Java has no member entry to mark a pull holder unreachable, so it reads liveness from the Store. `select` reads the head's writer lease with the placement. A pull-held placement counts as an unreachable owner when its holder acquired and the writer lease has expired, or when its reservation expired before any acquisition. Then `select` records demand as in §6 instead of queuing a request, and a poller claims the Session through the expired-lease arm. A placement still inside its reservation is routed to the channel, where the claimer will find the request once it polls.

A holder that is alive but no longer polls would keep its writer lease, because the Store client renews it apart from the poll loop, and requests to it would wait out each caller's timeout. The Harness therefore ties the lease to its poll loop: when no poll has completed for 45 s, more than twice the long-poll wait, it stops the writer renewal (`stopWriterRenewal`) of every pull-held Session it holds. The lease lapses, and the rule above applies. Recovery from a stalled poll loop therefore takes the 45 s window plus what remains of the writer lease, at most the lease duration in the Store descriptor (`MAX_LEASE_MILLIS` caps it at 300 s). A 403 backoff counts toward the window: a Harness whose polls Java refuses cannot receive requests either, so its Sessions should move.

**Request items.** A new table `ma_harness_request` holds `request_id`, `tenant_id`, `session_id`, `placement_epoch`, `holder_boot_id`, `method`, `path`, the headers on a fixed allowlist of those the Harness routes read (never `authorization`), `body` (`MEDIUMBLOB`, covering the 8 MiB attachment input), `deadline`, `state` (`PENDING`, `DELIVERED`, `ANSWERED`, `EXPIRED`), `reply_status`, `reply_headers`, `reply_body` and timestamps. Items are tenant-scoped and keyed by `request_id`. `deadline` is the end of the caller's call timeout: a poll does not deliver an item past it, and a reply after it is refused. Indexes on `(holder_boot_id, state, placement_epoch)`, `(tenant_id, session_id, placement_epoch)` and `(state, deadline)` serve delivery, takeover expiry and retirement, and the sweep. The channel does not reuse `ma_client_files_request`: that queue is fenced by a client-files binding generation and drained by the bound browser, while these items are fenced by placement epoch and holder boot and carry an HTTP exchange. The channel stores no credential. Implementation lists the credential fields of every body the channel routes; the channel removes them before the insert, and the poll handler restores them when it delivers the item. `managedSessionStore.writerToken` is issued again for the item's placement. The client-files registration `token`, of which Java keeps only a hash, is minted again, and the poll handler replaces that binding generation's token hash in the same transaction as the delivery CAS. A call whose credential cannot be restored stays off the channel and answers a coded wait.

**Delivery.** A poll selects the holder's `PENDING` items for its current epochs that are still within their deadline, oldest first, up to the cap in §4 step 2. It moves exactly that set to `DELIVERED` in one CAS and returns it; the rest stay `PENDING`. A reply is a CAS from `DELIVERED` to `ANSWERED`, accepted only when its `bootId` is the item's `holder_boot_id`. The epoch needs no input of its own, because a takeover has already expired every item of an older epoch. The channel hands the reply's headers to the SDK client, so its boot check sees the boot that ran the request. A takeover expires every item of the old epoch in its transaction. Callers of an undelivered item see `harness_placement_changed` and select again. Callers of a delivered item see an unknown outcome, as on a timeout, because the old holder may have run it; a late reply from the old boot finds the item `EXPIRED` and is refused.

**Waiting.** The caller waits up to its existing call timeout. An answer that lands on the caller's own Java instance wakes it at once; otherwise it rechecks SQL every 100 ms. On timeout the caller gets the same exception a transport failure raises after the request may have been delivered. Callers already treat that as an unknown outcome and retry under their own operation or command IDs, which the Harness routes deduplicate today.

**Limits.** A request is one exchange. Streaming exchanges, the Harness event stream among them, are refused on the channel; §8 removes the event streams from pull-held Sessions, and implementation lists any other streaming route a pull-held Session can reach. A scheduled sweep on each Java instance, like the client-files relay's, expires items past their deadline and deletes every item 10 minutes after its deadline, in bounded batches. Session retirement deletes a Session's items with its other queues.

## 8. Turns on pull-held Sessions

A pull-held Session never opens a Harness event stream.

- **Fresh submissions** use ingest as #18557 defines it: the submission asks for `eventDelivery`, and the admission hands the Turn to the Harness.
- **Every other stream site.** `HarnessCoordinator` opens a stream at the end of `runClaimed` (after a recovery admission, continuation or cancellation), in `observeBlockedHarness`, and in `replaySettledTurn`. For a pull-held Session, each site instead:
  1. hands the Turn's dispatch lease to `harness:` + holder boot with a CAS on the dispatcher's live lease and the recorded event epoch, for a `RUNNING` or `CANCELLING` Turn;
  2. calls a new Harness route, `POST /session/:id/events/push` with `turnId`, `promptId`, `eventEpoch` and `afterSequence` set to the Turn's consumed cursor, through the channel; the Harness starts a pusher, replacing any pusher for that prompt;
  3. returns without streaming.

  This stream-site hand-off is new in P1.2. #18557's admission hand-off (`AgentTurnHandOff.recordAdmissionHandOff`) serves fresh submissions and accepts only a `RUNNING` Turn, leaving a cancelling one with the dispatcher. The hand-off comes first: a pusher that starts before it would get `managed_event_ingest_not_owner` and stop. If the call fails, the lease lapses within 60 s and the Turn recovers through today's path. In `observeBlockedHarness`, the recovery-blocked probe reads the Harness status through the channel instead of the stream.

- **Cancellation.** P1.2 narrows the take-back predicate that #18557 added to `findDispatchable` and `claimTurn` (`AgentTurnHandOff.HARNESS_HELD_CANCEL`) so that it excludes pull-held Sessions. For a Harness-held Turn on a pull-held Session, `HarnessCoordinator.cancel` and a once-per-second sweep deliver `cancelOriginalTurn` through the channel without taking the Turn. The sweep paces each Turn through `retry_after`, which the Harness's lease renewals do not touch. The Harness aborts the Turn, and its pusher ingests the terminal. A cancel the dispatcher itself delivers inside `runClaimed` hands the Turn back as above, which is why the stream-site hand-off accepts `CANCELLING`. With only #18557's `RUNNING` predicate, such a Turn would wait out the 60 s lease lapse.

The recovery logic itself does not move. Java still runs attach, takeover, recovery admission, continuation and every check in `runClaimed`; only the transport and the event delivery change.

## 9. Slices

P1 lands in two slices, each behind the same flag.

1. **P1.1 — claims, reservation and wake.** Everything in §4 to §6. Wake work for released Sessions makes no Java-to-Harness call. Until P1.2, other calls reach the claimer by push, so a transitional rule issues claims only to pollers whose instance and boot match a configured, negotiated pool member. That rule is the only place P1 consults the member list. P1.2 lifts it for a poller that advertises `holder-channel/1`, the feature for serving request items and `events/push`; a poller without it stays under the rule and is called by push. Independent of ingest.
2. **P1.2 — holder channel and stream-free Turns.** §7 and §8, and the pull-held marker. Any compatible poller with `holder-channel/1` can claim, and Java makes no HTTP call to a pull-held Session. Builds on #18557, adding the stream-site hand-off and narrowing its take-back predicate (§8), and requires `qwen.managed-agent.event-ingest.enabled`; with ingest disabled, the deployment stays at P1.1.

The proposal's P1 exit criterion, that these paths never call a Harness, is met for wake at P1.1 and for everything else on a pull-held Session at P1.2. Native signals for cancellation and decisions are not part of P1. P3 adds them where the channel misses the latency budget measured against today's direct calls, and P3 extends claims to Sessions without a placement.

## 10. Compatibility and rollout

| Control plane         | Harness                                  | Behavior                                                                              |
| --------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------- |
| Flag off, any version | any                                      | Today, once no pull-held Session remains (Disable below)                              |
| Flag on, ingest off   | pool without `work-pull/1`               | Today; the gate stays inactive                                                        |
| Flag on, ingest off   | with `work-pull/1`                       | P1.1: released Sessions placed by claims from configured members; calls by push       |
| Flag on, ingest on    | `work-pull/1` without `holder-channel/1` | P1.1 for that poller: claims only as a configured member; calls by push               |
| Flag on, ingest on    | `work-pull/1` and `holder-channel/1`     | P1.2: released Sessions placed by claims from any compatible poller; calls by channel |
| Flag on, ingest on    | no poller running                        | Every released Session waits out the 30 s fallback and is then placed by push         |

- **Enable.** Deploy the control plane with the route, the gate, the reservation and the channel first. Then roll the Harness with `work-pull/1` and its poll URL. Then turn the flag on. In P1.2 the gate cannot tell whether pollers run, so turning the flag on before the Harness rollout delays every released Session by the fallback.
- **Disable.** The gate opens at once and new claims stop. Outstanding reservations lapse within 30 s. Pull-held Sessions keep their holder and stay on the channel until they release or their holder dies; the poll and reply routes stay served while any exist.
- **Control-plane rollback.** Roll back only after pull-held Sessions have released. A pull-held Session whose holder Java cannot address waits for the holder's writer lease to lapse and is then recovered by push. Pollers get 404 and back off.
- **Harness rollback.** A Harness without the feature never polls; its Sessions stay push-placed.

## 11. Failure and race semantics

| Window                                                    | Required outcome                                                                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claim response lost                                       | The same poller gets the same claim on its next poll; others get nothing until the reservation expires                                                          |
| Claimer dies before acquiring                             | The reservation expires; any poller claims at a new epoch; the dead claimer's late grant is fenced                                                              |
| Holder dies after acquiring                               | Its writer lease lapses; pending work records demand; any poller claims through the expired-lease arm                                                           |
| Holder alive but its poll loop stopped                    | After 45 s without a completed poll it stops renewing its writer leases; they lapse as above                                                                    |
| Two pollers on different Java instances claim one Session | The placement CAS admits one; the other skips it                                                                                                                |
| Demand or a request recorded on Java A, poll held on B    | B finds it on its next 500 ms recheck                                                                                                                           |
| No poller runs                                            | After 30 s the push path assigns as today                                                                                                                       |
| Push fallback and a poll race                             | The placement CAS admits one; the push path's next attempt reaches whichever owns the placement                                                                 |
| Request reply lost or late                                | The caller times out with an unknown outcome and retries; the Harness route deduplicates                                                                        |
| Takeover while requests are pending                       | Every old-epoch item expires: undelivered ones answer `harness_placement_changed`, delivered ones an unknown outcome; a late reply from the old boot is refused |
| Pusher start fails after the hand-off                     | The Turn lease lapses within 60 s and the Turn recovers through today's path                                                                                    |
| Cancel while a pull-held Turn runs                        | The channel delivers it; the Turn stays with the Harness and ingests one terminal                                                                               |
| Earlier holder writes late                                | Placement epoch and writer generation refuse it, as today                                                                                                       |
| Load slower than the reservation                          | Another poller may claim; the slow load's acquisition fails on the epoch; measured as churn                                                                     |
| Java restarts                                             | Demand, reservations and requests are in SQL; polls resume on any instance                                                                                      |

## 12. Affected files

### Control plane

- `persistence/src/main/resources/db/managed-schema/V1__managed_schema.sql`: the three `ma_session` columns and their index, and `ma_harness_request`.
- `persistence/.../JdbcHarnessPlacementStore.java`: the claim transaction, the reservation refusal and pull-held clearing in `takeover`, demand marking, candidate and re-offer queries.
- `persistence/.../JournalWriterLifecycle.java`: consumption in `acquireWriter`.
- `persistence/.../AgentTurnHandOff.java`: the stream-site hand-off, which also accepts a `CANCELLING` Turn, and the pull-held exclusion in `HARNESS_HELD_CANCEL`.
- `persistence/.../AgentTurnExecution.java`: the cancel-delivery sweep.
- `persistence/` (new store): request items.
- `persistence/.../ManagedSessionRetirementStore.java`: delete a retired Session's request items.
- `persistence/.../ClientFilesRelayStore.java`: replace a binding generation's token hash when its registration is delivered.
- `adapters/.../harness/HarnessPoolConnector.java`: the gate, its `work-pull/1` pool-contract check, and routing pull-held placements to the channel for every caller of `select`, `prepareContextCompression` included (§7).
- `adapters/.../harness/QwenHostedHarnessConnector.java`: the passive load request for a pool call, built without sending it.
- `adapters/.../harness/HarnessRequestChannel.java` (new): the channel `HttpClient`.
- `adapters/.../harness/HarnessFeature.java`: `work-pull/1` and `holder-channel/1`.
- `control-plane/.../session/HarnessWorkPoll.java` (new): authentication, the P1.1 transitional rule, requests and their credential restoration, re-offer, claims, the long poll and the request sweep.
- `control-plane/.../session/HarnessCoordinator.java`: the stream sites and pull-held cancellation.
- `server/.../api/` (new controller): the poll and reply routes.
- `verification/.../api/SurfaceRegistry.java`, `capability-parity/managed-surface.txt` and `packages/cli/src/serve/capability-parity.ts`: register and re-capture those routes, and classify them as internal.
- `packages/sdk-java/qwencode/.../daemon/HostedHarnessClient.java`: accept an injected `HttpClient`.
- `application.yml` and `configuration-descriptions.json`: `qwen.managed-agent.harness-pull.enabled`.

### Harness

- `packages/cli/src/serve/hosted-harness-contract.ts`: `work-pull/1` and `holder-channel/1`.
- `packages/cli/src/serve/hosted-harness-work-poll.ts` (new): the poll loop, capacity, claim and request execution, replies, backoff, and stopping writer renewal when polls stall.
- `packages/cli/src/serve/hosted-harness-session/session-open.ts`: run a claim's load body through the load handler.
- `packages/cli/src/serve/hosted-harness-session/observation-routes.ts`: the `events/push` route.
- `deploy/kubernetes/chart`: pass the internal origin to each Harness as `QWEN_MANAGED_HARNESS_WORK_URL`.

### Tests

- Java, H2 and MySQL 8.4: the reservation matrix in §5, the gate and fallback, demand clearing, poller refusal, request delivery, reply fencing and expiry, the stream-site hand-off, pull-held cancellation, flag-off behavior, and the existing takeover and reaper tests.
- TypeScript: poll cadence, capacity gating, claim and request execution, replies, `events/push`, the descriptor refusal, writer renewal stopping when polls stall, and the capability parity matrix.
- Real process: two Java instances and two Harness processes on MySQL 8.4 (§13).

## 13. Validation plan

- **Baseline first.** Show on today's store that after a release is consumed by a takeover that never acquires, a second takeover succeeds at once. That is the churn the reservation removes.
- **Reservation matrix**, on H2 and MySQL 8.4:
  - Hold A's claim response. B polls with A's current epoch before the deadline and gets nothing. B polls after the deadline and claims. A's delayed load is fenced at acquisition.
  - A acquires just before the deadline. B then follows the writer-lease rule and gets nothing.
  - A polls again before the deadline and gets the same epoch and deadline.
- **Gate.** Flag off, and Harness instances without the feature, behave as today. Flag on records demand, answers the wait code, and falls back after 30 s. With the flag on, a Session with no placement is assigned at once, and a claim whose reservation lapsed is taken over at once when its claimer is unreachable. With no reachable push member, demand is still recorded and a poller claims. A poller without `holder-channel/1` claims only as a configured member, and its placement is not pull-held, even when the placement it claims was.
- **Fallback race.** Let demand pass the fallback window, then run the push fallback and a poller's claim concurrently on H2 and MySQL 8.4. Exactly one placement epoch acquires a writer and the other path dispatches nothing. After a fallback alone, a poller with a free slot gets nothing and the push member's load succeeds.
- **Channel.** A lost reply, a reply after the deadline, a reply from the wrong boot or epoch, an unauthenticated reply, a replayed request that reaches its route rather than a 401, a reply whose boot header the caller's boot check refuses, an item past its deadline, the sweep, Session retirement removing every item, a poll reply capped by item count and bytes, recovery inspection and context compression of a pull-held Session, a takeover with pending and with delivered items, a reply landing on another Java instance, a holder whose poll loop stops while its process runs, and request bodies that never store a writer token or a client-files token while the delivered call still authenticates. Each call's caller sees today's outcome for the matching HTTP failure.
- **Real process, P1.1.** The first P1 scenario from #18514: two Java instances and two Harness processes on MySQL 8.4. Harness A asks a structured question, parks and releases while staying healthy. Submit the answer through Java. B claims the Session and the original Turn continues. Repeat with a lost claim response before writer acquisition, a duplicate answer and a late write from A. Require one effective writer, one applied answer and one terminal event. Run it with RocketMQ disabled.
- **Real process, P1.2.** The same scenario with B absent from Java's pool configuration. After the claim, the answer, the continuation, a cancel during the continued Turn, the next Turn and a close all reach B without any Java-to-Harness HTTP call, and every Turn's events arrive through ingest.
- **Measure** demand-to-acquire latency, the fallback count, request round-trip time, cancellation and approval-delivery latency through the channel, poll and request query rates and lock waits, against the push baseline.

## 14. Acceptance criteria

- With the flag off and no pull-held Session left, or in P1.1 with a pool without `work-pull/1`, behavior is byte-for-byte today's.
- With the flag on, a Session with no placement, such as a new Session's first Turn, is still assigned at once.
- A released Session with pending work is placed only by a claiming poller while pollers run, and a poller with no free slot claims nothing.
- A lost claim response never leads to a second claim within the reservation, and a late grant from an earlier epoch never acquires a writer.
- Wake work for a released Session completes without any Java-to-Harness call.
- After P1.2, a poller that is not in Java's configuration can claim a released Session and serve all of its later calls. Java makes no HTTP call to it, and no Turn on the Session opens a Harness stream.
- Decisions, relay work and cancellation for a claimed Session complete with today's outcomes: Allow executes once, Deny never, and a cancelled Turn settles once.
- With no poller running, work proceeds after the fallback.
- When the push fallback and a poller's claim race, exactly one acquires a writer.
- No public route or projection changes. The schema change stays in the V1 baseline.

## 15. Risks and open questions

1. **Fallback window.** 30 s bounds the cost of a poller outage while push members exist, but it also delays work when pollers are merely slow. Measure it before default-on. A deployment with no push members has no fallback.
2. **Reservation length.** The claimer must acquire within 30 s. Measure claim-to-acquire time under load before fixing the constant.
3. **Poller identity.** The bearer token is shared by every Harness and does not show which instance polls, and boot IDs are not secrets. A Harness that holds the token can poll in another Harness's name and receive its claims, re-offers and requests; in P1.2 it can also claim any released Session in its own name. Each claim's load body carries the placement's writer token, which the Store accepts from any caller that presents it with the placement's boot ID; the load's descriptor refusal guards only the Harness's own load path. Such a Harness can therefore acquire the writer, commit journal rows and answer requests for those Sessions, not only read their configuration and content, and the rightful holder misses the requests it took. Under push, Java sends a writer token only to the member it placed the Session on. P1 is therefore safe only where every Harness that holds the token is equally trusted, inside the Java Pod's trust boundary. Before any other Harness may poll, per-instance identity must bind both the poll and the writer token to the instance.
4. **Channel cost and latency.** Each call costs an insert, a delivery update and a reply update, plus a 100 ms reply recheck across instances. Cancellation and approval latency through the channel is P3's exit measurement. The 45 s poll-stall limit (§7) is measured with it.
5. **Streaming routes.** Implementation must list every streaming exchange a pull-held Session can reach and either replace it or refuse it with a coded wait.
6. **Load convergence.** The claim load and a delivered decision or recovery load must converge on one resident. Cover it with a test rather than assume it from today's two-load case.
7. **Callers of the wait code.** Some relay callers may treat `harness_placement_released` as terminal. Audit them in P1.1.
8. **Fairness.** Oldest demand first does not stop one tenant from filling the queue.
9. **Remaining member dependency.** Until P3, a new Session's first placement and side queries still need a push member.
10. **Content at rest.** Request and reply bodies carry Session content, including attachments up to 8 MiB, and stay in `ma_harness_request` until the sweep deletes them, 10 minutes after their deadline, or the Session retires. Retention and access rules for Session content must cover this table.

## 16. P1.2 implementation refinements (2026-11-29)

These decisions resolve integration gaps found against the P1.1 implementation. Where an earlier P1.2 sketch conflicts with this section, this section wins; P1.1 wire and rollout behavior remains unchanged.

### Poller capabilities and the initial claim load

- A poller advertising `holder-channel/1` includes a `capabilities` object on every poll, using the same schema as `capabilities.hostedHarness` from the existing Harness capability reply. Java validates that its digest equals both the top-level digest and the configured digest, that its instance and boot match the poll, and that its feature set agrees with the top-level feature list. The shared bearer and the configured digest remain the admission boundary; this object adds no new trust.
- A digest-only poll remains a P1.1 poller and can claim only as a configured pool member. A non-member claim requires the validated full contract.
- The initial claim load is serialized locally from that validated contract. Constructing it performs no HTTP call and, in particular, no synchronous `/capabilities` negotiation through a channel whose first poll is still blocked waiting for its claim. After the claim commits, an ordinary channel client negotiates `/capabilities` through a request item on any Java replica.
- Every claim offer carries an explicit `pullHeld` boolean. A new offer computes it from the Java ingest setting plus the claimant's `holder-channel/1` and `event-ingest/1` features; a re-offer reads the persisted placement marker. The Harness uses this marker for held-work polling, writer-renewal stopping and ingest behavior instead of guessing from its local features.

### Disable and compatibility

The internal poll and reply routes remain installed for rollout compatibility. Disabling the pull flag stops new claims and re-offers, but existing pull-held Sessions retain request delivery, reply and sweep service until they release or die. With the flag off and no pull-held Session, the routes preserve the P1.1 flag-off response behavior. This replaces the earlier assumption that bean absence could implement disable while outstanding holders still used the channel.

### Harness execution

The Harness implements one generic unary HTTP exchange executor against its existing loopback routes, not separate business implementations for decisions, relay work, cancellation and close. It forwards the fixed header allowlist and the restored body, supplies its own bearer, and returns the exact status, allowlisted headers and body bytes. Streaming routes are refused before execution. The only new Harness business route is `POST /session/:id/events/push`, which starts the existing event pusher.

A missing `requests` reply field means an empty list for P1.1 compatibility. Requests do not consume cold-open slots: a full or draining Harness keeps polling while it holds pull-held Sessions, while an empty Harness with no free slot keeps the P1.1 paused behavior. The 45-second poll-stall watchdog measures completed valid polls and runs independently of refusal backoff.

### Implementation slices

1. **Protocol and persistence foundation.** Full poll-contract validation, explicit claim markers, the V1 request table and JDBC request store, credential redaction/restoration, and H2/MySQL race tests. No `holder-channel/1` advertisement yet.
2. **Unary channel.** SDK transport injection, Java request routing and reply surface, the Harness exchange executor and `events/push`, with focused compatibility and failure tests. The feature remains unadvertised until the full path works.
3. **Pull-held routing and stream-free Turns.** Placement-aware connector routing, stream-site hand-off, cancellation sweep, poll-stall lease handling, and finally `holder-channel/1` advertisement. The two-Java/two-Harness non-member real-process test is the exit gate.

These are landing slices behind the existing opt-in flags, not new proposal phases and not permission to defer the P1.2 end-to-end acceptance scenario.
