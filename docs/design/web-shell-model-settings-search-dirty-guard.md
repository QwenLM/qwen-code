# Web Shell Model Settings Search, Modified-Only Integration, and Unsaved Draft Guard (Slice S3)

[English](web-shell-model-settings-search-dirty-guard.md) | [简体中文](web-shell-model-settings-search-dirty-guard.zh-CN.md)

Status: Implemented on branch `feat/ws-model-settings-s3-search-dirty-guard` (stacked on Slice S1 `29101a9642a5`).

## Problem Statement

Three UX gaps affected the `Settings → Model` table (`ModelManagementSection` / `ModelPreferencesSection`) inside `SettingsMessage`:

1. **Model table invisible to Settings top search**: `SettingsMessage`'s cross-category search (`filteredCategories`) only inspected `'setting'`, `'local'`, `'live'`, and `'local-control'`, skipping `'model-management'` altogether, and `renderPageRowItem` returned `null` for it. Searching for `"context window"`, `"上下文窗口"`, `"thinking"`, `"供应商"`, `"add model"`, or a configured model name/ID/endpoint host (e.g. `claude`, `qwen3`, `dashscope.aliyuncs.com`) failed to surface the Model Management table.
2. **Per-model preference overrides omitted from "Modified only" (`modifiedOnly`) and `modifiedCount`**: `modifiedCount` only counted `item.type === 'setting'` descriptors, and toggling "Modified only" hid the Model Management table even when the user had saved per-model context window or thinking overrides in the active scope.
3. **Silent loss of unsaved per-model preference drafts**: `WorkspaceModelSettings` mounted only while `activeCategory === 'Model'` and `!isFiltering`. Switching categories (`Model` → `General`), toggling search/filter, switching workspaces via `SettingsWorkspaceSelector`, leaving to Daemon Status, or refreshing the page silently unmounted and discarded unsaved edits across both `user` and `workspace` scopes without warning.

## Goals and Scope Boundaries

### Goals

- Include `'model-management'` in Settings cross-category search (`filteredCategories`) for both static card/domain keywords (EN / zh-CN / zh-TW / localized strings) and dynamic matching against configured models' `name`, `modelId`, and endpoint `host`.
- Render `ModelManagementSection` cleanly at full width in search/filter results (outside `<FieldGroup>` / `<Card>` wrapping) while filtering visible rows on model-specific matches and showing all rows on generic card keyword matches.
- Load workspace per-model preferences once per `(baseUrl, workspaceCwd)` while Settings is open so `modifiedCount` and the "Modified only" filter reflect active-scope non-locked saved overrides (and active unsaved edits, without double-counting) even before visiting the `Model` tab.
- Preserve unsaved per-model drafts across `Workspace` ↔ `User` scope switches and across search/filter toggles, show subtle zero-layout-shift unsaved indicator dots on the `Model` category tab and affected scope tab(s), and guard category switching, `SettingsWorkspaceSelector` switching, `onOpenDaemonStatus`, and browser `beforeunload` with an accessible Radix `AlertDialog`.

### Non-Goals / Slice Boundaries

