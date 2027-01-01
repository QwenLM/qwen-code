# Web Shell Settings → Model: Table Readability, Manual Refresh, Delete Impact Preview, and Session Default Promotion

[English](web-shell-model-settings-table-polish.md) | [简体中文](web-shell-model-settings-table-polish.zh-CN.md)

## Problem Statement

After Slices S2 (multi-workspace alignment and Current column semantics) and S4 (in-place provider editing, on-demand connection test, and provider warnings), four usability gaps remained in Web Shell Settings → Model:

1. **No manual catalog refresh**: Users editing `settings.json` externally or inspecting a newly added provider had no way to refresh the model table on demand — a "Reload models" action only appeared after a 409 conflict.
2. **Opaque row badges and unexplained disabled radios**: Every non-chat persisted model (`fastOnly`, `visionOnly`, `imageOnly`, `voiceOnly`, `realtimeOnly`) displayed a vague "Saved configuration" pill, chat rows hid their image-input capability and owning scope (`User` vs `Workspace`), and disabled `Current` radios on non-chat models offered no tooltip or accessible reason.
3. **Blind delete confirmation**: The Delete confirmation dialog only showed a generic sentence without revealing which settings file (`~/.qwen/settings.json` vs `.qwen/settings.json`) would be edited or which active model, auxiliary model pointers, or `modelFallbacks` entries would be cleared on deletion.
4. **Hidden workspace session defaults**: With the main table's radio column clarified as `Current` (active session), `serve.newSessionModel` ("New session model") and `serve.subSessionModel` ("Sub-session model") are the workspace defaults for new threads and sub-sessions, yet they were buried inside the collapsed "Advanced settings" accordion.

## Design Decisions

### 1. Manual "Refresh models" Control in `ModelManagementSection` Header

- `ModelManagementProps` adds optional `onRefreshModels?: () => void | Promise<unknown>` and `refreshing?: boolean`.
- When `onRefreshModels` is provided, `ModelManagementSection` renders a compact accessible `Refresh` button (`RefreshCwIcon` from `lucide-react`) alongside `+ Add Model` inside `.headerActions`, spinning (`animate-spin motion-reduce:animate-none`) and disabled while `busy || isRefreshing`.
- `ModelManagementSection` tracks in-flight async `onRefreshModels` promises via a unmount/StrictMode-safe token ref so double-clicks are prevented even if the caller does not pass `refreshing`.
- `buildSettingsModelManagementProps` in `settings/use-settings-model-management.ts` derives `onRefreshModels` from the currently targeted Settings workspace's `providersState.reload` and `modelConfigurations.reload` plus `bumpCatalogVersion` (reloading the scoped preferences behind `WorkspaceModelDefaultsBridge` without touching the sibling workspace), and derives `refreshing` from the combined `loading` state. Neither callback nor `refreshing` is caller-overridable. `App.tsx` passes `bumpCatalogVersion`, and the Settings panel supplies `workspaceSettings` from the state it is rendering.

### 2. Purpose, Capability, and Scope Badges + Accessible Disabled-Radio Reasons

- Inside `ModelRow`, host and compact badges share a wrapping `.metaRow` (`flex-wrap: wrap`) so wide layouts add zero vertical row height and narrow screens wrap cleanly without breaking `[class*="host"]` semantics.
- **Purpose badges**: When `configuration.purpose !== 'chat'`, concise localized badges (`Fast`, `Vision`, `Image`, `Voice`, `Live Voice`, with the full purpose label in `title`) replace the opaque `Saved configuration` badge. `Saved configuration` is retained solely as a fallback for unselectable entries without a non-chat purpose (such as ambiguous chat aliases or duplicate keys).
- **Vision capability & owning scope**: Chat models with `model.modalities?.image === true` render a subtle `Vision` capability badge (`title="Supports image input"`), never duplicated on `purpose: 'vision'` rows. Configured entries with `configuration.scope` display a muted `User` / `Workspace` badge reusing `settings.modelPreferences.source.*`.
- **Disabled radio reason**: When `!entry.canSelect` on a non-chat purpose row, both `<label>` and `<input type="radio">` carry a clear `title` and descriptive `aria-label` (`"{name} · Current — Configured for {purpose} only — cannot be selected as the current chat model."`).

### 3. Delete Confirmation Impact Preview (`model-delete-impact.ts`)

