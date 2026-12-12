// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { flushSync } from 'react-dom';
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
const originalVisualViewport = Object.getOwnPropertyDescriptor(
  window,
  'visualViewport',
);

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

interface StubMediaList {
  query: string;
  matches: boolean;
  listeners: Set<(event: { matches: boolean }) => void>;
}
const mediaLists = new Map<string, StubMediaList>();
const visualViewportListeners = new Set<() => void>();
let coarsePointer = false;

function setViewport(width: number, height: number, coarse: boolean) {
  coarsePointer = coarse;
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    value: height,
  });
  for (const list of mediaLists.values()) {
    list.matches = coarse && list.query.includes('pointer: coarse');
  }
  // One stable MediaQueryList per query, so a test can fire its change
  // handlers the way a real pointer-type change would. Re-reading the query
  // must not reset a match a test has since flipped.
  window.matchMedia = vi.fn().mockImplementation((query: string) => {
    let list = mediaLists.get(query);
    if (!list) {
      list = {
        query,
        matches: coarsePointer && query.includes('pointer: coarse'),
        listeners: new Set(),
      };
      mediaLists.set(query, list);
    }
    const stable = list;
    return {
      get matches() {
        return stable.matches;
      },
      media: query,
      onchange: null,
      addEventListener: (
        _type: string,
        handler: (event: { matches: boolean }) => void,
      ) => stable.listeners.add(handler),
      removeEventListener: (
        _type: string,
        handler: (event: { matches: boolean }) => void,
      ) => stable.listeners.delete(handler),
      addListener: (handler: (event: { matches: boolean }) => void) =>
        stable.listeners.add(handler),
      removeListener: (handler: (event: { matches: boolean }) => void) =>
        stable.listeners.delete(handler),
      dispatchEvent: () => true,
    };
  });
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      addEventListener: (_type: string, handler: () => void) =>
        visualViewportListeners.add(handler),
      removeEventListener: (_type: string, handler: () => void) =>
        visualViewportListeners.delete(handler),
    },
  });
}

function setCoarsePointer(next: boolean) {
  for (const list of mediaLists.values()) {
    list.matches = next && list.query.includes('pointer: coarse');
  }
}

function fireMediaChange() {
  for (const list of mediaLists.values()) {
    for (const handler of list.listeners) handler({ matches: list.matches });
  }
}

