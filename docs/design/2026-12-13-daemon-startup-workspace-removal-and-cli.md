# Daemon Startup Workspace Runtime Removal, Disabled UI Reasons, and CLI Management

[English](2026-12-13-daemon-startup-workspace-removal-and-cli.md) | [简体中文](2026-12-13-daemon-startup-workspace-removal-and-cli.zh-CN.md)

- **Date:** 2026-12-13
- **Status:** Implemented

## Problem Statement

Although `qwen serve` already implements runtime workspace removal (`DELETE /workspaces/:workspace`, `workspace_runtime_removal`), three user-facing gaps make workspace management feel asymmetric ("can add, cannot remove"):

1. **Secondary `--workspace` startup flags are pinned as non-removable (`removable: false`).** When a daemon is launched with multiple `--workspace` arguments — even if the same directories are also stored in the persistent workspace registration file — every secondary workspace reports `removable: false` and `DELETE /workspaces/:workspace` rejects it with `409 static_workspace_removal_forbidden`. Once `maxRegisteredWorkspaces` is filled by startup flags, operators cannot free a slot without restarting the daemon and interrupting active sessions.
2. **Non-removable rows silently hide the removal control in Web Shell.** Both the sidebar workspace menu (`WorkspaceMenu`) and the Workspaces overview table (`WorkspacesOverviewPanel`) omit the remove button whenever `!ws.primary && ws.removable === true` is false, leaving users without any indication of why a workspace cannot be removed.
3. **No `qwen daemon workspace` CLI subcommand.** Operators can start, stop, restart, and link daemons from the CLI, but cannot list, add, or remove workspaces on a running daemon without crafting raw HTTP requests.

## Goals

- Allow runtime removal of all non-primary `--workspace` startup workspaces via `DELETE /workspaces/:workspace`, preserving existing drain, busy-check, force, and persistence-cleanup guarantees.
- Keep `daemon-<port>.json` synchronized on runtime workspace addition and removal so `qwen daemon restart` does not resurrect a removed startup workspace (and does not pin dynamically added workspaces as startup flags).
- Surface additive `startup?: boolean` metadata on `/capabilities` workspaces and `DELETE /workspaces/:workspace` responses so Web Shell and CLI can warn operators whose external launch scripts hardcode `--workspace`.
- Show a disabled removal action with an explicit reason for non-removable workspaces (such as `primary`) in Web Shell's sidebar menu and Workspaces overview table instead of silently hiding it.
- Provide `qwen daemon workspace list`, `qwen daemon workspace add <path>`, and `qwen daemon workspace remove <workspace>` CLI commands.

## Non-Goals / Scope Boundaries

- Removing the `primary` workspace at runtime or introducing a workspace-less daemon remains out of scope. `WorkspaceRegistry`, persistence scoping (`~/.qwen/daemon/workspaces/<primary-sha256>.json`), and legacy unqualified routes still anchor on a single `primary` runtime.
- Modifying external launch scripts, systemd units, or launchd plists automatically is out of scope; the daemon informs the user when a removed workspace originated from `--workspace`.
- Internal `live-conversation` runtimes are not addressable through `DELETE /workspaces/:workspace` at all: `resolveManagedRuntime` drops internal runtimes and the path selector skips them, so a DELETE answers `400 workspace_mismatch`. The retained `removable !== true` guard keeps embedder-constructed `removable: false` runtimes at `409 static_workspace_removal_forbidden`.

## Proposed Solution

### 1. Backend & Discovery Synchronization

- **Separate `startup` provenance from `removable` policy:**
  - Add `readonly startup?: boolean` to both `WorkspaceRuntime` and `WorkspaceEntry` (`packages/cli/src/serve/workspace-registry.ts`), preserved across a trust hot-reload by `buildRuntime` (`startup: entry.startup`), which `workspace-trust-reconciler` invokes through `activateReplacement`.
  - In `packages/cli/src/serve/run-qwen-serve.ts`, initialize explicit `--workspace` entries with `startup: true` and `removable: index > 0` (primary remains `removable: false`; secondary startup workspaces become `removable: true`). Persisted-only secondary workspaces remain `startup: false, removable: true`. Internal `live-conversation` remains `startup: false, removable: false`.
  - Compute initial `startupWorkspaces` in the daemon discovery record from `workspace.startup` rather than `!workspace.removable`.
