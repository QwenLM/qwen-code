# Web Shell Adaptive Table Column Widths and Mobile Landscape Fullscreen

[English](web-shell-table-adaptive-landscape.md) | [简体中文](web-shell-table-adaptive-landscape.zh-CN.md)

**Status:** Implemented (2026-12-11)

## Problem Statement

Session messages in Web Shell frequently include summary tables combining narrow identifier columns (such as slice numbers, short session IDs, or status badges) with wide descriptive columns (such as git branch names, file paths, or multi-sentence summaries). Three layout issues make these tables difficult to read, especially on iPhone:

1. **Equal-width columns waste horizontal space on settled tables.** `EnhancedMarkdownTable` renders with `table-layout: fixed` and divides available width equally among all unresized columns (`max(minWidth, calc((100cqw - 40px - fixedWidth) / flexibleColumnCount))`), enforcing a `160px` floor per column in standard and comfortable densities. Narrow 4–8 character columns occupy as much width as 150-character descriptions, forcing unnecessary truncation and horizontal scrolling.
2. **Tapping the fullscreen button on an iPhone in portrait keeps the table in portrait.** On a `390×844` iPhone screen, tapping the top-left fullscreen icon opens a `390px`-wide portrait dialog that provides zero additional horizontal room for multi-column tables. Furthermore, the fullscreen `DialogContent` renders in a portal outside `.app` with `p-0` (missing `env(safe-area-inset-*)` clearance for the Dynamic Island / notch and Home indicator) and inherits a `16px` height reduction from the base dialog primitive's `max-h`.
3. **Single-finger touch scrolling conflicts with immediate touch drag selection.** `EnhancedMarkdownTable` starts range selection on `touchstart` and calls `event.preventDefault()` on `touchmove`, which intercepts native scrolling when reading wide tables or scrolling the transcript on a phone.

## Current State

- `packages/web-shell/client/main.tsx` enables `markdownTableMode: 'advanced'` for standalone Web Shell.
- `packages/web-shell/client/components/messages/Markdown.tsx` separates streaming and settled rendering via `effectiveTableMode = isStreaming ? 'basic' : (tableMode ?? markdownTableMode ?? 'basic')`.
  - While streaming (`isStreaming === true`), `PlainMarkdownTable` renders instead of `EnhancedMarkdownTable`, and `Markdown.module.css` sets `table-layout: auto` on `.table`, which allows column widths to jitter while tokens arrive.
  - Once settled (`isStreaming === false`), `EnhancedMarkdownTable` mounts once with frozen cell text, using equal-width flexible columns under `table-layout: fixed`.
- `packages/web-shell/client/components/messages/EnhancedMarkdownTable.tsx` provides a top-left fullscreen toggle (`Maximize2Icon` / `Minimize2Icon`), manual column resize via mouse/keyboard, row details expansion, density selection, and nested popovers/dialogs through `WebShellPortalRootContext`.
- `packages/web-shell/client/hooks/useIsTouchComposer.ts` defines the canonical mobile touch device query `TOUCH_COMPOSER_QUERY = '(hover: none) and (pointer: coarse)'`.

## Goals

1. **Zero streaming flicker:** Keep streaming tables width-stable by applying `table-layout: fixed` to `PlainMarkdownTable` only while `isStreaming === true`, without changing static `basic` / exported tables.
2. **Content-adaptive column widths on settled tables:** Compute deterministic, single-pass adaptive initial column widths in `EnhancedMarkdownTable` (preserving `table-layout: fixed`, manual drag/keyboard resize overrides, filler column behavior, and reset semantics).
3. **Portrait phone fullscreen opens in landscape:** When a user on a portrait touch phone (including iPhone with Portrait Orientation Lock enabled) clicks the table's top-left fullscreen button, display the fullscreen table in landscape orientation with safe-area padding and full viewport coverage.
4. **Smooth touch scrolling:** Let single-finger drags scroll the table and transcript natively on touch devices while preserving tap-to-select and long-press drag selection.

