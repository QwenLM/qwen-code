export const SIDEBAR_NARROW_COLUMN_WIDTH = 280;
export const SIDEBAR_ULTRA_NARROW_HOST_WIDTH = 280;

const MOBILE_DRAWER_WIDTH_RATIO = 0.85;
const MOBILE_DRAWER_EDGE_INSET = 48;
const MOBILE_DRAWER_MAX_WIDTH = 340;
const MOBILE_RAIL_COLUMN_HORIZONTAL_PADDING = 24;

export interface EffectiveSidebarColumnOptions {
  containerWidth?: number;
  viewportWidth?: number;
  mobileOpen: boolean;
  railLayout: boolean;
  railWidth: number;
}

/**
 * Computes the effective usable width of the sidebar's main session column
 * after accounting for the mobile drawer clamp (`min(85%, 100% - 48px, 340px)`),
 * the 56px navigation rail when `railLayout` is active, and the home column's
 * horizontal padding in the mobile drawer.
 */
export function computeEffectiveSidebarColumnWidth({
  containerWidth,
  viewportWidth,
  mobileOpen,
  railLayout,
  railWidth,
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
    ? Math.min(
        hostWidth * MOBILE_DRAWER_WIDTH_RATIO,
        Math.max(0, hostWidth - MOBILE_DRAWER_EDGE_INSET),
        MOBILE_DRAWER_MAX_WIDTH,
      )
    : hostWidth;
  const columnWidth = railLayout
    ? Math.max(0, drawerWidth - railWidth)
    : drawerWidth;
  return mobileOpen && railLayout
    ? Math.max(0, columnWidth - MOBILE_RAIL_COLUMN_HORIZONTAL_PADDING)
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
