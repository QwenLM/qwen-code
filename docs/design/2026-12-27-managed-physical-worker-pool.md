# Managed Agent Local Physical Worker Pool

[简体中文](2026-12-27-managed-physical-worker-pool.zh-CN.md) | [English](2026-12-27-managed-physical-worker-pool.md)

## Status

Implemented for the `local-process` Runtime provisioner, opt-in via `qwen.managed-agent.runtime-broker.physical-worker-pool-enabled` (default `false`; enabled by default in the `managed-local` profile).

## Problem

In Managed Agent, `RuntimeRequestKeys` intentionally keys each Runtime binding by `(tenantId, workspaceId, workspaceGeneration, canonicalCwd, capabilityDigest, isolationClass, isolationKey, provisionerKind, storageId)` so that Workspaces never share bindings, leases, or recovery ownership. Previously, `LocalProcessRuntimeProvisioner` also spawned one physical Node.js `managed-runtime-worker` OS process per binding, which meant running N Workspaces in Local Managed Agent (`qwen serve --managed`) created N separate Node.js worker processes.

## Goals

- Host multiple isolated Managed Context Workspace bindings inside one shared physical `managed-runtime-worker` Node.js process under `LocalProcessRuntimeProvisioner`.
- Preserve existing per-Workspace Runtime binding identity, per-binding lease tokens, mount boundaries, `ManagedToolExecutor` instances, `WorkspaceActivations`, and Session/execution ownership.
- Keep pool control credentials strictly inside Java Broker memory (never persisted in `LocalRuntimeStore`, never sent to Hosted Harness or HTTP clients).
- Allow draining or releasing one Workspace binding to immediately fence and clean up only that Workspace slot without terminating sibling Workspaces sharing the same physical PID.
- Preserve zero SQL schema changes and full compatibility with single-worker mode when `physical-worker-pool-enabled=false`.

## Non-goals

- Do not remove `workspaceId` or scope dimensions from `RuntimeRequestKeys`.
- Do not change the SQL schema baseline (`V1__managed_schema.sql`).
- Do not pool external-publication (`external-workspace`), SSH, or v1 non-managed-context workers.
- Do not allow HTTP callers or Harness clients to select, create, or override pool tokens, slot mounts, or cross-Workspace bindings.
- Do not share mutable `Config`, `ManagedContextMount`, `ManagedContextInstallations`, `WorkspaceActivations`, `ManagedToolExecutor`, or `ManagedRuntimeTerminals` state across slots.

## Architecture

### Ownership and identity layers

1. **Physical Worker (`LocalPhysicalWorkerPool`)** — one OS `node <workerEntry> managed-runtime-worker` process, loopback HTTP listener (`http://127.0.0.1:<port>`), `physicalWorkerId`, `physicalWorkerIncarnation`, and in-memory `poolToken`.
2. **Workspace Slot (`ManagedContextBoot` v2)** — each Workspace binding registers its complete immutable Boot v2 payload (`managedContext: "managed-context/1"`, `token`, `runtimeInstanceId`, `runtimeIncarnation`, `leaseId`, `epoch`, `provisionRequestId`, `tenantId`, `workspaceId`, `workspaceGeneration`, `storageId`, `mountRoot`, `capabilityDigest`, `isolationClass`, optional `managedExtensions`).
3. **Runtime Session & Tool Execution** — unchanged; each slot mounts its own Express `subApp` initialized by `registerManagedContextRoutes` and wrapped in `ownedManagedRuntimeRouteGate`, isolating every file, shell, terminal, and session state inside its slot.

### Pool control protocol

- **Boot (`stdin`)**: Java writes one JSON document `{ type: "pool-boot", version: 1, token, physicalWorkerId, physicalWorkerIncarnation }` and closes `stdin`.
- **Ready (`stdout`)**: Node writes one JSON line `{ type: "pool-ready", version: 1, physicalWorkerId, physicalWorkerIncarnation, url }`.
  - Non-durable mode reads `stdout` over a drained pipe.
  - Durable mode redirects `stdout` to an owner-private (`0600`) temporary file inside `stateDirectory` and unlinks it after reading, preventing `EPIPE` on Broker exit.
- **Pool control routes** (authenticated exclusively by `Authorization: Bearer <poolToken>` with `Cache-Control: no-store`, constant-time SHA-256 verification; rejected for slot tokens):
  - `POST /internal/managed-runtime-pool/v1/attest`: verifies `physicalWorkerId` and `physicalWorkerIncarnation`, returning live `contextCount`.
  - `POST /internal/managed-runtime-pool/v1/contexts/register`: validates `{ protocolVersion: 1, boot }` via `parseManagedContextBoot`, rejects token/identity collisions (409), supports idempotent replay (200), and mounts an isolated `subApp` for the slot.
  - `POST /internal/managed-runtime-pool/v1/contexts/unregister`: immediately deletes the slot from the live bearer-token dispatch table (fencing subsequent slot requests with 401), awaits `slot.executor.close()` and terminal teardown, and removes the slot identity only after cleanup succeeds (fail-closed on retry).