## Scope Boundaries

- **In scope:** `PlainMarkdownTable` streaming layout rule; adaptive column sizing helper (`table-column-widths.ts`); mobile landscape fullscreen hook (`use-table-landscape-fullscreen.ts`); `EnhancedMarkdownTable` layout, fullscreen overlay, rotated portal containment, rotated coordinate alignment (frozen shadow, row anchor, auto-scroll, resize), and touch selection gesture disambiguation.
- **Out of scope:** Changing the main chat layout (`App.tsx`) during physical landscape rotation; adding a manual "equal vs adaptive" or "rotate" toggle to the table toolbar; changing HTML export or non-streaming `basic` table layout (`table-layout: auto`).

## Proposed Solution

### 1. Streaming Anti-Flicker in `PlainMarkdownTable`

- Read `IsStreamingContext` inside `PlainMarkdownTable` in `packages/web-shell/client/components/messages/Markdown.tsx`.
- When `isStreaming === true`, attach `.tableStreaming` (`table-layout: fixed;` with `overflow-wrap: anywhere;` on cells) and `data-streaming-table="true"`.
- When `isStreaming === false` (static `basic` mode or HTML export), behavior remains unchanged (`table-layout: auto`).

### 2. Deterministic Content-Adaptive Column Widths (`table-column-widths.ts`)

Because `EnhancedMarkdownTable` only mounts when `!isStreaming`, its header and row texts are complete and static. Computing adaptive widths synchronously from text produces zero layout thrashing and zero streaming flicker:

- **Text width estimation (`estimateTextWidthPx`):** Estimate visual width from the longest single line in each cell using character-class em weights (CJK / fullwidth / emoji vs uppercase / wide symbols vs narrow punctuation vs standard ASCII) at the `14px` table font size.
- **Per-column base width (`baseWidth`):**
  - Header floor: estimated header text width + density-specific header chrome (inline padding + filter and sort controls).
  - Body target: P90 of non-empty cell widths + density-specific cell inline padding (using P90 prevents one extreme outlier cell from collapsing sibling columns; for small tables such as 2–5 rows, P90 captures the widest cell).
  - Sublinear scaling above the density threshold (`threshold + round(sqrt((bodyTarget - threshold) * factor))`) clamped to density bounds (`[72px, 240px]` for `compact`, `[84px, 272px]` for `standard`, `[92px, 360px]` for `comfortable`), so short columns fit cleanly on one line while long description columns receive substantially more width without monopolizing the table.
- **Leftover container width distribution (`100cqw`):**
  - Compute each flexible column's leftover growth weight from its unfulfilled demand, `demand = max(0, max(headerTarget, rawBodyTarget) - baseWidth)`: the weight is `sqrt(demand)` when `demand > 0` and `0` otherwise, so a column whose header alone exceeds its base width still competes for room. If every flexible column's weight is `0`, fall back to proportional `baseWidth` weights so the table fills `100cqw` without leaving an empty trailing gap.
  - Inside the phone rotated-landscape fullscreen stage (`compressToFit: true`) the floor becomes `headerFloor` and the weight becomes `max(0, baseWidth - headerFloor) + 3 * sqrt(demand)` (the second term only when `demand > 0`), so wide columns compress gracefully toward their header floor and 4-column summary tables fit side-by-side inside shorter phone landscape viewports (such as 664px iPhone 13 Safari) while still expanding when wider room is available. Headers are untruncated **up to the density cap**: `headerFloor = clamp(max(minWidth, min(headerTarget, maxBaseWidth)))`, so a header whose estimate exceeds `240px` / `272px` / `360px` is still ellipsized by `.headerText`.
  - Normalize shares across currently flexible (unresized) visible columns so the sum of shares never exceeds `1` (avoiding 1px rounding scrollbars).
  - Emit pure CSS widths on `<col>`:
    - When `share === 0`: `${floorWidth}px` (keeps narrow columns crisp even on wide viewports when sibling columns still need space).
    - When `share > 0`: `max(${floorWidth}px, calc(${floorWidth}px + (100cqw - ${ACTION_COLUMN_WIDTH}px - ${fixedWidth}px - ${sumFlexibleFloors}px) * ${share}))`.
