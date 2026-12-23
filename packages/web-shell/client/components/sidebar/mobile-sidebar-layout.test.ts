import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_DRAWER_WIDTH_RATIO,
  SIDEBAR_COLUMN_HORIZONTAL_PADDING,
  computeEffectiveSidebarColumnWidth,
  isNarrowSidebarColumn,
  isUltraNarrowSidebarHost,
  shouldShowRailNavigationHint,
} from './mobile-sidebar-layout';

// The drawer clamps to the resolved CSS custom properties: a 220px floor plus
// the 56px rail, and the window-scaled cap whose own floor is 420px. These are
// also the stylesheet's own fallback literals, pinned below.
const RAIL_WIDTH = 56;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH_FLOOR = 420;
const DRAWER_MIN = SIDEBAR_MIN_WIDTH + RAIL_WIDTH;
const DRAWER_MAX = SIDEBAR_MAX_WIDTH_FLOOR;

function columnWidth(containerWidth: number, mobileOpen = true) {
  return computeEffectiveSidebarColumnWidth({
    containerWidth,
    mobileOpen,
    railLayout: true,
    railWidth: RAIL_WIDTH,
    drawerMinWidth: DRAWER_MIN,
    drawerMaxWidth: DRAWER_MAX,
  });
}

function narrow(containerWidth: number, mobileOpen = true) {
  return isNarrowSidebarColumn({
    containerWidth,
    mobileOpen,
    railLayout: true,
    railWidth: RAIL_WIDTH,
    drawerMinWidth: DRAWER_MIN,
    drawerMaxWidth: DRAWER_MAX,
  });
}

/** A plain drawer has no rail, so its floor carries no rail width either. */
function plainDrawer(containerWidth: number) {
  return {
    containerWidth,
    mobileOpen: true,
    railLayout: false,
    railWidth: 0,
    drawerMinWidth: SIDEBAR_MIN_WIDTH,
    drawerMaxWidth: DRAWER_MAX,
  } as const;
}

/**
 * Splits a padding shorthand into its top-level components, keeping `calc()`
 * and `var()` intact. A three-value shorthand is `block-start inline block-end`,
 * so the inline padding is component 1 — not the last one.
 */
