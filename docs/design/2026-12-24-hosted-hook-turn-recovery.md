# Recovery and Cancellation of Interrupted Turns in Hosted Sessions with Hooks or MCP

[English](2026-12-24-hosted-hook-turn-recovery.md) | [简体中文](2026-12-24-hosted-hook-turn-recovery.zh-CN.md)

Status: 2026-12-24. Step 1 is implemented together with this document; steps 2 and 3 are proposed, and their results below marked "prototype" come from a scratch build. Extends [2026-10-09-hosted-g3-step3-recovery](2026-10-09-hosted-g3-step3-recovery.md) and [2026-12-22-hosted-first-model-start-recovery](2026-12-22-hosted-first-model-start-recovery.md), which both leave these Sessions out.

## 1. Problem and current state

When a Harness dies, or a drain reaches its limit, another Harness takes the Session over. In a Session without Hooks and MCP servers it continues the interrupted Turn. In a Session with Hooks it usually cannot, and the Session is then unusable.

Measured with real processes: MySQL, Java, two Harnesses, a Worker, command Hooks and a stdio MCP server. The first Harness was killed while each Session was at the named point. A Hook or tool that was running at that moment finished 14 s later in the Worker.

| Session | Point of the crash                   | Today                                                          | Prototype                 |
| ------- | ------------------------------------ | -------------------------------------------------------------- | ------------------------- |
| neither | first reply, or reply after a tool   | completed                                                      | completed                 |
| Hooks   | first reply                          | blocked                                                        | completed                 |
| Hooks   | reply after a tool                   | completed, but the old partial text stays before the new reply | completed, old text gone  |
| Hooks   | reply after a Stop Hook continuation | blocked                                                        | completed                 |
| Hooks   | `UserPromptSubmit` Hook running      | blocked                                                        | completed                 |
| Hooks   | `PostToolUse` Hook running           | completed                                                      | completed                 |
| Hooks   | `PreToolUse` Hook running            | blocked                                                        | blocked, can be cancelled |
| Hooks   | `Stop` Hook running                  | blocked                                                        | blocked, can be cancelled |
| Hooks   | tool running                         | blocked                                                        | blocked, can be cancelled |
| Hooks   | file-writing tool running            | blocked, and no Harness can load the Session                   | blocked, can be cancelled |
| Hooks   | waiting for an approval              | blocked                                                        | blocked, can be cancelled |
| Hooks   | Shell command running                | blocked                                                        | blocked, no cancel yet    |
| MCP     | first reply                          | ends with the partial reply, `harness_interruption`            | completed                 |
| MCP     | reply after a tool                   | completed                                                      | completed                 |
| MCP     | tool running                         | completed, tool ran once                                       | completed, tool ran once  |

No Hook ran twice for the same event in any run, before or after.

A Session with both Hooks and MCP servers behaves like one with Hooks today: the first reply and a running MCP tool are blocked, and a reply after an MCP tool completes.

**A blocked Turn cannot be cancelled.** "Blocked" means status `RUNNING` with `hosted_harness_recovery_blocked`. The public cancel is accepted, but the Turn was still `CANCELLING` after 105 s. A new message and closing the Session were both refused with `turn_active`. None of the public calls tried here frees the Session. The result is the same with #22346, which bounds the retries of a refused event push.

An ordinary rolling update is enough to cause this. A SIGTERM with a reply that outlasts the drain limit gives the same result as a crash.

## 2. Goals and scope

Goals:

- The user can cancel a Turn that a lost Harness left behind, and use the Session again.
- A reply that was cut off is requested again, and the old partial text is removed, as in Sessions without Hooks.
- A Turn that never reached the model starts again.
- No Hook, tool or MCP call that may have run is run again.
- No extra database transaction on a Turn that does not crash. No change to Java, the wire protocol, the journal format or the schema.

Out of scope:

- Continuing a Turn whose `Stop` Hook, `PreToolUse` Hook or tool was running. These Turns stay blocked, but step 1 makes them cancellable, except while a Shell command runs. See §8.
- Hooks whose outcome never becomes known. They block as today. #22354 (open) removes one cause of such outcomes and leaves blocked Turns as they are, so it and this design do not overlap.
- Turns of workflows, wakes and channels, and child Sessions.

