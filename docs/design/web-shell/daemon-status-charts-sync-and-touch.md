# Daemon Status Metrics Chart Sync, Time Axis, and Touch UX

[English](daemon-status-charts-sync-and-touch.md) | [简体中文](daemon-status-charts-sync-and-touch.zh-CN.md)

- **Status**: Implemented
- **Date**: 2026-12-10
- **Scope**: `packages/web-shell` (`SvgLineChart`, `DaemonStatusDialog`, i18n catalogs)

## Problem Statement

The Daemon Status panel's **Metrics** tab renders 12 time-series charts (`SvgLineChart`) derived from the same time-bucketed `runtime.metrics.series` array (concurrency, HTTP requests, HTTP latency, LLM API latency, model API health, prompt latency, event-loop lag, CPU, memory, IPC pipe, connections, and token burn). While the charts share an x-axis, four interaction and layout defects hinder debugging—especially on mobile and touch devices:

1. **Isolated chart cursors**: `SvgLineChart` stores `hoverIdx` independently per instance. Hovering a spike on one chart does not align the other 11 charts, forcing operators to visually guess which timestamp corresponds to concurrency, event-loop lag, memory, and model API latency spikes.
2. **Missing x-axis time scale**: Charts draw only a horizontal baseline with no start/end timestamps or time-window span, so operators must hover into a plot just to learn whether the window covers seconds, minutes, or hours.
3. **Broken touch and mobile interactions**:
   - `SvgLineChart.module.css` sets `touch-action: none` on `.svg`, blocking native vertical scrolling when a finger lands on any of the 12 charts (`140px` tall each).
   - Lifting a finger after tapping a chart dispatches `pointerleave`, immediately dismissing the tooltip so touch users cannot inspect a point.
   - `InfoHint` (`ⓘ`) relies on CSS `:hover` / `:focus-within` with `pointer-events: none` and an unshifted `inset-inline-start: 0` tooltip, which fails to open on WebKit touch taps and clips past the right viewport edge on narrow screens (`390px` viewport observed `right: 408px`).
4. **Narrow-viewport tab strip overflow**: `.tabs` has no horizontal scroll container and `.tab` allows wrapping/shrinking, risking wrapped or cramped tabs on narrow screens or longer translations.

## Goals

1. Synchronize a shared vertical crosshair, highlighted data points, and active legend readouts across all 12 Metrics charts while rendering only one floating tooltip on the directly interacted chart.
2. Add lightweight x-axis start/end time ticks and a compact window-span indicator to `SvgLineChart` whenever `timestamps` are provided.
3. Restore smooth vertical page scrolling and native pinch-zoom (`touch-action: pan-y pinch-zoom`) over charts and provide tap-to-pin / tap-to-unpin touch inspection without disturbing desktop mouse hover-and-leave behavior.
4. Make `InfoHint` reliably toggleable on touch, mouse, and keyboard (`aria-expanded`, outside click, `Escape`), portaled through `useWebShellPortalRoot()` with viewport collision avoidance, while keeping `<h3>` accessible names clean.
5. Keep the 4-tab Daemon Status strip on a single horizontally scrollable row on narrow viewports without vertical collapse or wrapping.

## Non-Goals (Scope Boundaries)

To avoid overlapping concurrent Daemon Status work:

- Do not modify backend `/daemon/status` routes, `App.tsx`, `WebShellSidebar.tsx`, polling intervals, or toolbar pause/copy actions.
- Do not modify the Overview card set/layout or Diagnostics tab content.
- Keep standalone `SvgLineChart` consumers (such as `UsageDashboardTab`) requiring no caller changes: omitting `syncedIndex` opts them out of cross-chart synchronization and active legend replacement (keeping the resting latest legend readout intact while hovering), while they inherit the shared x-axis time ticks (when `timestamps` are provided) and touch-friendly scrolling/tap-to-pin behavior.

## Proposed Solution

### 1. Opt-In Synchronized Crosshair in `SvgLineChart` and `MetricsCharts`

