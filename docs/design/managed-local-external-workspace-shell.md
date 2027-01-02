> **Partially superseded:** per-Session classifier `auto` and Full Access (`yolo`) on external foreground Shell were
> later admitted through the `external-shell-approval-selection/1` Harness capability; deployment defaults stay
> asking-only. See [external Shell approval modes](2026-12-31-managed-external-shell-approval-modes.md).

# Managed-Local External-Workspace Shell Opt-In & Effective Capabilities

[English](./managed-local-external-workspace-shell.md) | [简体中文](./managed-local-external-workspace-shell.zh-CN.md)

## Problem Statement

When a Personal Worker node connects to `qwen serve --managed` with `files/1`, `fg-shell/1`, and `terminal/1` capabilities and binds an external workspace (`pw_*`), two issues combine to confuse users and block remote foreground Shell:

1. **No managed-local opt-in path for external-workspace Shell**:
   - `packages/managed-agent-server` already provides `qwen.managed-agent.harness.external-workspace-shell-enabled` (default `false`), which requires external workspace files configuration, `qwen.managed-agent.tool-publication.enabled=true`, `bound-session-isolation-class=session`, and `approvalMode` in `{"default", "auto-edit"}` (never `yolo`).
   - `packages/serve` currently has no opt-in switch to configure `external-workspace-shell-enabled` and its loopback `tool-publication` settings, and `ManagedLocalConfiguration` registers no local `ToolPublicationObjectStore` bean while intentionally rejecting OSS `object-storage.enabled`.
   - `managed-local-aot.ts` would otherwise keep Spring AOT enabled even though the `server-local` AOT graph is pre-compiled with `tool-publication.enabled=false`.
   - When Web Shell creates a built-in `qwen-code` session on an external workspace (`requestedToolProfile == null`), `ExternalWorkspaceSessionPolicies.creationPin` unconditionally selects `hosted-workspace-external-files/1` even when the deployment explicitly enables `external-workspace-shell-enabled` and the workspace is eligible.
2. **Misleading capability surfaces in Web Shell**:
   - Remote Compute Nodes displays the node's raw `fg-shell/1` badge without stating whether bound workspaces on this server effectively run as **Files only** vs **Files + Shell (approval required)**.
   - The Bind Workspace dialog (`WorkerWorkspaceBindDialog`) gives no effective-mode disclosure before binding.
   - `java-managed-agent-provider.ts` drops `session.capabilities.foregroundShell` from `ManagedAgentSessionSummary`, and `ManagedSessionsPage` does not surface whether an external-workspace session is running in Files-only vs Files + Shell (or Shell unavailable) mode.

## Goals

- Provide a single, explicit, **default-off** managed-local opt-in switch (`QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true`) aligned with existing `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_*` environment conventions.
- Enforce fail-closed validation on both `serve` and Java sides, preserving every existing security invariant (worker gateway required, `approvalMode` strictly `"default"` or `"auto-edit"`, never `"yolo"`, OSS disabled in `managed-local`, loopback-only `tool-publication.service-base-url`).
- Support local filesystem tool publication storage in `managed-local` when `tool-publication.enabled=true` and `object-storage.enabled=false`, and disable Spring AOT when tool publication / external Shell is opted in at runtime.
- Negotiate `hosted-workspace-external-shell/1` automatically for built-in `qwen-code` sessions on eligible durable external workspaces when `requestedToolProfile == null` and `externalShellAllowed` is true, while keeping explicit requests, stored `AgentDefinition` pins, ephemeral workspaces, and default-off deployments unchanged.
- Expose effective deployment external-workspace Shell status on `/managed/local/ops/status` (and `qwen daemon status`) and clearly render effective workspace/session capabilities in Web Shell (`RemoteComputeNodesCard`, `WorkerWorkspaceBindDialog`, and `ManagedSessionsPage`).

## Non-Goals

- Changing Personal Worker CLI/agent protocol (`packages/cli/src/worker/**`) or weakening local `--no-shell` enforcement.
- Enabling external workspace Shell by default. (Per-Session `auto` and `yolo` were later admitted when the Harness advertises `external-shell-approval-selection/1`; see [external Shell approval modes](2026-12-31-managed-external-shell-approval-modes.md).)
- Allowing OSS object storage in `managed-local` or enabling background Shell / monitors on `hosted-workspace-external-shell/1`.

## Architecture & Key Decisions

### 1. Java Server (`packages/managed-agent-server`)

