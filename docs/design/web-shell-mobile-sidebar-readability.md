# Web Shell Mobile Sidebar Readability & iOS Defect Fixes

[English](web-shell-mobile-sidebar-readability.md) | [简体中文](web-shell-mobile-sidebar-readability.zh-CN.md)

**Status:** Implemented & Verified (2026-12-11)

## Problem Statement

Real-device and WebKit testing on iPhone 13 (`390px`) and iPhone SE (`320px`)
exposed eight concrete readability, alignment, and iOS touch defects in the Web
Shell mobile sidebar drawer:

1. **Title collapse, mid-character clipping, duplicate running indicators, and broken narrow detection.**
   Inside the `85vw` drawer (`331.5px` on iPhone 13, `272px` on iPhone SE) minus
   the `56px` navigation rail and `24px` column padding, each session row has
   only `250.5px` (iPhone 13) or `195px` (iPhone SE) of usable width. Multi-PR
   badges (`103–144px`), the right-side running spinner (`~32px`), and the `⋮`
   trigger (`36px`) squeeze titles down to `10.6px` (`"Fi"`) on iPhone 13 and
   `0px` with `45px` horizontal overflow on iPhone SE. `isNarrowSidebar` checked
   `containerWidth <= 280` against the whole viewport rather than the effective
   main column width, so `[data-narrow]` never activated on any iPhone.
   `.sessionText` also sets `text-overflow: clip` for desktop hover-marquee,
   leaving iOS without hover measurement to hard-clip characters in half.
   Running rows simultaneously render both the left pulsing dot and the right
   spinner.
2. **Accidental external GitHub navigation on PR badge taps.**
   `SessionPrBadge` renders an `<a href target="_blank">` in sidebar rows, so
   touch taps frequently navigate away from Web Shell to slow mobile GitHub
   instead of inspecting the daemon-backed PR decision card.
3. **Stuck `Home` rail tooltip covering the `"Qwen Code"` brand header.**
   The navigation rail `<nav onFocusCapture>` shows `navigationHint` without
   checking `mobileOpen`, `isTouchActions`, or `:focus-visible`, causing
   drawer-open focus on `Home` to pin a black tooltip over the brand mark and
   title.
4. **Multiselect checkbox overlapping the first title character.**
   Mobile `.sessionRow` rules override `.selectionRow`'s `padding-inline-start`
   to `16px` even though `.selectionCircle` occupies `4..22px`, causing `-6px`
   overlap onto the first character.
5. **10px vertical misalignment of `⋮` (`More actions`) buttons.**
   Desktop `.sessionMetaSlot:not(:has(.sessionLoading, ...))` adds
   `padding-inline-end: 10px` for absolute-positioned hover alignment. Under
   mobile static positioning this shifts plain idle rows' `⋮` button `10px`
   left relative to running/git rows.
6. **Desktop `SessionDetailsTooltip` popping into the 58px right backdrop slit.**
   `SidebarHoverSuppressionContext` did not include `mobileOpen` or
   `useActionSheet`, allowing external pointers or synthetic mouse events to
   open a tall, single-letter-wide desktop popover in the narrow backdrop gap.
7. **Duplicate `primaryItem` rendering in `SessionActionSheet` PR cards.**
   In `variant="sheet"`, `SessionDetailsTooltip` renders `primaryItem` inside an
   emphasis callout and immediately passes the unfiltered `described` object to
   `<PrAttentionDetailList />`, duplicating lines such as
   `"3 unresolved review threads"` and pushing primary actions down.
8. **Locked touch scrolling on nested dropdown submenus (`dropdown-menu-sub-content`) on iOS.**
   `App.tsx`'s drawer `preventScroll` and Escape allowlists only matched
   `[data-slot="dropdown-menu-content"]` and omitted
   `[data-slot="dropdown-menu-sub-content"]`, locking vertical scroll inside
   nested menus such as `Display options -> Workspace`.

## Goals & Scope Boundaries

### Goals

- Restore readable session titles with native `text-overflow: ellipsis` and zero
  horizontal overflow on `320px` and `390px` viewports while keeping desktop
  non-touch behavior and layout unchanged.
- Route mobile/touch sidebar PR badge taps to `SessionActionSheet` while keeping
  external links inside the sheet and on desktop.
- Eliminate the stuck `Home` tooltip, multiselect checkbox overlap, `10px` `⋮`
  misalignment, narrow-gap desktop tooltip popups, duplicate PR primary lines in
  the sheet, and iOS submenu scroll lock.
- Keep `packages/web-shell/client/components/sidebar/WebShellSidebar.tsx` and
  `packages/web-shell/client/App.tsx` at net `<= 0` line change to satisfy the
  TypeScript file-size ratchet (`scripts/tests/ts-file-size-ratchet.test.js`).

