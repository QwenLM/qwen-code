# Managed Local Assets Bridge: One-Click Workspace Import, Model Catalog Completeness, and Controlled User Asset Sync

[简体中文](./2026-12-15-managed-local-assets-bridge.zh-CN.md)

## Status

Proposed (P2-1 Dogfooding Slice)

## 1. Problem Statement & Motivation

When developers move from daily `qwen serve` (Local Daemon) workflows to `qwen serve --managed` (dual-track Local + Managed WebShell), three day-one friction points block adoption:

1. **Workspace onboarding friction**: A developer with 20+ registered Local daemon workspaces must manually copy and type each absolute directory path one by one into the Managed workspace dialog.
2. **Incomplete local model catalog**: `packages/cli/src/serve/managed-local-models.ts` unconditionally strips `AuthType.QWEN_OAUTH` (even when valid cached OAuth credentials already exist locally), drops all models whose raw `id` appears under more than one provider (including custom models that collide with the built-in `qwen-oauth` `coder-model`), does not guard `AuthType.QWEN_SUBSCRIPTION` on actual cached sign-in state or `subscriptionChatModel !== false`, and does not sanitize model IDs/labels against the Java control plane's `ManagedSessionModelConfigs` limits (`<= 128` chars, no ISO control characters, unique IDs).
3. **Host user-level asset invisibility (`~/.qwen/`)**: Because `qwen serve --managed` isolates Java Runtime Workers under `<managedDataDir>/worker-home`, user-level skills (`~/.qwen/skills/`), MCP servers (`~/.qwen/settings.json` `mcpServers`), and hooks (`~/.qwen/settings.json` `hooks`) are invisible in Managed mode. Conversely, blindly pointing `worker-home` at `~/.qwen/` or silently injecting host executable recipes would violate worker isolation and security approval boundaries.

## 2. Goals & Non-Goals

### Goals

1. **One-click & batch Local-to-Managed workspace import in fused WebShell**:
   - In fused mode (Local daemon + `managedAgentProvider`), expose a dedicated **"Import to Managed" / "Open in Managed"** action in each trusted local workspace's `WorkspaceMenu`, plus a batch import & local assets dialog for onboarding multiple workspaces at once.
   - Reuse existing Managed directory admission APIs:
     - Shared external directory registration (`/api/agent/web-shell/v1/workspaces/check-directory` + `/workspaces/register` + operation polling) when an active runtime node is available;
     - Managed local directory import (`/api/agent/web-shell/v1/workspaces/create` with `localPath` and a deterministic per-path `idempotencyKey`) when `localDirectoryImport` capability is enabled.
   - Deduplicate already-imported workspaces and jump directly to the existing Managed workspace instead of creating duplicates.
2. **Complete, Harness-verified local model catalog (`managed-local-models.ts`)**:
   - Expose `AuthType.QWEN_OAUTH` models when valid cached OAuth credentials exist on disk (no network/interactive login), and hide them when absent.
   - Gate `AuthType.QWEN_SUBSCRIPTION` models on cached sign-in status (`QwenSubscriptionSession.isSignedIn()`) and exclude non-chat entries (`subscriptionChatModel === false`, `realtimeOnly`).
   - Preserve duplicate-ID multi-provider models, >128-char IDs, and raw IDs that already start with the reserved `qwen-route:m1:` prefix by encoding a deterministic, compact disambiguated route ID (`qwen-route:m1:<16-hex-fp>:<safe-id-suffix>`, strictly `<= 128` chars, zero ISO control characters) while keeping other unique `<= 128`-char IDs unchanged for full backwards compatibility.
   - Teach Hosted Harness model resolution (`applyHostedModelPin`, `applyHostedPublicChildModelPin`, child route matching, and `hosted-context-compression`) to resolve both plain and `qwen-route:m1:` IDs unambiguously.
3. **Controlled, explicit, idempotent user-level asset bridge (`managed-local-assets-bridge.ts`)**:
   - Provide authenticated, primary-listener-only inspection (`GET /managed/local-assets`) and explicit synchronization (`POST /managed/local-assets/sync`) routes for user-level skills, MCP servers, and hooks from the host `~/.qwen/`.
   - Preserve strict isolation between host `~/.qwen/` and `<managedDataDir>/worker-home` / `<managedDataDir>/local-assets/`.
   - Distinguish instruction-only assets (skills) from executable assets (MCP servers and hooks), requiring explicit per-item digest matching and explicit `confirmExecutable: true` confirmation before syncing any executable recipe.

### Non-Goals & Slice Boundaries

