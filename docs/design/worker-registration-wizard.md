# Worker registration wizard

[简体中文](worker-registration-wizard.zh-CN.md)

## Problem and scope

The managed Web Shell pairing dialog produces a command with a placeholder root. Users must edit it, find the new node and start binding separately. Keep the existing entry point and device-code approval. No installation, automatic remote execution, new credentials or schema changes.

## Flow and ownership

1. In `WorkerPairingDialog` enter an optional name, absolute remote root and reachable gateway address. Issue one short-lived token on submit.
2. Copy the complete command and run it on the worker. Poll only while waiting. Stop on close, unused token expiry or success. At expiry check once more for a registered worker that may still be connecting. Never store the command in persistent UI state.
3. Reuse `WorkerWorkspaceBindDialog` for the online node, defaulting to its reported root. Let the user probe and explicitly create the workspace or close without binding.

Names and paths are not unique. The worker gateway reads its existing pairing record by ID, tenant and actor. `GET /v1/personal-workers/pairings/:id/node` returns a nullable public node, not credentials. A consumed pairing stays queryable while its node is active, even after normal pairing cleanup. Check ownership again on the node. Never select a candidate from list order. On older gateways, retain manual refresh and binding.

## Acceptance

Check concurrent nodes, foreign ownership, pending and online states, expiry, quoted paths, retry and cancellation. Verify desktop and phone layouts and device-code approval. No open design questions.
