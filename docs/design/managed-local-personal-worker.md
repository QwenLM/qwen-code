# This machine as a Personal Worker

[English](managed-local-personal-worker.md) | [简体中文](managed-local-personal-worker.zh-CN.md)

## Problem and scope

Managing remote nodes does not start a local worker. Add an opt-in worker to managed-local, not task delegation or a new Gateway protocol. No Java changes.

## Design

The Web Shell local operations panel calls authenticated process-global `GET /managed/local/worker` and `POST /managed/local/worker/{pair,start,stop,disconnect}`. Only local loopback management is supported. Require explicit absolute roots and a one-time enrollment token; Shell defaults off. Directory access allows writes. Changing grants requires disconnect and re-pair. Disconnect removes local credentials, not the remote registration.

`packages/serve` owns one CLI child per managed data directory. Pass the token over stdin, never argv. Reuse `packages/cli` worker policy and a private config separate from standalone CLI state. Serialize mutations. Pairing does not start execution. Start opts into automatic startup; explicit stop disables it. Shutdown stops the child without clearing that preference. Report process state separately from Gateway connectivity. Only a recent acknowledgment from the current child confirms connectivity. An unexpected exit requires manual restart or a service restart. Failures must not stop local sessions or disclose credentials.

The control host exposes an allowlist of same-origin `/v1/personal-workers` management operations only when a trusted Gateway is configured. Require the primary runtime credential. The server supplies the tenant, actor and management credentials; the browser never supplies or receives internal credentials. Workspace creation requires confirmation from Java, not just a Gateway record.

Grants do not serialize local and remote writes. Use separate directories or Git worktrees for concurrent edits. Shell commands run as the local user, not in a directory sandbox.

## Acceptance

Verify both managed entry points, authentication, pairing, start/stop, restart, disconnect, error handling and standalone CLI isolation. No open protocol questions.
