# Web Shell Care Mode ↔ Font Scale Synchronization

[English](web-shell-care-font-sync.md) | [简体中文](web-shell-care-font-sync.zh-CN.md)

Status: Implemented & Locally Verified (2026-12-17)

## Problem Statement

After the first wave of Web Shell senior-friendly accessibility slices landed (`#20460` Font Scale Core, `#20462` Contrast & Secondary Typography, `#20455` Care Mode Preset), the cross-slice synchronization gap remained:

1. **Care Mode ↔ FontScaleProvider / xterm gap**: `care-mode.css` only applied `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.2857)` to a hand-picked set of selectors, while `FontScaleProvider` did not observe Care Mode. Enabling Care Mode alone (with font preference kept at default `standard` = `1.0`) left `--web-shell-font-scale: 1` and `--web-shell-text-base: 14px` on `[data-web-shell-root]` and `[data-web-shell-portal-root]`. As a result, all Slice 1 / Slice 2 surfaces (tool cards, dialogs, enhanced tables, context headers, right panels, Tailwind controls) and `TerminalSurface` (xterm) stayed at `1.0x`.
2. **Two Wave 1 P3 follow-ups**:
   - `web-shell.care-mode.spec.ts` guarded `thinkingBtnHeight` behind `if (afterMetrics.thinkingBtnHeight !== null)`, allowing silent skips when the turn stayed collapsed.
   - `ManagedAgentWebShell` lacked a direct non-mocked unit test exercising `StandaloneContext.Provider value={true}` + persisted `preference='system'` root/portal variable propagation.

## Goals

1. **Unified Care Mode ↔ FontScale / xterm synchronization**:
   - Export `CARE_MODE_MIN_FONT_SCALE = 1.3` from `packages/web-shell/client/care-mode/care-mode.ts` and align `care-mode.css` (`--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.3)`) so there is zero double scaling or mismatch with `xlarge` (`1.3` / `18.2px` body).
   - Make `FontScaleProvider` aware of Care Mode via `useCareMode({ override: careModeEnabled })`, computing `effectiveScale = careModeActive ? Math.max(baseScale, CARE_MODE_MIN_FONT_SCALE) : baseScale`.
   - Never mutate the user's stored `preference` (`standard`, `system`, `large`, etc.) when Care Mode toggles on/off, so disabling Care Mode restores the exact prior preference, while larger user preferences (`xxlarge` `1.5`, or `system` > `1.3`) remain honored.
   - Keep `step`, `cycle`, `canDecrease`, and `canIncrease` aligned with the `1.3` floor so clicking `A+` from `standard` while Care Mode is active advances directly to `xxlarge` (`1.5`) instead of a visually invisible step to `large` (`1.15`), and `A-` disables cleanly at the floor.
   - Propagate `effectiveScale` through `FontScaleRootSync` to `[data-web-shell-root]`, `[data-web-shell-portal-root]`, and ShadowRoot hosts, automatically triggering `TerminalSurface.syncFontScale()` (xterm `fontSize` + `fit()` + PTY resize).
2. **Close the two Wave 1 P3 follow-ups described above** (the e2e non-skippable assertion and the direct real `ManagedAgentWebShell` test).

## Scope Boundaries

- **Sync slice scope**: This design covers the Care Mode ↔ Font Scale synchronization; the companion typography/min-height rework of eight interactive card surfaces is documented in [web-shell-interactive-cards-typography.md](web-shell-interactive-cards-typography.md).
- **Strictly orthogonal to Slice 5 (S5)**: Does not modify `packages/web-shell/client/styles/secondary-typography.test.ts` or any S5 dialog/secondary-panel stylesheets.
- **No new i18n keys**: Avoids growing the `web-templates` transcript runtime budget.
- **Minimal shell wiring**: Single-line `careModeEnabled={props.careMode}` pass-through in `ManagedAgentWebShell.tsx` (so omitted props preserve outer `FontScaleProvider` pass-through reuse, while explicit host `careMode` overrides apply cleanly; `App.tsx` stays untouched because it has no `careMode` override prop and inherits stored Care Mode directly via `FontScaleProvider`).
- **Standard license headers** are added only to Care Mode files that are otherwise modified in this slice; header-only edits on untouched Care Mode files were dropped to keep the review diff focused.

## Proposed Solution & Design Decisions

### Care Mode Floor in `font-scale.ts` and `font-scale-context.ts`

