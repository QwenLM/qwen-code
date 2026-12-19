# Web Shell Remaining Dialogs Typography Scaling & Raw-px Font-Size Ratchet (Wave 2, Slice 5)

Languages: **English** | [简体中文](./web-shell-a11y-dialogs-ratchet.zh-CN.md)

- **Status**: Implemented (Wave 2, Slice 5 of Web Shell Senior-Friendly & Typography Readability Initiative)
- **Scope**: Typography scaling and 150% anti-clipping for 17 remaining high-frequency dialogs/secondary surfaces, plus a repository-wide upper-bound PostCSS ratchet guard blocking new raw-`px` `font-size` declarations across `packages/web-shell/client/**/*.css`.

## 1. Motivation & Problem Statement

Wave 1 (PRs `#20460`, `#20462`, `#20455`) established the `--web-shell-font-scale` / `--web-shell-text-*` token ladder, contrast upgrades, and Care Mode across core reading surfaces and the initial set of secondary CSS Modules. However, two structural gaps remain:

1. **Unscaled high-frequency dialogs and secondary surfaces**: 17 frequently used dialogs, popovers, task detail panels, channel managers, review panels, and ops cards still carry 305 hardcoded `px` `font-size` declarations, `10px–11.5px` micro-labels, fixed pixel `line-height`s, and fixed `height` boxes that clip text at `150%` (`xxlarge`) scale.
2. **No automated anti-regression guard**: Within days of Wave 1 landing, newly merged Web Shell pages introduced over a hundred additional hardcoded `px` `font-size` declarations. Manual catch-up sweeps cannot prevent drift.

## 2. Goals & Orthogonal Scope Boundaries

### In Scope (Slice 5)

1. Convert all 17 targeted CSS Modules (305 raw-`px` `font-size` declarations) to `--web-shell-text-*` / `--web-shell-font-scale` semantic scaling with a `>= 12px` text floor at `1.0x`, unitless `line-height`, and non-clipping `min-height` / `height: auto` boxes at `150%`.
2. Register all 17 modules in `packages/web-shell/client/styles/secondary-typography.test.ts` (`SCOPED_SECONDARY_STYLESHEETS`) with wave-2 anti-clipping contract assertions, and keep existing component CSS unit tests aligned.
3. Introduce a repository-wide PostCSS AST guard (`packages/web-shell/client/styles/raw-px-font-size-ratchet.test.ts`) backed by an upper-bound legacy allowlist (`packages/web-shell/client/styles/raw-px-font-size-ratchet.json`).

### Explicitly Out of Scope (Orthogonal to Slice 4)

- Do **not** modify `client/typography/*`, `client/care-mode/*`, `App.tsx`, `ManagedAgentWebShell.tsx`, `settings.ts`, `SettingsMessage.tsx`, `e2e/web-shell.care-mode.spec.ts`, `e2e/web-shell.font-scale.spec.ts`, or the 8 CSS Modules owned by parallel Slice 4 (`ToolApproval.module.css`, `AskUserQuestion.module.css`, `PlanExecutionView.module.css`, `WorkflowExecutionView.module.css`, `EventInboxPanel.module.css`, `SubSessionsOverview.module.css`, `SplitView.module.css`, `Editor.module.css`).
- Do **not** add or edit i18n copy (`0` byte growth to the `web-templates` document runtime bundle).

## 3. Targeted 17 Dialogs & Secondary Surfaces

All 17 stylesheets below are migrated to zero raw-`px` `font-size` declarations and added to `SCOPED_SECONDARY_STYLESHEETS`:

1. `packages/web-shell/client/components/dialogs/ScheduledTasksDialog.module.css`
2. `packages/web-shell/client/components/workflow/SessionWorkflowInspector.module.css`
3. `packages/web-shell/client/components/channels/ChannelEditorDialog.module.css`
4. `packages/web-shell/client/components/channels/ChannelsManagerPage.module.css`
5. `packages/web-shell/client/components/BranchPickerPopover.module.css`
6. `packages/web-shell/client/components/GitModePopover.module.css`
7. `packages/web-shell/client/components/dialogs/UsageDashboardTab.module.css`
8. `packages/web-shell/client/components/tasks/tasks-detail.module.css`
9. `packages/web-shell/client/components/dialogs/GitHubPrDetailView.module.css`
10. `packages/web-shell/client/components/dialogs/GitHubPrsDialog.module.css`
11. `packages/web-shell/client/components/dialogs/GoalsDialog.module.css`
12. `packages/web-shell/client/components/dialogs/GitDialog.module.css`
13. `packages/web-shell/client/components/dialogs/GitLogDialog.module.css`
14. `packages/web-shell/client/components/dialogs/worktree-cleanup/WorktreeCleanup.module.css`
15. `packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.module.css`
16. `packages/web-shell/client/components/workspace-agents/ThreadsPage.module.css`
17. `packages/web-shell/client/components/managed/ManagedLocalOpsCard.module.css`

### Scaling & Anti-Clipping Rules Applied

- **Semantic token mapping**:
  - `10px–12px` → `var(--web-shell-text-xs, calc(12px * var(--web-shell-font-scale, 1)))` (enforcing the `>= 12px` text floor at `1.0x`)
  - `13px` → `var(--web-shell-text-sm, calc(13px * var(--web-shell-font-scale, 1)))`
  - `14px` → `var(--web-shell-text-base, calc(14px * var(--web-shell-font-scale, 1)))`
  - `15px` → `var(--web-shell-text-md, calc(15px * var(--web-shell-font-scale, 1)))`
  - `16px` → `var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1)))`
  - Large display KPI numbers (`18px–44px` in `UsageDashboardTab` and `CodeReviewArtifactDetail`) → `clamp(<base>, calc(<base> * var(--web-shell-font-scale, 1)), <cap>)` so figures grow smoothly without blowing out card grids. `UsageDashboardTab .heroNumber` keeps its responsive `min(8vw, 44px)` preferred size at `1.0x` while scaling both preferred size and cap with `--web-shell-font-scale`.
  - Coarse-pointer iOS anti-zoom inputs (`BranchPickerPopover`, `GitModePopover`) → `max(16px, var(--web-shell-text-lg, calc(16px * var(--web-shell-font-scale, 1))))`, preserving the `>= 16px` touch floor at `1.0x` while still growing at `150%`.
- **Anti-clipping & overflow protection**:
  - Replace fixed clipping `height` values with `min-height` + `height: auto` (or scaled `min-width` / `min-height`) on pills, icon action buttons, toolbar controls, badges, and inputs (e.g., `.expandButton`, `.runtimeBadge`, `.chip`, `.filterInput`, `.toolbarButton`, `.linkedSessionBadge`, `.resetFiltersBtn`, `.iconAction`, `.platformMark`, `.stepIndex`, `.dependencyNumber`, `.activityAvatar`, `.fileStatusBadge`).
  - Convert pixel `line-height` declarations (`16px`, `18px`) to unitless ratios (`1.35`–`1.5`) so `150%` text never clips vertically.
  - Ensure dense flex/grid rows and card tracks allow wrapping or shrinkable tracks (`flex-wrap: wrap`, `minmax(min(100%, ...), 1fr)`, `auto` badge columns) to prevent horizontal overflow at `150%`.
- **Scope & affordance notes**:
  - The typography floor and anti-clipping guarantees apply to the 17 stylesheets listed above. Nested shared controls whose own stylesheets stay in the legacy ratchet (for example `GitHubPrsFilterBar` labels, usage chart axis labels, workspace pills/page titles, and shared `Button` `sm` Stop controls) remain covered by the legacy caps and are follow-up-slice scope.
  - In `BranchPickerPopover`, the `.actionHint` label truncates at `150%` with its designed single-line `nowrap` + ellipsis affordance rather than overflow clipping.

## 4. Repository-Wide Upper-Bound Ratchet Guard

### Architecture

- **Guard test**: `packages/web-shell/client/styles/raw-px-font-size-ratchet.test.ts`
- **Legacy allowlist data**: `packages/web-shell/client/styles/raw-px-font-size-ratchet.json` (kept as standalone JSON so the test file remains concise and well below the diff-scoped test size gate).
- **Post-merge guard catch**: the landed guard caught `.title` in `ChannelsHubPage.module.css` (added by a concurrent main merge); follow-up migrated it to `--web-shell-text-base` and removed the stale legacy allowance so the ratchet pins that migration on main.

