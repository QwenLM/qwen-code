# Web Shell Model Settings Auxiliary Hot-Sync and Semantics Fixes (Slice S1)

[English](web-shell-model-settings-aux-sync.md) | [简体中文](web-shell-model-settings-aux-sync.zh-CN.md)

Status: Implemented on branch `fix/ws-model-settings-s1-aux-hot-sync`.

## Problem Statement

Four concrete defects affect auxiliary model and reasoning settings in Web Shell Settings (`Settings → Model`):

1. **Misleading `advisorModel` empty-state label**: In `packages/core/src/config/config.ts` and `packages/settings/src/config/settingsSchema.ts`, an empty `advisorModel` disables the Advisor tool rather than falling back to the main model. Web Shell still rendered `advisorModel === ''` and its picker empty option as "Use main model" (`t('model.useMain')`).
2. **Disruptive chat-command round-trip for `fastModel` and `compactionModel` in Settings**: Selecting `fastModel` or `compactionModel` inside Settings closed the Settings panel, blocked while a session was streaming or a Goal was active, created a new session when none existed, and injected `/model --fast ...` or `/model --compaction ...` into the chat transcript. Meanwhile, daemon settings REST routes only hot-synced `imageModel` onto live sessions.
3. **`model.reasoningEffort` cannot select `'none'` ("Off") in Web Shell Settings**: `settingsSchema.ts` allows `'none'` in `jsonSchemaOverride` (while keeping `options` tier-only for TUI) and `SettingsMessage.tsx` already localized `'none'` as a fallback placeholder, but `GET /workspace/settings` omitted `'none'` from `options` and `POST` rejected `'none'` during enum validation.
4. **Raw 24-character truncation of auxiliary model and `modelFallbacks` values**: `SettingsMessage.tsx` displayed persisted selectors such as `openai:qwen3-coder-flash\0https://dashscope.aliyuncs.com/compatible-mode/v1` as raw strings hard-sliced at 24 characters with no tooltip.

## Goals and Scope Boundaries

### Goals

- Align `advisorModel === ''` with its real runtime semantics ("Disabled" / `t('model.disabled')`) in both the Settings row and the Advisor model picker, while preserving "Use main model" for `compactionModel === ''`.
- Persist `fastModel` and `compactionModel` changes from Settings in-place via REST (`POST`/`DELETE`) with live daemon/ACP runtime hot-sync, without closing Settings, injecting chat turns, or blocking during streaming/Goal execution.
- Preserve composer slash commands (`/model --fast ...` and `/model --compaction ...`) unchanged.
- Expose and validate `'none'` (`Off` / `关闭`) for `model.reasoningEffort` in Web Shell settings routes and UI without modifying the TUI tier-only schema options.
- Render readable auxiliary model display names (plus concise endpoint host when pinned) and `modelFallbacks` lists with full `title` tooltips and CSS `truncate` overflow handling instead of 24-character slicing.

### Non-Goals / Slice Boundaries

- Multi-workspace model management CRUD endpoints and Default radio semantics (Slice S2).
- `ModelDialog.tsx`, `ModelFallbacksDialog.tsx`, `ModelManagementSection.tsx`, and `workspace-models.ts` enhancements (Slices S2 / S5).
- Changing `packages/settings/src/config/settingsSchema.ts` `model.reasoningEffort.options` (TUI keeps its tier-only control).

## Proposed Solution

### 1. `advisorModel` Empty-State Semantics

- `packages/web-shell/client/components/messages/settings/settings-formatting.ts` (`formatValue`): render empty `advisorModel` as `t('model.disabled')`, matching `imageModel` and `voiceModel`, keep empty `compactionModel` and `fastModel` as `t('model.useMain')`, and render empty `visionModel` as `t('model.autoVision')`.
- `packages/web-shell/client/settings/model-setting-target.ts` (`buildModelDialogCatalogs`) and `packages/web-shell/client/App.tsx`: accept `disabledLabel: t('model.disabled')` and use it for the `{ id: '' }` entry of `advisorModels`.

### 2. In-Place REST Persistence and Live Runtime Hot-Sync for `fastModel` and `compactionModel`

