# Detaching and reloading Hosted sessions with background shells (#16579)

[English](2026-12-12-hosted-v1-detach-drain.md) | [简体中文](2026-12-12-hosted-v1-detach-drain.zh-CN.md)

## Background

The v1 `POST /session/:id/detach` endpoint temporarily unloads a session and returns its workspace mount so other sessions can use it. For example, when a user starts a development server in the background, the Shell tool and extension Hooks share a Tool Runtime Session. The session ID and extension configuration revision determine its logical ID, `runtimeSessionId`, which this document calls the owner. Reloading the same session and configuration lets the Hook reclaim the mount with that owner ID.

When MCP is disabled, a Harness without Hooks derives the `runtimeSessionId` from the `promptId`, and Shell calls in the same turn share that ID. With extension Hooks, Shell turns in the same session and configuration reuse the Hook's ID. The ID identifies a logical execution session. The Broker can attach several IDs that meet the same workspace and isolation requirements to one Tool Runtime Worker, so a new ID can reuse an existing worker process. [Turn ID selection](../../../packages/cli/src/serve/hosted-workspace-tool-turn.ts) · [Worker binding allocation](../../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeBindingProvisioning.java)

```mermaid
flowchart TD
    A["User asks /prompt to start a development server in the background"] --> B["Shell starts the server process on the Hook's Runtime"]
    B --> C["The tool turn ends while the server process is still running"]
    C --> D["The caller temporarily unloads the session<br/>POST /session/:id/detach"]

    D -->|Before the fix| E["The turn failed to register the background hold<br/>Detach tries to return the mount directly"]
    E --> F["The Broker sees the running process and refuses to return the mount<br/>409 runtime_session_busy"]
    F --> G["The caller receives 503 hosted_hook_recovery_required<br/>The process remains running and the session stays loaded"]

    D -->|Expected after the fix| H["Find the Hook's Runtime<br/>Stop the background process and prove it exited"]
    H --> I["Return the workspace mount and retain the reusable Runtime ID<br/>Detach succeeds with 204"]
    I --> J["Reload the same session and configuration<br/>The Hook reacquires the mount with the same ID"]
```

The `503` response was reproduced on `f403908a76` and `dev/managed-agent@4de198cec5` using a local shell subprocess and a Broker substitute. Even when a reload restored the registration, detach skipped the reusable owner, so retries returned `503` while the process remained live. [Turn completion](../../../packages/cli/src/serve/hosted-harness-session/turn.ts) · [Detach and close](../../../packages/cli/src/serve/hosted-harness-session/lifecycle-routes.ts)

The November 8 discussion chose Broker-side draining by owner. The ordinary `:cancel` endpoint refuses background process records. A full `:release` permanently writes the owner as `RELEASED`. Prerequisite PR #16116 has merged. The November 12 correction narrowed the target to **v1 detach**. The v2 close and delete operations already release resources terminally. [Maintainer decision](https://github.com/QwenLM/qwen-code/issues/16579#issuecomment-6716595051) · [Prerequisite PR](https://github.com/QwenLM/qwen-code/pull/16116) · [Scope correction](https://github.com/QwenLM/qwen-code/issues/16579)

## Design

The Harness marks the Hook Runtime when it receives proof that a background Shell started. On v1 detach, the Broker lists the Runtime's background processes, stops any that are still running, and queries their status again to confirm that all processes have exited. It returns the workspace mount only after it has exit evidence. Reloading the same session and configuration uses the original Runtime ID to reclaim the mount.

```mermaid
flowchart TD
    A["A Hook turn receives proof that a background Shell started"] --> B["The Hook that holds the Runtime records the drain obligation"]
    B --> C["The Broker verifies the original worker and mount claim<br/>Acquire an exclusive cleanup lease"]
    C --> D["List background processes, stop the live ones, and verify exit"]
    D --> E{"Does every process have exit evidence?"}
    E -->|No| F["Return 503 and keep the session and drain obligation for retry"]
    E -->|Yes| G["Keep the owner READY and return the mount with the drain claim"]
    G -->|Mount returned| H["Return 204 and allow the next load to reuse the owner"]
    G -->|Mount return refused| F
```

