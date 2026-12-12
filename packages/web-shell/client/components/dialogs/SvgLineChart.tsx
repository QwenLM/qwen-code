import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from 'react';
import styles from './SvgLineChart.module.css';

export type ChartInteractionMode = 'hover' | 'pin';

export interface ChartSeries {
  /** Legend label. */
  label: string;
  /** Data points, oldest→newest; shares the x-axis with the other series. */
  values: number[];
  /** CSS color for the line + swatch, e.g. `'var(--primary)'`. Applied as an
   *  SVG `stroke`/`fill` presentation attribute (not an inline style). */
  color: string;
}

interface SvgLineChartProps {
  series: ChartSeries[];
  /** Epoch-ms timestamp per data point, aligned with `values`; drives the
   *  hover tooltip's time line and the bottom x-axis time ticks. */
  timestamps?: number[];
  /** Format a y value for the peak label, per-series current value, and hover. */
  format?: (value: number) => string;
  /** Format a bucket timestamp for the hover tooltip header and x-axis ticks. */
  formatTime?: (t: number) => string;
  /** Start the y-axis at 0 (default) so magnitudes read honestly, vs. auto-min
   *  which exaggerates small wiggles. */
  zeroBased?: boolean;
  /** Accessible description of what the chart shows. */
  ariaLabel?: string;
  /** Localized prefix for the peak-value label (default `'peak'`). */
  peakLabel?: string;
  /** Externally synchronized active bucket index. Omit to let this chart
   *  manage its own local active state independently. */
  syncedIndex?: number | null;
  /** Whether `syncedIndex` is currently touch-pinned so re-tapping the same
   *  point on the active source chart unlocks it. */
  syncedPinned?: boolean;
  /** Whether to render the floating tooltip when an index is active
   *  (default `true`). Synchronized multi-chart grids pass `true` only for
   *  the chart currently being interacted with. */
  showTooltip?: boolean;
  /** Invoked when mouse hover/leave or touch tap changes the active index. */
  onActiveIndexChange?: (
    index: number | null,
    mode?: ChartInteractionMode,
  ) => void;
}

// A wide, short viewBox stretched to the card width. `preserveAspectRatio:none`
// lets x fill the container (time needs no fixed aspect); `non-scaling-stroke`
// keeps the line crisp despite the non-uniform scale.
const VIEW_W = 320;
const VIEW_H = 64;
const PAD = 3;
const INNER_W = VIEW_W - PAD * 2;
const INNER_H = VIEW_H - PAD * 2;

// Max pointer travel between touch pointerdown and pointerup that still counts
// as a tap rather than a scroll or drag gesture.
const TAP_MOVE_SLOP_PX = 10;
// WebKit dispatches synthetic `mouse` pointermove events at the stale touch
// coordinates when a pinned chart grid scrolls underneath. Ignore mouse moves
// within this radius of the last touch point while touch-pinned so scrolling
// never downgrades a pin into hover, while real mouse motion takes over freely.
const SYNTHETIC_MOUSE_SLOP_PX = 4;
let lastTouchCoords: { x: number; y: number } | null = null;

function recordTouchCoords(x: number, y: number): void {
  lastTouchCoords = { x, y };
}

function isNearLastTouch(x: number, y: number): boolean {
  return (
    lastTouchCoords !== null &&
    Math.hypot(x - lastTouchCoords.x, y - lastTouchCoords.y) <=
      SYNTHETIC_MOUSE_SLOP_PX
  );
}

// Document-scoped touch tracker shared by mounted charts and outside-tap
// dismissal hooks: tracks active touch pointers across elements so a pinch
// spanning two charts (or a chart and background) bumps `multiTouchEpoch` and
// never pins a bucket, and so `suppressNextClick` waits for all fingers to
// lift before scheduling its next-task reset.
const activeTouchIds = new Set<number>();
let multiTouchEpoch = 0;
let touchTrackerSubscribers = 0;