- **Out of scope (owned by sibling slices)**:
  - `managed-local-serve.ts` `tenantId` changes (P1-1) and front-door CLI flags (P1-2)
  - `managed-local-runtime.ts` (P1-3)
  - `V1__managed_schema.sql` and Java schema changes (P2-2)
  - `ManagedSessionsPage.tsx` stop/approval/keyboard layout (P1-4)
  - Sidebar search/archive/right-panel/trajectory/terminal work (P2-3)
- **No daemon JSONL history migration**: Managed sessions remain in H2; importing a workspace shares the working directory on disk without mutating or importing daemon JSONL transcripts.
- **No silent auto-sync**: Host skills, MCP servers, and hooks are never automatically synced or injected at startup without explicit user action.

## 3. Architecture & Security Boundaries

### 3.1 Security Invariants

1. **Strict `worker-home` Isolation**:
   - `worker-home` remains a private `0700` directory inside `<managedDataDir>`.
   - The bridge **never** redirects `QWEN_HOME` for Runtime Workers to host `~/.qwen/`, **never** creates symlinks pointing into host `~/.qwen/`, and **never** writes to host `~/.qwen/`.
   - Skill destination roots are validated with `lstat`/`realpath` containment before copying; symlinked destination parents such as a workspace `.qwen` symlink or `worker-home` symlink are rejected with `400 asset_symlink_rejected`, so workspace-scoped sync cannot escape into host `~/.qwen/`.
2. **Host Read Safety (No Symlink Traversal / No Secret Leakage)**:
   - Skill discovery and copying reject symbolic links (`O_NOFOLLOW`, `lstat` verification on every path segment), enforce file/byte/entry bounds, and skip private names (`.git`, `.env`, `.env.*`, `.qwen-extension-*.json`, `.qwen-managed-skill-origin.json`).
   - MCP server and hook inspection redacts sensitive `env` values and `headers` (via `redactMcpServersSetting` and header redaction), replaces stdio `args` values with `__redacted__` in `redactedConfig` (summarizing as `<command> (+N args)`), and strips URL userinfo, query strings, fragments, and opaque schemes from returned MCP configs — including nested OAuth `authorizationUrl` / `tokenUrl` / `registrationUrl` / `redirectUri` — so API inspection responses never echo plaintext secrets. Full args remain server-side only for the private `0600` runtime manifest.
   - Host MCP/hook settings that Managed Runtime cannot represent are marked `compatible: false` with an explanatory error instead of being silently dropped or re-enabled: host-disabled hooks (`enabled: false` or matching `hooks.disabled` entries), hook semantics missing from the manifest schema (command `args`/`if`/`onFailure`, prompt `if`/`onFailure`, HTTP `onFailure`), and host MCP fields such as `excludeTools`, `cwd`, `oauth`, `tcp`, `headersHelper`, `authProviderType`, `targetAudience`, `targetServiceAccount`, or invalid `includeTools`/timeout/description values. Representable HTTP hook `if` conditions are preserved in the manifest.
3. **Explicit Approval & Anti-TOCTOU Digest Pinning**:
   - Sync requests must name every item explicitly together with the exact SHA-256 `digest` observed during inspection. If the host file changes between preview and sync, the bridge rejects with `409 asset_digest_mismatch`.
   - Syncing any MCP server or hook requires `confirmExecutable: true`; omitting it returns `400 executable_confirmation_required`.
   - Default manifests created under `<managedDataDir>/local-assets/` start **empty** (`servers: []`, `catalogs: []`) with mode `0600`, guaranteeing zero implicit command execution.
4. **Conflict & Overwrite Protection**:
   - Syncing a skill writes a `.qwen-local-asset-bridge.json` provenance marker inside the destination skill directory.
   - If a destination directory already exists without a bridge marker (e.g., an existing project-owned skill in `<workspace>/.qwen/skills/<name>`), sync reports `conflict` and refuses to overwrite unless the caller explicitly sets `overwrite: true`.
5. **Listener & Trust Boundary**:
   - `/managed/local-assets*` routes sit behind `bearerAuth` and the same `primary_listener_required` gate as `/managed/boot` and `/api/agent`.
   - `targetWorkspaceCwd` for workspace-scoped skill sync must resolve to an active, trusted workspace in the daemon `WorkspaceRegistry`; arbitrary filesystem paths are rejected with `403`/`400`.
   - One-click Local-to-Managed workspace import is only offered for trusted, local (non-SSH), real-path workspaces.

## 4. Detailed Subsystem Design

### 4.1 Fused WebShell One-Click & Batch Workspace Import

#### Modules

