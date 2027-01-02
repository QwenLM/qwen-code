# Managed External Workspace Companion Base

[English](2026-12-21-managed-external-workspace-companion.md) | [简体中文](2026-12-21-managed-external-workspace-companion.zh-CN.md)

Status: Implemented (Step 1 of out-of-process worker gateway architecture)
Date: 2026-12-21

## Problem Statement

External runtime gateways — such as an out-of-process Personal NAT Worker Gateway or remote SSH worker gateways — should connect to `packages/managed-agent-server` strictly through the existing `external-workspace` (`ExternalRuntimeClient`) SPI rather than embedding public device pairing, outbound WebSocket multiplexing, SQL relay queues, or custom transport auth filters inside the Java core.

Before this change, `external-workspace` had four narrow gaps that prevented it from serving as that shared, zero-DDL base:

1. **Exclusive primary assumption**: `RuntimeBackendSelection`, `EmbeddedRuntimeBroker`, and `ExternalRuntimeProviderFactory` assumed `external-workspace` was the sole primary provisioner and could not coexist as a companion alongside `local-process` or `ssh-process`.
2. **No single-actor private workspace isolation**: Registered `EXTERNAL` storage rows had no optional single-owner constraint in `ma_storage.registration_json`, so out-of-band or tenant-wide access could not be strictly bound to a single actor.
3. **No interactive WebSocket Web Terminal admission**: `WorkspaceTerminalRelayService` admitted interactive WebSocket terminals only for local `TERMINAL_CAPABILITY_DIGEST` bindings and had no independent opt-in for shell-capable `external-workspace` bindings.
4. **No dual-gated owner-confirmed binding loss recovery**: `ExternalWorkspaceRecoveryService` is operator-only, MySQL-only, and designed to reattach a live original external worker; there was no owner-initiated, dual-gated loss declaration path for personal machines that rebooted and lost their worker process.

## Goals and Scope Boundaries

### Goals

- Keep `managed-agent-server` core thin: **zero new tables, zero Flyway DDL migrations, zero `runtime-http` provider pollution, and zero changes to `server-local/pom.xml` or `ManagedLocalConfiguration`**.
- Enable `external-workspace` as an opt-in companion backend alongside `local-process` or `ssh-process` while preserving fail-closed routing (`EXTERNAL` and `EPHEMERAL` storage scopes never fall back to `local-process`).
- Enforce single-actor private external workspace isolation in `ma_storage.registration_json` (`privateOwnerActorId`), folding non-owner access to `404`.
- Add an independent opt-in switch (`external-web-terminal`, default `false`) for standard WebSocket Web Terminal relay to shell-capable `external-workspace` bindings with strict origin validation and redirects disabled.
- Add a dual-gated owner-confirmed external loss recovery endpoint (`confirm-reattach`) separate from `ExternalWorkspaceRecoveryService`, atomically fencing `READY -> RECOVERY_BLOCKED` before checking active/unsettled executions, persisting `loss_evidence_json` + `stop_evidence_json` and a `ma_operation` audit row, and compatible with both H2 and MySQL 8.4.

### Out of Scope

- Out-of-process NAT worker gateway (`packages/worker-gateway`), Device Flow pairing, worker token lifecycle, and CLI/Web Shell gateway integration (delivered separately in Step 2).
- Changes to `ExternalWorkspaceRecoveryService` or ordinary enterprise `external-workspace` recovery policies.

## Proposed Solution and Design Decisions

### 1. Single-Actor Private External Workspace Isolation (Zero DDL)

- `ExternalStorageRegistration.StorageAlias` and `ExternalStorageRegistry.RegisteredExternalStorage` add two optional fields serialized inside `ma_storage.registration_json`:
  - `privateOwnerActorId` (optional string, validated via `ManagedWorkspaceRegistry.actorKey`)
  - `ownerSelfRecovery` (optional boolean, default `false`; valid only when `privateOwnerActorId` is present)
