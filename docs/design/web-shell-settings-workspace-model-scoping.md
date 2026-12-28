# Web Shell Settings: Multi-Workspace Model Management Alignment

[English](web-shell-settings-workspace-model-scoping.md) | [简体中文](web-shell-settings-workspace-model-scoping.zh-CN.md)

Status: Implemented locally (2026-12-17)

## Problem and Scope

When the user selects a secondary workspace B in `Settings` (`secondarySettingsWorkspaceCwd`), the settings bridge, scoped model pickers, and per-model defaults read workspace B, but the model list, current-model badge, select/delete callbacks, and context-window update still come from the active session workspace A. The same `WorkspaceModelSettings` card therefore shows B's defaults beside A's model rows, and delete or provider-window actions silently mutate A.

### Goals

- When Settings views a secondary workspace B, read B's providers and model configurations through workspace-qualified routes, show B's per-model defaults, and never attach A's session current model or run A's session-bound mutations from B's view.
- Keep behavior identical when viewing the active session workspace.

### Non-Goals

- No new daemon write endpoints for adding/deleting/selecting models in a non-active workspace and no changes to the primary-only model mutation routes.
- No changes to settings scope policies, mobile layout, search/filter behavior, or the separate `SettingsMessage` modularization.

## Design

- **Backend inventory:** `packages/cli/src/serve/routes/workspace-models.ts` already exposes `GET /workspaces/:workspace/models`; workspace providers expose `GET /workspaces/:workspace/providers`; `packages/sdk-typescript/src/daemon/DaemonClient.ts` exposes both through `WorkspaceDaemonClient`. Per-model defaults are already workspace-qualified through `/workspaces/:workspace/model-preferences`. Model add/delete/select and `PATCH /workspace/models` context-window updates have no workspace-qualified write route; model selection and the current model belong to the active session.
- **Hook extraction:** Move `buildSettingsModelManagementProps` out of `hooks/use-settings-panel-navigation.ts` into `packages/web-shell/client/settings/use-settings-model-management.ts` and add `useSettingsModelManagementProps`. It always calls `useProviders({ workspaceCwd, ... })` and the extended `useModelConfigurations(enabled, cwd)` (which now forwards `cwd` to `workspaceByCwd(cwd).modelConfigurations()`), enabling both only when Settings is open and a secondary workspace is selected.
- **Secondary workspace contract:** For secondary workspace B, the hook builds props from B's providers and model configurations, combines B's loading/error state, clears `currentModelId` so A's session model is not shown, sets `suppressCurrent: true` so B's provider `isCurrent` flags cannot render a misleading Current badge or summary either, disables `allowAdd`/`allowDelete`/`allowSelect`, removes `onUpdateContextWindow`, replaces add/select/delete callbacks with no-ops, and sets `otherWorkspaceNotice: true`. Per-model defaults still render through `WorkspaceModelSettings` with `workspaceCwd = B` and are saved via the workspace-qualified model-preferences route.
- **Component surface:** `ModelManagementSection` accepts optional `allowSelect` (default `true`), `otherWorkspaceNotice` (default `false`), and `suppressCurrent` (default `false`). When `allowSelect` is false, rows never offer “Set current”; when `suppressCurrent` is true, no row (and no `Current:` summary) is marked current; when the notice flag is set, the card renders a localized notice explaining that the catalog belongs to the selected workspace while add/delete/select/provider-window actions remain on the active workspace. Translations are added for EN, ZH-CN, ZH-TW, RU, and AR.
- **No cross-workspace writes:** With `allowAdd`/`allowDelete`/`allowSelect` false and `onUpdateContextWindow` removed, B's view cannot invoke A's session-bound mutations. Switching back to the primary workspace restores the active-session props and handlers.

> **Superseded in part by the multi-workspace model-settings slice.** The restriction above existed because no workspace-qualified write route was available. That slice adds `PATCH`/`DELETE /workspaces/:workspace/models` and `POST /workspaces/:workspace/models/test`, each resolved against the trusted selected runtime and never falling back to the primary. With those routes, catalog mutations in B are safe, so `allowAdd`/`allowDelete` and `onUpdateContextWindow` stay enabled and target B. What remains session-bound is only the current chat model: `allowSelect` stays false, `currentModelId` stays cleared, `suppressCurrent` stays true, and the localized notice now says that add/delete/provider-window edits and per-model defaults apply to the selected workspace while selecting the current chat model stays on the active one.

## Constraints and Verification

- `useModelConfigurations(enabled)` keeps its session-scoped behavior when `cwd` is omitted; the cwd variant is attributed through `useCwdAttributedLoader` so late responses from a previous workspace do not leak.
- Tests cover: hook behavior for primary vs secondary workspaces (workspace-qualified reads, disabled mutations, no-op callbacks, disabled load), cwd-attributed model configuration loading, `ModelManagementSection` notice/disabled actions, and an App integration test switching Settings between primary and secondary workspaces.
- Validation runs: `npm run lint`, web-shell typecheck, focused vitest suites (`ModelManagementSection`, `AppVoiceAndSettings`, `i18n`, `useModelConfigurations*`, `use-settings-model-management`), `node scripts/ts-file-size-ratchet.mjs`, and diff-scoped test-size checks. Existing CLI route tests for workspace-qualified model/provider reads remain the backend contract check; no backend route code changed.

## Acceptance Criteria

- `Settings -> Model` for a secondary workspace displays only B's providers/configurations, B's per-model defaults while suppressing the Current badge and summary, with session-bound actions disabled and an explanatory notice.
- Returning to the primary workspace restores the active-session model management actions.
- Existing and added tests pass; lint, typecheck, and file-size gates report zero errors.
