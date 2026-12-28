# Handing Over a Running Turn Between Two Steps

[English](2026-12-25-hosted-step-handover.md) | [简体中文](2026-12-25-hosted-step-handover.zh-CN.md)

Status: implemented, 2026-12-25: Turns between two steps in [#22428](https://github.com/QwenLM/qwen-code/pull/22428), Turns that wait for the user (section 3.8) on the current branch. Baseline: `main` at `0822ae4e22`; section 1 describes it. Extends [2026-12-24-hosted-drain-hook-mcp-handover](2026-12-24-hosted-drain-hook-mcp-handover.md), which covers idle Sessions, and reuses the teardown of [2026-11-16-managed-stateless-harness](2026-11-16-managed-stateless-harness.md).

## 1. Problem and current state

When a Harness receives SIGTERM it stops taking work, hands its idle Sessions to other Harnesses and waits for its running Turns until the drain limit (`QWEN_HOSTED_HARNESS_DRAIN_TIMEOUT_MS`, 45 s by default). At the limit the process exits.

- **A Turn that outlasts the limit is cut off.** A Turn is a series of steps: one model request and the tools it asks for. A step is short, but a Turn can have dozens of them and run for many minutes. Raising the limit helps only the Turns that end within it, and makes every release that much slower.
- **A cut-off Turn is recovered like a crash.** The next Harness has to wait for the old leases, and it cannot take over a Turn whose model request or Shell command was in flight in every case.
- **Two kinds of idle Session also hold the drain to its limit.** A Session that has run a Shell keeps its output publisher (`session.shell.publisher`), which `releaseIdleOwner` counts as held work. A Session with MCP on a public Shell profile is refused by a rule of its own. Measured on `main` at `4e03a329d6` with a 20 s limit: all Turns had ended about 7 s after SIGTERM, and the process still exited only after 20.0 s.

Between two steps nothing is in flight. The tool results are saved, the PostToolUse Hooks have run and the next model request has not started. The recovery of an interrupted Turn already continues from exactly this point (phase `results_ready`). What is missing is that a draining Harness stops there on purpose.

## 2. Goals and scope

Goals:

- A draining Harness gives a running Turn to another Harness after the Turn's current step. No tool, Hook or model request runs twice and no published text is lost.
- The next Harness starts at once, without waiting for a lease to lapse.
- An idle Session that ran a Shell, with or without MCP, no longer holds the drain.
- A Turn that waits for the user no longer holds the drain, where the deployment allows parking.

Out of scope:

- A waiting Turn that approval parking refuses, and turning parking on by default ([#20037](https://github.com/QwenLM/qwen-code/issues/20037)).
- A step that itself takes longer than the drain limit, for example one long Shell command. The limit still has to cover the longest step.
- A Turn with a live background Shell, Monitor or child Agent, a Turn of a child Session, a Turn started by a wake, and a Session with another unsettled input. They stay until they finish.
- Recovery after a crash.

## 3. Design

### 3.1 The step boundary

The model loop calls `stepBoundary` when it holds saved tool results and is about to send the next model request. While the Harness accepts work the call returns at once. On a draining Harness it offers the Turn for a hand-over and waits for the answer:

- **Refused**: the Turn goes on here and is asked again after its next step.
- **Accepted**: the call never returns, so this Harness cannot touch the Turn again. The approval parking freezes a waiting Turn in the same way.

A Turn that another Harness took over runs through the `managed-runtime/continue` route. It calls the same boundary, so a Turn can be handed over again in the next release.

### 3.2 When a Turn may be handed over

All of these must hold, and they are checked again right before the point of no return:

- The Turn is the only unsettled input of the Session. It was not started by a wake and does not belong to a child Session.
- The saved checkpoint is `results_ready` and every tool item in it is settled.
- The Harness pushes the Turn's events itself, because the control plane learns of the hand-over from the pushed end marker.
- The control plane advertises `stepHandOver` (section 3.5).
- The Turn has not been cancelled.
- The Session passes the live-work check of idle suspension: no background work, no pending Hook or MCP operation, no unsettled child, no lifecycle operation.

### 3.3 The hand-over

The Session goes through the teardown of idle suspension with its existing order, retries and gate: close the Hook, MCP and publisher owners, release the Runtime lease, quiesce, seal the journal, release the placement. Two things differ:

- The seal carries no `parkedTurn`, because the Turn waits for a dispatch and not for an answer.
- After the seal the Harness pushes its last events with the end marker `handed_over`.

On `handed_over` the control plane releases the dispatch lease of the Turn in one transaction. The Turn stays `RUNNING` without an owner, so the next dispatch scan (1 s) gives it to another Harness, which loads the Session and continues from the saved tool results.

The same transaction appends a `stream.reconciled` event for the Harness that left. When a Harness is lost, the control plane blanks the text it had published for the unfinished Turn, because the end of that text is uncertain. After a hand-over it is complete, and the event is the existing mark that no retraction is due.

### 3.4 Idle Sessions with a Shell

- The publishers stop counting as held work. They count as owners, and `releaseIdleOwner` closes them after the Hook and MCP owners and before it asks the Store to quiesce. Background Shells, Monitors and held Runtimes still keep the Session, each through its own term.
- The rule against MCP on a public Shell profile is removed from the check that idle suspension and the drain share. Closing such a Session through the API still needs a lifecycle operation. Releasing it does not end it: `suspend()` leaves the MCP owner ready to be acquired again, as it does for every other profile. Idle suspension therefore applies to these Sessions too.
- After a takeover, a Session with MCP holds a Runtime lease that belongs to its MCP owner. It is settled by closing that owner, so it does not count as held work either.

### 3.5 Version negotiation

An older control plane rejects the end marker `handed_over`. The writer grant therefore has a new capability, `stepHandOver`, advertised together with `wakeDispatch`. Without it a draining Harness keeps its running Turns, as today. Either side can be deployed or rolled back first; the hand-over starts once both are updated.

### 3.6 Failure

- **A check before the freeze fails**, for example on a Store read. The attempt is undone and the Turn goes on here; it is asked again after its next step.
- **An owner cannot be closed, or the Store does not answer during the teardown.** The retries and the blocked gate of idle suspension apply. The Turn is recovered by another Harness once the leases have lapsed, as after a crash at the step boundary, where nothing was in flight.
- **The end marker is lost.** The journal is sealed, but the dispatch lease stays until it lapses (60 s). Then the Turn is dispatched. The published text of the earlier steps may be blanked, as in any takeover today.
- **The process is killed during the hand-over.** Same as above.
- **A cancel arrives.** Before the freeze it wins, and the Turn is cancelled here. After it the Session answers as closing, and the cancel reaches the next Harness.

### 3.7 Alternatives

- **Only raise the drain limit.** Many Turns would still be cut off, and each release would take as long as the longest Turn. The limit is still needed for a long step.
- **Exit at the step boundary without a hand-over.** Recovery would work, but only after the leases have lapsed, and with the text retraction.
- **Move a Turn in the middle of a step.** A model stream or a running command cannot be moved.

### 3.8 Turns that wait for the user

[Approval parking](2026-11-21-managed-action-parking.md) already lets a Turn that waits for an approval or an answer leave its Harness: the Session is sealed with a `parkedTurn`, the end marker is `parked`, and the answer dispatches the Turn again. Two things kept it from helping a drain:

- **It starts only after an idle delay, and never on a draining Harness.** A drain now parks such a Turn on its next pass (0.5 s), with the eligibility rules and the teardown of approval parking. A Turn those rules refuse stays, as before.
- **The answer can arrive while the Harness parks.** The control plane then refuses `parked`, because no Action is open any more. The writer is already sealed, so nobody could continue the Turn until its dispatch lease lapsed (60 s). The control plane now treats this case like `handed_over`: it releases the lease and keeps the text, and the next scan dispatches the Turn. This also helps a park outside a drain. A Turn that was cancelled meanwhile is still refused.

Parking stays off by default. The chart value `server.actionParking` turns on `action-parking.enabled` and `runtime-broker.mcp-parking.enabled` together, because a Session with MCP needs both. With it on, waiting Turns also park outside a drain, after the idle delay (60 s).

## 4. Risks

- **A pause in a running Turn.** The user sees about 1 s between two steps, plus the start of the Session on the next Harness.
- **More loads on the remaining Harnesses during a release.** The Turns move when their steps end, which spreads them out. The limit for concurrent cold opens applies.
- **No other Harness is running.** The Turn waits until one can take it, and may fail after the claim deadline (120 s by default), while before it could still finish within the drain limit. A rolling update of the chart starts the new Pod before it stops an old one, so this concerns only a Harness that is stopped without a replacement.
- **A Turn may move several times** in a rolling update. It is always safe to move, and each move costs about the same.

## 5. Validation

Unit tests:

- `hosted-harness-session.step-handover.test.ts`: a draining Harness hands a Turn over after its step with the expected order of quiesce, seal, end marker and release; a second Harness takes it over and hands it over again. The Turn stays when the Harness does not drain, when the capability is missing, when the Harness does not push the events, and when a Store read of the hand-over fails. A cancelled Turn is cancelled.
- `hosted-harness-session.approval-drain.test.ts`: a drain parks a waiting Turn at once and releases its Session; without the parking capability the Turn stays.
- `hosted-harness-session.drain-release.test.ts`: an idle Session that ran a Shell, and a Shell Session with MCP, are released.
- `HarnessEventIngestTest`: `handed_over` releases the lease, leaves the Turn dispatchable and keeps its text; it is refused while the journal is ahead of the pushed events. A `parked` marker that comes after the answer hands the Turn over.

`sigtermHandsARunningTurnToTheNextHarnessAfterItsStepOnMySql` in `HostedHookMessageDisplayReloadIT` uses real processes: MySQL, two packaged Harnesses and a durable Worker. The first Harness receives SIGTERM during a model request that then asks for a tool.

`sigtermParksAWaitingApprovalAtOnceAndANewHarnessResumesItOnMySql` in `HostedPublicWorkspaceIT` stops a Harness while an approval is open. The process has to exit long before the idle delay and the drain limit, and a new Harness finishes the Turn once the approval is given.

A local probe with the same parts runs several Sessions at once and stops two Harnesses one after the other, with a drain limit of 20 s. The Sessions cover Hooks, MCP and Shell alone and together, and file tools:

|                                                      | Before             | After           |
| ---------------------------------------------------- | ------------------ | --------------- |
| SIGTERM to exit, first Harness                       | 20.0 s (the limit) | 3.2 s and 3.9 s |
| SIGTERM to exit, second Harness                      | not run            | 2.3 s and 2.6 s |
| Turns that move to the next Harness                  | none               | all but one     |
| Tool, Hook and MCP calls that ran twice or were lost | none               | none            |
| Published text                                       | complete           | complete        |

The one Turn that stays is in its last reply when the first Harness stops, and ends there.

Not covered: a background Shell, which needs tool publication, and a run on a deployed environment.

## 6. Acceptance criteria

- A draining Harness gives each running Turn away after its current step, and exits a few seconds after the last step ends.
- Every tool, Hook and model request of a Turn that moves runs once, and its text is complete.
- A Turn with background work, a wake-started Turn and a Turn with unknown tool results are never handed over.
- With a control plane or a Harness that does not know the capability, a drain treats running Turns as before.
- An idle Session that ran a Shell does not hold a drain.
- With parking on, a Turn that waits for the user does not hold a drain, and an answer given before, during or after the move is applied once.