- `CARE_MODE_MIN_FONT_SCALE = 1.3` is defined once in `client/care-mode/care-mode.ts` and imported by `font-scale.ts`, `font-scale-context.ts`, and `FontSizeQuickSwitcher.tsx`.
- `resolveFontScale(preference, { standalone, careMode })` computes the base scale from `preference` (reading `documentElement` root font size only when `standalone` is true and `preference === 'system'`) and applies `clampFontScale(Math.max(baseScale, CARE_MODE_MIN_FONT_SCALE))` when `careMode` is true.
- `stepFontScalePreference`, `canStepFontScale`, and `cycleFontScalePreference` accept an optional `minScale` parameter (defaulting to `FONT_SCALE_MIN = 1`). When `minScale > 1`, stepping/cycling operates on `effectiveScale = max(resolvedScale, floor)`:
  - `direction > 0`: finds the first preset strictly above `effectiveScale` (`standard`/`large`/`xlarge` at Care floor `1.3` step directly to `xxlarge` `1.5`).
  - `direction < 0`: finds the largest preset strictly below `effectiveScale` and `>= floor` (`xxlarge` steps to `xlarge`; at `1.3`, `canDecrease` is `false` and `step(-1)` is a no-op so the user's underlying `standard`/`large` preference is never clobbered).
  - `cycle`: wraps back to the first preset `>= floor` (`xlarge`) rather than `standard` when Care Mode is active, keeping the compact `Aa` button's tooltip and click behavior consistent.
- `FontScaleProvider` accepts `careModeEnabled?: boolean` and tracks both `standalone` and `careModeEnabled` in `FontScaleProviderParentContext`. A nested provider (such as `ManagedAgentWebShell` inside `ManagedStandaloneApp`) only passes through when `careModeEnabled` is omitted or matches the parent; when a child shell supplies an explicit host `careMode` prop override, it creates its own state layer so the controlled override always takes effect.
- `useSyncFontScaleToElements` fallback `useEffect` checks both `data-web-shell-font-scale` and `--web-shell-font-scale` so Care Mode toggles (which change `scale` without changing `preference`) always re-sync the DOM if layout effect ran before the parent ref attached.

### Wave 1 P3 Closures

- **`web-shell.care-mode.spec.ts`**: Expand the collapsed turn summary row before measuring `afterMetrics` and replace `if (afterMetrics.thinkingBtnHeight !== null)` with hard assertions (`not.toBeNull()` and `>= 43.5`). Assert root/portal `--web-shell-font-scale >= 1.29`, `--web-shell-text-base >= 18`, preserved `standard` preference (and `null` stored font-scale key), clean restoration to `1.0` / `14px` on teardown, scaled `DialogShell` `--web-shell-font-scale`, and scaled `DialogShell` description font size.
- **Real `ManagedAgentWebShell` direct test**: Add `packages/web-shell/client/typography/managed-shell-font-scale-system.test.tsx` rendering the real `ManagedAgentWebShell` inside `StandaloneContext.Provider` (`true` and `false`) with persisted `system` preference and optional `careMode={true}` override, verifying `[data-web-shell-root]` and `[data-web-shell-portal-root]` CSS variables directly.

## Risks & Mitigations

- **Double scaling in `care-mode.css`**: Because `care-mode.css` computes `--web-shell-care-font-scale: max(var(--web-shell-font-scale, 1), 1.3)` and `FontScaleProvider` writes `--web-shell-font-scale: 1.3` (or higher), both resolve to the same `1.3` (or `1.5` for `xxlarge`) without multiplicative stacking. Verified by both unit tests and Playwright real-browser computed style checks (`18.2px` at Care Mode solo, `21px` at `1.5x`).
- **Existing tests**: Care Mode component, managed sync, build artifact, font-scale, quick switcher, `ManagedStandaloneApp`, and terminal surface tests are re-verified against the updated floor.

## Validation Plan & Acceptance Criteria

1. `npm run build` and `npm run typecheck` pass cleanly across the workspace.
2. Targeted Vitest suites pass:
   - `client/typography/font-scale.test.ts`
   - `client/typography/font-scale-care-mode-sync.test.tsx`
   - `client/typography/managed-shell-font-scale-system.test.tsx`
   - `client/typography/FontSizeQuickSwitcher.test.tsx`
   - `client/typography/FontSizeSettingsControl.test.tsx`
   - `client/care-mode/*.test.{ts,tsx}`
   - `client/components/terminal/terminal-surface.test.ts`
   - `client/ManagedStandaloneApp.test.tsx`
3. Real Chromium Playwright verification against the production `vite preview` bundle (`web-shell.care-mode.spec.ts`, `web-shell.font-scale.spec.ts`, plus before/after screenshots saved under `/data/tmp/ws-a11y-s4-shots/`).
4. Prettier (`--experimental-cli --check`), ESLint/Oxlint, and diff-scoped TS/test file size checks pass cleanly.