### Detection Rules (PostCSS AST)

The guard recursively parses every `*.css` file under `packages/web-shell/client/` (skipping `node_modules` and dotfiles) via PostCSS and inspects every `font-size` and `font` declaration (case-insensitive property matching):

1. CSS-wide keywords (`inherit`, `initial`, `unset`, `revert`, `revert-layer`) and non-`px` relative lengths (such as `em`) are allowed.
2. Same-rule custom properties referenced by `font-size` / `font` (for example `--probe-size: 12px; font-size: var(--probe-size)`) are expanded before checking, including inside undefined `var()` fallbacks (`var(--missing-size, var(--probe-size))`); CSS function names are matched case-insensitively, so `VAR()` expands like `var()`, while only exact live scale names for the current file (the 8 `--web-shell-text-*` tokens, `--web-shell-font-scale`, and `--web-shell-care-font-scale` only in `care-mode/care-mode.css`) are kept verbatim; lookalike token names fall through to fallback expansion. Cross-rule or inherited custom properties are a documented static-analysis limitation.
3. Any declaration containing a `px` length literal (`/\b\d+(?:\.\d+)?(?:e[+-]?\d+)?px\b/i`) is considered scaled only if it references a live scaling token:
   - `--web-shell-text-(3xs|2xs|xs|sm|base|md|lg|code)` or `--web-shell-font-scale`, rejecting zero-equivalent multiplier bypasses such as `0px *`, `0 *`, `0% *`, `0e0 *`, `0e1 *`, `-0px *`, `-0% *`, and `-0.0px *` on either side of `*`, including parenthesized factors (`(0px) *`), non-adjacent zero factors in the same product (`var(...) * 1px * 0`), signed numbers and unary plus, constant zero results from arithmetic or CSS math functions (`(1 - 1)`, `(-1 + 1)`, `(+1 - 1)`, `(1 / 2 - 0.5)`, `(2 / 2 - 1)`, `min(0px, 1px)`, `min(0px, 1vw)`, `max(0px, 0px)`, `clamp(0px, 0px, 0px)`, `abs(0px)`, `mod(1px, 1px)`, `rem(1px, 1px)`, `round(0px, 1px)`, `sin(0deg)`, `cos(90deg)`, `cos(100grad)`, `tan(0deg)`, `asin(0)`, `acos(1)`, `atan(0)`, `atan2(0, 1)`, `pow(0, 2)`, `sqrt(0)`, `hypot(0px, 0px)`, `log(1)`, `sign(0)`, `(exp(0) - 1)`), and dynamic cancellation forms including algebraic identities, coefficients, and reordered sums (`(var(--web-shell-font-scale, 1) - var(--web-shell-font-scale, 1))`, `(var(--web-shell-font-scale, 1) * 1 - var(--web-shell-font-scale, 1))`, `(var(--web-shell-font-scale, 1) / 1 - var(--web-shell-font-scale, 1))`, `(var(--web-shell-font-scale, 1) + var(--web-shell-font-scale, 1) - 2 * var(--web-shell-font-scale, 1))`, `(var(--web-shell-font-scale, 1) / var(--web-shell-font-scale, 1) - 1)`, `(2 * var(--web-shell-font-scale, 1) / var(--web-shell-font-scale, 1) - 2)`, `(var(--web-shell-font-scale, 1) / 2 * 2 - var(--web-shell-font-scale, 1))`, `((var(--web-shell-font-scale, 1) + 1) * (var(--web-shell-font-scale, 1) + 1) - (1 + var(--web-shell-font-scale, 1)) * (1 + var(--web-shell-font-scale, 1)))`, `round/mod/rem(0px, calc(1px * var(--web-shell-font-scale, 1)))`, `max(0px, -1px * var(--web-shell-font-scale, 1))`).
   - A scale token in a division divisor (`calc(12px / var(--web-shell-font-scale, 1))`) does not count as scaling the size; `px` literals include exponent notation (`2e1px`); and for the `font` shorthand only the size component before `/` may supply the scaling token (a token only in the line-height slot does not authorize a fixed size).
   - `--web-shell-care-font-scale` is accepted **only** inside `care-mode/care-mode.css`.