1. **Drain through the Broker.** The internal `POST /tool-sessions/{runtimeSessionId}:drain` endpoint verifies the mount owner and stops background processes still running on the Runtime. It returns `200` with `drained: true` when all processes have exited and `409 runtime_session_busy` while any remain unresolved. [Process scan](../../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeExecutionRecovery.java)
2. **Register a proven start in the Harness.** After receiving proof that a background Shell started, the Harness confirms that it runs on the Hook's configuration-scoped Runtime and then sets the detach flag. Repeated starts on the same Runtime share that flag. [Receipt handling](../../../packages/cli/src/serve/hosted-workspace-tool-turn.ts)
3. **Return the mount after draining.** On v1 detach, the Hook uses the start flag or available recovery record to call `drain` and then `releaseMount` with the same claim. It clears the registration after both operations succeed. Detach returns `204` and the Runtime ID remains reusable. If cleanup cannot be confirmed, detach returns `503 hosted_hook_recovery_required` and retains the registration for retry. [Hook mount handback](../../../packages/cli/src/serve/hosted-hook-session.ts)

## Broker takeover and recovery

- **A lease serializes operations across Brokers.** Before draining, returning, or reclaiming the mount on the same Runtime, a Broker acquires a time-limited operation lease in shared storage. If the holder crashes or stalls until its lease expires, another Broker can take over. [Stored claims and leases](../../../packages/managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/runtimebroker/persistence/JdbcRuntimeMountOperations.java)
- **A stale Broker cannot stop the successor's processes.** The drain operates on the background execution IDs captured at the start. The Broker verifies the operation lease again before sending a stop. When the old Broker resumes, its invalid lease prevents it from issuing further stops. Takeover also replaces the mount claim, so an old claim cannot return the new mount. [Drain and mount handback](../../../packages/managed-agent-server/runtime-broker/src/main/java/com/alibaba/qwen/code/runtimebroker/service/RuntimeSessionRelease.java)
- **Keep registration when cleanup is unconfirmed.** If process exit or mount return lacks confirmation, the Harness returns `503` and keeps the registration. On a retry, the Broker verifies the claim and the original worker, checks process state, and skips processes already known to have exited. After a Harness restart, the registration can be recovered from `active-holds`. With only the Runtime ID, the Harness defers the drain. [Recovery on load](../../../packages/cli/src/serve/hosted-harness-session/session-open.ts)

## Acceptance cases

Existing databases apply the incremental V11 migration and retain their data. Upgrade all Broker replicas to the same version before exercising the mount lease protocol. [V11 migration](../../../packages/managed-agent-server/persistence/src/main/resources/db/managed-schema/V11__runtime_mount_leases.sql)

| Scenario                                | Expected outcome                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detach and reload                       | In a workspace that supports returning mounts, use a real Java Broker, worker, and Hook tool turn to start a background Shell. The first detach returns `204` while the process was still running. The process exits, the mount returns, and the owner stays `READY`. Reloading the same configuration runs the Hook with the same ID. Removing registration from the production path makes this case fail. |
| Partial stop or lost response           | Start two processes on the same owner and obtain exit evidence for only one, or lose the drain or mount-return response. Detach returns `503 hosted_hook_recovery_required`. Once evidence or communication is restored, a retry returns `204`. It sends no further stops to processes already settled.                                                                                                     |
| Concurrent takeover                     | A takeover attempted between the status query and the stop must wait or be refused. If it happens after draining and before mount return, the old claim's handback fails and the new mount and processes remain usable. A different Harness identity or a mismatch between the persisted and requested Runtime binding generations must produce zero stop requests.                                         |
| Natural exit and recovery after restart | After the Shell exits naturally, a regular idle suspension sends no `:drain`. After restart, the same owner with a valid claim can drain. An ID alone continues to defer draining.                                                                                                                                                                                                                          |
| Other entry points                      | Foreground commands and failed starts set no flag. Configuration switches send no `:drain`. v2 close still drains terminally, returning `200` on success or `503` when it cannot prove a stop.                                                                                                                                                                                                              |

The two-replica regression pauses Broker A's status query, has Broker B attempt takeover before lease expiry, then lets B take over and start new work after expiry. When A resumes and attempts a stop and mount return, it must send no stop, and B must retain the new task and mount. The same assertions run in H2 and MySQL. [Two-replica test](../../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/runtimebroker/persistence/RuntimeObservationPullerTest.java) · [Linux end-to-end test](../../../packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedPublicWorkspaceIT.java)
