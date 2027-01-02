// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import { Markdown } from './Markdown';

const roots: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(
  node: ReactNode,
  language: WebShellLanguage = 'en',
  options: { shadowPortal?: boolean } = {},
): HTMLDivElement {
  const container = document.createElement('div');
  const appRoot = document.createElement('div');
  document.body.appendChild(container);
  container.append(appRoot);
  const portalRoot = document.createElement('div');
  portalRoot.setAttribute('data-web-shell-portal-root', '');
  if (options.shadowPortal) {
    const host = document.createElement('div');
    container.append(host);
    host.attachShadow({ mode: 'open' }).append(portalRoot);
  } else {
    container.append(portalRoot);
  }
  const root = createRoot(appRoot);
  roots.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellPortalRootContext.Provider value={portalRoot}>
          {node}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return container;
}

function renderTable(
  children: ReactNode,
  language: WebShellLanguage = 'en',
  options: { shadowPortal?: boolean } = {},
): HTMLDivElement {
  return mount(
    <EnhancedMarkdownTable fallback={<table>{children}</table>}>
      {children}
    </EnhancedMarkdownTable>,
    language,
    options,
  );
}

const TABLE = [
  <thead key="head">
    <tr>
      <th>Team</th>
      <th>Region</th>
      <th>Score</th>
    </tr>
  </thead>,
  <tbody key="body">
    <tr>
      <td>Alpha</td>
      <td>Tokyo</td>
      <td>30</td>
    </tr>
    <tr>
      <td>Beta</td>
      <td>Berlin</td>
      <td>10</td>
    </tr>
    <tr>
      <td>Gamma</td>
      <td>Tokyo</td>
      <td>20</td>
    </tr>
  </tbody>,
];

function click(el: Element | null, detail = 1) {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
  });
}

function pressEscape(el: Element, init: KeyboardEventInit = {}) {
  act(() => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        composed: true,
        ...init,
      }),
    );
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// td[0] is the sticky row-details action cell, so data starts at td[1].
function rowTeams(scope: ParentNode): string[] {
  return Array.from(scope.querySelectorAll('tbody tr')).map(
    (row) => row.querySelectorAll('td')[1]?.textContent?.trim() ?? '',
  );
}

function portalScope(container: HTMLElement): HTMLElement {
  const host = Array.from(container.children).find((c) => c.shadowRoot);
  return host
    ? host.shadowRoot!.querySelector<HTMLElement>(
        '[data-web-shell-portal-root]',
      )!
    : container;
}

function fullscreenButton(scope: ParentNode): HTMLButtonElement {
  const el = Array.from(scope.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === 'Fullscreen',
  );
  expect(el).toBeDefined();
  return el!;
}

function rightClick(el: Element) {
  act(() => {
    el.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: 120,
        clientY: 80,
      }),
    );
  });
}

function searchInput(scope: HTMLElement): HTMLInputElement {
  const el = scope.querySelector<HTMLInputElement>('[data-table-search-input]');
  expect(el).not.toBeNull();
  return el!;
}

function ariaSort(scope: HTMLElement, columnIndex: number): string | null {
  return (
    scope
      .querySelectorAll('thead th[aria-sort]')
      [columnIndex]?.getAttribute('aria-sort') ?? null
  );
}

function applyTextFilter(
  container: HTMLElement,
  filterLabel: string,
  inputName: string,
  value: string,
) {
  click(container.querySelector(`button[aria-label="${filterLabel}"]`));
  const input = container.querySelector<HTMLInputElement>(
    `input[name="${inputName}"]`,
  )!;
  setInputValue(input, value);
  click(
    Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Confirm',
    )!,
  );
}