- **Keep discovery record synchronized at runtime:**
  - Add `updateDaemonDiscoveryWorkspaces` in `packages/cli/src/serve/daemon-discovery.ts` to atomically rewrite `daemon-<port>.json` with updated `workspaces` and `startupWorkspaces` while preserving all other fields.
  - On `runtimeAdded` (non-internal runtime), refresh `workspaces` in the discovery record without adding dynamic workspaces to `startupWorkspaces`.
  - On `completeDrain` (committed runtime removal), remove the workspace from both `workspaces` and `startupWorkspaces` in the discovery record so `qwen daemon restart` never replays a removed startup workspace.
  - Read recorded membership through the shared `discoveryWorkspaceCwds` helper, which uses `listEntries()` (registered, including `draining`) rather than `list()` (active only). A sync triggered while another workspace drains must not drop that workspace: persistence is the removal commit point, so a removal that fails before it rolls the drain back and the workspace stays registered.
  - Never rewrite the discovery file once shutdown has cleared `discoveryRecordPath` (or in `hosted-harness` mode where no discovery file is written).
- **Additive wire metadata:**
  - Expose `startup?: boolean` (present only when `true`) on `CapabilitiesEnvelope.workspaces[]` (`packages/cli/src/serve/routes/capabilities.ts`, `packages/cli/src/serve/types.ts`) and `DaemonWorkspaceCapability` (`packages/sdk-typescript/src/daemon/workspace-capability.ts`), included in the `/capabilities` ETag cache key.
  - Include `startup?: boolean` (present only when `true`) in the `200` response body of `DELETE /workspaces/:workspace` (`packages/cli/src/serve/routes/workspace-management.ts`) and `DaemonWorkspaceRemovalResult` (`packages/sdk-typescript/src/daemon/workspace-removal-types.ts`, re-exported from `packages/sdk-typescript/src/daemon/types.ts` so both public subpaths keep resolving).
  - Keep `DELETE /workspace-registrations/:id` returning `restartRequired: active && runtime?.removable === true && !runtime?.startup`, because forgetting only the persisted record does not remove an explicit `--workspace` launch flag.

### 2. Web Shell UI

- **Explicit disabled state instead of silent hiding:**
  - Extend `WorkspaceMenuActions` (`packages/web-shell/client/components/sidebar/WorkspaceMenu.tsx`) with `removeDisabledReason?: string`. When `actions.remove` is absent but `actions.removeDisabledReason` is set, render a disabled `Remove workspace` menu item showing the reason inline (visible on touch/mobile without hover) and on `title`.
  - Use a shared helper in `packages/web-shell/client/components/workspaces/useWorkspaceRemoval.ts` so `WebShellSidebar.tsx` stays within the diff-scoped TS file-size budget while passing `removeDisabledReason` for `primary` and non-removable rows when `workspace_runtime_removal` is advertised.
  - In `packages/web-shell/client/components/workspaces/WorkspacesOverviewPanel.tsx`, when `workspace_runtime_removal` is advertised, render a disabled remove button with tooltip and `aria-label` explaining why a non-removable row cannot be removed. The wrapper span is also a Popover trigger (the disabled button is `pointer-events-none` so taps land on the span), so touch users can tap to reveal the reason text.
- **Startup workspace notice in confirmation dialog:**
  - In `packages/web-shell/client/components/workspaces/WorkspaceRemovalDialog.tsx`, when `candidate.startup === true`, display a concise notice explaining that the workspace will unload immediately and be omitted from `qwen daemon restart`, and reminding users with external `--workspace` scripts to update them before restarting.
