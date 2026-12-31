# Background Shell and Monitor on external Workers

[English](2026-12-30-managed-external-background-work.md) | [简体中文](2026-12-30-managed-external-background-work.zh-CN.md)

Status: accepted and implemented (#23420), on by default for external Workers. Date: 2026-12-30. Code facts were checked against main (`eda2fe932b`). Issue: #23129.

## Problem

On an external Worker that runs extension packages, the model cannot start a background command or a Monitor. It gets this answer instead: "Background commands and Monitors are unavailable on this Worker. Run the command in the foreground instead." So it cannot start a dev server, a watcher or a long build and go on with other work.

This design covers Sessions with the `hosted-workspace-shell/1` profile, the `external-workspace` provisioner and extension packages in `developer-process-group` mode. The refusal has two reasons: nothing on such a Worker supervises a process that outlives its call, and the Worker cannot reach the Harness to deliver the output.

A prototype with real processes showed that most of it works with existing parts. One case stayed open: after an in-place restart of the Worker the command is gone, but its task stays `running` and the Session does not close.

## Terms

- **Run:** one background Shell or one Monitor.
- **Start call:** the tool call that started the run. It ends as soon as the process has started.
- **Process row:** the Broker's row `<start call>:process` in `ma_tool_execution`. It stays `PREPARED` as long as the process lives, and holds the Runtime.
- **Record:** the `child_run` or `monitor_run` in the journal of the Session. The user sees the task from here.
- **Staged entry:** a piece of output, a Monitor observation or the end of a run that the Broker has stored and the Harness has not applied yet.

## Current state

The [Worker-owned observation design](2026-11-19-managed-runtime-owned-observation.md) (3b, #17953) is implemented and off by default. The Worker numbers everything a run produces and keeps it in an outbox. The Broker pulls the entries through the connection it already has, stages them in `ma_runtime_stage`, and the Harness applies them. An external Worker therefore does not need to reach the Harness.

The [restart design](2026-12-23-managed-external-worker-restart-active-turns.md) is implemented for foreground calls. A new Worker process stops what the old one left, proves it with the ledger, and refuses the old call for good. The Broker then stores the call as `ABANDONED`.

These gaps remain:

| #   | Gap                                                                                                                                                                                                                           | Where                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | Background processes need a cgroup. Without one, the Worker refuses to start them.                                                                                                                                            | `managed-context-worker.ts:938`, `managed-runtime-tool-executor.ts:2230`               |
| 2   | The Harness and the Broker refuse the call by the profile, not by what the Worker can do.                                                                                                                                     | `hosted-workspace-tool-turn-detached.ts:20`, `RuntimeDispatchPayloadAdmission.java:93` |
| 3   | A resident Harness never reads staged entries. It does so only while it loads a Session, and it skips this when a Turn is unsettled.                                                                                          | `session-open.ts:3825`                                                                 |
| 4   | A stop or a status request settles the process row as soon as the Worker answers `exited`. The puller only looks at `PREPARED` rows, so output that was not pulled by then can be lost, for example when the Broker restarts. | `RuntimeExecutionRecovery.java:362`, `JdbcRuntimeStageStore.java:110`                  |
| 5   | A restarted Worker answers `missing` for a run of the old process. The Broker only waits and asks again. The path to `ABANDONED` accepts only `UNKNOWN` rows, and a process row is `PREPARED`.                                | `RuntimeObservationCoordinator.java:574`, `ToolExecutionRecord.java:408`               |
| 6   | The close requires exit evidence for every run. A run that was lost has none, so the Session could not be closed even with an `ABANDONED` row.                                                                                | `WorkspaceProfileLifecycleVerifier.java:253`                                           |

## Goals and non-goals

- A background command keeps running after its Turn, and later Turns work normally meanwhile.
- Its output is saved while it runs. The user can see its state and cancel it.
- Closing the Session stops the command and saves its last output.
- A Monitor reports its events to the Session, as on other Workers.
- After a restart of the Worker, or after its container is gone for good, every run ends in a final state. It is never started again, and the Session can close. [Limits](#limits) names the exceptions.
- A Worker without the new support keeps refusing with today's message.
- Not a goal: keeping a command alive across a restart of the Worker. Its pipes end with the old process.
- Not a goal: telling the model that a background Shell has ended. This is the same on other Workers.
- Not a goal: suspending a Session that has background work on an external Worker. The Session stays resident, as it does today without 3b.
- Not a goal: the external foreground-Shell placement and the files-only profile. They keep their restrictions.

## Design

```
Worker process                       Server (Broker)                   Harness
command in its own process group
  -> output, events, end
  -> outbox, numbered 1,2,3...  <--  pull  -> ma_runtime_stage  <--  read and apply -> journal
ledger names the group               process row                      record of the run
```

### 1. The Worker runs the command in its own process group

A second supervisor stands next to the cgroup supervisor, with the same operations: start, stop, and wait for the end. The registries, the capture and the Monitor watcher stay as they are.

- **Start.** The Worker starts a small launcher as the leader of a new process group. The launcher is a shell that waits for a line on file descriptor 3. The Worker writes the group into its ledger and then lets the launcher replace itself with the command (`exec`), so the exit code and the signal are those of the command. If the group cannot be written, or if the Worker dies first, the launcher exits and the command never ran. Extension processes on this profile already wait in this way. Their launcher does not pass on the exit signal, so it cannot be used unchanged.
- **End.** A run ends when its first process has exited **and** its process group is empty. A child that stays behind in the group keeps the run alive, as with a cgroup.
- **Stop.** The Worker sends `SIGTERM` to the group, waits up to 5 seconds, sends `SIGKILL`, and confirms that the group is empty. It uses the identity checks of the ledger, so a reused process ID is not killed.

The groups are in the same ledger as the foreground commands. A restarted Worker therefore finds and stops them without any new code. The ledger recognizes a group by a process that is at least as old as its entry. When the first process of a run has ended, only younger ones may be left, so the Worker renews the entry every 5 seconds while the group lives.

A command that leaves its group with `setsid` is not found and can survive a stop. This was accepted for this profile, and it is already true for foreground commands.

### 2. The Broker always pulls the output

On an external Worker a run is always in the held mode of 3b: the Worker keeps the entries until the Broker has pulled and stored them. The Harness does not register its publisher for background work there. The publisher listens on the loopback address of the Harness, which means nothing on another machine.

If the Broker is away, the outbox fills up to 8 MiB for each run, and up to 64 MiB for all runs of the Worker together. Then the command is paused at its pipe. Nothing is lost silently. Two exceptions keep one Session from holding up another:

- An empty outbox always takes one entry, so a run goes on as soon as its own output is pulled.
- A stopped run answers only to its own 8 MiB, so it keeps its last lines when other runs fill the Worker.

The Broker looks once a second for the runs to pull. It takes all runs on external Workers. Before, it took the first 256 of all runs in the database, always in the same order. A run behind them would never have been pulled, so it could not end and its Session could not close. For other Workers the limit stays, because their runs do not depend on the pull while a Harness holds them.

The Worker saves a small piece of output once the command has been quiet for 250 ms. A command that never pauses used to wait until 128 KiB were full, which can take minutes, and a restart would lose all of it. The Worker now waits 5 seconds at most. This applies to every Worker that keeps its own observations.

### 3. Only the last entry ends a run

On an external Worker, the process row is settled only by the staged last entry of the run, in the transaction that stores it. An `exited` answer to a stop or a status request does not settle the row any more. It makes the Broker pull at once, and the request waits for the row for a limited time. If the row does not settle in time, the stop counts as unproven and can be repeated, as today.

This closes gap 4: when the row is settled, all output that the Worker still had is stored. Other Workers keep today's behavior.

### 4. The Harness reads staged entries while a run lives

While a Session has a run on an external Worker that is not finished, its Harness asks the Broker for staged entries, applies them in order and acknowledges them. It uses the existing requests and the existing code that applies entries.

- **When.** Every second while output arrives, up to every 5 seconds when nothing does. A cancel goes from the server to the Broker and the Harness is not told, so the next regular read applies its end. A close stops the runs itself and then reads once more, after the Broker has confirmed that every process row has ended. The measurements in [Acceptance](#acceptance) confirm or correct these values.
- **Start.** Reading starts when the record has its start receipt, and stops when no such run is left. A Session without background work causes no extra requests.
- **After a takeover.** The next Harness starts reading after it has recovered an unsettled Turn. Today it would skip the entries in this case (gap 3). A killed Harness keeps its Sessions until its boot lease of 60 seconds lapses, so what a run writes in this time appears about a minute late. The Broker goes on pulling and storing it.
- **When the Broker is unavailable.** Opening a Session with a live run asks the Broker which Worker it has. If the Broker cannot say, a Session with an unsettled Turn still opens, as it does today. The Harness asks again every 5 seconds and starts reading once it gets an answer. Without an unsettled Turn, the open needs the Broker for other reasons and fails during an outage, also as today.
- **During a stop.** The Harness keeps reading while it waits. The Broker does not pull the runs of a Session whose staged bytes are at the hard limit, so nobody would fetch the last entry otherwise.

### 5. The Worker restarts in place

1. **The new process cleans up.** It stops the groups of the old process and proves that they are gone. This exists already.
2. **The Broker asks to give the run up.** When the answer to a pull is `missing`, the Broker sends the existing `fence` request for this run. It does so only if the start call has ended (`SETTLED` or `ABANDONED`). Before that, the start request may still arrive.
3. **The Worker answers.** With the proof, it refuses the call for good and answers `lost` with an evidence ID. Without the proof it answers `unknown`. Then nothing changes, and the Broker asks again later.
4. **The Broker stores it.** The process row changes from `PREPARED` to `ABANDONED` with this evidence ID. This is a new transition. It is allowed only for the process row of a background run, and only for the Broker that holds the pull claim of the binding.
5. **The Harness learns it.** The answer that lists the staged entries gets a new field, `givenUp`. It names the runs of the Session whose process row is `ABANDONED` with proof that nothing of them can still write. This is the same check that the close uses.
6. **The Harness ends the record.** It applies the staged entries of the same answer first. Then it ends the record as `failed`, with the existing reason `process_failed` for a Shell and `watch_failed` for a Monitor. The output stays readable up to the last stored entry.

The start call itself is not affected. Its result was saved long before, and nothing is started again.

A restarted Broker does not know the way to the Worker until a request needs it. The run goes on without requests, so the Broker that holds the pull claim attaches to the Worker itself, and tries again every 15 seconds.

The last output manifest of a lost run stays open. Its running digest ended with the old process, and no other process can continue it.

### 6. The container is gone for good

When the provider confirms this, the Broker already changes every unfinished row of the binding to `ABANDONED`, including the process rows ([termination design](2026-12-27-managed-external-worker-termination.md)). Steps 5 and 6 above then end the records. Staged entries belong to the Session and not to the container, so what was already pulled is not lost.

Until now the provider was asked only after a request had failed. A quiet background run sends no request, so nobody would notice the loss. The Broker therefore also asks when it cannot pull from an external Worker, at most once in 10 seconds for each binding.

Without the confirmation, the run stays `running` and the Workspace stays blocked, as today.

### 7. Cancel and close

- **Cancel one run.** The path is the same as on other Workers. The Broker sends the stop, pulls the last entry (section 3), and the Harness ends the record as `cancelled`.
- **Close.** The close stops all runs, waits until every process row is `SETTLED` or `ABANDONED`, reads the staged entries with its lifecycle claim, ends the records, and releases the Runtime. #23162 already lets a closing Harness read staged entries. But the check also asked for the right to execute in the Workspace, which a Session that is giving its resources back no longer has. Reading its own output needs only the claim, so only the claim is checked now. The close skips this read when no run is left, and a server without the route counts as having no entries. Any other failed read stops the close, which the server then retries, because going on could lose the last output.
- **The check of the close.** Today it wants exit evidence for each run. The new rule: a run whose process row is `ABANDONED` with proof owes no exit evidence and no final manifest. Its record must be ended as in section 5. The only exception is a record without a start receipt, which says no more than that the start was sent (see [Limits](#limits)). Today the check refuses every record in this state. This extends the rule for [calls that were given up](workspace-profile-lifecycle.md#calls-that-were-given-up) to background runs, and that document changes with the code.

### 8. Monitor

A Monitor uses the same supervisor, outbox and pull. 3b already moved its rules to the Worker: splitting lines, collecting them into one observation, the idle limit and `maxEvents`. An observation reaches the Harness as a staged entry. The Harness commits it together with its notification, and this starts a Turn in an idle Session.

The delay grows by the pull and by the reading interval of section 4.

A Monitor that is lost ends as `watch_failed` and sends no notification, like a watch that fails today (see [Limits](#limits)).

### 9. The Worker declares its support

The Worker names its support in a response header of its answers to the attestation and to the install of a Session context. It already names its incarnation in this way. The body does not change, because older Brokers refuse unknown fields.

The Worker declares support only if all of this is true:

- It runs extension packages in `developer-process-group` mode as an external Worker.
- `QWEN_MANAGED_RUNTIME_OBSERVATION` is not set, or is `1`. No setting is needed to turn background work on. Any other value, such as `0`, `false` or an empty one, turns it off, so a typo never turns it on.
- Its ledger can give the proof of section 5. This excludes a Worker with `QWEN_MANAGED_HOOK_CGROUP_ROOT`, which gives no proof today.

The Broker keeps the latest declaration in memory with the connection. It is not saved with the binding, because another version of the Worker can start in the same place. The Broker admits background calls to a Worker that declared its support, and adds `backgroundWork: true` to the acquire answer for the Harness.

Both switches of 3b keep their meaning for other Workers, where they stay off by default: `QWEN_MANAGED_RUNTIME_OBSERVATION=1` lets the Worker own the captures, and `qwen.managed-agent.runtime-observation.enabled` allows Sessions with background work to be suspended. Neither is needed for an external Worker.

The Harness refuses a background call when the field is missing. It checks this again when an approved call resumes. The tool declarations never depend on the Worker, because a saved approval is compared with them.

| Harness | Server | Worker          | Background call                                      |
| ------- | ------ | --------------- | ---------------------------------------------------- |
| old     | any    | any             | Refused by the Harness, today's message              |
| new     | old    | any             | Refused by the Harness, because the field is missing |
| new     | new    | old, or set `0` | Refused by the Harness, because nothing was declared |
| new     | new    | new             | Runs                                                 |

If an older Worker starts in the same place between the acquire and the call, it refuses the start itself, and the call ends as not started.

### 10. Several Sessions share one Worker

- A stop names one run, and the Worker checks that it belongs to the Session. A close stops only the runs of its Session.
- A process row in `PREPARED` does not take the shared dispatch slot, so a running background command does not block other Sessions. This is already the case.
- The limits per Session stay: 8 background Shells and 4 Monitors.
- A restart of the Worker ends the runs of all its Sessions. Each run is given up on its own.

### 11. Is a Worker still in use?

A platform that deletes idle containers must be able to ask whether work is still running. The server answers, because it holds the process rows of all Sessions, also when the Worker cannot be reached.

`GET /internal/managed-ops/v1/runtime/work?provisionRequestId=…` with the operator credential answers `{capturedAt, provisionRequestId, runningToolCalls, backgroundRuns}`. The platform already stores the `provisionRequestId`, and this ID names exactly one Runtime generation. A tool call with an unknown result counts as running, because it may still be. An ID that the server does not know gets `404 runtime_not_found`, never zero.

The answer describes one moment. A command can start right after it. A platform that deletes the container anyway confirms the termination, and the runs then end as in section 6.

This is needed before production use, not before the other parts.

### What the user sees

| Situation                                 | Task                                                                           | Session                                  |
| ----------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------- |
| Command runs                              | `running`, output grows                                                        | Takes the next message                   |
| Command ends                              | `completed` with its exit code, also if it is not 0                            | No message to the model                  |
| User cancels                              | `cancelled`, last output saved                                                 | Not affected                             |
| Server or Harness restarts                | Stays `running`, missing output is added later                                 | Goes on                                  |
| Worker restarts in place                  | `failed`, output up to the last stored entry                                   | Next message works, and it can be closed |
| Worker is told to exit                    | `cancelled`, all output, if there was time to pull it; else as after a restart | As after a restart                       |
| Container is gone for good, and confirmed | `failed`, output up to the last stored entry                                   | Next message works in the next container |
| Worker is away and nothing is confirmed   | Stays `running`                                                                | Tools wait or fail as today              |

## Alternatives

- **Require a cgroup in the container.** It would find commands that use `setsid`. Rejected, because many platforms do not give a container the right to manage cgroups, and foreground commands on this profile use process groups already.
- **Let the Worker push to the Harness.** Rejected, because it needs a network path and a credential from the Worker to every Harness. The pull uses the connection that exists.
- **Let the new Worker process take over the old command.** Rejected. The pipes and the running digest of the output are lost with the old process, so the output would have a gap that nobody can see.
- **Let the Broker store an artificial last entry for a lost run.** Then the Harness would need no new field. Rejected, because the Broker would have to know whether the Harness has already applied it: staged entries are deleted after they are applied, and the entry would be created again and again. The process row is a lasting fact and can be read as often as needed.
- **A new task state or reason for "lost".** Rejected for now. The set of values is closed, and an older Harness or server refuses a record with an unknown value. `failed` is correct for the user: the command did not finish.
- **Mark the run as lost after a timeout.** Rejected. A Worker that does not answer may still run the command.
- **Allow `failed` for a record without a start receipt.** It would give a final state to a run that was lost during its start call. Rejected for now, because every reader of the records would have to be updated first, and the window is short.
- **Let the Worker answer whether it is in use.** It would also see commands while the server is away. Rejected, because the question matters most when the Worker cannot be reached, and only the server knows the runs of all Sessions then.

## Limits

- **`setsid`.** A command that leaves its process group can survive a stop, a close and a restart.
- **Output at the moment of a loss.** What the Broker had not pulled yet is lost. This also applies to a normal stop of the Worker, which stops its background commands and then exits without waiting for the last pull.
- **Length of the output.** One output stream holds up to 16,384 pieces, and later output is not saved. A command that never pauses reaches this after about 22 hours, and one that prints a line every second after 4.5 hours. The limit comes from 3b and applies to every Worker that keeps its own observations. The command itself goes on.
- **No proof after a restart.** The run stays `running` and the Session cannot close, as for a foreground call today. This happens if the ledger is lost or unreadable, if the old container was killed and a new one started under the same identity, or if the Worker was killed between the start of a foreground command and its entry in the ledger. One such entry takes the proof from all runs of that Worker.
- **A restart during the start call.** If nobody knows whether the command had started, the record has no start receipt, and the rules of the record do not allow `failed`. It keeps its state from before the start, which is not a final one. The same happens on every Worker when a new Harness takes over during the start call. The Session can still close, because the process row has the proof and the check of the close accepts this case (section 7).
- **A lost Monitor sends no notification.** The model may wait for an event that can no longer come. The user sees the failed task.
- **The Harness is gone and nobody uses the Session.** A run that is lost then stays `running` in the task view until the next message or the close loads the Session.
- **Update and rollback.** An older Harness reads staged entries only at a load and does not know `givenUp`. Update the Workers last, so that no run starts while an older Harness can still take its Session over. Roll the Harness back only after the background runs have ended. To stop new ones, restart the Workers with `QWEN_MANAGED_RUNTIME_OBSERVATION=0`, which also ends the runs they have. The same rule exists for 3b.
- **Memory.** The limit of 64 MiB for one Worker is a soft one. Each run can add one entry to it, and a stopped run its own 8 MiB. A last batch whose acknowledgement got lost, for example because the server stopped at that moment, stays in the Worker until it restarts. That is at most 512 KiB for a run.

## Delivery

The defects of #23127 are fixed (#23162, #23194). The design and its implementation are one pull request (#23420), which left background work off by default. A second one added the limit for all runs of a Worker, lifted the limit of the pull for external Workers, and turned background work on. The parts, in the order of their dependencies:

1. **Worker:** process group supervisor with the waiting launcher, ledger entries, held mode without a registered publisher, declaration.
2. **Server:** admission by declaration, settlement only by the last entry, giving up a run, `givenUp`, the check of the close, and the request for a Worker that is still in use.
3. **Harness:** refusal by declaration, reading while a run lives and after a takeover, ending lost runs, cancel and close.
4. **Failure tests** for the matrix below.

The server and the Harness can be updated in any order, and the Workers last (see [Limits](#limits)). The documents of the profile ([extension execution](2026-11-22-external-workspace-extension-execution.md), [lifecycle](workspace-profile-lifecycle.md), the configuration reference) change in the same pull request.

## Acceptance

With a real server, Harness, external Worker, an extension package with Hooks, and MySQL 8.4. Each case is run for a background Shell and for a Monitor:

- A message during the run completes, and the stored output grows meanwhile.
- A cancel ends the run. The stored output contains every line that the command wrote before it ended, once and in order. This also holds when the Broker restarts during the cancel.
- A close during the run completes and keeps the last output.
- A restart of the server, and a killed Harness with and without an unsettled Turn: the run goes on, and no output is missing or stored twice.
- A restart of the Worker in place: the command is gone, the record ends as `failed`, the output up to the last pull is readable, nothing starts again, the next message works, and the Session closes.
- A deleted container with a termination record: the same, and the next message runs in the new container.
- A Worker that is killed while a background command starts: either the command is in the ledger, or it never ran.
- A restart without proof (unreadable ledger, other namespace): the record stays `running`, and nothing is reported as ended.
- Two Sessions on one Worker: a cancel or a close of one does not affect the runs of the other. After a restart of the Worker, the runs of both end.
- An older Worker, an older server, and a Worker with background work turned off: the call is refused with today's message, and the Turn goes on. An approval that was saved before is still valid.
- A Monitor starts a Turn in an idle Session, exactly once for each observation.
- Other Runtime providers and foreground commands behave as before.

Tests with two Brokers cover that only one of them gives a run up, and that a run whose last entry is already stored is never given up.

Measured and reported: the time from an output line to the stored output, from a cancel to the end of the task, from the restart of the Worker to the end of the task, and the database statements per second for a Session with one quiet run.
