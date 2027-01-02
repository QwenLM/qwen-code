# Closing a Session after its external Worker restarted

[English](2027-01-01-managed-external-close-after-worker-restart.md) | [简体中文](2027-01-01-managed-external-close-after-worker-restart.zh-CN.md)

Status: accepted. Issue: [#23728](https://github.com/QwenLM/qwen-code/issues/23728).

[#23754](https://github.com/QwenLM/qwen-code/pull/23754) was merged first and made the confirmation possible from a closing Session and for a `DRAINING` binding. The rest of this design is a second change: the check for a running Worker, the offer only for a stalled binding, the clear reason, the second close, and the texts for a closing Session.

## Problem

A personal Worker runs the tools of a Session on the user's own computer. The Workspace directory has one holder at a time. If the Worker restarts, the processes that it managed are no longer known to anyone. A Session that is closed after that never finishes closing, and it keeps the directory. No new Session can use the directory.

Measured on main (`7efe2f06b0`) with the real server, Harness, gateway and Worker, a fake model, and H2. Each Session has its own directory and had finished one Shell command. Nothing was running at the restart.

| What restarted    | What the user did next      | Result of the close                                       | New Session on the same directory      |
| ----------------- | --------------------------- | --------------------------------------------------------- | -------------------------------------- |
| Server only       | Close                       | Closed after 2 seconds                                    | Not measured                           |
| Worker            | Sent a message, then closed | Stuck: `409`, "Original Shell worker needs recovery"      | Fails at once, but offers the recovery |
| Worker            | Close                       | Stuck: "Managed Runtime attest request failed (HTTP 404)" | Fails after 120 seconds, no recovery   |
| Server and Worker | Close                       | Stuck: the same `404`                                     | Fails after 120 seconds, no recovery   |

So the `404` of the issue does not need a server restart. The restart of the Worker alone causes it. A normal stop of the Worker and a `SIGKILL` give the same result.

A stuck close is tried 10 times in about 5 minutes. Then the operation fails, the Session stays `CLOSING`, and the directory stays held. In the `404` case the recorded code is `managed_runtime_incompatible`, which says nothing about the cause.

## Causes

The owner of a private Workspace can already [confirm that the Worker is gone](2026-12-21-managed-external-workspace-companion.md). This releases the directory. Two conditions make it unreachable here:

1. **The Session must be `ACTIVE`.** After the close request it is `CLOSING`, so the recovery query offers nothing and the confirmation answers `409 session_not_active`.
2. **The binding must not be `DRAINING`.** A close first marks the binding as `DRAINING` and then asks the Worker to stop. The new Worker process does not know the old Runtime and answers `404`. The binding stays `DRAINING`. From then on, another Session on the same directory cannot confirm either.

In the second row of the table, the failed message had already marked the binding as `LOST`. Therefore a new Session could confirm. The stuck close then finished by itself within 21 seconds. This shows that the close needs nothing more than the confirmation.

## Goals and non-goals

- An idle Session whose Worker restarted can be closed, and its directory can be used again.
- The user can find the action in the Session that is stuck.
- Without a confirmation nothing is released.
- Not a goal: release without a confirmation. See [Alternatives](#alternatives).
- Not a goal: a Worker that restarted during a command. Its call has no result, and the confirmation refuses it, as today. Such a Session stays blocked.
- Not a goal: shared external Workspaces that have no private owner ([#16520](https://github.com/QwenLM/qwen-code/issues/16520)).

## Design

### 1. Who confirms, and what the server checks

The owner of the Session and of the private Workspace confirms, as today. Only this person can know whether the computer restarted. The two existing switches stay: one for the deployment and one for the storage.

The confirmation means: "The old Worker and everything it started have ended." The server cannot prove this, but it refuses a confirmation that it can see is wrong or unsafe:

| Check                                                      | Answer                                                   |
| ---------------------------------------------------------- | -------------------------------------------------------- |
| The caller is not the owner                                | `403` or `404`, as today                                 |
| A tool call has no result yet                              | `409 external_owner_recovery_active_execution`, as today |
| Another operation is working on the binding at this moment | `503 runtime_broker_busy`, retryable, as today           |
| The gateway says that the original Worker still runs       | New: `409 external_owner_recovery_worker_running`        |

The last check is new and applies to every confirmation. Today the server does not ask, so an owner could release a directory that a live Worker still uses. A live Worker does not need the confirmation, because a normal close works (first row of the table). Only the answer "running" blocks the confirmation. No answer within 10 seconds, "gone", "starting" or "unknown" does not: a computer that is switched off cannot answer.

### 2. Where the confirmation is possible

- The Session may be `ACTIVE`, `CLOSING` or `DELETING`.
- The binding may also be `DRAINING`, if the server can take the operation lease of the binding. This lease is what protects a running stop. If a stop is in progress, the answer is `runtime_broker_busy`.
- The recovery query offers the action to a closing Session only if its own binding is `LOST` or `RECOVERY_BLOCKED`, or is `DRAINING` and nobody is working on it. So the action does not appear during a normal close.
- An active Session on the same directory gets the action in the same cases and, as today, for a `READY` binding.

The release itself does not change. The server records who confirmed, marks the binding as `LOST` with both facts ("the Runtime is lost", "its writers have stopped"), releases the directory, and marks the binding as `RELEASED`. No command runs again.

### 3. The close finishes

The confirmation does not change the Session. The next attempt of the close finds the released binding and completes. If the close has already failed, the owner closes the Session again, which is possible today. The Web Shell sends this second close by itself after a successful confirmation.

### 4. A clear reason

If the Worker answers that it does not know the Runtime, the close reports `workspace_close_identity_unverified` at the first attempt, as it does for a `LOST` binding. Before this change the answer counted as a temporary fault. The number of attempts stays the same. It is still no proof that the old processes ended, so it releases nothing.

### 5. Web Shell

The existing banner and dialog also appear for a closing Session, with a text that fits: confirm that the device restarted, and the close will finish. The page already reads the Session again at regular intervals, and this answer carries the action.

There is no change to the database schema. The public contract gets one new error code and new descriptions.

## Decisions

1. **Only the owner may confirm.** An operator of the server does not know what runs on the user's computer. In a local installation both are the same person.
2. **The check for a running Worker applies to every confirmation**, not only to the new cases, because this change makes the action easier to reach.
3. **A Worker that stops normally could prove its own end.** This is a separate later step. The Worker stops its commands before it exits. It could save this fact and report it after the restart, and then no confirmation would be needed for the most common case. This needs a durable record on the computer and a change to the Worker protocol. It does not help after a crash, so the confirmation is needed in any case.

## Alternatives

- **Release the directory on `404` or "gone".** Rejected. After a crash of the Worker, a command that it started may still run and write to the files. [The termination design](2026-12-27-managed-external-worker-termination.md) rejected the same idea.
- **Release after a timeout.** Rejected. Time does not prove that the writers stopped.
- **A release by an operator without checks.** Rejected. It would also release a directory that is in use.
- **Use the confirmation from another Session only.** This works today if the binding is `LOST`. The user would have to create a Session in order to close another one, and the stuck Session does not say so.

## Risks

- A wrong confirmation can let two Workers write to the same directory. The risk exists today. The new check makes it smaller, but it cannot see a command that outlived a crashed Worker. The dialog has to say this.
- The confirmation covers all idle bindings on the same directory, as today. The dialog already says this.

## Validation

- H2: `CLOSING` and `DELETING` Sessions with a binding that is `LOST`, `DRAINING` or `RECOVERY_BLOCKED`, the same for another active Session, and each refusal in the table of section 1. MySQL 8.4: a stop in progress is refused, and the same binding is recovered after the stop lost its Worker.
- Web Shell: the banner in a closing Session, and the second close only if the first one has failed.
- The restarts from the table above again, with the changed server, a real Harness, gateway and Worker, a fake model, and H2:

| What happened                                                                    | Result after the change                                                                                                             |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Confirmation while the Worker runs                                               | `409 external_owner_recovery_worker_running`; the next message in the Session ran a command                                         |
| Worker restarted, message sent, closed                                           | Offered at once; closed 2 seconds after the confirmation                                                                            |
| Worker restarted, closed, and a new Session tried to run before the confirmation | Offered within 1 second with `workspace_close_identity_unverified`; the new Session failed; closed 7 seconds after the confirmation |
| Worker restarted, closed, and the close used up its attempts                     | Still offered; the second close took 1 second after the confirmation                                                                |
| Server restarted, then closed                                                    | Closed without a confirmation                                                                                                       |
| Server and Worker restarted (`SIGKILL`), closed                                  | Offered within 1 second; closed 1 second after the confirmation                                                                     |

After each confirmation, a new Session on the same directory ran a command.

## Acceptance criteria

- After a restart of the Worker, with or without the server, the owner can finish the close of an idle Session from that Session. A new Session on the same directory then runs a command.
- The first failed attempt of the close already reports `workspace_close_identity_unverified`.
- A confirmation is refused while the original Worker runs, while a stop is in progress, and while a call has no result.
- A normal close never shows the action.
