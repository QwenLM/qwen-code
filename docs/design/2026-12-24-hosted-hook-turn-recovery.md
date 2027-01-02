# Recovery and Cancellation of Interrupted Turns in Hosted Sessions with Hooks or MCP

[English](2026-12-24-hosted-hook-turn-recovery.md) | [简体中文](2026-12-24-hosted-hook-turn-recovery.zh-CN.md)

Status: 2026-12-26. Step 1 (#22362, #22367), step 2 (#22546), §4.4 (#22426) and step 4 (§4.5, #22445) are implemented. Step 3 is proposed, and its results below marked "prototype" come from a scratch build. Extends [2026-10-09-hosted-g3-step3-recovery](2026-10-09-hosted-g3-step3-recovery.md) and [2026-12-22-hosted-first-model-start-recovery](2026-12-22-hosted-first-model-start-recovery.md), which both leave these Sessions out.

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
| Hooks   | tool running                         | blocked                                                        | completed, tool ran once  |
| Hooks   | file-writing tool running            | blocked, and no Harness can load the Session                   | completed, tool ran once  |
| Hooks   | waiting for an approval              | blocked                                                        | blocked, can be cancelled |
| Hooks   | Shell command running                | blocked                                                        | completed, tool ran once  |
| MCP     | first reply                          | ends with the partial reply, `harness_interruption`            | completed                 |
| MCP     | reply after a tool                   | completed                                                      | completed                 |
| MCP     | tool running                         | completed, tool ran once                                       | completed, tool ran once  |

No Hook ran twice for the same event in any run, before or after.

A Session with both Hooks and MCP servers behaves like one with Hooks today: the first reply and a running MCP tool are blocked, and a reply after an MCP tool completes.

**A Shell command that ends by itself before the takeover is worse than one that is still running.** The takeover comes about 8 s after a crash, so this is common. The Worker writes the command's output to a receiver inside the Harness, and without that receiver it kept a result only if the command was cancelled. In every other case it dropped the exit code and the output and answered "unknown". The Broker then kept the execution as `UNKNOWN` forever, and a cancel could not finish either, because it waits for the same answer. This happened in every kind of Session, also without Hooks and MCP servers.

**A blocked Turn cannot be cancelled.** "Blocked" means status `RUNNING` with `hosted_harness_recovery_blocked`. The public cancel is accepted, but the Turn was still `CANCELLING` after 105 s. A new message and closing the Session were both refused with `turn_active`. None of the public calls tried here frees the Session. The result is the same with #22346, which bounds the retries of a refused event push.

An ordinary rolling update is enough to cause this. A SIGTERM with a reply that outlasts the drain limit gives the same result as a crash.

## 2. Goals and scope

Goals:

- The user can cancel a Turn that a lost Harness left behind, and use the Session again.
- A reply that was cut off is requested again, and the old partial text is removed, as in Sessions without Hooks.
- A Turn that never reached the model starts again.
- A Turn whose tool was running continues after that tool: the original result is taken, `PostToolUse` runs, and the model is asked.
- No Hook, tool or MCP call that may have run is run again.
- No extra database transaction on a Turn that does not crash. No change to the journal format or the schema. Java gains one read-only route (§4.1).

Out of scope:

- Continuing a Turn whose `Stop` Hook or `PreToolUse` Hook was running. These Turns stay blocked, but step 1 makes them cancellable. See §8.
- The output mode that publishes tool results to object storage. The Helm chart turns it off, and step 4 leaves its behaviour as it is.
- Handing a Turn over during a drain before the drain limit. A separate change works on that.
- Hooks whose outcome never becomes known. They block as today. #22354 (open) removes one cause of such outcomes and leaves blocked Turns as they are, so it and this design do not overlap.
- Turns of workflows, wakes and channels, and child Sessions.

## 3. Why these Turns stop today

**Continuing.** Three conditions exclude Hooks, and two of them MCP:

1. A Session with Hooks never saves the prepared model request, so there is nothing to send again. A Session with MCP servers does save it.
2. The takeover load looks for a saved request, a committed answer or an unstarted prompt only when the Session has neither Hooks nor MCP servers.
3. The check for an unstarted prompt accepts a closed list of journal events. Hook and MCP records are not on it.

The reply after a tool does continue with Hooks, because another path resumes from the saved tool results. That path does not know which message was cut off, so the old text stays.

**Continuing after a running tool.** Two more things stop it:

1. The first load after the crash only attaches the Session. With Hooks it attaches a Turn that waits for a tool as blocked, and the event push reports that at once. While this Harness holds the Session, the load that would drive the recovery does not come. #22375 sends one when the Harness is gone, but the next Harness then attaches the Turn as blocked again.
2. A running Shell command makes recovery stop with `shell_in_flight`. The command writes its output to a receiver inside the lost Harness, and a new Harness cannot rebuild that receiver. But the command does not depend on it: it keeps running, and the Worker keeps the part of the output that the model gets.

**Cancelling.** The control plane sends a cancellation load to the new Harness. Five things go wrong:

1. The Harness settles a cancelled Turn on this load only when the Session has no Hooks. The Hook path instead waits for the cancellation of a single Hook, which is a different request that the user never sends. The route that stops running tools refuses Sessions with Hooks as well.
2. The new Harness starts its event push while the Turn is still blocked, and reports `recovery_blocked`. The control plane refuses that report for a `CANCELLING` Turn, and since #19713 the push then stops for good. Even a correct settlement would never reach the control plane.
3. If a file-writing tool was in flight, the file history of the Turn is still pending. A takeover load may ignore that for its own Turn, but only in a Session without Hooks. A Session with Hooks is refused with `file_history_unsettled` on every load.
4. If the Turn was waiting for an approval, the new Harness does not take that wait over, because the Runtime of the Hooks belonged to the lost activation. The approval stays open, and the cancelled Turn waits for it.
5. If a Shell command was running, the new Harness cannot tell which Runtime Session runs it. The Shell's intent does not name it. Without Hooks and MCP servers it follows from the Turn, but with them it depends on the lost activation. Recovery refuses to guess, because a wrong guess would report a running command as stopped.

## 4. Design

Four steps, each a separate PR. Steps 1 and 4 come first: a cancel is the only way out of a blocked Turn, and tools take a large part of a Turn's time, so a crash hits the long ones most often. Steps 2 and 3 follow. §4.4 fixes one more cause of a cancel that never finishes, and step 4 builds on it.

### 4.1 Step 1: cancelling ends the Turn

On a cancellation load for a Session with Hooks:

1. Stop every pending Hook, as a cancel of a running Turn does, and watch it for at most 5 s. No Hook is started. A `Prompt` Hook of the lost Harness is recorded as cancelled: it ran inside that Harness, which can no longer save a result.
2. If a Hook has not ended by then, answer as today. The control plane repeats the load, so the cancel finishes after the Hook has ended. The next repeat comes after 5 s while a Harness holds the Turn, with the next lease renewal while the control plane holds it (every 20 s by default), and otherwise with the next dispatch retry, which is at most 1 minute away.
3. If the Turn waits for an approval, end the approval as `cancelled`, as the recovery of a wake Turn already does.
4. If no tool is in flight, settle the Turn as `cancelled` with the function that Sessions without Hooks use, and lift the block.
5. If a tool is in flight, report it as for other Sessions. The control plane then calls the existing cancel route, which stops the tool under its original id. The route accepts a Session with Hooks only for the Turn that this load named.
6. If that tool is a Shell command, ask the Runtime Broker which Runtime Session runs it. The Broker stores the owner of every execution, and answers only for an execution of the asking Session. If it does not know the execution, or is too old to have this route, the Turn stays blocked as today.

After the cancel, the route hands the Runtime Session back, unless the Hooks or MCP servers of the Session use the same one again. That is the case for Hooks from an extension: their Runtime Session has the same id in every load, and one that was handed back cannot be acquired again.

A cancellation load may ignore the pending file history of the Turn it names, as in Sessions without Hooks. Every other load still refuses.

If no Harness has loaded the Session yet, the first cancellation load only attaches it, and the next one settles the Turn.

The event push no longer stops when the control plane refuses `recovery_blocked` because the Turn is `CANCELLING`. It drops that report and keeps pushing, so the `cancelled` result arrives. It does not send the report again, which keeps the retry storm fixed by #19713 away.

### 4.2 Step 2: request a cut-off reply again

- Sessions with Hooks save the model request like all others. It is part of the existing `model.attempt` transaction.
- The takeover load looks for the saved request and for a committed answer in Sessions with Hooks or MCP servers too. If it finds one, the existing resume code takes over: it removes the old text, marks the old attempt `abandoned` and sends the request again.
- One new condition for Hooks: **no Hook record was created after the attempt started, and none is pending.** Otherwise the reply may already have reached a `Stop` or `MessageDisplay` Hook, the load skips both model-request recovery and fallback to saved tool results (logging the reason), and the Turn stays blocked.

The condition needs only the journal. The event that creates a Hook record carries the record id alone, while later revisions append `:<revision>`.

Hooks that ran before the request do not run again, because their effect is already in the saved request. The `Stop` and `MessageDisplay` Hooks run for the new reply. They never saw the old one.

### 4.3 Step 3: start a Turn that never reached the model

- The closed list of journal events also accepts `domain.committed` for `hook_registration`, `hook_execution` and `mcp_configuration`. The limit of three hosts stays.
- The Turn starts from its prompt and fires `SessionStart` and `UserPromptSubmit` again under the same ids. A Hook that finished answers from its saved result. One that is still running is awaited. Neither is started twice.
- `SessionStart` needs one correction. Today it is skipped once it has completed, which is right for later Turns, but its added context would be missing here. It is skipped only if an earlier Turn completed it. The prototype lost the context without this correction and kept it with it.

### 4.4 Shell command that ended without its output receiver

The Worker keeps the result of a foreground Shell command that has ended, with the real status and exit code and the output for the model. It marks the complete output as unavailable (`producer_lost`). There are two cases:

- The command ended by itself or reached its own time limit, and both output pipes are closed. A complete capture rests on the same evidence. A leftover child that still holds a pipe may still write to the Workspace, so that outcome stays "unknown" as before. After a time limit, the process group must also be proven to be gone.
- The command was cancelled, and its process group is proven to be gone. This was already the rule.

The new owner records a receipt for such a result, with its real status. Before, it did so only for a cancelled command. Without the receipt, the control plane never closes the Session, because it cannot verify what happened to the output. The receipt says that the complete output is missing, so nothing can count it as complete.

This alone does not continue the Turn. With Hooks, step 4 does that. Without Hooks, recovery ends the Turn as `cancelled`. [managed-restart-cancellation-recovery](managed-restart-cancellation-recovery.md) holds the exact rules.

### 4.5 Step 4: continue after the tool that was running

This step applies to Sessions with Hooks. The Session waits for the tool and then continues.

1. The first load after the crash is refused with the existing retriable answer, as in Sessions without Hooks, instead of attaching the Session as blocked. The control plane then sends the load that drives the recovery.
2. That load attaches the Session and answers at once. The wait runs beside it, so neither the load limit of 120 s nor a long command matters, and the user can cancel at any time.
3. The new Harness waits for the original execution under its original id, so a tool that has started never starts again. A tool that was reserved but had not started yet is started now, once, as in Sessions without Hooks: its approval and `PreToolUse` are already done. A Shell command in that state is not started, and the model is told so.
4. It waits up to 630 s for each tool, the limit a live Harness gives an MCP tool. If the Broker loses sight of a tool that is still running, the Harness keeps asking until then. This is what a live Harness does for MCP tools. If the Broker cannot be reached at all, for example because it restarts together with the lost Harness, the Harness tries again within the same limit.
5. When all tools of the round have a result, the existing code continues from the saved results: it runs `PostToolUse`, `PostToolUseFailure` and `PostToolBatch`, and asks the model.
6. A cancel stops the tool, takes its last result and ends the Turn as `cancelled`. A tool that ignores the cancel keeps it open until the tool ends. The Turn's own deadline stops the tool in the same way, and the Turn ends with that deadline as its reason.
7. A Harness that stops while it waits leaves the tool running and does not report a block. The next Harness starts the same wait. The same holds for a Harness that has lost the Session to another one: only a cancel or the deadline may stop the tool.
8. If the outcome cannot be proven, or the wait reaches its limit, the Turn is blocked as today. Step 1 lets the user cancel it, unless nobody can tell whether the work has ended (§6).

A Shell result taken over this way gets the receipt from §4.4 before the Turn continues, so the Session can be closed later.

**Order of `PostToolUse` and the saved result.** A live Turn first saves the result, then records in the journal that all results are ready, and only then runs the Hooks. The recovery writes the same two records in the same order. A crash before them repeats the wait, and a crash after them is the existing case "`PostToolUse` Hook running", which already completes. The Hook runs under an id that follows from the tool call, so it cannot run twice.

## 5. Design decisions

| Decision                       | Choice                                | Rationale                                                                                                                                        |
| ------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Order                          | Cancel first                          | It is the only case where the user has no way out, and it also covers almost every case that stays blocked                                       |
| Proof that no Hook saw a reply | Records created after the attempt     | Needs no new event and no extra write                                                                                                            |
| Running Hook at a cancel       | Stop it                               | A cancel of a running Turn stops it too                                                                                                          |
| Refused `recovery_blocked`     | Keep pushing, never repeat the report | Repeating it caused the retry storm of #19713; stopping loses the result                                                                         |
| Hook records in step 3         | Three named domains                   | An MCP operation or any other domain before the first request still refuses                                                                      |
| Owner of a running Shell       | Ask the Broker                        | It has the exact answer, also for Turns that are already stuck. A new field in the intent would make the Session unreadable for an older Harness |
| Shell output after a crash     | Let the command finish                | Stopping it would lose work, and the model would often run it again. The model gets the same output as in a normal run                           |
| Where to wait for the tool     | Beside the attached Session           | Waiting inside the load blocks a cancel and ends at the load limit                                                                               |
| Limit of the wait              | 630 s for each tool                   | The existing limit for MCP tools. A Shell command can set a limit of 600 s at most                                                               |
| Java                           | One read-only route                   | It already repeats the cancellation load and already handles both answers                                                                        |

## 6. Costs and risks

- **Storage.** Step 2 stores about 16 KB more per model round in a Session with Hooks (measured with a small tool set). It does not grow with the history, because #22264 saves references to committed messages. The number of transactions did not change: 15 and 15 for a first reply, 37 and 37 for a reply after a tool.
- **Tokens.** A cut-off reply is paid for twice, as in other Sessions today.
- **Prompt Hooks.** They run inside the Harness, so a crash leaves their outcome unknown and the Turn stays blocked. Step 1 records such a Hook as cancelled when the user cancels the Turn. This also lets a Session with such a record be closed.
- **Shell commands in Sessions with MCP servers alone.** Recovery finds their owner too, so it treats them as in a Session without MCP servers: a running command is stopped and the Turn ends as `cancelled` without a request from the user, and a finished one lets the Turn continue. Both were blocked before.
- **Complete Shell output.** After a crash the model gets the output it normally gets, but the complete output of a very long result is not available afterwards. It is marked as such and never counts as complete.
- **An earlier rule changes.** [hosted-shell-output-fault-gates](hosted-shell-output-fault-gates.md) and [public-hosted-shell-admission](public-hosted-shell-admission.md) said that a Turn does not continue after the receiver of a Shell command is lost. The reason was that partial output must not pass as complete. Step 4 keeps that and drops the rest for Sessions with Hooks.
- **Longer waits.** A Turn now shows `RUNNING` while the new Harness waits, up to 630 s for each tool, instead of a block after a few seconds. During that time it takes a place among the running Turns of the Harness. This also happens when the outcome can never be known, for example because a leftover child of a Shell command holds its output.
- **Work whose end cannot be proven.** If the Worker cannot say whether a tool or a command Hook has ended, the cancel stays open and the control plane keeps repeating it, as in Sessions without Hooks.
- **Mixed versions.** An older Harness behaves as today. A newer Harness with an older Java server cannot ask for the owner of a Shell command. A Turn with one stays blocked if the Session has Hooks, MCP servers or settings that were changed after its creation. A request saved by a newer Harness is ignored by an older one.
- **Rollback.** No schema or format changes, so a rollback only brings today's behaviour back.

## 7. Validation and acceptance

Acceptance for each step, in unit tests and in one integration test with real processes:

- **Step 1.** For each blocked row in §1, a cancel ends the Turn as `cancelled`, and the next message completes. Measured with the Hook still running at the time of the cancel, this took 0.5 s or less; with a Shell command still running, about 2 s or less, and the command was gone afterwards. A tool that cannot be interrupted keeps the cancel open until it ends; the next repeat then finishes it, at most about a minute later (§4.1). No Hook and no tool runs again. A repeated cancel gets the same answer. The refused report is sent once.
- **Step 2.** Both reply rows for Hooks, the Stop continuation, and both reply rows with MCP complete with one reply and no old text. A Turn whose `Stop` or `MessageDisplay` Hook had started (including a reply after a tool) is not requested again.
- **Step 3.** A Turn with a running `UserPromptSubmit` Hook completes, each Hook runs once, and the request contains the context of `SessionStart` and `UserPromptSubmit`.
- **§4.4.** For a Shell command that ended after the crash and before the takeover, a cancel ends the Turn, the next message completes, and the Session closes. Without Hooks the Turn ends as `cancelled` by itself. A command whose leftover child holds the output stays "unknown".
- **Step 4.** The rows with a running tool complete, with Hooks alone and with Hooks and MCP servers. Each tool runs once, and so do `PreToolUse`, `PostToolUse` and `Stop`. Measured with real processes, times from the crash:

  | Case                                                                 | main                                                        | Step 4                                                    |
  | -------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------- |
  | Shell command that ended before the takeover                         | blocked; before §4.4, a cancel had not finished after 100 s | completed after 9–12 s                                    |
  | Shell command, file write or MCP tool still running                  | blocked                                                     | completed 1–2 s after the tool ended                      |
  | Shell command or file write that ran for more than 135 s             | blocked                                                     | completed                                                 |
  | Shell command that reached its own time limit after the crash        | not measured                                                | completed, and the model was told about the limit         |
  | Broker not reachable for 6 s, during the takeover or during the wait | not measured                                                | completed                                                 |
  | Drain that reached its limit instead of a crash                      | blocked                                                     | completed                                                 |
  | Second Harness killed or stopped while it waited                     | not measured                                                | completed by the third Harness                            |
  | Cancel during the wait, Shell command running                        | step 1                                                      | finished in less than 1 s, next message completed         |
  | Deadline of the Turn during the wait                                 | not measured                                                | tool stopped, Turn failed with the deadline as its reason |
  | Next message on another Harness after the recovery                   | not measured                                                | completed                                                 |
  | Closing the Session after the recovery or the cancel                 | not measured                                                | closed                                                    |
  | Leftover child that holds the output of the Shell command            | blocked, a cancel does not finish                           | waits for 630 s, then the same                            |

- **All steps.** The rows that complete today still do, after SIGKILL and after a drain that reaches its limit. The number of transactions per Turn does not change.

Each condition gets a test that fails when the condition is removed.

## 8. Open questions

1. **Shell commands in Sessions without Hooks.** After a crash a running command is stopped and the Turn ends as `cancelled`. Step 4 could let these Turns continue in the same way. This design leaves them as they are, to keep the change small.
2. **`Stop` Hook running.** The Hook's saved input contains the text of the reply, but not its thought parts. Finishing the Turn from it would save a model call and lose the thoughts.
3. **`PreToolUse` Hook running.** If the journal has no intent for the tool, the tool never started, and the model could be told so.
4. **Crash between the reservation and the journal.** The Harness reserves an execution in the Broker before it records the intent in the journal. The window between the two was 14–52 ms for each tool call. What a loss in this window does depends on the Session:
   - With Hooks alone, nothing ends the reservation. The Turn can be cancelled, but the next message is refused, because the Runtime Session stays busy.
   - Without Hooks and MCP servers, or with both, the new Harness uses the reservation and runs the approved command. A cancel has no effect until the command has ended.

   This needs its own fix.
