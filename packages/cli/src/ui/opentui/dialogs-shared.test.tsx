/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Hook-level tests for useDialogSelect: the numeric quick-select timer
 * lifecycle and the resyncKey cursor re-sync.
 */

import React from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const handlers = vi.hoisted(
  () => [] as Array<(key: { name: string; sequence?: string }) => void>,
);

vi.mock('@opentui/react', async () => ({
  useAppContext: (
    await import('../../test-utils/opentui-catalog.js')
  ).catalogAppContext(handlers),
  useKeyboard: (
    handler: (key: { name: string; sequence?: string }) => void,
  ) => {
    handlers.push(handler);
  },
}));

const runtime = vi.hoisted(() => ({
  async build() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: Record<string, unknown> | null,
      key?: React.Key,
    ) => {
      if (type === 'box' || type === 'text')
        return React.createElement(
          type === 'text' ? 'span' : 'div',
          { key, 'data-id': props?.['id'] },
          props?.['children'] as React.ReactNode,
        );
      return React.createElement(type as React.ElementType, { ...props, key });
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  },
}));
vi.mock('@opentui/react/jsx-runtime', () => runtime.build());
vi.mock('@opentui/react/jsx-dev-runtime', () => runtime.build());

// theme.ts builds a SyntaxStyle at module scope; the native FFI is
// unavailable in the test runtime.
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import {
  DialogSelect,
  dialogAreaWidth,
  dialogContentWidth,
  useDialogSelect,
} from './dialogs-shared.js';
import { useModelSearch } from '../hooks/use-model-search.js';
import { toOriginalKey } from './key-map.js';
import { NUMBER_SELECT_TIMEOUT_MS } from './dialogs-core.js';

describe('dialogAreaWidth', () => {
  it('leaves room for the two-column margins ink puts around every popup', () => {
    expect(dialogAreaWidth(100)).toBe(96);
    expect(dialogAreaWidth(80)).toBe(76);
  });

  it('caps at 100 so a wide terminal does not stretch the border', () => {
    expect(dialogAreaWidth(120)).toBe(100);
    expect(dialogAreaWidth(200)).toBe(100);
  });
});

describe('dialogContentWidth', () => {
  it('drops the frame border and padding on both sides', () => {
    // 92 is the rule width ink's model dialog measures at a 100-column
    // terminal, and a full-width rule has to be spelled out to it because
    // OpenTUI has no single-sided border to draw one with.
    expect(dialogContentWidth(100)).toBe(92);
    expect(dialogContentWidth(120)).toBe(96);
    expect(dialogContentWidth(4)).toBe(0);
  });
});

const items = Array.from({ length: 15 }, (_, i) => ({
  key: `item-${i}`,
  value: `item-${i}`,
}));

const press = (key: { name: string; sequence?: string }) => {
  const handler = handlers[handlers.length - 1];
  if (!handler) throw new Error('no keyboard handler registered');
  act(() => handler(key));
};

/** One React batch: the renderer delivers a burst of keys to the handler
 *  registered by the last render, with no re-render in between. */
const pressBatched = (keys: Array<{ name: string; sequence?: string }>) => {
  const handler = handlers[handlers.length - 1];
  if (!handler) throw new Error('no keyboard handler registered');
  act(() => {
    for (const key of keys) handler(key);
  });
};