afterEach(() => {
  while (roots.length > 0) {
    const entry = roots.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  document.getSelection()?.removeAllRanges();
});

describe('EnhancedMarkdownTable header-label guards', () => {
  it('keeps Markdown-rendered link headers out of a button and never sorts on link click', () => {
    const md = [
      '| [Docs](https://example.com) | Score |',
      '| --- | --- |',
      '| Zebra | 2 |',
      '| Apple | 1 |',
    ].join('\n');
    const container = mount(
      <Markdown content={md} tableMode="advanced" isStreaming={false} />,
    );

    // react-markdown renders `a` through a component, so tag sniffing cannot
    // see it; the committed DOM must decide.
    const label = container.querySelector('[data-header-sort-label]')!;
    expect(label.tagName).toBe('SPAN');
    expect(container.querySelector('button a')).toBeNull();
    expect(label.closest('button')).toBeNull();
    // The surviving wrapper keeps the overflow-tooltip contract.
    expect(label.getAttribute('data-overflow-tooltip')).toBe('header');
    expect(label.getAttribute('data-column-index')).toBe('0');

    const before = rowTeams(container);
    const anchor = container.querySelector('thead a')!;
    expect(anchor).not.toBeNull();
    click(anchor);
    expect(rowTeams(container)).toEqual(before);
    expect(ariaSort(container, 0)).toBe('none');

    // Clicking the non-link part of the same header still sorts.
    click(label);
    expect(rowTeams(container)).not.toEqual(before);
  });

  it('re-measures when header content changes so a stale verdict cannot nest a link', () => {
    const container = document.createElement('div');
    const appRoot = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.appendChild(container);
    container.append(appRoot, portalRoot);
    const root = createRoot(appRoot);
    roots.push({ root, container });

    const render = (header: ReactNode) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <EnhancedMarkdownTable fallback={<table />}>
                <thead key="h">
                  <tr>
                    <th>{header}</th>
                    <th>Score</th>
                  </tr>
                </thead>
                <tbody key="b">
                  <tr>
                    <td>Zebra</td>
                    <td>2</td>
                  </tr>
                  <tr>
                    <td>Apple</td>
                    <td>1</td>
                  </tr>
                </tbody>
              </EnhancedMarkdownTable>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });

    // Plain first: the label upgrades to a real button.
    render('Service');
    expect(container.querySelector('[data-header-sort-label]')?.tagName).toBe(
      'BUTTON',
    );

    // Same column now carries a link: the previous "no interactive" verdict
    // must not be reused for the new content.
    render(
      <span>
        Docs <a href="#ref">ref</a>
      </span>,
    );
    expect(container.querySelector('[data-header-sort-label]')?.tagName).toBe(
      'SPAN',
    );
    expect(container.querySelector('button a')).toBeNull();

    // A different plain header must be re-measured and upgrade again: reusing
    // the first verdict (or never re-measuring) would leave it a span.
    render('Latency');
    expect(container.querySelector('[data-header-sort-label]')?.tagName).toBe(
      'BUTTON',
    );
  });

  it('keeps plain headers as real keyboard-activatable buttons', () => {
    const container = renderTable(TABLE);
    const label = container.querySelectorAll('[data-header-sort-label]')[2]!;
    expect(label.tagName).toBe('BUTTON');
    click(label, 0);
    expect(ariaSort(container, 2)).toBe('ascending');
  });

  it('does not sort when a pointer click follows a text selection, but keyboard still sorts', () => {
    const container = renderTable(TABLE);
    const label = container.querySelectorAll('[data-header-sort-label]')[0]!;
    const before = rowTeams(container);

    const range = document.createRange();
    range.selectNodeContents(label);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.isCollapsed).toBe(false);

    click(label, 1);
    expect(rowTeams(container)).toEqual(before);
    expect(ariaSort(container, 0)).toBe('none');

    // Keyboard activation reports detail 0 and must stay allowed.
    click(label, 0);
    expect(ariaSort(container, 0)).toBe('ascending');
  });

  it('applies the same selection guard to the interactive-content span branch', () => {
    const container = renderTable([
      <thead key="h">
        <tr>
          <th>
            Docs <a href="#ref">ref</a>
          </th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>Zebra</td>
          <td>2</td>
        </tr>
        <tr>
          <td>Apple</td>
          <td>1</td>
        </tr>
      </tbody>,
    ]);
    const label = container.querySelector<HTMLElement>(
      '[data-header-sort-label]',
    )!;
    expect(label.tagName).toBe('SPAN');
    const before = rowTeams(container);

    const range = document.createRange();
    range.selectNodeContents(label);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    click(label, 1);
    expect(rowTeams(container)).toEqual(before);
    selection.removeAllRanges();
    click(label, 1);
    expect(rowTeams(container)).not.toEqual(before);
  });

  it('refuses a resize-time sort on the link-header span branch too', () => {
    const container = renderTable([
      <thead key="h">
        <tr>
          <th>
            Docs <a href="#ref">ref</a>
          </th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="b">
        <tr>
          <td>Zebra</td>
          <td>2</td>
        </tr>
        <tr>
          <td>Apple</td>
          <td>1</td>
        </tr>
      </tbody>,
    ]);
    const label = container.querySelector<HTMLElement>(
      '[data-header-sort-label]',
    )!;
    expect(label.tagName).toBe('SPAN');
    const separator =
      container.querySelector<HTMLElement>('[role="separator"]')!;
    act(() => {
      separator.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX: 100 }),
      );
    });
    // The span branch carries aria-disabled, and `if (disabled) return` in
    // handleSort is its only barrier — a real `disabled` attribute cannot help.
    expect(label.getAttribute('aria-disabled')).toBe('true');
    const before = rowTeams(container);
    click(label);
    expect(rowTeams(container)).toEqual(before);
    expect(ariaSort(container, 0)).toBe('none');

    act(() => {
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(label.getAttribute('aria-disabled')).toBeNull();
    click(label);
    expect(ariaSort(container, 0)).toBe('ascending');
  });

  it('disables both sort affordances during a column resize and restores them after', () => {
    const container = renderTable(TABLE);
    const separator =
      container.querySelector<HTMLElement>('[role="separator"]')!;
    expect(separator).not.toBeNull();
    act(() => {
      separator.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX: 100 }),
      );
    });

    const label = container.querySelectorAll<HTMLButtonElement>(
      '[data-header-sort-label]',
    )[0]!;
    const sortIcon = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Sort by Team"]',
    )!;
    expect(label.disabled).toBe(true);
    expect(sortIcon.disabled).toBe(true);

    const before = rowTeams(container);
    click(label);
    click(sortIcon);
    expect(rowTeams(container)).toEqual(before);
    expect(ariaSort(container, 0)).toBe('none');

    act(() => {
      document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(label.disabled).toBe(false);
    expect(sortIcon.disabled).toBe(false);
    click(label);
    expect(ariaSort(container, 0)).toBe('ascending');
  });
});

