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
    let setMountedExternal: ((mounted: boolean) => void) | null = null;
    let renders = 0;

    function Harness() {
      const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
      const [layoutKey, setLayoutKey] = useState('v1');
      const [isRtl, setIsRtl] = useState(initialIsRtl);
      const [mounted, setMounted] = useState(true);
      setLayoutKeyExternal = setLayoutKey;
      setRtlExternal = setIsRtl;
      setMountedExternal = setMounted;
      renders += 1;
      const edges = useTableScrollEdges(scroller, isRtl, layoutKey);
      if (!mounted) return <div data-unmounted />;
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
      detachScroller: () => act(() => setMountedExternal?.(false)),
      get renders() {
        return renders;
      },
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

  it('disconnects the observer and unbinds the exact scroll listener on teardown', () => {
    const observed = new Set<Element>();
    class MockResizeObserver {
      constructor(_cb: ResizeObserverCallback) {}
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

    // Spy on the prototype before mounting so the hook's own subscription is
    // captured; patching after mount would leave `added` empty and make the
    // identity assertion vacuous.
    const added: EventListenerOrEventListenerObject[] = [];
    const removed: EventListenerOrEventListenerObject[] = [];
    const realAdd = EventTarget.prototype.addEventListener;
    const realRemove = EventTarget.prototype.removeEventListener;
    EventTarget.prototype.addEventListener = function (
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (type === 'scroll' && listener) added.push(listener);
      return realAdd.call(this, type, listener, options);
    } as typeof EventTarget.prototype.addEventListener;
    EventTarget.prototype.removeEventListener = function (
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) {
      if (type === 'scroll' && listener) removed.push(listener);
      return realRemove.call(this, type, listener, options);
    } as typeof EventTarget.prototype.removeEventListener;

    try {
      const h = mountHarness(false);
      const scroller = h.scroller;
      let scrollWidth = 600;
      let scrollLeft = 0;
      Object.defineProperties(scroller, {
        scrollWidth: { configurable: true, get: () => scrollWidth },
        clientWidth: { configurable: true, get: () => 300 },
        scrollLeft: {
          configurable: true,
          get: () => scrollLeft,
          set: (v: number) => {
            scrollLeft = v;
          },
        },
      });
      expect(added.length).toBeGreaterThan(0);
      expect(observed.has(h.viewport)).toBe(true);
      expect(observed.has(h.table)).toBe(true);

      act(() => root!.unmount());
      root = null;

      // The live subscription must be removed by identity (ref churn can
      // re-subscribe, so assert on the last one), and the observer must no
      // longer hold the detached nodes.
      expect(removed.length).toBeGreaterThan(0);
      expect(removed).toContain(added[added.length - 1]);
      expect(observed.size).toBe(0);

      // A detached node must no longer drive edge state.
      scrollLeft = 200;
      scrollWidth = 900;
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(observed.size).toBe(0);
    } finally {
      EventTarget.prototype.addEventListener = realAdd;
      EventTarget.prototype.removeEventListener = realRemove;
    }
  });

  it('keeps the edge state reference stable across identical-edge scroll events', () => {
    class NoopResizeObserver {
      constructor(_cb: ResizeObserverCallback) {}
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver =
      NoopResizeObserver as unknown as typeof ResizeObserver;

    const h = mountHarness(false);
    let scrollLeft = 100;
    Object.defineProperties(h.scroller, {
      scrollWidth: { configurable: true, get: () => 600 },
      clientWidth: { configurable: true, get: () => 300 },
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (v: number) => {
          scrollLeft = v;
        },
      },
    });
    act(() => {
      h.scroller.dispatchEvent(new Event('scroll'));
    });
    expect(h.scroller.dataset.canStart).toBe('true');
    expect(h.scroller.dataset.canEnd).toBe('true');

    // Ten scrolls that leave both edges unchanged must not re-render at all:
    // without the reference bail each one re-renders the 4.7k-line table twice.
    const before = h.renders;
    for (let i = 0; i < 10; i += 1) {
      scrollLeft = 100 + i;
      act(() => {
        h.scroller.dispatchEvent(new Event('scroll'));
      });
    }
    expect(h.renders).toBe(before);

    // A real edge flip still re-renders.
    scrollLeft = 300;
    act(() => {
      h.scroller.dispatchEvent(new Event('scroll'));
    });
    expect(h.scroller.dataset.canEnd).toBe('false');
    expect(h.renders).toBeGreaterThan(before);
  });

  it('clears both edges when the hook is handed a null scroller', () => {
    class NoopResizeObserver {
      constructor(_cb: ResizeObserverCallback) {}
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver =
      NoopResizeObserver as unknown as typeof ResizeObserver;

    // The readout must stay mounted while the hook receives null, otherwise
    // "the flags are gone" would be satisfied by unmounting the whole subtree
    // and the null-reset branch would never be exercised.
    let swapToNull: ((value: boolean) => void) | null = null;
    function NullProbe() {
      const [isNull, setIsNull] = useState(false);
      const [node, setNode] = useState<HTMLDivElement | null>(null);
      swapToNull = setIsNull;
      const edges = useTableScrollEdges(isNull ? null : node, false, 'k');
      return (
        <>
          <div ref={setNode} data-scroller />
          <output
            data-readout
            data-can-start={String(edges.canScrollStart)}
            data-can-end={String(edges.canScrollEnd)}
          />
        </>
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root!.render(<NullProbe />));

    const scroller =
      container.querySelector<HTMLDivElement>('[data-scroller]')!;
    const readout = () =>
      container!.querySelector<HTMLElement>('[data-readout]')!;
    Object.defineProperties(scroller, {
      scrollWidth: { configurable: true, get: () => 600 },
      clientWidth: { configurable: true, get: () => 300 },
      scrollLeft: { configurable: true, get: () => 150 },
    });
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(readout().dataset.canStart).toBe('true');
    expect(readout().dataset.canEnd).toBe('true');

    act(() => swapToNull?.(true));
    // Readout and scroller are both still in the document.
    expect(container.querySelector('[data-readout]')).not.toBeNull();
    expect(container.querySelector('[data-scroller]')).not.toBeNull();
    expect(readout().dataset.canStart).toBe('false');
    expect(readout().dataset.canEnd).toBe('false');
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
