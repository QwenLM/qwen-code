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

describe('useMessageLocate', () => {
  let root: Root;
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
    act(() => root.unmount());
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
    }: {
      flash: ReturnType<typeof useMessageLocate>['flashMessage'];
    }) {
      useLayoutEffect(() => {
        flash(
          {
            messageId: 'a1',
            searchMatch: {
              snippet: 'Second copy of retry backoff with jitter.',
              matchStart: 'Second copy of '.length,
              matchEnd: 'Second copy of retry backoff'.length,
            },
          },
          'row-a1',
          1,
          0,
        );
      }, [flash]);
      return null;
    }

    function Harness({
      showRow,
      rowEpoch,
      virtualItems,
      flashOnMount = false,
    }: {
      showRow: boolean;
      rowEpoch: number;
      virtualItems: VirtualItem[];
      flashOnMount?: boolean;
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
          {flashOnMount && <FlashOnMount flash={api.flashMessage} />}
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
    }) => {
      act(() => {
        const tree = (
          <Harness
            showRow={opts.showRow}
            rowEpoch={opts.rowEpoch ?? 1}
            virtualItems={opts.virtualItems ?? []}
            flashOnMount={opts.flashOnMount}
          />
        );
        root.render(opts.strict ? <StrictMode>{tree}</StrictMode> : tree);
      });
    };

    return {
      render,
      getApi: () => api,
      scrollToOffset,
      scrollGeneration,
    };
  }

  it('highlights a quoted span once a virtualized row mounts and clears on timeout without resurrecting on remount', () => {
    const harness = mountHarness();
    harness.render({ showRow: false, virtualItems: [] });

    const target: LocateFlashTarget = {
      messageId: 'a1',
      searchMatch: {
        snippet: 'Second copy of retry backoff with jitter.',
        matchStart: 'Second copy of '.length,
        matchEnd: 'Second copy of retry backoff'.length,
      },
    };

    act(() => {
      harness.getApi().flashMessage(target, 'row-a1', 1, 0);
      vi.advanceTimersByTime(20);
    });
    expect(harness.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlightsRegistry.size).toBe(0);

    // Virtual row mounts on a later frame.
    harness.render({
      showRow: true,
      rowEpoch: 1,
      virtualItems: [
        { key: 'row-a1', index: 0, start: 0, end: 80, size: 80, lane: 0 },
      ],
    });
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
    harness.render({
      showRow: true,
      rowEpoch: 2,
      virtualItems: [
        { key: 'row-a1', index: 0, start: 0, end: 84, size: 84, lane: 0 },
      ],
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);
  });

  it('dismisses highlight on Escape or clearFlash and prevents pending rAF or remount resurrection', () => {
    const harness = mountHarness();
    harness.render({
      showRow: true,
      rowEpoch: 1,
      virtualItems: [
        { key: 'row-a1', index: 0, start: 0, end: 80, size: 80, lane: 0 },
      ],
    });

    // Clear before the initial flashMessage rAF fires: flash must never appear.
    act(() => {
      harness.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: {
            snippet: 'Second copy of retry backoff with jitter.',
            matchStart: 'Second copy of '.length,
            matchEnd: 'Second copy of retry backoff'.length,
          },
        },
        'row-a1',
        1,
        0,
      );
      harness.getApi().clearFlash();
      vi.advanceTimersByTime(50);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);

    // Trigger again, let highlight appear, then dismiss with Escape.
    act(() => {
      harness.getApi().flashMessage(
        {
          messageId: 'a1',
          searchMatch: {
            snippet: 'Second copy of retry backoff with jitter.',
            matchStart: 'Second copy of '.length,
            matchEnd: 'Second copy of retry backoff'.length,
          },
        },
        'row-a1',
        1,
        0,
      );
      vi.advanceTimersByTime(20);
    });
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
    harness.render({
      showRow: true,
      rowEpoch: 2,
      virtualItems: [
        { key: 'row-a1', index: 0, start: 0, end: 90, size: 90, lane: 0 },
      ],
    });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(harness.getApi().flashTarget).toBeNull();
    expect(highlightsRegistry.size).toBe(0);
  });

  it('keeps a flash scheduled by a child layout effect during StrictMode effect replay', () => {
    const harness = mountHarness();
    harness.render({
      showRow: true,
      strict: true,
      flashOnMount: true,
      virtualItems: [
        { key: 'row-a1', index: 0, start: 0, end: 80, size: 80, lane: 0 },
      ],
    });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(harness.getApi().flashTarget?.messageId).toBe('a1');
    expect(highlightsRegistry.get('qwen-conversation-search')?.size).toBe(1);
  });

  it('degrades gracefully without throwing when the quoted text is no longer in the message', () => {
    const harness = mountHarness();
    harness.render({
      showRow: true,
      rowEpoch: 1,
      virtualItems: [
        { key: 'row-a1', index: 0, start: 0, end: 80, size: 80, lane: 0 },
      ],
    });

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
