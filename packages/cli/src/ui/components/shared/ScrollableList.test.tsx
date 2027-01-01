/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { createRef, useState } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render } from 'ink-testing-library';
import { act } from '@testing-library/react';
import { Text } from 'ink';
import { ScrollableList, type ScrollableListRef } from './ScrollableList.js';
import { SCROLL_TO_ITEM_END } from './VirtualizedList.js';
import { KeypressProvider } from '../../contexts/KeypressContext.js';

vi.mock('../../utils/measure-element-position.js', () => ({
  measureElementPosition: () => ({ x: 0, y: 0, width: 40, height: 5 }),
}));

// ink-testing-library's fake stdout has no `isTTY`, but `useMouseEvents` now
// gates SGR mouse mode on `stdout.isTTY` (so it never leaks escapes into piped
// output). Report a TTY here so the scrollbar/wheel pipeline arms as it does in
// a real terminal; without this the mouse-scroll assertions never receive
// events. Preserve every other ink export.
vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdout: () => ({
      stdout: { write: vi.fn(), isTTY: true },
      writeToStdout: vi.fn(),
    }),
  };
});

type Item = { id: number; label: string };

afterEach(cleanup);

// `useKeypress` (called unconditionally inside ScrollableList) requires a
// KeypressProvider ancestor or it throws. Wrap every test render in one.
const withKeypress = (children: React.ReactNode) => (
  <KeypressProvider kittyProtocolEnabled={false}>{children}</KeypressProvider>
);

const makeItems = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, label: `item-${i}` }));

// Mouse wheel/drag scrolling is coalesced to one viewport update per ~16ms
// frame (useFrameCoalescedFlush). Wait past that window so the real timer
// fires before asserting — this exercises the production batching path.
const flushScrollFrame = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });

const keyExtractor = (item: Item) => `k-${item.id}`;
const estimatedItemHeight = () => 1;

const ESC = '\x1b';
const wheelUp = (col = 1, row = 1) => `${ESC}[<64;${col};${row}M`;
const wheelDown = (col = 1, row = 1) => `${ESC}[<65;${col};${row}M`;
const leftPress = (col: number, row: number) => `${ESC}[<0;${col};${row}M`;
const leftDrag = (col: number, row: number) => `${ESC}[<32;${col};${row}M`;
const leftRelease = (col: number, row: number) => `${ESC}[<0;${col};${row}m`;

