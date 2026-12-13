// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeTableScrollEdges,
  useTableScrollEdges,
} from './use-table-scroll-edges';

describe('computeTableScrollEdges', () => {
  it('returns false on both edges when content fits within epsilon', () => {
    expect(
      computeTableScrollEdges({
        scrollLeft: 0,
        scrollWidth: 400,
        clientWidth: 400,
        isRtl: false,
      }),
    ).toEqual({ canScrollStart: false, canScrollEnd: false });
    expect(
      computeTableScrollEdges({
        scrollLeft: 0,
        scrollWidth: 400.8,
        clientWidth: 400,
        isRtl: false,
      }),
    ).toEqual({ canScrollStart: false, canScrollEnd: false });
  });

  it('tracks start, middle, and end positions in LTR', () => {
    expect(
      computeTableScrollEdges({
        scrollLeft: 0,
        scrollWidth: 600,
        clientWidth: 400,
        isRtl: false,
      }),
    ).toEqual({ canScrollStart: false, canScrollEnd: true });
    expect(
      computeTableScrollEdges({
        scrollLeft: 80,
        scrollWidth: 600,
        clientWidth: 400,
        isRtl: false,
      }),
    ).toEqual({ canScrollStart: true, canScrollEnd: true });
    expect(
      computeTableScrollEdges({
        scrollLeft: 200,
        scrollWidth: 600,
        clientWidth: 400,
        isRtl: false,
      }),
    ).toEqual({ canScrollStart: true, canScrollEnd: false });
  });

  it('tracks negative CSSOM scrollLeft offsets in RTL', () => {
    expect(
      computeTableScrollEdges({
        scrollLeft: 0,
        scrollWidth: 600,
        clientWidth: 400,
        isRtl: true,
      }),
    ).toEqual({ canScrollStart: false, canScrollEnd: true });
    expect(
      computeTableScrollEdges({
        scrollLeft: -60,
        scrollWidth: 600,
        clientWidth: 400,
        isRtl: true,
      }),
    ).toEqual({ canScrollStart: true, canScrollEnd: true });
    expect(
      computeTableScrollEdges({
        scrollLeft: -200,
        scrollWidth: 600,
        clientWidth: 400,
        isRtl: true,
      }),
    ).toEqual({ canScrollStart: true, canScrollEnd: false });
  });

  it('handles non-finite values safely', () => {
    expect(
      computeTableScrollEdges({
        scrollLeft: Number.NaN,
        scrollWidth: 600,
        clientWidth: 400,
        isRtl: false,
      }),
    ).toEqual({ canScrollStart: false, canScrollEnd: false });
  });
});

describe('useTableScrollEdges', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function mountHarness(initialIsRtl = false) {
    let scrollerEl: HTMLDivElement | null = null;
    let viewportEl: HTMLDivElement | null = null;
    let tableEl: HTMLTableElement | null = null;
    let setLayoutKeyExternal: ((key: string) => void) | null = null;
    let setRtlExternal: ((rtl: boolean) => void) | null = null;

    function Harness() {
      const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
      const [layoutKey, setLayoutKey] = useState('v1');
      const [isRtl, setIsRtl] = useState(initialIsRtl);
      setLayoutKeyExternal = setLayoutKey;
      setRtlExternal = setIsRtl;
      const edges = useTableScrollEdges(scroller, isRtl, layoutKey);
      return (
        <div
          ref={(el) => {
            viewportEl = el;
          }}
        >
          <div
            ref={(el) => {
              scrollerEl = el;
              setScroller(el);
            }}
            data-can-start={String(edges.canScrollStart)}
            data-can-end={String(edges.canScrollEnd)}
          >
            <table
              ref={(el) => {
                tableEl = el;
              }}
            />
          </div>
        </div>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<Harness />));

    return {
      get scroller() {
        return scrollerEl!;
      },
      get viewport() {
        return viewportEl!;
      },
      get table() {
        return tableEl!;
      },
      setLayoutKey: (key: string) => act(() => setLayoutKeyExternal?.(key)),
      setRtl: (rtl: boolean) => act(() => setRtlExternal?.(rtl)),
    };
  }

  it('observes viewport and table without observing scroller or recreating observer on layoutKey changes', () => {
    let constructs = 0;
    const observed = new Set<Element>();
    let callback: ResizeObserverCallback | null = null;

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        constructs += 1;
        callback = cb;
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    }
    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    const h = mountHarness(false);
    let scrollWidth = 600;
    const clientWidth = 300;
    let scrollLeft = 0;
    Object.defineProperties(h.scroller, {
      scrollWidth: { configurable: true, get: () => scrollWidth },
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (v: number) => {
          scrollLeft = v;
        },
      },
    });

    expect(observed.has(h.viewport)).toBe(true);
    expect(observed.has(h.table)).toBe(true);
    expect(observed.has(h.scroller)).toBe(false);
    const baselineConstructs = constructs;

    act(() => {
      callback?.([], {} as ResizeObserver);
    });
    expect(h.scroller.dataset.canStart).toBe('false');
    expect(h.scroller.dataset.canEnd).toBe('true');

    // Scroll to middle
    act(() => {
      scrollLeft = 100;
      h.scroller.dispatchEvent(new Event('scroll'));
    });
    expect(h.scroller.dataset.canStart).toBe('true');
    expect(h.scroller.dataset.canEnd).toBe('true');

    // Layout key updates recompute edges without tearing down ResizeObserver.
    scrollWidth = 300;
    scrollLeft = 0;
    h.setLayoutKey('v2');
    expect(constructs).toBe(baselineConstructs);
    expect(h.scroller.dataset.canStart).toBe('false');
    expect(h.scroller.dataset.canEnd).toBe('false');
  });

  it('falls back to window resize when ResizeObserver is unavailable', () => {
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver;

    const h = mountHarness(false);
    let scrollWidth = 300;
    Object.defineProperties(h.scroller, {
      scrollWidth: { configurable: true, get: () => scrollWidth },
      clientWidth: { configurable: true, get: () => 300 },
      scrollLeft: { configurable: true, get: () => 0 },
    });

    expect(addSpy).toHaveBeenCalledWith('resize', expect.any(Function));
    expect(h.scroller.dataset.canEnd).toBe('false');

    scrollWidth = 520;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(h.scroller.dataset.canEnd).toBe('true');

    act(() => root!.unmount());
    root = null;
    expect(removeSpy).toHaveBeenCalledWith('resize', expect.any(Function));
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });
});
