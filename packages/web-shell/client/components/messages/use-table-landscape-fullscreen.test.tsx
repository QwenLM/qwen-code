// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clampTableBodyHitTestPoint,
  getAutoScrollDelta,
  getFrozenShadowInlineOffset,
  getLogicalBlockStart,
  getLogicalInlinePos,
  getLogicalRectInlineSize,
  getRotatedStagePointer,
  MOBILE_LANDSCAPE_MAX_PORTRAIT_WIDTH,
  shouldRotateTableFullscreen,
  useTableLandscapeFullscreen,
} from './use-table-landscape-fullscreen';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const originalMatchMedia = window.matchMedia;
const originalInnerWidth = Object.getOwnPropertyDescriptor(
  window,
  'innerWidth',
);
const originalInnerHeight = Object.getOwnPropertyDescriptor(
  window,
  'innerHeight',
);
const originalOrientation = Object.getOwnPropertyDescriptor(
  screen,
  'orientation',
);

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function setViewport(width: number, height: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    value: height,
  });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: coarse && query.includes('pointer: coarse'),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function mountHook(isFullscreen: boolean) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let latest = false;

  function Harness({ fullscreen }: { fullscreen: boolean }) {
    const { isLandscapeRotated } = useTableLandscapeFullscreen(fullscreen);
    latest = isLandscapeRotated;
    return <div data-rotated={String(isLandscapeRotated)} />;
  }

  act(() => {
    root.render(<Harness fullscreen={isFullscreen} />);
  });
  mounted.push({ root, container });

  return {
    get isLandscapeRotated() {
      return latest;
    },
    rerender(nextFullscreen: boolean) {
      act(() => {
        root.render(<Harness fullscreen={nextFullscreen} />);
      });
    },
    unmount() {
      act(() => {
        root.unmount();
      });
    },
  };
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  window.matchMedia = originalMatchMedia;
  if (originalInnerWidth) {
    Object.defineProperty(window, 'innerWidth', originalInnerWidth);
  }
  if (originalInnerHeight) {
    Object.defineProperty(window, 'innerHeight', originalInnerHeight);
  }
  if (originalOrientation) {
    Object.defineProperty(screen, 'orientation', originalOrientation);
  } else {
    Reflect.deleteProperty(screen, 'orientation');
  }
  vi.restoreAllMocks();
});

describe('shouldRotateTableFullscreen', () => {
  it('activates only for fullscreen portrait coarse-pointer phones up to the portrait width cap', () => {
    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: true,
        viewportWidth: 390,
        viewportHeight: 844,
      }),
    ).toBe(true);

    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: true,
        viewportWidth: MOBILE_LANDSCAPE_MAX_PORTRAIT_WIDTH,
        viewportHeight: 900,
      }),
    ).toBe(true);

    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: true,
        viewportWidth: MOBILE_LANDSCAPE_MAX_PORTRAIT_WIDTH + 1,
        viewportHeight: 900,
      }),
    ).toBe(false);

    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: false,
        viewportWidth: 390,
        viewportHeight: 844,
      }),
    ).toBe(false);

    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: true,
        viewportWidth: 844,
        viewportHeight: 390,
      }),
    ).toBe(false);

    // Landscape (and square) viewports that still pass the 640px width cap:
    // only the portrait-orientation clause can reject them.
    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: true,
        viewportWidth: 600,
        viewportHeight: 300,
      }),
    ).toBe(false);
    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: true,
        viewportWidth: 300,
        viewportHeight: 300,
      }),
    ).toBe(false);

    expect(
      shouldRotateTableFullscreen({
        isFullscreen: false,
        isCoarsePointer: true,
        viewportWidth: 390,
        viewportHeight: 844,
      }),
    ).toBe(false);
  });
});

