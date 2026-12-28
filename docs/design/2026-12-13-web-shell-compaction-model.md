# Web Shell Compaction Model Settings & `/model --compaction`

[English](2026-12-13-web-shell-compaction-model.md) | [简体中文](2026-12-13-web-shell-compaction-model.zh-CN.md)

**Status:** Implemented (2026-12-13)

## Problem Statement

Core (`ChatCompressionService`) and the CLI (`/model --compaction`) already
support configuring a dedicated `compactionModel` setting (defaulting to the
main session model when empty), but Web Shell had two gaps:

1. **Settings → Model gap**: `compactionModel` is declared with
   `showInDialog: false` in `settingsSchema.ts` and was missing from the daemon
   `WEB_SHELL_SETTINGS` allowlist (`packages/cli/src/serve/routes/workspace-settings.ts`),
   from Web Shell's `SUB_DIALOG_KEYS` (`SettingsMessage.tsx`), and from
   `SETTING_KEYS` (`settings.ts`). Unlike `fastModel`, `visionModel`,
   `advisorModel`, `voiceModel`, and `imageModel`, users could neither view nor
   configure `compactionModel` from Web Shell Settings.
2. **`/model --compaction` slash-command gap**: Web Shell intercepts `/model` in
   `packages/web-shell/client/App.tsx`, but only recognized `--fast`, `--voice`,
   and `--vision`. Typing `/model --compaction`, `/model --compaction <model>`,
   or `/model --compaction clear` fell through to `sessionActions.setModel(...)`
   and failed as a main-model switch. In addition, CLI `modelCommand.ts`'s
   `--compaction` branch did not yet resolve ACP model option IDs
   (`modelId(authType)` / `qwen-route:v1:...`), and `--compaction clear` reset
   runtime `config.setCompactionModel(undefined)` unconditionally instead of
   syncing the post-clear merged value when a user-scope value remained active.

## Design Decision: Configuration-Level Setting Instead of Per-Click Popover Picker

We intentionally expose `compactionModel` in **Settings → Model** and via
`/model --compaction`, rather than adding a one-off model dropdown inside the
composer's manual compression popover (`ContextUsagePopover`) or
`ContextUsagePanel`:

1. **KV prompt cache sharing**: `ChatCompressionService` only shares the heated
   main-conversation prompt cache when compaction runs on the main model route
   (`sideQueryOnMainRoute === true`; see `chat-compression-cache-sharing.md`).
   Picking a distinct model forces a cold side-query that re-prefills the whole
   history, often making compaction slower rather than cheaper.
2. **Consistent mental model**: Every auxiliary model (`fastModel`,
   `visionModel`, `advisorModel`, `voiceModel`, `imageModel`,
   `compactionModel`) is a low-frequency preference configured in Settings →
   Model and `/model --<role>`, keeping the composer popover lightweight for
   desktop and mobile touch/keyboard workflows.
3. **Window-guard fallback semantics**: When the payload exceeds a smaller
   compaction model's context window, `ChatCompressionService` falls back to the
   main model with a warning. That fallback makes sense for a persistent
   preference, whereas overriding a model chosen directly on a single compress
   button creates surprising "ignored selection" UX.
4. **Protocol boundaries**: `/compress` reserves its positional argument for
   `customInstructions` (up to 2,000 chars), and Managed Web Shell's compress
   operation pins session model and policy server-side.

## Goals and Scope Boundaries

### Goals

- Expose `compactionModel` in daemon settings routes (`/workspace/settings` and
  `/workspaces/:workspace/settings`) with the same ACP route resolution and
  credential scrubbing (`publicAuxModelSelectorValue`) as `fastModel`.
- Render `compactionModel` as a model picker row in Web Shell Settings → Model
  with workspace/user scope support, secondary-workspace isolation, and a
  "Use main model" default option when clearing the current scope resolves to
  the main model.
- Support `/model --compaction` (opens picker) and `/model --compaction <arg>`
  (including `clear` and `--global`/`--project` in either flag order) in Web
  Shell, forwarding parameterized commands to ACP.
- Support ACP model option IDs in CLI `modelCommand.ts` `--compaction`, and keep
  runtime `config.setCompactionModel(...)` aligned with `settings.merged` after
  `--compaction clear`.
