# Web Shell Mobile Sidebar Readability & iOS Defect Fixes

[English](web-shell-mobile-sidebar-readability.md) | [简体中文](web-shell-mobile-sidebar-readability.zh-CN.md)

**Status:** Implemented & Verified (2026-12-12)

## Problem Statement

Real-device and WebKit testing on iPhone 13 (`390px`) and iPhone SE (`320px`)
exposed eight concrete readability, alignment, and iOS touch defects in the Web
Shell mobile sidebar drawer:

1. **Title collapse, mid-character clipping, duplicate running indicators, and broken narrow detection.**
   Inside the `85vw` drawer (`331.5px` on iPhone 13; iPhone SE's `272px` is
   raised to the `276px` floor) minus the `56px` navigation rail and `24px`
   column padding, each session row has only `251.5px` (iPhone 13) or `196px`
   (iPhone SE) of usable width. Multi-PR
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
5. **10px inline-end misalignment of `⋮` (`More actions`) buttons.**
   Desktop `.sessionMetaSlot:not(:has(.sessionLoading, ...))` adds
   `padding-inline-end: 10px` for absolute-positioned hover alignment. Under
   mobile static positioning this shifts plain idle rows' `⋮` button `10px`
   toward the start edge relative to running/git rows, so the buttons' right
   edges no longer line up in a column.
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
- **Archived-session rows keep the external PR anchor.** The archived list
  renders its own inline export / restore / delete controls and has no
  `SessionActionSheet` model — the sheet's items are built for active, recent
  and standalone sessions only. Wiring an archived sheet would mean a new item
  branch on a surface outside these eight defects, so a badge tap there still
  opens GitHub. Only the active session rows route taps into the sheet.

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
    subtracts `SIDEBAR_RAIL_WIDTH` (`56px`) when `railLayout` is active, and the
    column's inline padding (`12px` per side, `24px` total) in **both** layouts:
    `.sidebar` itself carries it in the plain layout, and `.railLayout` zeroes
    the aside's padding and moves it onto `.homeColumn`.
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
- The button branch keeps the anchor's "open in a new tab" gestures: a
  middle-click (`auxclick` with `button === 1`) and any modified click
  (Cmd/Ctrl/Shift/Alt) open the PR through the desktop shell opener, falling back
  to `window.open(url, '_blank', 'noopener,noreferrer')` outside the packaged
  shell. A plain click opens the sheet.
- In `WebShellSidebar.tsx`, pass `onActivate={openRowActionSheet}` only when
  `useActionSheet && touchActionSheetAvailable && sessionActionItems.has('details')`.
  The sheet renders its PR card under `showDetails`, so a host that narrows
  `sessionActions.items` to e.g. `['pin', 'archive']` must keep the external
  anchor rather than get a button that opens a sheet with no way to reach the PR.
  Desktop/non-touch callers pass no `onActivate` and keep the link unchanged.

### 3. Disable Rail `navigationHint` in Mobile/Touch and Require `:focus-visible`

- Extract `shouldShowRailNavigationHint()` into `mobile-sidebar-layout.ts` as the
  single owner of the decision. Pointer capability is deliberately **not** an
  input: a coarse-pointer host with a docked rail still has mouse and keyboard
  users, and `pointerType !== 'touch'` plus `:focus-visible` already separate
  them from taps. Only an open drawer suppresses the hint outright.
- `railHintDisabled` is therefore `Boolean(mobileOpen)`, used for clearing stale
  state and gating the `Popover` surface; the event handlers delegate to the
  helper instead of repeating the predicate — including the pointer-kind check,
  so a pen hover is decided by the helper's `pointerType !== 'touch'` arm rather
  than filtered out by the caller.
