# Managed Agent & Daemon Shared GitHub PR Support (Slice 1 + Slice 2)

> [中文版](./2026-12-19-managed-shared-github-pr.zh-CN.md)

## 1. Motivation & Goals

Daemon (`qwen serve`) already provides a complete GitHub Pull Request experience backed by `packages/core/src/utils/github-prs.ts`, `packages/core/src/tools/shell-pr-binding.ts`, `packages/core/src/services/session-pr-service.ts`, and reusable Web Shell components (`SessionPrBadge`, `BindSessionPrDialog`, `GitHubPrsDialog`). Previously, Managed Agent (`qwen serve --managed` and remote multi-tenant `managed-agent-server`) marked all Workspace/Session PR capabilities as `NO_MANAGED_EQUIVALENT`, leaving Managed sessions without native PR bindings, badges, automatic `gh pr create` capture, or read-only PR browsing.

This design brings Slice 1 (native Session PR bindings, auto-capture, and badges) and Slice 2 (Workspace read-only PR list, resolve, files, and status refresh) to **both** local `qwen serve --managed` and remote multi-tenant Managed Agent deployments by **sharing** the existing TypeScript GitHub engine and Web Shell UI rather than maintaining a second implementation in Java.

### Non-Goals (Deferred / Out of Scope)

- PR write mutations (`merge`, `auto-merge`, `update-branch`, `dismiss`), `workspace/setup-github`, and `/autofix-pr` watches remain disabled in Slice 1+2.
- Unifying PR Watch state machines (`pr-watch-evaluator.ts` extraction into `packages/core` and expanding Managed PR Watch from 3 to 8 transitions) is scoped to Slice 3.

## 2. Shared vs. Diverged Boundaries

| Layer                      | Shared Implementation                                                                                                                                                                                                     | Explicit Divergence                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub / PR Engine**     | `packages/core/src/utils/github-prs.ts`, `packages/core/src/tools/shell-pr-binding.ts`, `packages/core/src/services/session-pr-service.ts` executed in Node (`managed-runtime-bootstrap` worker & `ManagedToolExecutor`). | None — Java control plane never re-implements `gh` CLI or GraphQL parsing.                                                                                                                                                                                                                                                                                                                                                                                          |
| **Persistence**            | Identical JSON shape (`SessionPrInfo` / `WebShellSessionPr`).                                                                                                                                                             | Daemon writes `chats/<sid>.pr.json`; Managed persists in SQL (`ma_session_record` + `ma_resource`, zero schema migration) so multi-instance control planes stay consistent.                                                                                                                                                                                                                                                                                         |
| **Credentials & Security** | Same `env` injection contract into `github-prs.ts`.                                                                                                                                                                       | Remote multi-tenant Managed is **strictly token-only** (workspace credential first, falling back to an active GitHub Channel credential bound to the same workspace) and isolates `GH_CONFIG_DIR` so host `gh` credentials can never leak across tenants. Local `qwen serve --managed` explicitly enables `qwen.managed-agent.runtime-broker.local-github-auth-enabled=true` (refused at startup for non-`local-process` provisioners) to allow host `gh` fallback. |
| **Web Shell UI**           | `SessionPrBadge`, `BindSessionPrDialog`, `GitHubPrsDialog`, `GitHubPrDetailView`.                                                                                                                                         | Thin optional `adapter` prop on `BindSessionPrDialog` and `GitHubPrsDialog`; Daemon continues using `useWorkspace()` by default with zero behavior change.                                                                                                                                                                                                                                                                                                          |

## 3. Credential Resolution & Isolation

For every workspace GitHub operation, `ManagedGitHubPrService` resolves credentials in strict priority order:

1. **Workspace explicit GitHub token** — stored encrypted with `SecretProtector` (`AesGcmSecretProtector`) in `ma_extension_settings` under reserved `extension_id = "__qwen_workspace_github__"` (newest `settings_revision`). API responses never return plaintext tokens; status endpoints return only `{ configured, source, host, localGhFallbackEnabled }`.
2. **Active GitHub Channel token fallback** — if no explicit workspace token is set, looks up an active (`state <> 'disconnected'`) `ma_channel_instance` row with `(tenant_id, workspace_id, platform = 'github')` and checks its encrypted token under reserved `extension_id = "__qwen_channel_github__:" + channelId` in `ma_extension_settings`.
3. **Host `gh` fallback (Local Managed only)** — allowed **only** when `qwen.managed-agent.runtime-broker.local-github-auth-enabled=true`. Startup validation in `ManagedAgentProperties` rejects `local-github-auth-enabled=true` whenever the provisioner is not `local-process` or external/SSH provisioners are configured.

