// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  SplitViewMaximizedTabs,
  type SplitViewMaximizedTabItem,
} from './SplitViewMaximizedTabs';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function renderTabs(
  items: readonly SplitViewMaximizedTabItem[],
  activeId: string,
  onSelect = vi.fn(),
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SplitViewMaximizedTabs
          items={items}
          activeId={activeId}
          onSelect={onSelect}
        />
      </I18nProvider>,
    );
  });
  return { onSelect };
}

describe('SplitViewMaximizedTabs', () => {
  it('renders nothing when fewer than two panes are mounted', () => {
    renderTabs([{ id: 's1', title: 'One', status: 'idle' }], 's1');
    expect(
      container!.querySelector('[data-testid="split-maximized-tabs"]'),
    ).toBeNull();
  });

  it('renders status dots, active selection, and switches panes on click', () => {
    const items: SplitViewMaximizedTabItem[] = [
      { id: 's1', title: 'One', status: 'idle' },
      { id: 's2', title: 'Two', status: 'running', workspaceLabel: 'API' },
      { id: 's3', title: 'Three', status: 'approval' },
      { id: 's4', title: 'Four', status: 'error' },
    ];
    const { onSelect } = renderTabs(items, 's1');
    const tabs = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(tabs).toHaveLength(4);
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]?.tabIndex).toBe(0);
    expect(tabs[0]?.querySelector('[data-pane-tab-status]')).toBeNull();

    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false');
    expect(tabs[1]?.tabIndex).toBe(-1);
    expect(tabs[1]?.getAttribute('title')).toBe('Two (API)');
    expect(
      tabs[1]
        ?.querySelector('[data-pane-tab-status]')
        ?.getAttribute('data-pane-tab-status'),
    ).toBe('running');
    expect(
      tabs[2]
        ?.querySelector('[data-pane-tab-status]')
        ?.getAttribute('data-pane-tab-status'),
    ).toBe('approval');
    expect(
      tabs[3]
        ?.querySelector('[data-pane-tab-status]')
        ?.getAttribute('data-pane-tab-status'),
    ).toBe('error');

    act(() => {
      tabs[2]?.click();
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('s3');
  });

  it('supports ArrowLeft, ArrowRight, Home, and End keyboard focus traversal', () => {
    const items: SplitViewMaximizedTabItem[] = [
      { id: 's1', title: 'One', status: 'idle' },
      { id: 's2', title: 'Two', status: 'running' },
      { id: 's3', title: 'Three', status: 'approval' },
    ];
    renderTabs(items, 's1');
    const tabs = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    act(() => {
      tabs[0]?.focus();
    });
    act(() => {
      tabs[0]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[1]);

    act(() => {
      tabs[1]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[2]);

    act(() => {
      tabs[2]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[0]);

    act(() => {
      tabs[0]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[2]);

    act(() => {
      tabs[2]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('activates the tab it moves to and leaves modified combos to the browser', () => {
    const items: SplitViewMaximizedTabItem[] = [
      { id: 's1', title: 'One', status: 'idle' },
      { id: 's2', title: 'Two', status: 'running' },
    ];
    const { onSelect } = renderTabs(items, 's1');
    const tabs = () =>
      Array.from(
        container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      );
    act(() => {
      tabs()[0]?.focus();
    });

    // Modified combos are browser/OS shortcuts (Ctrl+Home, Alt+Arrow history).
    for (const init of [
      { key: 'ArrowRight', ctrlKey: true },
      { key: 'ArrowLeft', altKey: true },
      { key: 'Home', ctrlKey: true },
      { key: 'End', metaKey: true },
      { key: 'ArrowRight', shiftKey: true },
    ]) {
      const event = new KeyboardEvent('keydown', {
        ...init,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        tabs()[0]?.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(tabs()[0]);

    // Plain ArrowRight selects as it moves, so the roving tab stop follows
    // focus instead of parking on a tabIndex={-1} tab.
    act(() => {
      tabs()[0]?.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('s2');
    expect(document.activeElement).toBe(tabs()[1]);
  });

  it('reverses ArrowLeft and ArrowRight direction in RTL layouts', () => {
    const items: SplitViewMaximizedTabItem[] = [
      { id: 's1', title: 'One', status: 'idle' },
      { id: 's2', title: 'Two', status: 'running' },
      { id: 's3', title: 'Three', status: 'approval' },
    ];
    renderTabs(items, 's1');
    container!.setAttribute('dir', 'rtl');
    const tabs = Array.from(
      container!.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    act(() => {
      tabs[0]?.focus();
    });
    act(() => {
      tabs[0]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[1]);

    act(() => {
      tabs[1]?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(tabs[0]);
  });
});