function paddingComponents(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth++;
    else if (char === ')') depth--;
    if (depth === 0 && /\s/.test(char)) {
      if (current) parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

describe('mobile-sidebar-layout', () => {
  it('mirrors the stylesheet drawer clamp, including its min-width floor', () => {
    // iPhone 13: 85% of 390 = 331.5 sits above the 276px floor, below the cap.
    expect(columnWidth(390)).toBe(331.5 - RAIL_WIDTH - 24);
    // iPhone SE: 85% of 320 = 272 falls BELOW the 276px floor, so the clamp
    // raises the drawer to 276 (the aside width measured in Chromium/WebKit).
    expect(columnWidth(320)).toBe(276 - RAIL_WIDTH - 24);
    // A host narrower than the floor clamps the floor to the host itself.
    expect(columnWidth(240)).toBe(240 - RAIL_WIDTH - 24);
    // Wide hosts hit the cap instead of growing without bound.
    expect(columnWidth(1280)).toBe(DRAWER_MAX - RAIL_WIDTH - 24);
    // Drawer-only: a docked sidebar is min(--sidebar-width, container / 2)
    // wide, not the host width, and no caller consumes a docked answer. The
    // predicate must decline rather than publish a width it does not model.
    expect(columnWidth(1280, false)).toBeUndefined();
    expect(columnWidth(390, false)).toBeUndefined();
  });

  it('keeps 320/390px phone drawers narrow but not 430px+ drawers', () => {
    expect(narrow(320)).toBe(true);
    expect(narrow(390)).toBe(true);
    // 85% of 430 = 365.5 -> column 285.5, above the 280px threshold. A model
    // that capped the drawer at 340px would wrongly report narrow here.
    expect(columnWidth(430)).toBeCloseTo(285.5, 5);
    expect(narrow(430)).toBe(false);
    expect(narrow(500)).toBe(false);
    expect(narrow(1280, false)).toBe(false);
  });

  it('subtracts the column padding in a plain drawer too, so 330-357px hosts stay narrow', () => {
    // `.sidebar` itself pads 12px per side when no rail zeroes it, so a 344px
    // host paints a 268.4px column, not 292.4px.
    expect(computeEffectiveSidebarColumnWidth(plainDrawer(344))).toBeCloseTo(
      344 * MOBILE_DRAWER_WIDTH_RATIO - SIDEBAR_COLUMN_HORIZONTAL_PADDING,
      5,
    );
    expect(isNarrowSidebarColumn(plainDrawer(344))).toBe(true);
    for (let host = 330; host <= 357; host++) {
      expect(isNarrowSidebarColumn(plainDrawer(host)), `host ${host}`).toBe(
        true,
      );
    }
    expect(isNarrowSidebarColumn(plainDrawer(358))).toBe(false);
  });

  it('lets the narrow-viewport flag override a wide or absent measured container', () => {
    // The host width lives in a useState<number>() upstream, so it is undefined
    // on first render and the resize listener refreshes only the viewport
    // fields. Without this override a <=280px viewport whose container is still
    // unmeasured (or stale-wide) would never classify as narrow.
    const base = {
      mobileOpen: true,
      railLayout: false,
      railWidth: 0,
      drawerMinWidth: SIDEBAR_MIN_WIDTH,
      drawerMaxWidth: DRAWER_MAX,
    } as const;
    for (const containerWidth of [undefined, 1280]) {
      expect(
        isNarrowSidebarColumn({
          ...base,
          containerWidth,
          narrowViewport: true,
        }),
        `container ${containerWidth}`,
      ).toBe(true);
      expect(
        isNarrowSidebarColumn({
          ...base,
          containerWidth,
          narrowViewport: false,
        }),
        `container ${containerWidth} flag off`,
      ).toBe(false);
    }
  });

  it('reserves ultra-narrow controls for <=280px hosts only', () => {
    for (const width of [320, 390, 430]) {
      expect(isUltraNarrowSidebarHost(width, false)).toBe(false);
    }
    expect(isUltraNarrowSidebarHost(260, false)).toBe(true);
    expect(isUltraNarrowSidebarHost(280, false)).toBe(true);
    expect(isUltraNarrowSidebarHost(undefined, true)).toBe(true);
  });

  it('falls back to viewportWidth and rejects unusable widths', () => {
    expect(
      isNarrowSidebarColumn({
        viewportWidth: 390,
        mobileOpen: true,
        railLayout: true,
        railWidth: RAIL_WIDTH,
        drawerMinWidth: DRAWER_MIN,
        drawerMaxWidth: DRAWER_MAX,
      }),
    ).toBe(true);
    for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(columnWidth(bad)).toBeUndefined();
    }
    expect(
      computeEffectiveSidebarColumnWidth({
        mobileOpen: true,
        railLayout: true,
        railWidth: RAIL_WIDTH,
        drawerMinWidth: DRAWER_MIN,
        drawerMaxWidth: DRAWER_MAX,
      }),
    ).toBeUndefined();
  });

  it('keeps its layout constants in sync with both stylesheet clamps and both padded layouts', () => {
    const css = readFileSync(
      new URL('./WebShellSidebar.module.css', import.meta.url),
      'utf8',
    );
    const coarseBlock =
      /@media\s+\(pointer:\s*coarse\)\s*\{\s*\.sidebar\.mobileOpen\s*\{([\s\S]*?)\}/.exec(
        css,
      );
    expect(coarseBlock, 'coarse mobile drawer rule missing').not.toBeNull();
    const body = coarseBlock![1];
    // Both `width` and `min-width` clamp the drawer; reading only the first
    // would let the min-width factor drift without failing.
    const clamps = [...body.matchAll(/clamp\(([\s\S]*?)\)\s*;/g)].map((m) =>
      m[1].replace(/\s+/g, ' '),
    );
    expect(clamps.length, 'expected width and min-width clamps').toBe(2);
    for (const clamp of clamps) {
      const factor = /\*\s*([\d.]+)\)/.exec(clamp);
      expect(Number(factor?.[1])).toBe(MOBILE_DRAWER_WIDTH_RATIO);
      expect(clamp).toContain(
        `var(--web-shell-sidebar-min-width, ${SIDEBAR_MIN_WIDTH}px)`,
      );
      expect(clamp).toContain(
        `var(--web-shell-sidebar-max-width, ${SIDEBAR_MAX_WIDTH_FLOOR}px)`,
      );
      expect(clamp).toContain('100%');
    }
    expect(body).toContain('--web-shell-sidebar-container-width');

    // Both layouts pad the column; `.railLayout` zeroes the aside's own padding
    // and moves it onto `.homeColumn`.
    for (const selector of ['.sidebar', '.railLayout .homeColumn']) {
      const rule = new RegExp(
        `${selector.replace(/[.]/g, '\\.')}\\s*\\{([\\s\\S]*?)\\}`,
      ).exec(css);
      expect(rule, `${selector} rule missing`).not.toBeNull();
      const padding = /padding:\s*([^;]+);/.exec(rule![1]);
      expect(padding, `${selector} padding missing`).not.toBeNull();
      const parts = paddingComponents(padding![1]);
      expect(parts.length, `${selector} shorthand shape`).toBe(3);
      expect(Number(parts[1].replace('px', '')) * 2).toBe(
        SIDEBAR_COLUMN_HORIZONTAL_PADDING,
      );
    }

    // The reset is what makes the two padded layouts mutually exclusive: with
    // it gone the rail drawer pads 48px while the model still subtracts 24px,
    // over-reporting the column by a full 24px. Anchored at line start so a
    // commented-out declaration cannot satisfy the guard.
    const railReset = /^\.railLayout\s*\{([^}]*)\}/m.exec(css);
    expect(railReset, '.railLayout rule missing').not.toBeNull();
    expect(/padding:\s*([^;]+);/.exec(railReset![1])?.[1].trim()).toBe('0');
  });

  it('leaves mouse and keyboard hints to the host rail action', () => {
    const button = {
      matches: (selector: string) => selector === ':focus-visible',
      closest: (selector: string) =>
        selector === '[data-web-shell-rail-action]' ? {} : null,
    } as unknown as HTMLButtonElement;
    const options = { mobileOpen: false, button, suppressed: false };
    expect(
      shouldShowRailNavigationHint({
        ...options,
        trigger: 'pointer',
        pointerType: 'mouse',
      }),
    ).toBe(false);
    expect(shouldShowRailNavigationHint({ ...options, trigger: 'focus' })).toBe(
      false,
    );
  });

  it('lets the drawer suppress rail hints, keeping mouse and keyboard paths on coarse hosts', () => {
    // Selector-aware on purpose: a zero-arg `() => true` cannot tell
    // ':focus-visible' from ':focus', and relaxing the source to ':focus' would
    // let programmatic focus restored after a menu closes pin the hint on a
    // mouse host, with no pointer entry to clear it.
    const matchesSpy = vi.fn(
      (selector: string) => selector === ':focus-visible',
    );
    const button = {
      matches: matchesSpy,
      closest: () => null,
    } as unknown as HTMLButtonElement;

    // An open drawer suppresses both triggers: the hint would pin over the
    // brand header (defect 3).
    for (const trigger of ['pointer', 'focus'] as const) {
      expect(
        shouldShowRailNavigationHint({
          mobileOpen: true,
          trigger,
          pointerType: 'mouse',
          button,
          suppressed: false,
        }),
      ).toBe(false);
    }

    // A coarse-pointer host with a docked rail still has mouse users; pointer
    // capability is not an input, so the hint survives.
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'pointer',
        pointerType: 'mouse',
        button,
        suppressed: false,
      }),
    ).toBe(true);
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'pointer',
        pointerType: 'touch',
        button,
        suppressed: false,
      }),
    ).toBe(false);
    // The predicate keeps the label for hardware-keyboard focus on the same
    // coarse host. Whether the popover then renders is a separate, pre-existing
    // limitation measured on a real daemon; see the design doc.
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'focus',
        button,
        suppressed: false,
      }),
    ).toBe(true);
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'pointer',
        pointerType: 'mouse',
        button: null,
        suppressed: false,
      }),
    ).toBe(false);
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'pointer',
        pointerType: 'mouse',
        button,
        suppressed: true,
      }),
    ).toBe(false);

    expect(matchesSpy).toHaveBeenCalledWith(':focus-visible');

    // A button that only answers ':focus' — programmatic focus, not a keyboard
    // ring — must not raise the hint.
    matchesSpy.mockImplementation((selector: string) => selector === ':focus');
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'focus',
        button,
        suppressed: false,
      }),
    ).toBe(false);

    matchesSpy.mockReturnValue(false);
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'focus',
        button,
        suppressed: false,
      }),
    ).toBe(false);

    matchesSpy.mockImplementation(() => {
      throw new Error('unsupported selector');
    });
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        trigger: 'focus',
        button,
        suppressed: false,
      }),
    ).toBe(false);
  });
});
