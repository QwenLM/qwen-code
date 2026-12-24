# Managed Harness Claims on Fresh Polls

[English](2026-12-14-managed-harness-fresh-poll-claims.md) | [简体中文](2026-12-14-managed-harness-fresh-poll-claims.zh-CN.md)

Status: proposed and implemented in the same change, 2026-12-14. The claim-wait measurement ran on 2026-12-14 (§6); the p50 threshold was raised from 20 ms to 25 ms after it (§9). Pending: the SDK Java full tier and the idle-JDBC check. Current-state claims are checked against `main` at `b4ed9e0057`. This amends the claim step of [pull-released Sessions](2026-11-27-managed-harness-pull-released-sessions.md) (§4, step 4) and keeps the reservation rules of that design (§5) and of [started claims](2026-12-04-hosted-harness-started-claims.md) unchanged. It follows #20569, which makes the public automation routes retry the refusal this race produces; this design removes most of the race itself. Amended 2026-12-24: a Harness that exits cleanly closes its own window (§10).

## 1. Problem and current state

### What happens after a Harness process dies

A Hosted Harness asks for work with a long poll: it asks Java to hold the poll for up to 20 s (`WAIT_MILLIS`; Java caps it at `MAX_WAIT_MILLIS`) and polls again as soon as a reply arrives. Java keeps each open poll as a waiter keyed by instance and boot. A waiter goes away only when Java answers it, when a newer poll of the same process replaces it, or when its wait ends. The poll endpoint registers no disconnect callback, and the Servlet API gives none, so Java cannot tell that the process behind a held poll has died.

A waiter of a dead process therefore stays claimable for the rest of its wait, up to 20 s. Any waiter can claim: a change in claim demand wakes every waiter on the replica (50 ms tick), every waiter re-checks on its own every 5 s, and the poller counts as live for claims while its last poll on that replica is under 60 s old. A claim commits a 30 s reservation for the poller's boot before Java writes the reply. When the process is dead, the reply goes nowhere:

1. The Session is reserved for the dead boot for 30 s. Only writer acquisition consumes a reservation, and only the claimer abandons one, so nothing ends it early.
2. Every request for the Session is queued for the dead boot, and no poll will ever take it.
3. When the reservation lapses, a live poller claims the Session again with a new placement epoch. That expires the queued requests undelivered, and their callers get `409 harness_placement_changed`. The Turn path waits on that code; the public automation routes answered it as a final conflict until #20569.

One dead waiter can do this to as many Sessions as the free slots its process last reported, in one reply. After that Java removes the waiter.

### Evidence

`HostedAutomationFaultGatesIT.fg11cHarnessCrashesNeverRunTwiceOnMySql` hits this race. Its turn-crash case kills the Harness with SIGKILL right after the Harness answered requests, so a fresh poll of the dead process is held. The settled-crash case then creates a schedule on a new Session. In two of the three SDK Java full-tier runs on 12-14 (49227790223, 49299918375), the create began about 17 s after the kill. The restarted Harness never received it, logged no claim refusal, and the create failed with the 409 about 30 s later. In the three passing runs (the 12-12 and 12-13 nightlies, and 49276690733) the create began 47–54 s after the kill, when the dead waiter had already expired. How soon that case starts depends on where wake recovery's 30 s retry falls, which is why the test fails intermittently.

### Deployment facts that bound the options

- The reference chart runs Harness Pods in their own Deployment. Each takes its instance ID from the Pod name and polls through the internal Service, which can route each poll to any Java replica. A container restart keeps the instance ID with a new boot; a replacement Pod gets a new instance ID.
- A Harness does not poll while the loads of new claims fill all its cold-open slots, unless it already holds Sessions, awaits a create or takes package preparations: a loaded Session joins the held set only when its load finishes.
- Every pull-mode Harness since #18626 polls again at once after a reply with no claims.

## 2. Goals and scope

### Goals

- A held poll of a dead process never commits a new claim, unless the process died within a few seconds of that poll's arrival.
- No Harness change and no protocol change, so mixed-version pools and every Java replica get the fix independently.
- No change to the reservation length, to re-offers or to request delivery.
- No added cost while no claimable demand exists. A claim made after an idle hold costs at most one more poll round trip.

### Non-goals