describe('EnhancedMarkdownTable search Escape guards', () => {
  it('leaves an IME cancel Escape untouched in the inline search', () => {
    const container = renderTable(TABLE);
    const input = searchInput(container);
    setInputValue(input, '東京');
    pressEscape(input, { isComposing: true });
    expect(input.value).toBe('東京');

    // WebKit reports keyCode 229 instead of isComposing.
    pressEscape(input, { keyCode: 229 });
    expect(input.value).toBe('東京');

    // A plain Escape still clears.
    pressEscape(input);
    expect(input.value).toBe('');
  });

  it('keeps the query through an IME cancel Escape inside fullscreen', () => {
    const container = renderTable(TABLE);
    click(fullscreenButton(container));
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const input = searchInput(dialog!);
    setInputValue(input, '東京');

    // Radix preventDefaults every Escape itself, so the observable IME contract
    // is that composing Escape never clears the query.
    pressEscape(input, { isComposing: true });
    expect(input.value).toBe('東京');
    pressEscape(input, { keyCode: 229 });
    expect(input.value).toBe('東京');
  });

  it('keeps fullscreen open on the first Escape and closes on the second', () => {
    const container = renderTable(TABLE);
    click(fullscreenButton(container));
    const dialog = () =>
      container.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog()).not.toBeNull();
    const input = searchInput(dialog()!);
    act(() => input.focus());
    setInputValue(input, 'Tokyo');

    pressEscape(input);
    expect(dialog()).not.toBeNull();
    expect(input.value).toBe('');

    pressEscape(input);
    expect(dialog()).toBeNull();
  });

  it('shields fullscreen for an expanded-but-empty search instead of closing it', () => {
    const container = renderTable(TABLE);
    click(fullscreenButton(container));
    const dialog = () =>
      container.querySelector<HTMLElement>('[role="dialog"]');
    const wrapper = dialog()!.querySelector<HTMLElement>(
      '[data-table-search]',
    )!;
    const toggle = dialog()!.querySelector<HTMLButtonElement>(
      '[data-table-search-toggle]',
    )!;
    click(toggle);
    expect(wrapper.getAttribute('data-expanded')).toBe('true');
    const input = searchInput(dialog()!);
    expect(input.value).toBe('');

    pressEscape(input);
    expect(dialog()).not.toBeNull();
    expect(wrapper.getAttribute('data-expanded')).toBe('false');
    // Focus moved to the toggle, so that is where the next Escape originates.
    const toggleAfter = dialog()!.querySelector<HTMLButtonElement>(
      '[data-table-search-toggle]',
    )!;
    expect(document.activeElement).toBe(toggleAfter);

    // Fullscreen stays closable by Escape. The focused toggle's tooltip is an
    // inner Radix layer, so it consumes one Escape before the dialog sees one.
    pressEscape(toggleAfter);
    pressEscape(toggleAfter);
    expect(dialog()).toBeNull();
  });

  it('shields a shadow-portal fullscreen dialog whose document target is retargeted', () => {
    const container = renderTable(TABLE, 'en', { shadowPortal: true });
    const scope = portalScope(container);
    click(fullscreenButton(container));
    const dialog = () => scope.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog()).not.toBeNull();
    const input = searchInput(dialog()!);
    setInputValue(input, 'Tokyo');

    pressEscape(input);
    expect(dialog()).not.toBeNull();
    expect(input.value).toBe('');

    pressEscape(input);
    expect(dialog()).toBeNull();
  });
});

