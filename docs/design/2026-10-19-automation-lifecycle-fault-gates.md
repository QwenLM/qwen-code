# FG11d: retire, disable, close and the cancellation matrix

[English](2026-10-19-automation-lifecycle-fault-gates.md) | [简体中文](2026-10-19-automation-lifecycle-fault-gates.zh-CN.md)

Status: Slice 1 (`retire-at-intent`, `retire-committed-intent`, `disable-span`,
the closed-Session skip cell, and the close-in-flight refusal) and Slice 2 (the
per-run cancel cell, sibling-run isolation, settled-run refusal, idempotent
cancel/fire replay, `skip` overlap refusal, and `queue_one` queued-run
cancellation) are implemented and green on real MySQL; only parked-cancel
non-redelivery stays outside this slice.

Issue: #14446, the FG11 tracker. The `d` row records per-run task
cancellation as implemented by #14526, and states that retire, disable,
close and the round-level cancellation matrix are not discharged by that
merge.

## Why

FG11a already pins lost replies for `retire_schedule` — including the dropped
retire answer and the no-slot-after-retire property — and FG11b pins store
faults around the ledger. This round does not repeat that cell; it covers the
lifecycle questions neither slice answers:

- What happens to a claim that has reached the Harness as `intent` when its
  definition is retired?
- Does a retired or disabled definition ever fire again, including the slot
  that was already due?
- What happens to an automation input that is queued when its Session closes?
- Does a cancel stop only its occurrence, leaving the schedule, future slots,
  siblings and foreground work intact?

`AutomationScannerTest` covers `session_not_active` and `count_limit` on H2,
and `WorkspaceSessionCloseMySqlIT` covers close for Workspace Sessions, but no
packaged lane runs these questions on the real schema with the real scanner.

## Fixture

Both slices live in `HostedAutomationFaultGatesIT`, which already provides the
packaged stack: in-JVM Spring with the scanner on, a real Harness behind
`HostedLifecycleRelay`, real MySQL and a model stub. The relays carry the
faults: `held(...)` parks an operation before the Harness sees it,
`relayed(...)` drops one answer, and the scanner's own scheduler is held while
a case arms.

`disable-span` and `retire-at-intent` run on that stock fixture: parking
`fire_run` in the relay holds the fire between the occurrence commit and the
Harness admission, which is the window this cell needs. `close-*` runs on that
same fixture once the case arms its Workspace lifecycle, which Limits records.

## Slice 1: retire, disable, close