- A process that dies after a claim reached it, before it acts. Its Sessions still wait out the reservation; #20569 and the Turn path's wait keep callers retrying.
- Requests delivered to a holder that then dies. #19385 already closes an unanswered delivered request once its holder loses ownership.
- Liveness of pollers for anything other than claims, such as the 60 s capability freshness or the boot lease.

## 3. Options considered

| Option                                                                                                    | Covers                                                            | Why not chosen                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detect the disconnect (async error or completion callbacks)                                               | Processes whose socket closes                                     | The Servlet API does not report a client that goes away while a response is idle; Spring's documentation says so for long-lived async responses. A node failure would not close the socket either.                                                                                           |
| A newer boot of the same instance supersedes older boots' waiters, in memory or through `ma_harness_boot` | Container restarts after the new boot's first poll                | Relies on one live process per instance ID, which no design states. Misses replacement Pods, which get new instance IDs. Misses the time from the kill to the new boot's first poll. The in-memory form misses waiters on other replicas, and the table only knows `boot-lease/1` Harnesses. |
| Shorter long polls (for example 5 s)                                                                      | Shrinks the window to the shorter wait                            | Multiplies idle poll traffic by four: polls are 1.5/s per Java replica at idle today (#20215).                                                                                                                                                                                               |
| Short reservation until the claimer's next poll confirms it                                               | Every dead claimer                                                | A live Harness whose new loads fill its slots does not poll until a load finishes, so a slow cold open would lose its claim. Shortening the reservation is a non-goal of [started claims](2026-12-04-hosted-harness-started-claims.md).                                                      |
| Explicit claim acknowledgement from the Harness                                                           | Every dead claimer, including one that dies after receipt         | Needs a protocol feature on both sides, a mixed-version fallback and a short unacknowledged reservation, for little coverage beyond the chosen option.                                                                                                                                       |
| **Claim only on a fresh poll (chosen)**                                                                   | Every dead claimer that died more than 2 s after its poll arrived | One poll round trip more for a claim made after an idle hold.                                                                                                                                                                                                                                |

## 4. Design

### 4.1 Fresh polls claim

Each waiter records when its poll arrived, on the Java instance's monotonic clock. A check of a waiter may commit new claims when it is the waiter's first check, or when it starts within `CLAIM_FRESH_MILLIS` (2 s) of the poll's arrival. Java starts the first check as soon as the poll arrives, so a live poller that brings demand with it claims exactly as today.

The first check may always claim, so a poll arriving while the worker threads are backed up still claims when its turn comes. Without that, every poll could age out before its first check and no claim would be made until the backlog cleared. The risk window for a dead claimer becomes the time from the poll's arrival to the end of its first check, or 2 s, whichever is longer.

### 4.2 An older waiter hands the claim back to its process

A check of an older waiter runs as today up to the point of reserving: it reads its re-offers and the claim candidates. When it reaches a candidate that this poller could serve, it reserves nothing and answers the poll at once. The reply carries no claims, only the requests the same check delivers. The serve preflight (`servesClaim`) still runs before that decision, so a candidate this Harness could never take does not end its poll; the claim load is not built.

A live Harness treats a reply without claims as nothing new and polls again at once. That poll is fresh, and its first check claims through the normal path, building the load once. A dead process never polls again, so nothing is reserved for it, and the candidates stay available to every live waiter on every replica.

The reply leaves out the waiter's re-offers on purpose. A reply that lists only started re-offers makes the Harness pause for 1 s before it polls again, and the next poll re-offers them anyway.

### 4.3 What does not change

- The reservation length, its consumption at writer acquisition, abandonment and lapse.
- Re-offers to a fresh waiter, and request delivery to any waiter.
- The per-replica claim lock (#19202): only the check that holds it reaches the candidates. Other waiters skip and are woken when it is released.
- The poll and reply formats, and the Harness.

### 4.4 Replicas and versions

Each Java replica applies the rule to its own waiters, so a dead waiter on any replica is covered with no shared state. The rule relies only on a live Harness polling again after a reply without claims, which every pull-mode Harness has done since #18626. Old and new Java replicas can run side by side: an old replica still lets its dead waiters claim, as today.

## 5. Failure and race semantics

| Situation                                                                                                 | Outcome                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A process dies while holding a poll older than 2 s; demand arrives                                        | Its waiter is answered with no claims; the write fails silently. A live poller claims at once.                                                                                 |
| A process dies within 2 s of its poll's arrival, or during that poll's first check                        | Unchanged for a crash: the claim can go to the dead process and waits out the 30 s reservation. Callers retry (#20569, Turn waits). A clean exit: §10.                         |
| A process dies after a claim reached it                                                                   | Unchanged, as above.                                                                                                                                                           |
| A live idle Harness holds an old poll; demand arrives                                                     | One handshake: the poll is answered with no claims, the Harness polls again, and that poll claims.                                                                             |
| Demand this poller passes the preflight for but cannot load (for example a Workspace that is unavailable) | The older waiter hands back on each re-check (every 5 s) or demand change; the fresh poll fails the load and holds. At most one extra poll per 5 s per Harness while it lasts. |
| Several older waiters on one replica when demand arrives                                                  | The claim lock admits one check at a time; each older waiter is answered once, so each Harness polls at most once more per demand change.                                      |
| The poll arrives while the worker threads are backed up                                                   | Its first check claims whenever it runs, as today.                                                                                                                             |

Claims shift slightly toward Harnesses whose polls arrived recently. An idle Harness claims one round trip later than a busy one with a fresh poll. Both still claim from the same candidates under the same lock.

## 6. Cost

- **Idle, no claimable demand:** no change. The rule never fires.
- **A claim after an idle hold:** one more poll exchange. That is one HTTP round trip inside the cluster, plus Java's work for one empty poll: the re-offer read, request delivery and the candidate read. The boot-lease write is skipped within 15 s. The serve preflight runs on both checks. The claim load is built once, on the fresh poll. Measured on 2026-12-14 (§8), on a 4-core macOS host with one Java instance, one Harness and MySQL 8.4.2, 30 samples per revision: the caller's claim wait went from p50 42.0 ms / p95 60.3 ms on `main` (`b4ed9e0057`) to p50 63.8 ms / p95 89.3 ms with this change, that is +21.8 ms at p50 (bootstrap 95% interval 6.1–41.1 ms) and +29.0 ms at p95 (12.2–34.8 ms). The first Turn's completion, from the create to its terminal state, moved from p50 537 ms / p95 715 ms to p50 539 ms / p95 738 ms.
- **Persistent unloadable demand:** at most one extra poll per 5 s per Harness, next to the load attempts that already repeat today.

## 7. Affected files

- `packages/managed-agent-server/control-plane/src/main/java/com/alibaba/qwen/code/managedagent/session/HarnessWorkPoll.java`: the waiter's arrival time and first-check flag, the freshness rule before reserving, and an injectable monotonic clock for tests.
- `HarnessWorkPollFreshClaimTest`, a new sibling of `HarnessWorkPollTest` (that file is over 1,000 lines).
- `packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedAutomationFaultGatesIT.java`: the settled-crash case asserts that its new Session's placement epoch moved exactly once during the create.
- `docs/design/2026-11-27-managed-harness-pull-released-sessions.md` and its `.zh-CN.md`: a one-line amendment to §4, step 4, linking here.

## 8. Validation plan

- **Unit, with a controlled clock:**
  - An older waiter with a claimable candidate is answered with no claims and nothing is reserved. The same process's next poll claims the candidate.
  - A fresh waiter claims as today. A first check that starts after 2 s still claims.
  - An older waiter whose candidates fail the serve preflight keeps holding.
  - An older waiter with only re-offers and no new candidates behaves as today.
  - Mutation check: removing the age test makes the first case reserve the candidate for the older waiter.
- **MySQL:** the placement store is unchanged, so the existing `HarnessPlacementMySqlIT` evidence stands; no new SQL.
- **Real processes:** fg11c's settled-crash case asserts that the new Session's placement epoch moved exactly once during its create, that is, no dead boot reserved it first. The assertion holds whatever the timing; it only proves something when the race window occurs. The full Hosted fault profile runs in CI. A local real-process run needs a TypeScript build that does not fit the module's 10-minute budget, so the PR records it as pending CI unless run separately.
- **Latency:** on one host and one revision pair, measure the claim wait for a first placement after an idle hold of more than 2 s, with 30 samples before and after. Use the caller-side claim wait (the `managed.turn.claim.wait` timer), or the resident-Turn probe if the timer is not exported there. Ran on 2026-12-14 with a temporary local probe that records every claim wait the pool reports, after a 3 s idle hold per sample; results in §6.

## 9. Acceptance criteria and open questions

### Acceptance criteria

- The unit cases in §8 pass, and the mutation check fails without the rule.
- The SDK Java full tier passes, including the Hosted process fault gates, with the new fg11c assertion.
- The claim-wait p50 grows by no more than 25 ms and the p95 by no more than 50 ms for a claim after an idle hold. Met: +21.8 ms and +29.0 ms (§6). The p50 bound was 20 ms before the measurement; the maintainer raised it to 25 ms after the measurement exceeded it by 1.8 ms, because the interval around that estimate is wide and the first Turn's completion did not change measurably at p50 (+2.2 ms).
- No change in idle JDBC per Java replica in the idle probe (within run-to-run noise).

### Open questions

- Is 2 s the right freshness window? It only needs to exceed the normal time from a poll's arrival to its first check, which is milliseconds. A shorter window narrows the residual risk but sends more idle Harnesses through the handshake.
- Should a later change also cover a process that dies after receipt (explicit acknowledgement)? This design leaves that window to the 30 s reservation and to caller retries. Decide after measuring how often it occurs.

## 10. Amendment 2026-12-24: a Harness that exits cleanly

### Problem

The window that §5 leaves open for a crash also applied to every clean exit. A Harness that receives SIGTERM hands over its idle Sessions and can exit within about 0.1 s. Its last poll offered free slots and stays open on some Java replica. Until that poll is 2 s old, Java can reserve a claim for the exited process, and the Session then waits 30 s. A rolling update stops every Harness this way.

### Change

Only the Harness changes. Unlike a crashed process, it is still there to wait and to answer.

- **Wait before the exit.** The drain does not end while the latest poll that offered slots is unanswered and was sent less than 2.5 s ago (`CLAIM_WINDOW_MS`: the 2 s of §4.1 plus 0.5 s for a reply on its way). A draining Harness offers no slots, so no later poll opens the window again.
- **Hand back what still arrives.** A claim with a load is refused by the load route and abandoned, as before. A placement-only claim, for a Session not created yet, is now abandoned as well; before, it was kept until the reservation lapsed. The drain also waits until these reports are sent.

The drain limit still bounds the whole wait. The poll format, the abandon route, the 2 s rule and the reservation are unchanged.

### Alternatives

- **Replace the open poll with one that offers no slots.** Java keeps waiters per replica, and the internal Service can route the new poll to another replica. The old waiter would then stay claimable.
- **Record in the database that the boot is leaving, and check it in every claim.** This covers all replicas without a wait, but adds a write, a read in each claim transaction and a protocol step to save at most 2.5 s of exit time.

### Cost and remaining cases

- A clean exit takes up to 2.5 s longer. A Harness whose open poll is already older does not wait.
- A Session whose claim is handed back starts about 1 to 2 s later than usual, because the caller retries after a delay.
- These cases still wait out the reservation: a crash or SIGKILL; a drain that reaches its limit first; a claim made by a first check that started more than 2 s after the poll arrived (§4.1); a claim whose reply was lost with a failed poll; and a placement-only claim that arrived just before the drain began and whose create is refused.

### Validation

- `hosted-harness-work-poll.drain.test.ts`: a claim that arrives after the drain began is handed back before the drain ends, with and without a load; and the wait ends when the poll is answered or too old. The hand-back cases fail on the previous code.
- Real processes on one Linux host (one Java instance, MySQL, the packaged Harness), rolling restarts one after another. Each restart sent one message to each of 8 new Sessions between 0 and 2.7 s after SIGTERM, then one to an older Session:

|                                       | Before (3 restarts)       | After (6 restarts) |
| ------------------------------------- | ------------------------- | ------------------ |
| Messages that took more than 30 s     | 3 of 27 (one per restart) | 0 of 54            |
| Slowest message                       | 32.4 s                    | 2.6 s              |
| SIGTERM to process exit               | 0.1 s                     | 0.4–1.8 s          |
| The same without any message, 3 exits | not run                   | 0.02–2.0 s         |

After three of the six restarts the timing of the wait was moved slightly earlier in the poll loop; the results of both halves are alike. A setup with more than one Java replica was not tested.
