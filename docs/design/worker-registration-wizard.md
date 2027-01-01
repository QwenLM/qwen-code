# Worker registration wizard

[English](worker-registration-wizard.md) | [简体中文](worker-registration-wizard.zh-CN.md)

## Problem and scope

The managed Web Shell pairing dialog produces a command with a placeholder root. Users must edit it, find the new node and start binding separately. Keep the existing entry point and device-code approval. No installation, automatic remote execution, new credentials or schema changes.

## Flow and ownership

1. In `WorkerPairingDialog` enter an optional name, absolute remote root and reachable gateway address. Issue one short-lived token on submit. When the root is a Windows drive/UNC path, the command targets cmd.exe/PowerShell: quotes (`"`), `$`, `%` or backticks in the root or gateway URL are rejected before token issuance (PowerShell/cmd interpolation cannot be safely escaped interactively); `--server` and `--root` use double quotes with MSVC backslash handling (trailing backslashes doubled so `\"` never swallows `--start`), supporting IPv6 URLs such as `http://[::1]:4170`. Unix roots produce POSIX single-quoted arguments.
2. Copy the complete command and run it on the worker. Poll every 2.5 s while the dialog is open and no lookup error is active. Stop polling on close, server-confirmed pairing invalidation (`410` or `personal_worker_pairing_not_found`), or once a connected, active, non-draining node with allowed roots hands off to binding. Client-side token expiry alone does not stop polling — the server confirms expiry so a worker that registered in time can still be found; keep waiting for a registered node that is still offline. On transient lookup failures pause polling and show Retry; on older gateways without pairing lookup pause and retain manual refresh/binding. Never store the command in persistent UI state.
3. Reuse `WorkerWorkspaceBindDialog` for the online node, defaulting to its reported root. Let the user probe and explicitly create the workspace or close without binding.

The worker's `--server` address is not a management endpoint. If `/managed/local/ops/status` returns 503 at submission, only an explicitly edited and validated address can be used to generate the command. A prefilled address does not qualify. Keep discovery failures such as 401/403 and all issuance failures visible; never retry issuance or substitute loopback. Only the original authenticated client posts to `/v1/personal-workers/enrollment-tokens`, without the edited URL. Closing the dialog or switching gateways cancels pending enrollment and discards the old command.

Names and paths are not unique. The worker gateway reads its existing pairing record by ID, tenant and actor. `GET /v1/personal-workers/pairings/:id/node` returns a nullable public node, not credentials. A consumed pairing stays queryable while its node is active, even after normal pairing cleanup. Check ownership again on the node. Never select a candidate from list order. On older gateways, retain manual refresh and binding.

## Acceptance

Check concurrent nodes, foreign ownership, pending and online states, expiry, quoted paths, retry and cancellation. Verify desktop and phone layouts and device-code approval. No open design questions.