| Cell                      | Setup                                                                                                                             | Expected                                                                                                                                                                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retire-at-intent`        | Retire after the occurrence commits but before the Harness admits `fire_run` (the relay parks the operation)                      | The occurrence settles `skipped` for `definition_retired` with no attempt; no run commits and no model Turn starts, and the claim is never `unknown`.                                                                                                          |
| `retire-committed-intent` | Park revision 2 (`dispatch`) at the store relay after revision 1 (`intent`) commits, SIGKILL and replace the Harness, then retire | Retirement lands on the replacement Harness without dispatching revision 2; the scanner's redrive of the retired schedule's firing occurrence cancels the held intent at revision 2 (`cancelled` / `not_started_proven`) with no wake input and no model Turn. |
| `disable-span`            | Create the definition disabled, let two due slots pass, then enable it                                                            | The disabled span records no `fired` occurrence and no run; the first slot after re-enabling fires once.                                                                                                                                                       |
| `close-queued-input`      | Close a Session that carries a live definition, with the Workspace lifecycle armed (durable broker, 0700 state directory)         | The close completes and the next slot records `skipped` for `session_not_active` with no model Turn. A close attempted while a turn is in flight is refused with `409 turn_active`, so no close ever reaches a queued input.                                   |

## Slice 2: the cancellation matrix

Per-run public `TASK_CANCEL` must stop only the target occurrence. The matrix
asserts:

- the cancelled run reaches `cancelled` from its committed proof, and its
  occurrence settles once;
- the schedule, future slots, sibling runs and foreground work are untouched;
- a queued input cancelled before any attempt settles with no model call —
  **delivered** (`fg11dQueueOneAdmitsASecondFireOnMySql`). Under the
  `queue_one` overlap policy admission admits a second manual fire while the
  first run is active, because `hasOpenTurn` reads only public `ma_turn` rows
  and the automation wake turn is journal-side, and `countRefusal` admits at
  one active run for `queue_one`. The second run commits and its input waits in
  the journal behind the parked turn with no prompt appearing during the dwell.
  A public `TASK_CANCEL` on the queued task commits `cancel.requested` without
  disturbing the active run; once the active turn finishes and settles
  `completed`, the wake pump observes `cancelRequested(turn.turnId)`, settles
  the queued input model-free, and commits the queued run `cancelled` with
  `not_started_proven` and zero model calls while the schedule stays `live`.
  What `fg11dSecondFireIsRefusedWhileTheFirstRunsOnMySql` pins is narrower: under
  the default `skip` policy a second fire at one active run is refused
  `409 automation_run_skipped` with `skipped`/`overlap` and no run behind it —
  the refusal, not the arm;
- a run which completes on its own keeps its outcome — delivered: a cancel
  arriving after settlement is refused with `409 task_action_unavailable`
  (`The task does not accept a cancellation now.`), and the run stays
  `completed` with its occurrence `fired`;
- a cancel retried under the same key reuses its committed operation and changes
  nothing — delivered: the second request answers the cancelled task, the run
  stays `cancelled` and the occurrence settles once;
- a retry under the same key reuses the original operation and run — delivered:
  the second `POST /runs` answers the run it already made, records no second
  occurrence and starts no second Turn. That a parked cancel is never
  redelivered stays open.

- `cancel-stops-only-the-target` is delivered. With the wake turn parked on the
  model, the public task cancel settles the task and the run `cancelled` in
  under a second and the schedule stays `live`; releasing the model immediately
  after the `202` instead lets the turn finish first, which is the ordering the
  cell avoids.

#14526 implemented the per-run cancel; slice 2 pins the round-level matrix
around it.

## Limits

- These cells do not exercise Workspace tools or publication; FG11f owns
  those, and is blocked on the execution-authority gap recorded in its
  design.
- `retire-at-intent` (`fg11dRetireAtIntentSettlesTheClaimOnMySql`) covers
  retirement before Harness admission (the relay parks `fire_run` before the
  Harness sees it, so the occurrence settles `skipped` / `definition_retired`
  with zero attempts and no `automation_run`). `retire-committed-intent`
  (`fg11dRetireCommittedIntentCancelsNeverStartedOnMySql`) covers the separate
  committed-intent branch on the packaged stack: after revision 1 (`admitted` /
  `intent`) commits and the Harness is killed while revision 2 (`dispatch`) is
  parked at the store relay (so no in-memory `unsettledAppend` auto-resumes
  revision 2 on the same process), the replacement Harness commits
  `retireSchedule` and the scanner's redrive through `findFiringSchedules`
  enters `HostedAutomationSession.fire()`'s terminal-schedule branch, settling
  the run directly at revision 2 as `cancelled` / `not_started_proven` with
  zero wake inputs and zero model turns.
- `close-*` needs the Workspace lifecycle, not merely a workspace-backed
  Session. Closing admits through `SessionLifecycleService.admit`, and the
  action store refuses a bound Session whose execution registry facts are
  missing: `ManagedActionStore` answers `409 workspace_unavailable` with
  `Hosted Workspace execution is not available.`, which is neither
  `WorkspaceExecutionStore`'s authority refusal nor `HarnessCoordinator`'s
  workspace-files outage. Four armings make that check pass —
  `durable-local-process`, an owner-private 0700 broker state directory,
  `verified-workspace-recovery-enabled`, and the storage guard's registration,
  which the third makes effective where the guard is not enabled by itself.
  With those the close completes and the next slot records `skipped` for
  `session_not_active`. A close attempted while a turn is in flight is refused
  with `409 turn_active`, so a close never decides the fate of a queued input:
  that queue is decided by the turn, not by the close.
- Under `queue_one`, the queued run stays `running` while the active wake turn
  remains parked on the model because the wake pump only picks the next input
  once the active turn finishes; cancelling the queued task commits
  `cancel.requested` durably without interrupting the active run, and releasing
  the active turn lets the wake pump settle the queued input model-free as
  `cancelled` / `not_started_proven`. `fg11dSecondFireIsRefusedWhileTheFirstRunsOnMySql`
  runs under the default `skip` policy, where `countRefusal` refuses at one
  active run: it pins that refusal, not the open-Turn arm, which `hasOpenTurn`
  never reaches here (`ma_turn` holds only public turns, and this cell's only
  public turn is the warm turn `createSession` completes). Every admission arm
  answers the reason `overlap`, so no assertion on the refusal body can say
  which arm refused.
- A task cancel needs the projection's task id, not the run record id:
  passing `arun_…` answers `task_not_found`, and the id from
  `GET /v1/agents/sessions/{id}/tasks` is accepted. With the wake turn kept
  parked on the model, the cancel wins: the task and the run both settle
  `cancelled` in under a second, and releasing the model afterwards does not
  revive them. Releasing the model immediately after the `202` instead lets the
  turn finish first, and the run settles `completed`. The parked model is
  therefore the hold point this cell needs; the release ordering, not the
  fixture, decides the outcome.
- Lease takeover during a cancel is out of scope, as in FG11c.
- The stream-gap gate (`FG11e`) is untouched.

## Mutation witnesses (remaining FG11d cells)

- **`queue_one` queued-run cancel (`fg11dQueueOneAdmitsASecondFireOnMySql`)**:
  disabling the `session.automations?.cancelRequested(turn.turnId) === true`
  predicate in `packages/serve/src/hosted-harness-session/wake-scheduler.ts`
  causes the wake pump to execute the queued run's model turn after the active
  turn completes; the case fails at `[the queued run settles cancelled]`
  (`expected: "cancelled" but was: "completed"`, measured `20.06 s`) and
  returns green after byte-for-byte restore.
- **`retire-committed-intent` (`fg11dRetireCommittedIntentCancelsNeverStartedOnMySql`)**:
  dropping `isTerminalRunState(schedule.run.state)` from the committed-intent
  replay branch in `packages/serve/src/hosted-automation-session.ts` causes
  the scanner's redrive to dispatch revision 2 and run a model turn on the
  retired schedule; the case fails at `[the held intent settles cancelled]`
  (`expected: "cancelled" but was: "completed"`, measured `33.93 s`) and
  returns green after byte-for-byte restore.

## Budget

On Linux x86_64 with JDK 21 and MySQL 8.0.46, the two remaining FG11d cells
measure `21.63–22.16 s` (`fg11dRetireCommittedIntentCancelsNeverStartedOnMySql`)
and `19.76–23.30 s` (`fg11dQueueOneAdmitsASecondFireOnMySql`, already budgeted
at `13 s` before the cancel-and-settle extension). Adding `49 s` (`2x` the
`24.2 s` incremental cost: `22.2 s` slower sample for the new method plus
`2.0 s` cancel-and-settle allowance in the existing `queue_one` method) moves
`hostedForkHealthySeconds` from `13276 s` to `13325 s`, the `hosted-harness-mysql`
fork timeout from `14176 s` to `14225 s`, the Verify step ceiling from `247 min`
to `248 min`, and the job setup allowance from `23 min` to `22 min` within the
unchanged `360 min` job ceiling (still `9 min` above the `13 min` floor).

## Acceptance

- Each slice green on JDK 21 with a real MySQL 8, selected with
  `-Phosted-automation-gates`.
- Every cell red at the site it names when its guard is removed.
- Budgets in `scripts/tests/hosted-process-ci.test.js` recomposed if the
  class's runtime moves; no new class is added.
- Delivered in both languages with matching structure.
