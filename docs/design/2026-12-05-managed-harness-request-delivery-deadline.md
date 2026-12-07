# Managed Harness Request Deadline From Delivery

[English](2026-12-05-managed-harness-request-delivery-deadline.md) | [简体中文](2026-12-05-managed-harness-request-delivery-deadline.zh-CN.md)

Status: implemented with this design, 2026-12-05. Current-state claims are checked against `main` at `dce687714a`, after A0 (#19250), B1 (#19233) and A2 (#19251) landed. This is item A1 of #19232, the follow-up to the measurement in #19230. It amends the request channel of [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.md) (§7 "Request items", "Delivery" and "Waiting").

Amended 2026-12-06: renewal stops once the Session's holder is no longer live (§4.2 step 3, §6). Without that, a prompt queued for a killed Harness waited until another call recorded claim demand.

Amended 2026-12-07: once the caller sees a delivery, it waits until the stored deadline instead of a full timeout from that read (§4.2 step 2, §6). A killed Harness's long poll stays open on the Java side for up to 20 s and still takes items. The caller noticed such a delivery up to 5 s late and waited 30 s from there, so the retry came after 35 s instead of 30 s. That made the Harness-replacement case of `HostedExtensionsIT` miss its 40 s limit in the full tiers since this design merged; the 2026-12-06 amendment covers only undelivered items and did not change it.

Amended 2026-12-07 (ownership-loss wakeup): the waiting caller now ends any open Session exchange—whether `PENDING` or `DELIVERED`, leased or unleased—as soon as SQL shows its holder no longer holds live ownership of that placement (§4.2 step 3, §6, §10). Without this, an item delivered to a killed Harness's still-open poll still waited out the full 30 s reply deadline even after the old boot's writer lease had expired (leaving `HostedExtensionsIT` only ~3 s below its 40 s limit), and an undelivered leased prompt waited until half its timeout before checking liveness. `HolderWaits` batches a `findLivePullHeld` check for open Session items every 500 ms so a dead holder wakes its waiter within a second of lease expiry without adding per-request SQL on the happy path. The writer lease itself remains the exclusive fencing boundary: while the old boot's lease is still live (up to `qwen.managed-agent.session-store.writer-lease-duration`, 60 s by default), the caller keeps waiting up to the stored deadline so a slow live holder can still reply and no successor can violate single-writer fencing.

## 1. Problem and current state

In pull mode every Java-to-Harness exchange of a Session is a row in `ma_harness_request` that the holder receives in its work poll and answers on the reply route. One deadline covers the whole exchange:

- `HarnessRequestChannel.exchange` takes the SDK request's timeout (`qwen.managed-agent.harness.request-timeout`, 30 s by default), queues the item with it and waits the same time locally from the moment it queued.
- `JdbcHarnessRequestStore.enqueue` stores `deadline = now + timeout` in database time. `deliver` moves an item from `PENDING` to `DELIVERED` only while `deadline > now` and leaves the deadline as it is. `reply` is accepted only while `deadline > now`, otherwise the Harness gets `409 harness_request_not_open` and drops its reply.
- Since A2 the Harness also skips a delivered Session item whose `deadline` has passed before it starts running it.

So the time an item spends in the queue is taken from the holder's time to answer, and the two failures in #19232 follow:

1. **Late delivery leaves no time to answer.** An item delivered 29 s after it was queued gives the holder 1 s. Its answer arrives after the deadline and is refused, and the caller sees an unknown outcome. For `POST /session/:id/prompt` this was the lost-202 path behind all 1,316 settled-but-`ACCEPTED` Turns in #19230. B1 now adopts such an admission through ingest, but the dispatch that sent the prompt still ends in an unknown outcome. Under load the A2 skip makes this worse, because an item delivered with little time left may already be past its deadline when the Harness gets to it.
2. **A long queue makes items lapse before delivery.** An item that waits longer than the timeout lapses undelivered. The caller closes it and reports an unknown outcome, the SDK keeps the prompt's `activePrompts` entry, and the dispatcher retries later with a new item at the back of the queue. In #19230 enqueue to first delivery took 71.36 s at P95, re-enqueues included, and the pending prompt queue peaked at 622 at 32/s.

## 2. Goals and scope

### Goals

- A holder always has the full timeout to answer after a poll delivers an item.
- A Turn's prompt does not lapse in the queue while its dispatcher still holds the Turn's dispatch lease.
- The waiting caller never gives up on a live holder's item before its stored deadline, and closes the item as soon as SQL proves that holder lost live ownership of the Session.

### Non-goals

- Back-pressure that holds prompts back until the Harness reports free Turn slots (D). It depends on this change, because a held-back prompt must not lapse.
- Harness CPU work (C), and reporting an undelivered lapse as a definite non-delivery instead of an unknown outcome.
- Package preparations (Session-free items), which bound their claim and reply phases on their own.
- Any protocol change: `RequestItem.deadline` already exists and only its value changes.

## 3. Design decisions

| Decision          | Choice                                                                                                                                 | Rationale                                                                                                                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stored timeout    | New nullable column `ma_harness_request.timeout_millis`, set by `enqueue` for Session items                                            | Delivery and renewal both need the caller's timeout; `deadline - gmt_create` stops being the timeout once a deadline moves.                                                                                             |
| Reply window      | `deliver` sets `deadline = now + timeout_millis` in the compare-and-set that moves the item to `DELIVERED`                             | The holder's time to answer starts when it receives the item. The delivered item, and so the poll's `RequestItem.deadline` and the A2 skip, carry the restarted deadline.                                               |
| Waiting caller    | Keeps a local deadline that is never earlier than the stored one, takes over the stored one when it sees the item delivered, and ends early once SQL shows the holder lost live ownership | The caller already reads the item on every wake (at least every 5 s), and `HolderWaits` batches `findLivePullHeld` for open Session items every 500 ms. A live holder keeps its full reply window; once its claim reservation or writer lease lapses, closing early lets the caller retry and record claim demand for a successor instead of waiting out the full deadline. |
| Queued bound      | Unchanged (`enqueue + timeout`) for every exchange except a Turn submission                                                            | Callers such as `TaskCancelCoordinator` budget a fixed number of exchanges; a queued exchange must not outlive its caller's interest.                                                                                   |
| Turn submission   | While `dispatchLeased` holds, the caller restarts its pending item's queued bound by the timeout whenever less than half of it remains | The dispatcher holding the lease is the only one that will dispatch the Turn; a lapse only moves the prompt to the back of the queue. Renewal stops with the lease.                                                     |
| Lease plumbing    | The ingest `HarnessConnector.submit` overload gains `BooleanSupplier dispatchLeased`; `HarnessCoordinator` passes `!leaseLost`         | The lease lives in the coordinator and the queue in the pool's channel. The ingest overload has one real implementation, the pool.                                                                                      |
| Hard deadline     | An event-push hand-off (`beforeDeadline`) still ends at the Turn's dispatch deadline                                                   | The hand-off gives the holder a lease of fixed length; a restarted reply window must not run past it.                                                                                                                   |
| Session-free work | `timeout_millis` stays NULL and its deadline stays where it was queued                                                                 | `LinkedPackagePreparation` already caps its claim and reply waits, and the deadline also bounds the lifetime of its signed links.                                                                                       |

## 4. Design

### 4.1 The item's deadline

| Phase                                | `deadline` (database time)                    | Who sets it                         |
| ------------------------------------ | --------------------------------------------- | ----------------------------------- |
| Queued                               | `enqueue + timeout_millis`                    | `enqueue` (unchanged)               |
| Queued, Turn submission, lease held  | `renewal + timeout_millis`, renewed as needed | the waiting caller (`extendQueued`) |
| Delivered                            | `delivered_at + timeout_millis`               | `deliver`                           |
| Returned to the queue by `undeliver` | kept from the delivery                        | (unchanged statement)               |

- `deliver` is one statement per item: `SET state = 'DELIVERED', delivered_at = now, deadline = now + timeout_millis WHERE id = ? AND state = 'PENDING' AND deadline > now`. Both timestamps come from the same statement, so `deadline - delivered_at` equals `timeout_millis` exactly.
- `extendQueued(tenant, requestId)` runs `SET deadline = now + timeout_millis WHERE tenant_id = ? AND request_id = ? AND state = 'PENDING' AND deadline > now`. It cannot revive a lapsed or closed item, and it cannot touch a delivered item's reply window. Like `close`, it locks only that one item, so it keeps the store's lock order.
- `reply`, takeover expiry, Session retirement and the sweep are unchanged. The sweep keeps items 10 minutes past their deadline, now the restarted one.
- `undeliver` returns an item whose poll ended before its reply left. It goes back to `PENDING` with the deadline its delivery set, so its queued bound grows by at most the time until that delivery.

### 4.2 The waiting caller

`HarnessRequestChannel.await` keeps one local deadline and reads the item on every wake: when a tick sees it closed, when a reply lands on this instance, when the periodic 500 ms batched `HolderWaits` ownership check sees its Session no longer live pull-held, and at least every 5 s.

1. After the insert returns, the local deadline is `now + timeout`, which is no earlier than the stored `enqueue + timeout`.
2. When a read shows a different delivery state than the previous one, the caller reads the time left until the stored deadline (`remainingMillis`, in database time) and adds it to a local `now` taken after that read. A delivery restarted the stored deadline at or before the read, and an item returned to the queue keeps that deadline, so the local deadline is again no earlier than the stored one.
3. Whenever the caller wakes while the item is still open (`PENDING` or `DELIVERED`), or before renewing a pending item, it reads `placements.holder(tenant, sessionId)` to confirm this channel's `(instanceId, bootId, placementEpoch)` still holds live, unreleased pull ownership. If not—because the claim reservation or writer lease expired, or ownership moved or was released—the caller closes the item at once (`requests.close`) and ends the wait with the closed outcome (returning the reply if one raced in before `close`, otherwise reporting an unknown outcome so the dispatcher retries with the same `promptId` and records claim demand). Fast replies on the happy path see `ANSWERED` before this check and issue zero extra placement reads.
4. For a Turn submission whose item is still pending and whose holder still holds live ownership, the caller renews when less than half the timeout remains locally. A successful `extendQueued` sets the local deadline to `now + timeout` read after the update. A refused one means a poll delivered the item, and may have returned it to the queue since, or that it lapsed, so the caller reads it again: a delivery restarts the deadline (step 2), and an item still pending is renewed again. A second refusal while it is still pending means it lapsed, and the caller closes it.
5. An event-push hand-off also stops at its dispatch deadline, as today.
6. When the local deadline passes, the caller closes the item, as today. A closed undelivered item that a takeover expired answers `harness_placement_changed`; any other end is an unknown outcome.

### 4.3 Turn submission under the dispatch lease

`HarnessCoordinator` claims a Turn with a 60 s lease and renews it every 20 s on another thread. A lost renewal sets `leaseLost`, and the dispatcher checks it after `submit` returns (`requireLease`).

1. For an ingest Turn the coordinator calls `harness.submit(tenant, session, prompt, input, digest, turnId, () -> !leaseLost.get())`. `SdkHarnessBoundary` forwards it.
2. `HarnessPoolConnector` selects the Session's channel and runs the leaf submission inside `HarnessRequestChannel.whileLeased(dispatchLeased, ...)`. Every exchange of that submission is covered: the attach, the A0 fallback status probe when it still runs, and the prompt.
3. While its item is pending and `dispatchLeased` holds, the caller renews it (§4.2, step 4). With the defaults this is one single-row update per pending submission every 15 s, alongside the ownership check on each safety wake (§4.2, step 3).
4. When the lease is lost, renewal stops. The item lapses within one timeout and the dispatch ends as it does today.
5. When the Java instance stops, nothing renews and the item lapses within one timeout of its last renewal. Another instance can claim the Turn only after the lease lapses, at least the lease duration minus the renew interval after the last renewal. When the timeout is no longer than that, as with the defaults (30 s against 40 s), the item lapses first. Otherwise a second instance may queue the same prompt again, and the Harness answers the repeated prompt ID from its replay.

A fixed longer bound would not do: D will keep prompts in the queue until the Harness reports a free Turn slot, which can take longer than any fixed bound, while the lease already says exactly whether anyone still waits for the prompt.

## 5. Changes

| Area                       | Change                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema (V1, edited)        | `ma_harness_request.timeout_millis BIGINT UNSIGNED` (nullable), after `deadline`                                                                                       |
| `HarnessRequestStore`      | Documents the per-phase deadline; adds `extendQueued(tenant, requestId)` and `remainingMillis(tenant, requestId)`                                                      |
| `JdbcHarnessRequestStore`  | `enqueue` stores `timeout_millis`; `deliver` restarts the deadline; `extendQueued`                                                                                     |
| `HolderWaits`              | Adds Session-bound `item(tenant, requestId, sessionId)` and wakes open Session waiters every 500 ms when `findLivePullHeld` no longer includes their Session           |
| `HarnessRequestChannel`    | `whileLeased(BooleanSupplier, Supplier)`; `await` follows the deadline (§4.2), closes open items once SQL confirms the holder lost ownership, and still stops an event push at its dispatch deadline |
| `HarnessConnector`         | The ingest `submit` overload gains `BooleanSupplier dispatchLeased`                                                                                                    |
| Connectors                 | `SdkHarnessBoundary` forwards it; `HarnessPoolConnector` runs the submission under `whileLeased`; `QwenHostedHarnessConnector` takes the parameter and does not use it |
| `HarnessCoordinator`       | Passes `() -> !leaseLost.get()` with an ingest submission                                                                                                              |
| Harness, protocol, the SDK | None                                                                                                                                                                   |

## 6. Failure and race semantics

| Case                                            | Outcome                                                                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Item delivered after most of its timeout queued | The holder still gets the full timeout, and its reply lands.                                                                                                                                                                                           |
| Delivery and renewal race                       | Both are compare-and-sets on `PENDING`; one wins. A renewal first is followed by the delivery's own restart. A delivery first refuses the renewal.                                                                                                     |
| Delivery and the caller's close race            | Unchanged: `close` expires the item in either state and reports whether a poll received it.                                                                                                                                                            |
| Takeover                                        | Unchanged: every item of the old epoch expires whatever its deadline; undelivered ones answer `harness_placement_changed`, delivered ones are unknown.                                                                                                 |
| Poll ends before its reply leaves (`undeliver`) | The item returns to `PENDING` with its delivery's deadline; a leased caller keeps renewing it, and the next poll delivers it and restarts it again.                                                                                                    |
| Reply after the restarted deadline              | Refused with `409 harness_request_not_open`, as today; the caller reports an unknown outcome.                                                                                                                                                          |
| Holder dies while the prompt is queued          | Once the holder's writer lease or claim reservation lapses, `HolderWaits` wakes the caller within 500 ms and `await` closes the undelivered item at once with an unknown outcome. The dispatcher's retry selects the Session again, recording the demand a successor claims. |
| A dead holder's open poll takes the item        | The item counts as delivered, so it is not renewed. While the old holder's writer lease is still live, the caller waits up to the stored reply deadline; as soon as SQL shows the old holder lost live ownership, `HolderWaits` wakes the caller within 500 ms, `await` closes the item (refusing any late reply with `409 harness_request_not_open` unless a reply already beat `close`), and the dispatcher retries with the same `promptId` to trigger successor claim and takeover. |
| Live slow holder answers before its deadline    | Its writer lease remains live, so `HolderWaits` does not wake early and `await` waits up to the stored deadline; the reply lands normally (and B1 late-ingest adoption after timeout still applies when a live owner's 202 arrives past the reply deadline). |
| Lease lost while the prompt is queued           | Renewal stops, the item lapses within one timeout, and `requireLease` ends the dispatch.                                                                                                                                                               |
| Java instance stops while the prompt is queued  | The item lapses within one timeout of its last renewal. If another instance claims the Turn first, which needs a timeout longer than the lease minus the renew interval, it may queue the same prompt again; the Harness answers that from its replay. |
| Clocks                                          | Stored deadlines use database time. The caller uses its own monotonic clock and is never earlier than the stored deadline. The A2 skip's skew is as today.                                                                                             |

## 7. Compatibility and rollout

- The schema baseline is edited in place, as the module's pre-release policy requires; development catalogs are recreated. Catalog validation compares the column set exactly, so Java instances of the two versions never share a catalog.
- The Harness and the poll protocol are unchanged. A Harness with A2 judges the restarted deadline; an older Harness ignores `deadline`.
- An exchange that is not a Turn submission can now take up to twice its timeout: its queued bound plus the full reply window. Without a queue it still takes its timeout. Callers that bound a series of exchanges (`TaskCancelCoordinator`'s attempt deadline) keep their own outer limit.

## 8. Validation plan

- Store (H2, and MySQL through `HarnessRequestStoreMySqlIT`, which inherits the cases): delivery sets `deadline = delivered_at + timeout_millis`; a reply after the queued deadline but inside the reply window is accepted; `extendQueued` renews only a pending item inside its deadline and refuses delivered, closed and lapsed items; Session-free delivery keeps its deadline.
- Channel: a reply that lands after the queued deadline reaches the caller; a leased pending item outlives its timeout and is then delivered and answered; one that a poll delivered and returned to the queue during a renewal keeps renewing; when the lease drops it lapses and the caller times out; an unleased pending item still lapses at its timeout; an exchange delivered to a live holder that never answers ends at the stored deadline, however late the caller sees the delivery; an open exchange—`DELIVERED` or `PENDING`, leased or unleased—closes and wakes well before its deadline once its holder loses live ownership, while a live slow holder keeps its full reply window and a late reply after close is refused; an event push still stops at its dispatch deadline.
- Pool: an ingest submission's exchanges on the holder's channel are renewed while the supplier holds and lapse at their timeout when it does not.
- Coordinator: an ingest submission passes a supplier that holds while the lease is held and turns false once a renewal fails.
- CI: the full Managed Agent tier, including SpotBugs and the Hosted fault and failover gates, since the channel carries every pull-held exchange.
- Benchmark: rerun the #19230 15/s control and 32/s load and count, by prompt ID, items that lapsed undelivered and were queued again, and `harness_request_not_open` refusals.

Run locally on this change: the store, channel, coordinator, event ingest, pool, work poll, placement, sweep, package preparation, configuration, SDK boundary and schema time contract classes on H2 (212 cases); `HarnessRequestStoreMySqlIT` on MySQL 8.4.2 (18 cases; CI uses 8.4.6); Checkstyle. The CI tier and the benchmark rerun are pending.

## 9. Acceptance criteria

- After a poll delivers an item, its holder has the full timeout to answer.
- A Turn's prompt never lapses undelivered while its dispatcher holds the Turn's lease.
- Exchanges other than a Turn submission keep their queued bound.
- In the benchmark rerun, no prompt is queued again after its item lapsed before delivery, and late-refused replies are near zero.

## 10. Risks and open questions

- Under sustained overload a queued prompt now waits instead of lapsing and being queued again, so the queue holds each Turn once but can still grow. Holding prompts back in Java until the Harness has a free Turn slot is D.
- An undelivered lapse is still reported as an unknown outcome, which keeps the prompt's SDK ledger entry. With this change it happens only after the lease is lost or for exchanges that are not Turn submissions; reporting it as a definite non-delivery is left for later.
- A Turn cancelled while its prompt is still queued is cancelled once the prompt is delivered and admitted, because the dispatcher waits in the submission until then. Before this change the wait ended after one timeout and recovery took over. Without a queue nothing changes; withdrawing a queued prompt on cancellation is left for later.
- Ownership-loss wakeup is bounded by the writer lease itself (`qwen.managed-agent.session-store.writer-lease-duration`, 60 s by default; 3 s in the real-process fault ITs). While the old boot's writer lease has not expired and the placement is not `RELEASED`, a successor cannot claim the Session without breaking single-writer fencing, so under the default 60 s lease an immediate crash right after lease renewal still hits the 30 s reply deadline before lease expiry. Shortening worst-case default RTO requires tuning the lease duration (trading off renewal SQL rate) rather than bypassing lease fencing.
