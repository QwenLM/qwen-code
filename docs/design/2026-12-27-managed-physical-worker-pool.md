# Managed Agent Local Physical Worker Pool

[简体中文](2026-12-27-managed-physical-worker-pool.zh-CN.md) | [English](2026-12-27-managed-physical-worker-pool.md)

## Status

Implemented for the `local-process` Runtime provisioner, opt-in via `qwen.managed-agent.runtime-broker.physical-worker-pool-enabled` (default `false`; enabled by default in the `managed-local` profile).

## Problem

In Managed Agent, `RuntimeRequestKeys` intentionally keys each Runtime binding by `(tenantId, workspaceId, workspaceGeneration, canonicalCwd, capabilityDigest, isolationClass, isolationKey, provisionerKind, storageId)` so that Workspaces never share bindings, leases, or recovery ownership. Previously, `LocalProcessRuntimeProvisioner` also spawned one physical Node.js `managed-runtime-worker` OS process per binding, which meant running N Workspaces in Local Managed Agent (`qwen serve --managed`) created N separate Node.js worker processes.

## Goals

- Host multiple isolated Managed Context Workspace bindings inside shared physical `managed-runtime-worker` Node.js processes under `LocalProcessRuntimeProvisioner`, capping each physical pool process at `MAX_SLOTS_PER_WORKER = 16` slots to bound the shared failure radius.
- Preserve existing per-Workspace Runtime binding identity, per-binding lease tokens, mount boundaries, `ManagedToolExecutor` instances, `WorkspaceActivations`, and Session/execution ownership.
- Keep the pool control token in Broker and worker memory. Exclude it from `LocalRuntimeStore`, Hosted Harness responses and Workspace clients.
- Allow draining or releasing one Workspace binding to immediately fence and clean up only that Workspace slot without terminating sibling Workspaces sharing the same physical PID.
- Refuse at wiring time (`IllegalArgumentException` from `LocalProcessRuntimeProvisioner.withPhysicalWorkerPool`) any combination with `provider-options.cgroup-root`, `private-rootfs` confinement, or Managed Extension execution, and exclude confined request digests per-request.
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
2. **Workspace Slot (`ManagedContextBoot` v2)** — each Workspace binding registers its complete immutable Boot v2 payload (`managedContext: "managed-context/1"`, `token`, `runtimeInstanceId`, `runtimeIncarnation`, `leaseId`, `epoch`, `provisionRequestId`, `tenantId`, `workspaceId`, `workspaceGeneration`, `storageId`, `mountRoot`, `capabilityDigest`, `isolationClass`). Slots with `managedExtensions` are explicitly rejected (`400 managed_runtime_pool_profile_unsupported`).
3. **Runtime Session & Tool Execution** — unchanged; each slot mounts its own Express `subApp` initialized by `registerManagedContextRoutes` and wrapped in `ownedManagedRuntimeRouteGate`, isolating every file, shell, terminal, and session state inside its slot.

### Pool control protocol

- **Boot (`stdin`)**: Java writes one JSON document `{ type: "pool-boot", version: 1, token, physicalWorkerId, physicalWorkerIncarnation }` and closes `stdin`.
- **Ready (`stdout`)**: Node writes one JSON line `{ type: "pool-ready", version: 1, physicalWorkerId, physicalWorkerIncarnation, url }`.
  - Non-durable mode reads `stdout` over a drained pipe.
  - Durable mode redirects `stdout` to an owner-private (`0600`) temporary file inside `stateDirectory` and unlinks it after reading, preventing `EPIPE` on Broker exit.
- **Pool control routes** (authenticated exclusively by `Authorization: Bearer <poolToken>` with `Cache-Control: no-store`, constant-time SHA-256 verification; rejected for slot tokens):
  - `POST /internal/managed-runtime-pool/v1/attest`: verifies `physicalWorkerId` and `physicalWorkerIncarnation`, returning live `contextCount`.
  - `POST /internal/managed-runtime-pool/v1/contexts/register`: validates `{ protocolVersion: 1, boot }` via `parseManagedContextBoot`, rejects token/identity collisions (409), enforces a hard cap of `MAX_MANAGED_RUNTIME_POOL_SLOTS = 16` live slots per physical process (`503 managed_runtime_pool_full` beyond the cap), supports idempotent replay only for live slots, and mounts an isolated `subApp` for the slot.
  - `POST /internal/managed-runtime-pool/v1/contexts/unregister`: atomically removes the slot from both live dispatch (`slotsByTokenHash`) and identity replay (`slotsByIdentity`) maps before starting teardown, tracks the in-flight/failed teardown in `closingSlots` (deduplicated by an in-flight Promise), and deletes `closingSlots` only after `slot.executor.close()` succeeds. A `register` replay for an identity still in `closingSlots` returns `503 managed_runtime_pool_identity_closing` rather than a false `200` receipt.

