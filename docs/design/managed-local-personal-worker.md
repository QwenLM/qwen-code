# This machine as a Personal Worker

[English](managed-local-personal-worker.md) | [简体中文](managed-local-personal-worker.zh-CN.md)

## Problem and scope

Managing remote nodes does not start a local worker. Add an opt-in worker to managed-local, not task delegation or a new Gateway protocol. No Java changes.

## Design

The Web Shell local operations panel calls authenticated process-global `GET /managed/local/worker` and `POST /managed/local/worker/{pair,start,stop,disconnect}`. Only local loopback management is supported. Require explicit absolute roots and a one-time enrollment token; Shell defaults off. Directory access allows writes. Changing grants requires disconnect and re-pair. Disconnect removes local credentials, not the remote registration.

`packages/serve` owns one CLI child per managed data directory. Pass the token over stdin, never argv. Reuse `packages/cli` worker policy and a private config separate from standalone CLI state. Serialize mutations. Pairing does not start execution. Start opts into automatic startup; explicit stop disables it. Shutdown stops the child without clearing that preference. Report process state separately from Gateway connectivity. Only a recent acknowledgment from the current child confirms connectivity. An unexpected exit requires manual restart or a service restart. Failures must not stop local sessions or disclose credentials.

The control host exposes an allowlist of same-origin `/v1/personal-workers` management operations only when a trusted Gateway is configured at a supported origin: `https://` or loopback `http://` (`localhost`, IPv6 `::1`, or IPv4 `127.0.0.0/8`). Only the official bundled loopback Gateway spawn receives the Java operator credential; custom entries and external Gateways are never given it. If an explicit management token cannot enable same-origin management (custom entry, non-loopback/non-HTTPS URL, or path prefix), local service and sessions keep running and a warning without secrets is printed. Require the primary runtime credential. The server supplies the tenant, actor and management credentials; the browser never supplies or receives internal credentials. Exact `GET /v1/personal-workers/pairings/:id/node` polling is forwarded, and non-2xx upstream errors return structured `{ error: { code, message } }` bodies so pairing expiry codes are not mistaken for unsupported routes. Listed workspaces are filtered to Java-visible records; a Java lookup failure fails the list request rather than silently dropping bound items. In the pairing dialog, an unedited address uses the verified Gateway origin, while an explicitly edited address is used for the command.

Workspace creation requires confirmation from the control host's Java service, not just a Gateway record. Gateway responses are normalized and validated before use: the workspace ID must derive from the physical key, the virtual mount root must be `/personal/<workspaceId>`, paths and identifiers must be well-formed, tenant/actor must match server configuration, and the record must match the requested node and canonical path. If Java lacks the workspace, the control host uses its loopback operator credential to idempotently register and materialize the validated Gateway record, then requires Java visibility before returning success. Pairing accepts the same HTTP loopback range; HTTPS remains required elsewhere. A damaged private configuration can be replaced by pairing again, and the worker child's home points to its isolated private directory.

A managed worker exits when its parent IPC channel disconnects, including when the channel is already closed during startup, so a replacement control host cannot leave the previous worker reconnecting. A WebSocket welcome with the wrong node or connection identity is rejected instead of counting as an established stream; later welcome frames are ignored. A worker request that remains pending is aborted after a bounded timeout so managed status polling can recover. Unexpected worker exits remain manual to recover.

Grants do not serialize local and remote writes. Use separate directories or Git worktrees for concurrent edits. Shell commands run as the local user, not in a directory sandbox.

## Acceptance

Verify both managed entry points, authentication, pairing, start/stop, restart, disconnect, error handling and standalone CLI isolation. No open protocol questions.
