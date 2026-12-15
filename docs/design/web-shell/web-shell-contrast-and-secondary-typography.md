# Web Shell Theme Contrast & Secondary Typography Accessibility

[English](web-shell-contrast-and-secondary-typography.md) | [简体中文](web-shell-contrast-and-secondary-typography.zh-CN.md)

Status: Proposed / Implementing (Slice 2 of Web Shell readability & senior-friendly improvements)
Date: 2026-12-14

## 1. Problem Statement

Older and low-vision readers using Web Shell hit two structural readability barriers even before adjusting font size:

1. **Sub-WCAG text contrast in Light and Dark themes**:
   - In `.themeLight`, `--muted-foreground` (`#a3a3a5`) yields only **2.52:1** on `#ffffff` and **2.27:1** on `--secondary` / `--muted` (`#f3f3f5`), making thinking summaries, timestamps, hints, dialog descriptions, and secondary metadata very hard to read.
   - In `.themeLight`, `--secondary-foreground` (`#747476`) yields **4.21:1** on `#f3f3f5` and **4.47:1** on `--sidebar-background` (`#fafafa`); `--agent-gray-500` (`#808598`) yields **3.67:1** on `#ffffff` and **3.31:1** on `#f3f3f5`; `--chat-editor-text-dimmed` (`#8b8d84`) yields **3.36:1** on `#ffffff` and **3.01:1** on `#f2f2f3`; `--warning-color` (`#9a6a00`) drops to **4.27:1** on `#f3f3f5`.
   - In `.themeDark`, `--chat-editor-text-dimmed` (`#666`) yields only **2.33:1** on `--chat-editor-bg-primary` (`#2f2f2f`) and **2.90:1** on `--chat-editor-bg-tertiary` (`#1e1e1e`); `--muted-foreground` (`#808598`) sits right on the 4.5:1 boundary on `#1e1e1e` (**4.55:1**) and drops to **3.65:1** on `#2f2f2f`.
   - `DialogShell.module.css` redeclares theme variables for portaled dialogs outside `.app`, carrying the same weak `--muted-foreground` values (`#a3a3a5` / `#808598`) and omitting `--secondary-foreground`.
2. **Sub-12px micro-text and vertical clipping under large font scaling**:
   - Secondary surfaces (tool cards, diffs, enhanced markdown tables, modal dialogs, chat context header, composer auxiliary bars, and right-hand artifact/status panels) contain numerous hardcoded `10px`, `11px`, and `11.5px` text declarations and fixed `height` (`20px`, `22px`, `24px`, `26px`, `28px`, `32px`, `38px`) or fixed pixel `line-height` (`14px`, `18px`, `22px`) rules.
   - When scaled up to `150%` (`--web-shell-font-scale: 1.5`), hardcoded sizes either fail to scale or vertically clip text inside fixed-height pills, rows, toolbars, and badges.

## 2. Goals & Scope Boundaries

### Goals

- Bring all core text/background token pairs in `.themeLight` and `.themeDark` (across both `App.module.css` and `DialogShell.module.css`) to **WCAG 2.1 AA (≥ 4.5:1)** while maintaining clear primary > secondary > muted visual hierarchy.
- Add an automated contrast guard test (`packages/web-shell/client/styles/theme-contrast.test.ts`) that parses the real CSS source files (supporting hex, `rgb()`/`rgba()`, `oklch()`, and `color-mix()`), simulates the production cascade, and fails CI if any core pair regresses below 4.5:1 or if `DialogShell.module.css` drifts from `App.module.css`.
- Eliminate `9px–11.5px` readable micro-text across the scoped secondary CSS modules by raising the floor to `12px` at default scale (`1.0`).
- Connect all scoped secondary surfaces to `--web-shell-font-scale` (and optional `--web-shell-text-*` tokens) with zero prerequisite dependency on Slice 1 (default scale = `1`), so Slice 1 and Slice 2 can merge in any order.
- Replace clipping-prone fixed pixel heights and fixed pixel line-heights with `min-height`, scale-aware heights, and unitless `line-height` (`1.35–1.5`) so `150%` scaling produces neither vertical text clipping nor page-level horizontal overflow.
- Verify real browser rendering at `150%` scale via automated Playwright layout assertions and unit CSS tests.

### Non-Goals & Orthogonal Boundaries