### Request dispatch and isolation

- Pool control routes accept only `poolToken`; all normal runtime routes (`/internal/managed-runtime/...`) and WebSocket terminal upgrades reject `poolToken` (401) and dispatch strictly by constant-time lookup of the slot's per-binding Bearer token.
- Inside `managed-context-worker.ts`, no `process.chdir()` or process-global cwd mutation occurs; tool execution resolves relative to the slot's `ManagedContextMount` and isolates session project directories by `runtimeSessionKey(boot.runtimeInstanceId, sessionId)`.
- Every newly registered slot still passes standard Java `HttpRuntimeTransport.attest(lease, request, seed)` (`/internal/managed-runtime/v3/attest`) before `LocalProcessRuntimeProvisioner` returns a `RuntimeLease` or marks a durable registration `READY`.

### Durable lifecycle, drain, and failure recovery

- `LocalRuntimeStore` records persist only `(handle, state, pid, started, endpoint, pooled)` — never `poolToken` or slot tokens. Non-pool records keep their exact original 6-key JSON format (`pooled` omitted); pooled records persist `"pooled": true` so that even after a Broker restart a binding is permanently known to be a pool slot.
- Pool workers use `--max-old-space-size=2048` by default (respecting explicit operator overrides) instead of the 512 MiB single-Workspace worker default, so up to 16 concurrent slots do not artificially share a single Workspace's heap cap.
- **Drain (`stopDrained`)**: when a binding's slot is hosted on a pool worker currently tracked by `LocalPhysicalWorkerPool`, `stopDrained` unregisters only that slot via `/contexts/unregister`, verifies `stopped: true`, removes the lease from `owned`, and marks only that binding `RETIRED` without destroying the shared physical process.
- On graceful shutdown the durable Broker stops idle workers and detaches workers with reserved slots. After a restart, it reattaches to each live slot using the persisted lease and `v3/attest`. New bindings use a fresh pool.
- To drain a detached slot, the Broker derives the control token in memory from the current or previous Broker credential key, a dedicated pool label, host boot and namespace identity, PID and process start time. The worker receives only the derived token. Authenticated unregister with `closeIfEmpty: true` closes the old worker after the last slot finishes teardown. If no key matches, drain returns retryable `503 workspace_close_stop_unconfirmed`. A slot returning HTTP 401 can still have writers shutting down. Operator stop requires the original process to be gone or a recorded retirement.
- Each Workspace has its own Tool v3 publisher registry and publication installation route. Shutdown closes upgraded Web Terminal sockets before waiting for the HTTP listener to stop.
- **Non-durable release (`stop`)**: calls `/contexts/unregister` and removes the lease from `owned` only after unregister succeeds (or the worker process is already dead); transient unregister failures propagate a failed `CompletionStage` (`retryable` error) while keeping the lease owned so a retry can re-attempt cleanup. Same-seed `startPooled` retries converge on the already-owned live lease without re-registering conflicts or unregistering the issued slot.
- **Crash recovery**: if a shared physical worker exits unexpectedly, existing bindings fail closed on reconcile (`NOT_FOUND` with `JOURNAL_LOST`), and subsequent provisions transparently spawn a replacement physical worker.

### Slot cap and multi-worker scaling

- Java reserves a slot for each seed before registration and counts in-flight requests toward the 16-slot limit. Retries reuse that reservation even at capacity. An explicit full response allows another placement. Exhausting capacity returns retryable `503 runtime_pool_capacity` and restores the durable intent so the Broker can retry the same binding.
- Before sending a durable registration, Java records the chosen process and endpoint. If the reply is lost, it retries on the same live worker. Reconciliation can still attest a committed slot after a restart. An ambiguous reply does not authorize creating a second slot elsewhere.
- Node also enforces `MAX_MANAGED_RUNTIME_POOL_SLOTS = 16` independently as defense-in-depth, returning `503 managed_runtime_pool_full` if a registration would exceed the cap.
- Pool slots are never created for `provider-options.cgroup-root` or `private-rootfs` configurations (`withPhysicalWorkerPool(true)` throws `IllegalArgumentException` at wiring time), never for Managed Extension execution (`managedExtensionCacheDirectory` set), never for Linux cgroup-scoped durable units, and never for confined capability digests.

