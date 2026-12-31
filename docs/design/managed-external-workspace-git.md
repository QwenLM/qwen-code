# Managed External Workspace Read-Only Git Support

[English](managed-external-workspace-git.md) | [简体中文](managed-external-workspace-git.zh-CN.md)

## 1. Context

Managed Workspaces support read-only Git access through `POST /api/agent/web-shell/v1/workspaces/git/read` (`capabilities`, `status`, `diff`, `diffFile`, `log`), which drives both the workspace-level Git menu and the session-level Git menu in Web Shell (`discoverWorkspaceGit: true`).

Previously, `WorkspaceGitInspector` and `WorkspaceFileStore` only supported `LOCAL` and `SSH_LOCAL` storage kinds. Any workspace registered with `storage_kind = 'EXTERNAL'` (including Personal Worker workspaces backed by `worker-gateway`) and any session bound to an `EXTERNAL` workspace failed closed with HTTP `409 workspace_git_unsupported`. As a result, neither the workspace nor its sessions surfaced the Git menu in Web Shell.

## 2. Goals & Non-Goals

### Goals

- Support read-only Managed Workspace Git v1 (`capabilities`, `status`, `diff`, `diffFile`, `log`) for `EXTERNAL` workspaces and sessions bound to `EXTERNAL` workspaces through the existing `POST /api/agent/web-shell/v1/workspaces/git/read` API.
- Reuse the existing Web Shell capability discovery flow (`useManagedGitDialog`, `ManagedWorkspaceNavigation`, `ManagedSessionActions`, `ManagedWorkspaceGitDialog`) without introducing a parallel Git UI or diverging read schema.
- Define a clean provider-plane contract (`POST /workspace-git`) on `ExternalRuntimeClient` / `ExternalHttpRuntimeClient` and implement it in `worker-gateway` and the Personal Worker CLI agent (`workspace/git/1` capability).
- Preserve fail-closed behavior for unconfigured deployments, older external providers, older Personal Workers without `workspace/git/1`, offline workers, inactive nodes, private external workspaces owned by another actor, and non-Git directories.
- Handle real-world Personal Worker developer checkouts (such as large repositories with >20,000 `.git` entries, Husky `core.hooksPath`, and offline partial clones) safely without weakening `LOCAL`/`SSH_LOCAL` strictness.

### Non-Goals

- Git write mutations (`preview`, `stage`, `unstage`, `commit`, branch/remote writes, clone) for `EXTERNAL` workspaces.
- Session Worktrees (`ma_session_worktree`) or `POST /api/agent/web-shell/v1/workspaces/git/inspect` (`gitInspect` stays `false` for `EXTERNAL`, matching `SSH_LOCAL`).
- Exposing workspace file browsing or editing through this contract.

## 3. Architecture

```text
Web Shell (discoverWorkspaceGit: true)
  │ POST /api/agent/web-shell/v1/workspaces/git/read
  ▼
Java ManagedWorkspaceGitController -> WorkspaceFileStore -> WorkspaceGitInspector
  │ (resolveScope + ExternalPrivateWorkspaceGuard + ExternalStorageRegistry before/after)
  ▼ ExternalWorkspaceGit SPI -> ExternalWorkspaceGitService -> ExternalRuntimeClient.workspaceGit
  │ POST <externalProviderUrl>/workspace-git (Bearer externalProviderToken, 2 MiB max response)
  ▼
worker-gateway (providerServer -> ProviderService.workspaceGit)
  │ (verify tenant/workspace/storage registration + active/online node + capability "workspace/git/1")
  ▼ RelayCoordinator -> WORKSPACE_GIT
Personal Worker Agent (#handleWorkspaceGit -> runPersonalWorkerWorkspaceGit)
  │ (verify allowedRoots + cwdRelative + .git directory checks before/after)
  ▼ readWorkspaceGit (status v2 / diff v1 / diffFile v1 / log v1, hooks/network neutralized)
```

### 3.1 Java `managed-agent-server`

