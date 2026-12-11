import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_DRAWER_WIDTH_RATIO,
  RAIL_COLUMN_HORIZONTAL_PADDING,
  computeEffectiveSidebarColumnWidth,
  isNarrowSidebarColumn,
  isUltraNarrowSidebarHost,
  shouldShowRailNavigationHint,
} from './mobile-sidebar-layout';

// The drawer clamps to the resolved CSS custom properties: a 220px floor plus
// the 56px rail, and the window-scaled cap whose own floor is 420px.
const RAIL_WIDTH = 56;
const DRAWER_MIN = 220 + RAIL_WIDTH;
const DRAWER_MAX = 420;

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
    // Without the drawer, the host width is the sidebar width.
    expect(columnWidth(1280, false)).toBe(1280 - RAIL_WIDTH);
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

  it('keeps its layout constants in sync with the stylesheet', () => {
    const css = readFileSync(
      new URL('./WebShellSidebar.module.css', import.meta.url),
      'utf8',
    );
    const coarseBlock =
      /@media\s+\(pointer:\s*coarse\)\s*\{\s*\.sidebar\.mobileOpen\s*\{([\s\S]*?)\}/.exec(
        css,
      );
    expect(coarseBlock, 'coarse mobile drawer rule missing').not.toBeNull();
    const factor = /\*\s*([\d.]+)\)/.exec(coarseBlock![1]);
    expect(Number(factor?.[1])).toBe(MOBILE_DRAWER_WIDTH_RATIO);
    expect(coarseBlock![1]).toContain('--web-shell-sidebar-min-width');
    expect(coarseBlock![1]).toContain('--web-shell-sidebar-max-width');

    const homeColumn = /\.railLayout\s+\.homeColumn\s*\{([\s\S]*?)\}/.exec(css);
    expect(homeColumn, 'rail home column rule missing').not.toBeNull();
    const padding = /padding:\s*[^;]*?\b(\d+)px\s*;/m.exec(homeColumn![1]);
    expect(Number(padding?.[1]) * 2).toBe(RAIL_COLUMN_HORIZONTAL_PADDING);
  });

  it('disables rail navigation hints in mobileOpen/touch and requires :focus-visible on desktop focus', () => {
    const matchesSpy = vi.fn(() => true);
    const button = { matches: matchesSpy } as unknown as HTMLButtonElement;

    expect(
      shouldShowRailNavigationHint({
        mobileOpen: true,
        isTouchActions: false,
        trigger: 'focus',
        button,
        suppressed: false,
      }),
    ).toBe(false);

    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        isTouchActions: true,
        trigger: 'pointer',
        pointerType: 'mouse',
        button,
        suppressed: false,
      }),
    ).toBe(false);

    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        isTouchActions: false,
        trigger: 'pointer',
        pointerType: 'mouse',
        button,
        suppressed: false,
      }),
    ).toBe(true);

    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        isTouchActions: false,
        trigger: 'pointer',
        pointerType: 'touch',
        button,
        suppressed: false,
      }),
    ).toBe(false);

    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        isTouchActions: false,
        trigger: 'focus',
        button,
        suppressed: false,
      }),
    ).toBe(true);

    matchesSpy.mockReturnValue(false);
    expect(
      shouldShowRailNavigationHint({
        mobileOpen: false,
        isTouchActions: false,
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
        isTouchActions: false,
        trigger: 'focus',
        button,
        suppressed: false,
      }),
    ).toBe(false);
  });
});
