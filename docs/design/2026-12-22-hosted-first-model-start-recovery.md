# Hosted Turn Recovery Before the First Model Attempt

[English](2026-12-22-hosted-first-model-start-recovery.md) | [简体中文](2026-12-22-hosted-first-model-start-recovery.zh-CN.md)

Status: implemented on the current branch, 2026-12-22. Baseline: `main` at `bdc99c72a4`. Covers the window that [2026-10-09-hosted-g3-step3-recovery](2026-10-09-hosted-g3-step3-recovery.md) §5.1 left refused. Sections 1 and 3 describe the baseline.

## 1. Problem and current state

A Turn is admitted when the Harness commits `input.accepted`. The first `model.attempt` is committed later, just before the first model request is sent. If the Harness process dies between the two, the replacement Harness gives the Turn up, although nothing was sent to the model and no tool ran. The user has to send the message again.

What happens depends on the Session. The Harness answers were reproduced on the baseline with `driveRuntimeRecovery: true`; the last column is read from the Java code.

| Session                                | Answer of the replacement Harness                                                                                      | What follows                                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| No tools, any Turn                     | 409 `hosted_turn_recovery_declined`, reason `model_start`                                                              | Java cancels the input in the journal and fails the Turn with `managed_runtime_recovery_blocked` |
| `hosted-workspace-files/1`, later Turn | 409 `hosted_turn_recovery_declined`, reason `unresolved_after_settle`                                                  | Java has a cancellation load settle the Turn as `cancelled` and replays that result              |
| `hosted-workspace-files/1`, first Turn | 409 `hosted_turn_recovery_required`; that load has already settled the Turn as `cancelled` with `harness_interruption` | The next load answers 200 and Java replays the result, although nobody cancelled the Turn        |

The third row comes from the journal-only settlement of #13847. It was made for Turns whose tool calls only wrote journal records, so that such a crash no longer blocks the Session. It also matches a Turn that has no calls at all.

One case is worse. If the Harness dies before Java received the admission reply, Java has no event epoch for the Turn and must not cancel it. In a Session without a Workspace the Turn then fails while its input stays unsettled in the journal, and every later message in that Session meets the same refusal. This too is read from the code; the repeated refusal by the Harness was reproduced.

The window is not always short. In the 2026-12-22 load test, a prompt reached the Harness at about 6 s and its first model call followed at 15–17 s. Every Turn in that state is lost when its Harness is killed, or when a drain ends before the Turn does.

## 2. Goals and scope

Goals:

- A replacement Harness starts such a Turn again under its original Turn, Prompt and deadline, and the user sees one message and one answer.
- The Turn is started again only when the journal proves that it got no further than its own input record.
- No extra commit, statement or round trip on a Turn that does not crash.
- No change to Java, the wire protocol, the journal format or the schema.

Out of scope, all of which keep today's answer:

- Sessions with Hooks or MCP servers. Their startup can have effects outside the journal events checked here.
- Workflow launch Turns, wake Turns and channel Turns.
- A Turn that ran a selected skill, compacted its history, or began a model attempt without a saved request.
- A Session that is still attached to a live Harness, where the Turn stopped because of a Store failure and not a crash.
- Handing a running Turn over at the end of a drain.
- The #13847 settlement itself. It still applies to Turns that are not eligible here.

## 3. What happens before the first attempt

These are the steps between `input.accepted` and the first `model.attempt`, for a Session without Hooks and MCP servers:

| Step                                                                | Trace in the journal                                         | Running it again                                                                                          |
| ------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| First checkpoint of the Session                                     | `checkpoint.committed`, naming no Turn                       | Not repeated; the existing checkpoint is used                                                             |
| Claim of queued messages                                            | none                                                         | Returns the messages this prompt already claimed; see §4.2                                                |
| User record                                                         | `message.committed`, role `user`                             | Written once; see §4.2                                                                                    |
| Runtime warm-up; for a child Session also its dispatch confirmation | none                                                         | Same Runtime Session identity, as for a resumed saved request                                             |
| Memory recall                                                       | none                                                         | Replayed from its receipt. A recall that was cut off answers `unavailable`, so the Turn runs without it   |
| History compaction                                                  | `context.compacted` once finished                            | Finished: refused. Cut off: the summary request is sent again, which costs tokens and has no other effect |
| Selected skill                                                      | `message.committed`, role `assistant`, before the skill runs | Refused                                                                                                   |
| First model request                                                 | `model.attempt`, committed before the request is sent        | Refused here; the saved-request path decides                                                              |