- **Frontend (`packages/web-shell/client/App.tsx`, `handleAuxCommandModelSelect`)**:
  - Detect Settings-launched picks via `settingsDialogKeyRef.current === settingKey` (which composer `/model --fast` and `/model --compaction` explicitly clear).
  - Route Settings-launched picks (as well as standalone and secondary-workspace writes) through REST: `unsetModelSettingForTarget` when `modelId === ''` and `writeScopedModelSetting` otherwise.
  - Keep Settings open, do not gate on `streamingState`, `sessionHasActivePromptRef`, or `isGoalGateBlocked()`, dispatch a restart notice if the daemon returns `requiresRestart: true`, reload settings via `reloadAfterModelWrite()`, and refresh providers (`reloadProviders()` / `settingsCatalogProviders.reload()`) after `fastModel` writes so displayed `current.fastModelId` stays fresh.
  - Keep the composer `/model --fast` and `/model --compaction` slash-command path untouched when not invoked from Settings.
- **Daemon Routes (`packages/cli/src/serve/routes/workspace-settings.ts`, `packages/cli/src/serve/server.ts`)**:
  - Generalize `syncImageModel` to `syncAuxModel(scope, key, routeLabel)` and apply live runtime reload to `LIVE_RELOAD_AUX_MODEL_KEYS = new Set(['imageModel', 'fastModel', 'compactionModel'])` on both `POST` and `DELETE`.
  - **Route Ownership & Workspace Isolation**:
    - Primary routes (`POST`/`DELETE /workspace/settings`, legacy-primary / process-scoped user writes): `scope === 'workspace'` reloads only the primary runtime; `scope === 'user'` fans out to primary and non-primary runtimes via `syncModelProvidersRuntime`.
    - Workspace-qualified routes (`POST`/`DELETE /workspaces/:workspace/settings`, selected-runtime scoped, `workspace` scope only): reload strictly `runtime.workspaceService.reloadModelProviders({ route: \`${routeLabel} ${key}\`, workspaceCwd: runtime.workspaceCwd })` on the resolved trusted runtime and never fall back to the primary runtime.
  - If reload fails or throws (excluding closed-generation errors), return `200` with `requiresRestart: true` matching existing `imageModel` semantics.
- **ACP Runtime (`packages/cli/src/acp-integration/session/Session.ts`, `packages/cli/src/acp-integration/acpAgent.ts`)**:
  - Sync `config.setFastModel?.(merged.fastModel)` and `config.setCompactionModel?.(merged.compactionModel)` alongside `setImageModel` in `Session.reloadModelProvidersFromDisk` and `AcpAgent`'s bootstrap/initializing reload, idle reload, and session-creation race-guard reload paths.

### 3. `model.reasoningEffort: 'none'` Option in Web Shell

- Keep `packages/settings/src/config/settingsSchema.ts` unchanged so TUI settings and `/config` preserve their tier-only `options`.
- In `packages/cli/src/serve/routes/workspace-settings.ts`:
  - `optionsForWebShellSetting` prepends `{ value: 'none', label: 'Off' }` to `model.reasoningEffort` options in `GET /workspace/settings` and `GET /workspaces/:workspace/settings`.
  - `validateWebShellSettingValue` validates `model.reasoningEffort` against the Web Shell option set (accepting `'none'` and listing `none` in invalid-value error messages) in both primary and workspace-qualified `POST` handlers.
- In `packages/web-shell/client/components/messages/settings/settings-formatting.ts`:
  - `formatSettingOption` and `formatValue` localize `model.reasoningEffort === 'none'` via the existing `t('reasoning.effort.none')` key across all Web Shell locales.

### 4. Clean Formatting and Full Tooltips for Auxiliary Models and `modelFallbacks`

- Add pure formatting helpers in `packages/web-shell/client/settings/model-setting-target.ts`:
  - `formatAuxModelValue(raw, lookup)`: matches persisted `authType:modelId`, `authType:modelId\0baseUrl`, bare IDs, or role selectors against `providers` and `configurations` from `modelManagementSectionProps` (reusing display name when uniquely resolved), falls back to stripping known `AuthType` prefixes while preserving colon-bearing model IDs (e.g. `gpt-4o:online`), and appends ` · <host>` when pinned to a `baseUrl` (stripping URL credentials and path).
  - `formatModelFallbacksValue(raw, lookup)`: formats comma-separated or array fallback entries with readable names joined by `', '`.
  - `formatSubDialogTooltip(key, value)`: returns the full non-empty value with `\0` replaced by `' · '` for the HTML `title` attribute.