- **Manual resize and reset integration:**
  - Resizing a column still stores an explicit pixel width in `columnWidths[col]`, overriding its adaptive width.
  - Double-clicking a column resize handle toggles between that column's `autoFitWidth` (from `computeAdaptiveColumnMetrics`) and its adaptive width.
  - Clicking **Reset** (`resetColumns`) clears the selection, the active column, the open filter menu, `columnOrder`, `hiddenColumns`, `detailColumns`, and `columnWidths`. Sort, applied filters, and freeze state are not touched by Reset; they are cleared by the separate structure-change effect when the table's shape changes.
  - Lower `.headerCell` / `.cell` fallback `--table-column-min-width` from `120px` to `80px` (matching `MIN_COLUMN_WIDTH`) and remove the conflicting `360px` cell `max-width` cap so `<col>` is the single source of truth.
  - Suppress synthetic `mouseover` overflow tooltips on a stationary cursor coordinate immediately after pointer-triggered fullscreen toggles until the user moves the pointer or toggles fullscreen again.

### 3. Mobile Portrait-to-Landscape Fullscreen (`use-table-landscape-fullscreen.ts`)

- **Activation predicate (`shouldRotateTableFullscreen`):** Returns `true` only when all conditions hold:
  1. `isFullscreen === true`
  2. `isCoarsePointer === true` (`window.matchMedia('(hover: none) and (pointer: coarse)')`) — guarantees desktop browsers and narrow embedded desktop side panes (such as `390×844` VS Code sidebars) never rotate.
  3. `viewportWidth > 0 && viewportHeight > 0 && viewportWidth < viewportHeight` (portrait orientation).
  4. `viewportWidth <= 640` (phone portrait width; excludes portrait tablets such as iPad where `768px+` is already wide).
