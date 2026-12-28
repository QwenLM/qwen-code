# Managed Agent & Daemon Shared GitHub PR Support (Slice 1 + Slice 2)

> [中文版](./2026-12-19-managed-shared-github-pr.zh-CN.md)

## 1. Motivation & Goals

Daemon (`qwen serve`) already provides a complete GitHub Pull Request experience backed by `packages/core/src/utils/github-prs.ts`, `packages/core/src/tools/shell-pr-binding.ts`, `packages/core/src/services/session-pr-service.ts`, and reusable Web Shell components (`SessionPrBadge`, `BindSessionPrDialog`, `GitHubPrsDialog`). Previously, Managed Agent (`qwen serve --managed` and remote multi-tenant `managed-agent-server`) marked all Workspace/Session PR capabilities as `NO_MANAGED_EQUIVALENT`, leaving Managed sessions without native PR bindings, badges, automatic `gh pr create` capture, or read-only PR browsing.

This design brings Slice 1 (native Session PR bindings, auto-capture, and badges) and Slice 2 (Workspace read-only PR list, resolve, files, and status refresh) to **both** local `qwen serve --managed` and remote multi-tenant Managed Agent deployments by **sharing** the existing TypeScript GitHub engine and Web Shell UI rather than maintaining a second implementation in Java.

### Non-Goals (Deferred / Out of Scope)

- PR write mutations (`merge`, `auto-merge`, `update-branch`, `dismiss`), `workspace/setup-github`, and `/autofix-pr` watches remain disabled in Slice 1+2.
- Unifying PR Watch state machines (`pr-watch-evaluator.ts` extraction into `packages/core` and expanding Managed PR Watch from 3 to 8 transitions) is scoped to Slice 3.

## 2. Architecture & Shared vs. Diverged Boundaries

```mermaid
flowchart TB
  subgraph UI["Web Shell (Shared daemon-free UI)"]
    MC["Managed Host<br/>ManagedSessionsPage + ManagedGitHubPrsDialog"]
    DC["Daemon Container<br/>useWorkspace + PR write & decision slots"]
    SC["Shared Daemon-Free Components<br/>SessionPrBadge, BindSessionPrDialogContent,<br/>GitHubPrsDialogContent, GitHubPrDetailViewContent"]
    MC --> SC
    DC --> SC
  end

  subgraph CP["Java Control Plane & Persistence (Thin Ledger & Authz)"]
    API["ManagedGitHubPrController<br/>WebShell PR / Credential Routes + Internal /prs:record"]
    SVC["ManagedGitHubPrService<br/>3-tier credential resolution (generation-bound channel fallback)<br/>Transactional writer lease check + concurrent-safe refresh merge<br/>Remote missing credential: HTTP 409 fail-closed"]
    WFS["WorkspaceFileStore (Java)<br/>Local / SSH scope, READER vs OPERATOR authz & root identity"]
    CH["ManagedChannelService<br/>syncs generation-bound GitHub channel credential on register"]
    DB[("Zero-Migration SQL<br/>ma_session_record + ma_resource (PR bindings)<br/>ma_extension_settings (AES-GCM credentials)")]
    API --> SVC
    SVC --> DB
    SVC --> WFS
    CH --> DB
  end

  subgraph EXEC["Node Execution Surface (Reuses packages/core)"]
    WORKER["Node Bootstrap Worker<br/>managed-runtime-bootstrap probe.github -> managed-workspace-github<br/>Host/port allowlist, workspace Git root ceiling, isolated GH_CONFIG_DIR"]
    TOOL["ManagedToolExecutor + Hosted Harness<br/>broker & v3 publication acceptShell"]
    CORE["Shared packages/core Engine<br/>github-prs.ts + shell-pr-binding.ts -> gh CLI"]
    WORKER --> CORE
    TOOL --> CORE
  end

  MC -->|"WebShell REST + defaultCwdRelative / session bind(ref)"| API
  WFS -->|"Read / Refresh over stdin JSON"| WORKER
  TOOL -->|"gh pr create -> createdPrs -> POST .../prs:record"| API
```