describe('useTableLandscapeFullscreen', () => {
  it('rotates on portrait phones, clears rotation on physical landscape, and unlocks orientation on exit', async () => {
    const lock = vi.fn(() => Promise.resolve());
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    expect(hook.isLandscapeRotated).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(lock).toHaveBeenCalledWith('landscape');

    // Physically turning the phone sideways clears CSS rotation to avoid
    // double-rotation.
    act(() => {
      setViewport(844, 390, true);
      window.dispatchEvent(new Event('orientationchange'));
    });
    expect(hook.isLandscapeRotated).toBe(false);

    // Turning back to portrait restores CSS rotation while still fullscreen.
    act(() => {
      setViewport(390, 844, true);
      window.dispatchEvent(new Event('resize'));
    });
    expect(hook.isLandscapeRotated).toBe(true);

    hook.rerender(false);
    expect(hook.isLandscapeRotated).toBe(false);
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('stays rotated gracefully when screen.orientation.lock rejects as on iOS Safari', async () => {
    const lock = vi.fn(() =>
      Promise.reject(new DOMException('Not supported', 'NotSupportedError')),
    );
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(lock).toHaveBeenCalledWith('landscape');
    expect(hook.isLandscapeRotated).toBe(true);

    hook.rerender(false);
    expect(unlock).not.toHaveBeenCalled();
  });

  it('unlocks if a pending orientation lock resolves after unmount', async () => {
    let resolveLock!: () => void;
    const lock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLock = resolve;
        }),
    );
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    hook.unmount();
    await act(async () => {
      resolveLock();
      await Promise.resolve();
    });
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('does not unlock a newer active fullscreen lock when an earlier pending lock resolves late', async () => {
    const resolvers: Array<() => void> = [];
    const lock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    hook.rerender(false);
    hook.rerender(true);
    expect(resolvers).toHaveLength(2);

    await act(async () => {
      resolvers[0]!();
      await Promise.resolve();
    });
    expect(unlock).not.toHaveBeenCalled();

    await act(async () => {
      resolvers[1]!();
      await Promise.resolve();
    });
    hook.rerender(false);
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('unlocks a late-resolving lock when fullscreen re-enters in physical landscape (no rotation needed)', async () => {
    let resolveFirst!: () => void;
    const lock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    expect(lock).toHaveBeenCalledTimes(1);

    // Exit fullscreen, rotate physically to landscape, and re-enter fullscreen
    // before the initial lock promise settles.
    hook.rerender(false);
    setViewport(844, 390, true);
    hook.rerender(true);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(hook.isLandscapeRotated).toBe(false);

    // Resolving the stale lock must unlock instead of leaving an orphaned lock.
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('releases the lock token when a re-entered lock throws synchronously', async () => {
    let resolveFirst!: () => void;
    let call = 0;
    const lock = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<void>((resolve) => {
          resolveFirst = resolve;
        });
      }
      throw new DOMException('Synchronous refusal', 'NotSupportedError');
    });
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    hook.rerender(false);
    hook.rerender(true);
    expect(lock).toHaveBeenCalledTimes(2);

    // The synchronous throw leaves no pending promise for the second session,
    // so the first session's late resolve must still unlock.
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('keeps the re-entered lock when the earlier pending lock rejects with AbortError', async () => {
    let rejectFirst!: (err: unknown) => void;
    let resolveSecond!: () => void;
    let call = 0;
    const lock = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          call += 1;
          if (call === 1) rejectFirst = reject;
          else resolveSecond = resolve;
        }),
    );
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    hook.rerender(false);
    hook.rerender(true);
    expect(lock).toHaveBeenCalledTimes(2);

    // Per the Screen Orientation spec the second lock() aborts the first, so
    // the stale rejection arrives while the re-entered session owns the token.
    await act(async () => {
      rejectFirst(new DOMException('Aborted', 'AbortError'));
      await Promise.resolve();
    });
    expect(unlock).not.toHaveBeenCalled();

    await act(async () => {
      resolveSecond();
      await Promise.resolve();
    });
    // The newer lock still owns an active fullscreen session: unlocking here
    // would drop the orientation while the table is on screen.
    expect(hook.isLandscapeRotated).toBe(true);
    expect(unlock).not.toHaveBeenCalled();

    hook.rerender(false);
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('unlocks a late-resolving lock if a newer re-entered lock rejects first', async () => {
    let resolveFirst!: () => void;
    let rejectSecond!: (err: unknown) => void;
    let call = 0;
    const lock = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          call += 1;
          if (call === 1) resolveFirst = resolve;
          else rejectSecond = reject;
        }),
    );
    const unlock = vi.fn();
    Object.defineProperty(screen, 'orientation', {
      configurable: true,
      value: { lock, unlock },
    });
    setViewport(390, 844, true);

    const hook = mountHook(true);
    hook.rerender(false);
    hook.rerender(true);
    expect(lock).toHaveBeenCalledTimes(2);

    await act(async () => {
      rejectSecond(new DOMException('Rejected', 'NotSupportedError'));
      await Promise.resolve();
    });
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    expect(unlock).toHaveBeenCalledTimes(1);
  });

  it('reads current viewport synchronously via layout effect when entering fullscreen after rotating while closed', () => {
    setViewport(390, 844, true);
    const hook = mountHook(false);
    expect(hook.isLandscapeRotated).toBe(false);

    // Rotate device to physical landscape without dispatching resize while closed.
    setViewport(844, 390, true);
    hook.rerender(true);
    expect(hook.isLandscapeRotated).toBe(false);
  });
});

