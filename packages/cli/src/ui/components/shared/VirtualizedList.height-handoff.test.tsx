/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef } from 'react';
import { render } from 'ink-testing-library';
import { Box, Text } from 'ink';
import { describe, expect, it } from 'vitest';
import {
  SCROLL_TO_ITEM_END,
  VirtualizedList,
  type VirtualizedListRef,
} from './VirtualizedList.js';

interface TestItem {
  id: number;
  text: string;
}

const keyExtractor = (item: TestItem) =>
  item.id >= 0 ? `h-${item.id}` : `p-${-item.id - 1}`;

const heightCacheKey = (item: TestItem) => `msg:${item.text}`;

describe('VirtualizedList height handoff across key transitions', () => {
  it('preserves measured height when a pending item commits under a new id', async () => {
    const ref: { current: VirtualizedListRef<TestItem> | null } = {
      current: null,
    };
    const transitionViewportStates: Array<{
      id: number;
      isInViewport: boolean;
    }> = [];
    let recordingTransition = false;

    function Harness({ items }: { items: TestItem[] }) {
      const listRef = useRef<VirtualizedListRef<TestItem>>(null);
      ref.current = listRef.current;
      return (
        <Box width={40} height={10}>
          <VirtualizedList
            ref={(instance) => {
              listRef.current = instance;
              ref.current = instance;
            }}
            data={items}
            keyExtractor={keyExtractor}
            heightCacheKey={heightCacheKey}
            estimatedItemHeight={() => 2}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={10}
            renderItem={({ item, isInViewport }) => {
              if (recordingTransition) {
                transitionViewportStates.push({ id: item.id, isInViewport });
              }
              return (
                <Box flexDirection="column">
                  {item.text.split('\n').map((line, i) => (
                    <Text key={i}>{line}</Text>
                  ))}
                </Box>
              );
            }}
          />
        </Box>
      );
    }

    const longBody = Array.from({ length: 18 }, (_, i) => `row-${i + 1}`).join(
      '\n',
    );
    const pendingItems: TestItem[] = [
      { id: 1, text: 'banner-1\nbanner-2\nbanner-3\nbanner-4\nbanner-5' },
      { id: -1, text: longBody },
    ];

    const { rerender, lastFrame, unmount } = render(
      <Harness items={pendingItems} />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const beforeScroll = ref.current?.getScrollState();
    expect(beforeScroll?.scrollHeight).toBe(23);
    expect(lastFrame()).toContain('row-18');
    expect(lastFrame()).not.toContain('banner-1');

    // Commit the pending item under a new history id: without height handoff
    // its height would drop from 18 to estimatedItemHeight (2) on the initial
    // pre-measurement render, collapsing scrollHeight to 7 and marking the
    // top banner in-viewport on the transition frame.
    const committedItems: TestItem[] = [
      { id: 1, text: 'banner-1\nbanner-2\nbanner-3\nbanner-4\nbanner-5' },
      { id: 2, text: longBody },
    ];
    recordingTransition = true;
    act(() => {
      rerender(<Harness items={committedItems} />);
    });
    recordingTransition = false;

    expect(
      transitionViewportStates.some((s) => s.id === 1 && s.isInViewport),
    ).toBe(false);
    expect(transitionViewportStates.find((s) => s.id === 2)?.isInViewport).toBe(
      true,
    );

    const duringTransition = ref.current?.getScrollState();
    expect(duringTransition?.scrollHeight).toBe(23);
    expect(lastFrame()).toContain('row-18');
    expect(lastFrame()).not.toContain('banner-1');

    unmount();
  });

  it('keeps the auto-hide scrollbar hidden on streaming growth and shows it on explicit user scroll', async () => {
    const ref: { current: VirtualizedListRef<TestItem> | null } = {
      current: null,
    };

    function Harness({ items }: { items: TestItem[] }) {
      return (
        <Box width={30} height={5}>
          <VirtualizedList
            ref={(instance) => {
              ref.current = instance;
            }}
            data={items}
            keyExtractor={keyExtractor}
            estimatedItemHeight={() => 1}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            showScrollbar={true}
            renderItem={({ item }) => <Text>{item.text}</Text>}
          />
        </Box>
      );
    }

    const makeList = (count: number): TestItem[] =>
      Array.from({ length: count }, (_, i) => ({
        id: i + 1,
        text: `line-${i + 1}`,
      }));

    const { rerender, lastFrame, unmount } = render(
      <Harness items={makeList(8)} />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Streaming appends more rows while sticking to bottom: scrollbar stays hidden
    act(() => {
      rerender(<Harness items={makeList(14)} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(lastFrame()).not.toContain('█');
    expect(lastFrame()).not.toContain('│');

    // Explicit user scroll flashes the scrollbar
    act(() => {
      ref.current?.scrollBy(-2);
    });
    expect(lastFrame()).toContain('█');

    unmount();
  });
});
