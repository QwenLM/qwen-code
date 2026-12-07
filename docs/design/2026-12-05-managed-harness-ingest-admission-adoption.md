# Managed Harness Ingest Admission Adoption

[English](2026-12-05-managed-harness-ingest-admission-adoption.md) | [简体中文](2026-12-05-managed-harness-ingest-admission-adoption.zh-CN.md)

Status: implemented in #19233, 2026-12-05. The current-state claims in §1 describe `main` at `8214ddb9b3`, before this change. §8 records which checks have run and which are still pending. This is item B1 of #19232, the follow-up to the measurement in #19230. It builds on [event ingest](2026-11-27-managed-harness-event-ingest.md) and [pull Turn dispatch](2026-11-30-managed-harness-pull-turn-dispatch-signals.md).

## 1. Problem and current state

For a Turn delivered by event ingest, the Harness's 202 to the prompt submission is the only thing that records the admission in Java. If that reply is lost, a Turn the Harness has already settled stays `ACCEPTED`. In the #19230 run, 1,225 Turns ended this way.

### Admission today

The following describes a fresh ingest submission. In pull mode every Java-to-Harness call is an exchange queued in `ma_harness_request` and delivered by the holder's work poll.

1. The dispatcher claims the Turn and binds the Session to the holder's boot (`bindHarness`). It then marks the submission attempted (`markSubmissionAttempted`) and submits the prompt with `eventDelivery: { "mode": "ingest", "turnId": ... }`.
2. The Harness commits `input.accepted`. It answers 202 `{ promptId, lastEventId, eventEpoch }`, starts a pusher at `lastEventId`, and runs the Turn detached (`hosted-harness-session/turn.ts`, the 202 at L1787).
3. When the 202 arrives, `recordAdmissionHandOff` runs. In one transaction, `recordAdmission` sets the Turn `RUNNING` and records `harness_event_epoch` and `harness_last_event_id`. It also resets the failure counters, copies the epoch and cursor to the Session, appends `turn.started` and settles the Turn's pending commands. The same transaction then sets `dispatch_owner = 'harness:' + bootId` with a fresh lease.
4. The pusher posts `events:ingest`, and Java records the events. The terminal event settles the Turn.

### When the 202 is late

- **The exchange times out.** Its timeout defaults to 30 s, is measured from when it is queued, and is clamped by the Turn's dispatch deadline (`HarnessRequestChannel`, L173–L196). On timeout Java closes the item as `EXPIRED`, and the SDK throws `MutationOutcomeUnknownException`.
- **The dispatcher gives up.** `transientFailure` charges a post-admission failure and calls `scheduleTurnRetry`. That clears `dispatch_owner` and sets `retry_after` by backoff (1 s, growing to 1 min).
- **The 202 is refused.** It reaches the reply route after the deadline and gets 409 `harness_request_not_open` (`HarnessWorkPoll.reply`). The Harness only logs this (`hosted-harness-work-poll.ts`, L382–L411). The Turn still runs to the end and settles in the journal.
- **The pusher gives up.** Every push is refused with `managed_event_ingest_not_ready`, because `harness_event_epoch` is still null (`HarnessEventIngest.requireOwned`, L133–L136). The pusher retries every 250 ms for 60 s and then stops (`event-ingest.ts`, L96–L111).
- **Only a re-dispatch can recover the Turn.** After `retry_after`, a dispatcher claims the Turn again and resubmits. The Harness replays the 202, either from its in-memory admissions (up to 128) or from the journal, and starts a replacement pusher. That round trip goes through the same queue under the same 30 s deadline, so it can fail the same way.
- **The Turn can end FAILED although it succeeded.** After `max-post-admission-retries` (10) charged failures, the Turn fails with `hosted_harness_unavailable_after_admission`, even though the Harness completed it.

Once the Harness is past capacity, losing these replies feeds back on itself: every lost reply costs another round trip through the saturated queue. The failing pushers add load of their own.

## 2. Goals and scope

### Goals

- A Turn whose 202 was lost, but whose Harness keeps pushing, gets its admission recorded from those pushes. It then settles exactly once, with the public events the stream or ingest path would have produced.
- Recovery needs no further round trip through the request queue.
- Every push that today is refused as not ready for any other reason gets the same refusal.

### Non-goals

