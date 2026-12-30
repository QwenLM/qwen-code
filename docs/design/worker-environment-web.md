# Managed session Worker environment

[English](worker-environment-web.md) | [简体中文](worker-environment-web.zh-CN.md)

## Problem and scope

The Managed environment toggle currently opens session tasks only. A browser or node catalog cannot identify the runtime of the selected session. P2 adds read-only facts to Web Shell, not permissions, new requests or a human Terminal control.

## Contract and freshness

`POST /api/agent/web-shell/v1/sessions/get` (`{sessionId}`) uses the existing `WebShellSession.environment` map. Read only `environment.workerEnvironment` into `ManagedAgentSessionSummary.workerEnvironment`; ignore any top-level value. No generated fields change. The optional object contains nonblank `platform` and `arch`, optional strings `osVersion`, `shell`, `executionEnvironment`, and optional `capabilities` with `shell` (`enabled`, `approval_required`, `disabled`), `files` and `git` (booleans). Capabilities are reserved: the control plane does not emit them yet, so their rows stay hidden until effective permissions are proven. The Java client and provider project detail only into `ManagedAgentSessionSummary`. Omit invalid or absent facts; false is explicit. Never infer from `environment.state`, other permissions or browser OS.

`use-managed-session` must not restore an older observation after a newer read or context revision. Render only the selected session, without a separate cache. The server must omit unknown facts and return an atomic snapshot for the current binding. Without a binding ID the client cannot detect a silent rebind before the next detail read.

## Interaction and acceptance

`ManagedSessionsPage` reuses the environment toggle and standalone button. `ManagedTaskPanel` shows localized, wrapping facts in its scrollable side panel or dialog. Model Shell policy is independent of the shell executable and manual Terminal. Environment alone must not start task reads. Without data retain the existing tasks UI. Verify malformed data, replacement, switching, keyboard close, narrow/dark and desktop/light layouts offline. Joint verification of live rebind and the nested response remains with integration.