- **Local `ToolPublicationObjectStore` (`ManagedLocalConfiguration` + `ManagedLocalToolPublicationObjectStore`)**:
  - Registered only under profile `managed-local` with `@ConditionalOnProperty(prefix = "qwen.managed-agent.tool-publication", name = "enabled", havingValue = "true")` and `@ConditionalOnMissingBean(ToolPublicationObjectStore.class)`.
  - Publication objects live in `<QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY>/tool-publications` (POSIX mode `0700`). A private staging file is flushed with `FileChannel.force(true)` before creating a hard link named by the SHA-256 digest of the key. An existing target keeps its original bytes. Filesystems without hard links return a storage error without writing to the final path. Startup removes only regular `.tmp-<UUID>` staging files older than the configured deletion grace. Reads remain guarded, symlinks are rejected and deletion is idempotent.
  - `ManagedLocalConfiguration` continues to reject `objectStorage.isEnabled()` (OSS), `eventTransport.isEnabled()`, and `sessionResourceGc.isEnabled()`, and additionally enforces `requireLoopbackUrl(properties.getToolPublication().getServiceBaseUrl())` whenever `toolPublication.isEnabled()` is true.
- **Per-Workspace Shell Capability Sync & Built-in `qwen-code` Profile Selection (`ExternalStorageRegistration`, `ExternalStorageRegistry`, `ExternalStorageRegistrationStore`, `ExternalStorageRegistrationController`, `ExternalWorkspaceEligibility`, `ExternalWorkspaceSessionPolicies`, `ManagedAgentService`)**:
  - Initial registration omits the optional boolean `foregroundShellSupported` to keep retry digests stable. Java recognizes Personal Worker bindings by the physical key and workspace ID formats (`pwk_` plus 48 lowercase hex digits and `pw_` plus 16). They stay files-only until explicitly confirmed as `true`. Other providers retain their legacy default.
  - Gateways connected to Java serialize updates per node. New bindings and capability changes during a pass trigger another pass. A 404 allows Serve to backfill the registration. The gateway retries on the next heartbeat or rebind.
  - Gateways without a Java client return live capabilities on bind and workspace listing. Serve updates Java after confirming the binding. With external mode, same-origin management and Shell enabled, Serve checks workspaces visible to the current tenant and actor at startup and 10 seconds after each pass. It syncs only changed or failed entries and stops at shutdown. The operator token stays on loopback.
  - Adds an internal operator route `POST /internal/managed-workspaces/v1/storage:update-capabilities` (route ownership: **persisted-workspace**, scoped strictly to `(tenantId, providerId, storageId)` on `REGISTERED` `EXTERNAL` rows) that updates **only** `alias.foregroundShellSupported` in `registration_json` without mutating immutable identity columns (`physical_id`, `alias_path_hash`, `mount_root`, `registration_revision`). Each update validates row/column consistency (`physical_id`, `registration_revision`, `mount_root`, `storage_kind`); deliberately unlike `find()`'s inner-join miss (a `404` that the gateway treats as backfill-eligible), a missing `ma_storage_owner` row (`LEFT JOIN` null `mount_root`) and drifted rows return `409 external_storage_registration_mismatch` (non-backfillable, non-retryable) so a corrupt row never triggers backfill or a contradictory receipt, and ephemeral rows are refused outright. Writes use optimistic single-statement CAS on the exact prior `registration_json` (no tenant placement lock and no explicit transaction; bounded retries on CAS conflict then a retryable `409 external_storage_conflict`), so `updated=false` no-op receipts are linearizable with concurrent writers. A gateway with a Java client invokes it serialized per node on reconnect/heartbeat (reconciling existing and pre-PR workspaces whenever a node toggles `--no-shell` ↔ shell-enabled) and on re-bind; as defense-in-depth, `provider-service.ts` also fails closed with `409 personal_worker_shell_disabled` on `/provision` if an `EXTERNAL_SHELL` boot targets a node currently lacking `fg-shell/1`.
  - `ExternalWorkspaceEligibility` disallows `EXTERNAL_SHELL` when `foregroundShellSupported == false`, when the workspace is ephemeral, or when `isolationClass == "workspace"`.
  - When `external == true`, `resolvedPin.digest() == null` (built-in `qwen-code`), and `requested == null`, `ExternalWorkspaceSessionPolicies.creationPin` selects `WorkspaceToolProfiles.EXTERNAL_SHELL` if and only if `externalProfileAllowedOrRefuse(workspaces, binding, WorkspaceToolProfiles.EXTERNAL_SHELL)` is true; otherwise it selects `WorkspaceToolProfiles.EXTERNAL_FILES`.
  - Explicit `requestedToolProfile` values and stored `AgentDefinition` pins (`resolvedPin.digest() != null`) remain untouched.
  - `ManagedAgentService.foregroundShell(...)` already reports `true` for active eligible `EXTERNAL_SHELL` sessions, `false` when an `EXTERNAL_SHELL` session is blocked by disabled/invalid admission, and `null` (omitted) for `EXTERNAL_FILES` sessions.