### Out of Scope (Orthogonal Work)

- Multi-workspace request deduplication, loading skeletons, converting
  `Display options` / `WorkspaceMenu` into bottom sheets, enlarging toolbar /
  `Show more` / tree-toggle hit targets, sticky headers, or hiding search footer
  shortcuts (owned by a separate parallel PR).
- Refactoring `SessionPrBadge` tooltip internal derivation beyond adding the
  optional activation callback and keeping edits minimal around in-flight PR
  `#19922`.

## Proposed Solution

### 1. Mobile/Touch Two-Line Row Layout, Ellipsis, Single Running Indicator, and Column-Width Narrow Detection

- Extract pure layout helpers into
  `packages/web-shell/client/components/sidebar/mobile-sidebar-layout.ts`:
  - `computeEffectiveSidebarColumnWidth()` mirrors the stylesheet's own drawer
    clamp `clamp(min(--web-shell-sidebar-min-width, 100%), container * 0.85,
--web-shell-sidebar-max-width)` — the `0.85` factor is the
    `@media (pointer: coarse)` override, which is where the sole `data-narrow`
    consumer lives. The caller passes the already-resolved custom properties
    (`SIDEBAR_MIN_WIDTH` plus the rail, and `getSidebarMaxWidth()`), so the
    helper introduces no second source of truth for the drawer bounds. It then
    subtracts `SIDEBAR_RAIL_WIDTH` (`56px`) when `railLayout` is active and the
    home column's inline padding (`12px` per side, `24px` total).
  - `isNarrowSidebar` activates whenever the effective column width is
    `<= 280px`: iPhone SE `320px` (drawer floored to `276px`, column `196px`) and
    iPhone 13 `390px` (drawer `331.5px`, column `251.5px`) qualify, while a
    `430px` phone lands at `285.5px` and stays wide, as do desktop columns.
  - Keep a distinct `isUltraNarrowHost` (`<= 280px` host container) flag for
    legacy `200–280px` embedded webview hosts that rely on `26px` compact action
    buttons (`data-ultra-narrow`), while preserving `36px × 36px` touch targets
    on `320px+` phone drawers.
- Extract row secondary-meta rendering into
  `packages/web-shell/client/components/sidebar/SessionRowMeta.tsx` (also
  reducing `WebShellSidebar.tsx` line count):
  - When `!useActionSheet` (desktop non-touch), keep the existing single-line
    DOM structure unchanged.
  - When `useActionSheet` (mobile drawer or coarse-pointer touch):
    - **Line 1** contains only the left status/tree indicators, `.sessionText`
      (`flex: 1 1 0%; min-width: 0`) with default `text-overflow: ellipsis` on
      `.sessionText` and `.sessionTextInner` (disabling marquee animation/mask
      in touch/drawer mode), and the right-aligned `.sessionMetaSlot` holding
      `⋮`.
    - **Line 2** (`.sessionSecondaryMeta`, rendered only when secondary metadata
      exists) spans `flex: 1 0 100%` aligned with the title's start edge and
      holds the PR badge, worktree badge (`session.worktree`), goal marker,
      scheduled task marker, attention pill, and continuation pill. Plain
      sessions without secondary metadata stay compact single-line rows.
    - **Single running indicator:** when the left `.sessionStatusSlot` already
      renders a running/active-work/background indicator (or `liveStarting`
      spinner), omit the duplicate right-side `.sessionLoading` spinner and
      carry the accessible `role="img" aria-label` on the left dot. Keep
      `.sessionLoading` only when the left dot is occupied by `completedUnread`.
    - Anchor `.sessionStatusSlot` and `.sessionTreeToggle` to Line 1's vertical
      center on two-line rows so indicators stay aligned with the title rather
      than floating between lines.

### 2. Mobile PR Badge Activation Opens `SessionActionSheet`

- Add an optional `onActivate?: (triggerEl: HTMLElement) => void` prop to
  `SessionPrBadge`.
- When `onActivate` is provided, render `<button type="button" aria-haspopup="dialog" data-web-shell-pr-badge="">`
  instead of `<a href target="_blank">`, preventing accidental navigation and
  iOS Safari link-preview hijacking. Clicking stops propagation and invokes
  `onActivate(event.currentTarget)`.
- In `WebShellSidebar.tsx`, pass `onActivate={openRowActionSheet}` when
  `useActionSheet && touchActionSheetAvailable`. Desktop/non-touch callers pass
  no `onActivate` and keep the external link behavior unchanged.

### 3. Disable Rail `navigationHint` in Mobile/Touch and Require `:focus-visible`

