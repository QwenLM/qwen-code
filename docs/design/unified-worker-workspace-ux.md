# Unified Local & Remote Worker Workspace Creation and Identity Badges

[中文](unified-worker-workspace-ux.zh-CN.md)

## Problem & Motivation

In `managed-local` deployments (`qwen serve --managed` and `--managed-only`) with Personal Worker nodes enabled, two UX gaps cause users to run sessions on the wrong machine:

1. **Disconnected workspace creation entries**: Adding a local workspace (`AddWorkspaceDialog` from the sidebar `+` button, or `WorkspaceBindingCreator`'s "New workspace" dialog) and binding a directory on a remote Personal Worker (`WorkerWorkspaceBindDialog`, buried under **Status & Connections -> Managed Local Ops -> Remote Compute Nodes**) live in separate flows. Users who already paired an online remote worker (for example, a MacBook) naturally open the sidebar Add Workspace flow and accidentally register a local server folder instead.
2. **No visual distinction between Local and Remote Worker workspaces**: `WebShellWorkspace` returned by `/api/agent/web-shell/v1/workspaces/query` only contains `{ workspaceId, displayName, state, canCreateSession, defaultCwdRelative }`, with no host or path metadata. When identically named local and remote workspaces coexist (for example, local `/root/git/fastjson2` and Mac `/Users/wenshao/git/fastjson2`), the sidebar list, sidebar filter menu, workspace switcher, and active session header render them identically.

## Scope & Constraints

- **Web Shell scope**. The binding dialog handles focus, cancellation and timeouts. Backend APIs, schemas and the pairing dialog stay unchanged.
- **Reuse existing binding APIs and dialogs**: Remote directory probing and binding continue to flow exclusively through `createWorkerGatewayClient` and `WorkerWorkspaceBindDialog`.
- **Zero clutter when worker-gateway is absent**: Standard local daemon sessions and managed deployments without worker-gateway management show no extra controls or badges.
- **Non-blocking graceful degradation**: Slow, unavailable, or failing `/v1/personal-workers/*` queries must never block local workspace rendering or local workspace creation.

## Architecture & Data Flow

### 1. Shared Personal Worker Catalog (`PersonalWorkerCatalogProvider`)

A single React context (`PersonalWorkerCatalogContext`) backed by `usePersonalWorkerCatalogController` loads remote worker metadata lazily in the background using the existing `createWorkerGatewayClient`:

- **Activation gate & origin scoping**:
  - Unified Web Shell (`App.tsx` via `AppPersonalWorkerBridge.tsx`): enabled only when `managedAgentProvider` is active and `<meta name="qwen-managed-app" content="true">` (`hasManagedAppMarker()`) is present. Requests are strictly bound to the managed-local page origin (`window.location.origin`) and page-origin token, never leaking to a fan-out remote daemon host that happens to be focused.
  - Managed-only Web Shell (`ManagedStandaloneApp.tsx` -> `ManagedAgentWebShell.tsx`): enabled when `/managed/boot` reports `localOpsAvailable === true`, reusing `localOpsRequest`.
  - A disabled outer provider (`enabled={false}`) never shadows an active inner provider, unmemoized `request` callbacks are held via ref to prevent reload loops, and changing `scopeKey` or toggling `enabled` resets cached nodes/workspaces cleanly and aborts in-flight loads. The catalog context exposes `scopeKey` so consumers clear pending bind dialogs and reset `executionTarget` on scope changes (preventing a node chosen under identity A from being submitted under identity B). Catalog `requestRef` always delegates to the latest `request` prop so unmemoized callbacks never trigger scope churn.
  - Outside an enabled provider, `usePersonalWorkerCatalog()` returns an inert default that makes zero network requests.
- **Metadata resolution (`personal-worker-workspace-meta.ts`)**:
  - Joins `/v1/personal-workers/workspaces` (`PersonalWorkspaceRecord`) with `/v1/personal-workers/nodes?includeRevoked=true` (`WorkerGatewayNode`) to derive `nodeId`, `nodeDisplayName`, `nodeState` (`ONLINE | DRAINING | OFFLINE | REVOKED`), and `canonicalRoot`. Including revoked nodes ensures workspaces on a revoked node still render their node display name, localized Revoked label, and red status dot rather than raw node IDs with a healthy-blue dot; revoked nodes remain disabled (non-selectable) in target pickers. The app bridge catalog is only updated with `notifyWorkspaceBound` when the request originates from the page-origin daemon (`isPageOriginDaemon`), never cross-contaminating from a focused fan-out host.
  - **Fallback on `pw_` IDs**: Personal Worker workspace IDs strictly match `/^pw_[a-f0-9]{16}$/`. Even when gateway metadata is still loading or temporarily unreachable (HTTP 503 / network error), a matching `pw_` workspace is still identified as a remote worker workspace and never masquerades as local, while arbitrary non-matching `pw_*` IDs are never mislabeled.
- **Cross-surface synchronization**:
  - `notifyWorkspaceBound(workspace)` optimistically inserts the new `PersonalWorkspaceRecord` into local state (so frame-1 badges already show node name and remote path), notifies `notifyManagedWorkspaceRefresh(provider.storageKey)` so both `ManagedWorkspaceNavigation` and `WorkspaceBindingCreator` refresh, and triggers a background catalog refresh.
  - `DaemonStatusDialog` wires `RemoteComputeNodesCard`'s `onWorkspaceCreated` into `notifyWorkspaceBound` only when the card's request origin is the page-origin daemon (`isPageOriginDaemon(workspace.baseUrl)`), and node mutations inside `RemoteComputeNodesCard` (pairing, drain/enable, probe, remove) call `notifyPersonalWorkerCatalogRefresh()` so changes in **Status & Connections** appear immediately across the sidebar and creation dialogs.

### 2. Unified Workspace Creation Entry (`WorkspaceExecutionTargetSection`)

Embedded in both `AddWorkspaceDialog` (sidebar `+` entry and `WorkspaceBindingCreator`'s `directoryPicker`) and `WorkspaceBindingCreator`'s **New workspace** dialog:

- **Worker-gateway disabled (`supported === false` or not enabled)**: Zero extra UI.
- **Worker-gateway enabled with zero paired nodes**. Both modes keep the local form visible. `RemoteWorkerGatewayHint` explains how to run `qwen worker connect --server <gateway-url> --start` in the project directory on the remote computer and have the gateway administrator approve the code.
- **Worker-gateway enabled with paired nodes (`nodes.length > 0`)**:
  - Displays an accessible two-option vertical `radiogroup` (**This machine (Local)** vs **Remote Worker node** with an online-count badge) with roving `tabIndex` and DOM focus transfer on keyboard navigation, defaulting to **This machine (Local)** so local workflows remain unobstructed.
  - Opening the dialog triggers a non-blocking background `refresh()` strictly on the closed-to-open transition so recently connected workers appear immediately without duplicate fetches.
  - Selecting **Remote Worker node** hides the local path fields, lists nodes sorted by status (`ONLINE` -> `DRAINING` -> `OFFLINE` -> `REVOKED`), auto-selects the first online node, previews its `allowedRoots`, and disables non-online nodes with clear status badges.
  - Clicking **Continue on \<node\>** hands off seamlessly to the existing `WorkerWorkspaceBindDialog` with `node`, `client`, and `onWorkspaceCreated` wired to refresh and select the newly bound workspace, while keeping composer `dialogOpen` active and clearing stale bind state if creation UI deactivates.
  - When all paired nodes are offline/draining, displays a status notice, disables Continue, and provides a **Refresh nodes** button.
  - Transient or initial node lookup errors (`catalog.error`) render `WorkspaceExecutionTargetSection` even when `nodes` is empty or `supported` is still `null`, showing a non-blocking status notice plus an inline Refresh/retry button while keeping local workspace submission fully usable and preserving `executionTarget`. Edge-triggered refresh on dialog open runs regardless of a previous `supported === false` result so a single transient 404 does not permanently disable auto-refresh.
  - Handoff lifecycle and focus: `WorkerWorkspaceBindDialog` aborts its in-flight `createWorkspace` request on close/node change/unmount and skips late `onWorkspaceCreated` callbacks after abort. App-level `AppPersonalWorkerBindDialog` clears `pendingBindWorkerNode` when `lockedWorkspaceCwd` becomes true so programmatic closure never resurrects a closed dialog. When `WorkspaceBindingCreator` opens the child bind dialog, closing the child restores keyboard focus to an enabled focus target via `returnFocusRef` (selecting only connected, enabled, visible targets via `isUsableFocusTarget` and falling back to a nearby enabled button, the locale-independent `button[data-add-workspace-trigger="true"]` sidebar hook, or an enabled composer/main control).
  - Host `Source` vs execution target: in `AddWorkspaceDialog`, when the `Source` location selector chooses a remote computer origin (`location.remote`), the Local vs Remote Worker target selector is hidden and `executionTarget` resets to `local` on every `selectedLocation` change, so "This machine" is never displayed while submitting to a remote computer.

The local option stays available during a retry. A response indicating an unsupported gateway restores the local form immediately. A binding timeout after 30 seconds releases the form, and a late response cannot complete or unlock a subsequent attempt.

### 3. Unambiguous Local vs Remote Worker Badges

The workspace switcher and managed daemon menu share the same SSH presentation. They show the SSH host and use the remote directory in the tooltip while preserving the daemon cwd for selection. Entering an SSH URL hides the local execution choice. Unified and standalone session searches index the worker node name and canonical root alongside the workspace name. Headers, filters, and search result labels keep the original workspace names.

When `hasPersonalWorkerContext` is true (worker-gateway active with nodes/workspaces, or any `pw_` workspace is present in the list), every workspace surface disambiguates execution location:

| Surface                                                                                                 | Remote Personal Worker workspace                                                                                                                                                                                                   | Local workspace (when worker context exists)                                                                                | No worker context             |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Sidebar list (`ManagedWorkspaceNavigation`)                                                             | Globe-badged folder icon (aligned with `WorkspaceSection`) + `<nodeDisplayName>` (or `Remote worker` fallback) pill with status dot + remote path tooltip + node/path search matching                                              | Regular folder icon + `This machine` pill + local tooltip                                                                   | Unchanged (zero extra badges) |
| Sidebar filter menu (`SessionSortMenu`, `SessionSortSheet` via `managed-sidebar-bridge`)                | `<nodeDisplayName>` accent pill + remote path tooltip                                                                                                                                                                              | `This machine` muted pill + local tooltip                                                                                   | Unchanged                     |
| Workspace switcher (`WorkspaceSelector`, `WorkspaceBindingCreator`, `App` composer menu)                | Globe-badged folder icon + `<nodeDisplayName>` pill on trigger (`data-slot="execution-badge"`, hidden in 28px compact / narrow mobile triggers), desktop menu, and mobile drawer + remote path tooltip + node/path search matching | `This machine` pill on managed and local daemon entries                                                                     | Unchanged                     |
| Active session header (`ManagedSessionsPage` via `ManagedSessionWorkspaceBadges` + `ChatContextHeader`) | Scoped 9×9px globe-badged folder icon (`chat-header-workspace`) + focusable `<PersonalWorkerWorkspaceBadge variant="header" withTooltip />` beside the existing phase badge + remote path tooltip                                  | `This machine` badge beside the phase badge on `sm+` viewports (hidden on narrow mobile to preserve phase badge legibility) | Phase badge only (unchanged)  |
| Standalone managed session banner (`!home`)                                                             | Displays remote worker host and full canonical remote path (with `cwdRelative`) alongside existing bound workspace lines                                                                                                           | Displays `Execution location: This machine`                                                                                 | Unchanged                     |
| Assets target selector (`LocalWorkspaceManagedImportDialog`)                                            | Assets dropdown appends node name                                                                                                                                                                                                  | Assets dropdown appends `This machine`                                                                                      | Unchanged                     |

## Accessibility & Localization

- All interactive target and node controls use `role="radiogroup"` / `role="radio"`, `aria-checked`, roving `tabIndex`, visible focus rings, and keyboard navigation (`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`/`Home`/`End`) that moves DOM focus to the selected option.
- Interactive tooltip badges render native `<button type="button">` triggers (non-interactive header badges use `role="status"`), and all new DOM-wrapping components use `React.forwardRef` with prop spreading, logical RTL classes (`ms-*`, `me-*`, `text-start`, `-end-*`), and Web Shell portal-scoped tooltips.
- Dedicated `worker-workspace-messages.ts` provides localized strings across all six Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ja`, `ru`, `ar`).

## Acceptance Criteria

1. With an online remote worker node paired in `managed-local` mode, opening Add Workspace from the sidebar or New Workspace in managed mode presents **This machine (Local)** vs **Remote Worker node**, lists online/offline nodes with allowed roots, and hands off to `WorkerWorkspaceBindDialog` without duplicating binding API logic.
2. When worker-gateway is unavailable or disabled, Add Workspace and all workspace lists render with zero extra clutter and make no blocking requests.
3. Identically named local and remote workspaces (e.g. `fastjson2` on local server vs `fastjson2` on MacBook Pro) are unambiguously distinguishable across the sidebar list, sidebar filter menu, workspace switcher, and active session header, including remote path tooltips.
4. When `/v1/personal-workers/*` fails transiently or is slow, local workspace rendering and local workspace creation remain unblocked, and `pw_` workspaces still degrade gracefully to a remote worker badge instead of appearing local.
5. Component and integration unit tests, `@qwen-code/web-shell` typecheck, production build, format, and lint all pass.