- Provide public presentation alias `'setting:compaction-model'` and localized
  UI strings across all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`,
  `ar`).

### Non-Goals

- Adding a per-invocation model selector to `ContextUsagePopover`,
  `ContextUsagePanel`, or `/compress`.
- Changing Managed Web Shell's `POST /api/agent/web-shell/v1/sessions/compress`
  contract.
- Adding `/compress-fast` UI controls (tracked separately if desired).

## Proposed Solution

### 1. Daemon Settings Routes (`packages/cli/src/serve/routes/workspace-settings.ts`)

- Add `'compactionModel'` to `WEB_SHELL_SETTINGS` so both legacy
  `/workspace/settings` and workspace-qualified `/workspaces/:workspace/settings`
  read, write, and unset it (with `writableScopes: ['workspace', 'user']`).
  `AUX_MODEL_SELECTOR_SETTING_KEYS` already includes `'compactionModel'`, so
  readbacks, write responses, and `settings_changed` broadcasts scrub embedded
  endpoint credentials automatically.
- Extend `prepareSettingWrite()` to resolve ACP option IDs (`qwen-route:v1:...`
  or `modelId(authType)`) for `'compactionModel'` via
  `resolveAcpFastModelSelector()` against the target workspace's configured
  models, rejecting unavailable routes without persisting.

### 2. CLI `/model --compaction` (`packages/cli/src/ui/commands/modelCommand.ts`)

- Resolve ACP route IDs and `modelId(authType)` options via
  `resolveAcpFastModelSelector()` before calling `resolveModelId()` and
  `preservedAuxModelSetting()`, matching `--fast`.
- In `--compaction clear`, sync runtime config with the post-clear merged value
  (`settings.merged?.compactionModel` when non-empty string, else `undefined`)
  so clearing a workspace override while a user-scope override exists does not
  desync runtime state from disk.

### 3. Web Shell Settings, Picker & Slash Command (`packages/web-shell/client/`)

- **Presentation alias**: Add `'setting:compaction-model': 'compactionModel'` to
  `SETTING_KEYS` in `settings.ts`.
- **Settings row (`SettingsMessage.tsx`)**: Add `'compactionModel'` to
  `SUB_DIALOG_KEYS` and display `t('model.useMain')` when the resolved value is
  `''`. Existing per-scope Reset buttons automatically support `DELETE` unsets.
- **Navigation (`use-settings-panel-navigation.ts`)**: Dispatch
  `'compactionModel'` to `setModelDialogMode('compaction')` with the selected
  scope and workspace cwd.
- **Model picker (`ModelDialog.tsx`, `model-setting-target.ts`, `App.tsx`)**:
  - Add `'compaction'` to `ModelDialogMode`, `MODE_TITLE_KEY`, and
    `providersEnabled`.
  - Extract `buildModelDialogCatalogs`, `buildCompactionPickerModels`,
    `matchAuxSlashModelCommand`, `settingsKeyToModelDialogMode`, and
    `unsetModelSettingForTarget` into `settings/model-setting-target.ts` so
    `App.tsx` stays well under the TS file-size ratchet ceiling.
  - Prepend `{ id: '', label: t('model.useMain') }` when
    `modelSettingScope === 'user' || !compactionUserScopeSet` (so the option is
    only offered when clearing the active scope actually falls back to the main
    model rather than silently revealing an inherited user-scope override). Hide
    the empty detail rows in `ModelDialog` when the empty-id row is highlighted.
  - Filter out runtime-only models (`!model.isRuntime`) and pin any stored model
    no longer in the catalog as a disabled row.
  - Unify fast/compaction selection handling: active primary sessions send
    `/model --compaction <id> --global|--project` (or
    `/model --compaction clear --global|--project` when `id === ''`) to persist
    and update the live ACP `Config` immediately; inactive sessions and
    secondary workspaces persist via `writeScopedModelSetting` /
    `unsetModelSettingForTarget`.
- **Slash command (`App.tsx`, `localCommands.ts`)**:
  - Update `/model` `argumentHint` to
    `[--fast|--compaction|--voice|--vision] [<model>]`.
  - Route `/model --compaction` to open the `compaction` picker (clearing any
    settings-owned dialog key), and route parameterized invocations
    (`/model --compaction <arg>`, `/model --global|--project --compaction ...`)
    through `submitPromptFromEditor` (or queue when blocked), while showing the
    workspace-unavailable toast when `!workspaceContextActive`.
- **i18n**: Add `model.setCompaction`, `settings.label.compactionModel`, and
  `settings.description.compactionModel` across `en`, `zh-CN`, `zh-TW`, `ru`,
  and `ar`.

## Constraints and Risks

- **File-size ratchet**: `packages/web-shell/client/App.tsx` is pinned at
  31,354 lines. Extracting model catalog helpers into `model-setting-target.ts`
  reduces `App.tsx` line count below its pre-change baseline.
- **Workspace/user scope clarity**: In Workspace scope when a User-scope
  `compactionModel` is set, clearing workspace settings inherits the user value
  rather than falling back to the main model. Omitting the "Use main model" row
  in that specific case avoids a misleading action; the row's Reset button
  remains available to drop a workspace override.

## Validation Plan and Acceptance Criteria

- **Daemon route tests** (`workspace-settings.test.ts`): GET returns
  `compactionModel` with scrubbed credentials; POST resolves ACP route IDs for
  primary and workspace-qualified routes; unavailable ACP routes fail without
  persisting; DELETE unsets `compactionModel`.
- **CLI command tests** (`modelCommand.test.ts`): `--compaction` resolves
  `qwen-route:v1:...` and `modelId(authType)` options, preserves endpoint pins,
  rejects unavailable ACP routes, and `--compaction clear --project` syncs
  runtime config to the remaining merged user value.
- **Web Shell unit & component tests**: `settings.test.ts`,
  `model-setting-target.test.ts`, `use-settings-panel-navigation.test.ts`,
  `ModelDialog.test.tsx`, `SettingsMessage` compaction row tests,
  `AppCompactionModel.test.tsx`, and `i18n.test.ts` (including `zh-TW` glyph
  checks).
- **Repository gates**: `npm run build`, `npm run typecheck`, `npm run lint`,
  `node scripts/ts-file-size-ratchet.mjs`, and real-daemon smoke verification of
  `/workspace/settings` + `/model --compaction`.