Extend `SvgLineChart` with optional props that default to its existing standalone uncontrolled mode when omitted:

- `syncedIndex?: number | null`: external active bucket index.
- `syncedPinned?: boolean`: indicates whether the active index is touch-pinned so re-tapping the same bucket on the active source chart unlocks it.
- `showTooltip?: boolean` (default `true`): controls whether this instance renders the floating tooltip.
- `onActiveIndexChange?: (index: number | null, mode?: 'hover' | 'pin') => void`: notifies the parent of mouse hover/leave and touch tap pin/unpin transitions.

In `MetricsCharts` (`DaemonStatusDialog.tsx`):

- Maintain a single `selection` state (`{ index, sourceId, mode, timestamp }`).
- Pass `syncedIndex={resolvedIndex}`, `syncedPinned={isPinned}`, and `showTooltip={selection?.sourceId === titleKey}` to all 12 charts so every chart renders the vertical crosshair, active point markers, and highlighted legend values (`legendValueActive` pill — gated on controlled synced mode so standalone consumers keep their resting latest legend value), while only the active source chart opens a floating tooltip.
- Keep pinned timestamps stable across 5-second rolling polls: when `mode === 'pin'`, resolve the active index by matching `selection.timestamp` against the latest `series`; if that bucket rolls out of the ring buffer, clear the pin automatically. Dedupe `handleChartActiveChange` by `(index, mode, sourceId, timestamp)` so a rolling shift never swallows a tap on a new bucket occupying the stale index.
- Keep the crosshair alive while sweeping between charts: a chart-level leave no longer clears in synced mode, the grid container owns the hover clear (ignoring leaves whose `relatedTarget` is still inside it), and a touch pin survives leaving the grid. A same-bucket mouse sweep notifies the parent and measures tooltip placement once per bucket, so peer charts are not re-rendered or re-pathed on every event.
- Render a sticky, fixed-minimum-height (`34px`) timeline bar (`[data-metrics-sync-bar]`, `max-width: 100%; overflow: hidden; z-index: 5`) above the grid to eliminate layout shift between **Live** (window start–end + span + hint) and **Comparing / Pinned** (active timestamp + touch `Clear` button). The secondary hint uses higher shrink priority (`flex: 0 100 auto`, hidden at `<= 640px`) so medium widths and long translations truncate the hint before the timestamp range. The measured effect is shrink priority, not overflow prevention: reverting the hardening inside the same fixture left document/bar/scroller/grid horizontal overflow at `0` in all 48 measured cells (rail and in-flow `300px` sidebar layouts, `en`/`ru`, `645–1440px`), while the Russian timestamp range at `800px` in the split layout shrank from `167px` to `95px`. `max-width` / `overflow` are kept as defensive hardening for layouts not driven here.
- Mark the sticky bar with `data-chart-sticky-header` so `SvgLineChart` flips upward tooltips below the plot whenever the distance from the plot top to `max(scrollContainer.top, stickyHeader.bottom)` (falling back to viewport top `0` when no scroll container exists) is less than `112px`, re-evaluating on passive `scroll` / `resize` events while a tooltip is open, and layers `.tooltip` at `z-index: 4` (below the `z-index: 5` sticky bar) so scrolled-past tooltips never cover the `Clear` button.
- Centre the readout on its snapped bucket (`left: p%` + `translateX(-50%)`) and clamp it by the measured half-width, capped at half the plot width, so it stays inside the plot at both edges without drifting off the bucket it describes.

### 2. X-Axis Time Ticks and Span

When `timestamps` is non-empty and finite for the active data range:

- For multi-point series, render a compact bottom row (`[data-chart-time-axis]`, forced `direction: ltr` so start→end ticks match the left→right SVG plot even under RTL locales such as Arabic, `tabular-nums`, `min-width: 0` with ellipsis protection) showing `formatTime(first)`, `formatTimeSpan(last - first)` (e.g. `45s`, `15m`, `2h 15m`, `7d`), and `formatTime(last)`.
- For single-point series, render only a centered single timestamp without duplicating start/end or showing a zero span.

