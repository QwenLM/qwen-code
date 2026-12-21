# Shared External Workspace Subdirectory Initialization

[English](2026-12-21-external-workspace-shared-subdirectories.md) | [简体中文](2026-12-21-external-workspace-shared-subdirectories.zh-CN.md)

Status: implemented increment, acceptance pending CI. Tracks [issue #21793](https://github.com/QwenLM/qwen-code/issues/21793) and supersedes the remaining subdirectory lifecycle gap from [issue #18544](https://github.com/QwenLM/qwen-code/issues/18544).

## Problem Statement and Background

Host applications migrating multi-workspace or multi-assistant workloads onto Managed Agent under `provisioner=external-workspace` need to run multiple isolated logical workspaces on a single shared external storage mount and worker.

On `main`, [PR #18545](https://github.com/QwenLM/qwen-code/pull/18545) already enabled `isolationClass: "workspace"` external storage registrations to admit sessions with distinct normalized `cwdRelative` values while sharing one runtime binding keyed on `mountRoot` (`ExternalWorkspaceEligibility.registrationCurrent` and `WorkspaceRuntimeResolver.resolve`). However, when a host creates a session targeting a new `cwdRelative` subdirectory that does not yet exist on the remote external mount, context installation fails on the worker:

- `POST /internal/managed-runtime/v3/context` (`registerManagedContextRoutes` in `packages/cli/src/serve/managed-context-worker.ts`) verifies `binding.cwdRelative` through `ManagedContextMount.resolve(cwdRelative)`, which requires the directory to pre-exist on disk.
- A missing `cwdRelative` returns `409 managed_context_unavailable`, causing the Broker's `WorkspaceRuntimeTransport.acquire` external path (which has already claimed storage ownership) to fail the turn with `503 runtime_session_acquire_failed`.

## Design Decision: Option 2 over Option 1

Issue #21793 evaluated two architectural directions:

1. **Option 1 (out of scope):** Allow multiple logical `ma_workspace` rows to share one external `storage_id` and decouple `ma_storage_owner` / `ma_runtime_slot` from the 1:1 `workspace_id` coupling.
2. **Option 2 (selected):** Standardize on a single registered `workspace_id` with `isolationClass: "workspace"` plus validated `cwdRelative` subdirectories under a shared external `mountRoot`, and close the missing-subdirectory initialization gap on the worker side.

### Rationale

- Option 2 builds incrementally on the shipped #18545 placement and sibling-directory containment model without rewriting control-plane ownership or requiring database schema changes.
- `ExternalWorkspaceMaterializationStore` (1:1 `workspace_id == storage_id == registeredAliasId`), `ExternalWorkspaceProvisioner` (`canonicalCwd == mountRoot`), and `V1__managed_schema.sql` remain intact and stable.

## Scope Boundaries

### In Scope

1. **Worker-side subdirectory initialization during `installContext`:** Create missing, validated `cwdRelative` subdirectories under `mountRoot` on `external-workspace` workers booted with `isolationClass: "workspace"` (and without `privateRoot`).
2. **Strict containment and no-symlink traversal:** Never create directories through symlinks (internal, escaping, or dangling), non-directory components, non-normalized paths, or replaced mount roots.
3. **Preserve existing registration fences and operator guidance:** Keep `external_storage_registration_mismatch` and immutable `mountRoot` checks unchanged; document registering the shared parent directory as `mountRoot` for new multi-workspace external instances.
4. **Explicit isolation boundary documentation:** Document that shared external storage provides directory-level soft isolation only.

### Out of Scope (Deferred)

- Option 1 multi-`ma_workspace` sharing of a single external `storage_id` / runtime slot.
- Any database schema change (`V1__managed_schema.sql` remains untouched).
- Workspace-scoped `ma_memory_store` isolation (currently `UNIQUE (tenant_id, owner_actor_key)`).
- Managed-Agent-native re-scoping of `ma_workspace` discovery/listing, `instructions_text`, `ma_workspace_access`, `ma_channel_binding`, or `ma_schedule` per subdirectory.
- Weakening or migrating existing subdirectory `mountRoot` registrations in place.
- Changing missing-directory refusal semantics on `local-process` (`WorkspaceRuntimeResolver.requireDirectory` and local workers), `ssh-process`, CSI, `privateRoot`, or `session`-isolated external workers.

## Proposed Solution

### Control-Plane Verification (No Production Changes Needed)

Control-plane admission and acquisition on `external-workspace` already avoid local filesystem inspection:

- `WorkspaceSelection` / `WorkspaceRelativePath.normalize` validates and normalizes `cwdRelative` lexically before persisting a session.
- `ExternalWorkspaceEligibility.registrationCurrent` admits arbitrary normalized `cwdRelative` values for `isolationClass: "workspace"` registrations on external Files and external public Shell/extension profiles while continuing to restrict `session`/omitted registrations to `.`.
- `WorkspaceRuntimeTransport.acquire` routes `external(context)` directly to `verifyExternalAcquisition` -> `ownership.claim` -> `delegate.installContext`, never calling `WorkspaceRuntimeResolver.requireDirectory` (which remains local-only on the `LOCAL_PROCESS` branch).

### Worker-Side `ManagedContextMount.ensureDirectory`

Add `ManagedContextMount.ensureDirectory(cwdRelative)` in `packages/cli/src/serve/managed-context-worker.ts` and invoke it only inside the `POST /internal/managed-runtime/v3/context` handler when:

```ts
transport === 'external' &&
  boot.isolationClass === 'workspace' &&
  !boot.privateRoot;
```

Execution steps inside `ensureDirectory(cwdRelative)`:

1. **Re-validate lexical normal form:** Verify `normalizeWorkspaceRelativePath(cwdRelative) === cwdRelative`; reject any invalid or non-normalized input without touching disk.
2. **Root selection `.`:** Delegate directly to `this.resolve('.')`. `ensureDirectory` never creates `mountRoot` itself (which is owned and verified by `activateManagedExternalStorage`).
3. **Read-only fast path:** Call `this.resolve(cwdRelative)`. If the directory already exists and passes storage, pinned-root, canonical-path, and `R_OK | X_OK` checks, return it without issuing any write syscall.
4. **Pre-write mount and root-pin verification:** Confirm `isHostAbsolute(mountRoot)`, run `verifyStorage()` (which checks `privateDirectory(mountRoot)` and `R_OK | W_OK | X_OK`), resolve `root = realpath(mountRoot)`, verify `stat(root)` is a directory, and confirm `{ dev, ino }` matches the pinned `#root` when already pinned. If any check fails, return `undefined` without creating anything.
5. **Component-by-component creation (no `mkdir -p`):** Walk `cwdRelative.split('/')` starting from `current = root`:
   - Verify `path.relative(root, next)` is non-empty and satisfies `isContainedRelative`.
   - Call `fs.lstat(next)` (never following symlinks):
     - If `next` exists, reject immediately if `isSymbolicLink()`, `!isDirectory()`, or `realpath(next) !== next`.
     - If `lstat` fails with `ENOENT`, re-verify that `realpath(mountRoot) === root`, `mountRoot` still has the same `{ dev, ino }`, and `realpath(current) === current`, then call `fs.mkdir(next, { mode: 0o700 })` (single level, non-recursive). If a concurrent `installContext` wins the race (`EEXIST`), re-run `fs.lstat(next)` and apply the same non-symlink, directory, and `realpath(next) === next` verification.
     - Fail closed on any other error.
6. **Final verification:** Return `this.resolve(cwdRelative)` so the installed directory satisfies the exact same storage, pinned-root, canonical-path, and access invariants as every existing directory.

### Read-Only Invariant Outside `installContext`

- Tool execution, MCP, hooks, provider routes, extension `bindContext`/probes, and sibling containment continue calling read-only `mount.resolve(cwdRelative)`.
- If an installed session directory is deleted or replaced after `installContext`, tool calls fail closed (`409`) and never silently recreate the directory.
- `session`-isolated external workers and all non-external workers (`local-process`, `ssh-process`, CSI, `privateRoot`) continue calling `mount.resolve(cwdRelative)` on `installContext` and refusing missing directories with `409 managed_context_unavailable`.

## Operator Guidance and Registration Fences

- **Do not weaken `external_storage_registration_mismatch`:** `ExternalStorageRegistrationStore` and `ExternalWorkspaceProvisioner` continue enforcing immutable alias registration and `canonicalCwd == mountRoot`. Existing registrations that pinned a subdirectory as `mountRoot` are not widened in place.
- **Multi-workspace registration pattern:** For a new multi-workspace external instance, register the shared parent directory as `mountRoot` with `isolationClass: "workspace"`, materialize the workspace, and create sessions with distinct normalized `cwdRelative` paths (for example, `projects/alpha` and `projects/bravo`). The worker initializes missing subdirectories on first `installContext` with mode `0o700`.

## Security and Isolation Boundary

- **Soft isolation only:** Sharing one external storage mount and worker across multiple `cwdRelative` subdirectories provides directory-level soft isolation (session cwd separation plus worker-side sibling-directory containment for file tools).
- **Hard isolation remains separate:** Hard multi-tenant or security-boundary isolation (filesystem/process/credential confinement across untrusted workloads) is explicitly out of scope for shared-volume workspaces and must continue using dedicated workers and volumes per [issue #15081](https://github.com/QwenLM/qwen-code/issues/15081).
- **Residual risk:** Because `mountRoot` is shared across logical workspaces under one `workspace_id`, workspace-level control-plane metadata (`ma_workspace` listing, `instructions_text`, `ma_workspace_access`, `ma_channel_binding`, `ma_schedule`) and user-global `ma_memory_store` remain shared across subdirectories until addressed in dedicated follow-up work.

## Validation Plan and Acceptance Criteria

### Automated Verification

Add focused unit and loopback external-worker integration tests in `packages/cli/src/serve/managed-external-workspace-subdir.test.ts` and rerun nearby worker suites (`managed-external-publication.test.ts`, `managed-context-worker.test.ts`):

1. Missing nested `cwdRelative` subdirectories (`projects/alpha/nested`, `projects/bravo/nested`) are created with mode `0o700` during `installContext` on a `workspace`-isolated external worker; file reads/writes stay isolated per subdirectory, sibling traversal is refused, and releasing one session preserves the other.
2. Concurrent `installContext` calls targeting the same missing nested subdirectory both succeed without `EEXIST` failure.
3. Escaping symlinks, internal symlinks, dangling symlinks, and regular files anywhere along `cwdRelative` are refused with `409 managed_context_unavailable` without creating any directory through or beyond them.
4. Removing a created session directory after `installContext` causes subsequent tool execution to fail closed (`409`) without recreating the directory.
5. `session`-isolated external workers and non-external `workspace`-isolated workers still refuse missing subdirectories with `409 managed_context_unavailable` and create nothing on disk.
6. `ManagedContextMount.ensureDirectory` rejects non-normalized/traversal paths, refuses writes when the pinned `mountRoot` `(dev, ino)` has been replaced, and does not create an absent `mountRoot` for `.`.
7. Typecheck, lint, formatting, and CI gates pass with `V1__managed_schema.sql` untouched.