describe('rotated landscape coordinate helpers', () => {
  const makeRect = (
    left: number,
    top: number,
    width: number,
    height: number,
  ) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  });

  it('maps inline position, inline size, block start, and frozen shadow offset in normal and rotated frames', () => {
    expect(getLogicalInlinePos({ clientX: 120, clientY: 340 }, false)).toBe(
      120,
    );
    expect(getLogicalInlinePos({ clientX: 120, clientY: 340 }, true)).toBe(340);

    const rect = makeRect(10, 20, 40, 200);
    expect(getLogicalRectInlineSize(rect, false)).toBe(40);
    expect(getLogicalRectInlineSize(rect, true)).toBe(200);

    // Visual scroll down decreases physical right under clockwise 90deg rotation.
    const rowBefore = makeRect(200, 40, 48, 700);
    const rowAfter = makeRect(170, 40, 48, 700);
    expect(
      getLogicalBlockStart(rowAfter, true) -
        getLogicalBlockStart(rowBefore, true),
    ).toBe(30);
    expect(
      getLogicalBlockStart(rowAfter, false) -
        getLogicalBlockStart(rowBefore, false),
    ).toBe(0);

    const shellRect = makeRect(0, 0, 352, 844);
    const frozenHeader = makeRect(312, 40, 40, 120);
    expect(
      getFrozenShadowInlineOffset(shellRect, frozenHeader, 0, false, true),
    ).toBe(160);
    expect(
      getFrozenShadowInlineOffset(shellRect, frozenHeader, 0, true, true),
    ).toBe(26);
    expect(
      getFrozenShadowInlineOffset(
        makeRect(10, 0, 800, 400),
        makeRect(50, 0, 120, 40),
        2,
        false,
        false,
      ),
    ).toBe(158);
  });

  it('maps a viewport pointer onto the rotated stage local axes used by fixed-position descendants', () => {
    // Clockwise 90deg: local inline runs along physical +Y, local block along
    // physical -X from the viewport's right edge.
    expect(getRotatedStagePointer({ clientX: 354, clientY: 99 }, 412)).toEqual({
      left: 99,
      top: 58,
    });
    expect(getRotatedStagePointer({ clientX: 0, clientY: 0 }, 390)).toEqual({
      left: 0,
      top: 390,
    });
    expect(getRotatedStagePointer({ clientX: 390, clientY: 844 }, 390)).toEqual(
      { left: 844, top: 0 },
    );
  });

  it('computes identical auto-scroll directions in standard and rotated coordinates', () => {
    const step = (distance: number) => Math.max(1, 36 - distance);
    const rotatedRect = makeRect(0, 0, 352, 844);

    // Dragging near physical bottom (y=830) scrolls visually right (+dx)
    expect(
      getAutoScrollDelta(rotatedRect, { x: 180, y: 830 }, 36, step, true),
    ).toEqual({ dx: 22, dy: 0 });
    // Dragging near physical top (y=10) scrolls visually left (-dx)
    expect(
      getAutoScrollDelta(rotatedRect, { x: 180, y: 10 }, 36, step, true),
    ).toEqual({ dx: -26, dy: 0 });
    // Dragging near physical left (x=10) scrolls visually down (+dy)
    expect(
      getAutoScrollDelta(rotatedRect, { x: 10, y: 400 }, 36, step, true),
    ).toEqual({ dx: 0, dy: 26 });
    // Dragging near physical right (x=342, distance=10) scrolls visually up (-dy)
    expect(
      getAutoScrollDelta(rotatedRect, { x: 342, y: 400 }, 36, step, true),
    ).toEqual({ dx: 0, dy: -26 });
  });

  it('clamps rotated drag hit-test coordinates inside the visible data body (excluding rotated thead and action gutter)', () => {
    // 390x844 phone in rotated landscape:
    // Toolbar occupies x=352..390; scroller occupies x=0..352, y=0..844
    // (untransformed clientWidth=844, clientHeight=337: a 15px horizontal
    // scrollbar makes clientHeight smaller than the 352px AABB width).
    // Sticky thead occupies x=312..352 (width=40, height=844).
    // Action gutter occupies y=0..40; data columns span y=40..844.
    const scrollerRect = makeRect(0, 0, 352, 844);
    const headerRect = makeRect(312, 0, 40, 844);
    const firstCellRect = makeRect(264, 40, 48, 120);
    const lastCellRect = makeRect(264, 644, 48, 200);

    // Dragged past visual right (y=900) and into the physical-left band that is
    // only reachable through the clientHeight-derived block extent: with
    // clientWidth=844 vs clientHeight=337 the correct left bound is
    // right - clientHeight + 1 = 16, while a clientWidth-derived bound would be
    // max(0, 1, -491) = 1 and leave x at 5 instead.
    const bottomRight = clampTableBodyHitTestPoint({
      scrollerRect,
      scrollerClientWidth: 844,
      scrollerClientHeight: 337,
      headerRect,
      firstCellRect,
      lastCellRect,
      clientX: 5,
      clientY: 900,
      viewportWidth: 390,
      viewportHeight: 844,
      rotated: true,
    });
    expect(bottomRight).toEqual({ x: 16, y: 843 });

    // Fully outside the viewport on the block axis clamps to the same
    // clientHeight-derived bound, not the viewport floor.
    const beyondViewport = clampTableBodyHitTestPoint({
      scrollerRect,
      scrollerClientWidth: 844,
      scrollerClientHeight: 337,
      headerRect,
      firstCellRect,
      lastCellRect,
      clientX: -10,
      clientY: 900,
      viewportWidth: 390,
      viewportHeight: 844,
      rotated: true,
    });
    expect(beyondViewport).toEqual({ x: 16, y: 843 });

    // Dragged into rotated thead (x=340) and action gutter (y=12)
    const topLeft = clampTableBodyHitTestPoint({
      scrollerRect,
      scrollerClientWidth: 844,
      scrollerClientHeight: 337,
      headerRect,
      firstCellRect,
      lastCellRect,
      clientX: 340,
      clientY: 12,
      viewportWidth: 390,
      viewportHeight: 844,
      rotated: true,
    });
    expect(topLeft).toEqual({ x: 311, y: 41 });

    // RTL rotated: firstCell is at bottom (y=724..844), lastCell is at top (y=40..240)
    const rtlClamped = clampTableBodyHitTestPoint({
      scrollerRect,
      scrollerClientWidth: 844,
      scrollerClientHeight: 337,
      headerRect,
      firstCellRect: makeRect(264, 724, 48, 120),
      lastCellRect: makeRect(264, 40, 48, 200),
      clientX: 150,
      clientY: 5,
      viewportWidth: 390,
      viewportHeight: 844,
      rotated: true,
    });
    expect(rtlClamped).toEqual({ x: 150, y: 41 });
  });
});