### 3. Touch-Friendly Chart Inspection and Native Scrolling

- Change `.svg` in `SvgLineChart.module.css` from `touch-action: none` to `touch-action: pan-y pinch-zoom` with `-webkit-tap-highlight-color: transparent`.
- Separate pointer handling by `e.pointerType`:
  - **Mouse / non-touch**: preserve immediate `onPointerMove` tracking and `onPointerLeave` dismissal (a stray mouse leave never clears an active touch pin; synthetic `mouse` `pointermove` events dispatched by WebKit within `4px` of the last touch point when scrolling a pinned grid are ignored, while genuine mouse motion beyond `4px` seamlessly takes over as hover).
  - **Touch (`e.pointerType === 'touch'`)**: record `pointerdown` coordinates and a document-scoped `multiTouchEpoch`, and ignore `pointermove` (canceling the pending tap if travel exceeds `10px`, if `pointercancel` fires, or if a second finger joins anywhere on the document—even on a neighboring chart—so native scrolling and pinch-zoom never pin a point). On `pointerup` within `10px` with an unchanged `multiTouchEpoch`, pin the resolved bucket (or unlock if re-tapping the same bucket on the active source chart). Ignore `pointerleave` for touch pointers so lifting a finger keeps the readout locked. Standalone pins are cleared automatically when the underlying series shrinks past the pinned index so regrowing data cannot silently resurrect a stale pin.
- Dismiss a pinned selection via: re-tapping the same bucket on the active source chart, clicking the sticky bar's `Clear` button, pressing `Escape`, or tapping outside any `[data-chart-interactive]` / `[data-metrics-sync-bar]` / `[data-info-hint-trigger]` / `[data-info-hint-popover]` surface (so tapping a chart's `ⓘ` help button preserves the pinned comparison). The `Escape` listener marks the event handled so App's window-level handler does not also close the panel, and leaves IME-owned keys alone. All dismissal paths share one `clearSelection` helper: whenever focus lived inside the sync bar (Clear click, `Escape`, re-tap, or eviction), focus is handed to the surviving bar on the next task (the browser resets focus to `<body>` only after the activating task ends), while an outside tap leaves focus untouched. Click-suppression armed by a pointer gesture resets on the next task once all touch pointers lift, so gestures ending without a `click` (such as a horizontal drag under `pan-y pinch-zoom` or a pinch) never swallow a later keyboard outside activation. Outside touch drags (`> 10px` travel) and multi-touch gestures do not dismiss the pin, allowing users to scroll vertically down through all 12 charts while comparing the locked timestamp.

### 4. Accessible, Viewport-Safe `InfoHint`

Replace the CSS-only `:hover` / `:focus-within` bubble with the shared `Popover`, `PopoverAnchor`, and `PopoverContent` primitives from `packages/web-shell/client/components/ui/popover.tsx`. `main` extracted `Card` / `Row` / `InfoHint` into `daemon-status-ui.tsx`, so the popover implementation lives there and every status card inherits it:

- Uses `useWebShellPortalRoot()` and `React.forwardRef` (React 18/19 compatible).
- Maintains `aria-expanded` and `aria-controls` on the `ⓘ` `<button>`, keeping the button as a sibling of `<h3>` (never nested inside the heading) and preserving `aria-label={text}`.
- Clicking/tapping toggles `clickOpen` (closing cleanly on re-click, outside interaction, or `Escape`, with `onCloseAutoFocus` prevented so outside dismissal never jumps mobile scroll back to the trigger); desktop mouse hover previews with a `120ms` close delay. The hover-only preview carries `pointer-events: none` so it cannot freeze the chart underneath it, while a click-opened popover stays interactive.
- Uses Floating UI `collisionPadding={8}` and `max-width: min(260px, calc(100vw - 24px))` so the bubble stays inside narrow mobile viewports.
- Expands the button tap target to `22px` (and `28px` on `@media (pointer: coarse)`) using negative vertical margins so the card header height stays unchanged.

