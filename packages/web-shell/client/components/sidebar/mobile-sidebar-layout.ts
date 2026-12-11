export const SIDEBAR_NARROW_COLUMN_WIDTH = 280;
export const SIDEBAR_ULTRA_NARROW_HOST_WIDTH = 280;

/**
 * Mirrors the `0.85` factor of `.sidebar.mobileOpen` under
 * `@media (pointer: coarse)`. The base rule uses `0.7`, but the only consumer of
 * `data-narrow` lives inside that coarse block, so the coarse factor decides it.
 */
export const MOBILE_DRAWER_WIDTH_RATIO = 0.85;
/** `.railLayout .homeColumn` pads 12px on each inline side. */
export const RAIL_COLUMN_HORIZONTAL_PADDING = 24;

export interface EffectiveSidebarColumnOptions {
  containerWidth?: number;
  viewportWidth?: number;
  mobileOpen: boolean;
  railLayout: boolean;
  railWidth: number;
  /** Resolved `--web-shell-sidebar-min-width`, including the rail when shown. */
  drawerMinWidth: number;
  /** Resolved `--web-shell-sidebar-max-width` (window-scaled, 420px floor). */
  drawerMaxWidth: number;
}

/**
 * Computes the effective usable width of the sidebar's main session column by
 * mirroring the stylesheet's drawer clamp
 * `clamp(min(--min-width, 100%), container * 0.85, --max-width)`, then
 * subtracting the navigation rail and the home column's inline padding.
 */
export function computeEffectiveSidebarColumnWidth({
  containerWidth,
  viewportWidth,
  mobileOpen,
  railLayout,
  railWidth,
  drawerMinWidth,
  drawerMaxWidth,
}: EffectiveSidebarColumnOptions): number | undefined {
  const hostWidth = containerWidth ?? viewportWidth;
  if (
    hostWidth === undefined ||
    !Number.isFinite(hostWidth) ||
    hostWidth <= 0
  ) {
    return undefined;
  }
  const drawerWidth = mobileOpen
    ? Math.max(
        Math.min(drawerMinWidth, hostWidth),
        Math.min(hostWidth * MOBILE_DRAWER_WIDTH_RATIO, drawerMaxWidth),
      )
    : hostWidth;
  const columnWidth = railLayout
    ? Math.max(0, drawerWidth - railWidth)
    : drawerWidth;
  return mobileOpen && railLayout
    ? Math.max(0, columnWidth - RAIL_COLUMN_HORIZONTAL_PADDING)
    : columnWidth;
}

export function isNarrowSidebarColumn(
  options: EffectiveSidebarColumnOptions & { narrowViewport?: boolean },
): boolean {
  if (options.narrowViewport) return true;
  const effectiveWidth = computeEffectiveSidebarColumnWidth(options);
  return (
    effectiveWidth !== undefined &&
    effectiveWidth <= SIDEBAR_NARROW_COLUMN_WIDTH
  );
}

export function isUltraNarrowSidebarHost(
  containerWidth: number | undefined,
  narrowViewport: boolean,
): boolean {
  return (
    narrowViewport ||
    (containerWidth !== undefined &&
      containerWidth <= SIDEBAR_ULTRA_NARROW_HOST_WIDTH)
  );
}

export function matchesFocusVisible(element: Element): boolean {
  try {
    return element.matches(':focus-visible');
  } catch {
    return false;
  }
}

export function shouldShowRailNavigationHint(options: {
  mobileOpen: boolean;
  isTouchActions: boolean;
  trigger: 'pointer' | 'focus';
  pointerType?: string;
  button: HTMLButtonElement | null;
  suppressed: boolean;
}): boolean {
  const {
    mobileOpen,
    isTouchActions,
    trigger,
    pointerType,
    button,
    suppressed,
  } = options;
  if (mobileOpen || isTouchActions || !button || suppressed) return false;
  if (trigger === 'pointer') {
    return pointerType !== 'touch';
  }
  return matchesFocusVisible(button);
}
