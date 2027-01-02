# Sessionless warm for shared external Workspaces

[English](2026-11-30-managed-external-workspace-sessionless-warm.md) | [简体中文](2026-11-30-managed-external-workspace-sessionless-warm.zh-CN.md)

## Problem

An embedding host can register persistent external storage with `isolationClass = "workspace"` and materialize its external Workspace before any Session exists. However, Runtime Broker warming currently accepts only a `harnessSessionId`, and `WorkspaceRuntimeProvisioner.createRequest` always resolves a persisted Session record.

When a host starts the physical sandbox at Workspace creation time, it cannot yet obtain the Broker-minted `boot` document. Hosts are forced into a two-stage standby launch followed by a private side-channel claim when the first Session arrives, adding an extra control plane, extra credentials, and startup readiness races before the first native binding commits.

## Design

Expose an embedded Broker operation to warm a registered, non-ephemeral shared external Workspace without an owning Session:

- `RuntimeBrokerOperations.warmExternalWorkspace(tenantId, workspaceId, workspaceGeneration, actorId)` delegates through `HarnessSessionResolver.resolveExternalWorkspaceAdmission(...)` to `WorkspaceRuntimeResolver.resolveExternalWorkspace(...)`.
- Authorization stays inside Managed Agent and fails closed:
  - `WorkspaceExecutionStore.authorizeExternalWorkspace(...)` validates the actor key, requires external Files admission (`externalFilesAllowed` on the root Workspace context), and checks in SQL that `ma_workspace` is `ACTIVE` and `ROOT` with matching generation, `CONFIG_REF`, `POLICY_REF`, `storage_id = workspace_id`, that `ma_storage` is `EXTERNAL` and `REGISTERED`, and that `ma_workspace_access` grants the actor at least `OPERATOR` (`OPERATOR` or `OWNER`).
  - `WorkspaceRuntimeResolver.resolveExternalWorkspace(...)` refuses managed extensions, missing registrations, ephemeral storage, and any storage whose effective isolation class is not `"workspace"`, then builds the exact `RuntimeScope` with `WorkspaceExecutionProfile.CAPABILITY_DIGEST` and `"workspace"` isolation and verifies `requireExternalWorkspaceCurrent(...)`.
- `WorkspaceRuntimeProvisioner.createRequest(scope, null, null)` admits this sessionless path only for `workspace`-isolated `CAPABILITY_DIGEST` scopes without lifecycle authority, re-verifies `requireExternalWorkspaceCurrent(...)`, and asserts that the delegated provisioner returns a matching `external-workspace` request with `storageId = workspaceId` and `isolationKey = null`.
- `RuntimeBrokerService.warmExternalWorkspace(...)` validates all returned scope fields and placement predicates, then executes the existing `bindingProvisioning.ensureBinding(request)` flow.

Because `RuntimeProvisionRequest` for `isolationClass = "workspace"` already carries `isolationKey = null`, the resulting `RuntimeBindingRecord`, `RuntimeProvisionSeed`, handle, and attested `RuntimeLease` have the exact same request key as subsequent Sessions created on that Workspace.

## Constraints and boundaries

- Applies only to registered non-ephemeral external storage with effective `isolationClass = "workspace"` and the external Files capability profile (`WorkspaceExecutionProfile.CAPABILITY_DIGEST`). Session-isolated, ephemeral, local-process, SSH, and static placements are refused.
- Does not add a public or internal HTTP route or alter OpenAPI / WebShell surfaces; it is an embedded Java control-plane operation parallel to `retireStorageBinding`.
- Storage fences still apply inside `RuntimeBindingRepository.findOrCreate`: warming a fenced storage fails with `409 workspace_migrating`.
- Zero-session `READY` bindings continue to retire through the existing fenced `retireStorageBinding` path. Unfinished first-provision drain remains governed by the existing recovery and retirement rules.

## Validation

- Unit and embedded H2 tests verify:
  - Provisioning a registered `workspace`-isolated external Workspace before any Session exists yields a `READY` binding and delivers the native `boot` document on the first `provision` call.
  - A subsequent Session created on the same Workspace reuses the exact `bindingId`, `generation`, and `lease` on `warm` and `acquire` without invoking `provision` again; a second Session shares the same binding.
  - Concurrent `warmExternalWorkspace` calls coalesce onto one `provision` call.
  - Refusals cover unauthorized actors, `READER` grants, mismatched `workspaceGeneration`, non-`ACTIVE` Workspaces, ephemeral storage, `session`-isolated storage, disabled external Files admission, non-external provisioners, and fenced storage (`workspace_migrating`).
  - A zero-session `READY` binding retires cleanly through `requestStorageFence` + `retireStorageBinding` and stops the original worker.
- Real MySQL 8.4 integration test exercises the SQL authorization join, binding persistence, Session reuse, concurrent warm, fenced refusal, and zero-session retirement against the canonical Managed schema.
