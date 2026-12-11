import { describe, expect, it, vi } from 'vitest';
import {
  computeEffectiveSidebarColumnWidth,
  isNarrowSidebarColumn,
  isUltraNarrowSidebarHost,
  shouldShowRailNavigationHint,
} from './mobile-sidebar-layout';

describe('mobile-sidebar-layout', () => {
  it('computes effective column width for mobile drawers with navigation rail', () => {
    // iPhone SE (320px): drawer = min(272, 272, 340) = 272 -> -56 rail -24 pad = 192
    expect(
      computeEffectiveSidebarColumnWidth({
        containerWidth: 320,
        mobileOpen: true,
        railLayout: true,
        railWidth: 56,
      }),
    ).toBe(192);

    // iPhone 13 (390px): drawer = min(331.5, 342, 340) = 331.5 -> -56 -24 = 251.5
    expect(
      computeEffectiveSidebarColumnWidth({
        containerWidth: 390,
        mobileOpen: true,
        railLayout: true,
        railWidth: 56,
      }),
    ).toBe(251.5);

    // iPhone Pro Max (430px): drawer capped at 340 -> -56 -24 = 260
    expect(
      computeEffectiveSidebarColumnWidth({
        containerWidth: 430,
        mobileOpen: true,
        railLayout: true,
        railWidth: 56,
      }),
    ).toBe(260);

    // Desktop wide screen (1280px, non-mobileOpen): 1280 - 56 = 1224
    expect(
      computeEffectiveSidebarColumnWidth({
        containerWidth: 1280,
        mobileOpen: false,
        railLayout: true,
        railWidth: 56,
      }),
    ).toBe(1224);
  });

  it('activates narrow column on iPhone drawers while reserving ultra-narrow for <=280px hosts', () => {
    for (const width of [320, 390, 430]) {
      expect(
        isNarrowSidebarColumn({
          containerWidth: width,
          mobileOpen: true,
          railLayout: true,
          railWidth: 56,
        }),
      ).toBe(true);
      expect(isUltraNarrowSidebarHost(width, false)).toBe(false);
    }

    expect(
      isNarrowSidebarColumn({
        containerWidth: 260,
        mobileOpen: false,
        railLayout: false,
        railWidth: 56,
      }),
    ).toBe(true);
    expect(isUltraNarrowSidebarHost(260, false)).toBe(true);

    expect(
      isNarrowSidebarColumn({
        containerWidth: 1280,
        mobileOpen: false,
        railLayout: true,
        railWidth: 56,
      }),
    ).toBe(false);
  });

  it('falls back to viewportWidth when containerWidth is omitted', () => {
    expect(
      isNarrowSidebarColumn({
        viewportWidth: 390,
        mobileOpen: true,
        railLayout: true,
        railWidth: 56,
      }),
    ).toBe(true);
    expect(
      isNarrowSidebarColumn({
        viewportWidth: 1280,
        mobileOpen: false,
        railLayout: true,
        railWidth: 56,
      }),
    ).toBe(false);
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