- On `onFocusCapture`, only show the hint when the button matches
  `:focus-visible` (guarded for environments without `:focus-visible` support).
  **Measured boundary:** on a real daemon the rail label does not surface on
  keyboard focus in **Chromium**, on either pointer type. **WebKit does render
  it** (`keyboardTooltip: 1` in the latest real-daemon run), so the gap is
  engine-specific, not universal; an earlier run recorded 0 on WebKit too, so
  neither direction is stable enough to claim as a guarantee. A three-arm probe on a real daemon
  (coarse keyboard, coarse pointer, fine-pointer desktop keyboard) showed the
  predicate deciding `true` with `:focus-visible` matching at event time, while
  no popover renders — a pre-existing limitation independent of this change.
  What this change demonstrably restores is the **pointer** path on a coarse
  docked host: hovering a rail button with a mouse shows its label again, on
  both Chromium and WebKit. The predicate itself is witnessed by unit tests;
  the keyboard rendering gap is recorded, not claimed as fixed.

### 4. Preserve Multiselect Row Padding on Mobile/Touch

- Exclude `:not(.selectionRow)` from mobile/touch `.sessionRow` start-padding
  overrides and explicitly keep `.sessionRow.selectionRow` at
  `padding-inline-start: 32px` (`.selectionCircle` ends at `22px`, leaving a
  `10px` gap with zero overlap). Also apply `text-overflow: ellipsis` to
  selection row titles in mobile/touch mode.

### 5. Align `⋮` (`More actions`) Across All Mobile/Touch Rows

- Explicitly zero `.sessionRow:not(.archivedRow) .sessionMetaSlot`
  `padding-inline-end: 0` (outranking the desktop `:not(:has(...))` rule), so
  every row's `⋮` button aligns to the exact same inline-end coordinate.
- The touch layout constants live in **one** root-level rule set keyed on
  `.sidebar[data-action-sheet]`, an attribute the component sets from
  `useActionSheet` — which is exactly `mobileOpen || (pointer: coarse)`. Previously
  the same declarations were duplicated between a `@media (pointer: coarse)`
  block and a `.sidebar.mobileOpen` block, where the later copy won by
  specificity and edits to the coarse copy were dead on the devices that block
  exists for. The coarse media block now keeps only what is genuinely
  coarse-specific (the `0.85` drawer clamp, the in-flow action overlay, the
  `data-narrow` glyph hide and tree indent, and the workspace/group header
  controls).

### 6. Suppress Desktop Hover Tooltips in Mobile/Touch Sidebars

- Include `Boolean(mobileOpen)` in `sidebarHoverSuppressed` provided via
  `SidebarHoverSuppressionContext.Provider` in `WebShellSidebar.tsx`, alongside
  the actually-open competing layers (session menu, group menu, action sheet).
  This suppresses `SessionDetailsTooltip`, `WorkspaceDetailsTooltip`, and
  `SessionPrBadge` hover popups while the drawer covers the screen.
- Pointer capability alone must **not** suppress them: on an iPad with a
  trackpad or a Surface in tablet mode the primary pointer is coarse for the
  whole session, and `WorkspaceDetailsTooltip` has no action-sheet equivalent, so
  keying suppression on `useActionSheet` would make its popover-only content
  unreachable for mouse and keyboard users. Each tooltip already early-returns
  on `pointerType === 'touch'`, which is the per-input-modality gate.
- `WorkspaceDetailsTooltip` suppresses **hover only**. Its popover carries
  actions with no action-sheet equivalent (open folder, terminal, the sessions
  breakdown), and an open drawer is a layout state a desktop keyboard user also
  reaches by narrowing the window, so its focus path opens regardless of the
  flag and a focus-opened popover is not torn down by it.
- The row-hover hide rules for `.sessionAttention` / `.sessionContinuation` are
  scoped to `.sessionMetaSlot` descendants. On two-line rows those pills live in
  the `.sessionSecondaryMeta` sibling, where the drawer's `opacity: 1` protection
  cannot reach them; an unscoped descendant hide would erase the only
  "needs continuation" / "approval needed" cue on a fine-pointer viewport with
  the drawer open.

### 7. Deduplicate `primaryItem` and Tighten `SessionActionSheet` PR Card