So every step either leaves an event before it takes effect or can be repeated. That is what makes the journal a sufficient proof. The Step 3 design expected this window to need a separately durable preparation plan; the table shows that it does not. Step 3 also refuses interrupted compaction. In this window that changes: an interrupted compaction leaves nothing in the journal and is simply repeated.

## 4. Design

### 4.1 Proof from the journal

The check runs on a cold takeover load, after the lookups for a committed answer and for a saved request found nothing. It requires `driveRuntimeRecovery`, no cancellation, no Hooks and no MCP servers. The Turn is eligible when all of these hold:

1. Its `input.accepted` has source `hosted-harness` and its content is an ordinary prompt, not a workflow launch.
2. After that event the journal holds only `wake.requested`, `activation.changed`, `checkpoint.committed`, and at most one `message.committed` with role `user`.
3. The Session has no checkpoint yet, or a runnable one that does not name this Turn.
4. At most three hosts have activated the Session since the Turn was admitted, this one included (§4.3).

Condition 2 is a closed list. Any other event refuses, including kinds added later.

A Turn that is not eligible continues to the existing code and gets the answer it gets today. If the checkpoint or the input cannot be read, the load fails and Java retries it; a failed read never counts as "not eligible".

A pull-mode host first loads its claim with `passiveManagedRuntimeRecovery`. That load does not run the check. It is refused as retriable, as today, and settles nothing; the drive load that follows starts the Turn.

The writer lease is held by then, so the lost Harness can no longer commit an attempt. A Harness that is still running but has lost the lease cannot send a model request either, because the attempt has to be committed first.

### 4.2 Starting the Turn

The load starts the Turn through the same function that resumes a saved request, `startHostedRecoveredTurn`, and answers 200 without a Runtime recovery snapshot. Java handles that answer today: it moves the Turn to the new generation and opens the event stream. It does not submit the prompt again, unless it never learned the Turn's event epoch (§4.4).

The Turn itself runs like a new one, with these differences:

- **Input.** Text and attachments are read from `input.accepted.contentRef`. The user record cannot serve as the source, because it is held to share a commit with the first model attempt and a crash can lose it.
- **User record.** If the journal already holds it, it is reused as the parent of the answer. Otherwise it is written, held for the first attempt as usual.
- **Queued message.** A Turn that a queued message started writes its user record under that message's id, which also marks the message as consumed. The lost host may have claimed a later message for the same prompt, and the claim query returns both kinds. The id is therefore used only when the claimed content equals the Turn's own input. Otherwise the later message stays claimed and is taken in during the Turn as usual.
- **History.** The Turn's own record is left out of the history handed to the model runner, because the prompt is passed separately. Otherwise the history of a no-tool Session contains it.
- **Selections.** Model, approval mode and plan mode come from the admission record.
- **Deadline.** `input.accepted.deadline` still applies. A Turn whose deadline has passed settles as it does on a resumed request.
- **Cancellation.** Unchanged. A cancellation load settles the Turn as `cancelled`.

### 4.3 Repeated crashes

Today a Turn that kills its Harness while it prepares, for example by exhausting memory on a long history, does so once. With this change it would be started again on host after host, and each of them also serves other Sessions. Java does not stop this: recording a recovery resets the count of consecutive failures, so only the backoff grows.

The journal already counts the hosts, because each one commits an `activation.changed` event with its `workerId`, which is unique per process. After three replacement hosts the Turn is refused as it is today. Activation ids cannot be counted instead: a pull-mode host activates twice, once for its claim and once for the drive. A host whose load fails after it activated the Session also counts, which only makes the refusal come sooner.

### 4.4 Lost admission reply

When Java has no event epoch for the Turn (§1), it submits the same prompt again after the load. The Turn is already running by then, and the Harness answers 409 `hosted_turn_active`. Java retries that with backoff, ten times over about five minutes, and then fails the Turn with `hosted_harness_unavailable_after_admission` even if it is still running.