function onTrackedTouchPointerDown(e: globalThis.PointerEvent): void {
  if (e.pointerType !== 'touch') return;
  recordTouchCoords(e.clientX, e.clientY);
  if (e.isPrimary === false) {
    activeTouchIds.add(e.pointerId);
    multiTouchEpoch += 1;
    return;
  }
  // A new primary touch always starts a fresh gesture; clearing any stale IDs
  // recovers cleanly if a prior browser gesture dropped pointerup/cancel.
  activeTouchIds.clear();
  activeTouchIds.add(e.pointerId);
}

function onTrackedTouchPointerMove(e: globalThis.PointerEvent): void {
  if (e.pointerType !== 'touch') return;
  recordTouchCoords(e.clientX, e.clientY);
}

function onTrackedTouchPointerEnd(e: globalThis.PointerEvent): void {
  if (e.pointerType !== 'touch') return;
  if (e.type === 'pointerup') {
    recordTouchCoords(e.clientX, e.clientY);
  }
  activeTouchIds.delete(e.pointerId);
}

function onTrackedWindowBlur(): void {
  activeTouchIds.clear();
}

function acquireTouchTracker(): () => void {
  if (touchTrackerSubscribers === 0) {
    document.addEventListener('pointerdown', onTrackedTouchPointerDown, true);
    document.addEventListener('pointermove', onTrackedTouchPointerMove, true);
    document.addEventListener('pointerup', onTrackedTouchPointerEnd, true);
    document.addEventListener('pointercancel', onTrackedTouchPointerEnd, true);
    window.addEventListener('blur', onTrackedWindowBlur);
  }
  touchTrackerSubscribers += 1;
  return () => {
    touchTrackerSubscribers -= 1;
    if (touchTrackerSubscribers === 0) {
      document.removeEventListener(
        'pointerdown',
        onTrackedTouchPointerDown,
        true,
      );
      document.removeEventListener(
        'pointermove',
        onTrackedTouchPointerMove,
        true,
      );
      document.removeEventListener('pointerup', onTrackedTouchPointerEnd, true);
      document.removeEventListener(
        'pointercancel',
        onTrackedTouchPointerEnd,
        true,
      );
      window.removeEventListener('blur', onTrackedWindowBlur);
      activeTouchIds.clear();
    }
  };
}

function hasOtherActiveTouches(releasedPointerId: number): boolean {
  if (activeTouchIds.size === 0) return false;
  return !(activeTouchIds.size === 1 && activeTouchIds.has(releasedPointerId));
}

/**
 * Dismisses a touch-pinned readout on Escape or on a genuine tap/click outside
 * `isInside`, while ignoring vertical scroll drags and multi-touch gestures so
 * users can scroll or zoom across charts without losing their pinned timestamp.
 */
