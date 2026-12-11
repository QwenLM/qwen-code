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
});