### Request dispatch and isolation

- Pool control routes accept only `poolToken`; all normal runtime routes (`/internal/managed-runtime/...`) and WebSocket terminal upgrades reject `poolToken` (401) and dispatch strictly by constant-time lookup of the slot's per-binding Bearer token.
- Inside `managed-context-worker.ts`, no `process.chdir()` or process-global cwd mutation occurs; tool execution resolves relative to the slot's `ManagedContextMount` and isolates session project directories by `runtimeSessionKey(boot.runtimeInstanceId, sessionId)`.
- Every newly registered slot still passes standard Java `HttpRuntimeTransport.attest(lease, request, seed)` (`/internal/managed-runtime/v3/attest`) before `LocalProcessRuntimeProvisioner` returns a `RuntimeLease` or marks a durable registration `READY`.

### Durable lifecycle, drain, and failure recovery

- `LocalRuntimeStore` records persist only `(handle, state, pid, started, endpoint)` — never `poolToken` or slot tokens. Multiple bindings in `LocalRuntimeStore` safely reference the same shared `(pid, started, endpoint)` with distinct `resourceId`s and `ownershipKey`s.
- **Drain (`stopDrained`)**: when a binding's `(pid, started, endpoint)` matches the active `LocalPhysicalWorkerPool` worker, `stopDrained` unregisters only that slot via `/contexts/unregister`, verifies `stopped: true`, removes the lease from `owned`, and marks only that binding `RETIRED` without destroying the shared physical process.
- **Non-durable release (`stop`)**: unregisters only the released slot via best-effort `/contexts/unregister` without killing the shared physical process; `close()` / JVM shutdown hook (`terminateAll`) terminates the shared physical worker cleanly.
- **Crash recovery**: if the shared physical worker exits unexpectedly, existing bindings fail closed on reconcile (`NOT_FOUND` with `JOURNAL_LOST`), and subsequent provisions transparently spawn a replacement physical worker.

### Configuration

- Property: `qwen.managed-agent.runtime-broker.physical-worker-pool-enabled`
- Environment variable: `QWEN_MANAGED_AGENT_RUNTIME_PHYSICAL_WORKER_POOL_ENABLED`
- Default: `false` in `application.yml`; `true` in `application-managed-local.yml`.

## Risks and trade-offs

- **Failure radius**: an unhandled crash or OOM in the shared Node.js process affects all Workspaces hosted on that physical worker (each recovers independently through standard Broker reconciliation).
- **Broker restart in durable mode**: because `poolToken` is memory-only, slots hosted on a pre-restart physical worker are still adopted via their DB-encrypted slot tokens (`v3/attest`), while newly provisioned Workspaces after restart spawn a new pool worker.

## Verification

- **Node unit & isolation tests** (`packages/cli/src/serve/managed-runtime-pool-worker.test.ts`, plus `managed-context-worker.test.ts`, `managed-runtime-worker-routes.test.ts`, `managed-tool-result-admission.test.ts`, `managed-local-serve.test.ts`): 5 suites / 852 tests passed, covering strict boot validation, concurrent `read_file` & `run_shell_command` across two Workspaces with identical `sessionId`/`callId`, cross-Workspace path escape refusal, cross-Workspace attest 409, pool/slot token separation, and per-slot unregister without affecting sibling slots.
- **Java unit & real-worker interop tests** (`LocalPhysicalWorkerPoolTest`, `ManagedLocalConfigurationTest`, `LocalProcessRuntimeProvisionerTest`, `DurableLocalProcessRuntimeProvisionerTest`, `LocalRuntimeProviderFactoryTest`, `RuntimeBrokerServiceTest`): 307 tests passed (1 Linux-only skip on macOS), 0 Checkstyle violations, 0 SpotBugs warnings — including real `node packages/cli/dist/index.js managed-runtime-worker` multi-Workspace sharing, isolation, release, durable `stopDrained`, and crash recovery.
- **Real Local Managed Agent E2E (`qwen serve --managed`)**: 3 independent Workspaces created via WebShell shared **1** physical `managed-runtime-worker` OS PID (confirmed via `LocalRuntimeStore` and `ps`), concurrent `read_file` and `run_shell_command` remained strictly isolated, cross-Workspace `runtimeSessionId` reuse was rejected with 409, and closing Workspace C via WebShell `/sessions/close` retired only C (`1 RETIRED, 2 READY`, Session C `closed`) while Workspaces A and B continued executing on the exact same shared PID.
