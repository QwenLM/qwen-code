// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import postcss from 'postcss';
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
import {
  createReplyQuote,
  expandPromptWithReplyQuotes,
} from '../../utils/reply-quote';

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
  it('renders reply quote previews instead of internal protocol while recalling the raw entry', () => {
    const quote = createReplyQuote({
      messageId: 'assistant-history-panel',
      text: 'Panel quote excerpt',
    })!;
    const expanded = expandPromptWithReplyQuotes([quote], 'Body question');
    const searchItems: RankedInputHistoryMatch[] = [
      {
        item: { text: expanded, count: 1, lastUsedAt: 1000 },
        section: 'recent',
      },
    ];
    const props = mount({
      searchItems,
      searchMatches: [expanded],
    });
    expect(container!.textContent).toContain('Body question');
    expect(container!.textContent).not.toContain('qwen-quote://');
    const primaryButton = Array.from(
      container!.querySelectorAll('button'),
    ).find((button) => button.querySelector('span') !== null)!;
    act(() => primaryButton.click());
    expect(props.onSelect).toHaveBeenCalledWith(expanded);
  });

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

  it.each([{ disabled: true }, { sendDisabled: true }])(
    'keeps mobile send disabled without an empty menu: %o',
    (flags) => {
      const props = mount({
        ...flags,
        isMobile: true,
        canManageHistory: false,
        searchItems: undefined,
        searchMatches: ['saved'],
      });
      expect(
        container!.querySelector('[data-web-shell-history-more]'),
      ).toBeNull();
      const send = container!.querySelector<HTMLButtonElement>(
        '[data-web-shell-history-send]',
      )!;
      expect(send.disabled).toBe(true);
      send.click();
      expect(props.onSend).not.toHaveBeenCalled();
    },
  );

  it('identifies pinned touch results when search hides section headers', () => {
    mount({
      isMobile: true,
      searchQuery: 'deploy',
      searchMatches: ['deploy staging', 'deploy prod'],
      searchItems: ['deploy staging', 'deploy prod'].map((text, index) => ({
        item: { text, count: 1, lastUsedAt: 1, pinned: index === 0 },
        section: 'search',
      })),
    });
    const pins = container!.querySelectorAll(
      '[role="img"][aria-label="Pinned"]',
    );
    expect(pins).toHaveLength(1);
    expect(pins[0].closest('button')?.textContent).toContain('deploy staging');
  });

  it('keeps mobile send visible and confirms removal under More', () => {
    const searchItems: RankedInputHistoryMatch[] = [
      {
        item: {
          text: 'deploy staging',
          count: 2,
          lastUsedAt: 1000,
          pinned: true,
        },
        section: 'pinned',
      },
    ];
    const props = mount({
      isMobile: true,
      searchItems,
      searchMatches: ['deploy staging'],
    });

    expect(container!.querySelector('[data-web-shell-history-pin]')).toBeNull();
    expect(
      container!.querySelector('[data-web-shell-history-delete]'),
    ).toBeNull();
    const send = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-history-row] [data-web-shell-history-send]',
    )!;
    act(() => send.click());
    expect(props.onSend).toHaveBeenCalledExactlyOnceWith('deploy staging');
    expect(props.onSelect).not.toHaveBeenCalled();
    const more = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-history-more]',
    )!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(more.getAttribute('aria-label')).toBe('More actions');

    act(() => more.click());
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const actions = container!.querySelector(
      '[data-web-shell-history-actions]',
    );
    expect(actions).not.toBeNull();
    expect(
      container!.querySelectorAll('[data-web-shell-history-pin]'),
    ).toHaveLength(1);

    expect(actions!.querySelector('[data-web-shell-history-send]')).toBeNull();

    const pin = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-history-pin]',
    )!;
    act(() => pin.click());
    expect(props.onTogglePin).toHaveBeenCalledWith('deploy staging', false);
    expect(
      container!.querySelector('[data-web-shell-history-actions]'),
    ).toBeNull();

    act(() => more.click());
    const remove = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-history-delete]',
    )!;
    act(() => remove.click());
    expect(props.onDelete).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('Remove this entry from history?');

    const cancel = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-history-delete-cancel]',
    )!;
    act(() => cancel.click());
    expect(
      container!.querySelector('[data-web-shell-history-delete]'),
    ).not.toBeNull();

    act(() =>
      container!
        .querySelector<HTMLButtonElement>('[data-web-shell-history-delete]')!
        .click(),
    );
    const confirm = container!.querySelector<HTMLButtonElement>(
      '[data-web-shell-history-delete-confirm]',
    )!;
    expect(
      document.getElementById(confirm.getAttribute('aria-describedby') ?? '')
        ?.textContent,
    ).toBe('deploy staging');
    act(() => confirm.click());
    expect(props.onDelete).toHaveBeenCalledWith('deploy staging');
    expect(
      container!.querySelector('[data-web-shell-history-actions]'),
    ).toBeNull();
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
    // Parsed, not regex-matched: an `opacity: 1 !important` reveal rule and a
    // later equal-specificity override inside a trailing @media block are both
    // invisible to a textual first-match scan, so every occurrence is checked.
    const root = postcss.parse(css);
    const declarations = (
      selector: string,
      stylesheet: typeof root = root,
    ): Record<string, string>[] => {
      const found: Record<string, string>[] = [];
      stylesheet.walkRules((rule) => {
        if (rule.selectors.some((s) => s.split(/\s+/).join(' ') === selector)) {
          const props: Record<string, string> = {};
          rule.walkDecls((decl) => {
            props[decl.prop] = decl.value;
          });
          found.push(props);
        }
      });
      expect(found.length, `no rule for ${selector}`).toBeGreaterThan(0);
      return found;
    };

    // R1-2: merge all matching root and @media rules in source order. The
    // floor itself is unconditional, but an equal-specificity media override
    // later in the file must not be able to lower it unnoticed.
    const effective = (selector: string, stylesheet?: typeof root) =>
      Object.assign({}, ...declarations(selector, stylesheet));
    const input = effective('.searchPanelMobile .searchInput');
    expect(input['min-height']).toBe('44px');
    expect(input['font-size']).toBe('16px');
    for (const selector of [
      '.searchPanelMobile .searchResultRow',
      '.searchPanelMobile .searchResult',
    ]) {
      expect(effective(selector)['min-height']).toBe('44px');
    }
    const mobileClose = effective('.searchPanelMobile .closeBtn');
    expect(mobileClose['width']).toBe('44px');
    expect(mobileClose['height']).toBe('44px');
    const more = effective('.mobileRowBtn');
    expect(more['width']).toBe('44px');
    expect(more['height']).toBe('44px');
    expect(effective('.mobileActionBtn')['min-height']).toBe('44px');
    expect(effective('.mobileActionBtn')['min-width']).toBe('44px');
    const mobileText = effective('.searchPanelMobile .searchResultText');
    expect(mobileText['-webkit-line-clamp']).toBe('2');
    expect(mobileText['white-space']).toBe('normal');
    const lowered = root.clone();
    const media = postcss.atRule({ name: 'media', params: '(hover: none)' });
    media.append(
      postcss.rule({
        selector: '.searchPanelMobile .searchInput',
        nodes: [{ prop: 'min-height', value: '40px' }],
      }),
    );
    lowered.append(media);
    // This negative control proves a lowering reaches the assertion above.
    expect(
      effective('.searchPanelMobile .searchInput', lowered)['min-height'],
    ).toBe('40px');
    // R1-10: Only the list's first section header collapses top padding.
    expect(css).not.toMatch(/\.sectionHeader:first-child\b/);
    expect(css).toContain('.searchResults > div:first-child .sectionHeader');
    // R1-11: every selector revealing a row action guards :not(:disabled),
    // including `!important` spellings and rules inside media queries.
    const guarded: string[] = [];
    root.walkRules((rule) => {
      let reveals = false;
      rule.walkDecls(/^opacity$/, (decl) => {
        // CSS numbers and percentages are equivalent spellings of full opacity;
        // only computationally opaque values such as var() cannot be decided here.
        const literal = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)$/i.exec(
          decl.value.trim(),
        );
        if (literal && Number(literal[1]) === (literal[2] ? 100 : 1)) {
          reveals = true;
        }
      });
      if (!reveals) return;
      for (const selector of rule.selectors) {
        if (!selector.includes('.rowActionBtn')) continue;
        expect(selector.trim()).toContain(':not(:disabled)');
        guarded.push(selector.trim());
      }
    });
    // 4 selectors in the shared reveal group + 1 inside @media (hover: none).
    expect(guarded.length).toBeGreaterThanOrEqual(5);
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