- Provider configuration dialog editing, connection testing, or `providers.errors` surfacing (Slice S4).
- Multi-workspace model management CRUD routes or Default radio semantics (Slice S2).
- `ModelDialog` / `ModelFallbacksDialog` enhancements (Slice S5) and model table refresh/usage badges (Slice S6).
- Modifying `packages/web-shell/client/App.tsx` (kept untouched to respect Slice S3 file boundaries and `App.tsx`'s file-size ratchet). Top-level `App.tsx` panel-back / sidebar-rail exits outside `SettingsMessage` can hook into the same guard in a later follow-up if desired.

## Proposed Solution

### 1. Settings Top Search Integration (`settings-search.ts`, `ModelManagementSection.tsx`, `SettingsMessage.tsx`)

- Add `matchesModelEntryQuery`, `matchesModelManagementKeyword`, `matchModelManagementFilter`, and `countFilteredCategoryItems` in `packages/web-shell/client/components/messages/settings-search.ts`, and extend `SectionCardKey` with `'model-management'`.
- Export `buildModelEntries` from `ModelManagementSection.tsx` so `SettingsMessage` and `ModelManagementSection` share the exact same discontinued-model filtering, route joining, and `host` derivation (`endpointHost ?? hostOf(baseUrl) ?? authType`).
- In `matchModelManagementFilter`:
  - Check generic card/domain keywords first (`context window`, `thinking`, `provider`, `add model`, `上下文窗口`, `供应商`, `思考`, localized strings, etc.) -> returns `{ kind: 'keyword', matchedCount }`, causing `ModelManagementSection` to display all eligible rows (not 0 rows).
  - Otherwise match against configured entries' `name`, `modelId`, and `host` -> returns `{ kind: 'model', matchedCount }`, passing `externalQuery={searchQuery}` to `ModelManagementSection` so matching rows are immediately filtered (even when total entries `<= FILTER_THRESHOLD`), while hiding the redundant inner model filter box.
  - When `modifiedOnly` is also active, restrict candidate entries to modified models first so searching an unmodified model never produces an empty card.
- In `SettingsMessage.tsx`'s filtered results view, split `'model-management'` out of `<FieldGroup>` and render `<ModelManagementSection>` directly alongside any matched regular settings `<Card>`, respecting `presentation` exclusions (`builtin:model-management`).

### 2. Per-Model Preference Overrides in `modifiedOnly` & `modifiedCount` (`ModelPreferencesSection.tsx`, `ModelManagementSection.tsx`, `SettingsMessage.tsx`)

- Export `hasSavedModelOverride(model, scope)` in `ModelPreferencesSection.tsx`, returning `true` when at least one non-locked field in `model.values[scope]` (`contextWindow`, or `reasoning.enabled` / `reasoning.effort` when `model.reasoning` is present) is defined (properly preserving falsy `false`).
- Compute `modifiedKeys: ReadonlySet<string>` inside `useModelDefaults` as the union of models with saved overrides in `scope` and models with active unsaved edits in `scope`, preventing double-counting when an overridden model is also being edited and keeping unsaved resets visible until saved.
- Lift workspace model-preferences loading and draft state to `useSettingsModelDefaults` + headless `WorkspaceModelDefaultsBridge` (mounted when `builtin:model-management` is visible, `modelPreferencesWorkspaceCwd` is set, and no caller-supplied `defaults` exist):
  - Fetches `modelPreferences()` once per `(baseUrl, workspaceCwd)` (deduplicating snapshot updates to prevent render loops) and updates `modifiedCount` immediately on any Settings tab.
  - Synchronizes `defaultsState.scope` synchronously with `SettingsMessage`'s `scope` so switching `Workspace` ↔ `User` never flashes stale scope values for a frame.
  - When `modifiedOnly` is active, `ModelManagementSection` filters visible entries to `defaults.modifiedKeys` and `filteredTotalCount` uses `matchedCount` so `filteredTotalCount === modifiedCount` when `searchQuery` is empty.

### 3. Unsaved Draft Guard & Cross-Scope Preservation (`ModelPreferencesSection.tsx`, `ModelManagementSection.tsx`, `SettingsMessage.tsx`)

- Refactor `useModelDefaults` with a shared pure `computeScopeChanges` helper evaluated for both `'user'` and `'workspace'` (gating `'workspace'` on `data?.workspaceWritable === true`) to expose `dirtyCounts: { user: number; workspace: number }`, `totalDirty`, and `discardAll()`.
- Because `useModelDefaults` stays mounted inside `SettingsMessage` via `useSettingsModelDefaults` and is passed down via `defaultsController`, switching `Workspace` ↔ `User` scope tabs and toggling search/filter preserve drafts across both scopes without unmounting or refetching.
- Render compact accessible `UnsavedIndicatorDot` markers (6px amber dot + `sr-only` localized label, zero layout shift) on the `Model` category nav button when `totalDirty > 0`, on the `Workspace` tab when `dirtyCounts.workspace > 0`, and on the `User` tab when `dirtyCounts.user > 0` (making opposite-scope unsaved edits immediately visible).
- Add `useModelDraftLeaveGuard` and `ModelDefaultsDiscardDialog` (built on existing Radix `AlertDialog` primitives from `components/ui/alert-dialog`, localized across all 5 locales: `en`, `zh-CN`, `zh-TW`, `ru`, `ar`):
  - Guards switching to any non-`Model` category (`selectCategory`, including Daemon's "Remote access & connections" link).
  - Guards workspace switches in `workspaceControl` (`SettingsWorkspaceSelector`) via `guardWorkspaceControl` (`cloneElement` wrapping `onValueChange` only when dirty, ignoring no-op re-selection of the current value).
  - Guards `onOpenDaemonStatus`.
  - Registers a `window` `beforeunload` handler while `totalDirty > 0`.
  - Clears pending action refs synchronously before executing confirm callbacks so same-tick double-clicks cannot fire twice, and resets drafts via `discardAll()` whenever `(baseUrl, workspaceCwd)` changes externally.

## Constraints and Risks

- **File-size ratchets**: `SettingsMessage.tsx` is 1,129 lines, below the 2,000-line soft target (base 1,015, net +114), so the +80-line advisory does not apply to it. Keeping model-defaults lifecycle and dialog primitives in `ModelPreferencesSection.tsx` / `ModelManagementSection.tsx` and pure filtering helpers in `settings-search.ts` is what keeps the orchestrator from approaching that ceiling.
- **Older daemons without `workspace_model_preferences`**: `modelPreferencesWorkspaceCwd` is `undefined`, so `WorkspaceModelDefaultsBridge` does not mount, `useWorkspace()` is not called, top search still matches configured models and keywords, and `modifiedCount` adds `0`.
- **Host-level panel exits**: Leaving Settings via `App.tsx`'s top-level Back button or sidebar rail occurs outside `SettingsMessage` and is intentionally not intercepted in S3 because `App.tsx` is outside S3's file boundary.

## Validation Plan

1. **Unit Tests (`settings-search.test.ts`)**: Verify `matchesModelManagementKeyword` (EN / zh-CN / non-keyword model names), `matchesModelEntryQuery`, `matchModelManagementFilter` (keyword vs. model vs. `modifiedOnly` intersections), `countFilteredCategoryItems`, and all 5 new i18n keys across `en`, `zh-CN`, `zh-TW` (including `SIMPLIFIED_ONLY_GLYPHS`), `ru`, and `ar`.
2. **Component DOM Tests (`SettingsMessage.model-search-dirty.test.tsx`)**:
   - Keyword & configured-model search (name, modelId, endpoint host), full-width rendering outside `<FieldGroup>`, inner filter suppression, mixed Model setting + Model table results, and `presentation` exclusion.
   - `WorkspaceModelDefaultsBridge` loading on `General` tab, `modifiedCount` accuracy (excluding locked fields, including falsy `enabled: false`, no double-counting), `modifiedOnly` filtering & scope switching, and `modifiedOnly` + unmodified query yielding 0 results.
   - Unsaved indicator dots on `Model` category & scope tabs, draft preservation across `Workspace` ↔ `User` and search clear, `AlertDialog` guard on category switch / `SettingsWorkspaceSelector` / `onOpenDaemonStatus`, `beforeunload`, clean exit when reverted to saved value, and external workspace change reset.
3. **Regression & Static Checks**: Existing `SettingsMessage.*`, `ModelManagementSection.dom.test.tsx`, `ModelPreferencesSection.dom.test.tsx`, `i18n.test.ts`, `raw-px-font-size-ratchet.test.ts`, `npm run typecheck`, Prettier, Oxlint, ESLint, and `ts-file-size-ratchet` checks.

## Acceptance Criteria

- Searching model-management keywords (`context window`, `上下文窗口`, `thinking`, `供应商`, `add model`) matches `'model-management'` and renders `ModelManagementSection` cleanly with all models visible.
- Searching a configured model's name, `modelId`, or endpoint host matches `'model-management'` and filters the table to matching rows immediately.
- `modifiedCount` and "Modified only" include active-scope per-model preference overrides (and active unsaved edits without double-counting) while respecting `presentation` exclusions and locked fields.
- Unsaved per-model drafts survive `Workspace` ↔ `User` switches and search/filter toggles, display subtle unsaved indicators on `Model` and dirty scope tab(s), and prompt with an accessible Radix `AlertDialog` before discarding on category switch, workspace switch, Daemon Status navigation, or browser `beforeunload`.