### Measured benefit (macOS arm64, Node.js 24.18.1, warm `read_file` on each slot)

| Workspaces | Before: N processes (total RSS / median cold start per process) | After: pooled (processes / total RSS / all slots warm) | RSS saved           |
| ---------: | --------------------------------------------------------------- | ------------------------------------------------------ | ------------------- |
|          1 | 1 proc / 136.7 MiB / 233 ms                                     | 1 proc / 136.8 MiB / 295 ms                            | 0%                  |
|          4 | 4 procs / 546.5 MiB / 228 ms                                    | 1 proc / 137.2 MiB / 319 ms                            | 409.2 MiB (74.9%)   |
|          8 | 8 procs / 1,093.2 MiB / 219 ms                                  | 1 proc / 137.0 MiB / 357 ms                            | 956.2 MiB (87.5%)   |
|         16 | 16 procs / 2,185.5 MiB / 215 ms                                 | 1 proc / 137.1 MiB / 444 ms                            | 2,048.4 MiB (93.7%) |

Per-slot HTTP registration on an already-listening pool worker took a median of ~2 ms. The 16-slot per-process cap covers a common local developer multi-Workspace workload within a single ~137 MiB process.

### Configuration

- Property: `qwen.managed-agent.runtime-broker.physical-worker-pool-enabled`
- Environment variable: `QWEN_MANAGED_AGENT_RUNTIME_PHYSICAL_WORKER_POOL_ENABLED`
- Default: `false` in `application.yml`; `true` in `application-managed-local.yml`.

## Risks and trade-offs

- A single process crash affects up to 16 Workspaces. Loss of the worker journal can require operator recovery before the affected bindings can be replaced.
- Keep previous Broker credential keys available until all workers started with those keys have drained. Disabling the pool prevents new pooled placements and still allows existing slots to drain.

## Verification

Regression checks cover re-acquisition after a Broker restart, draining siblings independently across key rotation, registration reply loss, capacity recovery on the same binding, per-slot Tool v3 publication and shutdown with a connected terminal.

The initial implementation was tested as follows.

- **Node unit & isolation tests** (`packages/serve/src/managed-runtime-pool-worker.test.ts`, plus `managed-context-worker.test.ts`, `managed-runtime-worker-routes.test.ts`, `managed-runtime-attestation-worker.test.ts`, `process-env-guard.test.ts`): passed, covering strict boot validation, concurrent `read_file` & `run_shell_command` across two Workspaces with identical `sessionId`/`callId`, cross-Workspace path escape refusal, cross-Workspace attest 409, pool/slot token separation, and per-slot unregister without affecting sibling slots.
- **Java unit & real-worker interop tests** (`LocalPhysicalWorkerPoolTest`, `ManagedLocalConfigurationTest`, `LocalProcessRuntimeProvisionerTest`, `DurableLocalProcessRuntimeProvisionerTest`, `LocalRuntimeProviderFactoryTest`, `RuntimeBrokerServiceTest`): 307 tests passed (1 Linux-only skip on macOS), 0 Checkstyle violations, 0 SpotBugs warnings — including real `node packages/cli/dist/index.js managed-runtime-worker` multi-Workspace sharing, isolation, release, durable `stopDrained`, and crash recovery.
- **Real Local Managed Agent E2E (`qwen serve --managed`)**: 3 independent Workspaces created via WebShell shared **1** physical `managed-runtime-worker` OS PID (confirmed via `LocalRuntimeStore` and `ps`), concurrent `read_file` and `run_shell_command` remained strictly isolated, cross-Workspace `runtimeSessionId` reuse was rejected with 409, and closing Workspace C via WebShell `/sessions/close` retired only C (`1 RETIRED, 2 READY`, Session C `closed`) while Workspaces A and B continued executing on the exact same shared PID.