describe('EnhancedMarkdownTable empty state and toolbar guards', () => {
  it('names the search when a query empties a table that also has filters', () => {
    const container = renderTable(TABLE);
    applyTextFilter(
      container,
      'Filter Region',
      'markdown-table-text-filter-1',
      'Tokyo',
    );
    expect(rowTeams(container)).toEqual(['Alpha', 'Gamma']);

    setInputValue(searchInput(container), 'zzz');
    expect(rowTeams(container)).toEqual([]);
    expect(container.textContent).toContain('No rows match the search.');
    expect(container.textContent).not.toContain('No rows match the filters.');

    // Clearing filters alone cannot restore rows while the query excludes all.
    click(container.querySelector('[data-table-clear-filters]'));
    expect(rowTeams(container)).toEqual([]);
    expect(container.textContent).toContain('No rows match the search.');
  });

  it('keeps the clear button focused through mousedown so the click still lands', () => {
    const container = renderTable(TABLE);
    const input = searchInput(container);
    setInputValue(input, 'Tokyo');
    act(() => input.focus());
    const clear = container.querySelector<HTMLButtonElement>(
      '[data-table-search-clear]',
    )!;
    let prevented = false;
    act(() => {
      const event = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      });
      clear.dispatchEvent(event);
      prevented = event.defaultPrevented;
    });
    expect(prevented).toBe(true);
    expect(document.activeElement).toBe(input);
    click(clear);
    expect(input.value).toBe('');
  });

  it('renders zh-TW and ru control copy instead of falling back to English', () => {
    const tw = renderTable(TABLE, 'zh-TW');
    expect(searchInput(tw).placeholder).toBe('搜尋表格…');
    setInputValue(searchInput(tw), 'zzz');
    expect(tw.textContent).toContain('沒有符合搜尋條件的行。');
    // Same row noun as the neighbouring empty-filter state.
    expect(tw.textContent).not.toContain('沒有符合搜尋條件的列。');

    const ru = renderTable(TABLE, 'ru');
    expect(searchInput(ru).placeholder).toBe('Поиск по таблице…');
    setInputValue(searchInput(ru), 'zzz');
    expect(ru.textContent).toContain('Нет строк, соответствующих поиску.');
  });

  it('keeps the header context menu, toolbar and popover freeze state in sync', () => {
    const container = renderTable(TABLE);
    const toolbar = container.querySelector<HTMLButtonElement>(
      '[data-table-freeze-toggle]',
    )!;
    const firstHeader = Array.from(
      container.querySelectorAll<HTMLTableCellElement>('th'),
    )
      .slice(1)
      .find((cell) => cell.textContent?.includes('Team'))!;
    rightClick(firstHeader);
    const menuItem = Array.from(container.querySelectorAll('button')).find(
      (el) => el.textContent?.trim() === 'Freeze first column',
    );
    expect(menuItem).toBeDefined();
    click(menuItem!);
    expect(toolbar.getAttribute('aria-pressed')).toBe('true');

    click(
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Custom columns',
      )!,
    );
    expect(
      container
        .querySelector('[data-table-freeze-checkbox]')
        ?.getAttribute('data-state'),
    ).toBe('checked');
  });
});