- **Hybrid native + CSS landscape strategy:**
  - On entering fullscreen from a portrait phone, opportunistically attempt `screen.orientation?.lock?.('landscape')` (silently catching unsupported / rejected promises, as on iOS Safari and iOS PWA) and track a monotonic generation token so a late-resolving lock unlocks cleanly whenever fullscreen exited or re-entered without needing rotation, while never clobbering a newer active lock. Sync live viewport metrics via `useLayoutEffect` on open to avoid a stale single-frame flash if the device rotated while closed.
  - While the viewport remains portrait (always the case on iPhone Safari / PWA or when Portrait Orientation Lock is enabled), apply `.fullscreenDialogLandscape[data-slot='dialog-content']`:
    - `top: 50%; left: 50%; width: 100dvh; height: 100dvw; max-width: none; max-height: none; translate: none; transform: translate(-50%, -50%) rotate(90deg); transform-origin: center center; transition: none;` (clearing Tailwind v4's `translate`, overriding `Markdown.module.css`'s `max-width: 100%`, and disabling the base dialog's `duration-100` transition so physical rotation never double-spins or freezes in WebKit).
    - Map physical safe-area insets to the rotated visual edges (clockwise 90° matches rotating the phone counter-clockwise so the Dynamic Island / notch is on visual left and the Home bar is on visual right): `padding-left: env(safe-area-inset-top, 0px)`, `padding-right: env(safe-area-inset-bottom, 0px)`, `padding-top: env(safe-area-inset-right, 0px)`, `padding-bottom: env(safe-area-inset-left, 0px)`.
    - Mark the dialog with `data-table-fullscreen-landscape="true"`.
  - Listen to `resize`, `orientationchange`, and `visualViewport.resize`. If the user physically rotates the phone into landscape (`viewportWidth > viewportHeight`), `shouldRotateTableFullscreen` becomes `false`, CSS rotation disengages automatically (preventing double-rotation), and `.fullscreenDialog[data-slot='dialog-content']` renders with `transition: none`, standard horizontal `env(safe-area-inset-*)` padding, and full `calc(100dvh - var(--web-shell-visual-viewport-inset-bottom, 0px))` height (fixing the base dialog's `16px` `max-h` gap).
- **Rotated nested portals and coordinate alignment:**
  - Render an internal `.landscapePortalRoot` (preserving `dir={isRtl ? 'rtl' : 'ltr'}`) inside `.fullscreenDialogLandscape` and provide it via `WebShellPortalRootContext.Provider` whenever `isLandscapeRotated` is active. Because the rotated dialog establishes a containing block for `position: fixed`, the cell detail dialog centers naturally in landscape orientation, and Radix popper menus (`Density`, `Copy`, `Custom columns`, `Column filter`) anchor inside the rotated stage below the toolbar instead of rendering sideways or offset by Floating UI's unrotated viewport math.
  - Centralize all rotated-axis geometry reads (`getLogicalInlinePos`, `getLogicalRectInlineSize`, `getLogicalBlockStart`, `getFrozenShadowInlineOffset`, `getAutoScrollDelta`, `clampTableBodyHitTestPoint`, and `getRotatedStagePointer`) in `use-table-landscape-fullscreen.ts` so frozen-column shadow, row-detail anchoring, column resize, edge auto-scroll, drag hit-testing (`findCellAtPoint`), and fixed-position menu placement share one clockwise-90° coordinate contract.
  - The first-column context menu is not a Radix popper: it is a hand-rolled `position: fixed` div rendered inside the table shell, so the rotated dialog becomes its containing block and its `left`/`top` are stage-local. `openColumnContextMenu` maps the pointer through `getRotatedStagePointer` (`left = clientY`, `top = viewportWidth - clientX`) and clamps against the stage's swapped extents (`innerHeight` inline, `innerWidth` block). The unrotated path keeps raw viewport coordinates and extents. Without this mapping the menu lands away from the pointer on both axes (measured on Pixel 7: pointer at physical `(354, 99)`, menu AABB `(269.8, 186)`–`(313, 406)` — its top edge 87px below and its right edge 41px left of the pointer).

### 4. Touch Scroll vs. Touch Range Selection Disambiguation

- On `touchstart` on a data cell, record the starting touch point and start a `300ms` long-press timer instead of immediately claiming `draggingRef.current = true`.
- If the finger moves more than `8px` before `300ms`, cancel the timer and allow native scrolling. In rotated fullscreen, stop ordinary swipes at the rotated dialog because the modal scroll lock checks physical axes. Held drags still reach the window listener. A Chromium CDP test checks scrolling in both a long table and its nested cell details.
- A tap released within `8px` before `300ms` selects one cell. In rotated fullscreen, a second tap on the same cell starting within `350ms` opens its details directly. Cancel the second `touchend` default so a compatibility mouse event cannot dismiss the new overlay. This does not depend on WebKit synthesizing `dblclick`.
- If the finger holds within `8px` for `300ms`, attach the non-passive `window` `touchmove` scroll-prevention listener and a passive `window` `touchstart` multi-touch guard synchronously inside the hold callback, then enter drag range selection (`startSelectionAtCell`). If a second finger touches down while drag selection is active (`touches.length > 1`), immediately call `stopDragging()` to detach the listeners and stop auto-scroll so pinch/zoom is not blocked.

## Design Decisions and Rationale

| Decision                                       | Choice                                                                                       | Rationale                                                                                                                                                                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep `table-layout: fixed` for adaptive widths | Pure CSS `100cqw` expression driven by synchronous text-width estimation                     | Preserves manual resize, frozen column shadow, and truncation tooltips with zero reflow flash, while freeing narrow columns from the `160px` floor                                            |
| Prevent streaming flicker                      | Lock `PlainMarkdownTable` to `table-layout: fixed` only when `isStreaming === true`          | Directly addresses the maintainer's streaming-jitter constraint at the component that actually renders during streaming, leaving settled `EnhancedMarkdownTable` free to size adaptively once |
| Portrait phone fullscreen landscape            | Opportunistic `screen.orientation.lock('landscape')` + reactive CSS `rotate(90deg)` fallback | iOS Safari and iOS PWA do not support `screen.orientation.lock`; reactive viewport checks avoid double-rotation when the user physically turns the phone                                      |
| Touch scroll priority                          | `300ms` long-press / `8px` slop before drag selection                                        | Prevents one-finger scrolling on iPhone from being hijacked into range selection while keeping tap-to-select and long-press range selection                                                   |

## Constraints and Risks

- **iOS Safari orientation lock:** `screen.orientation.lock('landscape')` is unsupported on iOS Safari / PWA; the CSS `rotate(90deg)` fallback is the primary path on iPhone.
- **Orientation-lock reachability:** the package never enters the Fullscreen API (`requestFullscreen` / `fullscreenElement` have no call sites) and the spec requires a fullscreen document for `lock()`. Chrome additionally permits it for an installed PWA, and `client/public/manifest.webmanifest` ships `display: standalone`, so the lock's success path is reachable for installed Android PWAs — the target for a native lock. Every other host (iOS Safari, iOS PWA, desktop, Android browser tabs) takes the rejection path and relies on the CSS rotation alone. The ownership/unlock state machine and its tests cover both paths; entering element fullscreen was deliberately not added, since it would change the fullscreen UX (browser chrome, escape semantics) beyond this feature's scope.
- **Linux WebKit vs. real iOS Safari:** Local WebKit verification runs in a Debian 12 container (`devices['iPhone 13']`). As documented for Linux Playwright WebKit, `CSS.supports('-webkit-touch-callout', 'none')` is `false` and `navigator.maxTouchPoints` is `0`; our design deliberately gates on `matchMedia('(hover: none) and (pointer: coarse)')` (which matches in both Linux WebKit and real iOS Safari) and does not depend on `-webkit-touch-callout` or `maxTouchPoints`. Real-device iOS Safari touch momentum and notch insets still warrant manual spot-check after merge.
- **Bundle and file-size gates:** New logic is extracted into sibling modules (`table-column-widths.ts`, `use-table-landscape-fullscreen.ts`) and new tests into dedicated sibling test files so `EnhancedMarkdownTable.tsx` and `EnhancedMarkdownTable.test.tsx` respect repository size ratchets.

## Validation Plan

1. **Unit tests (Vitest):**
   - `table-column-widths.test.ts`: character width estimation (ASCII, CJK, multi-line), P90 outlier resistance, short vs long column allocation (including the 4-column `a70dd6a1` table shape), `share` sum `<= 1`, density bounds, and auto-fit helper.
   - `use-table-landscape-fullscreen.test.tsx`: coarse vs fine pointer gating, portrait vs landscape transitions (no double-rotation), tablet width exclusion (`> 640px`), `screen.orientation.lock` / `unlock` lifecycle and rejection handling.
   - `EnhancedMarkdownTable.adaptive-landscape.test.tsx`: streaming `PlainMarkdownTable` `table-layout: fixed` vs static `basic` auto, adaptive `<col>` widths, `resetColumns` clearing manual widths, double-click resize handle auto-fit, portrait phone fullscreen applying `data-table-fullscreen-landscape="true"` and internal portal root, physical rotation clearing rotated state, touch swipe not triggering drag selection, and long-press touch drag selection.
   - Existing `EnhancedMarkdownTable.test.tsx`, `EnhancedMarkdownTable.css.test.ts`, `Markdown.css.test.ts`, and `build-artifact.test.ts`.
2. **Browser E2E & visual verification (Playwright):**
   - Existing desktop suite `packages/web-shell/client/e2e/web-shell.table-fullscreen.spec.ts` (toolbar visibility, dialog bounding box, shadow-root and portal containment, and the reachable horizontal scroll extent). The coarse-pointer gate itself is pinned by the jsdom case `does not rotate narrow desktop fine-pointer viewports on fullscreen`: a rotated stage's AABB in the same `390×844` viewport is the identical rectangle, so the desktop E2E cannot distinguish rotation.
   - New mobile E2E suite `packages/web-shell/client/e2e/web-shell.table-landscape.mobile.spec.ts` run on both `mobile-chromium` (Pixel 7) and `mobile-webkit` (iPhone 13 via Debian 12 container), verifying adaptive column width ratios on the 4-column summary table, portrait tap Fullscreen → rotated landscape bounding box & toolbar/cell usability & Exit fullscreen, physical rotation clearing CSS rotation, nested menu/detail dialog usability, the rotated context-menu anchor, and the dark token set on the rotated portal root. Header-truncation metrics assert the label exists before reading it, so a missing label fails loudly instead of reading as "not truncated".
3. **Static & build gates:** `npm run build`, `npm run typecheck`, ESLint, Prettier, `node scripts/ts-file-size-ratchet.mjs`, and `node .github/scripts/check-test-file-size.mjs`.
4. **Follow-up coverage pins (review round 5):** four new cases plus one strengthened assertion, added for the P2/P3 review threads and the carried verification suggestions; each was confirmed to kill its own mutant:
   - `use-table-landscape-fullscreen.test.tsx`: enter → exit → re-enter with two pending locks. The stale `AbortError` rejection must not zero the owner token, so the newer lock's resolve keeps the orientation and exactly one `unlock` runs on exit (kills dropping the `.catch` owner check).
   - `EnhancedMarkdownTable.adaptive-landscape.test.tsx`: a row-detail toggle inside the rotated stage compensates scroll by the right-edge delta (`-rect.right`), pinning the capture and restore call sites independently; wide columns floor at `headerFloor` only in the rotated stage, pinning the `compressToFit` wiring; the touch slop is pinned at its boundary (3px and exactly 8px still select a cell, 9px cancels the pending tap).
   - `table-column-widths.test.ts`: in `compressToFit` mode a wide column's shared-growth expression floors at `headerFloor` in both the `max()` lower bound and the growth base.
5. **Rotated context-menu placement (review round 6):** the round-2 review body flagged the hand-rolled first-column context menu as a pre-existing interaction; it is in fact introduced by this PR's rotated containing block, and was reproduced in a real browser before fixing (Pixel 7: pointer at physical `(354, 99)`, menu AABB at `(269.8, 186)`–`(313, 406)`, pointer outside the menu). After the fix the menu's visual top edge sits at the pointer's Y and its visual right edge at the pointer's X (`(310.8, 99)`–`(354, 319)`).
   - `use-table-landscape-fullscreen.test.tsx`: `getRotatedStagePointer` mapping including both viewport corners.
   - `EnhancedMarkdownTable.adaptive-landscape.test.tsx`: rotated origin, rotated clamp against the swapped extents, and the unchanged unrotated path.
   - `web-shell.table-landscape.mobile.spec.ts`: a `contextmenu` dispatched on the first data column header inside the rotated stage must anchor the menu at the pointer, keep it on screen, and leave its action clickable.
   - Mutants killed: unmapped stage pointer, unswapped clamp extents, and `rotated` unwired in `openColumnContextMenu`.
6. **Rotated-stage correctness and coverage hardening (review round 7):** the four Criticals filed against the rotated stage and the resize machinery, each reproduced before fixing and pinned by a mutant that turns only its own case red:
   - **Theme cascade.** `globals.css` keys the dark token set on the scope element itself carrying `.dark`, so the rotated stage's own portal root mirrors `useTheme()`; without it every portalled menu and the cell dialog resolved the light tokens over a dark table. Pinned by a jsdom dark/light case and a dark-theme mobile E2E case comparing `--popover` on both portal roots.
   - **Row-detail sink.** The anchor delta is in logical block coordinates, so when rotated it is applied to the table's own scroller (which rotates with the content) rather than an ancestor outside the dialog or the window. The round-5 case that asserted `window.scrollBy(0, 30)` certified the wrong sink and was retargeted to the scroller's `scrollTop`.
   - **Double-click under pointer drift.** A drag of `<= COLUMN_RESIZE_DRAG_SLOP_PX` (2px) no longer commits a manual width, so ordinary double-click jitter cannot flip the auto-fit toggle into its reset branch or freeze a flexible column.
   - **Explicit reset semantics.** `applyColumnWidth` takes `{ reset?: boolean }` instead of overloading a width argument as a delete sentinel; the drag and keyboard paths always persist the computed width, so landing exactly on `baseWidth` keeps the override and a zero-demand table's first double-click still pins `autoFitWidth`.
   - **Estimator glyph handling.** `estimateTextWidthPx` iterates grapheme clusters (`Intl.Segmenter`) and treats BMP emoji/dingbats as wide, so a ZWJ family counts once (15px, was 83px) and ✅/❌/⭐/⚠ count as wide glyphs (15px, was 8px).
   - **Rotated popper override scoped.** The `!important` wrapper override now matches only wrappers containing `popover-content` or `dropdown-menu-content`; the cell overflow tooltip is a popper too but anchors to a hovered cell, so it is disabled while the stage is rotated (its Floating UI anchor is viewport-based and cannot be correct inside the rotated frame). `--toolbar-height` is declared once for both `.tableShell` and `.landscapePortalRoot`.
   - **Coverage hardening.** First-committed-frame rotation (layout vs passive effect), media-query and `visualViewport` re-evaluation, standard-frame auto-scroll directions, fail-closed hit-test guards in both frames, non-zero rotated shadow offsets, the content-width term in the rotated bottom bound, the RTL paired bottom bound, the 640px cap value, rotated frozen-shadow and keyboard-resize wiring, same-viewport pointer-only compression, streaming→settled on one mounted tree, plain-table identity, sub-cap auto-fit, touchmove listener removal identity, and the window `pointermove` release sequence.

7. **Follow-up checks.** Printable ASCII and common Han ideographs bypass segmentation when they make up the entire line. Other lines retain grapheme segmentation, with regression cases for flags and keycaps. Resize jitter is ignored only until the first movement beyond 2px, so a drag can return to its starting width. Both mobile smoke projects check double-taps and the fullscreen scroller’s computed `overscroll-behavior: contain`. For the table and nested cell details, Chromium checks that CDP swipes move `scrollTop`. Mobile WebKit checks that a synthetic touch move is not canceled and does not reach the document scroll lock. This does not measure native iOS scrolling.
8. **Active-drag multi-touch cancellation (round 9):** landing a second finger after the 300ms long-press drag starts now stops dragging immediately and detaches both `window` `touchstart` and `touchmove` listeners before any multi-touch `touchmove` arrives; pinned by a unit test and three killed mutants (dropping the registration, raising the threshold to `> 2`, and dropping cleanup).

## Acceptance Criteria

- Streaming tables (`isStreaming === true`) render with `table-layout: fixed` and do not shift column widths as tokens stream in; static `basic` tables remain `table-layout: auto`.
- Settled `EnhancedMarkdownTable` columns size adaptively by header and cell content rather than equal-splitting with a `160px` floor; narrow columns shrink cleanly while long text columns receive proportionally more width.
- Manual column resize, keyboard resize, filler column, and `resetColumns` (which also clears manual widths) work with adaptive widths.
- On mobile portrait touch devices (`(hover: none) and (pointer: coarse)`, `width < height`, `width <= 640`), tapping the top-left Fullscreen button opens the table in landscape (`data-table-fullscreen-landscape="true"` when viewport remains portrait), keeps controls and cells usable inside the rotated frame with safe-area padding, clears rotation if the device rotates physically to landscape, and exits cleanly back to the inline table.
- Desktop viewports (including narrow `390×844` desktop panes) never rotate on fullscreen.
- Single-finger touch swipe scrolls without triggering range selection; tap selects a single cell; `300ms` long-press drag selects a cell range.
