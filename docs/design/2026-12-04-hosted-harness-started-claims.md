# Hosted Harness Work Poll: Keep the Poll Open Over Claims Already Loading

[English](2026-12-04-hosted-harness-started-claims.md) | [简体中文](2026-12-04-hosted-harness-started-claims.zh-CN.md)

Status: implemented, 2026-12-04; the latency measurement in §6 is pending. Tracks item 1 of #19188. Current-state claims are checked against `main` at `3a0d1480f1`. It amends the re-offer rules of [Managed Harness Pull for Released Sessions (P1)](2026-11-27-managed-harness-pull-released-sessions.md) §4.

## 1. Problem and current state

A reservation lasts from the claim until the claimer's load acquires the writer (P1 §5). While it lasts, Java re-offers it in every poll of the claiming process and answers that poll at once, because the claimer may not have seen the claim yet (P1 §4). The Harness therefore pauses for one second after a reply that re-offers only claims whose load it has already started, instead of polling again at once.

The window is short, but the Harness polls straight into it. A load acquires the writer with the first network call of its open (`openManagedSession` opens the journal before it reads anything), so the window lasts about one local dispatch and one `/writers:acquire` round trip. A reply that carries a new claim, however, is followed by an immediate poll. That poll is likely to reach Java before the acquisition commits (inferred from the code; §6 measures it), so Java rebuilds the claim's load, answers with the re-offer, and the Harness pauses for a second.

During the pause the process has no open poll, so a request item queued for any other Session it holds stays `PENDING` until the next poll. Every claim therefore delays cancellations, decisions, messages and Turn submissions for all Sessions held by the claiming Harness by up to one second, against the P3 budgets of 250 ms for cancellation, approval and messages ([P3](2026-11-30-managed-harness-pull-turn-dispatch-signals.md) §7). Claims become more frequent with suspension and with first placement by claim, so the cost grows with the load the pool is meant to absorb.

Two smaller effects come from the same rule:

- The Harness also pauses after a reply that carries requests together with such a re-offer, although P1 §4 pauses only after a reply that carries nothing else.
- After a claim's load fails, Java keeps answering every poll at once with the re-offer until the reservation lapses (30 s), so the Harness polls once per second for that time and Java rebuilds the load on each poll.

## 2. Goals and non-goals

### Goals

- A claim whose load the Harness has started no longer ends that Harness's long poll, so requests for its other Sessions are delivered as soon as they are queued.
- A claim the Harness has not seen, such as one whose reply was lost, still ends the poll at once, as today.
- Either side can be upgraded first, with no feature flag.

### Non-goals

- Shortening the reservation, or building claim loads lazily (#19188 item 2).
- Changing how placement-only claims are offered; P3 already keeps them from ending a poll.

## 3. Design

### Poll request

The poll body gains an optional `startedClaims` list. Each entry names a claim whose load this process has started, by `tenantId`, `sessionId` and `placementEpoch`:

```json
{
  "instanceId": "…",
  "bootId": "…",
  "freeSlots": 2,
  "startedClaims": [{ "tenantId": "…", "sessionId": "…", "placementEpoch": 8 }]
}
```

### Java

- `HarnessWorkPoll.Poll` gains `startedClaims`. A missing list reads as empty. A list longer than `MAX_SLOTS` (100) refuses the poll as invalid, like an out-of-range `freeSlots`.
- When it builds re-offers, a re-offer with a load whose claim is in `startedClaims` is still added to the offers but no longer makes the poll answer at once. Every other re-offer with a load answers at once, as today.
- A listed re-offer therefore leaves with the next reply that goes out for another reason (a request, a new claim, an unlisted re-offer, or the end of the wait), so every claims-carrying reply still lists each live reservation of the process (P1 §4).

### Harness

- The Harness already keeps the claims of the last claims-carrying reply it acted on (`offered`). With a free slot, it starts the load of every claim in such a reply that it had not seen, so the entries of `offered` that carry a load are the claims whose load it has started. A lapsed one stays until the next claims-carrying reply, and Java ignores it, having no reservation to match. It keeps their identity alongside their key and sends them as `startedClaims`.
- It pauses only after a reply that carries no request, no new claim, and at least one re-offer with a load, which is the rule P1 §4 states. A placement-only claim counts as new the first time it is seen with a free slot, because its create can arrive only through the next poll.

### Why each case stays correct

| Case                                             | Today                                                       | With this design                                                                        |
| ------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| New claim, load running, writer not yet acquired | Java answers the next poll at once; the Harness pauses 1 s  | The next poll stays open until a request, a new claim or the end of the wait            |
| Load failed, reservation still live              | Java answers each poll at once until the reservation lapses | The poll stays open; the reservation lapses as today and the failed load is not retried |
| Reply carrying the claim was lost                | The next poll re-offers it at once; the Harness loads it    | Unchanged: the Harness never saw it, so it does not list it                             |
| Re-offer seen without a free slot                | Java answers at once; the Harness pauses 1 s                | Unchanged: the Harness started no load, so it does not list it                          |
| Writer acquired                                  | Not re-offered                                              | Unchanged                                                                               |

## 4. Compatibility

| Java | Harness | Behavior                                                                                                                                                                                                                                                                 |
| ---- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Old  | New     | Java ignores the unknown field: its JSON mappers are built with Spring's `Jackson2ObjectMapperBuilder`, which does not fail on unknown properties. It answers at once and the Harness pauses as today, after at most one extra poll when the reply also carried requests |
| New  | Old     | No list: every re-offer answers at once, as today                                                                                                                                                                                                                        |
| New  | New     | Started claims keep the poll open                                                                                                                                                                                                                                        |

No feature string or flag is needed.

## 5. Risks

- A Harness that lists a claim it has not started would delay its own re-offer until the next reply that goes out for another reason. It affects only that Harness's own claims, which already rely on its correct reporting of `freeSlots`.
- A claim whose load runs for a long time without acquiring the writer stays listed until the reservation lapses. That is the same outcome as today, without the once-per-second polls.

## 6. Validation plan

- TypeScript (`hosted-harness-work-poll.test.ts`): the poll after a new claim lists it in `startedClaims`; a reply carrying requests and a started re-offer is followed by an immediate poll; the existing pacing test still holds for a control plane that answers re-offers at once.
- Java (`HarnessWorkPollTest`): a listed re-offer keeps the poll waiting and leaves with the request that ends it; an unlisted re-offer still answers at once; a list longer than `MAX_SLOTS` is refused.
- Latency: on the P3.0 fixture, measure the delivery time of a cancellation for a held Session issued right after another Session is claimed by the same Harness, before and after the change.

## 7. Acceptance criteria

- With both sides upgraded, a claim no longer causes a one-second gap in request delivery for the claiming Harness.
- A lost claim reply is still recovered at once, and a failed load is still never retried.
- Each mixed-version combination behaves as §4 states.
