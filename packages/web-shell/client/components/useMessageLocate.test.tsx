// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, StrictMode, useLayoutEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual';
import { useMessageLocate, type LocateFlashTarget } from './useMessageLocate';

class FakeHighlight {
  readonly ranges = new Set<Range>();
  add(range: Range) {
    this.ranges.add(range);
  }
  delete(range: Range) {
    this.ranges.delete(range);
  }
  get size() {
    return this.ranges.size;
  }
}

const TARGET: LocateFlashTarget = {
  messageId: 'a1',
  searchMatch: {
    snippet: 'Second copy of retry backoff with jitter.',
    matchStart: 'Second copy of '.length,
    matchEnd: 'Second copy of retry backoff'.length,
  },
};

const ROW = (size = 80): VirtualItem => ({
  key: 'row-a1',
  index: 0,
  start: 0,
  end: size,
  size,
  lane: 0,
});

describe('useMessageLocate', () => {
  let root: Root | null = null;
  let host: HTMLDivElement;
  let highlightsRegistry: Map<string, FakeHighlight>;

  beforeEach(() => {
    vi.useFakeTimers();
    highlightsRegistry = new Map();
    vi.stubGlobal('Highlight', FakeHighlight);
    vi.stubGlobal('CSS', { highlights: highlightsRegistry });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    if (root) {
      const current = root;
      act(() => current.unmount());
      root = null;
    }
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountHarness() {
    const scrollToOffset = vi.fn();
    const virtualizer = {
      scrollToOffset,
      shouldAdjustScrollPositionOnItemSizeChange: undefined,
    } as unknown as Virtualizer<HTMLElement, Element>;
    const scrollGeneration = { current: 1 };
    const userScrollGeneration = { current: 0 };
    const frozenViewportRef = { current: false };
    let api!: ReturnType<typeof useMessageLocate>;

    function FlashOnMount({
      flash,
      clearFlash,
      clearAfterFlash = false,
    }: {
      flash: ReturnType<typeof useMessageLocate>['flashMessage'];
      clearFlash: ReturnType<typeof useMessageLocate>['clearFlash'];
      clearAfterFlash?: boolean;
    }) {
      const fired = useRef(false);
      useLayoutEffect(() => {
        if (fired.current) return;
        fired.current = true;
        flash(TARGET, 'row-a1', 1, 0);
        if (clearAfterFlash) clearFlash();
      }, [clearAfterFlash, clearFlash, flash]);
      return null;
    }

    function Harness({
      showRow,
      rowEpoch,
      virtualItems,
      flashOnMount = false,
      flashClearOnMount = false,
    }: {
      showRow: boolean;
      rowEpoch: number;
      virtualItems: VirtualItem[];
      flashOnMount?: boolean;
      flashClearOnMount?: boolean;
    }) {
      const containerRef = useRef<HTMLDivElement | null>(null);
      api = useMessageLocate({
        containerRef,
        frozenViewportRef,
        scrollGeneration,
        userScrollGeneration,
        useVirtualScroll: true,
        virtualItems,
        virtualizer,
      });
      return (
        <>
          {(flashOnMount || flashClearOnMount) && (
            <FlashOnMount
              flash={api.flashMessage}
              clearFlash={api.clearFlash}
              clearAfterFlash={flashClearOnMount}
            />
          )}
          <div ref={containerRef} data-testid="scroll-container">
            {showRow && (
              <div key={rowEpoch} data-message-row-key="row-a1">
                <div data-markdown-source="assistant">
                  <p>First copy of retry backoff.</p>
                  <p>Second copy of retry backoff with jitter.</p>
                </div>
              </div>
            )}
          </div>
        </>
      );
    }

    const render = (opts: {
      showRow: boolean;
      rowEpoch?: number;
      virtualItems?: VirtualItem[];
      strict?: boolean;
      flashOnMount?: boolean;
      flashClearOnMount?: boolean;
    }) => {
      act(() => {
        const tree = (
          <Harness
            showRow={opts.showRow}
            rowEpoch={opts.rowEpoch ?? 1}
            virtualItems={opts.virtualItems ?? []}
            flashOnMount={opts.flashOnMount}
            flashClearOnMount={opts.flashClearOnMount}
          />
        );
        root!.render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
      });
    };

    return {
      render,
      renderRow: (
        opts: {
          rowEpoch?: number;
          size?: number;
          strict?: boolean;
          flashOnMount?: boolean;
          flashClearOnMount?: boolean;
        } = {},
      ) =>
        render({
          showRow: true,
          rowEpoch: opts.rowEpoch,
          strict: opts.strict,
          flashOnMount: opts.flashOnMount,
          flashClearOnMount: opts.flashClearOnMount,
          virtualItems: [ROW(opts.size)],
        }),
      flash: (
        opts: {
          clear?: boolean;
          generation?: number;
          advance?: number;
        } = {},
      ) => {
        act(() => {
          api.flashMessage(TARGET, 'row-a1', 1, 0);
          if (opts.clear) api.clearFlash();
          if (opts.generation !== undefined) {
            scrollGeneration.current = opts.generation;
          }
          vi.advanceTimersByTime(opts.advance ?? 20);
        });
      },
      getApi: () => api,
      scrollToOffset,
      scrollGeneration,
      unmount: () => {
        if (!root) return;
        const current = root;
        act(() => current.unmount());
        root = null;
      },
    };
  }

  it('highlights a quoted span once a virtualized row mounts and clears on timeout without resurrecting on remount', () => {
    const harness = mountHarness();
    harness.render({ showRow: false, virtualItems: [] });

    harness.flash();
    expect(harness.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlightsRegistry.size).toBe(0);

    // Virtual row mounts on a later frame.
    harness.renderRow();
    act(() => {
      vi.advanceTimersByTime(20);
    });

    const active = highlightsRegistry.get('qwen-conversation-search');
    expect(active?.size).toBe(1);
    const [range] = [...active!.ranges];
    expect(range?.toString()).toBe('retry backoff');
    expect(range?.startContainer.textContent).toContain('Second copy');

    // Expire the flash timer; highlight is removed.
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);

    // Remounting the virtualized row must not resurrect the flash or highlight.
    harness.renderRow({ rowEpoch: 2, size: 84 });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);
  });

  it('dismisses highlight on Escape or clearFlash and prevents pending rAF or remount resurrection', () => {
    const harness = mountHarness();
    harness.renderRow();

    // Clear before the initial flashMessage rAF fires: flash must never appear.
    harness.flash({ clear: true, advance: 50 });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);

    // Trigger again, let highlight appear, then dismiss with Escape.
    harness.flash();
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(highlightsRegistry.get('qwen-conversation-search')?.size).toBe(1);

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);

    // Row remount after Escape dismissal must not resurrect highlight.
    harness.renderRow({ rowEpoch: 2, size: 90 });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);
  });

  it('keeps a flash scheduled by a one-shot child layout effect during StrictMode effect replay', () => {
    const harness = mountHarness();
    harness.renderRow({ strict: true, flashOnMount: true });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(harness.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlightsRegistry.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('does not resurrect a flash cleared in the same layout effect during StrictMode replay', () => {
    const harness = mountHarness();
    harness.renderRow({ strict: true, flashClearOnMount: true });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);
  });

  it('does not leak the first StrictMode frame when clearFlash runs right after mount', () => {
    const harness = mountHarness();
    harness.renderRow({ strict: true, flashOnMount: true });
    act(() => {
      harness.getApi().clearFlash();
      vi.advanceTimersByTime(50);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);
  });

  it('drops a pending flash when the scroll generation changes before its frame runs', () => {
    const harness = mountHarness();
    harness.renderRow();
    harness.flash({ generation: 2, advance: 50 });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);
  });

  it('cancels a pending flash frame on unmount before the animation frame runs', () => {
    const harness = mountHarness();
    harness.renderRow({ flashOnMount: true });
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');
    harness.unmount();
    expect(cancelSpy).toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(highlightsRegistry.size).toBe(0);
  });

  it('degrades gracefully without throwing when the quoted text is no longer in the message', () => {
    const harness = mountHarness();
    harness.renderRow();

    expect(() => {
      act(() => {
        harness.getApi().flashMessage(
          {
            messageId: 'a1',
            searchMatch: {
              snippet: 'deleted phrase that no longer exists',
              matchStart: 0,
              matchEnd: 14,
            },
          },
          'row-a1',
          1,
          0,
        );
        vi.advanceTimersByTime(50);
      });
    }).not.toThrow();

    expect(harness.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlightsRegistry.size).toBe(0);
  });
});