- **`contracts`**:
  - Add `default CompletionStage<Map<String, Object>> workspaceGit(Map<String, Object> request)` on `ExternalRuntimeClient` (defaults to failed `409 workspace_files_unsupported`).
  - Add `ExternalRuntimeSupport` (`createClient(ManagedAgentSettings)`) in `com.alibaba.qwen.code.runtimebroker.spi`, mirroring `SshRuntimeSupport`.
  - Add `ExternalWorkspaceGit` (`git(ContextBinding, RegisteredExternalStorage, Map<String, Object>)`) in `com.alibaba.qwen.code.managedagent.contracts.workspace`, mirroring `SshWorkspaceFiles`.
- **`runtime-external`**:
  - Implement `ExternalHttpRuntimeClient.workspaceGit(Map<String, Object>)`: `POST /workspace-git` with a 64 KiB request limit, a 2 MiB (`2 * 1024 * 1024` bytes) response limit, `Redirect.NEVER`, and bounded `externalRequestTimeout`.
  - Status mapping:
    - `200`: parse bounded JSON object.
    - `404` / `405` / `501`: fail closed with `409 workspace_files_unsupported` (or `409 workspace_git_scope_invalid` when the JSON body explicitly reports `external_storage_registration_not_found`).
    - `400`: `400 invalid_request`.
    - `409`: `409 workspace_git_scope_invalid` for registration/scope mismatch or inactive worker (`external_storage_registration_mismatch`, `external_storage_scope_mismatch`, `personal_worker_inactive`), otherwise `409 workspace_files_unsupported`.
    - `408` / `429` / `5xx` / timeout / overflow / malformed JSON: `502`/`503 runtime_external_provider_failed` (retryable).
  - Have `ExternalRuntimeProviderFactory` implement `ExternalRuntimeSupport`.
- **`control-plane`**:
  - Add `ExternalWorkspaceGitService` implementing `ExternalWorkspaceGit` and `AutoCloseable`. It rejects active SQL transactions, constructs the provider-plane payload solely from Java's verified `ContextBinding` and `RegisteredExternalStorage`, invokes `ExternalRuntimeClient.workspaceGit`, and enforces the configured request timeout.
- **`persistence`**:
  - Wire optional `ExternalWorkspaceGit` and `ExternalStorageRegistry` into `WorkspaceFileStore` via `@Autowired(required = false)` setters (keeping `WorkspaceFileStore` under its `ClassSizeRatchetTest` ceiling of 795 lines by delegating read dispatch to `WorkspaceGitInspector`).
  - For `storage_kind = "EXTERNAL"` in both `discoverCapabilities` and read operations (`status`, `diff`, `diffFile`, `log`):
    - Reject if `externalGit` or `externalStorage` is absent, if `sessionFileScope` is non-null, if `ExternalWorkspaceSessionPolicies.externalExecutionAllowedOrRefuse` is false, or if `ExternalStorageRegistry.find(tenant, storageId)` fails to return a `REGISTERED` `EXTERNAL` storage matching the configured `externalProviderId`, `binding.getWorkspaceId()`, and `actor` (when `privateOwnerActorId` is set).
    - Re-resolve scope and re-read `ExternalStorageRegistry` after the remote call; if either changed mid-flight, throw `409 workspace_file_scope_changed`.
    - Validate `capabilities` via `WorkspaceGitProtocol.capabilities(..., inspect = false)` and read payloads via `WorkspaceGitProtocol.result(...)`.
- **`server`**:
  - Add `RuntimeProviderRegistry.external()` (mirroring `ssh()`).
  - Expose an `ExternalWorkspaceGit` bean in `ManagedAgentConfiguration` whenever an `ExternalRuntimeClient` bean is supplied or `RuntimeBackendSelection` includes `EXTERNAL_WORKSPACE`.

### 3.2 Provider-Plane Wire Contract (`POST /workspace-git`)

Request body (JSON, max 64 KiB):

```json
{
  "protocolVersion": 1,
  "scope": {
    "tenantId": "<tenant>",
    "workspaceId": "<workspaceId>",
    "cwdRelative": "."
  },
  "storage": {
    "providerId": "worker-gateway",
    "physicalKey": "pwk_...",
    "registrationRevision": 1,
    "mountRoot": "/personal/pw_..."
  },
  "git": {
    "protocolVersion": 1,
    "operation": "capabilities | status | diff | diffFile | log",
    "path": "...",
    "skip": 0,
    "limit": 50
  }
}
```

Response body (HTTP `200`, JSON, max 2 MiB):

