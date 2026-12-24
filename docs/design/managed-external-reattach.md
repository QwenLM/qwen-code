# Reattach the original external Workspace worker

[English](managed-external-reattach.md) | [简体中文](managed-external-reattach.zh-CN.md)

## Problem and proposal

A provider restart can lose its process-local attachment while the persisted external Worker still exists. Observing UNKNOWN must not prove that the Worker is gone or cause a new generation to be provisioned. Resident external Workspaces may explicitly reattach the saved original, carrying its boot document, scope, provider handle and endpoint.

The client adds a reattach operation using the existing authenticated bounded HTTP transport. The generic external provisioner keeps reattachment disabled; only the resident Workspace profile enables it. Responses use the existing observation and ownership validation. A changed endpoint is refused, and the reattach path never enters provisioning.

## Worker restart in place

A Worker process can restart with its original boot document at its original endpoint, after a crash or to change its release. It then attests like the original, so the binding, its generation and its lease stay valid, but everything the process kept in memory is gone: Session contexts and activations, execution records and MCP connections.

- **Contexts.** The Broker installs and activates the Session context on every reclaim of an external Workspace mount, not only on the first acquire. Both requests are idempotent, so a Worker that did not restart keeps its Session unchanged. A close skips them when the binding is draining, because a draining Worker refuses to activate. A Session acquires its Runtime again before each model request that uses MCP. A Worker accepts the release of a Session that it does not know, because nothing is left to release; a confined Worker still refuses it.
- **MCP connections.** A Worker numbers its connections from its start time, so a restarted one never reuses a generation that a saved record still names. When the Worker no longer knows a settled connection, the Harness loads the saved catalog, finds the connection gone on its next discovery, connects again and retires the old record. A release that names an unknown connection has nothing left to release.
- **Calls in flight.** A call that was running when the Worker stopped is never sent again. A Worker with extension packages stops the commands that its previous process left. Once it has proven that they are gone, the Broker gives the call up as `ABANDONED`, and other Sessions can use the Worker again. Cancelling the Turn then ends it, unless the Session has Hooks. See [External worker restart while a Turn is active](2026-12-23-managed-external-worker-restart-active-turns.md).
- **Extension packages.** A Worker keeps the prepared packages on disk and the activation in memory. At the start of a Turn the Harness asks an external Worker for the state of the active operation. When the answer is not active, the Harness prepares and activates the same operation again, and Hooks acquire their owner again. A failure is logged and does not end the Turn, because the Turn may not need the Worker.
- **Turns that wait for an approval.** The Harness prepares the Worker again before it dispatches the approved calls. An approved MCP call belongs to the lost connection, so it is not started, and the model has to call the tool again. See [External worker restart while a Turn is active](2026-12-23-managed-external-worker-restart-active-turns.md).

The extension cache directory must survive the restart. Four cases remain:

- The outcome of a running tool stays unknown when its Worker is replaced in another container, when that container restarts, when the Worker runs without extension packages or with `QWEN_MANAGED_HOOK_CGROUP_ROOT`, or when it was killed just as a command started. Cancelling the Turn does not end it, and other Sessions on the same Worker cannot start tools. Replace or restart a container only when no tool is running on its Worker.
- When a tool was running, its Session cannot be closed. The Turn of a Session with Hooks also does not end after a cancel, so that Session accepts no further message.
- A Turn requires recovery when its Worker restarts between a file change and the snapshot of its history.
- A Session whose definition pins a Hook catalog, without MCP or extension packages, keeps its old acquisition until its Harness loads the Session again. Its Hooks fail until then.

## Compatibility and validation

This update extends the resident external Workspace proposal. Implementations of the external runtime client SPI must implement the added reattach method; a provider must support the corresponding endpoint before using resident reattachment. Scratch observations retain their existing failure semantics.

Review should cover UNKNOWN followed by READY on the identical endpoint, mismatched original evidence, refusal and timeout, and scratch behavior without reattachment. The retained HTTP, provisioner, boot and ownership regression sources require fresh public-head CI. No local runtime or test pass is claimed.