- `packages/web-shell/client/components/managed/local-workspace-managed-import-state.ts`:
  - Path normalization, deterministic idempotency key derivation (`local-import-v1-<channel>-<hash>`), `provider.storageKey`-scoped `localStorage` path-to-`workspaceId` mapping verified against the live `managedWorkspaces` catalog, and a lightweight catalog refresh pub/sub (`notifyManagedWorkspaceRefresh` / `subscribeManagedWorkspaceRefresh`) so `ManagedWorkspaceNavigation` refreshes without touching `ManagedSessionsPage.tsx`.
- `packages/web-shell/client/components/managed/useLocalWorkspaceManagedImport.ts`:
  - Probes Managed directory capabilities once per provider (`workspaceBinding.list()`; `registration.listNodes()` is queried only when `localDirectoryImport` is unavailable or the list probe fails).
  - Supports two backend paths transparently:
    1. **Registration path** (`check-directory` + `register` + `query` poll): used when `localDirectoryImport` is unavailable and `registration` exposes an active runtime node admitting the workspace's directory root. Calls `checkDirectory` first, surfaces invalid-directory errors clearly, and registers via `registration.create` with a deterministic idempotency key derived from the canonical path and a stable display name also derived from that canonical path, so aliases of the same directory replay the same registration digest instead of conflicting or duplicating.
    2. **Local directory import path** (`createWorkspace({ displayName, localPath })`): used in `qwen serve --managed` where `canImportLocalDirectory` is true. Uses a deterministic idempotency key paired with a stable base display name so repeated imports across tabs or cleared storage replay the exact existing `workspaceId` via `WorkspaceCreationStore` receipts instead of creating duplicate Managed workspaces.
  - When a local workspace is already mapped to a live Managed workspace, clicking the action switches directly to that Managed workspace with zero redundant writes.
- `packages/web-shell/client/components/managed/LocalWorkspaceManagedImportDialog.tsx`:
  - Built with shared WebShell shadcn primitives (`Dialog` + `useWebShellPortalRoot()`, `Button`, `Badge`, `Alert`) supporting React 18 & 19.
  - Tab 1 (**Workspaces**): lists all trusted local workspaces with live import status (`Imported` / `Not imported` / `Importing` / `Failed`), direct "Open" jump for imported workspaces, multi-select checkboxes, and one-click batch import.
  - Tab 2 (**Local Assets**): loads `GET /managed/local-assets` for the selected target Managed workspace, renders categorized Skills / MCP Servers / Hooks with redacted details and sync statuses (`Not synced` / `Synced` / `Update available` / `Conflict`), enforces an explicit executable-confirmation checkbox when MCP or Hooks are selected, and calls `POST /managed/local-assets/sync`.