- For `operation: "capabilities"`:
  ```json
  { "workspaceGit": 1 }
  ```
- For `status`, `diff`, `diffFile`, `log`:
  ```json
  {
    "qwenVersion": "0.35.1",
    "git": {
      "protocolVersion": 1,
      "operation": "status",
      "data": { "v": 2, ... }
    }
  }
  ```
  Or a domain error envelope validated identically by `WorkspaceGitProtocol.result`:
  ```json
  {
    "qwenVersion": "0.35.1",
    "git": {
      "protocolVersion": 1,
      "error": { "code": "workspace_git_not_repository" }
    }
  }
  ```

### 3.3 `packages/worker-gateway`

- Add `POST /workspace-git` on `providerServer` (Bearer `providerToken`).
- In `ProviderService.workspaceGit`:
  - Require `protocolVersion === 1`, valid `scope` (`tenantId`, `workspaceId`, safe `cwdRelative`), valid `storage` (`providerId`, `physicalKey`, integer `registrationRevision >= 1`, `mountRoot`), and valid `git` request.
  - Resolve the registered `personal_workspaces` record and verify exact equality on `workspaceId`, `physicalKey`, `providerId`, `registrationRevision`, and `virtualMountRoot === storage.mountRoot`.
  - Verify owning worker node is `ACTIVE`, matches `workspace.actorId`, is online, and advertises capability `"workspace/git/1"` (otherwise `409 workspace_git_unsupported` for missing capability, `409 personal_worker_inactive` for inactive node, `503 personal_worker_offline` for offline node).
  - Relay `WORKSPACE_GIT` to the owning worker with `{ protocolVersion: 1, canonicalRoot: workspace.canonicalRoot, cwdRelative, git }`.
  - Re-verify workspace registration and node active state after relay returns; return parsed JSON body or map worker errors fail-closed.

### 3.4 Personal Worker CLI (`packages/cli/src/worker/`) & `@qwen-code/serve`

- Advertise `"workspace/git/1"` in `PersonalWorkerAgent.capabilities()` (regardless of `--no-shell`, because Git reads run a fixed read-only argv engine, never arbitrary shell execution).
- Handle `WORKSPACE_GIT` (`/workspace-git`) in `PersonalWorkerAgent` via a dedicated module `packages/cli/src/worker/personal-worker-git.ts`:
  - Bound concurrent Git reads per worker (`MAX_CONCURRENT_GIT_READS = 4`) and enforce a 22s deadline.
  - Verify `canonicalRoot` against `allowedRoots` (`evaluateDirectoryAccess`) before and after execution.
  - Resolve `cwdRelative` within `canonicalRoot` using `workspaceFileDirectories` (verifying root `dev`/`ino` and preventing symlink / traversal escapes) before and after execution.
  - For `capabilities`: verify `cwdRelative` is accessible and `git --version` succeeds, then return `{ workspaceGit: 1 }`.
  - For `status` / `diff` / `diffFile` / `log`:
    - Locate `.git` walking upward from `cwd` to `canonicalRoot` (stopping at `canonicalRoot`; return `workspace_git_not_repository` if absent).
    - Verify `.git` is a real directory (not a symlink or external `gitdir:` pointer) with `objects`, `refs`, `HEAD`, no `commondir` / `alternates` / `http-alternates`, valid `reftable/tables.list` if present, and unchanged structural identity before/after execution (without failing on >20,000 loose object entries in large developer repos).
    - Allow Git's regular `refs/heads` placeholder only with a validated reftable layout. Compare the resolved HEAD commit and the signatures of `HEAD`, `index` and `reftable/tables.list` before copying the index and after reading. If they change, return `workspace_git_unavailable` so a new read can retry with a consistent checkout.
    - Invoke `readWorkspaceGit` from `@qwen-code/serve/workspace-git-read.js` with explicit read-only opt-in options `{ allowOverriddenHooksPath: true, allowOfflinePartialClone: true, verifyHeadAndIndex: true }`. `readWorkspaceGit` still rejects `filter.*`, `include.*`, `includeIf.*`, `core.worktree`, `core.attributesfile`, `core.excludesfile`, `core.fsmonitor`, `diff.external`, `diff.orderfile`, `diff.*.command`, `diff.*.textconv`, and `merge.*.driver`, while neutralizing `core.hooksPath` via `-c core.hooksPath=<devNull>` and partial clone network access via `GIT_NO_LAZY_FETCH=1` + `GIT_ALLOW_PROTOCOL=""`. Default behavior of `readWorkspaceGit` for `LOCAL`/`SSH_LOCAL` remains unchanged.

