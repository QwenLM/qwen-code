# Web Shell Settings → Model: Multi-Workspace Consistency & Current Column Semantics

[English](web-shell-model-settings-multi-workspace.md) | [简体中文](web-shell-model-settings-multi-workspace.zh-CN.md)

## Problem

When a user switches the workspace selector in Web Shell Settings to a secondary trusted workspace `B` while the active chat session belongs to workspace `A`:

1. **Cross-workspace split-brain in Model Management**: `SecondaryWorkspaceSettingsBridge` and `WorkspaceModelSettings` (`GET /workspaces/:workspace/model-preferences`) load workspace `B`, while `ModelManagementSection` still reads `providersState` and `modelConfigurations` from primary/session workspace `A`, and routes context-window edits (`PATCH /workspace/models`) and deletions (`DELETE /workspace/models`) to primary workspace `A`.
2. **Misleading "Default" radio column**: The radio column is labeled `Default`, yet clicking it invokes `handleModelSelect` — which switches the active session's model via `Session.setModel` (persisting through `getPersistScopeForModelSelection`, ignoring the active Settings scope tab and selected secondary workspace), only updates in-memory welcome pre-selection when no session is active, and silently returns `false` with no disabled state or feedback while session writes are blocked (`sessionWriteBlocked`: transcript loading, recent-session preview, or rewind sync).

## Decisions

### 1. Selected-runtime model configuration routes

Add workspace-qualified mutation routes alongside the existing `GET /workspaces/:workspace/models` route in `packages/cli/src/serve/routes/workspace-models.ts`:

| Route                                  | Ownership        | Failure / isolation semantics                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PATCH /workspaces/:workspace/models`  | selected-runtime | `mutate({ strict: true })`; resolves runtime via `resolveWorkspaceRuntimeFromParam` + `requireTrustedWorkspaceRuntime`; never falls back to primary for unknown, untrusted, ambiguous, bootstrapping, draining, or removed workspaces. Guards writes with `runtime.generationGuard.assertOpen()` and validates `X-Qwen-Client-Id` against `runtime.bridge`. |
| `DELETE /workspaces/:workspace/models` | selected-runtime | Same runtime, trust, mutation, generation, and client-id boundaries. Resolves `${VAR}` placeholders with the target runtime's effective environment (`runtime.env.effectiveEnv`) so keys match `GET /workspaces/:workspace/models`.                                                                                                                         |

**Broadcast and provider-reload isolation**:

- When a mutation writes to `SettingScope.Workspace`, broadcast `settings_changed` only on `runtime.bridge` (with `originatorClientId`) and reload providers only on `runtime.workspaceService.reloadModelProviders`. Primary and sibling runtimes are untouched.
- When a mutation writes to `SettingScope.User` (modifying `~/.qwen/settings.json`), broadcast `settings_changed` on `runtime.bridge` (with `originatorClientId`), fan out to primary and all sibling runtimes without `originatorClientId`, invalidate the serve features cache, and run `syncModelProvidersRuntime(SettingScope.User, method)` across all active runtimes.

### 2. SDK & Web Shell multi-workspace targeting

- **SDK (`WorkspaceDaemonClient`)**: Expose `updateModelContextWindow(key, contextWindowSize, opts?)` (`PATCH /workspaces/:workspace/models`) and `deleteModel(target, opts?)` (`DELETE /workspaces/:workspace/models`) with `DEFAULT_PROVIDER_MUTATION_TIMEOUT_MS` parity alongside the existing `modelConfigurations()` (`GET /workspaces/:workspace/models`).
- **Web Shell hooks & `App.tsx`**:
  - Extend `useModelConfigurations(enabled, cwd?)` to route through `client.workspaceByCwd(cwd).modelConfigurations()` using `useCwdAttributedLoader`, preventing stale primary data from leaking across workspace switches.
  - Keep session/primary `modelConfigurations` intact for user-only pickers (such as `advisorModel`), while feeding `ModelManagementSection` with the selected Settings workspace's `providers` and `modelConfigurations`.
  - Route `handleUpdateContextWindow` and `handleDeleteModel` through `client.workspaceByCwd(targetCwd)` when viewing a secondary workspace, and reload that workspace's providers, model configurations, settings snapshot, and the per-model defaults behind `WorkspaceModelDefaultsBridge` (`catalogVersion` trigger) after mutations and after closing the `+ Add Model` auth dialog.
  - Note: `POST /workspace/auth/provider` remains a primary/user-level provider installation route that triggers cross-runtime `syncModelProvidersRuntime`; reloading secondary catalogs on dialog close ensures newly installed user-scoped providers appear immediately in secondary workspace views.

### 3. Honest "Current" column semantics (Option A over Option B)

We evaluated two approaches for the radio column:

- **Option A (chosen)**: Relabel the column to **Current** (`settings.models.current`), aligning with the section subtitle (`Current: <model>`) and the actual `Session.setModel` / welcome pre-selection behavior, and enforce explicit disabled states + user-visible explanations when switching is unavailable.
- **Option B (rejected)**: Add a REST endpoint to write `model.name`, `model.baseUrl`, and `security.auth.selectedType` directly per Settings scope. Rejected because (1) it duplicates `Session.setModel`'s auth/credential validation and scope precedence (`getPersistScopeForModelSelection`), (2) `User`-scope writes are silently shadowed whenever `Workspace` overrides `model.name` or `security.auth.selectedType`, (3) workspace new-session pinning already exists via `serve.newSessionModel`, and (4) decoupling the radio from the live session breaks established Settings model switching behavior.

**Explicit state matrix for the Current radio**:

1. **Active session in selected workspace, idle**: Radio is enabled, reflects `connection.currentModel`, and switches the active session's model.
2. **Active session in selected workspace, write-blocked (`sessionWriteBlocked`)**: Radio is disabled with an inline status hint and tooltip (`settings.models.switchBlocked`). Provider details, context window edits, deletion, and per-model defaults remain usable.
3. **Viewing a secondary workspace `B`**: `currentModelId` is omitted so the radio highlights workspace `B`'s own `isCurrent` model rather than workspace `A`'s active session model. The radio is disabled with an inline status hint and tooltip (`settings.models.switchOtherWorkspace`), and the Settings select handler refuses calls while a secondary workspace is active so clicking in `B` can never switch `A`'s session.
4. **Welcome screen (`!connection.sessionId`, active workspace, idle)**: Radio remains enabled for pre-selecting the next new session's model, accompanied by a clear inline status hint (`settings.models.welcomePreselectHint`) explaining that `settings.json` is not updated until a session starts.

## Constraints & Non-goals

- Do not alter `handleAuxCommandModelSelect`, `ModelDialog.tsx`, `ModelFallbacksDialog.tsx`, `settings-search.ts`, or `formatValue` in `settings/settings-formatting.ts`.
- Do not introduce workspace-scoped `POST /workspaces/:workspace/auth/provider` in this slice.
- Keep `App.tsx` and `DaemonClient.ts` net line growth strictly within the repository file-size ratchet (`<= +30` net lines).

## Acceptance Criteria

- `PATCH /workspaces/:workspace/models` and `DELETE /workspaces/:workspace/models` resolve, persist, broadcast, and reload strictly within the target trusted runtime (and fan out on `SettingScope.User` writes), returning 400/403/503 fail-closed errors for unknown/untrusted/unavailable runtimes.
- Switching Web Shell Settings to secondary workspace `B` loads `B`'s providers, saved model configurations, and per-model defaults, routes context-window edits and deletions to `B`, refreshes `B` after mutations and auth-dialog close, and never leaks `A`'s `currentModel` or mutates `A`.
- The radio column is labeled **Current** across all supported locales, disables with visible reason during `sessionWriteBlocked` and secondary-workspace views, and states welcome-screen pre-selection semantics clearly.