describe('<ScrollableList /> mouse scrolling', () => {
  it('routes wheel SGR events to viewport scroll (window shifts)', async () => {
    // When scrolled to top, item-0 is in the visible window; after enough
    // wheel-down events it should be scrolled out; wheel-up brings it back.
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;

    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    // Initially scrolled to top: item-0 .. item-4 visible.
    expect(lastFrame()).toContain('item-0');

    // Feed several wheel-down events.
    await act(async () => {
      for (let i = 0; i < 5; i++) stdin.write(wheelDown(5, 5));
    });
    await flushScrollFrame();
    // After scrolling down, item-0 should no longer be in the window.
    expect(lastFrame()).not.toContain('item-0');

    // Wheel back up to bring item-0 back into view.
    await act(async () => {
      for (let i = 0; i < 10; i++) stdin.write(wheelUp(5, 5));
    });
    await flushScrollFrame();
    expect(lastFrame()).toContain('item-0');
  });

  it('ignores wheel events outside the viewport rect so dropdown wheel does not bleed through', async () => {
    const listRef = createRef<ScrollableListRef<Item>>();
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        ref={listRef}
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(listRef.current?.getScrollState().scrollTop).toBe(0);

    // Viewport mock is { x: 0, y: 0, width: 40, height: 5 } (1-based rows 1..5).
    // Wheel at row 12 (e.g. over a suggestion dropdown below the transcript) must be ignored.
    await act(async () => {
      for (let i = 0; i < 5; i++) stdin.write(wheelDown(5, 12));
    });
    await flushScrollFrame();
    expect(listRef.current?.getScrollState().scrollTop).toBe(0);
  });

  it('preserves one row per event for a wheel burst within the viewport budget', async () => {
    const listRef = createRef<ScrollableListRef<Item>>();
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        ref={listRef}
        hasFocus
        data={makeItems(200)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        initialScrollOffsetInIndex={SCROLL_TO_ITEM_END}
        containerHeight={50}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(listRef.current?.getScrollState().scrollTop).toBe(150);

    await act(async () => {
      for (let i = 0; i < 30; i++) stdin.write(wheelUp(5, 5));
    });
    await flushScrollFrame();

    await vi.waitFor(() => {
      expect(listRef.current?.getScrollState().scrollTop).toBe(120);
    });
  });

  it('does not crash when hasFocus is false (mouse pipeline inactive)', () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus={false}
        data={makeItems(10)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    expect(() => {
      stdin.write(wheelUp());
    }).not.toThrow();
  });

  it.each(['coast', 'reverse', 'press', 'keyboard', 'imperative'])(
    'bounds buffered motion after %s takes over',
    async (takeover) => {
      const listRef = createRef<ScrollableListRef<Item>>();
      const { stdin, rerender } = render(
        withKeypress(
          <ScrollableList<Item>
            ref={listRef}
            hasFocus
            data={makeItems(200)}
            renderItem={({ item }) => <Text>{item.label}</Text>}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />,
        ),
      );
      // Trigger the measurement pass before delivering pointer input.
      rerender(
        withKeypress(
          <ScrollableList<Item>
            ref={listRef}
            hasFocus
            data={makeItems(200)}
            renderItem={({ item }) => <Text>{item.label}</Text>}
            estimatedItemHeight={estimatedItemHeight}
            keyExtractor={keyExtractor}
            initialScrollIndex={SCROLL_TO_ITEM_END}
            containerHeight={5}
            width={40}
            showScrollbar={false}
          />,
        ),
      );
      await act(async () => {});
      expect(listRef.current?.getScrollState().scrollTop).toBe(195);
      await act(async () => {
        stdin.write(wheelUp(5, 3).repeat(30));
        if (takeover === 'reverse') stdin.write(wheelDown(5, 3));
        if (takeover === 'press') stdin.write(leftPress(5, 3));
        if (takeover === 'keyboard') stdin.write(`${ESC}[1;5F`);
        if (takeover === 'imperative') listRef.current?.scrollToEnd();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      const offset = listRef.current?.getScrollState().scrollTop;
      if (takeover === 'coast') expect(offset).toBe(190);
      else if (takeover === 'press') expect(offset).toBe(194);
      else expect(offset).toBe(195);
    },
  );

  it('does not move the rendered window on content-area clicks', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(20)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    const before = lastFrame();

    await act(async () => {
      stdin.write(leftPress(5, 5));
      stdin.write(leftDrag(5, 6));
      stdin.write(leftRelease(5, 6));
    });
    await flushScrollFrame();
    expect(lastFrame()).toBe(before);
  });

  it('drags the scrollbar to scroll the viewport', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(40, 5));
      stdin.write(leftRelease(40, 5));
    });
    await flushScrollFrame();

    expect(lastFrame()).not.toContain('item-0');
    expect(lastFrame()).toContain('item-49');
  });

  it('drags the scrollbar to an intermediate viewport position', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(40, 3));
      stdin.write(leftRelease(40, 3));
    });
    await flushScrollFrame();

    expect(lastFrame()).not.toContain('item-0');
    expect(lastFrame()).toContain('item-23');
    expect(lastFrame()).not.toContain('item-49');
  });

  it('keeps dragging after the pointer leaves the scrollbar column', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(35, 5));
      stdin.write(leftRelease(35, 5));
    });
    await flushScrollFrame();

    expect(lastFrame()).not.toContain('item-0');
    expect(lastFrame()).toContain('item-49');
  });

  it('a scrollbar press cancels a still-pending wheel flush', async () => {
    // Regression: a wheel burst schedules a coalesced flush; clicking the
    // scrollbar within that window must drop the queued wheel delta so the
    // timer can't yank the view off the just-clicked row.
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    // Wheel down (queues a flush), then immediately click the top of the
    // scrollbar — all before the frame timer fires.
    await act(async () => {
      stdin.write(wheelDown(5, 5));
      stdin.write(wheelDown(5, 5));
      stdin.write(leftPress(40, 1));
      stdin.write(leftRelease(40, 1));
    });
    await flushScrollFrame();

    // The press pinned the top; the canceled wheel must not have scrolled away.
    expect(lastFrame()).toContain('item-0');
  });

  it('PR17541 R1-6 clears a scrollbar drag across focus loss before hover', async () => {
    let setFocused!: (value: boolean) => void;
    function Wrapper() {
      const [focused, updateFocused] = useState(true);
      setFocused = updateFocused;
      return (
        <ScrollableList<Item>
          hasFocus={focused}
          data={makeItems(50)}
          renderItem={({ item }) => <Text>{item.label}</Text>}
          estimatedItemHeight={estimatedItemHeight}
          keyExtractor={keyExtractor}
          initialScrollIndex={0}
          containerHeight={5}
          width={40}
          showScrollbar
        />
      );
    }
    const view = render(withKeypress(<Wrapper />));
    view.rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    await act(async () => {
      view.stdin.write(leftPress(40, 1));
    });
    await act(async () => {
      setFocused(false);
    });
    await flushScrollFrame();
    await act(async () => {
      setFocused(true);
    });
    await flushScrollFrame();
    const beforeHover = view.lastFrame();
    await act(async () => {
      view.stdin.write(`${ESC}[<35;5;5M`);
    });
    await flushScrollFrame();
    expect(view.lastFrame()).toBe(beforeHover);
    expect(view.lastFrame()).toContain('item-0');
  });

  it('a focus loss cancels a still-pending wheel flush', async () => {
    // Regression: whoever takes focus may have just pulled the tail into view
    // (a pending approval dialog at the end of the transcript). A burst armed
    // before that flip must not land after it — with both subscribers now off,
    // it scrolls the answering surface out of the render window and nothing on
    // this list can bring it back.
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = ({ focused }: { focused: boolean }) => (
      <ScrollableList<Item>
        hasFocus={focused}
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(
      withKeypress(<Wrapper focused />),
    );
    rerender(withKeypress(<Wrapper focused />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    // Queue a burst, then take focus away inside the same coalescing window.
    await act(async () => {
      stdin.write(wheelDown(5, 5));
      stdin.write(wheelDown(5, 5));
      rerender(withKeypress(<Wrapper focused={false} />));
    });
    await flushScrollFrame();

    expect(lastFrame()).toContain('item-1');
    expect(lastFrame()).not.toContain('item-6');
  });

  it('does not start a scrollbar drag when content fits the viewport', async () => {
    const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(3)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    const before = lastFrame();

    await act(async () => {
      stdin.write(leftPress(40, 1));
      stdin.write(leftDrag(40, 5));
      stdin.write(leftRelease(40, 5));
    });
    await flushScrollFrame();

    expect(lastFrame()).toBe(before);
  });
});

// ANSI escape sequences for keyboard scroll commands.
// Modifier encoding: CSI code ; (1 + modifier_bits) char
// shift = bit 0 → modifier param = 2; ctrl = bit 2 → modifier param = 5
const SHIFT_UP = `${ESC}[1;2A`;
const SHIFT_DOWN = `${ESC}[1;2B`;
const PAGE_UP = `${ESC}[5~`;
const PAGE_DOWN = `${ESC}[6~`;
const CTRL_HOME = `${ESC}[1;5H`;
const CTRL_END = `${ESC}[1;5F`;

describe('<ScrollableList /> keyboard scroll', () => {
  const renderItem = ({ item }: { item: Item }) => <Text>{item.label}</Text>;

  it('Shift+Up scrolls up by 1 line', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={10}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');

    await act(async () => {
      for (let i = 0; i < 15; i++) stdin.write(SHIFT_UP);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');
  });

  it('Shift+Down scrolls down by 1 line', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      for (let i = 0; i < 5; i++) stdin.write(SHIFT_DOWN);
    });
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');
  });

  it('PageUp scrolls up by one page (containerHeight lines)', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={20}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');

    // 4 PageUp with containerHeight=5 scrolls 20 lines → item-0 visible
    await act(async () => {
      for (let i = 0; i < 4; i++) stdin.write(PAGE_UP);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');
  });

  it('PageDown scrolls down by one page', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(PAGE_DOWN);
    });
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');
  });

  it('Ctrl+Home scrolls to the very top', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).not.toContain('item-0');

    await act(async () => {
      stdin.write(CTRL_HOME);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');
  });

  it('Ctrl+End scrolls to the very bottom', async () => {
    const Wrapper = () => (
      <ScrollableList<Item>
        hasFocus
        data={makeItems(50)}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={0}
        containerHeight={5}
        width={40}
        showScrollbar={false}
      />
    );

    const { stdin, lastFrame, rerender } = render(withKeypress(<Wrapper />));
    rerender(withKeypress(<Wrapper />));
    await act(async () => {});
    expect(lastFrame()).toContain('item-0');

    await act(async () => {
      stdin.write(CTRL_END);
    });
    await act(async () => {});
    expect(lastFrame()).toContain('item-49');
  });
});