- Do not add user-facing settings, font-scale controls, or new i18n strings (owned by Slice 1).
- Do not modify files reserved for Slice 1 or Slice 3: `settings.ts`, `SettingsMessage.tsx`, `settings-search.ts`, `App.tsx`, `WebShellSidebar.tsx`, `WebShellSidebar.module.css`, `WorkspaceSection.module.css`, `ChatEditor.tsx`, `ChatEditor.module.css`, `Markdown.module.css`, `UserMessage.module.css`, `AssistantMessage.module.css`, `globals.css`, `terminal-surface.ts`.
- Do not alter layout rules in `App.module.css` outside theme color token values in `.themeDark` and `.themeLight`.

## 3. Proposed Solution

### 3.1 Theme Contrast Palette Updates

Updated color tokens in `packages/web-shell/client/App.module.css` and synchronized in `packages/web-shell/client/components/dialogs/DialogShell.module.css`:

#### Light Theme (`.themeLight`)

| Token                                   | Before    | After     | Key Contrast Pairs (Before -> After)                                                                                                                       |
| --------------------------------------- | --------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--secondary-foreground`                | `#747476` | `#484b52` | on `#ffffff`: 4.66 -> **8.74**; on `#f3f3f5`: 4.21 (FAIL) -> **7.88**; on `#fafafa`: 4.47 (FAIL) -> **8.37**                                               |
| `--muted-foreground`                    | `#a3a3a5` | `#595b63` | on `#ffffff`: 2.52 (FAIL) -> **6.77**; on `#f3f3f5`: 2.27 (FAIL) -> **6.11**; on `#fafafa`: 2.41 (FAIL) -> **6.49**; on `#f3f4f6`: 2.29 (FAIL) -> **6.15** |
| `--agent-gray-500`                      | `#808598` | `#595b63` | on `#ffffff`: 3.67 (FAIL) -> **6.77**; on `#f3f3f5`: 3.31 (FAIL) -> **6.11**                                                                               |
| `--warning-color` / `--git-mode-branch` | `#9a6a00` | `#8a5a00` | on `#ffffff`: 4.73 -> **5.93**; on `#f3f3f5`: 4.27 (FAIL) -> **5.35**; on `--warning-bg` over `#ffffff`: 4.22 (FAIL) -> **5.16**                           |
| `--chat-editor-text-secondary`          | `#5f6259` | `#4c4f47` | on `#ffffff`: 6.22 -> **8.34**; on `#f2f2f3`: 5.56 -> **7.46**                                                                                             |
| `--chat-editor-text-dimmed`             | `#8b8d84` | `#5d6058` | on `#ffffff`: 3.36 (FAIL) -> **6.40**; on `#f2f2f3`: 3.01 (FAIL) -> **5.72**                                                                               |

Light visual hierarchy preserved: `--foreground` (`#0a0a0b`, 19.79:1) > `--secondary-foreground` (`#484b52`, 8.74:1) > `--muted-foreground` (`#595b63`, 6.77:1).

#### Dark Theme (`.themeDark`)

| Token                          | Before    | After     | Key Contrast Pairs (Before -> After)                                                                                                                                  |
| ------------------------------ | --------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--secondary-foreground`       | `#a3a3a5` | `#bcc0ca` | on `#0d0d0d`: 7.72 -> **10.67**; on `#161616`: 7.19 -> **9.94**; on `#1e1e1e`: 6.62 -> **9.15**                                                                       |
| `--muted-foreground`           | `#808598` | `#99a0b4` | on `#0d0d0d`: 5.30 -> **7.44**; on `#161616`: 4.93 -> **6.93**; on `#1a1a1a`: 4.75 -> **6.66**; on `#1e1e1e`: 4.55 -> **6.38**; on `#2f2f2f`: 3.65 (FAIL) -> **5.13** |
| `--agent-gray-500`             | `#808598` | `#99a0b4` | on `#1e1e1e`: 4.55 -> **6.38**; on `#2f2f2f`: 3.65 (FAIL) -> **5.13**                                                                                                 |
| `--chat-editor-text-secondary` | `#a0a0a0` | `#bcc0ca` | on `#2f2f2f`: 5.12 -> **7.35**                                                                                                                                        |
| `--chat-editor-text-dimmed`    | `#666`    | `#a1a6b4` | on `#2f2f2f`: 2.33 (FAIL) -> **5.50**; on `#1e1e1e`: 2.90 (FAIL) -> **6.85**                                                                                          |

Dark visual hierarchy preserved: `--foreground` (`#fafafa`, 15.97:1 on `#1e1e1e`) > `--secondary-foreground` (`#bcc0ca`, 9.15:1) > `--muted-foreground` (`#99a0b4`, 6.38:1); editor on `#2f2f2f`: primary (`#e4e4e4`, 10.53:1) > secondary (`#bcc0ca`, 7.35:1) > dimmed (`#a1a6b4`, 5.50:1).

