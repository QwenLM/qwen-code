// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ToolApproval } from './ToolApproval';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;
let height: number;
let offset: number;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  height = 150;
  offset = 500;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      if (!height) return new DOMRect();
      if (this.hasAttribute('data-plan-interactive')) {
        return new DOMRect(0, 100, 500, height);
      }
      const first = this.lastElementChild?.textContent === 'first change';
      return new DOMRect(0, first ? 100 + offset : 120, 500, 18);
    },
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderDiff(
  id = 'one',
  variant: 'inline' | 'floating' = 'floating',
  kind: 'add' | 'delete' | 'oversized' = 'add',
) {
  const before = 'context\n';
  const after =
    kind === 'oversized'
      ? 'x'.repeat(100_001)
      : before + 'first change\nsecond change';
  act(() =>
    root.render(
      <I18nProvider language="en">
        <ToolApproval
          variant={variant}
          onConfirm={vi.fn()}
          request={{
            id,
            toolName: 'edit',
            options: [{ id: 'proceed', label: 'Proceed', kind: 'allow_once' }],
            content: [
              {
                type: 'diff',
                path: 'example.txt',
                oldText: kind === 'delete' ? after : before,
                newText: kind === 'delete' ? before : after,
              },
            ],
          }}
        />
      </I18nProvider>,
    ),
  );
  return container.querySelector<HTMLElement>('[data-plan-interactive]')!;
}

it.each(['add', 'delete'] as const)(
  'shows the first %s with a quarter viewport of context',
  (kind) => {
    expect(renderDiff('one', 'floating', kind).scrollTop).toBeCloseTo(462.5);
  },
);

it('leaves the omission notice at the top for an oversized diff', () => {
  const region = renderDiff('one', 'floating', 'oversized');
  expect(region.textContent).toContain(
    'Diff omitted because it is too large to display safely.',
  );
  expect(region.querySelector('[data-diff-change]')).toBeNull();
  expect(region.scrollTop).toBe(0);
});

it('keeps the header visible for a change near the top', () => {
  offset = 70;
  expect(renderDiff().scrollTop).toBe(0);
});

it('leaves inline diffs alone', () => {
  expect(renderDiff('one', 'inline').scrollTop).toBe(0);
});

it('preserves manual scroll until the next request', () => {
  renderDiff().scrollTop = 60;
  expect(renderDiff().scrollTop).toBe(60);
  offset = 800;
  expect(renderDiff('two').scrollTop).toBeCloseTo(762.5);
});

it('waits for a hidden pane to become visible and then stops observing', () => {
  height = 0;
  const disconnect = vi.fn();
  const observe = vi.fn();
  let resize!: () => void;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  const region = renderDiff();
  expect(observe).toHaveBeenCalledWith(region);
  resize();
  expect(disconnect).not.toHaveBeenCalled();
  height = 150;
  resize();
  expect(region.scrollTop).toBeCloseTo(462.5);
  expect(disconnect).toHaveBeenCalled();
});