- Extract `shouldShowRailNavigationHint()` into `mobile-sidebar-layout.ts`.
- Suppress `navigationHint` completely when `mobileOpen || isTouchActions`
  (including clearing stale state in `useLayoutEffect` and gating `Popover`
  `open`).
- On desktop `onFocusCapture`, only show the hint when the button matches
  `:focus-visible` (guarded for environments without `:focus-visible` support).

### 4. Preserve Multiselect Row Padding on Mobile/Touch

- Exclude `:not(.selectionRow)` from mobile/touch `.sessionRow` start-padding
  overrides and explicitly keep `.sessionRow.selectionRow` at
  `padding-inline-start: 32px` (`.selectionCircle` ends at `22px`, leaving a
  `10px` gap with zero overlap). Also apply `text-overflow: ellipsis` to
  selection row titles in mobile/touch mode.

### 5. Align `⋮` (`More actions`) Across All Mobile/Touch Rows

- In `.sidebar.mobileOpen` and `@media (hover: none) and (pointer: coarse)`,
  explicitly zero `.sessionRow:not(.archivedRow) .sessionMetaSlot`
  `padding-inline-end: 0` (outranking the desktop `:not(:has(...))` rule), so
  every row's `⋮` button aligns to the exact same inline-end coordinate.

### 6. Suppress Desktop Hover Tooltips in Mobile/Touch Sidebars

- Include `Boolean(mobileOpen) || useActionSheet` in `sidebarHoverSuppressed`
  provided via `SidebarHoverSuppressionContext.Provider` in
  `WebShellSidebar.tsx`, suppressing `SessionDetailsTooltip`,
  `WorkspaceDetailsTooltip`, and `SessionPrBadge` hover popups in mobile
  drawers and touch mode.

### 7. Deduplicate `primaryItem` and Tighten `SessionActionSheet` PR Card

- In `SessionDetailsTooltip.tsx`, when `isSheet && primaryItem`, pass
  `{ ...described, items: described.items.filter((item) => item !== primaryItem) }`
  to `<PrAttentionDetailList />`. `PrAttentionDetailList` already omits empty
  containers when both `items` and `metaLines` are empty and renders only
  `metaLines` when no secondary items remain.
- Tighten `isSheet` details card padding/gap (`gap-1.5 px-2.5 py-2`) and sheet
  header bottom padding (`pb-1.5`) while preserving `>= 44px` touch button
  targets (`Refresh` and `Merged / closed PRs` toggle).

### 8. Allow Touch Scroll & Escape Protection for `dropdown-menu-sub-content`

- Extract shared mobile drawer overlay selector constants into
  `packages/web-shell/client/components/sidebar/sidebar-drawer-overlays.ts`
  (also reducing `App.tsx` line count) and include
  `[data-slot="dropdown-menu-sub-content"]` in the open-submenu Escape selector,
  Escape target allowlist, and `preventScroll` `touchmove` allowlist.
- Also include `[data-slot="dropdown-menu-sub-content"]` in
  `WebShellSidebar.tsx`'s nested-overlay pointer checks.

## Constraints & Risks

- **File-size ratchet:** `WebShellSidebar.tsx` (`12122 / 12124` ceiling) and
  `App.tsx` (`31377 / 31414` ceiling) must not grow; extracting
  `mobile-sidebar-layout.ts`, `SessionRowMeta.tsx`, `SelectableSessionRow.tsx`,
  and `sidebar-drawer-overlays.ts` keeps `App.tsx` at `+0` lines and reduces
  `WebShellSidebar.tsx` net line count (`-4` lines, `12118` vs `12122`).
- **Existing test contracts:** Mobile E2E tests previously asserted desktop-era
  behaviors (e.g., `a[data-web-shell-pr-badge]` in mobile rows, duplicate
  `primaryItem` inside `[data-web-shell-pr-attention-details]`, dual running
  indicators in mobile rows). These assertions must be updated to assert the new
  contract while keeping geometry, focus, and hit-test invariants strict.
- **Linux Playwright WebKit vs. real iOS Safari boundary:** Linux Playwright
  WebKit (`devices['iPhone 13']`) reports `maxTouchPoints: 0` and
  `CSS.supports('-webkit-touch-callout', 'none') === false`. Layout, ellipsis,
  touch-target geometry, action sheet behavior, and WebKit rendering are
  verified directly, while iOS-only `-webkit-touch-callout` / native momentum
  scroll specifics remain bounded by simulation limits and must be documented
  explicitly.

## Validation Plan & Acceptance Criteria