- Changing the exchange deadline (#19232 A1), Harness reply handling, or the pusher's retry policy (#19232 A2).
- Adopting `CANCELLING` Turns, Turns admitted through recovery or continuation, or Turns parked under a recovery code. Those keep their current lanes.
- Reconciling Turns that already failed after exhausting their retry budget.
- Any change to the Harness, the protocol, the schema or configuration.

## 3. Design decisions

| Decision  | Choice                                                                                                          | Rationale                                                                                                                                                                              |
| --------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where     | The `not_ready` branch of `HarnessEventIngest.requireOwned`, only when the Turn's `harness_event_epoch` is null | That is exactly the refusal that strands these Turns. Every other branch is unchanged.                                                                                                 |
| Evidence  | The push itself: a live Session writer pushing for this `turnId` and `promptId`, with no end marker             | With no recorded epoch, a pusher exists only because the Harness answered 202 with `eventDelivery` for this Turn (§4).                                                                 |
| Watermark | Record the push's `eventEpoch` and `afterSequence` as the admission                                             | The pusher starts at the 202's `lastEventId` and advances only on an acknowledged push, so these equal what the lost reply carried.                                                    |
| Ownership | Adopt only when no dispatcher holds a live lease                                                                | A dispatcher that holds the lease may still receive the 202 or be resubmitting, so it keeps priority. Adoption and `claimTurn` are row-level CAS writes on the same Turn, so one wins. |
| Writes    | Take the lease for `harness:` + writer, then run the existing `recordAdmission`, in one transaction             | Reuses the exact admission writes (status, cursors, counters, Session epoch, `turn.started`), and the result is identical to `recordAdmissionHandOff`.                                 |
| Gating    | None                                                                                                            | Adoption replaces only a refusal whose outcome today is a stuck Turn. Old instances keep refusing, so a rolling deploy is safe. Rollback means rolling back the binary.                |

## 4. Adoption rule

### Why the push is sufficient evidence

The Harness starts a pusher for `(promptId, turnId)` in three places:

- the fresh admission, after committing `input.accepted`;
- a replayed admission, served from `session.admissions` or the journal;
- `POST /session/:id/events/push`, which the dispatcher calls in `handOffToHolder` only after `recordStreamHandOff` has matched the Turn's recorded `harness_event_epoch`.

The third kind therefore exists only for a Turn whose epoch is already recorded, and precondition 2 excludes it. The first two start the pusher at the `lastEventId` that their 202 carries and under that 202's `eventEpoch` (`turn.ts`, `pushEvents`). A replay answers with the original admission's watermark, and a new pusher for the same prompt stops the old one (`event-ingest.ts`, L212). The pusher sets `cursor` from its `afterSequence` and changes it only on an acknowledged push or a `cursor_mismatch` reply (`event-ingest.ts`, L46, L81, L93). Java never sends a `cursor_mismatch` before the admission is recorded. So until Java has acknowledged a push, every push carries exactly the watermark of the 202 that started its pusher.

That last step depends on two invariants of the ingest route. The implementation states them next to the code that keeps them:

- `requireOwned`, with its epoch refusal, runs before the cursor check in `HarnessEventIngest.ingest`.
- No reply that Java sends before an admission is recorded carries a `cursor`.

The 202 and the push come from the same boot, under two credentials. The 202 is authenticated by the holder's poll token. The push is authenticated by the Session's writer token, which belongs to the holder's boot: the Session writer id is the boot id, which the Harness enforces at Session open (`session-open.ts`, L730) and Java enforces on ownership release (`JournalWriterLifecycle`, L519). So `'harness:' + writerId` is the owner string that `recordAdmissionHandOff` writes, and adoption trusts the Harness no more than accepting its 202 does.

### Preconditions

Adoption is tried only inside today's epoch-mismatch refusal, so the checks ahead of it still apply. An unknown or inactive Turn, or a prompt mismatch, is answered `not_owner` before adoption is reached, as today.

The push must also carry no `end` marker. `authenticateEventIngest` accepts an `end: parked` push from the sealed incarnation rather than a live writer, and an `end: recovery_blocked` push reports that the Harness can no longer run the Turn. Neither is evidence of a running admission. An action park still flushes the Turn's events with plain pushes before it seals the writer, and those can adopt.

Under the Session row lock and then the Turn row lock (the order every writer already uses), all of the following must then hold:

1. The Turn's `prompt_id` equals `promptId`, and its `status` is `ACCEPTED`.
2. `is_submission_attempted` is true, and `harness_event_epoch` is null.
3. `error_code` is not `WORKFLOW_RECOVERY_BLOCKED`, `RUNTIME_RECOVERY_BLOCKED` or `HARNESS_RECOVERY_BLOCKED`.
4. The Session's `harness_boot_id` equals `writerId`. `bindHarness` set it before the submission, so the Turn was submitted to this boot.
5. `dispatch_owner` is null, or `dispatch_lease_until` has passed by database time.

If the push carries an `end` marker or any of these fails, the reply is `managed_event_ingest_not_ready`, as today.

### Writes, in one transaction

1. `UPDATE ma_turn SET dispatch_owner = 'harness:' + writerId, dispatch_lease_until = NOW + lease`, guarded by the predicates above. The Session row is already locked, so the transaction keeps the Session-then-Turn order.
2. `recordAdmission(..., owner = 'harness:' + writerId, eventEpoch, afterSequence)`. This sets `RUNNING`, records the epoch and cursor, resets `consecutive_failures` and `budget_exempt_failures`, updates the Session's epoch and cursor, appends `turn.started` if it is absent, and settles the Turn's pending commands.
3. Log at INFO: tenant, Session, Turn and writer.

`requireOwned` then re-reads the Turn, and the request continues through today's handling. The cursor check passes, because `afterSequence` equals the recorded cursor. The batch is recorded, and a terminal event in it settles the Turn.

`retry_after` is left untouched, as `recordAdmissionHandOff` leaves it. While the Harness renews the lease the sweep does not select the Turn; after a lapse, today's recovery applies.

## 5. Changes

Control plane only:

- `contracts/.../session/TurnExecutionStore.java`: `adoptIngestAdmission(tenantId, sessionId, turnId, promptId, writerId, eventEpoch, lastEventId, leaseDuration)`, which returns whether the admission was adopted.
- `persistence/.../ManagedAgentStore.java`: a `@Transactional` delegate. To stay within the class's size ratchet, its two Session worktree read delegates move to `ManagedAgentReadEntries`.
- `persistence/.../AgentTurnHandOff.java`: the rule in §4, which reuses `AgentTurnExecution.recordAdmission`.
- `control-plane/.../session/HarnessEventIngest.java`: in `requireOwned`, when the Turn's epoch is null, try adoption, re-read the Turn on success, and otherwise answer `not_ready`.

Not changed: the Harness, the ingest request and reply, the dispatcher, the sweeps and the schema.

## 6. Failure and race semantics

| Window                                                | Outcome                                                                                                                                                                                |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A push arrives while the dispatcher waits for the 202 | The lease is live, so the push gets `not_ready`, as today. Once the dispatcher records the hand-off or gives up and clears its lease, a later push succeeds or is adopted.             |
| The dispatcher gives up, then a push arrives          | The push is adopted. A later `claimTurn` finds a live Harness lease and claims nothing.                                                                                                |
| A re-dispatch claims before any push                  | Pushes get `not_ready` while it holds the lease. Its resubmission yields a replayed 202 and a replacement pusher, followed by a normal hand-off or, if that 202 is late too, adoption. |
| Adoption and `claimTurn` race                         | Both are CAS writes on the Turn row, and exactly one succeeds.                                                                                                                         |
| A dispatcher's lease lapses while it is still running | Adoption may take the Turn. The dispatcher's next owner-guarded write fails with "lease was lost", as on any lease loss today.                                                         |
| The Turn becomes `CANCELLING` first                   | Not adopted. Today's cancellation lanes, which require journal proof, apply.                                                                                                           |
| A stale Harness after takeover                        | The writer fence in `authenticateEventIngest` refuses it before adoption is tried.                                                                                                     |
| A push with an `end` marker reaches the branch        | Not adopted: `not_ready`, as today. Recovery relies on a resubmission's replayed 202, as today.                                                                                        |
| The pusher stops after 60 s of `not_ready`            | That pusher is not adopted. Recovery then relies on a resubmission's replayed 202, as today.                                                                                           |
| The Turn already failed on its retry budget           | Not active, so `not_owner`, as today.                                                                                                                                                  |

## 7. Compatibility and rollout

- **Mixed control-plane versions.** An old instance answers `not_ready` and a new one adopts. The Harness retries across instances, so a rolling deploy needs no ordering.
- **Rollback.** Turns already adopted are ordinary Harness-owned Turns, with the same row shape as after `recordAdmissionHandOff`.
- **Harness versions.** Every Harness with `event-ingest/1` already behaves as §4 requires.
- **Stream delivery.** A Turn submitted without `eventDelivery` has no pusher until the dispatcher hands it to a holder through `events/push`, which happens only after its epoch is recorded. Such Turns never reach adoption.

## 8. Validation

At #19233, the H2 suites below and `HarnessEventIngestMySqlIT` on MySQL 8.4.2 pass locally. `AgentLockContractMySqlIT` and the full profiles run in CI. The real-process run and the benchmark have not been run yet.

- **H2 unit tests** (`HarnessEventIngestTest`):
  - The happy path: one adoption, then status `RUNNING`, the recorded epoch and cursor, a Harness owner, one `turn.started`, the batch recorded, and a terminal event settling the Turn once.
  - One refusal test per numbered precondition in §4 that the upstream `not_owner` checks do not already cover, and one for a push with an `end` marker. Each is answered `not_ready` with no write. A prompt mismatch and an inactive Turn keep today's `not_owner` tests.
  - A Turn with a recorded epoch is unchanged.
- **Coordinator interplay** (`HarnessEventIngestTest`, with the real store and `HarnessCoordinator`):
  - An expired submission followed by a push leads to adoption, and the next sweep claims nothing.
  - A re-dispatch that claims first gets the normal hand-off after the replayed 202.
- **MySQL 8.4** (`HarnessEventIngestMySqlIT`, which runs every case above):
  - Concurrent adoption and `claimTurn` have one winner and no deadlock.
- **Lock order** (`AgentLockContractTest`, and `AgentLockContractMySqlIT` on MySQL): whether or not it adopts, the adoption transaction takes the Session row before the Turn row, in one transaction.
- **Real process**, with one pull Harness and Java on MySQL. Run Java with `qwen.managed-agent.dispatch.retry-initial-delay` at 1 min. With the default 1 s backoff, a re-dispatch claims the Turn about 1 s after the exchange deadline and queues a second submission before `SIGCONT`, so the test would exercise the re-dispatch lane instead of adoption.
  1. While the Harness's work poll is open and idle, send `SIGSTOP` to the Harness, then submit a prompt. Java delivers the request into the open poll and marks its row `DELIVERED`, but the stopped Harness cannot answer.
  2. Wait until the exchange deadline has passed. Keep the stop shorter than the 60 s writer lease, which bounds how long the stopped Harness stays the Session's live writer.
  3. Send `SIGCONT`. The Harness now reads the poll reply and runs the prompt.
  4. Expect the late 202 to be refused, the adoption log line for this Turn, a single `turn.completed`, a `COMPLETED` Turn and no second submission.
- **Benchmark:** rerun the #19230 workload. Count Turns settled in the journal but `ACCEPTED` at the drain cutoff, and compare the Java-confirmed rate with the journal rate.

## 9. Acceptance criteria

- A Turn whose 202 is refused as late, while its pusher still runs, settles exactly once. Its public events match the journal, it has one `turn.started` and one terminal event, and it is not submitted a second time.
- A push that carries an `end` marker or fails any precondition gets today's refusal with no write, and Turns with a recorded admission behave as today.
- A Turn never has both a dispatcher and a Harness owner, and the adoption-versus-claim race has one winner.
- In the #19230 workload, no Turn that settled successfully in the journal while its pusher ran remains `ACCEPTED` at the drain cutoff.
- No Harness, protocol, schema or configuration change is introduced.

## 10. Risks and open questions

1. **Pusher give-up window.** A re-dispatch that holds the lease for more than 60 s while the queue is saturated outlives the pusher, and recovery then waits for its resubmission. #19232 A1 shortens that hold. A2 could keep the pusher alive while its Turn is not yet admitted; that is left to A2.
2. **Exhausted budgets.** Turns failed with `hosted_harness_unavailable_after_admission` before any push was adopted stay failed. Adoption resets the counter at the first adopted push, so this becomes rarer but remains possible.
3. **Cancelled Turns.** A `CANCELLING` Turn whose 202 was lost is not adopted. Whether the cancellation lanes should also adopt the watermark is out of scope.
4. **Observability.** This design adds only an INFO log line. Whether to add a counter next to `HarnessClaimDemandGauges` for the benchmark is open.