When executing with an explicit token (`mode: "token"`), the Node worker constructs a minimal `env` carrying `GH_TOKEN` (and optional `GH_HOST`) together with a non-existent isolated `GH_CONFIG_DIR` sentinel so `gh` never falls back to the host user's `~/.config/gh/hosts.yml`. Tokens are passed only over stdin JSON to the short-lived worker process, never in CLI arguments, logs, or error strings (error messages scrub the token before returning).

When no credential is available in remote mode (`local-github-auth-enabled=false`), the server fails closed with HTTP `409` (`github_credential_required`) without spawning `gh`.

## 4. Zero-Migration Persistence Layout

No changes to `V1__managed_schema.sql` or `FROZEN_V1_SHA256` are required:

- **Session PR Bindings (`JdbcManagedSessionPrStore`)**:
  - Stored as a single `ma_session_record` row per session with `record_kind = 'DOMAIN'`, `domain = 'session_pr'`, `record_id = 'bindings'`, referencing an inline `ma_resource` (`storage_kind = 'MYSQL_INLINE'`, `kind = 'managed-session-pr-bindings'`, `state = 'REFERENCED'`) plus `ma_resource_ref` (`owner_kind = 'SESSION_RECORD'`).
  - Payload holds `{ "version": 1, "prs": [ ... ] }` matching Daemon `SessionPrInfo` fields (`number`, `url`, `state`, `headRefName`, `baseRefName`, `isDraft`, `mergeStateStatus`, `source`, `role`, `activity`, `updatedAt`), capped at `SESSION_PR_LIST_LIMIT` (10).
  - `ManagedAgentService.webShellSessions` / `webShellSession` batch-loads `prs` for all returned sessions in a single SQL query (`findSessionPrs(tenantId, sessionIds)`) and attaches them to `WebShellSession.prs`.
- **Workspace GitHub Credentials (`JdbcWorkspaceGitHubCredentialStore`)**:
  - Stored encrypted in `ma_extension_settings` using `SecretProtector` with AAD bound to `(tenantId, workspaceId, extensionId, revision)`. Setting a blank/cleared credential appends a new revision with empty `{}` so clearing is monotonic and auditable.

## 5. Shared Node Execution Path & Auto-Capture

### 5.1 Workspace GitHub Worker (`managed-workspace-github.ts`)

Reuses the existing `WorkspaceFileStore` scope validation (`LOCAL` via `LocalWorkspaceFiles.readGitHub` / `WorkspaceFileProcess` and `SSH_LOCAL` via `SshWorkspaceFiles.github` / `SshWorkspaceService`) into `managed-runtime-bootstrap.ts` (`operation: "probe"`, `request.github`):

- Supported operations: `list`, `resolve`, `files`, `refresh`.
- Directly calls `fetchGitHubPullRequests`, `fetchPullRequestByReference`, `fetchGitHubPullRequestFiles`, `fetchGitHubPullRequestViewsBatch`, and `fetchGitHubPullRequestCommentActivitiesBatch` from `@qwen-code/qwen-code-core/utils/github-prs.js`.
- Dedicated bounded stdout limit (`2 MiB`) and timeout (`30s`) on `LocalWorkspaceFiles.readGitHub` so large PR lists / diffs do not trip the `64 KiB` workspace-file cap.

### 5.2 Automatic `gh pr create` Capture

