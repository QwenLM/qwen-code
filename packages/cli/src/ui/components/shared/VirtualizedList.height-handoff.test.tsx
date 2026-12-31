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
            renderItem={({ item }) => (
              <Box flexDirection="column">
                {item.text.split('\n').map((line, i) => (
                  <Text key={i}>{line}</Text>
                ))}
              </Box>
            )}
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
    // its height would drop from 18 to estimatedItemHeight (2), collapsing
    // scrollHeight to 7 and flashing the top banner on the transition frame.
    const committedItems: TestItem[] = [
      { id: 1, text: 'banner-1\nbanner-2\nbanner-3\nbanner-4\nbanner-5' },
      { id: 2, text: longBody },
    ];
    act(() => {
      rerender(<Harness items={committedItems} />);
    });

    const duringTransition = ref.current?.getScrollState();
    expect(duringTransition?.scrollHeight).toBe(23);
    expect(lastFrame()).toContain('row-18');
    expect(lastFrame()).not.toContain('banner-1');

    unmount();
  });
});