### 5. Narrow-Viewport Tab Strip Protection

Update `.tabs` and `.tab` in `DaemonStatusDialog.module.css`:

- `.tabs`: add `flex: 0 0 auto`, `overflow-x: auto`, `overflow-y: hidden`, `scrollbar-width: none`, `-webkit-overflow-scrolling: touch`, hide `::-webkit-scrollbar`, and replace the outer bottom border with `box-shadow: inset 0 -1px 0 ...` so the active tab's `2px` underline sits flush against the hairline without clipping. `flex: 0 0 auto` prevents flex block-size collapse caused by `overflow-x: auto` zeroing the automatic minimum size.
- `.tab`: add `white-space: nowrap` and `flex-shrink: 0`, removing negative bottom margin so the active underline is not clipped by `overflow-y: hidden`, plus `.tab:focus-visible { outline-offset: -2px }` so the strip's overflow cannot clip the focus ring. An effect keyed on `activeTab` and tablist mount (`!connectionsOnly && Boolean(report)`), plus a `ResizeObserver` on the tab strip, adjusts only the strip's horizontal `scrollLeft` (never `scrollIntoView`, which would jump the panel's vertical scroller back to the top when resizing down among the charts, and never `focus()`, which would steal focus from the roving-tabindex tablist) so a selected tab outside the viewport is reachable by mouse and visible after a programmatic open finishes loading or after a narrow resize.

### 6. Localization

Add six new message keys across all five shipped catalogs (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`):

- `daemon.charts.syncBarLabel`
- `daemon.charts.syncLive`
- `daemon.charts.syncComparing`
- `daemon.charts.syncPinned`
- `daemon.charts.syncHint`
- `daemon.charts.syncClear`

## Design Decisions and Rationale

| Decision                                                                         | Alternative Considered                                 | Rationale                                                                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep `SvgLineChart` uncontrolled by default and opt into sync via `syncedIndex`  | Force all callers to supply state                      | Preserves standalone latest-value legends and zero caller changes for `UsageDashboardTab` and future single-chart uses.                        |
| Single floating tooltip on the active source chart + legend highlights on all 12 | Render tooltips on all 12 charts                       | 12 simultaneous floating tooltips obscure neighboring charts and cause clutter on both desktop and mobile.                                     |
| Always-present `34px` sticky timeline bar                                        | Mount bar only while hovering/pinned                   | Mounting on hover shifts all 12 charts downward under the cursor, causing hover/leave oscillation and layout shift.                            |
| Tap-to-pin on `pointerup` with `10px` slop + `touch-action: pan-y pinch-zoom`    | Pin on `pointerdown` or track `touchmove`              | Tracking `touchmove` conflicts with scrolling; pinning on `pointerdown` triggers false pins during vertical scrolls and pinch-zoom.            |
| Shared `Popover` primitive (`PopoverAnchor` + `PopoverContent`) for `InfoHint`   | Custom absolute positioning + manual viewport clamping | Reuses the project's portal-scoped, React 18/19 ref-safe primitive with built-in Floating UI collision avoidance and Escape/outside dismissal. |

## Constraints and Risks

- **Rolling poll drift**: Mitigated by resolving pinned selections via `bucket.t` rather than array index alone, deduping by timestamp as well as index, and auto-clearing if the bucket ages out.
- **RTL CSS pins**: Preserves `.slowRoutesRoute` and all compound selectors pinned by `rtl-code-direction.css.test.ts`.
- **Headless WebKit test caveat**: Linux Playwright WebKit (Debian 12 container, iPhone 13 emulation) validates WebKit layout, `touch-action: pan-y pinch-zoom`, tap pinning, and popover collision shifting, but differs from real iOS Safari (`maxTouchPoints === 0`, `-webkit-touch-callout` unsupported, CSS transitions frozen in headless mode unless disabled in probe). Real-device iOS Safari behavior is therefore inferred from WebKit engine parity rather than hardware-verified.

## Validation Plan

1. **Unit tests (`vitest`)**:
   - `SvgLineChart.test.tsx`: `formatTimeSpan`, multi-point and single-point x-axis ticks, standalone mouse hover/leave preserving resting latest legend, touch tap pin/unpin, scroll-drag rejection, cross-chart document-scoped multi-touch pinch rejection, post-drag next-task click-suppression reset, standalone series-shrink pin eviction, outside-scroll retention vs. outside-tap/`Escape` dismissal, controlled peer sync with suppressed tooltip and active legend, sticky-header tooltip flip on `scroll` & `resize`, non-degenerate tooltip edge clamping, and `touch-action: pan-y pinch-zoom` stylesheet contract.
   - `DaemonStatusDialog.metrics-sync.test.tsx` (topic-split from the 5.5k-line dialog suite so the diff-scoped test-file-size gate stays green): 12-chart synchronized mouse hover with single tooltip, grid-level leave guard, 12-chart touch tap pinning with rolling-window timestamp tracking and re-tapping the newly shifted bucket at the stale index, evicted-pin non-rearming, `InfoHint` trigger exemption preserving pins, Clear & `Escape` focus handover without stealing focus on outside tap, programmatic-open (after loading) & resize tab `scrollIntoView`, `InfoHint` hover-preview `120ms` close timer + cancel path, clear button / outside tap / `Escape` dismissal, `InfoHint` portaling, and the `.tabs`/`.tab` stylesheet contract. `DaemonStatusDialog.test.tsx` keeps upstream's coverage with a one-line adaptation asserting the help copy on the triggers' `aria-label`s.
   - `UsageDashboardTab.test.tsx` (including verifying hovering the daily-tokens chart preserves the latest-day legend readout), `rtl-code-direction.css.test.ts`, `i18n.test.ts` (including 5-locale parity and `SIMPLIFIED_ONLY_GLYPHS` checks), `react18-ref-compat.test.tsx`, and `scripts/tests/ts-file-size-ratchet.test.js`.
2. **Build, typecheck, lint, format**: `npm run build`, `npm run typecheck`, `npm run lint`, and Prettier check.
3. **Real-browser verification (Before/After)**: Desktop Chromium (`1440×900`), Mobile Chromium (`390×844`, touch), and Mobile WebKit (`iPhone 13`, `390×844`, Debian 12 container) capturing screenshots and DOM metrics (cursor count, tooltip count, `touch-action`, `.tabs` overflow/height, `InfoHint` visibility and viewport containment).

## Acceptance Criteria

- Hovering any Metrics chart aligns vertical cursors, active dots, and active legend readouts across all 12 charts while rendering exactly one tooltip on the hovered chart.
- Every chart with `timestamps` displays start/end ticks and window span (or a single tick for 1-point series) without overflowing narrow viewports.
- `.svg` uses `touch-action: pan-y pinch-zoom`; touch tap locks all 12 charts across `pointerleave` and page scrolls, rejects same-chart and cross-chart multi-touch pinches, preserves the pin when tapping a chart's `ⓘ` help button, and unlocks via re-tap, `Clear`, outside tap, or `Escape`.
- `InfoHint` toggles via click/tap with accurate `aria-expanded`, closes on re-click, outside tap, and `Escape`, portals via `useWebShellPortalRoot()`, stays within a `390px` viewport, and keeps `<h3>` accessible names unchanged.
- `.tabs` scrolls horizontally on narrow viewports with `flex: 0 0 auto` and non-wrapping `.tab` items, and scrolls the active tab into view on mount (including after programmatic open loading) and strip resize without stealing focus.
- All 6 new i18n keys exist in all 5 locales with zero regression in `UsageDashboardTab` (resting legend preserved on hover), RTL CSS tests, and TS file-size ratchets.