- `packages/web-shell/client/components/managed/local-workspace-managed-import-messages.ts` (+ `.transcript-stub.ts`):
  - Full translations across all 5 WebShell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`), wired into the lazy/eager catalogs and pinned by `i18n.test.ts`.

#### Minimal Wiring into Shared Files

- `WorkspaceMenu.tsx`: optional `openInManaged?: () => void` and `openInManagedState?: 'open' | 'import' | 'importing'` menu action.
- `WebShellSidebar.tsx`: <= 20 net lines forwarding the optional callbacks to `WorkspaceMenu` and exposing a compact entry button to open the batch import / local assets dialog when fused Managed import is active.
- `App.tsx`: <= 20 net lines instantiating `useLocalWorkspaceManagedImport`, passing callbacks to `WebShellSidebar`, and mounting `LocalWorkspaceManagedImportDialog`.
- `ManagedWorkspaceNavigation.tsx`: ~6 lines subscribing to `subscribeManagedWorkspaceRefresh(provider.storageKey)`.

### 4.2 Local Model Catalog Completeness (`managed-local-models.ts`)

#### Root Cause Analysis

1. `ModelRegistry` always registers `QWEN_OAUTH_MODELS` (`coder-model`) regardless of whether OAuth credentials exist on disk. `applyHostedModelPin` enforces `{ requireCachedCredentials: true }`, which succeeds when `~/.qwen/oauth_creds.json` has valid tokens and fails with `model_unavailable` otherwise.
2. `ModelRegistry.registerSubscriptionModels()` registers cached subscription models including `subscriptionChatModel: false` entries, and can retain stale catalog entries after sign-out.
3. `applyHostedModelPin` matches `config.getAllConfiguredModels().filter((e) => !e.isRuntimeModel && e.id === model.id)` and requires `matches.length === 1`. Therefore any duplicate `id` across providers (or colliding with the always-registered `qwen-oauth` `coder-model`) previously had to be dropped.
4. `ManagedSessionModelConfigs.java` rejects blank IDs/labels, IDs `> 128` chars, labels `> 512` chars, ISO control characters, or duplicate IDs at server startup.

#### Solution

- **Credential-aware gating**:
  - `hasCachedQwenOAuthCredentials()`: `O_NOFOLLOW` regular-file read of `<globalQwenDir>/oauth_creds.json`; returns `true` iff the JSON satisfies the same schema `SharedTokenManager.validateCredentials` requires (`access_token`, `refresh_token`, and `token_type` non-empty strings plus a positive finite numeric `expiry_date`).
  - `hasCachedQwenSubscriptionCredentials()`: delegates to `new QwenSubscriptionSession().isSignedIn()` with safe fallback to `false`.
  - Filter out `fastOnly`, `voiceOnly`, `visionOnly`, `imageOnly`, `realtimeOnly`, and `subscriptionChatModel === false`.
- **Deterministic disambiguation (`qwen-route:m1:`)**:
  - Count raw `id` occurrences across **all** non-runtime models in `ModelsConfig.getAllConfiguredModels()` (matching the exact universe Hosted Harness sees).
  - If an exposed model's raw `id` appears once, satisfies `length <= 128` with no control characters, and does not start with `qwen-route:m1:`, emit `modelId = model.id` unchanged.
  - Otherwise emit `encodeManagedLocalModelId(model)`:
    `qwen-route:m1:<sha256(JSON.stringify([authType, registryBaseUrl ?? '', id])).slice(0, 16)>:<sanitized-id-truncated-to-fit-128>`.
  - Disambiguated labels append a concise provider hint (e.g. `Claude Sonnet (anthropic)` or `qwen3-coder (openai · api.example.com)`), stripped of control characters and bounded to `<= 512` chars.
  - Deduplicate final emitted entries by `modelId`.
- **Hosted Harness alignment**:
  - Export `matchesHostedConfiguredModel(entry, requestedModelId)` and use it in `applyHostedModelPin`, `applyHostedPublicChildModelPin`, and the child model route resolver in `hosted-harness-model.ts` (`hosted-context-compression.ts` delegates model switching to `applyHostedModelPin`).
  - `applyHostedModelPin` passes the matched entry's real `selected.id`, `selected.authType`, and `selected.registryBaseUrl` to `config.switchModel(...)`.

### 4.3 Controlled User Assets Bridge (`managed-local-assets-bridge.ts` & `managed-local-assets-discovery.ts`)

#### Asset Categories & Target Storage

| Asset Type       | Host Source (Read-Only)                                              | Risk Class                                        | Managed Destination                                                                                         | Activation Semantics                                                             |
| ---------------- | -------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| User Skills      | `Storage.getUserSkillsDirs()` (`~/.qwen/skills`, `~/.agents/skills`) | `instruction` (non-executable)                    | `<managedDataDir>/worker-home/skills/<name>` or trusted `<workspaceCwd>/.qwen/skills/<name>`                | Immediate for subsequent reads / runtime skill scan                              |
| User MCP Servers | `<globalQwenDir>/settings.json` `mcpServers`                         | `executable` (requires `confirmExecutable: true`) | `<managedDataDir>/local-assets/managed-mcp-manifest.json` (`0600`, validated by `loadManagedMcpManifest`)   | Effective for newly started Managed Runtime Workers (`QWEN_MANAGED_MCP_CONFIG`)  |
| User Hooks       | `<globalQwenDir>/settings.json` `hooks`                              | `executable` (requires `confirmExecutable: true`) | `<managedDataDir>/local-assets/managed-hook-manifest.json` (`0600`, validated by `loadManagedHookManifest`) | Effective for newly started Managed Runtime Workers (`QWEN_MANAGED_HOOK_CONFIG`) |

#### Host Semantics Fidelity (Fail Closed)

- Hook discovery mirrors the host disable switches: a hook with `enabled: false` or addressed by `hooks.disabled` (by name or stable hook key) is reported as `compatible: false` and cannot be synced as enabled.
- Hook fields honored by the host but absent from `ManagedHookDefinition` are rejected as incompatible instead of dropped: command `args` (exec form), command/prompt `if`, and `onFailure` on command/prompt/HTTP hooks. HTTP `if` is representable and preserved.
- MCP discovery rejects configurations carrying manifest-unrepresentable host fields (`excludeTools`, `cwd`, `oauth`, `tcp`, `headersHelper`, `authProviderType`, `targetAudience`, `targetServiceAccount`, `trust`, etc.), as well as invalid `includeTools`, `timeout`, `discoveryTimeoutMs`, `description`, or transport `type` values.
- Inspection never echoes stdio `args` values: `summary` is `<command> (+N args)` and `redactedConfig.args` entries are replaced with `__redacted__`; the runtime manifest still stores the exact args needed for execution.
- Host settings environment placeholders (`$VAR` / `${VAR}`) are resolved for hooks and MCP definitions with the same `resolveEnvVarsInObject` + `getHomeEnvFallbackVars` semantics the host settings loader uses, so synced manifests execute with the same expanded values. Inspection summaries keep the unexpanded display text (e.g., hook command/URL and stdio `<command>`), and redacted configs never echo the expanded secret values; digests cover the resolved definitions.
- MCP transport selection mirrors host field precedence: `httpUrl` selects `streamable-http`, `url` selects SSE (even when a stale `type: "http"` is present in raw settings), and `command` selects `stdio`; transport mismatches and cross-transport fields fail closed.

#### HTTP Contract (Authenticated, Primary Listener Only)

- `GET /managed/local-assets?workspaceId=<id>&targetWorkspaceCwd=<cwd>`:
  - Returns `{ v: 1, workspaceId, targetWorkspaceCwd?, skills, mcpServers, hooks, manifestPaths, workerRestartNote }` with `Cache-Control: no-store`.
  - Every MCP/hook entry contains redacted metadata only (no secret values) plus its exact SHA-256 `digest`.
- `POST /managed/local-assets/sync`:
  - Request body:
    ```json
    {
      "workspaceId": "workspace-123",
      "skillTarget": "worker-home",
      "targetWorkspaceCwd": "/optional/trusted/cwd",
      "confirmExecutable": false,
      "skills": [
        { "name": "my-skill", "digest": "<64-hex>", "overwrite": false }
      ],
      "mcpServers": [{ "name": "docs", "digest": "<64-hex>" }],
      "hooks": [{ "hookId": "PreToolUse:0:0", "digest": "<64-hex>" }]
    }
    ```
  - Validates `workspaceId`, rejects executable items without `confirmExecutable: true` (`400 executable_confirmation_required`), rejects duplicate entries with conflicting digests (`400 duplicate_asset_in_request`), verifies fresh digests (`409 asset_digest_mismatch`), serializes concurrent sync operations per `dataDirectory`, applies idempotent updates, preserves historical manifest revisions for in-flight sessions, pre-validates destination roots and both generated manifests (including the combined 128-hook catalog limit and `loadManagedMcpManifest` / `loadManagedHookManifest` validation) before writing skills or manifests so hook-limit and manifest validation failures leave no partial side effects, then atomically renames the validated manifests and returns per-category sync counts and conflict details.

## 5. Verification Plan

1. **Unit tests (Node 22, isolated env)**:
   - `packages/cli/src/serve/managed-local-models.test.ts` + `packages/cli/src/serve/managed-local-models-pin.test.ts`: OAuth/Subscription credential gating, `subscriptionChatModel: false`, `realtimeOnly`, duplicate-ID disambiguation across providers & baseUrls, >128-char IDs, control characters, and Hosted Harness `applyHostedModelPin` / child / compression resolution.
   - `packages/cli/src/serve/managed-local-assets-bridge.test.ts`: read-only discovery, secret redaction, symlink refusal, private file exclusion, skill copy idempotency & conflict protection, `confirmExecutable` enforcement, anti-TOCTOU digest mismatch, `loadManagedMcpManifest` / `loadManagedHookManifest` round-trip validation, primary listener auth gate, and host `~/.qwen/` untouched invariant.
   - `packages/web-shell/client/components/managed/LocalWorkspaceManagedImport.test.tsx`: single-workspace import, already-imported direct jump (no duplicate creation), registration (`check-directory` + `register`) path vs `createWorkspace` (`localPath`) path, batch import, local assets sync confirmation gate, and locale parity in `i18n.test.ts`.
2. **Real browser verification (Playwright Chromium with `LD_LIBRARY_PATH=$HOME/opt/chromium-libs`, standalone Vite port)**:
   - End-to-end fused WebShell flow: open Local workspace menu -> one-click import to Managed -> verify workspace appears in Managed section and second click switches directly without duplicate call -> open batch import & local assets dialog -> confirm executable guard & sync feedback.
   - Capture before/after screenshots for the PR description.
3. **Repository checks**:
   - `npm run build && npm run typecheck`, targeted lint & file-size ratchet check (`node scripts/ts-file-size-ratchet.mjs`).