function fireVisualViewportResize() {
  for (const handler of visualViewportListeners) handler();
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
    // Reads the attribute in the first committed frame: flushSync runs layout
    // effects synchronously while passive effects stay deferred to the end of
    // act(), so a useEffect implementation is observable here.
    firstFrameAfterRerender(nextFullscreen: boolean) {
      let observed: string | null = null;
      act(() => {
        flushSync(() => {
          root.render(<Harness fullscreen={nextFullscreen} />);
        });
        observed = container.querySelector('div')!.getAttribute('data-rotated');
      });
      return observed;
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
  mediaLists.clear();
  visualViewportListeners.clear();
  if (originalVisualViewport) {
    Object.defineProperty(window, 'visualViewport', originalVisualViewport);
  } else {
    Reflect.deleteProperty(window, 'visualViewport');
  }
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
  it('pins the portrait width cap at 640 so tablets keep their base widths', () => {
    expect(MOBILE_LANDSCAPE_MAX_PORTRAIT_WIDTH).toBe(640);
    expect(
      shouldRotateTableFullscreen({
        isFullscreen: true,
        isCoarsePointer: true,
        viewportWidth: 768,
        viewportHeight: 1024,
      }),
    ).toBe(false);
  });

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

  it('still unlocks on exit when an earlier lock resolves before the re-entered lock rejects', async () => {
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

    // P1 resolves while the re-entered session is active (screen is now locked),
    // then P3 rejects; exiting fullscreen must still unlock the orientation.
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });
    expect(unlock).not.toHaveBeenCalled();

    await act(async () => {
      rejectSecond(new DOMException('Rejected', 'NotSupportedError'));
      await Promise.resolve();
    });
    expect(unlock).not.toHaveBeenCalled();

    hook.rerender(false);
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

  it('reports the rotated stage in the first committed frame, not after passive effects', () => {
    setViewport(1280, 800, false);
    const hook = mountHook(false);
    expect(hook.isLandscapeRotated).toBe(false);

    // The viewport becomes a portrait phone while fullscreen is closed, then
    // fullscreen opens. The metrics effect runs on that transition; a passive
    // effect would leave the first committed frame unrotated, which is the
    // single-frame flash the layout effect exists to prevent.
    setViewport(390, 844, true);
    expect(hook.firstFrameAfterRerender(true)).toBe('true');
  });

  it('re-evaluates rotation when the pointer media query or the visual viewport changes', () => {
    setViewport(390, 844, false);
    const hook = mountHook(true);
    expect(hook.isLandscapeRotated).toBe(false);

    // Pointer type flips without any window resize event.
    act(() => {
      setCoarsePointer(true);
      fireMediaChange();
    });
    expect(hook.isLandscapeRotated).toBe(true);

    // A visual-viewport-only resize (virtual keyboard, browser chrome) must
    // also re-read the metrics.
    act(() => {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        value: 900,
      });
      fireVisualViewportResize();
    });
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
    // Non-zero shell top and clientLeft so dropping either subtraction reds.
    const offsetShell = makeRect(0, 20, 352, 844);
    expect(
      getFrozenShadowInlineOffset(offsetShell, frozenHeader, 3, false, true),
    ).toBe(137);
    expect(
      getFrozenShadowInlineOffset(offsetShell, frozenHeader, 3, true, true),
    ).toBe(3);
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

    // Standard frame (desktop drag-select): inline is physical X, block is
    // physical Y, so the same edges drive dx and dy the other way round.
    expect(
      getAutoScrollDelta(rotatedRect, { x: 342, y: 400 }, 36, step, false),
    ).toEqual({ dx: 26, dy: 0 });
    expect(
      getAutoScrollDelta(rotatedRect, { x: 10, y: 400 }, 36, step, false),
    ).toEqual({ dx: -26, dy: 0 });
    expect(
      getAutoScrollDelta(rotatedRect, { x: 180, y: 830 }, 36, step, false),
    ).toEqual({ dx: 0, dy: 22 });
    expect(
      getAutoScrollDelta(rotatedRect, { x: 180, y: 10 }, 36, step, false),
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

    // RTL bottom bound must pair the two cell bottoms by position: the DOM-last
    // cell sits at the top here, so using its bottom alone would clamp to 239.
    const rtlBottom = clampTableBodyHitTestPoint({
      scrollerRect,
      scrollerClientWidth: 844,
      scrollerClientHeight: 337,
      headerRect,
      firstCellRect: makeRect(264, 724, 48, 120),
      lastCellRect: makeRect(264, 40, 48, 200),
      clientX: 150,
      clientY: 900,
      viewportWidth: 390,
      viewportHeight: 844,
      rotated: true,
    });
    expect(rtlBottom).toEqual({ x: 150, y: 843 });

    // When the content width is smaller than the scroller's AABB height, the
    // inlineExtent term decides the bottom bound rather than the viewport.
    const narrowContent = clampTableBodyHitTestPoint({
      scrollerRect,
      scrollerClientWidth: 829,
      scrollerClientHeight: 337,
      headerRect,
      firstCellRect,
      lastCellRect,
      clientX: 150,
      clientY: 900,
      viewportWidth: 390,
      viewportHeight: 844,
      rotated: true,
    });
    expect(narrowContent).toEqual({ x: 150, y: 828 });
  });

  it('returns null when the visible data body inverts in either frame', () => {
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
    // Rotated: a thead thicker than the scroller's inline extent leaves no
    // block-axis room, so a drag over the header band must resolve to no cell.
    expect(
      clampTableBodyHitTestPoint({
        scrollerRect: makeRect(0, 0, 352, 844),
        scrollerClientWidth: 844,
        scrollerClientHeight: 337,
        headerRect: makeRect(0, 0, 400, 844),
        firstCellRect: makeRect(264, 40, 48, 120),
        lastCellRect: makeRect(264, 644, 48, 200),
        clientX: 150,
        clientY: 400,
        viewportWidth: 390,
        viewportHeight: 844,
        rotated: true,
      }),
    ).toBeNull();

    // Standard: a header taller than the scroller inverts top/bottom.
    expect(
      clampTableBodyHitTestPoint({
        scrollerRect: makeRect(0, 0, 800, 400),
        scrollerClientWidth: 800,
        scrollerClientHeight: 400,
        headerRect: makeRect(0, 0, 800, 500),
        firstCellRect: makeRect(0, 40, 120, 60),
        lastCellRect: makeRect(680, 40, 120, 60),
        clientX: 400,
        clientY: 200,
        viewportWidth: 1280,
        viewportHeight: 800,
        rotated: false,
      }),
    ).toBeNull();
  });
});