## 4. Security & Failure Semantics

| Condition                                                                       | Provider / Worker                                                   | Java HTTP Response                                                 | Web Shell Effect                                    |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------- |
| Active online worker with `workspace/git/1`                                     | `200 { workspaceGit: 1 }`                                           | `200` `gitRead: true, gitInspect: false`                           | Workspace & Session Git menus enabled               |
| Older provider (no `/workspace-git`)                                            | `404`                                                               | `409 workspace_git_unsupported`                                    | Git menus hidden (non-retryable)                    |
| Older worker (no `workspace/git/1`)                                             | `409 workspace_git_unsupported`                                     | `409 workspace_git_unsupported`                                    | Git menus hidden (non-retryable)                    |
| Offline worker                                                                  | `503 personal_worker_offline`                                       | `502 workspace_git_unavailable`                                    | Hidden until reconnect; retryable on focus/reselect |
| Inactive / revoked worker or registration drift                                 | `409 personal_worker_inactive` / mismatch                           | `409 workspace_git_scope_invalid` / `workspace_file_scope_changed` | Fail closed                                         |
| Non-owner actor on private `EXTERNAL` workspace                                 | Rejected before provider call                                       | `404 workspace_not_found` / `session_not_found`                    | Hidden                                              |
| Directory is not a Git repository                                               | `200 { qwenVersion, git: { error: workspace_git_not_repository } }` | `409 workspace_git_not_repository`                                 | Dialog shows not-a-repository state                 |
| Malicious `.git/config` (`fsmonitor`, `filter.*`, `include.*`, `diff.external`) | `200 { qwenVersion, git: { error: workspace_git_unavailable } }`    | `502 workspace_git_unavailable`                                    | Fail closed                                         |
| Response exceeds 2 MiB                                                          | Bounded read overflow                                               | `502 workspace_git_unavailable`                                    | Fail closed                                         |

## 5. Verification Plan

1. **Java unit & architecture tests (`packages/managed-agent-server`)**:
   - `ExternalHttpRuntimeClientTest`: `/workspace-git` happy path, 2 MiB response bound, 404/405/409/503/timeout/redirect error mapping.
   - `ExternalWorkspaceGitTest`: `capabilities`, `status`, `diff`, `diffFile`, `log` for both workspace and session locators, `gitInspect: false`, private owner enforcement, `providerId` mismatch, mid-flight registration drift (`409 workspace_file_scope_changed`), offline (`502`), legacy provider (`409`), and transaction guard.
   - `ModuleArchitectureTest`, `ClassSizeRatchetTest`, Checkstyle (`checkstyle:check` + `checkstyle:check@runtime-broker-checkstyle`).
2. **TypeScript unit tests**:
   - `packages/serve/src/workspace-git-read.test.ts`: verify default strictness unchanged, and new read-only opt-in flags allow `core.hooksPath` / offline partial clone while still rejecting `fsmonitor`, `filter.*`, `include.*`, `diff.external`.
   - `packages/cli/src/worker/personal-worker-git.test.ts`: real Git repo `capabilities`, `status`, `diff`, `diffFile`, `log`, subdirectory `cwdRelative`, Husky `core.hooksPath`, non-Git directory, `allowedRoots` escape rejection, symlink `.git` / `alternates` / `core.fsmonitor` rejection, and `capabilities()` includes `workspace/git/1`.
   - `packages/worker-gateway/src/worker-gateway.workspace-git.test.ts`: `POST /workspace-git` auth, registration validation, missing `workspace/git/1` -> `409`, offline -> `503`, inactive -> `409`, relay happy path, mid-flight registration drift.
3. **End-to-end integration test**:
   - Real `worker-gateway` + real `PersonalWorkerAgent` (pointing at a real temporary Git repository) + Java `ExternalHttpRuntimeClient` / `ExternalWorkspaceGitService` exercising `capabilities`, `status`, `diff`, `diffFile`, and `log`.
