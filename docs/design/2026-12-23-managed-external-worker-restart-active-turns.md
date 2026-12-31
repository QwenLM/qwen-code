# External worker restart while a Turn is active

[English](2026-12-23-managed-external-worker-restart-active-turns.md) | [简体中文](2026-12-23-managed-external-worker-restart-active-turns.zh-CN.md)

Status: Part A and Part B are implemented.

## Problem

[Reattach the original external Workspace worker](managed-external-reattach.md) covers a worker that restarts in place while no Turn is active. A Turn that is waiting for an approval, or running a command, is not covered.

Each case below was run once on the merged code of #22185, with a real worker and Harness and MySQL 8.4. The worker was killed and started again with its original boot document.

| Turn when the worker restarts        | Execution record | Turn                                        | After a cancel                                                       |
| ------------------------------------ | ---------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| MCP call waiting for an approval     | `UNKNOWN`        | Stays `RUNNING`                             | Still `CANCELLING` after 25 seconds (measured in an earlier run)     |
| `write_file` waiting for an approval | None             | Parked as `hosted_harness_recovery_blocked` | `CANCELLED` within 1 second, but the next message did not start in 8 |
| Shell command running                | `UNKNOWN`        | Parked as `hosted_harness_recovery_blocked` | Still `CANCELLING` after 18 seconds                                  |

Two more results came from the Shell case:

- **One `UNKNOWN` record blocks every Session on the shared worker.** Another Session's `write_file` ended as `not_started` with "Shared Workspace dispatch slot is blocked by unresolved UNKNOWN execution". In the code the same rule also blocks reads. Only a record that becomes `SETTLED` or `ABANDONED` clears it, and a restarted worker provides the evidence for neither.
- **The command outlives its worker.** The Shell command finished normally after its worker was killed.

## Causes

1. **A definite refusal is stored as an unknown outcome.** The restarted worker answers `409 managed_context_unavailable` before it records or starts the call. The dispatcher turns every dispatch error into `UNKNOWN`.
2. **The Harness prepares the worker only when a Turn starts.** After an approval it continues with contexts, file history, extension packages and MCP connections that the new process does not have.
3. **Nothing can prove what happened to a call of the previous process.** The new process answers `unknown` for it, as it would for any call it has never seen. `ABANDONED` needs a `LOST` binding, and an in-place restart keeps the binding. The worker records its Shell process groups in a ledger file, but the new process overwrites that file when it starts.

## Goals and non-goals

- A Turn that was waiting for an approval continues after a restart, and the approved call runs at most once.
- A call that was running ends its Turn with an outcome reported as unknown, and other Sessions can use the worker again.
- A call whose outcome is unknown is never sent again and never reported as "not started".
- Not a goal: keeping a running command alive across a restart, or recovering its output.
- Not a goal: changing other Runtime providers.

## Part A: calls that never started

**A1. Store a definite refusal as `not_started`.** For an external Workspace, the dispatcher settles the record as `not_started` instead of `UNKNOWN` in exactly two cases:

- The worker answered execute with `409 managed_context_unavailable`. A call is sent at most once, and the worker gives this answer before it records the call.
- The TCP connection could not be opened, so no byte was sent. This covers calls made while the worker is down. This case follows from the code and was not reproduced.

Every other error keeps `UNKNOWN`, including a timeout, a reset connection and an unreadable answer.

**A2. Prepare the worker again inside the Turn.** For an external Workspace, the Harness repeats the preparation of the Turn start: acquire the Runtime, restore extension packages and Hooks, and register the Shell publisher. It does this at two points:

- After an approval wait, before the approved batch is dispatched.
- After a call was not started for one of the reasons in A1, before the next model request that needs MCP and before the next batch.

The requests are idempotent, so a worker that did not restart is unchanged. If they fail, the Turn continues: a worker without the context refuses each call before it starts.

The saved file history is bound again only when the worker refuses to prepare a file change because it does not know the Session or its history. If the worker cannot be prepared or reached, the `write_file` and `edit` calls of that batch are refused and the Session is not blocked. To make this safe, the control plane reports a connection that never opened with its own code, `managed_runtime_unreachable`. Any other failure of the preparation still requires recovery.

An approved file or Shell call then runs normally. An approved MCP call belongs to a connection that no longer exists, so it ends as `not_started`, and its result tells the model to call the tool again. The Harness reconnects before the next model request. The new call asks for approval again. Moving the approval to a new connection is rejected: the user approved a call on a specific server configuration, and that check should not be weakened for a rare case.

## Part B: calls that were running

`ABANDONED` already means "the outcome can never be observed", and the Harness, cancellation and the shared slot already accept it. It is safe when three things are true:

1. The process that ran the call is gone.
2. The commands it started are gone.
3. The current process will never start the call, even if a delayed request arrives later.

Part B covers workers that run extension packages, because only their ledger survives a restart. It lies in the extension cache directory. Other external workers keep it in a directory that each process creates anew, so their calls stay `UNKNOWN` as today.

**B1. The new process stops what the old one left.** Each process writes a ledger file of its own, so it no longer overwrites the previous one. At its start, a worker checks every earlier ledger in this order:

1. The earlier worker process must be gone. If it may still run, for example because two workers were started by mistake, its commands are left alone.
2. The worker stops each recorded process group and confirms that it is gone. It uses the existing identity checks, so a reused process ID is not killed. It does not touch the recorded worker group, because that group belongs to the host. Extension processes have their own owner records, and the same rule applies to them.
3. No call may be left between its start and its record. A worker names a Shell call in the ledger before it starts the command, and replaces the name with the process group afterwards. If a kill leaves only the name, the command may still run and nothing tells which one it is.
4. The worker deletes the ledger. A ledger that is unreadable or not proven stays on disk, and the next start checks it again. Extension processes are still stopped in that case, as long as every earlier worker is proven to be gone.

A worker that shuts down normally ends its calls and its commands. It then marks its ledger as closed instead of deleting it, and a closed ledger is proof by itself. The worker offers proof when every earlier ledger is proven and there was at least one. Without an earlier ledger it cannot tell the first start from a lost cache directory, so it offers none.

Stopping the commands matches a normal shutdown, where the worker already kills them. Their output is lost either way.

**B2. The worker fences the call.** The Broker sends a new request, only while it reconciles a record that is already `UNKNOWN`. If the current process does not know the call and B1 succeeded, the worker stores a refusal for that call ID and answers `lost`. A later execute with that ID is refused. Status keeps its present meaning, because it is also polled right after a dispatch, when the original request may still arrive.

**B3. The Broker stores `ABANDONED`.** The transition accepts the `lost` answer from the same binding and generation as a second kind of evidence, next to a `LOST` binding. The existing evidence column holds its identity, so the schema does not change. The shared slot is then free.

An older worker does not know the request, and the record stays `UNKNOWN` as today.

The check runs when a call of another Session finds the shared slot blocked, and when the affected Turn is cancelled.

**B4. A cancel ends the Turn.** The Harness that ran the call has blocked its Session, because the outcome was unknown. Until now it refused to cancel such a Turn even after the Broker had given the call up. The load that precedes the cancel already reads the state of every call. When all of them are known, the cancel may now settle the Turn. The stop is still checked against the Broker first. The Session can then be used again or closed: the close accepts [a call that was given up](workspace-profile-lifecycle.md#calls-that-were-given-up) on this proof.

Five limits remain:

- In a Session with Hooks, the cancel ends the Turn only once none of its Hooks is pending, as described in [the recovery of Turns with Hooks](2026-12-24-hosted-hook-turn-recovery.md). Until then the Turn stays `CANCELLING`. Other Sessions are not affected.
- A command that moved itself into a new session (`setsid`) is not in the recorded group, so it is not stopped, as in a normal shutdown today.
- A worker that is killed in the short time between the start of a command and its record leaves its calls `UNKNOWN`, as today. Later restarts of the same binding generation then offer no proof either.
- A worker with `QWEN_MANAGED_HOOK_CGROUP_ROOT` offers no proof. It can run background commands, and these run in cgroup units that the ledger does not name.
- The extension cache directory must survive as long as the binding. If it is lost and the worker is restarted twice, the second start proves only what it can see.

## Decision: a worker replaced in another container

B1 proves that the old processes are gone only within the same process namespace. A new container cannot see processes of the old one, and a process group that it cannot see looks the same as one that is gone.

Part B therefore offers proof only within the namespace that wrote the ledger. A container is replaced only while no tool is running on its worker, so there is no unknown outcome to resolve. If it is killed and replaced while a tool is running, the record stays `UNKNOWN` as today. The ledger names its namespace, the boot of the host and the process namespace of the worker, so that a new container does not take missing process groups as proof. A restarted container also gets a new namespace. A closed ledger is accepted from any namespace, because the old worker itself ended everything before it wrote the mark. A container that is stopped normally therefore does not take the proof away from later restarts. A container that is killed does: its ledger stays unproven for the rest of that binding generation. The same holds for a ledger of an older version, which names no namespace.

The alternative is to require that the old container has stopped before the new one starts, and to accept that as proof. It is rejected because the worker cannot check it: if the requirement is broken, a leftover command could write while another Session works.

## Delivery

Part A and Part B are separate pull requests. Part A comes first: it covers approvals and adds no worker request. Each pull request updates the limits listed in [the reattach design](managed-external-reattach.md).

## Validation and acceptance

Extend the existing External worker restart integration test on MySQL:

- File write waiting for an approval: after the restart and the approval, the file is written exactly once and the Turn completes.
- Shell command waiting for an approval: after the restart and the approval, the command runs exactly once.
- MCP call waiting for an approval: the call ends as `not_started`, the tool effect does not run for it, the same Turn can call the tool again, and the next message is accepted.
- Shell command running (Part B): the command is stopped, the record is `ABANDONED`, a cancel ends the Turn, with and without Hooks, that Session runs its next Turn, and another Session can write. The Session then closes while a command of the other Session is running, and the record stays `ABANDONED`.
- The proof is missing (Part B): with an unreadable ledger, a ledger from another namespace, or a process group that cannot be confirmed as gone, the record stays `UNKNOWN`.

Unit tests cover a worker that is down during a dispatch, that a timeout and a reset connection stay `UNKNOWN`, and that other providers are unchanged. For Part B they also cover that a fenced call ID is refused later, and that a reused process ID is not killed.
