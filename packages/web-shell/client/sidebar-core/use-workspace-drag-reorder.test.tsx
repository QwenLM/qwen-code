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
  scrollContainerRef?: RefObject<HTMLElement | null>;
  onReorder: (movedKey: string, targetKey: string, after: boolean) => void;
  onUpdate: (value: UseWorkspaceDragReorderResult) => void;
}

function DragHarness({
  enabled,
  visibleKeys,
  canDragKey,
  scrollContainerRef,
  onReorder,
  onUpdate,
}: DragHarnessProps) {
  onUpdate(
    useWorkspaceDragReorder({
      enabled,
      visibleKeys,
      canDragKey,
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
});
