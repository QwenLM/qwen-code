# Web Shell Core Interactive Card Surfaces Typography & Anti-Clipping

[English](web-shell-interactive-cards-typography.md) | [简体中文](web-shell-interactive-cards-typography.zh-CN.md)

Status: Implemented & Locally Verified (2026-12-17)

## Problem Statement

The first wave of Web Shell senior-friendly accessibility slices introduced shared `--web-shell-font-scale` and semantic `--web-shell-text-*` tokens. However, eight high-frequency interactive CSS Modules still declared hardcoded pixel `font-size` values (including `9px`–`11px` micro-text), fixed pixel `line-height` values, or clipping fixed `height` values that did not respond to `--web-shell-font-scale`. At larger presets (`150%`) these surfaces clipped text and controls; at Care Mode (`130%`) they stayed visibly smaller than the surrounding shell.

This slice builds on the Care Mode ↔ Font Scale synchronization slice (`docs/design/web-shell-care-font-sync.md`), which makes Care Mode publish an effective `1.3` scale through `--web-shell-font-scale` and `--web-shell-text-base`.

## Goals

1. **Scale & anti-clipping coverage for 8 orthogonal core interactive CSS Modules**:
   - `packages/web-shell/client/components/messages/ToolApproval.module.css`
   - `packages/web-shell/client/components/messages/AskUserQuestion.module.css`
   - `packages/web-shell/client/components/messages/PlanExecutionView.module.css`
   - `packages/web-shell/client/components/messages/WorkflowExecutionView.module.css`
   - `packages/web-shell/client/components/event-inbox/EventInboxPanel.module.css`
   - `packages/web-shell/client/components/overview/SubSessionsOverview.module.css`
   - `packages/web-shell/client/components/SplitView.module.css`
   - `packages/web-shell/client/components/Editor.module.css`
2. **Add a dedicated PostCSS AST contract test** (`packages/web-shell/client/styles/interactive-cards-typography.test.ts`) asserting zero hardcoded `px` `font-size`, `>= 12px` floor at scale `1.0`, monotonic growth with `--web-shell-font-scale`, proportional line-heights, and non-clipping bounds across the eight modules.
3. **Extend the real-browser Care Mode tool-approval test** to assert that `ToolApproval` heading, panel, code block, and action buttons scale with the Care Mode floor (`>= 16.5px` panel/heading, `>= 15.5px` code, `>= 44px` buttons).

## Scope Boundaries

- **Card typography rework only**: Care Mode ↔ `FontScaleProvider` / xterm wiring lives in the companion sync slice ([web-shell-care-font-sync.md](web-shell-care-font-sync.md)).
- **Strictly orthogonal to Slice 5 (S5)**: Does not modify `packages/web-shell/client/styles/secondary-typography.test.ts` or any S5 dialog/secondary-panel stylesheets (`ScheduledTasksDialog`, `SessionWorkflowInspector`, `ChannelEditorDialog`, `ChannelsManagerPage`, `BranchPickerPopover`, `GitModePopover`, `UsageDashboardTab`, `tasks-detail`, `GitHubPrDetailView`, `GitHubPrsDialog`, `GoalsDialog`, `GitDialog`, `GitLogDialog`, `WorktreeCleanup`, `CodeReviewArtifactDetail`, `ThreadsPage`, `ManagedLocalOpsCard`).
- **No new i18n keys**: Avoids growing the `web-templates` transcript runtime budget.
- **No component logic changes**: Only CSS module typography/bounds, the contract test, the related e2e assertion, and this design doc.

## Proposed Solution & Design Decisions

Across all 8 CSS Modules:

- Map `font-size` declarations to semantic `--web-shell-text-*` tokens with scale-aware fallbacks:
  - `<= 12px` (including `9px`, `10px`, `11px`) → `var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1)))`
  - `13px` UI text → `var(--web-shell-text-sm, calc(13px * var(--web-shell-font-scale, 1)))`
  - `13px` monospace/code → `var(--web-shell-text-code, calc(13px * var(--web-shell-font-scale, 1)))`
  - `14px` → `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))`
  - `15px` → `var(--web-shell-text-md, calc(15px * var(--web-shell-font-scale, 1)))`
  - `16px` → `var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1)))`
- Convert fixed pixel `line-height` values (`14px`, `16px`, `18px`, `20px`, `22px`) to proportional unitless values (`1.25`–`1.55`).
- Convert fixed text-container heights that clip at 150% (`AskUserQuestion` `.collapseButton`/`.customInput`/`.button`/`.ignoreButton`/`.detailsButton`/`[data-shortcut]::after`, `EventInboxPanel` `.searchInput`/`.workspaceSelect`, `SplitView` `.maximizedTab`, `Editor` `.tagRemove`/`.imageRemove`, `ToolApproval` `button.option`) to `min-height` + `height: auto`.
- Update `WorkflowExecutionView` `.historyRunSelect` numeric columns from rigid pixel tracks (`68px 48px 44px 56px`) to `minmax(..., auto)` so scaled numerals never clip.

### Contract Test

`interactive-cards-typography.test.ts` parses the eight stylesheets with PostCSS and:

- Evaluates every `font-size` expression through a small CSS length evaluator at scale `1.0` and `1.5`, rejecting unscaled values, values resolving below `12px` at `1.0`, non-`px` results, or non-growing expressions, and rejects non-keyword `font` shorthands.
- Verifies targeted anti-clipping rules per module: proportional (non-`px`) line-heights on ToolApproval / AskUserQuestion / Editor selectors, `min-height` + `height: auto` on the fixed-height controls, scale-aware min-heights on EventInboxPanel / Editor controls, and `minmax(68px, auto)` on the WorkflowExecutionView ledger columns.

## Risks & Mitigations

- **Pre-existing CSS contract tests (`ToolApproval.css.test.ts`, `PlanExecutionView.css.test.ts`, `visual-capture-contracts.test.ts`, `rtl-code-direction.css.test.ts`)**: All structural declarations (`.option:disabled`, `.floating` scroll rules, `.dagCanvas` pitch & media queries, `direction: ltr`) are preserved verbatim and re-verified by Vitest.
- **Sibling-slice dependency**: The Care Mode tool-approval e2e typography assertion relies on the companion sync slice to publish `--web-shell-font-scale: 1.3`; the CSS itself still falls back to `var(--web-shell-font-scale, 1)` and works independently at any explicit font-scale preference.

## Validation Plan & Acceptance Criteria

1. `npm run build` and `npm run typecheck` pass cleanly across the workspace.
2. Targeted Vitest suites pass:
   - `client/styles/interactive-cards-typography.test.ts`
   - `client/components/messages/ToolApproval.css.test.ts`, `PlanExecutionView.css.test.ts`, `ToolApproval.test.tsx`
   - `client/components/Editor*`, `SplitView*`, `AskUserQuestion*`, `WorkflowExecutionView*`, `EventInboxPanel*`, `SubSessionsOverview*` style/contract suites
   - `visual-capture-contracts.test.ts`, `rtl-code-direction.css.test.ts`
3. Real Chromium Playwright verification against the production `vite preview` bundle for the Care Mode `ToolApproval` typography assertions in `web-shell.care-mode.spec.ts` (`rootFontScale >= 1.29`, heading `>= 16.5px`, code `>= 15.5px`, buttons `>= 44px`) and `100%` / Care Mode `130%` / `150%` captures of `ToolApproval` and `AskUserQuestion`; the remaining six surfaces are covered by the PostCSS contract test, component suites, and existing CSS contract suites, with before/after screenshots saved under `/data/tmp/ws-a11y-s4-shots/`.
4. Prettier (`--experimental-cli --check`), ESLint/Oxlint, and diff-scoped TS/test file size checks pass cleanly.