4. Every remaining `px` `font-size` / `font` declaration counts as a raw-`px` violation.

### Upper-Bound Semantics & Merge-Order Safety

- **Unlisted files (including all migrated files and every future new CSS file)**: `allowedMax = 0`. Any raw-`px` declaration immediately fails CI with file, line number, selector, declaration value, and remediation hint.
- **Legacy allowlisted files (`raw-px-font-size-ratchet.json`, currently 95 files / 540 declarations)**: Enforces `actual <= allowedMax` (**upper-bound**, not strict equality).
  - Adding even one raw-`px` declaration to a legacy file fails CI (`actual > allowedMax`).
  - Reducing or zeroing out a legacy file (such as parallel Slice 4 migrating its 8 files to `0`) keeps the guard **100% green regardless of whether Slice 4 or Slice 5 merges first**.
  - Once a legacy file reaches `0`, its follow-up cleanup simply removes the entry from `raw-px-font-size-ratchet.json` (and ideally adds it to `SCOPED_SECONDARY_STYLESHEETS`).

### Explicit Exemptions & Health Checks

- **Infrastructure exemptions (`EXEMPT_ROOT_STYLESHEETS`)**:
  - `styles/preflight.css`: Root reset binding `--web-shell-text-base` and resetting descendants with `font: inherit`.
  - `styles/globals.css`: Token definitions (`--web-shell-text-*`) and the `@supports (-webkit-touch-callout: none)` iOS Safari `max(16px, var(--web-shell-text-base, 14px))` anti-zoom rule.
  - A dedicated test still scans both exempt files to verify they contain zero unscaled raw-`px` `font-size` rules.
- **Allowlist health checks**:
  - Every key in `raw-px-font-size-ratchet.json` must exist on disk, must not be in `EXEMPT_ROOT_STYLESHEETS`, must be a positive integer (`> 0`), and keys must stay sorted in deterministic code-point order.

## 5. Validation Plan & Acceptance Criteria

1. **Unit & contract tests**:
   - `secondary-typography.test.ts` passes with all 17 added stylesheets (`0` raw `px`, `>= 12px` floor at `1.0x`, strictly increasing at `1.5x`, anti-clipping assertions); viewport-relative (`vw`) lengths are evaluated at the narrowest supported mobile reference width of `320px` so they cannot hide sub-12px text on narrow viewports. The `--web-shell-text-*` base map is derived order-independently from `globals.css`, must cover all 8 declared tokens, and unknown `--web-shell-text-*` names fail closed instead of trusting a consumer fallback.
   - `raw-px-font-size-ratchet.test.ts` passes across all 170 client CSS files.
   - All existing CSS and component unit tests covering the 17 surfaces pass.
   - **Positive/negative mutation check**: Temporarily inserting `font-size: 11px` into a guarded stylesheet causes both guards to fail immediately; simulating Slice 4 dropping `ToolApproval.module.css` to `0` keeps the ratchet guard green; restoring files returns all tests to green.
2. **Build, typecheck, and static gates**:
   - `npm run build` and `npm run typecheck` succeed cleanly.
   - `prettier --experimental-cli --check`, `oxlint`, `eslint`, and diff-scoped TS/test file size checks pass on all changed files.
3. **Real-browser Playwright verification**:
   - Serve the built production bundle via `vite preview` (independent port, zero inotify watchers) and pass `web-shell.a11y-scale.spec.ts`.
   - Render 8 representative migrated dialogs/panels (`GitHubPrsDialog`, `GitHubPrDetailView`, `GitLogDialog`, `BranchPickerPopover`, `GoalsDialog`, `ScheduledTasksDialog`, `ChannelsManagerPage`, `ChannelEditorDialog`) at `1.0x` vs `1.5x` in real headless Chromium, verifying computed `fontSize` scaling, zero vertical clipping (`scrollHeight <= clientHeight + 2`), and zero horizontal page/dialog overflow, capturing side-by-side verification screenshots.