- `SettingsMessage.tsx` passes `modelManagementSectionProps` into `formatValue` as the model value lookup; the `SUB_DIALOG_KEYS` button itself lives in `packages/web-shell/client/components/messages/settings/SettingsPageRowItem.tsx`, where it carries `title`, drops the 24-character truncation, and wraps the label in `<span className="truncate">` inside `<Button className="max-w-[260px] min-w-0">` so flex buttons ellipsize cleanly.

## Constraints and Risks

- **File-size ratchets**: `App.tsx`, `acpAgent.ts`, and `Session.ts` exceed 5,000 lines (hard cap +30 net lines). All formatting helpers live in `model-setting-target.ts`, and new unit tests are placed in small topic test files to respect both production and test file-size ratchets.
- **Older daemon compatibility**: Because `'none'` is only rendered in the `model.reasoningEffort` select dropdown when provided by the daemon's `options` array, connecting Web Shell to an older daemon will not expose an option that returns HTTP 400.
- **Provider reload failures**: Reloading settings or providers after a successful REST write logs a warning rather than surfacing a false save failure toast.

## Validation Plan

1. **CLI Unit Tests**:
   - `workspace-settings.aux-hot-sync.test.ts`: `POST`/`DELETE` hot-sync for `fastModel` and `compactionModel` on primary (user/workspace) and qualified routes (verifying secondary writes never touch primary), `requiresRestart` fallback on sync failure/throw, and `model.reasoningEffort` `'none'` listing and validation on both routes.
   - Existing `workspace-settings.test.ts`, `workspace-settings.unset.test.ts`, `workspace-settings.tighten-only-real.test.ts`.
   - `session-aux-model-reload.test.ts` and `acp-agent-aux-model-reload.test.ts`: verify live `Session` and `AcpAgent` reload paths update `setFastModel` and `setCompactionModel` on both set and unset.
2. **Web Shell Unit Tests**:
   - `model-setting-target.test.ts`: `advisorModels[0]` uses `disabledLabel`, `compactionPickerModels[0]` keeps `useMainLabel`, and formatting/tooltip helpers cover lookup, raw fallback, pinned baseUrl, colon model IDs, and `modelFallbacks`.
   - `SettingsMessage.aux-models.test.tsx`, `SettingsMessage.compaction-model.test.tsx`, `SettingsMessage.dom.test.tsx`.
   - `AppCompactionModel.test.tsx`, `AppVoiceAndSettings.test.tsx`, `AppVoiceAndSettings.settings-scope.test.tsx`, `AppModelsAndPermissions.test.tsx`, `AppWorkspaceActions.test.tsx`: verify Settings `fastModel`/`compactionModel` persist via REST in-place (including during streaming and active Goal, and without creating phantom sessions), while composer `/model --compaction` continues to work.
3. **Build, Typecheck, Lint, and Ratchet Checks**:
   - Build touched packages (`@qwen-code/web-shell`, `@qwen-code/web-templates`, `@qwen-code/qwen-code`).
   - Run `tsc --noEmit` on `packages/cli` and `packages/web-shell`, plus formatting, lint, and `ts-file-size-ratchet` checks.

## Acceptance Criteria

- Empty `advisorModel` displays and selects as "Disabled" (`t('model.disabled')`); empty `compactionModel` remains "Use main model".
- Changing or clearing `fastModel` or `compactionModel` from Settings persists via REST, keeps Settings open, succeeds during streaming and active Goal, hot-syncs live sessions' `Config` on the resolved runtime only, and refreshes settings/providers.
- Composer `/model --fast` and `/model --compaction` continue to function as before.
- `model.reasoningEffort` offers and persists `'none'` (`Off` / `关闭`) in Web Shell Settings without altering TUI tier-only options.
- Auxiliary model and `modelFallbacks` buttons render concise readable values with full `title` tooltips and CSS ellipsis truncation rather than raw 24-character slicing.
