export const SIDEBAR_NARROW_COLUMN_WIDTH = 280;
export const SIDEBAR_ULTRA_NARROW_HOST_WIDTH = 280;

/**
 * Mirrors the `0.85` factor of `.sidebar.mobileOpen` under
 * `@media (pointer: coarse)`. The base rule uses `0.7`, but the only consumer of
 * `data-narrow` lives inside that coarse block, so the coarse factor decides it.
 */
export const MOBILE_DRAWER_WIDTH_RATIO = 0.85;
/**
 * Both layouts pad the session column 12px per inline side: `.sidebar` itself
 * in the plain layout, and `.railLayout .homeColumn` once `.railLayout` zeroes
 * the aside's own padding.
 */
export const SIDEBAR_COLUMN_HORIZONTAL_PADDING = 24;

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
 * Computes the effective usable width of the open drawer's main session column
 * by mirroring the stylesheet's drawer clamp
 * `clamp(min(--min-width, 100%), container * 0.85, --max-width)`, then
 * subtracting the navigation rail and the column's inline padding.
 *
 * Drawer-only on purpose: a docked sidebar is `min(--sidebar-width, container /
 * 2)` wide, not the host width, and nothing consumes a docked answer — every
 * `[data-narrow]` rule is scoped under `.sidebar.mobileOpen`. Returning
 * `undefined` when the drawer is closed keeps the predicate from publishing a
 * width it does not model.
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
    !mobileOpen ||
    hostWidth === undefined ||
    !Number.isFinite(hostWidth) ||
    hostWidth <= 0
  ) {
    return undefined;
  }
  const drawerWidth = Math.max(
    Math.min(drawerMinWidth, hostWidth),
    Math.min(hostWidth * MOBILE_DRAWER_WIDTH_RATIO, drawerMaxWidth),
  );
  const columnWidth = railLayout
    ? Math.max(0, drawerWidth - railWidth)
    : drawerWidth;
  return Math.max(0, columnWidth - SIDEBAR_COLUMN_HORIZONTAL_PADDING);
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

/**
 * Sole owner of the rail-hint decision. Pointer capability is deliberately not
 * an input: a coarse-pointer host with a docked rail still has mouse and
 * keyboard users, and `pointerType` / `:focus-visible` already separate them
 * from taps. Only an open drawer suppresses the hint outright.
 */
export function shouldShowRailNavigationHint(options: {
  mobileOpen: boolean;
  trigger: 'pointer' | 'focus';
  pointerType?: string;
  button: HTMLButtonElement | null;
  suppressed: boolean;
}): boolean {
  const { mobileOpen, trigger, pointerType, button, suppressed } = options;
  if (mobileOpen || !button || suppressed) return false;
  // The host owns the action’s popover and keyboard hints.
  if (button.closest('[data-web-shell-rail-action]')) return false;
  if (trigger === 'pointer') {
    return pointerType !== 'touch';
  }
  return matchesFocusVisible(button);
}