- In `SessionDetailsTooltip.tsx`, when `isSheet && primaryItem`, pass
  `{ ...described, items: described.items.filter((item) => item.kind !== primaryItem.kind),
ariaLabels: described.ariaLabels.filter((label) => label !== primaryItem.label) }`
  to `<PrAttentionDetailList />`, and build the PR link's sr-only suffix from the
  same filtered object. Filtering only the visible items would leave the
  promoted signal re-announced in the adjacent link, so a screen-reader user
  would still hear it twice. `PrAttentionDetailList` already omits empty
  containers when both `items` and `metaLines` are empty and renders only
  `metaLines` when no secondary items remain. The popover variant passes
  `described` through unchanged, so desktop output is identical.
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
- The Escape guard's open-overlay lookup also queries the shadow root of
  `[data-web-shell-shadow-host="portals"]`. Under `shadowDom: { portals: true }`
  the overlays mount inside that shadow root while the sidebar stays in the light
  DOM, so neither `document.querySelector` nor the `sidebarRoot instanceof
ShadowRoot` fallback can see them. Default embeddings have no such host and are
  already covered by the document query.

## Constraints & Risks

- **File-size ratchet:** measured against `origin/main` at this head,
  `WebShellSidebar.tsx` is `12118` lines against a `12124` ceiling (net `0` vs
  main's `12118`, so `6` lines of headroom) and `App.tsx` is `31196` against a
  `31354` ceiling (net `-42` vs main's `31238`). Extracting
  `mobile-sidebar-layout.ts`, `SessionRowMeta.tsx`, `SelectableSessionRow.tsx`,
  and `sidebar-drawer-overlays.ts` is what pays for the added behavior without
  growing either file.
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
   - `SessionPrBadge.activation.test.tsx`: `onActivate` renders `<button>`, stops
     propagation, passes trigger element, does not open external URL; omitted
     `onActivate` preserves `<a href>` and does reach the shell opener. Middle-click
     and each modified click open the PR in a new tab (shell opener, then the
     `window.open` fallback); a plain click opens the sheet.
   - `SessionDetailsTooltip.sheet-dedup.test.tsx`: `variant="sheet"` deduplicates
     `primaryItem` from `<PrAttentionDetailList />` and from the PR link's sr-only
     suffix, with/without remaining signals and with/without `metaLines`;
     `variant="popover"` keeps every signal in both places.
   - `WebShellSidebar.touch-actions.test.tsx` & `WebShellSidebar.css.test.ts`:
     narrow detection on `390px`/`320px` rail drawers, single running indicator
     (including an unread row that resumes active work), PR badge click opening
     `SessionActionSheet`, a restricted `sessionActions.items` keeping the anchor,
     rail `navigationHint` suppressed in the drawer but alive for mouse and
     keyboard on a coarse docked host, non-`:focus-visible` focus, desktop
     `SessionDetailsTooltip` suppressed in the drawer, CSS rules for ellipsis,
     multiselect padding, zeroed `.sessionMetaSlot` `padding-inline-end`, and the
     meta-slot scoping of the attention/continuation hover hide.
   - `WebShellSidebar.rtl.css.test.ts`: logical-property values for the drawer,
     ultra-narrow and narrow-tree rules, plus a sweep asserting no physical inline
     property anywhere in the touch layout.
   - `AppRuntimeAndPanels.drawer-overlays.test.tsx`:
     `[data-slot="dropdown-menu-sub-content"]` allows `touchmove` scrolling and
     preserves the drawer on `Escape`, on a real Radix submenu, and when the
     submenu is portaled into a shadow root.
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

Scope of that parity: it restores the glyph on touch rows that are **not**
narrow. `.sidebar.mobileOpen[data-narrow] .sessionGitIcon { display: none }` still
applies inside the coarse block, so `390px` and `320px` drawers deliberately hide
the decoration to give the title its width; the `430px` drawer is the wide case
where the glyph shows. The witness renders at `430px` for that reason — jsdom
cannot evaluate the media query or the `data-narrow` cascade, so the narrow hide
is pinned by the stylesheet assertions instead.

Verification at that round's head: 639 unit tests across 16 files
(including the new plain-branch glyph case), readability spec 3/3 on Chromium,
and `git status` clean after the single-file change.

## Round 6 — Review Closure (2026-12-12)

Twelve review findings were closed in this pass. Two were correctness defects in
the shipped diff:

- **R2-1 (Critical).** The two-line attention/continuation pills moved into
  `.sessionSecondaryMeta`, but the fine-pointer row-hover hide was an unscoped
  descendant selector, so hovering a non-running row in a narrowed desktop
  drawer erased its only status cue. Both hide selectors now require a
  `.sessionMetaSlot` ancestor. `.sessionGitIcon` and `.sessionLoading` were
  checked and are unaffected: they render inside the meta slot in both layouts.
- **R2-2 (Critical).** `onActivate` was supplied whenever a sheet existed, not
  when the sheet could show PR details, turning the badge into a dead button for
  hosts that narrow `sessionActions.items`. The condition now also requires
  `sessionActionItems.has('details')`.

The remaining ten were behavior regressions, deduplication, and test/doc drift:
hover suppression and the rail hint no longer key on pointer capability (R2-5,
R2-10); the button badge keeps middle/modified-click (R2-7); the column model
subtracts the inline padding in both layouts, closing a `330–357px` misclassified
band (R2-8); the sheet dedup also filters `ariaLabels` (R2-11); the Escape guard
sees shadow-portaled submenus (R2-12); the fourteen exact duplicate rule pairs
collapsed into one `[data-action-sheet]` rule set (R2-9); eleven weak assertions
were tightened (R2-4); and the design/validation statements were corrected in
both languages (R2-3). Archived rows keep the external anchor, now recorded as an
explicit scope boundary (R2-6).

Two assertion strengthenings turned out to be structurally impossible rather
than merely missing, and were resolved by moving the witness instead of weakening
a check:

- The badge's double-click exclusion cannot be witnessed on a touch row:
  `isTouchActions` disables double-click rename entirely, and the badge only
  becomes a button when `useActionSheet` (which equals `isTouchActions`) is true.
  The mobile spec now pins what it can — the gesture opens the sheet without
  navigating — and the exclusion stays witnessed on the fine-pointer anchor
  branch in `WebShellSidebar.session-pinning.test.tsx`, which has a positive
  control (a title double-click does enter rename).
- The branch-glyph parity witness must render at `430px`; see the scope note in
  the Round 3 section.

The `[data-action-sheet]` unification is exactly equivalent to the union it
replaces: `useActionSheet` is `mobileOpen || matchesTouchMedia`, and
`matchesTouchMedia` is `(pointer: coarse) || ((hover: none) and (pointer: coarse))`,
whose second term is a subset of the first. A structural accounting of the
stylesheet confirmed the only rules removed were the fourteen coarse copies
(`459 → 445` rules, `1791 → 1747` declarations), with no other declaration block
lost. A real-browser computed-style A/B across seven viewport/pointer/drawer
combinations compared 707 values with **0 differences**, including the
coarse-docked arm no drawer spec reaches; both arms were verified to be serving
different code before capture.

Verification at this round's head: 13 targeted mutations all KILLED with
byte-exact restores (four re-verified after their assertions were rewritten to
satisfy `vitest/valid-expect`); root `typecheck`, the TS file-size ratchet,
Prettier and ESLint all clean; the test-file size gate reports 0 red / 1 advisory;
the full web-shell suite is 20166 tests with nine contention misses in three
files this PR does not touch, all green in isolation; mobile Chromium 8/8 and
Docker WebKit 7 passed + 1 CDP-only skip; and the zero-mock real-daemon gate is
4/4 on **both** engines, now including the coarse-docked arm.

One measurement correction is worth recording. An early run of this round used a
dev server that turned out to belong to another worktree — Playwright's
`reuseExistingServer` silently adopts whatever answers on the configured port.
Both A/B arms produced byte-identical captures and a 60s timeout looked like a
budget problem. Every E2E and A/B result above was re-taken against a server
whose served module was verified to contain this PR's code, and the speculative
timeout increase it prompted was reverted once the test measured 37.6s on the
correct server.

## Rounds 8–9 — Remaining review closure and upstream tree-alignment reconciliation (2026-12-12)

Rounds 8–9 closed the remaining Round 3 review threads plus the maintainer
follow-up on the rail Home preview, and reconciled two layout regressions caught
by sibling mobile specs:

- **Tree toggle cascade (R2-9).** Keying the compact toggle rule on
  `[data-ultra-narrow]` makes it mutually exclusive with the later
  `[data-action-sheet]:not([data-ultra-narrow])` rule (28px), eliminating the
  specificity tie on 320/390px drawers while keeping the 24px compact rule live
  on `<=280px` embedded hosts. Verified across 90 computed/box values in both
  engines against the merge base (0 differences) and pinned by a cascade
  uniqueness unit test.
- **RTL direction fix (R3-3).** Dropped the redundant physical `margin-left: 0`
  on `.sessionSecondaryMeta [data-web-shell-pr-badge]` and widened the RTL
  stylesheet test into a direction-fail-closed sweep (including asymmetric box
  shorthands) across the entire touch row layout.
- **Rail Home preview touch sizing (R3-45 / maintainer P2).** Threaded
  `useActionSheet` into `SidebarSessionSurface`'s `home` prop so the Home
  preview popover's `.sidebar` root also carries `data-action-sheet`, restoring
  36px More controls and matching two-line row sizing inside the preview while
  keeping `WebShellSidebar.tsx` at 0 net lines against `main`.
- **PR badge touch hit box without overlap (R3-39).** Gave the secondary-line PR
  badge a 36px hit box on `.sidebar[data-action-sheet]:not([data-ultra-narrow])`
  using transparent block borders (`border-block: 8px solid transparent`) with
  `background-clip: padding-box` and `height: 36px`. An earlier negative-margin
  attempt (`margin-block: -10px -6px`) overlapped the 26px More button on 260px
  ultra-narrow hosts and overlapped wrapped sibling metadata pills in
  `web-shell.session-list.mobile.spec.ts`; transparent block borders let Flexbox
  allocate the true 36px box (zero overlap) while keeping the painted pill 20px
  tall with its 5px inline padding.
- **30px workspace-name axis alignment (`web-shell.session-tree.mobile.spec.ts`).**
  Removed the legacy touch override (`padding-inline-start: 16px` / status slot
  `inset-inline-start: 1px`) that had survived the merge of #19852 and shifted
  top-level titles 13px left of workspace folder names. Top-level touch rows now
  keep the base 30px logical axis (`padding-inline: 30px 0`, status slot
  `inset-inline-start: 8px; width: 16px`), while `.selectionRow` keeps
  `padding-inline-start: 32px` for multiselect clearance; both
  `web-shell.session-tree.mobile.spec.ts` and the 390px/320px title-width gates
  pass in both engines.
- **Test-suite topic split & remaining witnesses (R3-2, R3-5, R3-8, R3-9,
  R3-17, R3-23–32, R3-35, R3-38, R3-43, R3-48).** Split the new PR cases out of
  `WebShellSidebar.touch-actions.test.tsx` (1822 → 1081 lines, net +4 against
  `main`; test-file-size gate now 0 red / 0 yellow) into three focused files
  (`WebShellSidebar.mobile-readability.test.tsx`,
  `WebShellSidebar.rail-hint.test.tsx`, `WebShellSidebar.pr-badge.test.tsx`),
  and closed every remaining witness: docked-coarse `actionSheetTarget` hover
  suppression (R3-2), both `pointermove` and `onInteractOutside` submenu guards
  (R3-8), viewport resize listener (R3-9), unread/background displacement and
  non-manufacture (R3-17), collapsed-preview `<360px` available-width clamping
  measured via `offsetWidth` (R3-25), single-line baseline count + height
  ellipsis witness (R3-32), Escape-closed drawer stale-tooltip check + docked
  coarse hover positive control (R3-38), and shadow-root Escape guard (R3-48).
