# When the container of an external Worker is gone for good

[English](2026-12-27-managed-external-worker-termination.md) | [简体中文](2026-12-27-managed-external-worker-termination.zh-CN.md)

Status: accepted. The Broker part (sections 1 to 3 and 5) is implemented. The Harness part (section 4) exists only as a prototype. See [Results](#results).

## Problem

An external Worker runs in a container that the deployment owns. The container can be deleted at any time: by an idle clean-up, by a platform fault, or by an operator. The Workspace files are on durable storage and survive. The Sessions do not.

The table shows main (`eeb5c77bfb`), measured with a real server, Harness, Worker and MySQL. Two Sessions share a Workspace. The container is killed, and the provider answers `GONE` from then on.

| Situation                   | Session that used the container                                      | Other Session of the Workspace | New Session                              |
| --------------------------- | -------------------------------------------------------------------- | ------------------------------ | ---------------------------------------- |
| No tool was running         | The next message fails                                               | Not measured                   | Its message is accepted, then never runs |
| A Shell command was running | Its Turn stays `CANCELLING` after a cancel, for the whole 60 seconds | The next message fails         | Its message is accepted, then never runs |

So one deleted container makes the Workspace unusable for good, even if nothing was running in it. There is no way back that keeps the Sessions. For durable storage there is no retirement action, and the action for ephemeral storage refuses as long as an idle Session exists.

## Causes

1. **`GONE` proves too little.** The provider may answer it for a Worker that is stopped, absent or not the expected one. The old process could still write. The Broker therefore blocks the Workspace and never replaces the Worker, which is right for this answer.
2. **There is no way to say more.** The provider that deleted the container knows that nothing in it can write any more. The contract has no field for this.
3. **The Broker could not use the proof.** It already has a path from "Runtime lost, writers stopped" to a new generation, which is used after a trusted reboot of a local Runtime. For an external Workspace this path refuses to release the storage.
4. **A Session stays tied to its first container.** Its extension packages, MCP connections and Hooks are recorded with the generation of the Runtime on which they were installed. A new generation alone does not help this Session.
5. **Nobody asks.** The provider is only asked when a Session acquires the Runtime. A running Turn does not notice the loss, and neither does its cancel: both were watched for 45 to 50 seconds.

## Goals and non-goals

- After the provider confirms the end of a container, every Session of the Workspace (except a child Session bound to one exact generation) works again with its next message, on a new container and the same files.
- A command that was cut off is never started again. Its result is reported as unknown.
- A Turn that was running can be cancelled, and the Session can be used afterwards.
- Without the confirmation, nothing changes.
- Not a goal: a container that is paused or not reachable. It may come back and write.
- Not a goal: ephemeral storage. Its files are lost with the container, so a silent change to an empty Workspace would be wrong.
- Not a goal: session-isolated external Workspaces and the external foreground-Shell placement. They are bound to one Session rather than shared durable storage, so termination records are refused and the out-of-band ask does not run for them.
- Not a goal: a container that restarts under the same identity. [The restart design](2026-12-23-managed-external-worker-restart-active-turns.md) covers it.

## Design

### 1. The provider confirms the termination

`observe` may add a `termination` record to `GONE`:

```json
{
  "protocolVersion": 1,
  "state": "GONE",
  "termination": {
    "provisionRequestId": "<from the provision request>",
    "runtimeIncarnation": "<from the boot document of that request>",
    "terminationId": "<the provider's own ID, for the audit>"
  }
}
```

The Java interface and the HTTP route return the same document. The provider may send the record only if all of this is true:

- The platform has confirmed that the container and all its processes are gone. A delete request that was only accepted is not enough.
- The container cannot be resumed. A paused container is not terminated.
- Nothing will start again under this identity.

The provider keeps giving the same answer as long as it is asked, so it has to store the two IDs and the termination.

The Broker trusts this record because it already trusts the same authenticated provider to create the Worker and to say which endpoint is the right one. A wrong record is dangerous: two containers could then write to the same files. For this reason the record is a separate, explicit statement and not a new meaning of `GONE`.

[The restart design](2026-12-23-managed-external-worker-restart-active-turns.md) rejected "the old container has stopped" as proof, because the new Worker cannot check it. Here the statement comes from the side that deleted the container.

### 2. The Broker frees the Workspace

The Broker accepts the record only if both IDs match the saved binding, and only for a shared Workspace on durable external storage. Anything else is a conflict, as today.

It then stores the existing two facts, "the Runtime is lost" and "its writers have stopped", and uses the existing path:

1. Calls without a result become `ABANDONED`. Calls with a result keep it.
2. The storage is released. This is the one refusal that has to be lifted, under the same locks and checks as for the other kinds of Runtime.
3. The binding becomes `RELEASED`. The next acquire creates a new generation with a new container.

A container can also be gone before it ever answered. Then the request that started it fails for good, and the next request starts another container. So a container that can never start is not started again and again for one request.

### 3. The Broker gives one answer about a terminated generation

The refusals differ today, and several look permanent. The new rule:

| Request for a terminated generation | Today                               | New                                          |
| ----------------------------------- | ----------------------------------- | -------------------------------------------- |
| Acquire, extension control          | Several different conflicts (`409`) | `503 runtime_broker_runtime_lost`, retryable |
| Release, drain, hand back the mount | Conflict (`409`)                    | Success: nothing is left to stop             |
| Read or cancel an `ABANDONED` call  | Works                               | Unchanged                                    |

`runtime_broker_runtime_lost` exists already, and the Harness already accepts it when it takes over a Turn.

One answer stays permanent: a child Session that is bound to one exact generation is still refused with `409 runtime_binding_changed`.

### 4. The Harness moves the Session

Before each Turn, the Harness already asks the Worker for the state of the Session's packages, because a Worker can restart in place. If the answer is now `runtime_broker_runtime_lost`, the Harness:

1. acquires the current generation, without naming the old one,
2. installs the same packages in the same versions there, as it does after a restart in place,
3. marks the MCP connections of the old generation as released,
4. opens MCP connections and Hooks under a new owner ID, which is derived from the new binding.

The configuration revision of the Session stays the same. The first idea, a new revision, does not work: the server refuses a configuration change while a Turn is active.

Three other places need the same rule:

- **Close.** A Session that has not moved yet closes without moving. What it held on the old generation counts as released, and no container is started. Nothing in the close needs one: on an external Worker, `SessionEnd` Hooks do not run at the close today, also without a loss.
- **A stopping Harness.** It hands its Sessions over. What a Session held on a terminated generation counts as released here too. In the prototype the Harness retried for the full 45 seconds instead.
- **A Hook that was running.** The Harness waits for the result of this Hook, which nobody can report any more, and refuses the cancel. It has to record the outcome as unknown, so that the Turn can be cancelled.

### 5. The Broker asks when a Worker does not answer

If a request that needs the Worker of a shared (workspace-isolated) external binding fails, the Broker asks the provider about this binding, at most once every 10 seconds. The caller does not wait for this. It covers the wait for a running command, reads of its state, and the cancel. An answer other than a termination changes nothing.

Without this step, a running Turn learns of the loss only when some other Session uses the Workspace.

### What the user sees

- **Nothing was running:** the next message works. It takes longer by the start of the container.
- **A command was running:** the Turn does not continue by itself. After a cancel it ends as `CANCELLED`, and the next message works. The model is told that the outcome of the command could not be observed.

## Alternatives

- **Treat `GONE` as a termination.** Rejected, because existing providers also answer it for a Worker that may still run.
- **Let the host call an action such as "retire this Workspace".** This exists for ephemeral storage. It needs a second call that can get lost, and the host must know the state of the Sessions. The answer to `observe` arrives when it is needed.
- **Replace the Worker after a timeout.** Rejected. A timeout does not prove that the container has stopped writing.
- **Run the command again.** Rejected, because a command can have effects that must not happen twice.

## Limits

- A Session with an `ABANDONED` call cannot be closed. This limit exists today; see [the restart design](2026-12-23-managed-external-worker-restart-active-turns.md). It was confirmed here. The proof that the writers have stopped would allow a later change to lift it.
- A child Session bound to one exact generation stays refused with `409 runtime_binding_changed` and does not re-bind to the replacement generation.
- State inside the container is lost: background processes, and files outside the Workspace.
- If the provider cannot confirm the termination, the Workspace stays blocked, as today.

## Results

These cases ran with a real server, Harness, Worker and MySQL, and with the Broker part as it is implemented. The provider was simulated, and the "container" was a process namespace on the same machine, so the times do not include the start of a real container. Each case ran once or twice.

"Harness of today" is main (`eeb5c77bfb`). "Harness prototype" adds the move before a Turn from section 4, but not the other three places.

| Case                                                               | Harness of today                                                                                                                                                                   | Harness prototype                                                                               |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| New Session after the loss                                         | Its Turn completes after 1 to 3 s                                                                                                                                                  | 4 s                                                                                             |
| Nothing running, existing Session without packages                 | Next message completes after 1.3 s. The second message, the other Session and the close also work                                                                                  | Same code as today                                                                              |
| Nothing running, existing Session with an MCP server and two Hooks | Next message fails                                                                                                                                                                 | Completes after 3.4 s. The second message, the other Session and the close work                 |
| Command running                                                    | Noticed within 3 s without any other Session. The Turn ends within 3 s after the cancel. The command does not run again. The next message works only in a Session without packages | Same, and the next message works in every Session. Close is refused (known limit)               |
| Hook running                                                       | New Sessions work. The Turn cannot be cancelled: it was watched for 90 s                                                                                                           | Not measured                                                                                    |
| Close as the first action after the loss                           | Works for a Session without packages, refused for a Session with packages                                                                                                          | Refused for a Session with packages: this part of section 4 is missing. The other Sessions work |
| `GONE` without a record                                            | The Workspace stays blocked, as before                                                                                                                                             | Not measured                                                                                    |

Tests with H2 and with MySQL 8.4 cover two Brokers that learn of the termination at the same time: they start one new container.

Not tested yet: a real provider with real containers.

## Compatibility

- There is no schema change and no new setting.
- An older server ignores the record and blocks the Workspace, as today. An older provider never sends it.
- With an older Harness and a new server, new Sessions work, and so do existing Sessions without packages. An existing Session with packages (MCP servers or Hooks) keeps failing until its Harness is updated.

## Delivery

1. **Broker:** sections 1 to 3 and 5. New Sessions and existing Sessions without packages work, and a Turn whose command was cut off can be cancelled.
2. **Harness:** section 4. Existing Sessions with packages work again, and a Turn that was inside a Hook can be cancelled.

The first pull request also updates the documents that say that `GONE` never leads to a replacement: [the external Workspace design](2026-10-25-external-hosted-workspace.md), [the external provider design](2026-10-23-external-runtime-provider.md) and [the Runtime Broker guide](../../packages/managed-agent-server/docs/runtime-broker.md).

## Acceptance

With a real server, Harness, Worker and MySQL:

- All cases of the results table work. A stopping Harness does not wait for a terminated generation.
- A container that is lost while a Hook runs does not block the Workspace, and the Turn can be cancelled.
- The cut-off command runs exactly once.
- The Workspace stays blocked for: `GONE` without a record, a record with a wrong ID, a record with extra or missing fields, and a paused container (`UNKNOWN`).
- Two server replicas that learn of the termination at the same time create one new generation.
- Ephemeral storage and the other Runtime providers behave as before.

## Decisions

1. **The statement of the provider is enough.** No operator has to confirm it. The case is a daily one if idle containers are deleted.
2. **A Turn that was running does not end by itself in the first version.** A cancel is needed today for every lost call, and a change should cover all of these cases together.
