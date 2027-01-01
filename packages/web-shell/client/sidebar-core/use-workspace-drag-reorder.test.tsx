/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, type DragEvent, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useWorkspaceDragReorder,
  type UseWorkspaceDragReorderResult,
} from './use-workspace-drag-reorder';

interface DragHarnessProps {
  enabled: boolean;
  visibleKeys: readonly string[];
  canDragKey?: (key: string) => boolean;
  resetKey?: string;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  onReorder: (movedKey: string, targetKey: string, after: boolean) => void;
  onUpdate: (value: UseWorkspaceDragReorderResult) => void;
}

function DragHarness({
  enabled,
  visibleKeys,
  canDragKey,
  resetKey,
  scrollContainerRef,
  onReorder,
  onUpdate,
}: DragHarnessProps) {
  onUpdate(
    useWorkspaceDragReorder({
      enabled,
      visibleKeys,
      canDragKey,
      resetKey,
      scrollContainerRef,
      onReorder,
    }),
  );
  return null;
}

describe('useWorkspaceDragReorder', () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: UseWorkspaceDragReorderResult;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('cancels an active drag when canDragKey drops for the dragged source', async () => {
    const keys = ['local:/a', 'managed:m1'];
    const onReorder = vi.fn();
    let allowManaged = true;
    const render = () =>
      act(() =>
        root.render(
          <DragHarness
            enabled
            visibleKeys={keys}
            canDragKey={(key) =>
              key.startsWith('managed:') ? allowManaged : true
            }
            onReorder={onReorder}
            onUpdate={(value) => {
              current = value;
            }}
          />,
        ),
      );
    render();
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    act(() => {
      current.startDrag('managed:m1', {
        dataTransfer: transfer,
      } as unknown as DragEvent<HTMLElement>);
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(current.isDragging).toBe(true);

    // Managed loses reorder capability while local stays enabled -> must cancel immediately.
    allowManaged = false;
    render();
    expect(current.isDragging).toBe(false);
    expect(current.getDragHandleProps('managed:m1')).toBeUndefined();
    expect(current.getDragHandleProps('local:/a')).toBeDefined();
  });

  it('retries clamped scrollTop restoration on the next animation frame', async () => {
    const keys = ['local:/a', 'managed:m1'];
    let maxScroll = 200;
    let scrollValue = 150;
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollValue,
      set: (value: number) => {
        scrollValue = Math.min(value, maxScroll);
      },
    });
    const scrollRef: RefObject<HTMLElement | null> = { current: scroller };
    let queuedFrame: FrameRequestCallback | undefined;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queuedFrame = cb;
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      queuedFrame = undefined;
    });

    act(() =>
      root.render(
        <DragHarness
          enabled
          visibleKeys={keys}
          scrollContainerRef={scrollRef}
          onReorder={vi.fn()}
          onUpdate={(value) => {
            current = value;
          }}
        />,
      ),
    );
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    act(() => {
      current.startDrag('local:/a', {
        dataTransfer: transfer,
      } as unknown as DragEvent<HTMLElement>);
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(current.isDragging).toBe(true);

    // Simulate portaled managed rows still collapsed during layout commit (maxScroll clamped to 40).
    maxScroll = 40;
    scrollValue = 0;
    act(() => {
      current.endDrag();
    });
    expect(scrollValue).toBe(40);
    expect(queuedFrame).toBeDefined();

    // Once passive host-sync expands the portaled rows, the rAF retry restores the full 150px.
    maxScroll = 200;
    act(() => {
      queuedFrame?.(16);
    });
    expect(scrollValue).toBe(150);
  });

  it('cancels a queued scroll retry when resetKey changes or the user scrolls manually', async () => {
    const keys = ['local:/a', 'managed:m1'];
    let maxScroll = 200;
    let scrollValue = 150;
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollValue,
      set: (value: number) => {
        scrollValue = Math.min(value, maxScroll);
      },
    });
    const scrollRef: RefObject<HTMLElement | null> = { current: scroller };
    let queuedFrame: FrameRequestCallback | undefined;
    const cancelSpy = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation(() => {
        queuedFrame = undefined;
      });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      queuedFrame = cb;
      return 7;
    });

    const mount = (resetKey: string) =>
      act(() =>
        root.render(
          <DragHarness
            enabled
            visibleKeys={keys}
            resetKey={resetKey}
            scrollContainerRef={scrollRef}
            onReorder={vi.fn()}
            onUpdate={(value) => {
              current = value;
            }}
          />,
        ),
      );
    mount('host-a');
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    act(() => {
      current.startDrag('local:/a', {
        dataTransfer: transfer,
      } as unknown as DragEvent<HTMLElement>);
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    maxScroll = 40;
    scrollValue = 0;
    act(() => {
      current.endDrag();
    });
    expect(queuedFrame).toBeDefined();

    // Switching resetKey must cancel the pending frame instead of restoring old scrollTop.
    mount('host-b');
    expect(cancelSpy).toHaveBeenCalledWith(7);
    expect(queuedFrame).toBeUndefined();

    // Manual scroll before the frame fires must not be overwritten.
    maxScroll = 200;
    scrollValue = 150;
    act(() => {
      current.startDrag('local:/a', {
        dataTransfer: transfer,
      } as unknown as DragEvent<HTMLElement>);
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    maxScroll = 40;
    scrollValue = 0;
    act(() => {
      current.endDrag();
    });
    maxScroll = 200;
    scrollValue = 12;
    act(() => {
      queuedFrame?.(16);
    });
    expect(scrollValue).toBe(12);
  });

  it('does not leak a pre-timer scrollTop into a new resetKey scope', () => {
    const keys = ['local:/a', 'managed:m1'];
    let scrollValue = 150;
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollValue,
      set: (value: number) => {
        scrollValue = value;
      },
    });
    const scrollRef: RefObject<HTMLElement | null> = { current: scroller };
    const mount = (resetKey: string) =>
      act(() =>
        root.render(
          <DragHarness
            enabled
            visibleKeys={keys}
            resetKey={resetKey}
            scrollContainerRef={scrollRef}
            onReorder={vi.fn()}
            onUpdate={(value) => {
              current = value;
            }}
          />,
        ),
      );
    mount('host-a');
    const transfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    act(() => {
      current.startDrag('local:/a', {
        dataTransfer: transfer,
      } as unknown as DragEvent<HTMLElement>);
    });
    // Switch host before the 0ms timer fires; new host scrolled to 0 must stay 0.
    scrollValue = 0;
    mount('host-b');
    expect(scrollValue).toBe(0);
  });
});
