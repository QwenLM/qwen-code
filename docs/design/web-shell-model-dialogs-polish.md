# Web Shell Model Picker Dialogs UX Polish (Slice S5)

Language: English | [中文版](./web-shell-model-dialogs-polish.zh-CN.md)

## Motivation

`ModelDialog` and `ModelFallbacksDialog` are the primary selection dialogs invoked from **Settings → Model** (and `/model` slash commands). As users configure multiple providers, custom endpoints, and auxiliary roles (`fast`, `vision`, `voice`, `compaction`, `image`, `advisor`), several usability gaps emerged:

1. **No in-dialog search**: Long model catalogs required scrolling linearly in both `ModelDialog` and `ModelFallbacksDialog`.
2. **Limited row scannability**: Rows only displayed `[authType] label`, forcing users to highlight each row individually to distinguish duplicate endpoints or check vision/audio capabilities.
3. **Inconsistent clear / reset-to-default choices**: `compaction` offered _Use main model_ and `image` offered _Disabled_, whereas `fast`, `vision`, and `voice` had no in-dialog reset choice.
4. **No direct fallback reordering**: Changing priority order in `ModelFallbacksDialog` required unchecking and re-selecting entries, and bare-ID deduplication hid which provider/host routes backed each base ID.
5. **Unscaled typography in `ModelFallbacksDialog`**: Six raw `font-size: 12px/13px/14px` rules bypassed `--web-shell-font-scale` and remained on the legacy raw-px ratchet list.

## Scope & Decisions

### 1. `ModelDialog` Enhancements

- **Threshold-gated IME-safe search (`> 6` rows)**:
  - Uses `useFilterInput` to prevent intermediate IME composition jitter.
  - Matches case-insensitively against display label, `baseModelId`, `id`, `authType`, and non-OAuth/non-subscription endpoint `host` (URL credentials stripped via `new URL(baseUrl).host`).
  - Omitted when `<= 6` rows so small dialogs keep immediate focus on `[role="listbox"]` without extra chrome.
  - Preserves `useListboxKeyboard` navigation (`ArrowUp`/`ArrowDown`/`Enter`) and `role="combobox"` + `aria-controls` + `aria-activedescendant` synchronization. Clearing the filter restores the highlight to the active model (or `-1` for an unresolved pin).
- **Scannable single-line row metadata**:
  - Appends a right-aligned compact metadata cluster showing endpoint `host` (for non-OAuth/non-subscription enabled rows) and concise capability pills (`Vision`, `Audio` — suppressing redundant `Audio` in `voice` mode).
  - Disabled pinned rows and empty-ID default rows omit host and capability pills, and non-advisor empty-ID rows hide the bottom detail panel.
- **Unified clear / fallback-to-default option (`defaultOptionLabel`)**:
  - Added optional `defaultOptionLabel?: string` to `ModelDialog`, which prepends `{ id: '', label: defaultOptionLabel }` only when `!loading && !error`, the catalog is non-empty (or a current value is set), and no `id: ''` row is already present.
  - `App.tsx` wires:
    - `fast`: `t('model.useMain')` when `modelSettingScope === 'user' || !fastUserScopeSet` (mirroring `compactionCanUseMain`), clearing via `unsetModelSettingForTarget` on `modelId === ''`.
    - `vision`: `t('model.autoVision')`, writing `''` via `handleVisionModelSelect('')` so core reverts to same-provider auto-selection.
    - `voice`: `t('model.disabled')`, writing `''` via `handleVoiceModelSelect('')` (accepted by `workspace-settings` schema and treated as disabled by `readVoiceModel`).
  - Auxiliary modes (`mode !== 'main'`) no longer fall back to `connection.currentModel` when `currentModelId` is omitted.
  - `advisorModels` in `model-setting-target.ts` is intentionally untouched (owned by sibling slice S1).

### 2. `ModelFallbacksDialog` Enhancements

- **Always-visible ordered selected chain with reorder controls**:
  - Whenever `!loading && !error && selected.length > 0`, displays a compact ordered list above the search input and candidate list (`1`, `2`, `3`) with accessible **Move Up**, **Move Down**, and **Remove** buttons (`ArrowUpIcon`, `ArrowDownIcon`, `XIcon`).
  - Users can reorder entries even when at `max` capacity or while the candidate list is filtered.
- **Threshold-gated IME-safe search (`> 6` rows)**:
  - Filters candidate rows by `label`, `baseId`, and `providerHint`, displaying `settings.models.noMatches` (`role="status"`) on zero matches without losing or hiding the selected chain.
- **Provider/host route disambiguation**:
  - `buildFallbackModelOptions` in `model-setting-target.ts` deduplicates candidates by `baseId` while aggregating distinct route tags (`authType · host`, omitting host for `qwen-oauth`/`qwen-subscription`, stripping URL credentials, collapsing 3+ routes as `route1, route2 +N`) into `providerHint`.
- **Typography scale compliance**:
  - Replaced all raw-px `font-size` declarations in `ModelFallbacksDialog.module.css` with `--web-shell-text-*` tokens (`>= 12px` at scale 1, unitless `line-height`, scaled circular badge sizing) and removed the file from `raw-px-font-size-ratchet.json`.

### 3. Localization

- Added 7 localized keys across all 5 Web Shell locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) in `settings/messages.ts` and `i18n-zh-tw.ts`: `model.autoVision`, `model.capability.vision`, `model.capability.audio`, `settings.models.fallbacks.selectedOrder`, `settings.models.fallbacks.moveUp`, `settings.models.fallbacks.moveDown`, and `settings.models.fallbacks.remove`.
- Reused existing `settings.models.filter`, `settings.models.noMatches`, `model.useMain`, and `model.disabled` keys.

## Constraints & Boundaries

- Scoped strictly to `ModelDialog`, `ModelFallbacksDialog`, `model-setting-target.ts` (excluding `advisorModels`), minimal `App.tsx` wiring (preserving net non-increasing line count for `ts-file-size-ratchet`), i18n catalogs, ratchet baseline, and collocated unit tests.
- Does not touch `SettingsMessage.tsx`, `ModelManagementSection.tsx`, `ModelPreferencesSection.tsx`, `workspace-settings.ts`, or `workspace-models.ts`.

## Acceptance Criteria

1. `ModelDialog` shows a search input when `> 6` rows exist, filters by label/`baseModelId`/`id`/`authType`/host without leaking credentials, preserves keyboard navigation and `aria-activedescendant`, and renders host + concise capability hints.
2. `ModelDialog` renders consistent default/clear choices for `fast`, `vision`, and `voice` without showing bogus metadata or synthesizing clear rows during loading/error states.
3. `ModelFallbacksDialog` supports searching candidates (`> 6` rows), reordering/removing selected fallbacks directly in priority order, and showing aggregated `providerHint` route summaries.
4. `ModelFallbacksDialog.module.css` has zero raw-px `font-size` declarations and is removed from `raw-px-font-size-ratchet.json`.
5. All 5 Web Shell locales pass `i18n.test.ts` and `zh-TW` contains no simplified-only glyphs.