- `ExternalStorageRegistry.decodeRegistration` enforces strict key-set and type checks; existing rows without these keys decode identically and produce identical idempotency digests.
- **Write side**: `ExternalWorkspaceMaterializationStore.materialize` rejects materializing a private external storage for any `ownerActorId` other than `privateOwnerActorId` (`409 external_workspace_conflict`).
- **Read, resolve, execution, terminal, and recovery side**: `ExternalPrivateWorkspaceGuard` checks `privateOwnerActorId` across `JdbcManagedWorkspaceRegistry` (`accessOf`, `listReadable`, `findReadable`, `resolve`) and `WorkspaceAttachmentAuthorizer`; raw-SQL listings (Session list, title/content search, automation schedule list, and tenant-wide model-health statistics) exclude non-owner private external workspaces via `ExternalPrivateWorkspaceGuard.notHiddenClause`. Mismatched actors fail closed to `WorkspaceAccess.NONE` / invisible / `404` without revealing existence.

### 2. Companion Coexistence Routing and `server-local` Zero Intrusion

- Opt-in flag `qwen.managed-agent.runtime-broker.external-workspace-companion-enabled` (default `false`, env `QWEN_MANAGED_AGENT_EXTERNAL_WORKSPACE_COMPANION_ENABLED`).
- `RuntimeBackendSelection.from` includes `external-workspace` alongside `local-process` or `ssh-process` when enabled (rejecting `private-rootfs` and non-compatible primaries).
- `CompanionRuntimeRouter` wires `external-workspace` into `RoutingRuntimeProvisioner`, routing any `EXTERNAL` / `EPHEMERAL` storage scope exclusively to `external-workspace`. When companion mode is off, `WorkspaceRuntimeResolver` and `WorkspaceStorageKindGuard` fail closed (`409 workspace_unavailable`) and never fall back to `local-process`.
- When a custom `WorkspacePhysicalTransport` is injected in companion mode, `RoutingWorkspacePhysicalTransport` dispatches external leases to the external transport and local/SSH leases to the primary HTTP transport.
- `server-local/pom.xml` remains untouched and does not package `runtime-external`.

### 3. External WebSocket Web Terminal Admission

- Independent opt-in flag `qwen.managed-agent.runtime-broker.external-web-terminal` (default `false`, env `QWEN_MANAGED_AGENT_EXTERNAL_WEB_TERMINAL`), kept completely separate from local `web-terminal` and `external-user-shell`.
- `WorkspaceRuntimeResolver.externalTerminalHints` and `WorkspaceTerminalRelayService.terminalBinding` admit `external-workspace` bindings whose static `capabilityDigest` is shell-capable (`DEVELOPER_CAPABILITY_DIGEST` or `EXTERNAL_SHELL_CAPABILITY_DIGEST`) only when `external-web-terminal=true`. Capability digests remain statically derived from immutable session tool profiles and never flip with remote online/offline state.
- `TerminalRelayHandler` explicitly sets `HttpClient.Redirect.NEVER` and enforces `BrokerValues.requireOrigin` on `workerUri` (preserving strict origin without path prefixes; outbound HTTP and WS requests already carry `X-Qwen-Managed-Lease-Id`, `X-Qwen-Managed-Lease-Epoch`, and `Authorization: Bearer <leaseToken>` for single-port gateway routing).

### 4. Dual-Gated Owner-Confirmed External Recovery (`confirm-reattach`)

- **Dual gate**: requires both deployment opt-in `qwen.managed-agent.runtime-broker.external-owner-recovery-enabled=true` (default `false`) and per-storage `privateOwnerActorId == caller && ownerSelfRecovery == true` inside `ma_storage.registration_json`.
- **Routes**:
  - Public: `POST /v1/agents/sessions/{sessionId}/recovery/confirm-reattach` (`Idempotency-Key` header, optional `{ "reason": "..." }`)
  - WebShell: `POST /api/agent/web-shell/v1/session-recovery/confirm-reattach` (`{ "sessionId", "idempotencyKey", "reason", "requestId" }`)
  - `SessionRecoveryActions` exposes optional `confirmReattach: true` only when the dual gate passes and a recoverable external binding exists.