- Pure helper `computeModelDeleteImpact(entry, allEntries, settings)` in `packages/web-shell/client/components/messages/model-delete-impact.ts` mirrors the daemon's `DELETE /workspace/models` scrubbing rules in `packages/cli/src/serve/routes/workspace-models.ts`:
  - **Owning scope & file**: Reads `configuration.scope` (`User` → `~/.qwen/settings.json`, `Workspace` → `.qwen/settings.json`).
  - **Active model**: Marks `clearsActiveModel` when `entry.isCurrent` and no surviving persisted `chat` entry shares the exact `(authType, modelId, baseUrl)` route.
  - **Auxiliary pointers (`fastModel`, `compactionModel`, `visionModel`, `advisorModel`, `imageModel`, `voiceModel`)**: Evaluates `workspace` and `user` values (falling back to `effective` when neither explicit scope value is present), parsing bare IDs, colon-bearing IDs (`gpt-4o:online`), `authType:modelId`, and endpoint-pinned `authType:modelId\0baseUrl`, while checking surviving configured (non-runtime, non-`qwen-oauth`, non-unconfigured-`qwen-subscription`) entries with the exact per-role purpose eligibility rules.
  - **`modelFallbacks`**: Applies `getOwnKeyScope` precedence (`workspace` shadows `user`, including empty-string tombstones) and reports scrubbing only when no other configured provider keeps the same bare `modelId`.
- `SettingsMessage.tsx` forwards `settingsState.settings` (and `App.tsx` passes `panelSettingsState.settings`) as `workspaceSettings` into `ModelManagementSection`.
- The Delete `AlertDialog` displays the scope file path when known and renders the concise affected-references list **only** when at least one reference (active model, auxiliary setting, or fallback entry) will be cleared or updated.

### 4. Promoting `serve.newSessionModel` & `serve.subSessionModel`

- `SettingsMessage.tsx` defines `SESSION_DEFAULT_MODEL_KEYS = new Set(['serve.newSessionModel', 'serve.subSessionModel'])` and splits them out of `advancedRows` into a visible **Session defaults** card right above **Auxiliary models** / **Advanced settings**.
- Visibility strictly follows existing scope policy (`isSettingVisibleInScope`): the card renders only in writable Workspace scope when at least one of those two rows is visible, and is omitted in User scope or non-writable workspaces.
- Low-frequency settings (`advisorMaxUses`, `visionBridgeTimeoutMs`, `modelFallbacks`, `model.reasoningEffort`) remain in the collapsed **Advanced settings** accordion, including when all auxiliary rows are excluded by presentation options.

## Constraints & Non-Goals

- Does not touch search/filter or `formatValue` code owned by sibling slices (S1/S3), nor `ModelDialog.tsx` / `ModelFallbacksDialog.tsx` (S5).
- Does not introduce new backend routes; reuses S4's `configuration.scope`, `configuration.purpose`, and existing `GET /workspace/providers` + `GET /workspace/models` reload paths.
- Keeps `App.tsx` net line delta minimal (`+3` lines, well below `+15`) and introduces zero raw-`px` `font-size` declarations in CSS (`rem` units only).
- Provides complete localization across all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with zero simplified-only glyphs in `zh-TW`.

## Acceptance Criteria

- Clicking **Refresh** in the `ModelManagementSection` header reloads providers, model configurations, and scoped model preferences (`catalogVersion`) strictly for the currently targeted Settings workspace (primary or secondary), spinning and disabling while in flight.
- Non-chat models show concise purpose badges (`Fast` / `Vision` / `Image` / `Voice` / `Live Voice`) instead of "Saved configuration" and explain why their `Current` radio is disabled via `title` and `aria-label`; image-capable chat models show a subtle `Vision` indicator, and persisted configurations display `User` / `Workspace` scope badges.
- Opening the Delete dialog previews the owning settings file (`~/.qwen/settings.json` vs `.qwen/settings.json`) and lists affected active/auxiliary/fallback references (matching `workspace-models.ts` survivor semantics) only when references will be cleared.
- `serve.newSessionModel` and `serve.subSessionModel` appear by default in a **Session defaults** card above **Auxiliary models** in writable Workspace scope, disappear in User scope, and leave low-frequency settings collapsed under **Advanced settings**.