- `packages/core/src/tools/shell-pr-binding.ts` gains an optional `onPrCreated?: (pr: CreatedSessionPr) => Promise<void> | void` callback (default behavior unchanged for Daemon).
- `packages/core/src/tools/shell.ts` forwards an optional per-invocation `onSessionPrCreated` hook from `ShellToolInvocation.execute` options to `bindGhPrCreateOutcomes`.
- `ManagedToolExecutor` passes an `onSessionPrCreated` collector per shell invocation and attaches verified created PRs to `ManagedToolResultPayload.createdPrs` (and v3 `ToolResultEnvelope.createdPrs`, outside the model-facing `managedToolDigest`).
- `hosted-workspace-tool-turn.ts` forwards `createdPrs` best-effort to `POST /internal/managed-session-store/v1/sessions/{sessionId}/prs:record` using the existing writer credential, upserting the binding into `JdbcManagedSessionPrStore`.

## 6. Control Plane API Surface

All new routes are registered in `SurfaceRegistry` with tenant and actor/workspace authorization:

| Route                                                                     | Scope / Auth            | Description                                                                                                     |
| ------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `POST /api/agent/web-shell/v1/sessions/prs/bind`                          | Session operator        | Bind a PR by URL (works offline) or number/ref (resolves via shared worker) and persist in `ma_session_record`. |
| `POST /api/agent/web-shell/v1/sessions/prs/unbind`                        | Session operator        | Unbind a PR by `number` (and optional `url`).                                                                   |
| `POST /api/agent/web-shell/v1/sessions/prs/refresh`                       | Session reader          | Refresh state, checks, and comment activity for bound PRs via shared worker and persist updated snapshot.       |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/list`                 | Workspace reader        | Read-only PR list (`state`, `author`, `search`, `limit`) via shared worker.                                     |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/resolve`              | Workspace reader        | Resolve a PR reference (`#123`, `123`, or URL) via shared worker.                                               |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/files`                | Workspace reader        | Read-only PR changed files & patches via shared worker.                                                         |
| `POST /api/agent/web-shell/v1/workspaces/github/credentials/status`       | Workspace reader        | Return credential status (`configured`, `source`, `host`, `localGhFallbackEnabled`) without secrets.            |
| `POST /api/agent/web-shell/v1/workspaces/github/credentials/set`          | Workspace operator      | Save or clear encrypted workspace GitHub token & optional host.                                                 |
| `POST /internal/managed-session-store/v1/sessions/{sessionId}/prs:record` | Internal session writer | Upsert auto-captured `gh pr create` PR bindings from Hosted Harness.                                            |

## 7. Web Shell UI Reuse

- `BindSessionPrDialog`: accepts optional `adapter?: SessionPrBindAdapter` (defaulting to `useWorkspace()`). Managed passes an adapter backed by `JavaManagedAgentClient`.
- `GitHubPrsDialog`: accepts optional `adapter?: GitHubPrsAdapter` (defaulting to `useWorkspace()`). Managed passes a read-only adapter (disabling PR creation, autofix, and write actions while preserving list, search, quick filters, detail diff view, and linked sessions).
- `ManagedSessionNavigationRow`: renders `SessionPrBadge` for `session.prs`.
- `ManagedSessionsPage` & `ManagedWorkspaceNavigation`: expose session PR bind/refresh actions, workspace Pull Requests dialog entry, and workspace GitHub token setup/status control.

## 8. Acceptance Criteria

1. Local `qwen serve --managed` works out-of-the-box with host `gh` login (when no explicit workspace token is configured) and also honors an explicit workspace token when configured.
2. Remote multi-tenant Managed refuses host `gh` at startup if `local-github-auth-enabled=true` is combined with non-local provisioners, and fails closed (`409 github_credential_required`) when neither a workspace token nor an active workspace GitHub Channel token exists.
3. Workspace explicit token takes precedence over Channel token fallback; plaintext tokens never appear in API responses, logs, or error messages.
4. Sessions support manual bind (URL offline or number online), unbind, status refresh, and automatic `gh pr create` binding, all projected onto `WebShellSession.prs` in a single batch query.
5. `BindSessionPrDialog`, `GitHubPrsDialog`, and `SessionPrBadge` are reused directly by Managed without duplicating components or regressing Daemon behavior.
6. All Java (`SurfaceRegistryGateTest`, `ManagedAgentPropertiesTest`, `ConfigurationReferenceGeneratorTest`, new PR & credential tests) and TypeScript (`core`, `cli`, `web-shell`) unit tests, build, lint, and typecheck pass.