`startHostedRecoveredTurn` therefore records the original admission (digest and sequence) before it starts the Turn, and the repeated prompt gets its normal idempotent 202. The saved-request path has the same defect and gets the same fix, because both use this function.

## 5. Design decisions

| Decision            | Choice                                | Rationale                                                                                                           |
| ------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Evidence            | Closed list of events in the journal  | A saved preparation plan would add a commit to every Turn, and commits per Turn are already a main database cost    |
| Who starts the Turn | The Harness, during the takeover load | A new submission from Java would need a second Turn or an exception to prompt idempotency                           |
| Unknown events      | Refuse                                | A new event kind stays refused until someone decides that it is safe                                                |
| Finished compaction | Refuse                                | The user record then sits before the summary, which needs its own rules; it also affects only long Sessions         |
| Limit               | Three hosts, a constant               | Allows for a rolling restart that hits the same Turn twice, and bounds a Turn that crashes its host                 |
| Attached Sessions   | Not covered                           | The host is alive and its Store writes failed, so held commits may still be pending; that needs a separate analysis |

## 6. Risks and constraints

- **New effects before the first attempt.** A later change could add a step that acts without writing an event first. The step table in §3 becomes part of the contract, and the check carries a comment that points here.
- **Token cost.** A compaction that was cut off is paid for twice. The first model request cannot be, because its attempt is committed first.
- **Mixed versions.** An older Harness refuses as today. An older Harness as the lost host is safe, because `model.attempt` was already committed before the request was sent.
- **Rollback.** Nothing new is stored, so a rollback only brings the refusal back.

## 7. Validation and acceptance

Reproduction: `hosted-harness-session.first-model-start.test.ts` admits a Turn, lets its Harness disappear before the first attempt, and loads the Session on a second Harness. It covers Sessions with and without file tools, on the first and on a later Turn. All four cases failed on the baseline.

Acceptance, in unit tests:

- The four cases above end as `completed`, with one user record and one model run.
- The same holds when the crash lost the held user record, and for a prompt that has attachments.
- The history handed to the model runner does not contain the Turn's own message.
- The original deadline applies, and an expired one ends the Turn without a model request.
- A cancellation load still settles as `cancelled`.
- Each of these is still not started again: an attempt without a saved request, an assistant record, a tool intent, a finished compaction, a workflow launch, Hooks, MCP servers, and an event kind outside the list.
- The fourth replacement host does not start the Turn.
- A repeated prompt during the restarted Turn gets 202, and so does one during a resumed saved request.
- A claimed message gives its id to the user record only if it is the one that started the Turn.
- The passive claim load is refused without settling the Turn, and the drive load after it starts the Turn.

Two existing tests expected the old answer for a journal that is now eligible, and changed with it:

- `hosted-harness-session.turn-start-batch.test.ts`: the drive case ends as `completed` in place of the `model_start` refusal.
- `hosted-harness-session.takeover-load.test.ts`, the #13847 case with nothing unanswerable: its Turn gets a committed model attempt, so that it still covers the settlement.

End to end: `npm run test:e2e:managed-harness-restart-before-first-attempt` runs the packaged Harness and Broker against the real Java control plane and MySQL. It kills the replacement Harness after `input.accepted` and before the first `model.attempt` of the second Turn, and requires that the third Harness completes it with one Turn, one admission and one model request that holds the prompt once. The arm runs in the Hosted failover E2E CI job.

Results, 2026-12-22, local:

- The arm passes. With the new check disabled in the same bundle, it ends with `turn.failed` and reason `model_start`.
- One-off variants of the arm: the Turn completes after three crashes and is refused after a fourth. It also completes in a Workspace-bound Session with `hosted-workspace-files/1`.
- The arm showed that a pull-mode host activates twice. The first version of the check counted activation ids and would have refused the second replacement host.
- Three neighbouring arms still pass: `--session-failover --harness-only`, `--model-round-failover --harness-only`, and the `finished-before-commit` fault.

Not verified: a run in the cloud environment, and the lost admission reply (§4.4) end to end. The latter is covered at the Harness only.
