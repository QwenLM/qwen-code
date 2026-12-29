// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OVERVIEW_ROW_ORDER_SETTLE_MS,
  stabilizeRowOrder,
  useStableMobileRowOrder,
} from './use-stable-mobile-row-order';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface TestRow {
  id: string;
  label: string;
}

function row(id: string, label = id.toUpperCase()): TestRow {
  return { id, label };
}

describe('stabilizeRowOrder', () => {
  it('returns a fresh copy of rows when no order is frozen', () => {
    const rows = [row('a'), row('b')];
    const result = stabilizeRowOrder(rows, null);
    expect(result).toEqual(rows);
    expect(result).not.toBe(rows);
  });

  it('follows the frozen order while returning the latest row objects', () => {
    const updatedA = row('a', 'A updated');
    const result = stabilizeRowOrder(
      [row('c'), updatedA, row('b')],
      ['a', 'b', 'c'],
    );
    expect(result.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    expect(result[0]).toBe(updatedA);
  });

  it('appends new rows in current order and drops disappeared frozen ids', () => {
    const result = stabilizeRowOrder(
      [row('new1'), row('b'), row('new2'), row('a')],
      ['a', 'missing', 'b'],
    );
    expect(result.map((entry) => entry.id)).toEqual(['a', 'b', 'new1', 'new2']);
  });
});

function OrderHarness({ rows }: { rows: readonly TestRow[] }) {
  const { orderedRows, listRef, releaseOrderFreeze } =
    useStableMobileRowOrder(rows);
  return (
    <div data-testid="scroller">
      <ul ref={listRef} data-testid="list">
        {orderedRows.map((entry) => (
          <li key={entry.id} data-row-id={entry.id}>
            {entry.label}
          </li>
        ))}
      </ul>
      <button type="button" data-testid="release" onClick={releaseOrderFreeze}>
        release
      </button>
    </div>
  );
}

describe('useStableMobileRowOrder', () => {
  let container: HTMLDivElement;
  let root: Root | null;

  const renderRows = (rows: readonly TestRow[]) => {
    act(() => {
      root!.render(<OrderHarness rows={rows} />);
    });
  };
  const renderedIds = () =>
    Array.from(container.querySelectorAll('[data-row-id]')).map((element) =>
      element.getAttribute('data-row-id'),
    );
  const rowText = (id: string) =>
    container.querySelector(`[data-row-id="${id}"]`)?.textContent;
  const listElement = () => container.querySelector('ul')!;
  const dispatch = (target: EventTarget, event: Event) => {
    act(() => {
      target.dispatchEvent(event);
    });
  };
  const advance = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('freezes DOM order during ancestor scroll while keeping latest content, and applies the latest order after settle', () => {
    renderRows([row('a'), row('b'), row('c')]);
    expect(renderedIds()).toEqual(['a', 'b', 'c']);

    const scroller = container.querySelector('[data-testid="scroller"]')!;
    dispatch(scroller, new Event('scroll'));

    renderRows([row('c'), row('a', 'A updated'), row('b')]);
    expect(renderedIds()).toEqual(['a', 'b', 'c']);
    expect(rowText('a')).toBe('A updated');

    advance(400);
    dispatch(scroller, new Event('scroll'));
    advance(OVERVIEW_ROW_ORDER_SETTLE_MS - 1);
    expect(renderedIds()).toEqual(['a', 'b', 'c']);
    advance(1);
    expect(renderedIds()).toEqual(['c', 'a', 'b']);
  });

  it('appends new rows at the end, removes vanished rows immediately, and refreshes the settle timer on touch', () => {
    renderRows([row('a'), row('b')]);
    const list = listElement();
    dispatch(list, new Event('touchstart'));

    renderRows([row('new'), row('b'), row('a')]);
    expect(renderedIds()).toEqual(['a', 'b', 'new']);

    renderRows([row('new'), row('a')]);
    expect(renderedIds()).toEqual(['a', 'new']);

    advance(400);
    dispatch(list, new Event('touchend'));
    advance(400);
    expect(renderedIds()).toEqual(['a', 'new']);
    advance(200);
    expect(renderedIds()).toEqual(['new', 'a']);
  });

  it('keeps the latest order live without interaction and snapshots it on pointer interaction', () => {
    renderRows([row('b'), row('a')]);
    expect(renderedIds()).toEqual(['b', 'a']);

    renderRows([row('a'), row('b')]);
    expect(renderedIds()).toEqual(['a', 'b']);

    dispatch(listElement(), new Event('pointerdown'));
    renderRows([row('b'), row('a')]);
    expect(renderedIds()).toEqual(['a', 'b']);

    advance(OVERVIEW_ROW_ORDER_SETTLE_MS);
    expect(renderedIds()).toEqual(['b', 'a']);
  });

  it('releaseOrderFreeze applies the latest structural row order immediately', () => {
    renderRows([row('parent'), row('after')]);
    dispatch(listElement(), new Event('pointerdown'));

    renderRows([row('parent'), row('child'), row('after')]);
    expect(renderedIds()).toEqual(['parent', 'after', 'child']);

    const release = container.querySelector('[data-testid="release"]')!;
    dispatch(release, new MouseEvent('click', { bubbles: true }));
    expect(renderedIds()).toEqual(['parent', 'child', 'after']);
    advance(OVERVIEW_ROW_ORDER_SETTLE_MS);
    expect(renderedIds()).toEqual(['parent', 'child', 'after']);
  });

  it('ignores scroll events from elements that do not contain the list', () => {
    renderRows([row('a'), row('b')]);
    const unrelated = document.createElement('div');
    document.body.appendChild(unrelated);
    dispatch(unrelated, new Event('scroll'));

    renderRows([row('b'), row('a')]);
    expect(renderedIds()).toEqual(['b', 'a']);
    unrelated.remove();
  });

  it('cleans up listeners and pending settle timers on unmount', () => {
    renderRows([row('a'), row('b')]);
    const list = listElement();
    const removeDocumentListener = vi.spyOn(document, 'removeEventListener');
    const removeListListeners = vi.spyOn(list, 'removeEventListener');
    dispatch(list, new Event('touchstart'));

    act(() => {
      root!.unmount();
    });
    root = null;

    expect(
      removeDocumentListener.mock.calls.some(
        ([type, , options]) =>
          type === 'scroll' &&
          (options as AddEventListenerOptions | undefined)?.capture === true,
      ),
    ).toBe(true);
    expect(removeListListeners.mock.calls.map(([type]) => type)).toEqual(
      expect.arrayContaining([
        'touchstart',
        'touchend',
        'touchcancel',
        'pointerdown',
        'pointerup',
        'pointercancel',
      ]),
    );
    advance(OVERVIEW_ROW_ORDER_SETTLE_MS);
  });
});
