# Hosted Harness Work Poll: One Claimer per Java Instance and Bounded Lifecycle Guards

[English](2026-12-04-hosted-harness-claim-admission.md) | [简体中文](2026-12-04-hosted-harness-claim-admission.zh-CN.md)

Status: implemented, 2026-12-04. Tracks items 2 and 3 of #19188. Current-state claims are checked against `main` at `4e48cc22f7`. It amends the claim step of [Managed Harness Pull for Released Sessions (P1)](2026-11-27-managed-harness-pull-released-sessions.md) §4.

## 1. Problem and current state

`HarnessWorkPoll` serves every open poll of a Java instance from four worker threads. They run each poll's check (re-offers, new claims and request delivery, in that order) and the 50 ms wake tick.

1. **Every poll with free slots claims the same candidates at once.** A change in claim demand wakes every open poll, since any of them may claim. Each reads the candidates oldest demand first, so all of them start from the same Session. For each candidate a poll builds the full claim load (several store reads) before its claim transaction takes the Session's row lock. One poll wins. The others have built a load for nothing, wait on the row lock, and are refused, and then they move on to the next candidate, where the same race repeats. With N polls that is about N times the work for each new demand, and up to N of the four threads busy with it.
2. **A lifecycle claim can hold a worker thread for the database's full lock timeout.** A claim of a Session pending close, archive or delete takes the tenant's `runtime_placement` and `output_publication` guards with no time bound, so it waits up to `innodb_lock_wait_timeout` (50 s by default) while another transaction holds either one, for example a Workspace migration. Because of item 1, every poll with free slots tries the same lifecycle candidate, so a single held guard can occupy all four threads. While it does, no poll on that Java instance runs its check: polls still end at their deadline, but empty, and request items for every Harness wait.

Ordinary per-turn paths already take these guards with a bounded wait (`JournalFencing.GUARD_ACQUIRE_TIMEOUT_SECONDS`, 5 s) and name a timeout `tenant_guard_contended` (#13800).

## 2. Goals and non-goals

### Goals

- On one Java instance, a claim candidate is evaluated and loaded by one poll at a time.
- A poll's re-offers and requests are never delayed by another poll's claiming.
- A held tenant guard costs a lifecycle claim at most the same bounded wait as other hot paths, after which the poll skips the candidate.

### Non-goals

- Coordinating claims across Java instances. Each instance still races at the row lock; the number of server replicas is small.
- Building claim loads after the claim transaction. A claim expires the request items of the previous epoch, so claiming a Session whose load then cannot be built has side effects that the preflight avoids.
- Changing the poll protocol, the reply, or the order in which one poll walks its candidates.

## 3. Design

### One claimer per Java instance

- New claims are admitted under a per-instance lock. A poll that reaches the claim step takes it without waiting. If another poll holds it, this poll sets a skipped flag, tries once more, and then answers with only its re-offers and requests.
- The poll that held the lock clears the flag after releasing the lock, and if it was set, wakes every open poll, as a demand change does. A skipped poll is therefore checked again as soon as the claimer ends, and reads the candidates that remain, rather than waiting for its own five-second recheck.
- The second attempt to take the lock covers a claimer that ended between the skipped poll's first attempt and its flag. If the second attempt succeeds, the poll claims itself.

### Bounded lifecycle guards

- `claimForLifecycle` takes both tenant guards with the bounded acquisition that other hot paths use (5 s per statement) and names a timeout or lock failure `tenant_guard_contended` (503).
- The work poll adds `tenant_guard_contended` to the refusals that skip a candidate. The next poll or recheck tries it again; its demand stays recorded.
- The guard order is unchanged, so no new lock cycle is introduced.

## 4. Consequences

| Case                                                | Before                                              | After                                                                                     |
| --------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| A new demand while N polls have free slots          | N polls build its load and race for the row lock    | One poll builds and claims it; the others skip, then see it reserved                      |
| A poll arrives while another poll claims            | It claims in parallel, contending for the same rows | It skips claims for this check, delivers its requests, and is woken when the claimer ends |
| A tenant guard is held during a lifecycle claim     | Up to 50 s per poll, on up to all four threads      | The bounded wait (5 s per statement) on the one claiming thread; the candidate is skipped |
| A poll whose candidates another poll does not serve | Claimed in parallel                                 | Claimed right after the current claimer ends                                              |

Within one instance the first poll to reach the claim step now claims up to its free slots, so a small burst may go to one Harness rather than being spread by the race. Each Harness still bounds its claims by its free slots and resident limit.

## 5. Validation plan

- Java (`HarnessWorkPollTest`): while one poll is blocked inside a claim, a second poll from another process does not claim, is not answered, and claims the remaining candidate within two seconds of the first ending, well before its own recheck. A lifecycle candidate refused with `tenant_guard_contended` is skipped and the next one is claimed. The saturated-pool deadline case now saturates the pool with blocked re-offer reads, since claims can no longer occupy more than one thread.
- MySQL (`HarnessPlacementMySqlIT`): with either tenant guard held by another transaction, `claimForLifecycle` fails with `tenant_guard_contended` well within 20 s, and succeeds once the guard is released. H2 does not bound a lock wait by the statement timeout, so this case runs only on MySQL.

## 6. Acceptance criteria

- On one Java instance, no two polls run the claim step at the same time, and a skipped poll is checked again when the claimer ends.
- A held tenant guard delays a lifecycle claim by at most the bounded wait and never blocks request delivery for other polls.
- Re-offers, requests and the poll protocol are unchanged.
