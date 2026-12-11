// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RankedInputHistoryMatch } from '@qwen-code/qwen-code-core/utils/input-history.js';
import { I18nProvider } from '../../i18n';
import {
  HistorySearchPanel,
  type HistorySearchPanelProps,
} from './HistorySearchPanel';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(overrides: Partial<HistorySearchPanelProps> = {}) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const props: HistorySearchPanelProps = {
    isMobile: false,
    searchQuery: '',
    searchMatches: [],
    searchItems: [],
    canManageHistory: true,
    searchActiveIndex: 0,
    searchInputRef: createRef<HTMLInputElement>(),
    searchUiRef: createRef<HTMLDivElement>(),
    onSearchInput: vi.fn(),
    onSearchCompositionEnd: vi.fn(),
    onSearchKeyDown: vi.fn(),
    onClose: vi.fn(),
    onSelect: vi.fn(),
    onSend: vi.fn(),
    onTogglePin: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
  };
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <HistorySearchPanel {...props} />
      </I18nProvider>,
    );
  });
  return props;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
});

describe('HistorySearchPanel', () => {
  it('renders Pinned, Frequent, and Recent sections with count badges and preserves DOM contracts', () => {
    const searchItems: RankedInputHistoryMatch[] = [
      {
        item: {
          text: 'handle ci failures',
          count: 8,
          lastUsedAt: 3000,
          pinned: true,
          pinnedAt: 3000,
        },
        section: 'pinned',
      },
      {
        item: { text: 'run typecheck', count: 4, lastUsedAt: 2000 },
        section: 'frequent',
      },
      {
        item: { text: 'one-off question', count: 1, lastUsedAt: 1000 },
        section: 'recent',
      },
    ];

    const props = mount({
      searchItems,
      searchMatches: searchItems.map((entry) => entry.item.text),
    });

    // Panel sits two levels above the search input (existing smoke E2E contract).
    const input = container!.querySelector(
      '[data-web-shell-composer-history-search]',
    )!;
    expect(input.parentElement?.parentElement).toBe(
      container!.querySelector('[data-web-shell-composer-history-panel]'),
    );

    // Section headers appear in order.
    const sections = Array.from(
      container!.querySelectorAll('[data-web-shell-history-section]'),
    ).map((el) => el.getAttribute('data-web-shell-history-section'));
    expect(sections).toEqual(['pinned', 'frequent', 'recent']);

    // Primary row buttons are the only buttons containing spans, with text in span:nth-child(2).
    const primaryButtons = Array.from(
      container!.querySelectorAll('button'),
    ).filter((btn) => btn.querySelector('span') !== null);
    expect(primaryButtons).toHaveLength(3);
    expect(
      primaryButtons.map(
        (btn) => btn.querySelector(':scope > span:nth-child(2)')?.textContent,
      ),
    ).toEqual(['handle ci failures', 'run typecheck', 'one-off question']);

    // Count badges appear only for count >= 2.
    expect(
      Array.from(
        container!.querySelectorAll('[data-web-shell-history-count]'),
      ).map((el) => el.textContent),
    ).toEqual(['×8', '×4']);

    // Clicking primary button selects for edit; trailing send button sends immediately.
    act(() => primaryButtons[1]!.click());
    expect(props.onSelect).toHaveBeenCalledWith('run typecheck');

    const sendButtons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-history-send]',
    );
    act(() => sendButtons[0]!.click());
    expect(props.onSend).toHaveBeenCalledWith('handle ci failures');

    // Pin toggle passes negated pinned state; delete passes entry text.
    const pinButtons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-history-pin]',
    );
    expect(pinButtons[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(pinButtons[1]!.getAttribute('aria-pressed')).toBe('false');
    act(() => pinButtons[0]!.click());
    expect(props.onTogglePin).toHaveBeenCalledWith('handle ci failures', false);
    act(() => pinButtons[1]!.click());
    expect(props.onTogglePin).toHaveBeenCalledWith('run typecheck', true);

    const deleteButtons = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-history-delete]',
    );
    act(() => deleteButtons[2]!.click());
    expect(props.onDelete).toHaveBeenCalledWith('one-off question');
  });

  it('omits section headers when only recent entries exist and hides pin/delete when canManageHistory is false', () => {
    const searchItems: RankedInputHistoryMatch[] = [
      {
        item: { text: 'git status', count: 1, lastUsedAt: 1000 },
        section: 'recent',
      },
    ];
    mount({
      searchItems,
      searchMatches: ['git status'],
      canManageHistory: false,
    });

    expect(
      container!.querySelectorAll('[data-web-shell-history-section]'),
    ).toHaveLength(0);
    expect(
      container!.querySelectorAll('[data-web-shell-history-pin]'),
    ).toHaveLength(0);
    expect(
      container!.querySelectorAll('[data-web-shell-history-delete]'),
    ).toHaveLength(0);
    expect(
      container!.querySelectorAll('[data-web-shell-history-send]'),
    ).toHaveLength(1);
  });

  it('prevents mousedown default on trailing action buttons to avoid focus-loss layout shift', () => {
    const searchItems: RankedInputHistoryMatch[] = [
      {
        item: { text: 'deploy staging', count: 2, lastUsedAt: 1000 },
        section: 'frequent',
      },
    ];
    mount({
      isMobile: true,
      searchItems,
      searchMatches: ['deploy staging'],
    });

    for (const selector of [
      '[data-web-shell-history-pin]',
      '[data-web-shell-history-send]',
      '[data-web-shell-history-delete]',
    ]) {
      const btn = container!.querySelector<HTMLButtonElement>(selector)!;
      const event = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      btn.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it('wires listbox/option/aria-activedescendant and entry-identifying aria-describedby on action buttons', () => {
    const searchItems: RankedInputHistoryMatch[] = [
      {
        item: { text: 'first entry', count: 1, lastUsedAt: 2000 },
        section: 'recent',
      },
      {
        item: { text: 'second entry', count: 1, lastUsedAt: 1000 },
        section: 'recent',
      },
    ];
    mount({
      searchItems,
      searchMatches: ['first entry', 'second entry'],
      searchActiveIndex: 1,
    });

    const input = container!.querySelector<HTMLInputElement>(
      '[data-web-shell-composer-history-search]',
    )!;
    const listbox =
      container!.querySelector<HTMLDivElement>('[role="listbox"]')!;
    const options = Array.from(
      container!.querySelectorAll<HTMLDivElement>('[role="option"]'),
    );
    expect(listbox).not.toBeNull();
    expect(options).toHaveLength(2);
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]!.id);
    expect(options[0]!.getAttribute('aria-selected')).toBe('false');
    expect(options[1]!.getAttribute('aria-selected')).toBe('true');

    const deleteBtns = container!.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-history-delete]',
    );
    const describedId = deleteBtns[1]!.getAttribute('aria-describedby')!;
    expect(document.getElementById(describedId)?.textContent).toBe(
      'second entry',
    );
  });

  it('enforces mobile 44px/16px touch floor, list-first section header rule, and :not(:disabled) reveal guards in CSS', () => {
    const cssPath = join(
      dirname(fileURLToPath(import.meta.url)),
      'HistorySearchPanel.module.css',
    );
    const css = readFileSync(cssPath, 'utf8');
    const blockBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
      expect(match, `missing CSS block for ${selector}`).not.toBeNull();
      return match![1]!;
    };

    // R1-2: Mobile input keeps 44px height & 16px font-size to prevent iOS zoom.
    // Declarations are checked independently so reordering them stays green.
    const mobileInput = blockBody('.searchPanelMobile .searchInput');
    expect(mobileInput).toMatch(/min-height:\s*44px\s*;/);
    expect(mobileInput).toMatch(/font-size:\s*16px\s*;/);
    for (const selector of [
      '.searchPanelMobile .searchResultRow',
      '.searchPanelMobile .searchResult',
    ]) {
      expect(blockBody(selector)).toMatch(/min-height:\s*44px\s*;/);
    }
    // R1-10: Only the list's first section header collapses top padding.
    expect(css).not.toMatch(/\.sectionHeader:first-child\b/);
    expect(css).toContain('.searchResults > div:first-child .sectionHeader');
    // R1-11: Every selector revealing .rowActionBtn with opacity: 1 guards
    // :not(:disabled). The floor keeps an opacity syntax refactor (1.0, a custom
    // property, no trailing semicolon) from iterating zero times and passing.
    // The body must not span `{`, otherwise an `@media` prelude is captured as
    // the selector and the rule nested inside it is never checked.
    const guarded: string[] = [];
    for (const match of css.matchAll(
      /([^{}]+)\{[^{}]*opacity:\s*1(?:\.0+)?\s*(?:;|})/g,
    )) {
      for (const selector of match[1]!.split(',')) {
        if (selector.includes('.rowActionBtn')) {
          expect(selector.trim()).toContain(':not(:disabled)');
          guarded.push(selector.trim());
        }
      }
    }
    // 5 selectors in the shared reveal group + 1 inside @media (hover: none).
    expect(guarded.length).toBeGreaterThanOrEqual(6);
  });

  it('attaches the mobile panel class that carries the 44px/16px rules', () => {
    const panelClass = (): string =>
      container!.querySelector('[data-web-shell-composer-history-panel]')!
        .className;

    mount({ isMobile: false });
    const desktopClasses = panelClass().split(/\s+/).filter(Boolean);
    mount({ isMobile: true });
    const mobileOnly = panelClass()
      .split(/\s+/)
      .filter((name) => name && !desktopClasses.includes(name));

    // R1-2's failure mode was "rules exist but never attach": pin the attachment.
    expect(mobileOnly).toHaveLength(1);
    expect(mobileOnly[0]).toContain('searchPanelMobile');
  });
});
