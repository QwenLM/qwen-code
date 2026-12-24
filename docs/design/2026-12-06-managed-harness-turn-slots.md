# Managed Harness Turn Slots

[English](2026-12-06-managed-harness-turn-slots.md) | [简体中文](2026-12-06-managed-harness-turn-slots.zh-CN.md)

Status: implemented with this design, 2026-12-06. Current-state claims are checked against `main` at `4ef193f064`, after A0 (#19250), B1 (#19233), A2 (#19251), A1 (#19270) and the first part of C1 (#19274) landed. This is item D of #19232. It amends the work pull protocol of [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.md) (§4 "Request" and "Handling") and its holder channel (§7). It depends on [the request deadline from delivery](2026-12-05-managed-harness-request-delivery-deadline.md) (A1), which keeps a held prompt alive in the queue.

Amended 2026-12-06 after #19289's review: a second index keeps the default delivery query in `id` order (§4.3), a recovered Turn waiting to be driven counts as running (§4.1), and §4.5 states the `childWait` contract as implemented.

## 1. Problem and current state

In pull mode Java hands a Harness its Sessions' exchanges as items in its work poll, and the Harness runs each item as soon as it arrives:

- `HarnessWorkPoll.deliver` takes the boot's `PENDING` items oldest first, up to 100 items (32 when the figures below were measured) and 16 MiB of bodies per reply, whatever they are. The poll reports `freeSlots` (cold opens for claims) and `preparationSlots`, and nothing about Turns.
- The Harness's poll loop calls `execute` for every delivered item at once. `POST /session/:id/prompt` admits a Turn, answers 202 and then runs the Turn on the same event loop. Nothing limits how many Turns run at once.

So under sustained input above capacity the backlog sits on the Harness's event loop, not in Java's queue. In the post-C1 benchmark (#19232, comment 7454910779; one 4-vCPU Harness, 2,000 resident Sessions, a mock model stream of about 30 s):

| Offered | Submitted/s | Completed/s | Harness receive → model receive P95 | Pending prompt peak in Java |
| ------- | ----------: | ----------: | ----------------------------------: | --------------------------: |
| 15/s    |       14.99 |       15.03 |                              0.51 s |                           3 |
| 32/s    |       22.82 |       18.05 |                             38.08 s |                         788 |

At 32/s a Turn waits 38 s at P95 inside the Harness between receipt and its model call. The #19230 profile put the Harness at about 2% idle with 13% GC, and the C profile at 21–23% GC. The same event loop also serves the work that must not wait: cancels and action decisions arriving through the poll, event-ingest pushes, the poll itself, and every Session's activation and writer-lease renewals. Two consequences are inferred from the code and not measured: a decision or cancel waits behind admitted Turns, and if a poll cycle took longer than `STALL_MS` (45 s), the Harness would stop renewing the writer leases of every Session it holds.

## 2. Goals and scope

### Goals

- A Harness configured with a Turn limit receives new prompts only up to its free Turn slots. Further prompts wait in Java's queue as `PENDING` items, where they cost the Harness nothing.
- Every other exchange (cancel, action resolve, status, lifecycle, configuration) is delivered as today, ahead of held prompts.
- A Turn that waits for a child Session's Turn never prevents that child Turn from starting.
- Without the setting, the poll and the delivery are unchanged.

### Non-goals

- A default limit. It needs the benchmark sweep in §8; until then the limit is unset, as `QWEN_HOSTED_HARNESS_MAX_SESSIONS` is.
- Limiting Turns that the Harness starts by itself (monitor, loop and cron wakes, message inputs, automations) or that Java resumes rather than starts (`managed-runtime/continue`). They count as busy, but nothing holds them.
- Withdrawing a held prompt when its Turn is cancelled (A1 §10 already lists it as a follow-up).
- Moving a Session to a less loaded Harness, and fairness between tenants or Sessions of one Harness.
- Harness CPU work (C).

## 3. Design decisions

| Decision                   | Choice                                                                                                       | Rationale                                                                                                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit of capacity           | Sessions with a running Turn, plus Sessions with a delivered prompt the Harness has not yet answered locally | A Turn's cost spans admission to cleanup. The union by Session counts a prompt once while it turns into an active Turn, since a Session has at most one Turn.                                                                            |
| Configuration              | `QWEN_HOSTED_HARNESS_MAX_TURNS`, a positive integer; unset means no limit                                    | Same shape as `QWEN_HOSTED_HARNESS_MAX_SESSIONS`. The right value depends on the workload and the host, so there is no default yet.                                                                                                      |
| What is held               | Only `POST /session/{id}/prompt`                                                                             | It is the only exchange that starts new work from Java. Cancels and decisions must not wait, and the rest are short or resume work already admitted.                                                                                     |
| Marking                    | New column `ma_harness_request.is_turn_start`, set at enqueue from the exchange's method and path            | Delivery needs the distinction in its SQL predicate and index. Matching paths in SQL would be fragile.                                                                                                                                   |
| Delivery order             | Items that are not Turn starts first, oldest first; then Turn starts, oldest first, up to the reported slots | Cancels and decisions go first, as #19232 asks. Turn starts stay in arrival order among themselves.                                                                                                                                      |
| Report                     | Optional poll field `turnSlots` (0–100), sent only when a limit is set and the Harness is accepting work     | Presence is the switch, so no feature string is needed: an older Harness never sends it, and an older Java ignores it. 100 matches the other slot fields and the most items a reply carries.                                             |
| A slot frees during a poll | While it reports `turnSlots: 0`, the Harness polls with a 250 ms wait instead of 20 s                        | Java learns of a freed slot only from the next poll. A superseding poll would need two polls in flight, and a separate notification would have to reach the Java instance holding the poll, which multi-replica Java does not guarantee. |
| Waking                     | The 50 ms tick wakes a waiter for a pending Turn start only when its poll reported free slots or no limit    | Otherwise every tick would wake a full Harness's poll to deliver nothing.                                                                                                                                                                |
| Child waits                | A Turn waiting for a foreground child's result does not count as busy                                        | Otherwise parents waiting for children can fill every slot while the children's prompts wait in Java for a slot: a deadlock (§4.5).                                                                                                      |
| Draining                   | A quiescing Harness omits `turnSlots`                                                                        | Its prompts are then delivered and refused at once with `hosted_harness_quiescing`, as today, instead of waiting for slots that a draining Harness should not need.                                                                      |

## 4. Design

### 4.1 Counting slots on the Harness

- `running` is the set of Sessions whose `active` Turn is set and is not waiting for a foreground child (§4.5), plus those with no `active` Turn whose recovered Turn waits to be driven (`recoveredTurn`), which the prompt route already refuses as busy. `delivering` is the set of Sessions with a delivered `POST /session/{id}/prompt` item the Harness has not answered yet.
- `turnSlots = min(100, max(0, maxTurns − |running ∪ delivering|))`, computed for each poll.
- Turns the Harness starts by itself appear in `running`, so a Harness can run more Turns than its limit. It then reports 0 until enough of them end. Nothing is held for those Turns.
- The Session registry exposes `freeTurnSlots(delivering)`, which returns `undefined` when no limit is set or the instance is not accepting work. The work poll keeps `delivering`, because only it sees delivered items.

### 4.2 Polling

- The poll body carries `turnSlots` when `freeTurnSlots` returns a number.
- While it reports `turnSlots: 0`, the Harness sends `waitMillis: 250`; otherwise 20,000 as today. A freed slot therefore reaches Java within about 250 ms, and a full Harness sends at most four extra polls a second, each answered by Java with an empty reply unless other work arrives.
- An item is a Turn start when its method is `POST` and its path is `/session/{id}/prompt` with no query. Its Session joins `delivering` from receipt until the Harness has posted its answer, whether that is the 202 or a refusal such as `409 hosted_turn_active`.
- An older Java ignores `turnSlots` and may deliver more prompts than reported. The Harness runs them, as today.

### 4.3 Marking and delivery in Java

- Schema: `ma_harness_request.is_turn_start TINYINT UNSIGNED NOT NULL DEFAULT 0`, with a check that it is 0 or 1. `idx_ma_harness_request_delivery (holder_boot_id, state)` stays as it is for a poll without a limit and for Session-free work, which take every kind in `id` order. A second index, `idx_ma_harness_request_turn_delivery (holder_boot_id, state, is_turn_start)`, serves the two passes of a limited poll. Each of the three queries is then an index range scan in `id` order. One three-column index for all of them would make the default query read the boot's whole backlog and sort it.
- `HarnessRequestStore.Exchange` gains `startsTurn()`: `POST` and a path matching `^/session/[^/?]+/prompt$`. `enqueue` stores it. The channel and its callers do not change, and Session-free items are never Turn starts.
- `HarnessRequestStore.deliver(bootId, limit, maxBodyBytes, turnSlots)`, with `turnSlots` nullable:
  - `null`: one query over all pending items, oldest first, exactly as today.
  - A number: first the pending items with `is_turn_start = 0`, oldest first, up to `limit`; then those with `is_turn_start = 1`, oldest first, up to `min(turnSlots, limit − taken)`. The byte budget covers both. Each item is still claimed by its own compare-and-set, which also restarts its deadline (A1).
- `findPendingBoots` takes the boots whose open poll reported `turnSlots: 0` and ignores their pending Turn starts, in the same single query.
- `HarnessWorkPoll.Poll` gains `Integer turnSlots`; a value outside 0–100 refuses the poll like the other slot fields. `deliver` passes it to the store.

### 4.4 Held prompts

- The dispatcher waits in its submission, as A1 made it: the item stays `PENDING`, and while the dispatcher holds the Turn's lease it renews the item's queued bound when less than half of the request timeout remains. With the defaults, a held prompt costs one single-row update every 15 s plus the Turn's lease renewal every 20 s, on a virtual thread.
- When a slot frees, the Harness's next poll reports it and Java delivers the oldest held Turn start. Delivery restarts its deadline, so the Harness has the full timeout to answer.
- A lost lease or a stopped Java instance ends renewal, and the item lapses within one timeout, as in A1.
- A Turn cancelled while its prompt is held is cancelled only after the prompt is delivered and admitted, by the held-cancel retry every 5 s. Before D this wait was bounded by the queue's own length; now it lasts until a slot frees.

### 4.5 Parent and child Turns

A foreground child launch (the `agent` tool with `run_in_background: false`, or a foreground `workflow` launch) creates a child Session and waits inside the parent's Turn for its result. Java creates the child Session and dispatches its first Turn as an ordinary prompt to the child's holder, which can be the same Harness. If waiting parents counted as busy, parents could fill every slot while their children's prompts waited in Java for one; each parent would then wait until its Turn deadline.

So a Turn does not count while it waits for a child. `HostedWorkspaceToolTurn.awaitChildToolResult` is the single wait used by the live launch, the workflow launch and the recovered wait (`resumeAgentWaitRuns`). It takes an optional `childWait: () => () => void` callback from the tool turn's child-agent options. It calls it on entry, which raises a counter on the Session's `active` Turn, and calls the function it returned in a `finally`, which lowers the counter again. Both places that build a tool turn (`executeHostedTurn` and the takeover continuation) pass that callback. A Turn is in `running` while that counter is 0. The counter lives on `active`, so it also goes away when the Turn ends.

The slot a waiting parent stops using goes to the oldest held prompt, not necessarily to its child. That is enough: the slots are then held only by Turns that are not waiting for a child, and each of them ends by its own deadline, so held prompts keep moving. A child Session is never offered the `agent` or `workflow` tools, and a workflow child runs its agents in process, so a chain is one level deep.

Other waits still count: an approval or a question waiting for a person, a Runtime tool call, a model stream. Each is bounded by its own expiry or the Turn's deadline, so it can delay held prompts but cannot block them forever.

## 5. Changes

| Area                      | Change                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Schema (V1, edited)       | `ma_harness_request.is_turn_start` with its check; new index `idx_ma_harness_request_turn_delivery`                |
| `HarnessRequestStore`     | `Exchange.startsTurn()`; `deliver` with nullable `turnSlots`; `findPendingBoots` ignores Turn starts of full boots |
| `JdbcHarnessRequestStore` | `enqueue` stores the mark; the two-step delivery; the extended pending-boots query                                 |
| `HarnessWorkPoll`         | `Poll.turnSlots` and its validation; delivery passes it; the tick's wake rule                                      |
| Harness profile           | `QWEN_HOSTED_HARNESS_MAX_TURNS`, parsed like the Session limit                                                     |
| Harness Session registry  | `freeTurnSlots(delivering)`; the `active` Turn's child-wait counter                                                |
| Harness work poll         | Tracks `delivering`; sends `turnSlots`; the 250 ms wait while it reports 0                                         |
| `HostedWorkspaceToolTurn` | The `childWait` callback around `awaitChildToolResult`; both constructions pass it                                 |
| Protocol                  | One optional poll field. Reply, request items and features are unchanged                                           |

## 6. Failure and race semantics

| Case                                                                             | Outcome                                                                                                                                                                                       |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A slot frees while a zero-slot poll waits                                        | The poll ends within 250 ms; the next one reports the slot and receives the oldest held prompt.                                                                                               |
| The Harness starts Turns by itself past its limit                                | It reports 0 until enough end. Held prompts wait; cancels and decisions still flow.                                                                                                           |
| A poll ends while its attempt is delivering                                      | As today, `undeliver` returns the items to `PENDING`, Turn starts included, with the deadline their delivery set.                                                                             |
| A prompt is refused locally (`hosted_turn_active`, quiescing, recovery required) | Its Session leaves `delivering` once the refusal is posted, and the slot is free for the next poll.                                                                                           |
| A replayed prompt of an already admitted Turn                                    | It is held like any prompt although it starts nothing. Since A1 and B1 a lost 202 is rare, so this is accepted.                                                                               |
| Draining                                                                         | `turnSlots` is omitted, prompts are delivered and refused at once, as today.                                                                                                                  |
| The Harness restarts                                                             | As today, the takeover expires the old boot's items, held ones included. An undelivered one answers `harness_placement_changed`, and its dispatch waits for the new holder and submits again. |
| Several Java instances                                                           | A Harness has one poll open at a time and it lands on one instance. Each item is delivered by its own compare-and-set, so `turnSlots` bounds what that poll can take.                         |
| Older Java, newer Harness                                                        | `turnSlots` is ignored and prompts are not held. A full Harness polls every 250 ms.                                                                                                           |
| Newer Java, older Harness                                                        | No `turnSlots`: delivery is unchanged.                                                                                                                                                        |

## 7. Compatibility and rollout

- The schema baseline is edited in place, as the module's pre-release policy requires; development catalogs are recreated.
- The protocol change is additive. Both orders of upgrading Java and the Harness work, as §6 lists.
- Nothing changes until an operator sets `QWEN_HOSTED_HARNESS_MAX_TURNS`. The benchmark in §8 should produce a recommended value for the measured Harness size before anyone sets it.

## 8. Validation plan

- Harness unit tests: `freeTurnSlots` counts the union of `running` and `delivering`, leaves out a Turn waiting for a child, and returns `undefined` without a limit and while draining. The poll sends `turnSlots` only then and waits 250 ms while it is 0. A delivered prompt counts until its answer is posted, including a refusal. The child-wait counter goes back to 0 when the wait ends by result, by abort and by error.
- Store tests (H2, and MySQL through `HarnessRequestStoreMySqlIT`): `enqueue` marks only `POST /session/{id}/prompt`. Delivery with `null` keeps the old order. Delivery with 0 hands over items that are not Turn starts even when older Turn starts wait. Delivery with `n` hands over the other items first, then at most `n` Turn starts, oldest first, within the byte budget. `findPendingBoots` ignores Turn starts only for the boots named as full.
- Work poll tests: a `turnSlots` outside 0–100 is refused; a waiter that reported 0 is not woken by a pending Turn start but is woken by a cancel; a held prompt goes out in the next poll that reports a slot.
- Deadlock regression: with `QWEN_HOSTED_HARNESS_MAX_TURNS=1`, a parent Turn that launches a foreground child on the same Harness completes.
- CI: the full Managed Agent tier, including SpotBugs and the Hosted fault and failover gates.
- Benchmark: the #19230 workload, profiler off, at 15/s and 32/s, without a limit and with three limits around the 15/s control's concurrency (about 15 Turns/s × 31 s ≈ 470). Record Harness receive → model receive P95, model first-chunk P95, completions/s, the pending prompt peak in Java, GC share, Turns completed by drain, and how long cancels and action resolutions take to reach the Harness.

Run locally on this change:

- Java on H2: `HarnessRequestStoreTest`, `HarnessWorkPollTest`, `HarnessRequestChannelTest` and `HarnessPlacementStoreTest`, 108 cases, all passed. Checkstyle passed on every production module.
- Java on MySQL 8.4.2 (CI uses 8.4.6): `HarnessRequestStoreMySqlIT`, 22/22, including the new marking, delivery-order and pending-boot cases.
- Harness: the work poll, profile, idle suspension (where the registry's slot tests live) and child-agent tool turn suites, 181 of 182 cases passed. The one failure, `refuses a launch past the spent launch budget, replaying the refusal`, times out at about 17 s against its 15 s limit on this host, and does the same on `main` without this change. `npm run typecheck`, ESLint and Prettier passed.
- Not run locally: SpotBugs, the real-process deadlock regression, and the benchmark. The deadlock case is covered only by unit tests: the foreground wait marks and ends the child wait, and the registry leaves a marked Turn out.

## 9. Acceptance criteria

- With a limit set, prompts delivered by Java never take a Harness past its limit. Turns it starts itself and Turns waiting for a child are the only excess.
- At 32/s with the chosen limit, Harness receive → model receive P95 stays near the 15/s control's (0.51 s), completions/s is no lower than without a limit, every Turn completes by drain, and no held prompt lapses while its dispatcher holds the lease.
- Cancels and action resolutions are delivered in the next poll whatever the number of held prompts.
- A foreground parent and its child on one Harness complete with a limit of 1.
- Without the setting, the poll body and the delivery order are unchanged.

## 10. Risks and open questions

- **D does not make sustained overload fast.** It moves the wait from the Harness's event loop to Java's queue. End-to-end first-content latency still grows without bound while input exceeds capacity. The gain is a responsive Harness and, if saturation costs throughput, higher completions.
- **No default limit.** Whether the chart should expose `harness.maxTurns`, like `harness.maxSessions`, and with which value, is left to the benchmark result.
- **Turns waiting for people hold slots.** If every slot holds a Turn waiting for an approval or a question, the Harness admits no prompt until one ends or expires. Letting those waits lend their slot too would reuse the child-wait mechanism; it is left until a workload shows the need.
- **Held prompts stay with their holder.** A Session's prompt waits for its own Harness's slot even when other Harnesses are idle. Moving busy Sessions is placement work.
- **Up to 250 ms of idle time per freed slot** while a Harness is full.
- **Java's cost per held prompt** is one renewal every 15 s and one lease renewal every 20 s, so it grows with the backlog. The backlog already reached 788 at 32/s before this change.
- **A cancelled Turn's held prompt still runs briefly** once delivered (§4.4). Withdrawing it from the queue on cancellation is the A1 follow-up.