## 3. Why these Turns stop today

**Continuing.** Three conditions exclude Hooks, and two of them MCP:

1. A Session with Hooks never saves the prepared model request, so there is nothing to send again. A Session with MCP servers does save it.
2. The takeover load looks for a saved request, a committed answer or an unstarted prompt only when the Session has neither Hooks nor MCP servers.
3. The check for an unstarted prompt accepts a closed list of journal events. Hook and MCP records are not on it.

The reply after a tool does continue with Hooks, because another path resumes from the saved tool results. That path does not know which message was cut off, so the old text stays.

**Cancelling.** The control plane sends a cancellation load to the new Harness. Four things go wrong:

1. The Harness settles a cancelled Turn on this load only when the Session has no Hooks. The Hook path instead waits for the cancellation of a single Hook, which is a different request that the user never sends. The route that stops running tools refuses Sessions with Hooks as well.
2. The new Harness starts its event push while the Turn is still blocked, and reports `recovery_blocked`. The control plane refuses that report for a `CANCELLING` Turn, and since #19713 the push then stops for good. Even a correct settlement would never reach the control plane.
3. If a file-writing tool was in flight, the file history of the Turn is still pending. A takeover load may ignore that for its own Turn, but only in a Session without Hooks. A Session with Hooks is refused with `file_history_unsettled` on every load.
4. If the Turn was waiting for an approval, the new Harness does not take that wait over, because the Runtime of the Hooks belonged to the lost activation. The approval stays open, and the cancelled Turn waits for it.

## 4. Design

Three steps, each a separate PR, in this order.

### 4.1 Step 1: cancelling ends the Turn

On a cancellation load for a Session with Hooks:

1. Stop every pending Hook, as a cancel of a running Turn does, and watch it for at most 5 s. No Hook is started. A `Prompt` Hook of the lost Harness is recorded as cancelled: it ran inside that Harness, which can no longer save a result.
2. If a Hook has not ended by then, answer as today. The control plane repeats the load, so the cancel finishes after the Hook has ended. The next repeat comes after 5 s while a Harness holds the Turn, with the next lease renewal while the control plane holds it (every 20 s by default), and otherwise with the next dispatch retry, which is at most 1 minute away.
3. If the Turn waits for an approval, end the approval as `cancelled`, as the recovery of a wake Turn already does.
4. If no tool is in flight, settle the Turn as `cancelled` with the function that Sessions without Hooks use, and lift the block.
5. If a tool is in flight, report it as for other Sessions. The control plane then calls the existing cancel route, which stops the tool under its original id. The route accepts a Session with Hooks only for the Turn that this load named.

A cancellation load may ignore the pending file history of the Turn it names, as in Sessions without Hooks. Every other load still refuses.

If no Harness has loaded the Session yet, the first cancellation load only attaches it, and the next one settles the Turn.

The event push no longer stops when the control plane refuses `recovery_blocked` because the Turn is `CANCELLING`. It drops that report and keeps pushing, so the `cancelled` result arrives. It does not send the report again, which keeps the retry storm fixed by #19713 away.

### 4.2 Step 2: request a cut-off reply again

- Sessions with Hooks save the model request like all others. It is part of the existing `model.attempt` transaction.
- The takeover load looks for the saved request and for a committed answer in Sessions with Hooks or MCP servers too. If it finds one, the existing resume code takes over: it removes the old text, marks the old attempt `abandoned` and sends the request again.
- One new condition for Hooks: **no Hook record was created after the attempt started, and none is pending.** Otherwise the reply may already have reached a `Stop` or `MessageDisplay` Hook, and the Turn stays blocked.

The condition needs only the journal. The event that creates a Hook record carries the record id alone, while later revisions append `:<revision>`.

Hooks that ran before the request do not run again, because their effect is already in the saved request. The `Stop` and `MessageDisplay` Hooks run for the new reply. They never saw the old one.

### 4.3 Step 3: start a Turn that never reached the model