| Layer                      | Shared Implementation                                                                                                                                                                                                     | Explicit Divergence                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub / PR Engine**     | `packages/core/src/utils/github-prs.ts`, `packages/core/src/tools/shell-pr-binding.ts`, `packages/core/src/services/session-pr-service.ts` executed in Node (`managed-runtime-bootstrap` worker & `ManagedToolExecutor`). | None — Java control plane never re-implements `gh` CLI or GraphQL parsing.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Persistence**            | Identical JSON shape (`SessionPrInfo` / `WebShellSessionPr`).                                                                                                                                                             | Daemon writes `chats/<sid>.pr.json`; Managed persists in SQL (`ma_session_record` + `ma_resource`, zero schema migration) so multi-instance control planes stay consistent.                                                                                                                                                                                                                                                                                                                   |
| **Credentials & Security** | Same `env` injection contract into `github-prs.ts`.                                                                                                                                                                       | Remote multi-tenant Managed is **strictly token-only** (workspace credential first, falling back to an active GitHub Channel credential synced on channel registration for the same workspace) and isolates `GH_CONFIG_DIR` so host `gh` credentials can never leak across tenants. Local `qwen serve --managed` explicitly enables `qwen.managed-agent.runtime-broker.local-github-auth-enabled=true` (refused at startup for non-`local-process` provisioners) to allow host `gh` fallback. |
| **Web Shell UI**           | `SessionPrBadge`, `BindSessionPrDialogContent`, `GitHubPrsDialogContent`, `GitHubPrDetailViewContent`.                                                                                                                    | Split into daemon-free `*Content.tsx` modules (adapter + render-slot driven, imported by Managed so `managed-host` bundle stays free of `daemon-react-sdk`) and thin Daemon container wrappers (`BindSessionPrDialog`, `GitHubPrsDialog`, `GitHubPrDetailView`) that wire `useWorkspace()`, row actions, and decision console by default with zero Daemon regression.                                                                                                                         |

## 3. Credential Resolution & Isolation

For every workspace GitHub operation, `ManagedGitHubPrService` resolves credentials in strict priority order:

1. **Workspace explicit GitHub token** — stored encrypted with `SecretProtector` (`AesGcmSecretProtector`) in `ma_extension_settings` under reserved `extension_id = "__qwen_workspace_github__"` (newest `settings_revision`). API responses never return plaintext tokens; status endpoints return only `{ configured, source, host, localGhFallbackEnabled }`.
2. **Active GitHub Channel token fallback** — when a GitHub channel registers via `ManagedChannelControlPlane.register`, the GitHub adapter carries its `{ token, host }` credential (preserving non-default ports) and `ManagedChannelService` stores it together with `stored.accountGeneration()` under the bounded key `"__qwen_ch_gh__:" + sha256(channelId)` (79 chars, fitting within the 128-char `extension_id` column even for max-length 128-char channel IDs). Re-registering at a newer generation without a credential clears the channel credential, stale-generation writes are refused, and `resolve` matches `stored.accountGeneration == channel.account_generation` so older tokens are never reused across generations.
3. **Host `gh` fallback (Local Managed only)** — allowed **only** when `qwen.managed-agent.runtime-broker.local-github-auth-enabled=true`. Startup validation in `ManagedAgentProperties` rejects `local-github-auth-enabled=true` whenever the provisioner is not `local-process` or external/SSH provisioners are configured.