`DialogShell.module.css` mirrors `--muted-foreground`, `--secondary-foreground`, and `--warning-color` in both `.themeDark` and `.themeLight` so portaled modals retain identical contrast.

### 3.2 Zero-Prerequisite Font Scaling Expressions

Scoped secondary modules replace static pixel font sizes with self-contained CSS expressions that honor Slice 1's scale tokens when present and default cleanly to `1` otherwise:

- Micro / caption / badge floor (replaces `10px`, `11px`, `11.5px`, `12px`):
  `var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1)))`
- Compact chip label (`12.5px`):
  `var(--web-shell-text-xs, calc(12.5px * var(--web-shell-font-scale, 1)))`
- Secondary body / tool lines (`13px`):
  `var(--web-shell-text-sm, calc(13px * var(--web-shell-font-scale, 1)))`
- Base body / headers (`14px`):
  `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))`
- Emphasis metric (`15px`):
  `var(--web-shell-text-md, calc(15px * var(--web-shell-font-scale, 1)))`
- Dialog titles (`16px`):
  `var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1)))`
- Large KPI hero counters (`TokenUsagePanel.module.css`):
  clamped scaling (`clamp(18px, calc(18px * var(--web-shell-font-scale, 1)), 26px)` and `clamp(30px, calc(30px * var(--web-shell-font-scale, 1)), 42px)`) so large metrics scale comfortably without overflowing narrow docked panels.

Pure decorative icon glyphs (e.g., `ParallelAgentsGroup.module.css` active status dot `●` with `role="img"`) are exempt from the `12px` text floor but still scale proportionally with `--web-shell-font-scale` alongside their status slot (`calc(8px * var(--web-shell-font-scale, 1))` inside a scaled `14px` box).

### 3.3 Anti-Clipping & Scoped Module Inventory

Target modules updated:

- **Tools & Diffs**: `ToolChrome.module.css`, `DiffView.module.css`, `SubAgentPanel.module.css`, `ParallelAgentsGroup.module.css`
- **Enhanced Table**: `EnhancedMarkdownTable.module.css`
- **Dialogs & Primitives**: `DialogPrimitives.module.css`, `DialogShell.module.css`, `ModelDialog.module.css`, `HelpDialog.module.css`, `DaemonStatusDialog.module.css`, `ApprovalModeDialog.module.css`, `RewindDialog.module.css`
- **Context Header & Composer Aux Bars**: `ChatContextHeader.module.css`, `ComposerUsageStats.module.css`, `ComposerTaskChips.module.css`, `MessageTimestamp.module.css`, `TurnCollapseRow.module.css` (`ComposerStatusStack.module.css` is a pure layout wrapper with no fixed height or text sizing and requires no changes; the orphaned, unreferenced `Editor.module.css`, `LegacyTool.module.css`, and `ToolStatus.module.css` stylesheets are intentionally left untouched, while the live composer attachment chip in the Slice 1–owned `ChatEditor.module.css` remains out of this slice's boundary)
- **Right-Hand Panels & Artifacts**: `ArtifactPanel.module.css`, `ArtifactsListPanel.module.css`, `ContextUsagePanel.module.css`, `TokenUsagePanel.module.css`, `TokenUsageTrend.module.css`, `ChangeOverviewPanel.module.css`, `EnvironmentPanel.module.css`, `TodoPanel.module.css`, `SessionOverviewPanel.module.css`

Key anti-clipping changes:

- `DiffView.module.css`: `.line` replaces hardcoded `line-height: 18px` with `line-height: 1.5; min-height: calc(18px * var(--web-shell-font-scale, 1))`; `.lineNo` and `.marker` scale widths with `--web-shell-font-scale`.
- `EnhancedMarkdownTable.module.css`: `--toolbar-height`, `.headerCell`/`.fillerHeaderCell`, and `--table-row-height` scale with `--web-shell-font-scale`; `.toolbar`, `.selectionCopyButton`, `.toolbarControl`, and the merged filter pill/search controls (`.activeFiltersClearButton`, `.tableSearchField`, `.tableSearchInput`) adopt scaled tokens and scale-aware heights; narrow `@container table-scroller (max-width: 320px) .detailItem` scales its label column width too.
- `DialogShell.module.css`: scales dialog base text, `[data-slot='dialog-title']` (`line-height: 1.35`, overriding `leading-none`), and `[data-slot='dialog-description']` (`line-height: 1.45`) without touching `.viewportPanel` keyboard-inset contracts.
- `DialogPrimitives.module.css`: `.tools-status-badge` replaces fixed `line-height: 18px` with `line-height: 1.5`.
- `ChatContextHeader.module.css`: `.parentBreadcrumb`, `.parentBreadcrumbReadOnly`, `.stackEntry`, `.artifactAction`, and `.scheduledAction` switch from fixed `height: 22px/26px/30px` to `min-height` + `height: auto` + `line-height: 1.35` (preserving compact 30x30 icon-only breadcrumb on mobile `<= 640px` and coarse-pointer `44px` / `32px` touch targets).
- `ComposerUsageStats.module.css`: `.reading` replaces `line-height: 18px` with `line-height: 1.5`.
- `ComposerTaskChips.module.css`: `.chip` replaces fixed `height: 26px; line-height: 1` with `min-height: 26px; height: auto; padding-block: 3px; line-height: 1.35`; its narrow `@container (max-width: 480px)` override also adopts the scaled `xs` token.
- `TurnCollapseRow.module.css`: preserves the `origin/main` narrow-viewport wrapping classes while scaling every rule's font size (`12px`/`12.5px`/`13px`/`14px`) and keeping unitless line heights.
- `ArtifactPanel.module.css`: `.fileIcon` (`height: 20px; font-size: 10px`), `.treeRow` (`height: 32px`), and `.sideTaskListTime` (`line-height: 18px`) switch to `min-height`, `height: auto`, and unitless `line-height`.
- `EnvironmentPanel.module.css`: `.agentTag` (`font-size: 10px; line-height: 14px`) switches to `12px` floor and `line-height: 1.35`.
- `TokenUsagePanel.module.css`: `.rowHead` share column switches from fixed `48px` to `minmax(48px, auto)`; hero counters use clamped scale expressions.
- `TokenUsageTrend.module.css`: converts `11px`/`11.5px`/`12px` metric toggles, tooltips, legend, and note text to the scaled `xs` token and joins the automated guard.
- `SessionOverviewPanel.module.css`: `.progressPill` switches from static `11px` to the scaled `xs` token.
- `DaemonStatusDialog.module.css`: `.infoHintButton` scales `min-width`/`min-height` with `--web-shell-font-scale` while keeping coarse-pointer `28px` floor.
- `ParallelAgentsGroup.module.css`: `.rowStatus` scales its `14px` slot and every status glyph with `--web-shell-font-scale` (including the active `8px` dot), keeping larger `✓` / `×` glyphs from overflowing the slot at `150%`.

## 4. Design Decisions & Rationale

- **Self-contained fallback expressions (`var(--web-shell-text-*, calc(... * var(--web-shell-font-scale, 1)))`)**: Enables full merge-order independence from Slice 1. Before Slice 1 lands, `--web-shell-font-scale` resolves to `1` and only the `≥ 12px` floor and contrast improvements take effect; once Slice 1 sets `--web-shell-font-scale` (and optional `--web-shell-text-*` tokens) on `[data-web-shell-root]`, every secondary surface—including portaled dialogs via `App.tsx`'s existing `MutationObserver` variable sync—scales automatically.
- **Unlayered CSS Module overrides for `DialogShell` typography**: Tailwind v4 utilities (`text-sm`, `text-base`, `leading-none`, `text-xs`) sit inside `@layer utilities`; placing scaled typography rules in `DialogShell.module.css` cleanly overrides them without touching shared UI primitives or `DialogShell.tsx`.
- **Direct CSS parsing in `theme-contrast.test.ts`**: Parsing the actual stylesheets with PostCSS rather than duplicating hex literals in test fixtures guarantees the guard catches real palette regressions and `App.module.css` ↔ `DialogShell.module.css` drift.

## 5. Constraints & Risks

- **Existing CSS source contract tests**: `EnhancedMarkdownTable.css.test.ts` previously pinned literal `38px` and `14px`; updating those assertions to verify the scaled `calc(38px * var(--web-shell-font-scale, 1))` / `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))` expressions keeps the baseline contract intact while covering scale responsiveness. All other CSS contract tests (`App.css.test.ts`, `DiffView.css.test.ts`, `ChatContextHeader.test.tsx`, `DialogShell.test.tsx`, `DaemonStatusDialog.metrics-sync.test.tsx`, `EnvironmentPanel.css.test.ts`, `visual-capture-contracts.test.ts`) remain strictly satisfied.
- **Visual density shift**: Raising `10px`/`11px` tags to `12px` adds 1–2px to compact badges at scale `1.0`. All pills and containers use flex/grid sizing and ellipsis truncation so horizontal bounds remain preserved.
- **Out of scope**: `globals.css` base oklch variables (untouched due to orthogonal slice boundary; in light mode `.themeLight` overrides `globals.css` at equal `(0,1,0)` specificity, while in dark mode `[data-web-shell-shadcn].dark` `(0,2,0)` retains `oklch(0.708 0 0)` ≥ 5.65:1 for shared shadcn tokens and `.themeDark` supplies `--chat-editor-text-dimmed`, `--chat-editor-text-secondary`, and `--agent-gray-500` as well as non-shadcn dark hosts) and Slice 1/3 primary surfaces (`Markdown.module.css`, `ChatEditor.module.css`, `WebShellSidebar.module.css`).

## 6. Validation Plan & Acceptance Criteria

1. **Automated WCAG Contrast Guard (`packages/web-shell/client/styles/theme-contrast.test.ts`)**:
   - Parses `globals.css`, `App.module.css`, and `DialogShell.module.css` directly.
   - Verifies hex, `rgb()`/`rgba()` alpha compositing, `oklch()`, and `color-mix(in srgb, ...)` resolution.
   - Asserts all core foreground/background combinations in `.themeLight`, `.themeDark`, and the production `[data-web-shell-shadcn].dark` cascade achieve WCAG 2.1 AA **≥ 4.5:1** (including `--muted-foreground`, `--secondary-foreground`, `--agent-gray-500`, `--warning-color`, `--error-color`, `--success-color`, `--chat-editor-text-secondary`, `--chat-editor-text-dimmed` on primary, secondary, sidebar, table-header, editor, and tinted status backgrounds).
   - Asserts `DialogShell.module.css` stays in parity with `App.module.css` for shared tokens.
2. **Secondary Typography Floor & Scaling Contract Test (`packages/web-shell/client/styles/secondary-typography.test.ts`)**:
   - Parses all scoped secondary CSS modules with PostCSS and asserts every `font-size` declaration references `--web-shell-font-scale`, evaluates to an effective `px` size `>= 12px` at scale `1`, and strictly increases at scale `1.5` (supporting `var()` fallbacks, `calc()`, `clamp()`, `min()`, and `max()`, and failing closed on unrecognized arithmetic, units, or flat/inverted scale expressions), and exempts only documented decorative icon selectors from the floor while still requiring their scaling.
   - Rejects non-keyword `font` shorthands in scoped modules so the size cannot bypass the `font-size` guard.
   - Scans production CSS for `--web-shell-text-*` definitions and keeps them undefined or scale-aware with `--web-shell-font-scale`.
   - Asserts target rules avoid fixed clipping `height` / pixel `line-height` regressions and pins the anti-clipping declarations.
3. **Real Browser 150% Anti-Clipping E2E Test (`packages/web-shell/client/e2e/web-shell.a11y-scale.spec.ts`)**:
   - Tagged `@smoke` so it runs in CI's web-shell smoke suite, not only local runs.
   - Runs in real Headless Chromium via Playwright with `--web-shell-font-scale: 1.5` set on `[data-web-shell-root]` (verified propagated to `[data-web-shell-portal-root]`).
   - Renders context header title, expanded edit tool steps, right-hand Changes diff panel (`ArtifactPanel` `.fileIcon` badge + CodeMirror diff), enhanced markdown table + toolbar buttons, and portaled `/help` modal dialog (`DialogShell` + `HelpDialog`).
   - Asserts computed font sizes scale to ~1.5x, no tested text container or button suffers vertical clipping (`scrollHeight <= clientHeight + 2`), and no page-level horizontal overflow (`document.documentElement.scrollWidth <= window.innerWidth + 1`).
4. **Before/After Real Browser Screenshots**:
   - Light and dark theme contrast before vs. after showing workspace metadata, tool steps, table toolbar, composer placeholder, and `/help` dialog clarity.
   - 150% scale rendering across context header, tool step, enhanced table, right-hand Changes diff panel, and `/help` dialog showing zero vertical clipping and zero horizontal overflow.
5. **Project Gates**:
   - `npm run build`, `npm run typecheck`, targeted `vitest` suites, `scripts/tests/ts-file-size-ratchet.test.js`, and `eslint` / `oxlint` on modified files all pass.