- Local Managed Agent enables the deployment switch with its external workspace companion. The storage must still opt in. The confirmation dialog explains that recovery includes idle bindings in other sessions on the same private storage.
- The first request freezes binding IDs and generations within one tenant, workspace and storage. Each attempt claims all remaining targets before changing their states. If another operation holds one of them, such as a drain that is still running, the broker answers `503 runtime_broker_busy` before fencing any binding. If the provider says that an original Worker still runs, it answers `409 external_owner_recovery_worker_running`, also before fencing ([design](2027-01-01-managed-external-close-after-worker-restart.md)). Otherwise it atomically transitions each ready binding from `READY` to `RECOVERY_BLOCKED` and checks the entire group for unsettled tool calls before writing evidence or releasing storage. An execution conflict returns `409 external_owner_recovery_active_execution` and keeps the fences.
- A Session in `CLOSING` or `DELETING` can also confirm, and a `DRAINING` binding that no operation holds is recovered like a ready one. A close marks the binding `DRAINING` before it stops the Worker, so a Worker that is gone would otherwise block the close and every later Session on that storage. The server never infers the loss itself: a missing Worker alone does not prove that its writers stopped. The recovery query offers the action to such a Session only after its own binding has stalled, so a normal close does not show it. After the confirmation the close can finish, or be retried if it has already failed.
- The broker records `JOURNAL_LOST` and `WRITERS_STOPPED` per binding. Each new evidence ID includes the operation, binding and generation in its digest. The broker releases holders and retires slots individually. A retry resumes the frozen targets and recognizes previously completed retirements, including legacy evidence IDs.
- **Zero-DDL durable audit & idempotency**: `JdbcExternalOwnerRecoveryRepository` persists completed operations in existing `ma_operation` (`operation_kind = 'WORKSPACE_RECOVERY'`, `scope_kind = 'SESSION'`, `target_kind = 'EXTERNAL_OWNER_REATTACH'`, `state = 'COMPLETED'`), compatible with both H2 and MySQL 8.4.

## Constraints, Risks, and Trade-offs

- `ExternalStorageRegistry.registeredPath` continues to restrict `aliasPath` and `mountRoot` to `/[A-Za-z0-9._-]+` segments. Out-of-process gateways hosting arbitrary user paths (spaces, non-ASCII, or Windows drives) should register a normalized virtual `mountRoot` (such as `/personal/<workspaceId>`) and translate to the real host path at the gateway/worker boundary.
- `lease.endpoint` remains a strict HTTP(S) origin with no path prefix; gateways multiplex HTTP and WS traffic over a single origin using the lease headers already forwarded by `HttpRuntimeTransport` and `TerminalRelayHandler`.

## Validation Plan and Acceptance Criteria

- **Unit & Spring Boot integration tests (H2)**:
  - Companion coexistence (`local-process` + `external-workspace`) routing local and external workspaces independently, and fail-closed refusal (`409`) when companion is disabled.
  - Private external workspace isolation: `privateOwnerActorId` registration validation, materialize owner mismatch refusal (`409`), cross-actor read/list/resolve/session/terminal/recovery folded to `404` even with out-of-band `ma_workspace_access` rows.
  - Independent `web-terminal` vs `external-web-terminal` isolation, `TerminalRelayHandler` strict origin & redirect-never checks, and static digest preservation.
  - Dual-gated `confirm-reattach`: refusal when either gate is off, atomic `READY -> RECOVERY_BLOCKED` fencing, refusal on active/`UNKNOWN` executions without replaying them, durable `loss_evidence_json` + `ma_operation` persistence, and idempotent replay / conflict detection.
  - Test an unsettled tool call on the last peer, a drain that is still running, and successful recovery of two first-generation bindings. Test that a `CLOSING` or `DELETING` Session whose binding is `DRAINING` or `LOST` can confirm, finish its close, and free the storage for a new Session. Check storage ownership on refusal and distinct, stable evidence IDs on retry.
- **Real MySQL 8.4 integration test (`*MySqlIT`)**:
  - Concurrent `confirm-reattach` calls and concurrent registration/materialization against real MySQL 8.4 strict mode (`READ-COMMITTED`), verifying zero 500s, single winner, idempotent replay, and persisted audit/loss evidence.
- **Repository gates**:
  - `ClassSizeRatchetTest`, `ModuleArchitectureTest`, `SurfaceRegistryGateTest`, `SurfaceAdmissionAcceptanceTest`, `ManagedSurfaceCaptureTest`, `ManagedAgentApiContractTest`, Checkstyle across all modules, OpenAPI contract version check (`1.164.0`), Web Shell generated API type sync, configuration reference check, and `server-local` unchanged.