- The closed list of journal events also accepts `domain.committed` for `hook_registration`, `hook_execution` and `mcp_configuration`. The limit of three hosts stays.
- The Turn starts from its prompt and fires `SessionStart` and `UserPromptSubmit` again under the same ids. A Hook that finished answers from its saved result. One that is still running is awaited. Neither is started twice.
- `SessionStart` needs one correction. Today it is skipped once it has completed, which is right for later Turns, but its added context would be missing here. It is skipped only if an earlier Turn completed it. The prototype lost the context without this correction and kept it with it.

## 5. Design decisions

| Decision                       | Choice                                | Rationale                                                                                                  |
| ------------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Order                          | Cancel first                          | It is the only case where the user has no way out, and it also covers almost every case that stays blocked |
| Proof that no Hook saw a reply | Records created after the attempt     | Needs no new event and no extra write                                                                      |
| Running Hook at a cancel       | Stop it                               | A cancel of a running Turn stops it too                                                                    |
| Refused `recovery_blocked`     | Keep pushing, never repeat the report | Repeating it caused the retry storm of #19713; stopping loses the result                                   |
| Hook records in step 3         | Three named domains                   | An MCP operation or any other domain before the first request still refuses                                |
| Java                           | Unchanged                             | It already repeats the cancellation load and already handles both answers                                  |

## 6. Costs and risks

- **Storage.** Step 2 stores about 16 KB more per model round in a Session with Hooks (measured with a small tool set). It does not grow with the history, because #22264 saves references to committed messages. The number of transactions did not change: 15 and 15 for a first reply, 37 and 37 for a reply after a tool.
- **Tokens.** A cut-off reply is paid for twice, as in other Sessions today.
- **Prompt Hooks.** They run inside the Harness, so a crash leaves their outcome unknown and the Turn stays blocked. Step 1 records such a Hook as cancelled when the user cancels the Turn. This also lets a Session with such a record be closed.
- **A running Shell command.** Step 1 cannot cancel this Turn yet. The Shell's intent does not name the Runtime Session it runs in. Without Hooks and MCP servers that follows from the Turn, but with them it depends on the lost activation, so recovery refuses to guess. A wrong guess would report a running command as stopped. The control plane keeps repeating the cancel. See §8.
- **Work whose end cannot be proven.** If the Worker cannot say whether a tool or a command Hook has ended, the cancel stays open and the control plane keeps repeating it, as in Sessions without Hooks.
- **Mixed versions.** An older Harness behaves as today. A request saved by a newer Harness is ignored by an older one.
- **Rollback.** No schema or format changes, so a rollback only brings today's behaviour back.

## 7. Validation and acceptance

Acceptance for each step, in unit tests and in one integration test with real processes:

- **Step 1.** For each blocked row in §1 except the running Shell command, a cancel ends the Turn as `cancelled`, and the next message completes. Measured with the Hook still running at the time of the cancel, this took 0.5 s or less. A tool that cannot be interrupted keeps the cancel open until it ends; the next repeat then finishes it, at most about a minute later (§4.1). No Hook and no tool runs again. A repeated cancel gets the same answer. The refused report is sent once.
- **Step 2.** Both reply rows for Hooks, the Stop continuation and the first reply with MCP complete with one reply and no old text. A Turn whose `Stop` or `MessageDisplay` Hook had started is not requested again.
- **Step 3.** A Turn with a running `UserPromptSubmit` Hook completes, each Hook runs once, and the request contains the context of `SessionStart` and `UserPromptSubmit`.
- **All steps.** The rows that complete today still do, after SIGKILL and after a drain that reaches its limit. The number of transactions per Turn does not change.

Each condition gets a test that fails when the condition is removed.

## 8. Open questions

1. **Shell command running.** Saving the Runtime Session with the Shell's intent would let the cancel route find and stop the command. That adds a field to the journal, so it needs its own decision. It is the last known case in which the user has no way out, so it should come before step 2.
2. **Tool running.** Sessions with Hooks could continue such a Turn like other Sessions do: wait for the result, then run `PostToolUse` and ask the model. The pieces exist, but the order of `PostToolUse` and the saved result needs its own analysis. Long tool calls make this the most useful step after the three above.
3. **`Stop` Hook running.** The Hook's saved input contains the text of the reply, but not its thought parts. Finishing the Turn from it would save a model call and lose the thoughts.
4. **`PreToolUse` Hook running.** If the journal has no intent for the tool, the tool never started, and the model could be told so.
