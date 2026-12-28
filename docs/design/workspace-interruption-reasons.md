# Workspace interruption reasons

[English](workspace-interruption-reasons.md) | [简体中文](workspace-interruption-reasons.zh-CN.md)

## Problem

When a workspace bridge stops, it publishes a terminal error for every pending prompt before closing the session. The session event carried the shutdown reason, but the prompt and its persisted ledger always reported daemon_shutdown. A client could infer that the entire daemon had exited while other workspaces were healthy.

## Behavior

Use the same shutdown reason for turn_error.code, the ledger error code and session_died.reason. Trust changes use trust_reconfigured, removal uses workspace_removed and ordinary shutdown keeps daemon_shutdown. Keep the existing error terminal shape and write it once per pending prompt before closing the event stream.

The session list and supervisor share continuation rules. Restart recovery also recognizes both new codes, while retaining its existing distinction between daemon loss and an explicit session close or kill. Older records remain readable. Their original cause cannot be reconstructed reliably, so the fix leaves them unchanged. Recovery never grants trust or automatically resends a prompt.

## Verification

Interrupt an in-flight turn by changing trust, removing a runtime or sending SIGTERM. Compare session and prompt events with the ledger. After trust is restored, check the recovery list and continue the original session. Completed and failed model calls must retain their previous classification.
