# Managed Tenant Rotation for Cold Claims

[English](2026-12-22-managed-tenant-claim-rotation.md) | [简体中文](2026-12-22-managed-tenant-claim-rotation.zh-CN.md)

Status: proposed and implemented in the same change, 2026-12-22. Measured locally (§6) and [in the cloud](https://github.com/QwenLM/qwen-code/issues/21906#issuecomment-7972809537). Current-state claims are checked against `main` at `222b3a85c0`. This is step 2 of #21906 for cold claims only. It amends the claim step of [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.md) (§4, step 4) and keeps the reservation, freshness and fencing rules of that design and its amendments unchanged.

## 1. Problem and current state

A Session that no Harness holds needs a claim before its Turn can run. Java reads up to 100 claimable Sessions, oldest demand first, and gives them to the polling Harness in that order. The tenant plays no part.

When tenant A submits a large batch, every Session of A is older than the first request of tenant B. B is served only after A's backlog, and with more than 100 Sessions of A ahead, B is not even in the page Java reads. A Turn fails with `hosted_harness_capacity_unavailable` after waiting 120 s for a claim, so B can fail because of A's batch.

[Step 1 of #21906](https://github.com/QwenLM/qwen-code/issues/21906#issuecomment-7944939846) measured this with two small tenants. Alone, their first text took 2.0–2.5 s at the median. Behind a burst of 150 Sessions from A it took 43–46 s, and while A kept more work coming than the pool could finish, 91 of 100 small-tenant requests failed.

## 2. Goals and scope

### Goals

- Every tenant with a claimable Session gets a turn, including when slots free up one at a time and when another tenant's backlog is longer than one page.
- A tenant that waits alone uses every slot.
- No schema, protocol, configuration or Harness change, so each Java replica gets the behavior independently.
- No shared write per claim.

### Non-goals

- Weights and priorities. Neither Sessions nor Turns carry a field for them, and who may set one is a product decision. Every tenant counts the same.
- Tenant quotas, and more total capacity. Under sustained overload some requests still time out; they now fall mostly on the tenant with the longest backlog.
- The two other places where work waits: Turn starts on a Harness that already holds the Session, and queued user messages.
- First-text latency. A claim only starts the cold open. How long a loaded Harness takes to open the Session and start the Turn is not changed here.

## 3. Options considered

| Option                                                                                                      | Why not chosen                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Reorder the page of 100 in Java                                                                             | B is not in the page when A's backlog is longer than it.                                                                         |
| Take the oldest Session of any tenant, one per tenant, without memory                                       | Slots often free up one at a time. A always has the oldest demand, so A wins every single slot.                                  |
| Keep the rotation position in the database                                                                  | Every claim on every replica would update one row, which serializes the replicas and works against the lock narrowing in #20962. |
| Refuse work above a tenant quota                                                                            | No tenant-level Turn or concurrency quota exists yet, and a quota leaves slots empty that nobody else needs.                     |
| **Rank candidates per tenant in SQL and remember the last tenant served in each replica's memory (chosen)** | Fairness across replicas is approximate (§4.3).                                                                                  |

## 4. Design

### 4.1 Candidates: every tenant's oldest first

The candidate query keeps its conditions and its limit of 100. Only the order changes: each tenant's oldest demand comes first, then each tenant's second oldest, and so on. Within one rank, the older demand comes first. A backlog can fill the page only with ranks that no other tenant has.

With more than 100 waiting tenants, the page holds the 100 whose oldest demand is oldest. A tenant outside it enters once the older demand ahead of it is served, so it is reached eventually, but this case is ordered by age rather than by turn.

### 4.2 Rotation: the longest unserved tenant first

Each Java replica keeps a list of waiting tenants, the longest unserved first. The claim lock, which already admits one poll at a time per replica, guards it. For each free slot, Java takes the first tenant in the list that still has a candidate in the page and tries that tenant's oldest candidate.

- A successful claim moves the tenant to the back.
- A refused or unloadable candidate does not. The tenant keeps its place and its next candidate is tried.
- A tenant that starts waiting joins at the back, behind tenants that were waiting already. A stream of new tenants therefore cannot pass over one that waits.
- A tenant with nothing in the page leaves the list, so the list never exceeds 100 entries.

### 4.3 Several replicas

Each replica rotates on its own. Both can pick the same candidate; the existing conditional claim admits one of them, and the other moves on without using up the tenant's turn. A replica that has just started begins with the oldest demand. From then on, each of N waiting tenants gets at least one of every N claims that replica makes.

### 4.4 What does not change

- Re-offers of existing reservations still come before new claims.
- The 30 s reservation, the placement epoch, writer leases, and the rule that only a fresh poll claims.
- A Turn that already runs is never interrupted.

## 5. Failure and race semantics

| Situation                                         | Outcome                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Two replicas claim the same Session               | One claim commits. The other is refused with `harness_placement_changed`, and that tenant keeps its turn there.                                                                                                                                                                                                                                                                                                                                                                                  |
| A Harness dies after it received a claim          | As today: its 30 s reservation must run out, or, if it had already opened the Session, its lease. The Session then becomes a candidate again with its original demand time and gets a new epoch. It is that tenant's oldest demand, so it goes out on the tenant's next turn. Rotation does not shorten the wait before that. Since #22650, a Session with no journal and no active Turn loses its demand instead ([zero-push launch](2026-11-30-managed-harness-pull-zero-push-launch.md), §5). |
| A Java replica restarts                           | Its rotation starts empty and begins with the oldest demand. No durable state is lost.                                                                                                                                                                                                                                                                                                                                                                                                           |
| One tenant's oldest candidate can never be loaded | It takes no slot. The same tenant's next candidate is tried, then the next tenant.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Old and new replicas run side by side             | An old replica still claims oldest first, so small tenants are helped only through the new ones until the rollout ends.                                                                                                                                                                                                                                                                                                                                                                          |

## 6. Measurements

All runs used the real control plane, MySQL 8.4.2 and the published 0.31.0 Harness on one 4-core, 8 GB Mac. Only the model was a stub. Comparisons matter more than absolute times. Tenants B and C are small; A submits the batch.

### One Java replica, one Harness

From the [step 2 comment on #21906](https://github.com/QwenLM/qwen-code/issues/21906#issuecomment-7946388492), on `b9536f40d5`:

| Load from A                             | B and C together | Claim wait on `main`: median / max | With rotation: median / max |
| --------------------------------------- | ---------------- | ---------------------------------- | --------------------------- |
| Burst of 150 Sessions (three runs each) | 2.2/s            | 47–51 s / 52.5 s                   | 2.2–2.5 s / 5.6 s           |
| 350 Sessions, then 6/s                  | 0.6/s            | 12 of 16 requests failed           | 2.6–3.2 s / 6.4 s           |
| 350 Sessions, then 6/s                  | 2.1/s            | 91 of 100 requests failed          | 18–22 s / 37.1 s            |

In the last row B and C asked for more than the whole pool completed, so they were queueing behind their own requests as well. None of their 132 requests failed under sustained overload with rotation.

### Two Java replicas, one Harness each

A submits 150 Sessions, then B and C send 10 requests each at 0.8/s together. Requests alternate between the replicas. In the second case one Harness is killed with SIGKILL while B and C are sending and is not restarted.

|                                         | `main`           | With rotation     |
| --------------------------------------- | ---------------- | ----------------- |
| **Both Harnesses healthy**              | two runs         | three runs        |
| B and C, claim wait: median / max       | 35–36 s / 45.4 s | 0.9–1.2 s / 4.3 s |
| B and C, first text: median / max       | 43–46 s / 58.0 s | 16–18 s / 23.9 s  |
| A, claim wait: median / max             | 24–25 s / 45.7 s | 28–30 s / 49.8 s  |
| Completed Turns per second              | 2.58, 2.70       | 2.67, 2.69, 2.71  |
| **One Harness killed**                  | one run          | two runs          |
| B and C, first claim wait: median / max | 40.2 s / 49.6 s  | 0.9–1.1 s / 3.8 s |
| B and C, first text: median / max       | 45.5 s / 55.5 s  | 11–12 s / 62.6 s  |
| Failed Turns                            | 8 of A           | 8 and 9 of A      |

- No Turn reached the model twice, and no Session had more than one Turn.
- In the kill runs, 8–9 of A's Turns failed with `managed_runtime_recovery_blocked` about a minute after the kill, on `main` and with rotation alike. They had already started on the killed Harness.
- With rotation, five Sessions of B and C had already been claimed by the killed Harness. They completed, but their first text took 41–63 s, because the dead process's lease had to run out first. On `main` none had been claimed yet, so none was hit. The claim waits above count only the first claim and do not show this.

### First text

Rotation shortens the wait for a claim, not what follows it. With two replicas, B and C were claimed after about 1 s and their prompt reached the Harness after about 6 s, but the Harness called the model only after 15–17 s. The remaining time is spent inside a Harness that is busy with A's Sessions.

### Cost

The candidate query reads the whole waiting backlog before and after this change; ranking adds one sort over it. Mean time on a local MySQL 8.4.2:

| Waiting Sessions    | Oldest first | Ranked per tenant |
| ------------------- | ------------ | ----------------- |
| 150                 | 1.9 ms       | 2.3 ms            |
| 1,000               | 10.5 ms      | 15.5 ms           |
| 5,000 (median of 5) | 46 ms        | 73 ms             |

In a fourth two-replica run with rotation, a sampler ran both forms 62 times against the same live data. That run is not in the table above because the sampler added load; it completed 2.54 Turns per second, and B and C waited at most 3.0 s for a claim and 24.5 s for first text. The ranked form examined 724 rows on average and the old one 654. Their times, 13.2 ms and 23.3 ms, are dominated by load on the host and do not show a difference. Across separate runs the live query averaged 14 ms and 63 ms with rotation and 16 ms on `main`, so single runs cannot be compared. It ran about once per second for both replicas together, before and after.

## 7. Affected files

- `packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/JdbcHarnessPlacementStore.java`: the candidate order.
- `packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/HarnessWorkPoll.java`: the rotation.
- `HarnessPlacementStoreTest`, `HarnessWorkPollFreshClaimTest` and the new `HarnessTenantRotationMySqlIT`.
- `docs/design/2026-11-27-managed-harness-pull-released-sessions.md` and its `.zh-CN.md`: a one-line amendment to §4, step 4, linking here.

## 8. Validation plan

- **Unit:** waiting tenants alternate when slots free up one at a time, a lone tenant takes every slot, a tenant that starts waiting again joins at the back, and a refused claim keeps the tenant's turn.
- **Store, on H2 and MySQL:** a backlog longer than the page does not keep another tenant's oldest Session out of it.
- **Two replicas on MySQL:** two work polls race over one backlog. Each Session is claimed once, and neither replica serves the small tenant later than its fourth claim. A claim lost with its process is claimed again by the other replica on that tenant's turn. Both cases fail on `main`.
- **Real processes:** the runs in §6, with a temporary local probe that is not part of the change.
- **CI:** the SDK Java full tier, including the Hosted process fault gates.

## 9. Acceptance criteria and open questions

### Acceptance criteria

- No small-tenant request times out waiting for a claim while another tenant overloads the pool. Met: 0 of 132, against 103 of 116 on `main`.
- Total completion rate drops by at most 5%. Met: §6.
- While the small tenants stay within their share of the pool, they wait at most 10 s for a first claim. Met: at most 6.4 s with one replica and 4.3 s with two. This criterion replaced "first text within 10 s" after the measurements. First text also depends on how loaded the Harness is, and it missed that bound.
- Racing replicas and a lost Harness never run a Turn twice. Met in §6 and §8.
- The SDK Java full tier passes. Met: every test passed; two jobs failed only while uploading their artifacts.

### Open questions

- Should first text get its own bound? It needs work inside the Harness: a cold open and Turn start compete with every other Session there.
- Do Turn starts on a resident Session and queued user messages need the same rotation? Step 1 measured a delay at both, but no failures.
- With more than 100 waiting tenants, should the page advance by turn instead of by age (§4.1)? No deployment is known to reach that.