export function useOutsideTapDismiss(
  enabled: boolean,
  isInside: (target: EventTarget | null) => boolean,
  onDismiss: () => void,
): void {
  const isInsideRef = useRef(isInside);
  isInsideRef.current = isInside;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!enabled) return;
    const releaseTouchTracker = acquireTouchTracker();
    let outsideStart: {
      pointerId: number;
      x: number;
      y: number;
    } | null = null;
    let suppressNextClick = false;
    let suppressResetTimer: ReturnType<typeof setTimeout> | undefined;
    const clearSuppressResetTimer = () => {
      if (suppressResetTimer !== undefined) {
        clearTimeout(suppressResetTimer);
        suppressResetTimer = undefined;
      }
    };
    const scheduleSuppressReset = () => {
      clearSuppressResetTimer();
      // Clear suppression on the next task once a gesture ends without a
      // click (e.g. a horizontal drag under `pan-y` or a multi-touch pinch),
      // so a later keyboard-driven outside click is never swallowed while a
      // synchronous stray click from the same pointerup still is.
      suppressResetTimer = setTimeout(() => {
        suppressResetTimer = undefined;
        suppressNextClick = false;
      }, 0);
    };
    const eventTarget = (e: Event): EventTarget | null =>
      e.composedPath?.()[0] ?? e.target;
    const onDocPointerDown = (e: globalThis.PointerEvent) => {
      clearSuppressResetTimer();
      if (e.isPrimary === false) {
        // Pinch-zoom or multi-touch gesture must never dismiss a pinned point.
        outsideStart = null;
        suppressNextClick = true;
        return;
      }
      if (isInsideRef.current(eventTarget(e))) {
        outsideStart = null;
        suppressNextClick = true;
        return;
      }
      suppressNextClick = false;
      // Unconditionally overwrite any prior start so a dropped pointerup
      // recovers immediately on the next primary press.
      outsideStart = {
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
      };
    };
    const onDocPointerMove = (e: globalThis.PointerEvent) => {
      if (!outsideStart || outsideStart.pointerId !== e.pointerId) return;
      if (
        Math.hypot(e.clientX - outsideStart.x, e.clientY - outsideStart.y) >
        TAP_MOVE_SLOP_PX
      ) {
        outsideStart = null;
        suppressNextClick = true;
      }
    };
    const onDocPointerCancel = (e: globalThis.PointerEvent) => {
      if (outsideStart?.pointerId === e.pointerId) {
        outsideStart = null;
      }
      if (!hasOtherActiveTouches(e.pointerId)) {
        clearSuppressResetTimer();
        // A cancelled sequence never produces a click — wherever it started —
        // so no suppression may survive once all touches end, or the next
        // keyboard-driven outside click would be swallowed.
        suppressNextClick = false;
      }
    };
    const onDocPointerUp = (e: globalThis.PointerEvent) => {
      if (outsideStart && outsideStart.pointerId === e.pointerId) {
        const moved = Math.hypot(
          e.clientX - outsideStart.x,
          e.clientY - outsideStart.y,
        );
        outsideStart = null;
        if (moved <= TAP_MOVE_SLOP_PX && !isInsideRef.current(eventTarget(e))) {
          suppressNextClick = true;
          scheduleSuppressReset();
          onDismissRef.current();
          return;
        }
      }
      if (suppressNextClick && !hasOtherActiveTouches(e.pointerId)) {
        scheduleSuppressReset();
      }
    };
    const onDocClick = (e: MouseEvent) => {
      clearSuppressResetTimer();
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      if (!isInsideRef.current(eventTarget(e))) {
        onDismissRef.current();
      }
    };
    const onDocKeyDown = (e: KeyboardEvent) => {
      // App's window-level Escape handler bails only on `defaultPrevented`, so
      // an unlock that does not mark the event would also close the whole
      // status panel. Leave IME-owned keys alone (same guard as App).
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229
      ) {
        return;
      }
      e.preventDefault();
      onDismissRef.current();
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('pointermove', onDocPointerMove, true);
    document.addEventListener('pointercancel', onDocPointerCancel, true);
    document.addEventListener('pointerup', onDocPointerUp, true);
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      clearSuppressResetTimer();
      releaseTouchTracker();
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('pointermove', onDocPointerMove, true);
      document.removeEventListener('pointercancel', onDocPointerCancel, true);
      document.removeEventListener('pointerup', onDocPointerUp, true);
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('keydown', onDocKeyDown);
    };
  }, [enabled]);
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

// Approx. tooltip height (time header + up to 3 series rows + padding) plus
// breathing room below a sticky timeline bar above the grid. When the plot top
// sits within this many px of its scroll/sticky top edge, flip below the plot.
const TOOLTIP_CLEARANCE_PX = 112;

/** Nearest scrollable ancestor — its top edge is what clips an upward tooltip
 *  (e.g. DialogShell's `overflow-y: auto` body). Null when none is found. */