- **Warning severity for committed removals:** When a removal committed but the discovery-record write failed (`discoveryRecordWarning`), the sidebar and Workspaces overview report through an optional `onWarning` callback that App renders as a `warning` toast; without `onWarning` they fall back to the existing `onError`, so a successful removal is not reported as a failure.
- **Localization:** Add matching keys across all supported Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`).

### 3. CLI `qwen daemon workspace`

- Add `packages/cli/src/commands/daemon-workspace.ts` and register it on `daemonCommand` in `packages/cli/src/commands/daemon.ts`:
  - `qwen daemon workspace list [--port <port>] [--token <token>] [--json]`
  - `qwen daemon workspace add <path> [--port <port>] [--token <token>] [--name <displayName>] [--no-persist] [--json]`
  - `qwen daemon workspace remove <workspace> [--port <port>] [--token <token>] [--force] [--json]`
- Daemon selection reads `resolveDaemonDiscoveryDir()` and filters records whose process is dead in this PID namespace (alive **and** start-time matching), before honoring `--port`. A record from a namespace this process cannot address is kept because its liveness cannot be proven, so such a stale record still requires `--port`; there is no preference ranking. Bearer tokens resolve via `--token` > `QWEN_SERVER_TOKEN` > `readDaemonToken`, and ambient credentials are only sent to a bearer daemon whose listener identity verifies.
- `remove` accepts either a workspace ID or a local path (resolving relative/symlinked local paths cleanly), surfaces `409 workspace_busy` counts with a `--force` hint, and prints a startup-script note to stderr when the removed workspace had `startup: true` (stderr, so `--json` callers receive it too), plus a warning when the response carries `discoveryRecordWarning`. A bare token that names an existing local directory is resolved as a path, so `qwen daemon workspace remove my-repo` works from its parent exactly like `./my-repo`; a bare token that names nothing (or names a file) stays a workspace ID.

## Design Decisions & Rationale

- **Keep `if (runtime.removable !== true)` in `DELETE /workspaces/:workspace`:** Rather than deleting the guard in the route, flip `removable: index > 0` in `run-qwen-serve.ts` while retaining the guard for internal `live-conversation` and explicitly pinned non-removable runtimes. This preserves defensive invariants and embedder control.
- **Sync `daemon-<port>.json` instead of adding a tombstone file:** Updating `startupWorkspaces` directly in the live discovery record makes `qwen daemon restart` immediately consistent with zero new persistence schemas, while external launch scripts are handled honestly via user-facing notice rather than silently fighting the operator's CLI flags.
- **Inline muted reason in disabled menu items:** Mobile/touch Web Shell users cannot trigger desktop `:hover` tooltips, so rendering the disabled reason directly inside the disabled dropdown item ensures legibility on both desktop and mobile.

## Constraints & Risks

- **File-size guard:** the repo's TS guard is diff-scoped — a production file above 5,000 lines may grow by at most +30 net lines in one PR. Measured at this head, `run-qwen-serve.ts` is 11,968 lines and grows by +21 net, while `WebShellSidebar.tsx` is 11,358 lines and grows by 2 net, so the serve file is the tight one. New logic is placed in `daemon-discovery.ts`, `daemon-identity.ts`, `useWorkspaceRemoval.ts`, `workspaceOverviewModel.ts`, and `daemon-workspace.ts`.
- **External supervisor restart:** If an operator runs `qwen serve` under systemd or a wrapper script that still passes `--workspace <removed>`, restarting via that supervisor will re-register the workspace. Both the Web Shell confirmation dialog and CLI stderr output explicitly call this out.

## Validation Plan & Acceptance Criteria

- **Backend unit & integration tests:**
  - Secondary `--workspace` startup workspace reports `removable: true, startup: true` in `/capabilities` and `startupWorkspaces` in `daemon-<port>.json`.
  - `DELETE /workspaces/:workspace` removes a secondary startup workspace (returns `200` with `startup: true`), deletes any shadowed persisted registration, and updates `daemon-<port>.json` to drop it from both `workspaces` and `startupWorkspaces`.
  - `primary` continues to report `removable: false, startup: true` and returns `409 primary_workspace_removal_forbidden`.
  - Dynamic workspace addition updates `workspaces` in `daemon-<port>.json` without adding to `startupWorkspaces`.
  - Trust hot-reload preserves `startup: true`.
  - A discovery-record write that still fails after one retry past the commit point adds `discoveryRecordWarning: true` to the removal response; a successful write omits the field.
  - A retried convergence of an already-committed removal (for example after a snapshot-history write failure and a 500 response) still reports `discoveryRecordWarning: true` when the first drain reported the record write failed.
  - A registration that syncs the record while another workspace is `draining` keeps that workspace in `workspaces`, and it is still present after the removal fails before the persistence commit point and rolls back.
- **Web Shell unit tests:**
  - Sidebar `WorkspaceMenu` renders a disabled Remove item with reason for `primary` (and non-removable) workspaces when `workspace_runtime_removal` is enabled, and hides it when the feature is absent.
  - `WorkspacesOverviewPanel` renders a disabled remove button with accessible reason for `primary` and non-removable rows when `workspace_runtime_removal` is enabled.
  - `WorkspaceRemovalDialog` shows the startup `--workspace` notice when `candidate.startup === true` and omits it otherwise.
- **CLI unit tests:**
  - `qwen daemon workspace list / add / remove` (including `--json`, `--force`, `--no-persist`, `--name`, busy-409 hint, startup notice, stale discovery filtering, and token precedence), plus bare-directory resolution with unknown-token and bare-file negative controls.
- **Repo gates:** `npm run build`, `npm run typecheck`, `ts-file-size-ratchet`, `check-test-file-size`, targeted Vitest suites, ESLint, and Prettier all pass.
