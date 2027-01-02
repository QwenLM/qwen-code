// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useVisualViewportInset } from './useVisualViewportInset';

function createMockVisualViewport(initialHeight: number) {
  let height = initialHeight;
  let offsetTop = 0;
  const listeners = new Map<string, Set<EventListener>>();
  const viewport = {
    get height() {
      return height;
    },
    get width() {
      return 390;
    },
    get offsetTop() {
      return offsetTop;
    },
    get offsetLeft() {
      return 0;
    },
    get pageTop() {
      return 0;
    },
    get pageLeft() {
      return 0;
    },
    get scale() {
      return 1;
    },
    addEventListener(type: string, listener: EventListener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    viewport,
    setHeight(nextHeight: number) {
      height = nextHeight;
    },
    emit(type: string) {
      for (const listener of listeners.get(type) ?? []) {
        listener(new Event(type));
      }
    },
    setGeometry(nextHeight: number, nextOffsetTop = 0) {
      height = nextHeight;
      offsetTop = nextOffsetTop;
      for (const listener of listeners.get('resize') ?? []) {
        listener(new Event('resize'));
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe('useVisualViewportInset', () => {
  const originalVisualViewport = Object.getOwnPropertyDescriptor(
    window,
    'visualViewport',
  );

  afterEach(() => {
    if (originalVisualViewport) {
      Object.defineProperty(window, 'visualViewport', originalVisualViewport);
    } else {
      delete (window as { visualViewport?: unknown }).visualViewport;
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('syncs the bottom inset CSS variable and occluded attribute on resize and clears on disable/unmount', () => {
    const root = document.createElement('div');
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 844,
      left: 0,
      right: 390,
      width: 390,
      height: 844,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const mockVp = createMockVisualViewport(844);
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: mockVp.viewport,
    });

    const ref = { current: root };
    const { rerender, unmount } = renderHook(
      ({ enabled }) => useVisualViewportInset(ref, enabled),
      { initialProps: { enabled: true } },
    );

    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('0px');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(false);

    act(() => {
      mockVp.setGeometry(437.5);
    });

    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('406.5px');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(true);
    expect(mockVp.listenerCount('scroll')).toBe(1);

    // A scroll event that reports the keyboard closed clears the occlusion
    // while the inset stays enabled.
    act(() => {
      mockVp.setHeight(844);
      mockVp.emit('scroll');
    });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('0px');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(false);

    act(() => {
      mockVp.setGeometry(437.5);
    });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('406.5px');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(true);

    rerender({ enabled: false });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(false);
    expect(mockVp.listenerCount('resize')).toBe(0);
    expect(mockVp.listenerCount('scroll')).toBe(0);

    rerender({ enabled: true });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('406.5px');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(true);

    unmount();
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(false);
    expect(mockVp.listenerCount('resize')).toBe(0);
    expect(mockVp.listenerCount('scroll')).toBe(0);
  });

  it('re-syncs when the root box changes after a viewport event', () => {
    const root = document.createElement('div');
    let rect = {
      top: 0,
      bottom: 844,
      left: 0,
      right: 390,
      width: 390,
      height: 844,
      x: 0,
      y: 0,
    };
    vi.spyOn(root, 'getBoundingClientRect').mockImplementation(
      () => ({ ...rect, toJSON: () => ({}) }) as DOMRect,
    );
    const mockVp = createMockVisualViewport(844);
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: mockVp.viewport,
    });
    class FakeResizeObserver {
      static instances: FakeResizeObserver[] = [];
      observed: Array<{ target: Element; options?: ResizeObserverOptions }> =
        [];
      constructor(private readonly callback: ResizeObserverCallback) {
        FakeResizeObserver.instances.push(this);
      }
      observe(target: Element, options?: ResizeObserverOptions) {
        this.observed.push({ target, options });
      }
      unobserve() {}
      disconnect() {
        this.observed = [];
      }
      trigger() {
        this.callback([], this as unknown as ResizeObserver);
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const ref = { current: root };
    const { unmount } = renderHook(() => useVisualViewportInset(ref, true));
    expect(FakeResizeObserver.instances).toHaveLength(1);
    expect(FakeResizeObserver.instances[0]!.observed).toEqual([
      { target: root, options: { box: 'border-box' } },
    ]);
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('0px');

    act(() => {
      mockVp.setGeometry(437.5);
    });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('406.5px');
    act(() => {
      mockVp.setHeight(844);
      mockVp.emit('resize');
    });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('0px');

    // Keyboard opens while the drawer still reports its pre-resize height
    // (viewport event first), then the drawer shrinks in the same pass.
    act(() => {
      mockVp.setHeight(420);
      mockVp.emit('resize');
    });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('424px');
    act(() => {
      rect = { ...rect, top: 64, bottom: 420, height: 356 };
      FakeResizeObserver.instances[0]!.trigger();
    });
    expect(
      root.style.getPropertyValue('--web-shell-visual-viewport-inset-bottom'),
    ).toBe('0px');
    expect(root.hasAttribute('data-visual-viewport-occluded')).toBe(false);

    unmount();
    expect(FakeResizeObserver.instances[0]!.observed).toEqual([]);
  });
});