function findScrollParent(el: Element): Element | null {
  let node: Element | null = el.parentElement;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

function defaultFormatTime(t: number): string {
  return new Date(t).toLocaleTimeString();
}

/** Compact window-span label for the x-axis (e.g. `45s`, `15m`, `2h 10m`, `7d`). */
export function formatTimeSpan(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return remSeconds > 0 && totalMinutes < 10
      ? `${totalMinutes}m ${remSeconds}s`
      : `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 && days < 3 ? `${days}d ${remHours}h` : `${days}d`;
}

/**
 * Dependency-free inline-SVG line chart for the Daemon Status dashboard. Draws
 * one or more equal-length series on a shared, zero-based y-axis, with a hover
 * / touch-tap cursor that reads out each series' value and the bucket time at
 * that point. Kept deliberately small rather than pulling a charting lib into
 * the self-contained, CSP-strict `serve --web` bundle.
 */
export function SvgLineChart({
  series,
  timestamps,
  format = (v) => String(Math.round(v)),
  formatTime = defaultFormatTime,
  zeroBased = true,
  ariaLabel,
  peakLabel = 'peak',
  syncedIndex,
  syncedPinned = false,
  showTooltip = true,
  onActiveIndexChange,
}: SvgLineChartProps) {
  const chartRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [localSelection, setLocalSelection] = useState<{
    index: number;
    mode: ChartInteractionMode;
  } | null>(null);
  // Flip the tooltip below the cursor near a scroll container's top edge.
  const [tooltipBelow, setTooltipBelow] = useState(false);
  // Measured px nudge that keeps the centred readout inside the plot.
  const [tooltipShiftPx, setTooltipShiftPx] = useState(0);
  const tooltipRef = useRef<HTMLDivElement>(null);
  // Nearest scroll container, resolved once on first interaction (undefined =
  // not yet looked up; null = none found).
  const scrollParentRef = useRef<Element | null | undefined>(undefined);
  const touchStartRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    multiTouchEpoch: number;
  } | null>(null);

  useEffect(() => acquireTouchTracker(), []);

  const isControlled = syncedIndex !== undefined;

  const { paths, maxV, maxLen, min, span } = useMemo(() => {
    const len = series.reduce((m, s) => Math.max(m, s.values.length), 0);
    let max = 0;
    let lo = zeroBased ? 0 : Number.POSITIVE_INFINITY;
    for (const s of series) {
      for (const v of s.values) {
        if (!Number.isFinite(v)) continue;
        if (v > max) max = v;
        if (v < lo) lo = v;
      }
    }
    if (!Number.isFinite(lo)) lo = 0;
    // Flat/all-zero series: a unit span avoids /0 and pins the line to the
    // baseline instead of NaN.
    const range = max - lo || 1;
    const xFn = (i: number): number =>
      len <= 1 ? PAD + INNER_W / 2 : PAD + (i / (len - 1)) * INNER_W;
    const yFn = (v: number): number =>
      PAD + INNER_H - ((finiteOr(v, lo) - lo) / range) * INNER_H;
    const built = series.map((s) => {
      const d = s.values
        .map(
          (v, i) =>
            `${i === 0 ? 'M' : 'L'}${xFn(i).toFixed(1)},${yFn(v).toFixed(1)}`,
        )
        .join(' ');
      const lastIdx = s.values.length - 1;
      const dot =
        lastIdx >= 0
          ? { cx: xFn(lastIdx), cy: yFn(s.values[lastIdx]), color: s.color }
          : undefined;
      return { key: s.label, d, color: s.color, dot };
    });
    return { paths: built, maxV: max, maxLen: len, min: lo, span: range };
  }, [series, zeroBased]);

  const hasData = maxLen > 0;
  const rawActive = isControlled
    ? syncedIndex
    : (localSelection?.index ?? null);
  const active =
    rawActive != null && rawActive >= 0 && rawActive < maxLen
      ? rawActive
      : null;
  const isPinned = isControlled
    ? Boolean(syncedPinned && active != null)
    : localSelection?.mode === 'pin' && active != null;
  // Read by the stable placement callback so it measures the current bucket.
  const activeRef = useRef<number | null>(active);
  activeRef.current = active;
  const maxLenRef = useRef(maxLen);
  maxLenRef.current = maxLen;
  // Last hover bucket this chart reported, so a same-bucket sweep stays quiet.
  // Clear while idle or touch-pinned so a real mouse moving onto the same
  // bucket after a pin always takes over as hover.
  const lastHoverIdxRef = useRef<number | null>(null);
  if (active == null || isPinned) {
    lastHoverIdxRef.current = null;
  }

  // Match the controlled eviction rule: if a standalone series shrinks past a
  // pinned/hovered bucket, clear `localSelection` so later regrowing data
  // cannot silently resurrect a stale pin.
  useEffect(() => {
    if (!isControlled && localSelection && localSelection.index >= maxLen) {
      lastHoverIdxRef.current = null;
      setLocalSelection(null);
    }
  }, [isControlled, localSelection, maxLen]);

  // Standalone (uncontrolled) touch pin dismissal: an outside tap/click or
  // Escape clears the locked point, while scrolling the page keeps it locked.
  useOutsideTapDismiss(
    !isControlled && isPinned,
    (target) =>
      target instanceof Node && Boolean(chartRef.current?.contains(target)),
    () => setLocalSelection(null),
  );

  // Recomputed on hover/pin only; cheap and keeps the memo above dependency-light.
  const xAt = (i: number): number =>
    maxLen <= 1 ? PAD + INNER_W / 2 : PAD + (i / (maxLen - 1)) * INNER_W;
  const yAt = (v: number): number =>
    PAD + INNER_H - ((finiteOr(v, min) - min) / span) * INNER_H;

  const syncTooltipPlacement = useCallback((): void => {
    const svg = svgRef.current;
    if (!svg) return;
    // Flip the tooltip below the plot when the plot top is too close to its
    // scroll container's top edge (or a sticky timeline bar inside it) for the
    // upward tooltip to clear without overlapping or clipping.
    if (scrollParentRef.current === undefined) {
      scrollParentRef.current = findScrollParent(svg);
    }
    const scroller = scrollParentRef.current;
    let clipTop = scroller ? scroller.getBoundingClientRect().top : 0;
    const stickyHeader = (scroller ?? document).querySelector(
      '[data-chart-sticky-header]',
    );
    if (stickyHeader) {
      clipTop = Math.max(clipTop, stickyHeader.getBoundingClientRect().bottom);
    }
    const rect = svg.getBoundingClientRect();
    setTooltipBelow(rect.top - clipTop < TOOLTIP_CLEARANCE_PX);
    // Centre the readout on the cursor, then clamp by its measured half-width so
    // a wide `nowrap` box still fits inside a narrow plot. Without layout
    // measurements (jsdom) the nudge is 0 and the box stays simply centred.
    const tip = tooltipRef.current;
    const idx = activeRef.current;
    const len = maxLenRef.current;
    if (!tip || idx == null || len <= 1 || rect.width === 0) {
      setTooltipShiftPx(0);
      return;
    }
    const half = Math.min(
      tip.getBoundingClientRect().width / 2,
      rect.width / 2,
    );
    const cursorPx = (idx / (len - 1)) * rect.width;
    const centre = Math.min(Math.max(cursorPx, half), rect.width - half);
    setTooltipShiftPx(Math.round(centre - cursorPx));
  }, []);

  // Measure flip and horizontal edge clamp synchronously before paint so
  // jumping between edge buckets never flashes an un-clamped frame.
  useLayoutEffect(() => {
    if (active == null || !showTooltip) return;
    syncTooltipPlacement();
  }, [active, maxLen, showTooltip, syncTooltipPlacement]);

  // Re-evaluate upward/downward flip while a tooltip is visible so scrolling a
  // touch-pinned chart toward the sticky bar flips cleanly regardless of which
  // ancestor container scrolls.
  useEffect(() => {
    if (active == null || !showTooltip) return;
    const onScroll = (e: Event) => {
      const svg = svgRef.current;
      if (!svg) return;
      if (
        e.target === document ||
        (e.target instanceof Node && e.target.contains(svg))
      ) {
        syncTooltipPlacement();
      }
    };
    document.addEventListener('scroll', onScroll, {
      capture: true,
      passive: true,
    });
    window.addEventListener('resize', syncTooltipPlacement, { passive: true });
    return () => {
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', syncTooltipPlacement);
    };
  }, [active, showTooltip, syncTooltipPlacement]);

  const resolveBucketIndex = (clientX: number): number | null => {
    const svg = svgRef.current;
    if (!svg || maxLen === 0) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width === 0) return null;
    // Invert `xAt(i) = PAD + (i / (maxLen - 1)) * INNER_W` over `VIEW_W` so
    // tapping or hovering edge dots on full 180-bucket windows lands on the
    // exact bucket under the pointer instead of drifting inward.
    const rel = (((clientX - rect.left) / rect.width) * VIEW_W - PAD) / INNER_W;
    return Math.max(0, Math.min(maxLen - 1, Math.round(rel * (maxLen - 1))));
  };

  const handlePointerDown = (e: PointerEvent<SVGSVGElement>): void => {
    if (e.pointerType !== 'touch') return;
    recordTouchCoords(e.clientX, e.clientY);
    if (e.isPrimary === false) {
      // Multi-touch (e.g. pinch-zoom) must not pin a bucket on finger release.
      touchStartRef.current = null;
      return;
    }
    // Unconditionally overwrite any prior start so a dropped pointerup
    // recovers immediately on the next primary press; stamp `multiTouchEpoch`
    // so a second finger landing on any other chart or background cancels it.
    touchStartRef.current = {
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      multiTouchEpoch,
    };
  };

  const handlePointerMove = (e: PointerEvent<SVGSVGElement>): void => {
    if (e.pointerType === 'touch') {
      recordTouchCoords(e.clientX, e.clientY);
      // Let touch-action: pan-y pinch-zoom drive native vertical scrolling and
      // zoom cleanly without flashing hover readouts or pinning on release.
      const start = touchStartRef.current;
      if (
        start &&
        start.pointerId === e.pointerId &&
        Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_MOVE_SLOP_PX
      ) {
        touchStartRef.current = null;
      }
      return;
    }
    if (isPinned && isNearLastTouch(e.clientX, e.clientY)) {
      return;
    }
    lastTouchCoords = null;
    const idx = resolveBucketIndex(e.clientX);
    if (idx === null) return;
    // A sweep inside one bucket must not notify the parent or measure tooltip
    // placement on every pixel: in a synced grid that would re-render and
    // re-path all peer charts on every mouse event.
    if (lastHoverIdxRef.current === idx) return;
    lastHoverIdxRef.current = idx;
    if (!isControlled) {
      setLocalSelection({ index: idx, mode: 'hover' });
    }
    onActiveIndexChange?.(idx, 'hover');
  };

  const handlePointerCancel = (e: PointerEvent<SVGSVGElement>): void => {
    if (
      e.pointerType === 'touch' &&
      touchStartRef.current?.pointerId === e.pointerId
    ) {
      touchStartRef.current = null;
    }
  };

  const handlePointerUp = (e: PointerEvent<SVGSVGElement>): void => {
    if (e.pointerType !== 'touch') return;
    recordTouchCoords(e.clientX, e.clientY);
    const start = touchStartRef.current;
    if (start?.pointerId === e.pointerId) {
      touchStartRef.current = null;
    }
    if (!start || start.pointerId !== e.pointerId) return;
    if (start.multiTouchEpoch !== multiTouchEpoch) return;
    if (
      Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_MOVE_SLOP_PX
    ) {
      return;
    }
    const idx = resolveBucketIndex(e.clientX);
    if (idx === null) return;
    lastHoverIdxRef.current = null;
    if (isPinned && showTooltip && active === idx) {
      if (!isControlled) setLocalSelection(null);
      onActiveIndexChange?.(null, 'pin');
      return;
    }
    if (!isControlled) {
      setLocalSelection({ index: idx, mode: 'pin' });
    }
    onActiveIndexChange?.(idx, 'pin');
  };

  const handlePointerLeave = (e: PointerEvent<SVGSVGElement>): void => {
    // Touch lift dispatches pointerleave right after pointerup; never dismiss
    // a touch-pinned readout on leave.
    if (e.pointerType === 'touch') return;
    lastHoverIdxRef.current = null;
    if (isPinned) return;
    if (isControlled) {
      // Leaving one chart of a synced grid is not leaving the grid: the browser
      // dispatches this before the next chart's pointermove, so clearing here
      // would blank every peer cursor and flash the bar back to Live mid-sweep.
      // The grid container owns the hover clear.
      return;
    }
    setLocalSelection(null);
    onActiveIndexChange?.(null, 'hover');
  };

  const cursorX = active != null ? xAt(active) : 0;
  // Anchor the readout at the cursor and centre it on that anchor; the measured
  // clamp below keeps the box inside the plot at both edges. Scaling the offset
  // by position instead would drift the box off the bucket it describes.
  const tooltipLeftPct =
    active != null && maxLen > 1 ? (active / (maxLen - 1)) * 100 : 50;

  const timeRange = useMemo(() => {
    if (!hasData || !timestamps || timestamps.length === 0) return null;
    const lastIdx = Math.min(timestamps.length, maxLen) - 1;
    const startTs = timestamps[0];
    const endTs = timestamps[lastIdx];
    if (
      startTs === undefined ||
      endTs === undefined ||
      !Number.isFinite(startTs) ||
      !Number.isFinite(endTs)
    ) {
      return null;
    }
    if (lastIdx === 0 || maxLen <= 1) {
      return { single: true as const, startLabel: formatTime(startTs) };
    }
    return {
      single: false as const,
      startLabel: formatTime(startTs),
      endLabel: formatTime(endTs),
      spanLabel: formatTimeSpan(endTs - startTs),
    };
  }, [hasData, timestamps, maxLen, formatTime]);

  return (
    <div
      ref={chartRef}
      className={styles.chart}
      data-chart-active-index={active != null ? String(active) : undefined}
      data-chart-pinned={isPinned ? 'true' : undefined}
    >
      <div className={styles.plot}>
        <svg
          ref={svgRef}
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={ariaLabel}
          className={styles.svg}
          data-chart-interactive=""
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={handlePointerLeave}
        >
          <line
            x1={PAD}
            y1={VIEW_H - PAD}
            x2={VIEW_W - PAD}
            y2={VIEW_H - PAD}
            className={styles.axis}
            vectorEffect="non-scaling-stroke"
          />
          {paths.map((p) => (
            <path
              key={p.key}
              d={p.d}
              fill="none"
              stroke={p.color}
              strokeWidth={1.5}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {/* Active cursor: a vertical time line plus a highlighted dot on each
              series at the active bucket. Rendered when hovered, pinned, or
              externally synchronized. */}
          {active != null && (
            <>
              <line
                x1={cursorX}
                y1={PAD}
                x2={cursorX}
                y2={VIEW_H - PAD}
                className={styles.cursor}
                data-chart-cursor=""
                vectorEffect="non-scaling-stroke"
              />
              {series.map((s) =>
                active < s.values.length &&
                Number.isFinite(s.values[active]) ? (
                  <circle
                    key={`${s.label}-hover`}
                    cx={cursorX}
                    cy={yAt(s.values[active])}
                    r={2.5}
                    fill={s.color}
                    data-chart-active-dot=""
                    vectorEffect="non-scaling-stroke"
                  />
                ) : null,
              )}
            </>
          )}
          {active == null &&
            paths.map((p) =>
              p.dot ? (
                <circle
                  key={`${p.key}-dot`}
                  cx={p.dot.cx}
                  cy={p.dot.cy}
                  r={2}
                  fill={p.dot.color}
                  vectorEffect="non-scaling-stroke"
                />
              ) : null,
            )}
        </svg>
        {active != null && showTooltip && (
          <div
            ref={tooltipRef}
            className={`${styles.tooltip} ${
              tooltipBelow ? styles.tooltipBelow : ''
            }`}
            style={{
              left: `${tooltipLeftPct}%`,
              transform: `translateX(-50%) translateX(${tooltipShiftPx}px)`,
            }}
            data-tooltip-below={tooltipBelow ? 'true' : 'false'}
            role="tooltip"
          >
            {timestamps &&
              timestamps[active] != null &&
              Number.isFinite(timestamps[active]) && (
                <div className={styles.tooltipTime}>
                  {formatTime(timestamps[active])}
                </div>
              )}
            {series.map((s) =>
              active < s.values.length && Number.isFinite(s.values[active]) ? (
                <div key={s.label} className={styles.tooltipRow}>
                  <svg
                    className={styles.swatch}
                    viewBox="0 0 8 8"
                    aria-hidden="true"
                  >
                    <rect width="8" height="8" rx="1.5" fill={s.color} />
                  </svg>
                  <span className={styles.tooltipLabel}>{s.label}</span>
                  <span className={styles.tooltipValue}>
                    {format(s.values[active])}
                  </span>
                </div>
              ) : null,
            )}
          </div>
        )}
      </div>
      {timeRange && (
        <div
          className={`${styles.timeAxis} ${
            timeRange.single ? styles.timeAxisSingle : ''
          }`}
          data-chart-time-axis=""
        >
          <span className={styles.timeTick}>{timeRange.startLabel}</span>
          {!timeRange.single && (
            <>
              {timeRange.spanLabel && (
                <span className={styles.timeSpan}>{timeRange.spanLabel}</span>
              )}
              <span className={styles.timeTick}>{timeRange.endLabel}</span>
            </>
          )}
        </div>
      )}
      <div className={styles.legend}>
        {series.map((s) => {
          // Only swap legend values to the active bucket in controlled synced
          // mode (where peer charts hide their floating tooltip). Standalone
          // consumers like UsageDashboardTab keep the stable latest readout in
          // the legend while their floating tooltip shows the hovered point.
          const showActiveLegend = active != null && isControlled;
          const displayed = showActiveLegend
            ? active < s.values.length
              ? s.values[active]
              : undefined
            : s.values.length
              ? s.values[s.values.length - 1]
              : undefined;
          return (
            <span key={s.label} className={styles.legendItem}>
              <svg
                className={styles.swatch}
                viewBox="0 0 8 8"
                aria-hidden="true"
              >
                <rect width="8" height="8" rx="1.5" fill={s.color} />
              </svg>
              <span className={styles.legendLabel}>{s.label}</span>
              {displayed !== undefined && Number.isFinite(displayed) && (
                <span
                  className={`${styles.legendValue} ${
                    showActiveLegend ? styles.legendValueActive : ''
                  }`}
                  data-chart-value-mode={showActiveLegend ? 'active' : 'latest'}
                >
                  {format(displayed)}
                </span>
              )}
            </span>
          );
        })}
        {hasData && (
          <span className={styles.peak}>{`${peakLabel} ${format(maxV)}`}</span>
        )}
      </div>
    </div>
  );
}
