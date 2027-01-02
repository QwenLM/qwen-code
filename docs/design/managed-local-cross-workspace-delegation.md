# Managed local: opt in to cross-Workspace delegation (D12)

[English](managed-local-cross-workspace-delegation.md) | [简体中文](managed-local-cross-workspace-delegation.zh-CN.md)

## Gap and scope

The standalone server defaults `qwen.managed-agent.harness.cross-workspace-delegation-enabled` to `false`. Managed local filters the standalone environment variable, regardless of the external Workspace companion. It has no supported switch for [delegation and follow-ups](2026-12-29-managed-cross-workspace-delegation.md). A missing tool alone does not establish a defect.

The built-in `qwen-code` agent on a regular LOCAL Workspace can start an active, public, workspace-bound root Session with `hosted-workspace-shell/1` and `owner_only=false`. It can qualify if it was not itself delegated. An EXTERNAL foreground Shell does not qualify. Java still checks the source, Harness capability, actors, destination grants and approval modes. Hosted still controls tool exposure. Same-Workspace and recursive delegation remain forbidden; follow-up and result visibility rules do not change.

## Decision

`packages/serve/src/managed-local-serve.ts` reads `QWEN_MANAGED_LOCAL_CROSS_WORKSPACE_DELEGATION_ENABLED` from the launch environment before channel configuration. Only literal `true` opts in; missing, `false`, invalid and file-sourced values stay off. Both `serve --managed` modes share this boundary. Managed daemon start and restart use the caller's environment, not a saved grant. In-place update and rollback reuse the original decision: a value loaded later from a channel's workspace must not become a launch-time opt-in after process replacement.

`daemon start` removes private metadata before spawning `serve`. A value marked as coming from `workspace`, `dotEnv` or `settingsEnv` would look like operator input in the new process if only the mark were removed. At both managed handoffs (`restart` → `start` and `start` → `serve`), consult the current process's provenance and drop the delegation variable from the child environment if it is marked. Do not forward extra private metadata or change ordinary daemon startup.

Pass only the boolean to the existing Harness property in launcher-owned `SPRING_APPLICATION_JSON`. Strip the launcher key and relaxed aliases of the server property from the Java environment. Do not introduce Spring/JVM passthrough, change front-door access, enable a worker or grant a remote execution path.

## Acceptance and rollout

- Compare private launch environments with and without opt-in, including both companion settings. Check direct launch, daemon start and restart across fresh CLI processes, intercepting the final Java launch. Only the operator's `true` may enable delegation. Verify filtering, loopback, signed authentication and unchanged approval mode.
- **Keep off until D9 accepts default-root and imported-directory behavior.** Then verify compatible server and Harness builds in an isolated installation: an eligible LOCAL Session can delegate to a different authorized Workspace and follow up by ID. Check denial cases and restart without opt-in. No claim of live Java verification here.
