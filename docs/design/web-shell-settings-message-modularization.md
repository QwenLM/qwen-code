# Web Shell Settings: SettingsMessage Modularization

[English](web-shell-settings-message-modularization.md) | [简体中文](web-shell-settings-message-modularization.zh-CN.md)

Status: Implemented locally (2026-12-17)

## Problem and Scope

`SettingsMessage.tsx` grew to 2,470 lines at the split fork point and 2,684 lines on current `main` (above the 2,000-line soft limit in `scripts/ts-file-size-ratchet.mjs`), mixing pure formatting, input primitives, navigation, toolbar, and row rendering in one file. Every settings change touched the same file, making review expensive and merge conflicts frequent across parallel workstreams.

A related static audit flagged four `settings.ts` aliases (`setting:code-mode-only`, `setting:unified-agent-loop`, `setting:event-bus-agent-loop`, `setting:streaming-tool-dispatch`) as dead schema keys. Verification against this baseline found all four still defined in the shared settings schema (`TOOL_MODE_SETTINGS.mode`, `AGENT_LOOP_EXPERIMENTAL_SETTINGS.unifiedAgentLoop`, `eventBusAgentLoop`, `streamingToolDispatch`) with `showInDialog: true`; the daemon therefore serves them and the Web Shell renders localized labels/options for them. They and their translations are live, so no copy or alias is removed; the aliases remain part of the public `WebShellSettingItemId` compatibility contract. Block K of #17045 later removed `unifiedAgentLoop` and `eventBusAgentLoop` from the schema, and their two aliases and translations went with them.

### Goals

- Keep behavior identical while splitting `SettingsMessage.tsx` into focused modules under `packages/web-shell/client/components/messages/settings/` and keeping the main file below 1,000 lines.
- Keep existing public exports (`SettingsMessage`, `SettingsMessageSettingsState`, `formatSettingLabel`) unchanged.

### Non-Goals

- No behavior changes to settings scope policies, workspace model management, mobile layout, search/filter behavior, or daemon routes.
- No removal of live settings aliases or translation entries.

## Design

Behavior-equivalent extraction under `packages/web-shell/client/components/messages/settings/`:

- `settings-formatting.ts`: setting/scope types, hidden/live/sub-dialog key sets, local item IDs, category display helpers, label/description/option/value formatters, scope helpers, global alert resolution, and page item/category types.
- `settings-categories.ts`: category construction, search/modified filtering, modified count, and active category row selection (`activeRows`, `auxiliaryRows`, `advancedRows`, card visibility flags).
- `SettingsRow.tsx`: `CategoryIcon` and `SettingsRow`.
- `SettingInput.tsx`: `SettingInput`, `PercentThresholdInput` (the auto-compaction threshold percentage input ported during the main merge), and `applyCommitResult`.
- `SettingsCategoryNav.tsx`: desktop/mobile category navigation, overflow measurement (`ResizeObserver` + scroll listener), and active category `scrollIntoView`.
- `SettingsFilterToolbar.tsx`: scope tabs, workspace control, restart notice, search box, modified-only toggle, and Care Mode quick toggle.
- `SettingsPageRowItem.tsx`: single-row dispatcher (`SettingsPageRowItem`, `settingsPageItemKey`) covering local rows, cards, setting rows, setting control selection, and reset action.

`SettingsMessage.tsx` keeps props, state/effects, scope handling, and the overall layout, re-exports `formatSettingLabel`, and drops from 2,684 lines at the current `main` merge base to 1,015 lines. All existing `SettingsMessage*.test.tsx` suites use the same public entry point and unchanged exports; upstream additions merged into the extracted modules are preserved: the `context.autoCompactThreshold` percentage control and its default-value formatting (#18904), browser appearance/theme presets with appearance-aware labels, search, and `localAppearance` guards (#21049), and the brand name/logo validation, approval-mode checkboxes, reasoning-effort placeholder, and exposed worktree/hide-tips settings (#21043).

The dead setting copy audit (P2-2b) is recorded above: the four flagged keys remain live, so no alias or translation is removed.

## Constraints and Verification

- `SettingsMessage.tsx` stays near 1,000 lines (1,015 after the upstream #21043/#21049 merges) and `App.tsx` does not grow.
- Tests cover the behavior parity through the existing `SettingsMessage*.test.tsx` suites, settings DOM, scope policy, search/reset, mobile navigation, and i18n checks.
- The CLI guard test that scans `SettingsMessage.tsx` for `HIDDEN_SETTING_KEYS` points at `settings-formatting.ts`, the module that now owns those key sets.
- Validation runs: web-shell typecheck, focused vitest suites, Prettier, Oxlint, TS file-size ratchet, and diff-scoped test-size checks.

## Acceptance Criteria

- `SettingsMessage.tsx` is under 1,000 lines with no behavior change and existing exports preserved.
- Existing settings tests pass; lint, typecheck, and file-size gates report zero errors.