### 2. Managed-Local Serve & SDK (`packages/serve`, `packages/sdk-typescript`)

- **Environment Opt-In (`QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL`)**:
  - Added to `MANAGED_LOCAL_WORKER_GATEWAY_ENV_KEYS`, parsed strictly via `parseBooleanFlag` (default `false`), and forwarded by `buildManagedLocalWorkerGatewayChildEnv` in `daemon-managed.ts`.
  - **Fail-closed checks**:
    - Rejected if worker gateway is disabled (`mode === 'disabled'`, including explicit `QWEN_MANAGED_LOCAL_WORKER_GATEWAY=false`).
    - Rejected in `external` gateway mode if `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_URL` or `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PROVIDER_TOKEN` is missing.
    - Rejected if managed-local `approvalMode` is not `"default"` or `"auto-edit"` (never `"yolo"`).
  - Checked early in `buildManagedLocalWorkerGatewayChildEnv` and `runManagedLocalServe` (before spawning worker gateway or Java) and inside `buildManagedLocalWorkerGatewayJavaEnv` / `managedLocalJavaEnvironment`.
- **Java Launch Properties (when `externalShell === true`)** (`managed-local-external-shell.ts`):
  - Sets `qwen.managed-agent.harness.external-workspace-shell-enabled=true`, `qwen.managed-agent.tool-publication.enabled=true`, `qwen.managed-agent.tool-publication.gc-enabled=true` (reclaiming retired captures so the 256 MiB tenant quota cannot lock out permanently), `qwen.managed-agent.object-storage.enabled=false`, `qwen.managed-agent.runtime-broker.bound-session-isolation-class=session`, loopback `qwen.managed-agent.tool-publication.service-base-url` (pointing to the Java internal/main loopback URL), and bounded default capacities/timeouts (`16 MiB` execution, `64 MiB` session, `256 MiB` tenant, `8` active captures, `2` entry concurrency, `60s` operation timeout, `30s` claim timeout, `1 MiB/s` verification rate, `120s` max verification timeout).
- **Spring AOT Guard (`managed-local-aot.ts`)**:
  - Adds `QWENMANAGEDAGENTTOOLPUBLICATIONENABLED`, `QWENMANAGEDAGENTHARNESSEXTERNALWORKSPACESHELLENABLED`, and `QWENMANAGEDAGENTEXTERNALWORKSPACESHELLENABLED` to `DYNAMIC_CONDITIONAL_KEYS` so Spring AOT backs off when runtime opt-in enables beans absent from the build-time AOT graph.
- **Ops Status & Storage Disclosure (`GET /managed/local/ops/status`)**:
  - Route ownership: existing **process-global** managed-local ops status route (read-only).
  - Adds optional `externalShellEnabled?: boolean` to `ManagedLocalWorkerGatewayStatus` (`packages/sdk-typescript/src/daemon/managed-local-ops-types.ts` and `packages/serve/src/managed-local-worker-gateway.ts`), populated from the active worker gateway handle, and includes `tool-publications` in `MEASURED_TOP_LEVEL_DIRS` (`managed-local-diagnostics.ts`) so local publication storage is reflected in `dataDirectoryBytes`.

### 3. Web Shell Effective Capabilities UI (`packages/web-shell`)

- **Compute Nodes & Bind Workspace (`worker-gateway-client.ts`, `RemoteComputeNodesCard.tsx`, `WorkerWorkspaceBindDialog.tsx`, `compute-nodes-messages.ts`)**:
  - Reads `workerGateway.externalShellEnabled` from `/managed/local/ops/status` (gracefully treating missing fields or 404 as unknown without failing node listing). Loading the workspace list does not wait for diagnostics.
  - Clearly distinguishes raw node capabilities (`fg-shell/1`) from the **effective bound-workspace execution mode** (accounting for server opt-in, node `fg-shell/1` capability, and workspace `isolationClass`):
    - `isolationClass === 'workspace'` → **Files only** (with explicit session-isolation hint, matching Java eligibility).
    - `externalShellEnabled === true` and node supports `fg-shell/1` (session isolation) → **Files + Shell (approval required)**.
    - `externalShellEnabled === false` → **Files only** (with both tooltip and concise inline non-hover reason hint on `RemoteComputeNodesCard` when a `fg-shell/1` node is capped by server opt-in).
    - Node lacks `fg-shell/1` → **Files only** (worker `--no-shell` policy).
  - Displays this effective mode in `RemoteComputeNodesCard` (node rows and bound external workspaces list, which is also embedded in the Managed Local ops card) and inside `WorkerWorkspaceBindDialog`. A successful rebind uses the isolation class returned by the gateway. Node and workspace isolation restrictions have visible explanations.