1. **Unit tests (Vitest):**
   - `mobile-sidebar-layout.test.ts`: effective column width calculation across
     `320px`, `390px`, `430px`, `260px`, `280px`, `1280px` with/without rail and
     `mobileOpen`; `shouldShowRailNavigationHint()` rules.
   - `SessionPrBadge.test.tsx`: `onActivate` renders `<button>`, stops
     propagation, passes trigger element, does not open external URL; omitted
     `onActivate` preserves `<a href>`.
   - `SessionDetailsTooltip.test.tsx`: `variant="sheet"` deduplicates
     `primaryItem` from `<PrAttentionDetailList />` with/without remaining
     signals and with/without `metaLines`; `variant="tooltip"` unchanged.
   - `WebShellSidebar.touch-actions.test.tsx` & `WebShellSidebar.css.test.ts`:
     narrow detection on `390px`/`320px` rail drawers, single running indicator,
     PR badge click opening `SessionActionSheet`, rail `navigationHint`
     suppressed in mobile/touch and non-`:focus-visible` focus, desktop
     `SessionDetailsTooltip` suppressed in mobile/touch, CSS rules for ellipsis,
     multiselect padding, and zeroed `.sessionMetaSlot` `padding-inline-end`.
   - `AppRuntimeAndPanels.test.tsx`: `[data-slot="dropdown-menu-sub-content"]`
     allows `touchmove` scrolling and preserves drawer on `Escape`.
2. **Mobile E2E & Dual-Engine Before/After Visual Evidence:**
   - Run Playwright on both `mobile-chromium` and Docker `mobile-webkit` at
     `390×844` (iPhone 13) and `320×568` (iPhone SE).
   - Verify: `0px` horizontal overflow on both viewports, readable titles with
     `text-overflow: ellipsis`, `maxMoreSpread <= 0.5px`, positive multiselect
     circle-to-title gap (`>= 8px`), no stuck `Home` tooltip, PR badge tap
     opening `SessionActionSheet`, and `primaryItem` appearing exactly once.
3. **Repository Gates:**
   - `npm run build`, `npm run typecheck`, ESLint, Prettier, affected Vitest
     suites, and `node scripts/tests/ts-file-size-ratchet.test.js` (via
     `npm run test:scripts:unit`).

## Verified Results (2026-12-11)

Measured on the same mock daemon corpus across host Chromium (`Pixel 7` mobile
emulation) and Docker WebKit (`qwen-pr19862-webkit:f6db90d`, `iPhone 13`
emulation):

| Metric                                                 | Before (Chromium / WebKit)     | After (Chromium / WebKit) |
| ------------------------------------------------------ | ------------------------------ | ------------------------- |
| iPhone 13 (`390px`) multi-PR running row title width   | `21.9px` / `10.6px`            | `192.5px` / `192.5px`     |
| iPhone SE (`320px`) multi-PR running row title width   | `0px` / `0px`                  | `137px` / `137px`         |
| iPhone SE (`320px`) multi-PR row horizontal overflow   | `34px` / `45px`                | `0px` / `0px`             |
| iPhone 13 (`390px`) `More actions` right-edge spread   | `10px` / `10px`                | `0px` / `0px`             |
| iPhone SE (`320px`) `More actions` right-edge spread   | `43.6px` / `54.9px`            | `0px` / `0px`             |
| `Home` tooltip stuck on focus in mobile drawer         | `"Home: Waiting for approval"` | `null`                    |
| Multiselect checkbox-to-title gap (`390px`)            | `-6px` (overlap)               | `+10px`                   |
| Sidebar PR badge element / tap opens ActionSheet       | `<a>` / `false`                | `<button>` / `true`       |
| ActionSheet PR card height / duplicate primary signals | `359px` / `1` duplicate        | `314px` / `0` duplicates  |

## Round 3 — Branch Glyph Parity Correction (2026-12-11)

An undirected parity pass over the original extraction found that the two-line
row branch (`SessionRowMeta`) dropped `.sessionGitIcon` entirely on touch
layouts, while the base rendered it on otherwise-quiet rows regardless of
pointer type. That was wider than the documented "narrow drawers hide trailing
git decoration" intent. The fallback is now shared with the desktop branch
(`loadingSpinner ?? branchIconNode`), so a plain session with only a branch
keeps its glyph on touch drawers too; running/attention/continuation rows still
yield to their own carriers, exactly as on desktop. A reproduction was captured
first (missing glyph on a plain `430px` touch row), then fixed, then re-killed
by reverting only that fallback (`mobile-branch-glyph-revert: KILLED`, source
restored byte-for-byte). The same round also pins badge-opened sheet focus: an
E2E assertion now checks that a sheet opened from a PR badge returns focus to
that badge on Escape, mirroring the More-trigger contract.

Verification at this head: 639 unit tests across 16 files
(including the new plain-branch glyph case), readability spec 3/3 on Chromium,
and `git status` clean after the single-file change.