describe('useDialogSelect numeric quick-select', () => {
  beforeEach(() => {
    handlers.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('blocks stale selections within search key bursts and keeps arrow navigation', () => {
    const onSelect = vi.fn();
    const { result } = renderHook(() => {
      const search = useModelSearch();
      const list = useDialogSelect({
        items,
        numbers: !search.searching,
        ignoreKey: search.ignoreListKey,
        onSelect,
      });
      return { search, list };
    });
    const type = (sequence: string) => {
      const key = { name: sequence, sequence };
      result.current.search.handleKey(toOriginalKey(key));
      handlers.at(-1)!(key);
    };
    act(() => {
      type('/');
      type('2');
    });
    expect(result.current.search.matches('1', '', '')).toBe(false);
    expect(result.current.search.matches('2', '', '')).toBe(true);
    act(() => {
      type('j');
      handlers.at(-1)!({ name: 'return' });
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(result.current.list.activeIndex).toBe(0);
    press({ name: 'down' });
    press({ name: 'k', sequence: 'k' });
    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('item-1');
  });

  it('flushes the pending single-digit selection on timeout', () => {
    const onSelect = vi.fn();
    renderHook(() => useDialogSelect({ items, numbers: true, onSelect }));
    press({ name: '1', sequence: '1' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).toHaveBeenCalledWith('item-0');
  });

  it('rejects a digit whose row falls outside the painted window', () => {
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    // Row 5 is beyond the three-row window: the keystroke is ignored entirely
    // rather than committing a row the user was never shown.
    press({ name: '5', sequence: '5' });
    expect(onSelect).not.toHaveBeenCalled();
    expect(result.current.activeIndex).toBe(0);

    // A row inside the window still quick-selects.
    press({ name: '3', sequence: '3' });
    expect(onSelect).toHaveBeenCalledWith('item-2');
  });

  it('lets a multi-digit number reach a painted row past a scrolled window', () => {
    // Fifteen rows in a three-row window scrolled to rows 11-13: the painted
    // labels read 11. 12. 13., so typing 12 must select the twelfth row. A
    // guard that tests every PREFIX against the window refuses the leading 1
    // (row one is not painted) and clears the buffer, so the row can never be
    // typed; only a completed number is tested.
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    for (let i = 0; i < 12; i++) press({ name: 'down' });
    expect(result.current.activeIndex).toBe(12);
    expect(result.current.scrollOffset).toBe(10);

    press({ name: '1', sequence: '1' });
    // The prefix's own row (1) is unpainted, so the highlight must not move
    // and no flush is armed — but the buffer survives for the next digit.
    expect(result.current.activeIndex).toBe(12);
    press({ name: '2', sequence: '2' });

    expect(onSelect).toHaveBeenCalledWith('item-11');
  });

  it('expires a refused prefix, so it cannot complete against a later digit', () => {
    // Fifteen rows in a three-row window scrolled to rows 11-13: the leading
    // 1 addresses row one, which is unpainted, so it is kept only as a
    // prefix. With no expiry the buffer outlives the keystroke sequence, and
    // a 1 pressed a minute later completes 11 — committing a row the second
    // keystroke never addressed.
    const onSelect = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    for (let i = 0; i < 12; i++) press({ name: 'down' });
    expect(result.current.scrollOffset).toBe(10);

    press({ name: '1', sequence: '1' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    press({ name: '1', sequence: '1' });

    expect(onSelect).not.toHaveBeenCalled();
    expect(result.current.activeIndex).toBe(12);
  });

  it('disarms the pending flush when a follow-up digit leaves the window', () => {
    const onSelect = vi.fn();
    renderHook(() =>
      useDialogSelect({ items, numbers: true, maxItemsToShow: 3, onSelect }),
    );
    press({ name: '1', sequence: '1' });
    // '12' addresses row twelve, outside the three-row window: the buffer
    // resets and the pending timer must not fire a stale commit.
    press({ name: '2', sequence: '2' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('disarms the pending flush when a follow-up digit is invalid', () => {
    const onSelect = vi.fn();
    renderHook(() => useDialogSelect({ items, numbers: true, onSelect }));
    press({ name: '1', sequence: '1' });
    // '19' is out of range: the buffer resets and the pending timer must
    // not fire a stale commit of the pre-digit highlight.
    press({ name: '9', sequence: '9' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('refuses the pending flush when the window shrank past the highlight', () => {
    // The digit armed the flush against the window it was typed into. A
    // resize inside the timeout window can leave the highlight unpainted,
    // and the flush would then commit it with no row on screen to show for
    // the choice.
    const onSelect = vi.fn();
    const { rerender } = renderHook(
      ({ maxItemsToShow }: { maxItemsToShow: number }) =>
        useDialogSelect({ items, numbers: true, maxItemsToShow, onSelect }),
      { initialProps: { maxItemsToShow: items.length } },
    );
    press({ name: '1', sequence: '1' });
    rerender({ maxItemsToShow: 0 });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('fires onSelect exactly once on the timeout flush (R2-1, StrictMode)', () => {
    const onSelect = vi.fn();
    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <React.StrictMode>{children}</React.StrictMode>
    );
    renderHook(() => useDialogSelect({ items, numbers: true, onSelect }), {
      wrapper: Wrapper,
    });
    press({ name: '1', sequence: '1' });
    act(() => {
      vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('item-0');
  });
});

describe('useDialogSelect cursor within one key batch', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('ignores the arrows while the budget paints no rows', () => {
    // The zero-row budget that refuses Enter has no painted row for the
    // arrows to reach either: highlightIndex fires onHighlight, and on a
    // highlight-driven step like the scope one that alone retargets what the
    // next Enter writes.
    const onHighlight = vi.fn();
    const { result } = renderHook(() =>
      useDialogSelect({
        items,
        numbers: false,
        maxItemsToShow: 0,
        onHighlight,
      }),
    );
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(0);
    expect(onHighlight).not.toHaveBeenCalled();
  });

  it('moves the highlight once per arrow key in a single batch', () => {
    const { result } = renderHook(() =>
      useDialogSelect({ items, numbers: false }),
    );
    pressBatched([{ name: 'down' }, { name: 'down' }, { name: 'down' }]);
    expect(result.current.activeIndex).toBe(3);
  });

  it('selects the row the batch arrows reached, not the pre-batch one', () => {
    const onSelect = vi.fn();
    renderHook(() => useDialogSelect({ items, numbers: false, onSelect }));
    pressBatched([
      { name: 'down' },
      { name: 'down' },
      { name: 'return', sequence: '\r' },
    ]);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('item-2');
  });

  it('refuses Enter when the batch walked the highlight off the painted row', () => {
    // One painted row, held ↓: the burst writes the cursor through its ref
    // while `scrollOffset` stays at the value this render painted with, and
    // no render happens between the keys, so Enter would commit a row the
    // screen never showed as highlighted.
    const onSelect = vi.fn();
    renderHook(() =>
      useDialogSelect({
        items,
        numbers: false,
        maxItemsToShow: 1,
        initialIndex: items.length - 1,
        onSelect,
      }),
    );
    pressBatched([
      { name: 'down' },
      { name: 'down' },
      { name: 'return', sequence: '\r' },
    ]);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('useDialogSelect setActiveIndex (ink SET_ACTIVE_INDEX parity)', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('labels a real disabled row and keeps Enter a no-op on it', () => {
    const mixed = [
      { key: 'heading', value: 'Marketplaces', disabled: true },
      { key: 'live', value: 'Add new' },
    ];
    const onSelect = vi.fn();
    let focusDisabled = () => {};
    function List() {
      const selection = useDialogSelect({ items: mixed, onSelect });
      focusDisabled = () => selection.setActiveIndex(0);
      return React.createElement(DialogSelect, {
        items: mixed,
        activeIndex: selection.activeIndex,
        scrollOffset: selection.scrollOffset,
        onSelectIndex: selection.selectIndex,
      });
    }
    const { container } = render(React.createElement(List));
    expect(container.textContent).toContain('Marketplaces');
    expect(container.textContent).toContain('Add new');
    const disabled = container.querySelector(
      '[data-id="screen-reader-unselected-option-disabled"]',
    );
    expect(disabled?.textContent).toContain('Marketplaces');
    expect(
      container.querySelector('[data-id="screen-reader-selected-option"]')
        ?.textContent,
    ).toContain('Add new');
    act(() => focusDisabled());
    expect(disabled?.getAttribute('data-id')).toBe(
      'screen-reader-selected-option-disabled',
    );
    press({ name: 'return', sequence: '\r' });
    expect(onSelect).not.toHaveBeenCalled();
    press({ name: 'down' });
    press({ name: 'return', sequence: '\r' });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('Add new');
  });

  it('setActiveIndex can land on a disabled row (R2-2)', () => {
    const mixed = [
      { key: 'a', value: 'a' },
      { key: 'b', value: 'b', disabled: true },
      { key: 'c', value: 'c' },
    ];
    const { result } = renderHook(() =>
      useDialogSelect({ items: mixed, numbers: false }),
    );
    expect(result.current.activeIndex).toBe(0);
    // A one-row step toward the disabled row must not get stuck — ink's
    // SET_ACTIVE_INDEX accepts any in-range index.
    act(() => result.current.setActiveIndex(1));
    expect(result.current.activeIndex).toBe(1);
    act(() => result.current.setActiveIndex(2));
    expect(result.current.activeIndex).toBe(2);
  });

  it('highlightIndex still skips disabled rows (arrow-key semantics)', () => {
    const mixed = [
      { key: 'a', value: 'a' },
      { key: 'b', value: 'b', disabled: true },
      { key: 'c', value: 'c' },
    ];
    const { result } = renderHook(() =>
      useDialogSelect({ items: mixed, numbers: false }),
    );
    act(() => result.current.highlightIndex(1));
    expect(result.current.activeIndex).toBe(0);
  });
});

describe('useDialogSelect resyncKey', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('re-applies initialIndex when the key changes, not on every render', () => {
    const onSelect = vi.fn();
    const { result, rerender } = renderHook(
      (props: { resyncKey: string; initialIndex: number }) =>
        useDialogSelect({ items, numbers: false, onSelect, ...props }),
      { initialProps: { resyncKey: 'mount', initialIndex: 0 } },
    );
    expect(result.current.activeIndex).toBe(0);

    rerender({ resyncKey: 'scope-select', initialIndex: 1 });
    expect(result.current.activeIndex).toBe(1);

    // The user moves within the re-synced view; same key must not reset.
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(2);
    rerender({ resyncKey: 'scope-select', initialIndex: 1 });
    expect(result.current.activeIndex).toBe(2);
  });

  it('disarms an armed numeric flush on view swap (R4-3)', () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      const { rerender } = renderHook(
        (props: { resyncKey: string }) =>
          useDialogSelect({ items, numbers: true, onSelect, ...props }),
        { initialProps: { resyncKey: 'mount' } },
      );
      // Arm a digit flush in the first view.
      press({ name: '1', sequence: '1' });
      // Tab to another view before the flush timeout fires.
      rerender({ resyncKey: 'scope-select' });
      act(() => {
        vi.advanceTimersByTime(NUMBER_SELECT_TIMEOUT_MS + 10);
      });
      // The stale flush must not commit a selection in the new view.
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useDialogSelect items re-sync (ink INITIALIZE parity)', () => {
  beforeEach(() => {
    handlers.length = 0;
  });

  it('clamps the cursor when the list shrinks below activeIndex', () => {
    const onSelect = vi.fn();
    const shrinking = items.slice(0, 3);
    const { result, rerender } = renderHook(
      (props: { items: typeof items }) =>
        useDialogSelect({ items: props.items, numbers: false, onSelect }),
      { initialProps: { items: shrinking } },
    );
    press({ name: 'down' });
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(2);

    // Uninstalling the last row: the cursor's item key is gone, ink falls
    // back to the initial index instead of stranding it past the end.
    rerender({ items: items.slice(0, 2) });
    expect(result.current.activeIndex).toBe(0);
    // Enter on the clamped cursor still selects a real row.
    press({ name: 'return' });
    expect(onSelect).toHaveBeenCalledWith('item-0');
  });

  it('follows the active item by key when the list is reordered', () => {
    const onSelect = vi.fn();
    const { result, rerender } = renderHook(
      (props: { items: typeof items }) =>
        useDialogSelect({ items: props.items, numbers: false, onSelect }),
      { initialProps: { items: items.slice(0, 3) } },
    );
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(1);

    // item-1 moves to the front; the cursor follows the item, not the slot.
    rerender({ items: [items[1]!, items[0]!, items[2]!] });
    expect(result.current.activeIndex).toBe(0);
  });

  it('keeps the slot when a new array has the same key at the same index', () => {
    const onSelect = vi.fn();
    const { result, rerender } = renderHook(
      (props: { items: typeof items }) =>
        useDialogSelect({ items: props.items, numbers: false, onSelect }),
      { initialProps: { items: items.slice(0, 3) } },
    );
    press({ name: 'down' });
    expect(result.current.activeIndex).toBe(1);

    rerender({ items: [...items.slice(0, 3)] });
    expect(result.current.activeIndex).toBe(1);
  });
});