When executing with an explicit token (`mode: "token"`), the Node worker constructs a minimal `env` carrying `GH_TOKEN` (and `GH_HOST` / `GH_ENTERPRISE_TOKEN` for enterprise hosts) together with a fresh, unpredictable non-existent `GH_CONFIG_DIR` path per invocation (random 128-bit name under `os.tmpdir()`, verified absent by `lstat` before use) so `gh` never falls back to the host user's `~/.config/gh/hosts.yml` and no local user can pre-plant a `config.yml`/`hosts.yml` for it. In `local_gh` mode it also scrubs repository-selection variables (`GIT_DIR`, `GIT_WORK_TREE`, and other `GIT_*` overrides) so Git and `gh` read the Workspace's own checkout. The worker resolves remotes from the effective fetch URLs reported by `git remote -v` (honoring `url.*.insteadOf` as `gh` does), validates every target URL or repository remote endpoint (canonical host and port) against the credential's bound host (defaulting to `github.com` for unset host; `local_gh` mode checks trusted `gh` hosts), and pins list/files/reference lookups to the fully host-qualified `--repo [HOST/]OWNER/REPO` (including `github.com/...`) so an ambient `GH_HOST` cannot redirect them, refusing mismatched hosts without spawning `gh`. It also enforces `GIT_CEILING_DIRECTORIES` and checks that any discovered Git root stays inside the verified Workspace root so parent repositories outside the Workspace are never queried. Tokens are passed only over stdin JSON to the short-lived worker process, never in CLI arguments, logs, or error strings (error messages scrub the token before returning).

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
- Dedicated bounded stdout limit (`2 MiB`) and timeout (`30s`) on `LocalWorkspaceFiles.readGitHub` so large PR lists and changed file lists do not trip the `64 KiB` workspace-file cap.
- GitHub operations use their own small concurrency budget (separate from ordinary workspace-file reads), so a slow GitHub host cannot starve latency-sensitive file reads.

### 5.2 Automatic `gh pr create` Capture

- `packages/core/src/tools/shell-pr-binding.ts` gains an optional `onPrCreated?: (pr: CreatedSessionPr) => Promise<void> | void` callback (default behavior unchanged for Daemon).
- `packages/core/src/tools/shell.ts` forwards an optional per-invocation `onSessionPrCreated` hook from `ShellToolInvocation.execute` options to `bindGhPrCreateOutcomes`.
- `ManagedToolExecutor` passes an `onSessionPrCreated` collector per shell invocation and attaches verified created PRs to `ManagedToolResultPayload.createdPrs` (and v3 `ToolResultEnvelope.createdPrs`, outside the model-facing `managedToolDigest`).
- `hosted-workspace-tool-turn.ts` forwards `createdPrs` best-effort to `POST /internal/managed-session-store/v1/sessions/{sessionId}/prs:record` on both the v2 broker result path and the v3 publication `acceptShell` path using the existing writer credential; the control plane executes the locked `authorizeOrdinary` writer lease check and `JdbcManagedSessionPrStore` upsert in the same SQL transaction so superseded or draining writers cannot commit stale bindings.
- Refresh never holds SQL locks across GitHub network calls; after the worker returns, `JdbcManagedSessionPrStore.applyRefreshUpdates` re-reads under the session row lock and updates only bindings that still exist, preserving concurrent binds and unbinds. Unbind validates that any supplied URL matches `number` and requires both number and canonical URL to match when a URL is given.

## 6. Control Plane API Surface

All new routes are registered in `SurfaceRegistry` with tenant and actor/workspace authorization:

| Route                                                                     | Scope / Auth            | Description                                                                                                     |
| ------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `POST /api/agent/web-shell/v1/sessions/prs/bind`                          | Session operator        | Bind a PR by URL (works offline) or number/ref (resolves via shared worker) and persist in `ma_session_record`. |
| `POST /api/agent/web-shell/v1/sessions/prs/unbind`                        | Session operator        | Unbind a PR by `number` (and optional `url`).                                                                   |
| `POST /api/agent/web-shell/v1/sessions/prs/refresh`                       | Session reader          | Refresh state, checks, and comment activity for bound PRs via shared worker and persist updated snapshot.       |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/list`                 | Workspace reader        | Read-only PR list (`state`, `author`, `search`, `limit`) via shared worker.                                     |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/resolve`              | Workspace reader        | Resolve a PR reference (`#123`, `123`, or URL) via shared worker.                                               |
| `POST /api/agent/web-shell/v1/workspaces/github/prs/files`                | Workspace reader        | Read-only PR changed file list and line counts (`additions`/`deletions`) via shared worker.                     |
| `POST /api/agent/web-shell/v1/workspaces/github/credentials/status`       | Workspace reader        | Return credential status (`configured`, `source`, `host`, `localGhFallbackEnabled`) without secrets.            |
| `POST /api/agent/web-shell/v1/workspaces/github/credentials/set`          | Workspace operator      | Save or clear encrypted workspace GitHub token & optional host.                                                 |
| `POST /internal/managed-session-store/v1/sessions/{sessionId}/prs:record` | Internal session writer | Upsert auto-captured `gh pr create` PR bindings from Hosted Harness.                                            |

## 7. Web Shell UI Reuse

- `BindSessionPrDialogContent` / `BindSessionPrDialog`: split into a daemon-free content module (exporting the generic `useSessionPrBindController` and adapter-driven `BindSessionPrDialog`) and a thin Daemon container that wires `useWorkspace()`. Managed imports the daemon-free content module and injects an adapter backed by `JavaManagedAgentClient` using session-scoped `bindReference` for `#number` inputs (supporting isolated session worktrees) while keeping full URLs offline.
- `GitHubPrsDialogContent` / `GitHubPrDetailViewContent` / `GitHubPrsDialog` / `GitHubPrDetailView`: split into daemon-free content modules (with render-slot props for Daemon-only row actions and the PR decision console, plus `useWorkspacePrSessionLinks` isolated in `github-prs-session-links-daemon.ts`) so the `managed-host` bundle never pulls in `daemon-react-sdk`. Managed imports `GitHubPrsContent` from `GitHubPrsDialogContent` with a read-only adapter (passing the workspace's `defaultCwdRelative`, defaulting to `.`) that preserves list, search, quick filters, shared PR activity enrichment (conflict and verification-failed badges), changed file list and line counts in the detail view, and linked-session jump (with a session picker when a PR is bound to multiple sessions) while hiding PR creation, autofix, and write actions.
- `ManagedSessionNavigationRow`: renders `SessionPrBadge` for `session.prs`.
- `ManagedSessionsPage` & `ManagedWorkspaceNavigation`: expose session PR bind/refresh actions, workspace Pull Requests dialog entry (forwarding `defaultCwdRelative`), and workspace GitHub token setup/status control.

## 8. Acceptance Criteria

1. Local `qwen serve --managed` works out-of-the-box with host `gh` login (when no explicit workspace token is configured) and also honors an explicit workspace token when configured.
2. Remote multi-tenant Managed refuses host `gh` at startup if `local-github-auth-enabled=true` is combined with non-local provisioners, and fails closed (`409 github_credential_required`) when neither a workspace token nor an active workspace GitHub Channel token exists.
3. Workspace explicit token takes precedence over Channel token fallback; plaintext tokens never appear in API responses, logs, or error messages.
4. Sessions support manual bind (URL offline or number online), unbind, status refresh, and automatic `gh pr create` binding, all projected onto `WebShellSession.prs` in a single batch query.
5. `BindSessionPrDialog`, `GitHubPrsDialog`, and `SessionPrBadge` are reused directly by Managed without duplicating components or regressing Daemon behavior.
6. All Java (`SurfaceRegistryGateTest`, `ManagedAgentPropertiesTest`, `ConfigurationReferenceGeneratorTest`, new PR & credential tests) and TypeScript (`core`, `cli`, `web-shell`) unit tests, build, lint, and typecheck pass.