- **Session Capabilities (`managed-agent-provider.ts`, `java-managed-agent-provider.ts`, `ExternalWorkspaceExecutionBadge.tsx`, `ManagedSessionsPage.tsx`)**:
  - Preserves `capabilities.foregroundShell` on `ManagedAgentSessionSummary` in `toSessionSummary`.
  - Surfaces an explicit, localized capability badge on external-workspace sessions (`workspace.filesSupported === false`) in both home (`ChatContextHeader`) and standalone session headers:
    - `foregroundShell === true` → **Files + Shell** (tooltip: external workspace, approval required).
    - `foregroundShell === false` → **Shell unavailable** (new turns blocked, check worker capability and server policy). The explanation is visible without hovering.
    - `foregroundShell === undefined` → **Files only** (tooltip: external workspace running in files-only mode).

## Security & Failure Semantics

- Default remains **off** (`externalShell = false`): no deployment gains remote Shell implicitly.
- Before upgrading, back up the catalog and upgrade all readers together. Older readers reject the new key in `registration_json` once a capability sync has run, even when Shell is disabled. A binary-only downgrade can make those workspaces unavailable.
- Capability sync and the hard bind failure are **not scoped to the Shell opt-in**. A managed-local spawn gateway always holds the loopback Java operator credential, so every bind reconciles `foregroundShellSupported` even when Shell is disabled. If the capability write fails with a non-404 error the bind returns `502 capability_sync_failed` instead of silently succeeding: the durable flag is the authoritative admission input, and a silently stale flag could later admit Shell once the opt-in is turned on. The failure is retryable on rebind or the next heartbeat, and a 404 is tolerated so Serve can backfill the registration. Files-only deployments share this fail-closed bind path by design.
- The deployment default for `yolo` approval mode is strictly rejected in `serve`, `daemon-managed`, and Java `ManagedAgentProperties` alike. Per-Session `auto` and `yolo` were later admitted when the Harness advertises `external-shell-approval-selection/1`; see [external Shell approval modes](2026-12-31-managed-external-shell-approval-modes.md) ([简体中文](2026-12-31-managed-external-shell-approval-modes.zh-CN.md)).
- Local filesystem tool publication storage stays confined under `<dataDirectory>/tool-publications` with strict key sanitization, atomic create-without-overwrite, and loopback-only publication service URLs; OSS object storage remains disallowed in `managed-local`.
- Unrecognized or older servers that omit `workerGateway.externalShellEnabled` are treated as unknown (`null`) rather than falsely claiming Shell is enabled.

## Acceptance Criteria

1. Default `serve --managed` with worker gateway keeps `external-workspace-shell-enabled` off, `tool-publication.enabled` off, and `/managed/local/ops/status` reports `workerGateway.externalShellEnabled: false`.
2. Setting `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true` without worker gateway, without provider URL/token in external mode, or with `approvalMode=yolo` fails closed with an actionable error.
3. Setting `QWEN_MANAGED_LOCAL_WORKER_GATEWAY_EXTERNAL_SHELL=true` with worker gateway enabled and `approvalMode` in `{"default", "auto-edit"}` wires Java with `external-workspace-shell-enabled=true`, `tool-publication.enabled=true`, `object-storage.enabled=false`, loopback `service-base-url`, and disables Spring AOT.
4. `ManagedLocalConfiguration` provides a local `ToolPublicationObjectStore` when `tool-publication.enabled=true` and `object-storage.enabled=false`, enforces loopback `service-base-url`, and still rejects OSS `object-storage.enabled=true`.
5. Built-in `qwen-code` session creation on a durable external workspace selects `hosted-workspace-external-shell/1` when external Shell is allowed and `requestedToolProfile == null`, and stays on `hosted-workspace-external-files/1` when disabled, ephemeral, explicitly requested as files, or pinned by a stored definition.
6. Web Shell clearly displays effective **Files only** vs **Files + Shell (approval required)** in `RemoteComputeNodesCard`, `WorkerWorkspaceBindDialog`, and active external-workspace sessions in `ManagedSessionsPage`. It indicates when Shell is unavailable.
7. Direct and delegated registration reflect changes to `--no-shell` on reconnect. A binding backfilled after a 404 recovers on an unchanged heartbeat.
8. An interrupted write or missing hard-link support leaves no new final object. Publishing again preserves existing bytes. Startup cleanup preserves published objects and staging files within the grace period.
