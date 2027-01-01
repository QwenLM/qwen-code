// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { InteractionBlockContext } from '../../interactionBlockContext';
import { immediateClipboardWrite } from '../../test/reactHarness';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import { getSelectedReplyContent } from '../../utils/selectionClipboard';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{
  root: Root;
  container: HTMLElement;
  portalRoot?: HTMLElement;
}> = [];
const originalDocumentHidden = Object.getOwnPropertyDescriptor(
  document,
  'hidden',
);
const originalElementFromPoint = document.elementFromPoint;
const COLUMN_DRAG_MIME = 'application/x-qwen-web-shell-table-column';

afterEach(() => {
  for (const { root, container, portalRoot } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
    portalRoot?.remove();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.getSelection()?.removeAllRanges();
  if (originalDocumentHidden) {
    Object.defineProperty(document, 'hidden', originalDocumentHidden);
  } else {
    Reflect.deleteProperty(document, 'hidden');
  }
  if (originalElementFromPoint) {
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: originalElementFromPoint,
    });
  } else {
    Reflect.deleteProperty(document, 'elementFromPoint');
  }
});

function renderTableContent(
  children: ReactNode,
  language: WebShellLanguage = 'en',
  fallback?: ReactNode,
  options?: { shadowPortal?: boolean },
): HTMLElement {
  const container = document.createElement('div');
  const appRoot = document.createElement('div');
  appRoot.dataset.webShellAppRoot = '';
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  portalRoot.dataset.webShellShadcn = '';
  document.body.appendChild(container);
  if (options?.shadowPortal) {
    // `shadowDom: true` resolves to `portals: true`, and App.tsx then appends
    // the portal root to `host.attachShadow(...)` instead of the app tree.
    const host = document.createElement('div');
    container.append(appRoot, host);
    host.attachShadow({ mode: 'open' }).appendChild(portalRoot);
  } else {
    container.append(appRoot, portalRoot);
  }
  const root = createRoot(appRoot);
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language={language}>
          <EnhancedMarkdownTable fallback={fallback}>
            {children}
          </EnhancedMarkdownTable>
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  mounted.push({ root, container, portalRoot });
  return container;
}

function renderTable(
  language: WebShellLanguage = 'en',
  options?: { shadowPortal?: boolean },
): HTMLElement {
  return renderTableContent(
    [
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
        </tr>
        <tr>
          <td>Beta</td>
          <td>2</td>
        </tr>
        <tr>
          <td>Gamma</td>
          <td>30</td>
        </tr>
      </tbody>,
    ],
    language,
    undefined,
    options,
  );
}

function renderWideTable(language: WebShellLanguage = 'en'): HTMLElement {
  return renderTableContent(
    [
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
          <td>US</td>
          <td>10</td>
        </tr>
        <tr>
          <td>Beta</td>
          <td>EMEA</td>
          <td>2</td>
        </tr>
      </tbody>,
    ],
    language,
  );
}

function click(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function pointerClick(el: Element): void {
  act(() => {
    el.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function menuItem(container: HTMLElement, text: string): HTMLElement {
  const el = [
    ...container.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === text);
  expect(el).toBeDefined();
  return el!;
}

function copyTableText(container: HTMLElement): void {
  pointerClick(button(container, 'Copy'));
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .filter((menuItem) => menuItem.textContent === 'Copy text')
    .at(-1);
  expect(item).toBeDefined();
  act(() => {
    item!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  click(item!);
}

function doubleClick(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
}

function rightClick(el: Element): MouseEvent {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: 120,
    clientY: 80,
  });
  act(() => {
    el.dispatchEvent(event);
  });
  return event;
}

function openColumnMenu(container: HTMLElement, columnLabel: string): void {
  const header = [...container.querySelectorAll<HTMLTableCellElement>('th')]
    .slice(1)
    .find((cell) => cell.textContent?.includes(columnLabel));
  expect(header).not.toBeNull();
  rightClick(header!);
}

function freezeFirstColumn(
  container: HTMLElement,
  firstColumnLabel = 'Team',
): void {
  openColumnMenu(container, firstColumnLabel);
  click(textButton(container, 'Freeze first column'));
}

function inputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function selectValue(trigger: HTMLElement, value: string): void {
  pointerClick(trigger);
  const option = document.querySelector<HTMLElement>(
    `[role="menuitemradio"][data-value="${value}"]`,
  );
  expect(option).not.toBeNull();
  click(option!);
}

function selectDensity(container: HTMLElement, value: string): void {
  pointerClick(button(container, 'Table density'));
  const option = document.querySelector<HTMLElement>(
    `[role="menuitemradio"][data-value="${value}"]`,
  );
  expect(option).not.toBeNull();
  click(option!);
}

function rowTexts(container: HTMLElement): string[] {
  return [...container.querySelectorAll('tbody tr')]
    .filter((row) => row.querySelectorAll('td').length > 1)
    .map((row) =>
      [...row.querySelectorAll('td')]
        .slice(1)
        .map((cell) => cell.textContent ?? '')
        .join('|'),
    );
}

function textButton(container: HTMLElement, text: string): HTMLButtonElement {
  const el = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === text,
  );
  expect(el).not.toBeNull();
  return el!;
}

function openCustomColumns(container: HTMLElement): void {
  if (container.textContent?.includes('Columns shown in the table')) return;
  click(textButton(container, 'Custom columns'));
  expect(container.textContent).toContain('Columns shown in the table');
}

function customColumnCheckbox(
  container: HTMLElement,
  columnLabel: string,
  section: 'table' | 'details' = 'table',
): HTMLButtonElement {
  openCustomColumns(container);
  const labels = [
    ...container.querySelectorAll<HTMLLabelElement>('label'),
  ].filter((label) => label.textContent === columnLabel);
  const label = labels[section === 'table' ? 0 : 1];
  expect(label).toBeDefined();
  const checkbox = document.getElementById(label!.htmlFor);
  expect(checkbox).not.toBeNull();
  return checkbox as HTMLButtonElement;
}

function toggleTableColumn(container: HTMLElement, columnLabel: string): void {
  click(customColumnCheckbox(container, columnLabel));
}

function toggleDetailColumn(container: HTMLElement, columnLabel: string): void {
  click(customColumnCheckbox(container, columnLabel, 'details'));
}

function cellDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

function shadowPortalRoot(container: HTMLElement): HTMLElement {
  const host = [...container.children].find((child) => child.shadowRoot);
  expect(host).not.toBeUndefined();
  const portalRoot = host!.shadowRoot!.querySelector<HTMLElement>(
    '[data-web-shell-portal-root]',
  );
  expect(portalRoot).not.toBeNull();
  return portalRoot!;
}

function mockClipboard() {
  const writeText = vi.fn(() => immediateClipboardWrite());
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function mockClipboardRejecting() {
  const writeText = vi.fn(() => Promise.reject(new Error('copy failed')));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function mockClipboardDelayed() {
  let resolveCopy: (() => void) | undefined;
  const writeText = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveCopy = resolve;
      }),
  );
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return {
    writeText,
    resolveCopy: () => {
      expect(resolveCopy).toBeDefined();
      resolveCopy?.();
    },
  };
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  expect(el).not.toBeNull();
  return el!;
}

function dataRows(container: HTMLElement): HTMLTableRowElement[] {
  return [
    ...container.querySelectorAll<HTMLTableRowElement>('tbody tr'),
  ].filter((row) => row.querySelectorAll('td').length > 1);
}

function dataCell(
  container: HTMLElement,
  rowIndex: number,
  visibleColumnIndex: number,
): HTMLTableCellElement {
  const row = dataRows(container)[rowIndex];
  expect(row).toBeDefined();
  const cell = [...row!.querySelectorAll<HTMLTableCellElement>('td')].slice(1)[
    visibleColumnIndex
  ];
  expect(cell).toBeDefined();
  return cell!;
}

function columnGroup(
  container: HTMLElement,
  visibleColumnIndex: number,
): HTMLColElement {
  const col = [...container.querySelectorAll<HTMLColElement>('col')].slice(1)[
    visibleColumnIndex
  ];
  expect(col).toBeDefined();
  return col!;
}

function dragCells(from: Element, to: Element): void {
  act(() => {
    from.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
    from.dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, relatedTarget: to }),
    );
    to.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, relatedTarget: from }),
    );
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
}

function dispatchCopy(target: Element) {
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { setData },
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return { event, setData };
}

function dragColumnElements(from: Element, to: Element): void {
  const data = new Map<string, string>();
  const dataTransfer = {
    dropEffect: '',
    effectAllowed: '',
    get types() {
      return [...data.keys()];
    },
    setData: vi.fn((type: string, value: string) => data.set(type, value)),
    getData: vi.fn((type: string) => data.get(type) ?? ''),
  };
  act(() => {
    from.dispatchEvent(
      Object.assign(new Event('dragstart', { bubbles: true }), {
        dataTransfer,
      }),
    );
    to.dispatchEvent(
      Object.assign(
        new Event('dragover', { bubbles: true, cancelable: true }),
        {
          dataTransfer,
        },
      ),
    );
    to.dispatchEvent(
      Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
        dataTransfer,
      }),
    );
    from.dispatchEvent(new Event('dragend', { bubbles: true }));
  });
}

function dragColumn(
  container: HTMLElement,
  fromLabel: string,
  toLabel: string,
): void {
  openCustomColumns(container);
  dragColumnElements(button(container, fromLabel), button(container, toLabel));
}

function dropExternalColumn(container: HTMLElement, toLabel: string): void {
  openCustomColumns(container);
  const dataTransfer = {
    dropEffect: '',
    effectAllowed: '',
    types: ['text/plain'],
    setData: vi.fn(),
    getData: vi.fn(() => ''),
  };
  const to = button(container, toLabel);
  act(() => {
    to.dispatchEvent(
      Object.assign(
        new Event('dragover', { bubbles: true, cancelable: true }),
        {
          dataTransfer,
        },
      ),
    );
    to.dispatchEvent(
      Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
        dataTransfer,
      }),
    );
  });
}

function dropForgedColumn(container: HTMLElement, toLabel: string): void {
  openCustomColumns(container);
  const dataTransfer = {
    dropEffect: '',
    effectAllowed: '',
    types: [COLUMN_DRAG_MIME],
    setData: vi.fn(),
    getData: vi.fn(() => '2'),
  };
  const to = button(container, toLabel);
  act(() => {
    to.dispatchEvent(
      Object.assign(
        new Event('dragover', { bubbles: true, cancelable: true }),
        {
          dataTransfer,
        },
      ),
    );
    to.dispatchEvent(
      Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
        dataTransfer,
      }),
    );
  });
}

function touchEvent(
  type: string,
  touches: Array<Pick<Touch, 'clientX' | 'clientY'>>,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches });
  Object.defineProperty(event, 'changedTouches', { value: touches });
  return event;
}

describe('EnhancedMarkdownTable', () => {
  it('avoids scroll writes when mounting a table without a saved position', () => {
    const setScrollTop = vi.spyOn(Element.prototype, 'scrollTop', 'set');
    const setScrollLeft = vi.spyOn(Element.prototype, 'scrollLeft', 'set');
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    expect(scroller).not.toBeNull();
    expect(setScrollTop.mock.contexts).not.toContain(scroller);
    expect(setScrollLeft.mock.contexts).not.toContain(scroller);
  });

  it('preserves table state and scroll position through fullscreen and restores focus', async () => {
    const container = renderTable();
    click(button(container, 'Sort by Score'));
    selectDensity(container, 'compact');
    click(button(container, 'View details for row 1'));
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    scroller.scrollTop = 80;
    scroller.scrollLeft = 120;
    click(button(container, 'Fullscreen'));

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.closest('[data-web-shell-portal-root]')).not.toBeNull();
    expect(container.querySelectorAll('table')).toHaveLength(1);
    expect(button(dialog, 'Sort by Score, ascending')).toBeTruthy();
    expect(button(dialog, 'Table density').textContent).toContain('Compact');
    expect(dialog.textContent).toContain('Row details');
    const fullscreenScroller =
      dialog.querySelector<HTMLElement>('[tabindex="0"]')!;
    expect(fullscreenScroller.scrollTop).toBe(80);
    expect(fullscreenScroller.scrollLeft).toBe(120);
    fullscreenScroller.scrollTop = 160;
    click(button(dialog, 'Exit fullscreen'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(button(container, 'Sort by Score, ascending')).toBeTruthy();
    expect(button(container, 'Table density').textContent).toContain('Compact');
    expect(container.textContent).toContain('Row details');
    expect(
      container.querySelector<HTMLElement>('[tabindex="0"]')!.scrollTop,
    ).toBe(160);
    expect(
      container.querySelector<HTMLElement>('[tabindex="0"]')!.scrollLeft,
    ).toBe(120);
    expect(document.activeElement).toBe(button(container, 'Fullscreen'));
  });

  it('dismisses nested cell details and column menus before exiting fullscreen', () => {
    const container = renderTable();
    const escape = () =>
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Escape',
          }),
        );
      });
    click(button(container, 'Fullscreen'));
    doubleClick(dataCell(container, 0, 0));
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    escape();
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(button(container, 'Exit fullscreen')).toBeTruthy();

    openColumnMenu(container, 'Team');
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    escape();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(button(container, 'Exit fullscreen')).toBeTruthy();
    escape();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('uses the scoped shadow portal for fullscreen', () => {
    const container = renderTable('zh-CN', { shadowPortal: true });
    click(button(container, '全屏'));
    const portalRoot = shadowPortalRoot(container);
    expect(portalRoot.querySelector('[role="dialog"] table')).not.toBeNull();
    expect(container.querySelector('table')).toBeNull();
    const cell = dataCell(portalRoot, 0, 0);
    dragCells(cell, cell);
    act(() => {
      cell.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, composed: true }),
      );
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(cell.className).toContain('selectedCell');
    click(button(portalRoot, '退出全屏'));
    expect(portalRoot.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('table')).not.toBeNull();
  });

  it('blocks chat interactions during fullscreen and releases on unmount', () => {
    const release = vi.fn();
    const register = vi.fn(() => release);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <InteractionBlockContext.Provider value={register}>
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Team</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Alpha</td>
                </tr>
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>
        </InteractionBlockContext.Provider>,
      ),
    );
    click(button(container, 'Fullscreen'));
    expect(register).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(release).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('hit-tests touch selection inside the fullscreen shadow root', () => {
    vi.useFakeTimers();
    const container = renderTable('en', { shadowPortal: true });
    click(button(container, 'Fullscreen'));
    const portalRoot = shadowPortalRoot(container);
    const first = dataCell(portalRoot, 0, 0);
    const last = dataCell(portalRoot, 1, 1);
    const elementFromPoint = vi.fn(() => last);
    Object.defineProperty(portalRoot.getRootNode(), 'elementFromPoint', {
      configurable: true,
      value: elementFromPoint,
    });
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      vi.advanceTimersByTime(300);
      first.dispatchEvent(
        touchEvent('touchmove', [{ clientX: 20, clientY: 20 }]),
      );
      first.dispatchEvent(touchEvent('touchend', []));
    });
    expect(elementFromPoint).toHaveBeenCalledWith(20, 20);
    expect(last.className).toContain('selectedCell');
    expect(portalRoot.textContent).toContain('Selected 4');
  });

  it('restores the fullscreen scroller focus after closing shadow cell details', async () => {
    const container = renderTable('en', { shadowPortal: true });
    click(button(container, 'Fullscreen'));
    const portalRoot = shadowPortalRoot(container);
    const root = portalRoot.getRootNode() as ShadowRoot;
    const scroller = portalRoot.querySelector<HTMLElement>('[tabindex="0"]')!;
    act(() => scroller.focus());
    doubleClick(dataCell(portalRoot, 0, 0));
    expect(portalRoot.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(portalRoot.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(root.activeElement).toBe(scroller);
  });

  it('sorts numeric columns from header clicks', () => {
    const container = renderTable();

    click(button(container, 'Sort by Score'));
    expect(rowTexts(container)).toEqual(['Beta|2', 'Alpha|10', 'Gamma|30']);
    expect(button(container, 'Sort by Score, ascending')).toBeDefined();
    expect(
      button(container, 'Sort by Score, ascending')
        .closest('th')
        ?.getAttribute('aria-sort'),
    ).toBe('ascending');

    click(button(container, 'Sort by Score, ascending'));
    expect(rowTexts(container)).toEqual(['Gamma|30', 'Alpha|10', 'Beta|2']);
    expect(button(container, 'Sort by Score, descending')).toBeDefined();
    expect(
      button(container, 'Sort by Score, descending')
        .closest('th')
        ?.getAttribute('aria-sort'),
    ).toBe('descending');

    click(button(container, 'Sort by Score, descending'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2', 'Gamma|30']);
    expect(button(container, 'Sort by Score')).toBeDefined();
  });

  it('uses one sort icon and marks the active direction', () => {
    const container = renderTable();
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Sort by Score"]',
      )!;

    expect(trigger().querySelectorAll('svg')).toHaveLength(1);
    expect(trigger().getAttribute('data-sort-direction')).toBe('none');

    click(button(container, 'Sort by Score'));
    expect(trigger().querySelectorAll('svg')).toHaveLength(1);
    expect(trigger().getAttribute('data-sort-direction')).toBe('asc');

    click(button(container, 'Sort by Score, ascending'));
    expect(trigger().querySelectorAll('svg')).toHaveLength(1);
    expect(trigger().getAttribute('data-sort-direction')).toBe('desc');

    click(button(container, 'Sort by Score, descending'));
    expect(trigger().getAttribute('data-sort-direction')).toBe('none');
  });

  it('filters rows from a column value menu', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    const search = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-option-search-0"]',
    );
    expect(search?.placeholder).toBe('Search filter values');
    expect(container.textContent).toContain('Select current results');

    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(
      [...container.querySelectorAll('button')].find(
        (el) => el.textContent === 'Confirm',
      )!,
    );

    expect(rowTexts(container)).toEqual(['Alpha|10', 'Gamma|30']);
    expect(container.textContent).toContain('2/3 rows');

    dragCells(dataCell(container, 0, 1), dataCell(container, 1, 1));
    expect(container.textContent).toContain('Selected 2');
    expect(container.textContent).toContain('Numeric 2');
    expect(container.textContent).toContain('Sum 40');
    expect(container.textContent).toContain('Average 20');
    expect(container.textContent).toContain('Min 10');
    expect(container.textContent).toContain('Max 30');
  });

  it('mounts filter overlays in the Web Shell portal root', () => {
    const container = renderTable();
    const portalRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    const appRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-app-root]',
    );

    click(button(container, 'Filter Team'));
    const popover = portalRoot?.querySelector<HTMLElement>(
      '[data-slot="popover-content"]',
    );
    expect(popover).not.toBeNull();
    expect(appRoot?.contains(popover)).toBe(false);
    expect(document.body.style.pointerEvents).not.toBe('none');

    pointerClick(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
    );
    const operatorMenu = portalRoot?.querySelector<HTMLElement>(
      '[data-slot="dropdown-menu-content"]',
    );
    expect(operatorMenu).not.toBeNull();
    expect(operatorMenu?.className).toContain('web-shell-popover-z-index');
    expect(operatorMenu?.dataset.markdownTableFilterOwner).toBe(
      popover?.dataset.markdownTableFilterOwner,
    );
  });

  it.each([
    ['Team', 'text', '0'],
    ['Score', 'number', '1'],
  ])(
    'opens the %s filter operators without locking the page',
    (column, kind, index) => {
      const container = renderTable();
      click(button(container, `Filter ${column}`));

      pointerClick(
        container.querySelector<HTMLElement>(
          `[data-name="markdown-table-${kind}-operator-${index}"]`,
        )!,
      );

      expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull();
      expect(document.body.style.pointerEvents).not.toBe('none');
      expect(document.body.hasAttribute('data-scroll-locked')).toBe(false);
      expect(container.textContent).toContain('Custom filter');
    },
  );

  it('applies a custom number filter', () => {
    const container = renderTable();

    click(button(container, 'Filter Score'));
    const numberFilter = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-number-filter-1"]',
    );
    expect(numberFilter).not.toBeNull();
    inputValue(numberFilter!, '10');
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Gamma|30']);
    expect(container.textContent).toContain('1/3 rows');
  });

  it.each<[string, string[]]>([
    ['gte', ['Alpha|10', 'Gamma|30']],
    ['lt', ['Beta|2']],
    ['lte', ['Alpha|10', 'Beta|2']],
  ])('applies the %s number filter operator', (operator, expectedRows) => {
    const container = renderTable();

    click(button(container, 'Filter Score'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-number-operator-1"]',
      )!,
      operator,
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-1"]',
      )!,
      '10',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(expectedRows);
  });

  it('applies text filter operators and reset', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-option-search-0"]',
      ),
    ).toBe(document.activeElement);
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'equals',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Alpha',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Alpha|10']);

    click(button(container, 'Filter Team'));
    click(textButton(container, 'Reset'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2', 'Gamma|30']);

    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'startsWith',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Ga',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Gamma|30']);

    click(button(container, 'Filter Team'));
    click(textButton(container, 'Reset'));
    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'endsWith',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'ta',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Beta|2']);

    click(button(container, 'Filter Team'));
    click(textButton(container, 'Reset'));
    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'notEquals',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Beta',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Gamma|30']);
  });

  it('applies a between number filter', () => {
    const container = renderTable();

    click(button(container, 'Filter Score'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-number-operator-1"]',
      )!,
      'between',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-1"]',
      )!,
      '10',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-to-1"]',
      )!,
      '2',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2']);
  });

  it('sorts decimal values without leading zero numerically', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>.5</td>
        </tr>
        <tr>
          <td>-.75</td>
        </tr>
        <tr>
          <td>.123</td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'Sort by Value'));
    expect(rowTexts(container)).toEqual(['-.75', '.123', '.5']);
  });

  it('sorts currency values numerically', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>$100</td>
        </tr>
        <tr>
          <td>$20</td>
        </tr>
        <tr>
          <td>$3</td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'Sort by Amount'));
    expect(rowTexts(container)).toEqual(['$3', '$20', '$100']);
  });

  it('filters percentage values on the percentage-point scale', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Ratio</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>40%</td>
        </tr>
        <tr>
          <td>0.5</td>
        </tr>
        <tr>
          <td>75%</td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'Filter Ratio'));
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-0"]',
      )!,
      '50',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['75%']);
  });

  it('preserves source alignment without applying it to row details', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th style={{ textAlign: 'right' }}>Amount</th>
          <th style={{ textAlign: 'center' }}>Status</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td style={{ textAlign: 'right' }}>$10</td>
          <td style={{ textAlign: 'center' }}>Done</td>
        </tr>
      </tbody>,
    ]);

    const headerCells = [
      ...container.querySelectorAll<HTMLTableCellElement>('thead th'),
    ].slice(1);
    expect(headerCells[0]?.style.textAlign).toBe('right');
    expect(headerCells[1]?.style.textAlign).toBe('center');
    expect(dataCell(container, 0, 0).style.textAlign).toBe('right');
    expect(dataCell(container, 0, 1).style.textAlign).toBe('center');

    click(button(container, 'View details for row 1'));
    const detailPanel = container.querySelector<HTMLElement>(
      '[class*="detailPanel"]',
    );
    expect(detailPanel).not.toBeNull();
    const detailElements = [
      ...detailPanel!.querySelectorAll<HTMLElement>('div'),
    ];
    expect(
      detailElements.find((element) => element.textContent === '$10')?.style
        .textAlign,
    ).toBe('');
    expect(
      detailElements.find((element) => element.textContent === 'Done')?.style
        .textAlign,
    ).toBe('');
  });

  it('opens a selectable cell value dialog on double click', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Current field value');
    expect(dialog?.textContent).toContain('Alpha');
  });

  it('scopes select-all in the cell value dialog to the value box', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    expect(dialog).not.toBeNull();
    const valueBox = [...dialog!.querySelectorAll('div')].find(
      (element) => element.textContent === 'Alpha',
    );
    expect(valueBox).not.toBeUndefined();

    const event = new KeyboardEvent('keydown', {
      key: 'a',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    // Without scoping, the keystroke reaches the document and the browser
    // selects the whole page instead of the value the dialog is showing.
    expect(event.defaultPrevented).toBe(true);
    const selection = document.getSelection();
    expect(selection?.rangeCount).toBe(1);
    const range = selection!.getRangeAt(0);
    expect(range.commonAncestorContainer === valueBox).toBe(true);
    expect(selection?.toString()).toBe('Alpha');
  });

  it('scopes select-all in the cell value dialog with Ctrl+A', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    const event = new KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(document.getSelection()?.toString()).toBe('Alpha');
  });

  it('scopes select-all when the keyboard layout reports a non-Latin key', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    // A Cyrillic layout reports the physical A key as 'ф', while the browser's
    // own select-all still fires, so matching `key` alone would leave the
    // keystroke unscoped.
    const event = new KeyboardEvent('keydown', {
      key: '\u0444',
      code: 'KeyA',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(document.getSelection()?.toString()).toBe('Alpha');
  });

  it('scopes select-all when the key value is uppercase on a non-KeyA code', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    // AZERTY puts the `a` character on physical `KeyQ`, and Caps Lock makes it
    // uppercase, so neither the code clause nor a strict `=== 'a'` would match.
    const event = new KeyboardEvent('keydown', {
      key: 'A',
      code: 'KeyQ',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(document.getSelection()?.toString()).toBe('Alpha');
  });

  it('leaves select-all to the browser when the dialog is inside a shadow root', () => {
    const container = renderTable('en', { shadowPortal: true });

    // A selection made before the dialog opened, to show it survives.
    const outside = dataCell(container, 2, 0);
    const selection = document.getSelection()!;
    const outsideRange = document.createRange();
    outsideRange.selectNodeContents(outside);
    selection.addRange(outsideRange);
    expect(selection.toString()).toBe('Gamma');

    doubleClick(dataCell(container, 0, 0));

    const portalRoot = shadowPortalRoot(container);
    const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const event = new KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    // Engines that follow the Selection spec drop a range rooted in a
    // ShadowRoot, so scoping here would consume the keystroke and select
    // nothing. The browser default is left in place instead.
    expect(event.defaultPrevented).toBe(false);
    expect(selection.rangeCount).toBe(1);
    expect(selection.toString()).toBe('Gamma');
  });

  // Every chord the dialog must not claim: a bare key, the two select-all
  // chords that Shift or Alt turn into something the browser or host page
  // owns, and a modified key that is not A.
  it.each([
    ['a bare a', { key: 'a', code: 'KeyA' }],
    ['Ctrl+Shift+A', { key: 'A', code: 'KeyA', ctrlKey: true, shiftKey: true }],
    ['Ctrl+Alt+A', { key: 'a', code: 'KeyA', ctrlKey: true, altKey: true }],
    ['Ctrl+C', { key: 'c', code: 'KeyC', ctrlKey: true }],
  ])('leaves %s to the dialog', (_name, init) => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    const event = new KeyboardEvent('keydown', {
      ...init,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(document.getSelection()?.toString()).toBe('');
  });

  it('mounts the cell value dialog in the Web Shell portal root', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    const portalRoot = document.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    const appRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-app-root]',
    );
    expect(portalRoot?.contains(dialog)).toBe(true);
    expect(appRoot?.contains(dialog)).toBe(false);
    expect(portalRoot?.querySelector('[data-slot="dialog-overlay"]')).not.toBe(
      null,
    );
  });

  it('copies the current cell value from the dialog', async () => {
    const writeText = mockClipboard();
    const container = renderTable();

    doubleClick(dataCell(container, 1, 0));
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Beta');
    expect(document.body.textContent).toContain('Copied!');
  });

  it('sanitizes the current cell value copied from the dialog', async () => {
    const writeText = mockClipboard();
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Formula</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>=IMPORTXML(&quot;https://example.com&quot;)</td>
        </tr>
      </tbody>,
    ]);

    doubleClick(dataCell(container, 0, 0));
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(
      '\'=IMPORTXML("https://example.com")',
    );
  });

  it('keeps the cell value dialog in sync with table updates', async () => {
    const writeText = mockClipboard();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (value: string) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Team</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>{value}</td>
                </tr>
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });

    render('Alpha');
    doubleClick(dataCell(container, 0, 0));
    expect(cellDialog()?.textContent).toContain('Alpha');
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cellDialog()?.textContent).toContain('Copied!');

    render('Beta');
    expect(cellDialog()?.textContent).not.toContain('Alpha');
    expect(cellDialog()?.textContent).toContain('Beta');
    expect(cellDialog()?.textContent).not.toContain('Copied!');

    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Beta');
  });

  it('copies an empty cell value from the dialog', async () => {
    const writeText = mockClipboard();
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Team</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td />
        </tr>
      </tbody>,
    ]);

    doubleClick(dataCell(container, 0, 0));
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('');
  });

  it('closes the cell value dialog with Escape', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));
    expect(cellDialog()).not.toBeNull();

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
      );
    });

    expect(cellDialog()).toBeNull();
  });

  it('closes the cell value dialog from the backdrop and buttons', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    );
    expect(backdrop).not.toBeNull();
    act(() => {
      backdrop!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(cellDialog()).toBeNull();

    doubleClick(dataCell(container, 0, 0));
    click(button(document.body, 'Close'));
    expect(cellDialog()).toBeNull();

    doubleClick(dataCell(container, 0, 0));
    click(textButton(document.body, 'Close'));
    expect(cellDialog()).toBeNull();
  });

  it('restores focus without scrolling when closing the cell value dialog', () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]');
    expect(scroller).not.toBeNull();
    const focus = vi.spyOn(scroller!, 'focus');
    act(() => {
      scroller!.focus();
    });
    focus.mockClear();

    doubleClick(dataCell(container, 0, 0));
    expect(document.activeElement).not.toBe(scroller);

    click(textButton(document.body, 'Close'));

    expect(document.activeElement).toBe(scroller);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('focuses the cell value dialog instead of the close button', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));
    const iconCloseButton = button(document.body, 'Close');
    const dialog = cellDialog();

    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(dialog);
    expect(document.activeElement).not.toBe(iconCloseButton);
  });

  it('keeps table Escape handling from running behind the cell dialog', () => {
    const container = renderTable();

    click(button(container, 'Sort by Team'));
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('activeHeaderCell');

    doubleClick(dataCell(container, 0, 0));
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });
    act(() => {
      document.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(cellDialog()).toBeNull();
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('activeHeaderCell');
  });

  it('clears table selection and row details when opening a cell dialog', () => {
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    expect(container.textContent).toContain('Selected 1');

    click(button(container, 'View details for row 1'));
    expect(container.textContent).toContain('Row details');

    doubleClick(dataCell(container, 0, 0));

    expect(container.textContent).not.toContain('Selected 1');
    expect(container.textContent).not.toContain('Row details');
    expect(cellDialog()).not.toBeNull();
  });

  it('closes an open filter menu when opening a cell dialog', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');

    doubleClick(dataCell(container, 0, 0));

    expect(container.textContent).not.toContain('Custom filter');
    expect(cellDialog()).not.toBeNull();
  });

  it('does not open the cell dialog when double clicking an interactive target', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Link</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>
            <a href="#details">Open details</a>
          </td>
        </tr>
      </tbody>,
    ]);
    const link = container.querySelector('a');
    expect(link).not.toBeNull();

    doubleClick(link!);

    expect(cellDialog()).toBeNull();
  });

  it('copies the visible sorted table as text from the menu', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    click(button(container, 'Sort by Score'));
    copyTableText(container);

    expect(writeText).toHaveBeenCalledWith(
      ['Team\tScore', 'Beta\t2', 'Alpha\t10', 'Gamma\t30'].join('\n'),
    );
  });

  it('expands copy options without copying', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    pointerClick(button(container, 'Copy'));

    expect(writeText).not.toHaveBeenCalled();
    expect(menuItem(container, 'Copy text')).toBeDefined();
    expect(menuItem(container, 'Copy Markdown')).toBeDefined();
  });

  it('marks pointer selection so it does not show the focus ring', () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>(
      '[class*="scroller"]',
    )!;

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    expect(scroller.dataset.pointerFocus).toBe('true');
    act(() => scroller.blur());
    expect(scroller.hasAttribute('data-pointer-focus')).toBe(false);
  });

  it('keeps the selected cells after copying from the menu', () => {
    mockClipboard();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    expect(container.textContent).toContain('Selected 4');

    copyTableText(container);

    expect(container.textContent).toContain('Selected 4');
    act(() =>
      document.body.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      ),
    );
    expect(container.textContent).not.toContain('Selected');
  });

  it('copies the visible table as Markdown from the copy menu', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    click(button(container, 'Sort by Score'));
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));

    expect(writeText).toHaveBeenCalledWith(
      [
        '| Team | Score |',
        '| --- | --- |',
        '| Beta | 2 |',
        '| Alpha | 10 |',
        '| Gamma | 30 |',
      ].join('\n'),
    );
  });

  it('keeps focus in the reopened copy menu when the previous close finishes', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();
    const trigger = button(container, 'Copy');
    pointerClick(trigger);
    await act(async () => click(menuItem(container, 'Copy Markdown')));
    pointerClick(trigger);
    const item = menuItem(container, 'Copy text');
    act(() => item.focus());
    expect(document.activeElement).toBe(item);
    act(() => vi.advanceTimersByTime(1));
    expect(document.activeElement).toBe(item);
  });

  it('offers a plain-text copy action in the copy menu', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(
      ['Team\tScore', 'Alpha\t10', 'Beta\t2', 'Gamma\t30'].join('\n'),
    );
  });

  it('copies Markdown table structure with literal cell text', () => {
    mockClipboard();
    const values = [
      '*literal*',
      '[x](url)',
      '<script>alert(1)</script>',
      '&lt;tag&gt;',
      'a\\b|c',
      '`code` and ~~text~~',
      '$price$',
      '',
    ];
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        {values.map((value, index) => (
          <tr key={index}>
            <td>
              <code>{value}</code>
            </td>
          </tr>
        ))}
      </tbody>,
    ]);
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    const copied = vi
      .mocked(navigator.clipboard.writeText)
      .mock.calls.at(-1)![0];
    expect(copied).toContain('&lt;script&gt;');

    const roundTrip = document.createElement('div');
    document.body.appendChild(roundTrip);
    const root = createRoot(roundTrip);
    mounted.push({ root, container: roundTrip });
    act(() =>
      root.render(
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{copied}</ReactMarkdown>,
      ),
    );
    expect(
      [...roundTrip.querySelectorAll('td')].map((cell) => cell.textContent),
    ).toEqual(values);
    expect(roundTrip.querySelector('script, a, em, del')).toBeNull();
  });

  it('encodes CRLF, CR and LF when copying Markdown cells', () => {
    const writeText = mockClipboard();
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{'one\r\ntwo\rthree\nfour'}</td>
        </tr>
      </tbody>,
    ]);
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    expect(writeText).toHaveBeenCalledWith(
      '| Value |\n| --- |\n| one<br>two<br>three<br>four |',
    );
  });

  it('copies Markdown using only visible columns in their current order', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();
    dragColumn(container, 'Move Score', 'Move Team');
    toggleTableColumn(container, 'Region');
    click(button(container, 'Sort by Score'));
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    expect(writeText).toHaveBeenCalledWith(
      [
        '| Score | Team |',
        '| --- | --- |',
        '| 2 | Beta |',
        '| 10 | Alpha |',
      ].join('\n'),
    );
    click(button(container, 'Filter Team'));
    click(
      container.querySelector(
        '[data-name="markdown-table-filter-option-0-1"]',
      )!,
    );
    click(textButton(container, 'Confirm'));
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    expect(writeText).toHaveBeenLastCalledWith(
      '| Score | Team |\n| --- | --- |\n| 10 | Alpha |',
    );
  });

  it('applies GFM alignment equally to numeric and text cells', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              table: ({ children }) => (
                <EnhancedMarkdownTable>{children}</EnhancedMarkdownTable>
              ),
            }}
          >
            {
              '| Default | Left | Center | Right |\n| --- | :--- | :---: | ---: |\n| 123 | 123 | 123 | 123 |\n| text | text | text | text |'
            }
          </ReactMarkdown>
        </I18nProvider>,
      ),
    );
    for (const rowIndex of [0, 1]) {
      expect(
        [0, 1, 2, 3].map(
          (columnIndex) =>
            dataCell(container, rowIndex, columnIndex).style.textAlign,
        ),
      ).toEqual(['', 'left', 'center', 'right']);
    }
  });

  it('announces successful table copying in a live status', async () => {
    mockClipboard();
    const container = renderTable();
    const status = container.querySelector(
      '[role="status"][aria-live="polite"]',
    );
    expect(status?.textContent).toBe('');
    copyTableText(container);
    await act(async () => {});
    expect(status?.textContent).toBe('Copied!');
  });

  it('sanitizes spreadsheet formulas when copying TSV', () => {
    const writeText = mockClipboard();
    const hiddenFormula = '\u200B=2+2';
    const spacedFormula = ' =3+3';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Name</th>
          <th>Formula</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>=1+1</td>
        </tr>
        <tr>
          <td>Beta</td>
          <td>-10</td>
        </tr>
        <tr>
          <td>Gamma</td>
          <td>{hiddenFormula}</td>
        </tr>
        <tr>
          <td>Delta</td>
          <td>{spacedFormula}</td>
        </tr>
      </tbody>,
    ]);

    copyTableText(container);
    expect(writeText).toHaveBeenCalledWith(
      [
        'Name\tFormula',
        "Alpha\t'=1+1",
        "Beta\t'-10",
        `Gamma\t'${hiddenFormula}`,
        `Delta\t'${spacedFormula}`,
      ].join('\n'),
    );

    dragCells(dataCell(container, 0, 1), dataCell(container, 0, 1));
    click(textButton(container, 'Copy text'));
    expect(writeText).toHaveBeenLastCalledWith("'=1+1");
  });

  it('keeps an accessible name on the custom columns trigger', () => {
    const container = renderTable();

    const trigger = button(container, 'Custom columns');

    expect(trigger.getAttribute('aria-label')).toBe('Custom columns');
    expect(trigger.textContent).toContain('Custom columns');
  });

  it('hides columns and restores them from custom columns', () => {
    const container = renderTable();

    toggleTableColumn(container, 'Team');

    expect(rowTexts(container)).toEqual(['10', '2', '30']);
    expect(container.querySelector('thead')?.textContent).not.toContain('Team');

    click(textButton(container, 'Reset'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2', 'Gamma|30']);
  });

  it('copying text skips hidden columns', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    toggleTableColumn(container, 'Team');
    copyTableText(container);

    expect(writeText).toHaveBeenCalledWith(
      ['Score', '10', '2', '30'].join('\n'),
    );
  });

  it('resizes a column from its header handle', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 160 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('181px');
  });

  it('clamps resized columns to the minimum width', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 0 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('80px');
  });

  it('clamps resized columns to the maximum width', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 900 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('640px');
  });

  it('stops resizing a column when the window blurs', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 220 }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('121px');
  });

  it('previews flexible widths and commits the last move on release', async () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');
    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX: 100 }),
      );
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 150 }));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(columnGroup(container, 0).style.width).toBe('171px');
    expect(columnGroup(container, 1).style.width).toContain('171px');
    click(button(container, 'Fullscreen'));
    expect(columnGroup(container, 0).style.width).toBe('171px');
    act(() => {
      button(container, 'Resize Team').dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX: 150 }),
      );
    });
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 200 }));
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(columnGroup(container, 0).style.width).toBe('221px');
    expect(columnGroup(container, 1).style.width).toContain('221px');
  });

  it('flushes pending resize width when the window blurs', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 200 }),
      );
      window.dispatchEvent(new Event('blur'));
    });

    expect(columnGroup(container, 0).style.width).toBe('221px');
  });

  it('stops resizing a column when page visibility changes', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 220 }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('121px');
  });

  it('keeps resizing when page visibility changes while visible', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 220 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('241px');
  });

  it('resizes a column with keyboard arrows', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowRight',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toBe('137px');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowLeft',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('121px');
  });

  it('uses a filler column after every visible column is manually sized', () => {
    const container = renderTable();
    const table = container.querySelector('table');
    expect(table).not.toBeNull();
    expect(container.querySelector('[class*="fillerColumn"]')).toBeNull();

    for (const column of ['Team', 'Score']) {
      act(() => {
        button(container, `Resize ${column}`).dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            key: 'ArrowRight',
          }),
        );
      });
    }

    const columns = Array.from(table!.querySelectorAll('col'));
    expect(columns).toHaveLength(4);
    expect(columns[0]?.style.width).toBe('40px');
    expect(columns[1]?.style.width).toBe('137px');
    expect(columns[2]?.style.width).toBe('145px');
    expect(columns[3]?.className).toContain('fillerColumn');
    expect(table!.querySelector('thead th:last-child')?.className).toContain(
      'fillerHeaderCell',
    );
    expect(table!.querySelector('tbody td:last-child')?.className).toContain(
      'fillerCell',
    );
  });

  it('subtracts fixed widths from the flexible column calc()', () => {
    const container = renderTable();

    const initialColumns = Array.from(container.querySelectorAll('col'));
    expect(initialColumns[1]?.style.width).toContain(
      '(100cqw - 40px - 0px - 250px)',
    );
    expect(initialColumns[2]?.style.width).toContain(
      '(100cqw - 40px - 0px - 250px)',
    );

    act(() => {
      button(container, 'Resize Team').dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowRight',
        }),
      );
    });

    const columns = Array.from(container.querySelectorAll('col'));
    expect(columns).toHaveLength(3);
    expect(columns[1]?.style.width).toBe('137px');
    expect(columns[2]?.style.width).toContain('100cqw - 40px - 137px');
    expect(container.querySelector('[class*="fillerColumn"]')).toBeNull();
  });

  it('spans the detail row across the filler column', () => {
    const container = renderTable();

    for (const column of ['Team', 'Score']) {
      act(() => {
        button(container, `Resize ${column}`).dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            key: 'ArrowRight',
          }),
        );
      });
    }
    expect(container.querySelector('[class*="fillerColumn"]')).not.toBeNull();

    click(button(container, 'View details for row 1'));

    const detailCell = container.querySelector<HTMLTableCellElement>(
      '[class*="detailCell"]',
    );
    expect(detailCell).not.toBeNull();
    expect(detailCell!.colSpan).toBe(4);
  });

  it('resizes compact auto columns from their rendered width with keyboard arrows', () => {
    const container = renderTable();
    selectDensity(container, 'compact');
    const header = button(container, 'Sort by Team').closest('th');
    expect(header).not.toBeNull();
    Object.defineProperty(header, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 92 }) as DOMRect,
    });
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowRight',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toBe('108px');
  });

  it('ignores keyboard resize arrows with modifiers', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          ctrlKey: true,
          key: 'ArrowRight',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('121px');
  });

  it('reorders columns and copies them in the visible order', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');

    expect(rowTexts(container)).toEqual(['10|Alpha|US', '2|Beta|EMEA']);
    copyTableText(container);
    expect(writeText).toHaveBeenCalledWith(
      ['Score\tTeam\tRegion', '10\tAlpha\tUS', '2\tBeta\tEMEA'].join('\n'),
    );
  });

  it('ignores external drops on column move handles', () => {
    const container = renderWideTable();

    dropExternalColumn(container, 'Move Score');

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
  });

  it('ignores forged column drag payloads', () => {
    const container = renderWideTable();

    dropForgedColumn(container, 'Move Team');

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
  });

  it('only reorders columns when dropped within custom columns', () => {
    const container = renderWideTable();
    openCustomColumns(container);

    dragColumnElements(
      button(container, 'Move Score'),
      button(container, 'Sort by Team'),
    );

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
  });

  it('resets table visibility and order from custom columns', () => {
    const container = renderWideTable();

    toggleTableColumn(container, 'Region');
    toggleDetailColumn(container, 'Region');
    dragColumn(container, 'Move Score', 'Move Team');
    expect(rowTexts(container)).toEqual(['10|Alpha', '2|Beta']);
    const detailsButton = button(container, 'View details for row 1');
    click(detailsButton);
    const details = document.getElementById(
      detailsButton.getAttribute('aria-controls')!,
    );
    expect(details?.textContent).not.toContain('Region');

    openCustomColumns(container);
    click(textButton(container, 'Reset'));

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
    expect(details?.textContent).toContain('Region');
  });

  it('starts scrolling from a stationary edge press and stops after release', async () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 200,
      bottom: 100,
      width: 200,
      height: 100,
      toJSON: () => ({}),
    });
    const lastCell = dataCell(container, 2, 0);
    for (const cell of container.querySelectorAll('td[data-column-index]')) {
      vi.spyOn(cell, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(40, 0, 160, 48),
      );
    }
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => lastCell,
    });

    act(() => {
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
          clientY: 96,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });

    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(container.textContent).toContain('Selected 3');

    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const stoppedAt = scroller.scrollTop;
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    expect(scroller.scrollTop).toBe(stoppedAt);
  });

  // jsdom applies no `direction`, so the RTL column order is supplied as
  // geometry: the DOM-first cell is the rightmost one. Reading the bounds off
  // DOM order there inverts them, and the drag stops extending as soon as it
  // auto-scrolls.
  it('keeps extending a selection while auto-scrolling an RTL table', async () => {
    const container = renderTable('ar');
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );
    const firstCell = container.querySelector<HTMLTableCellElement>(
      'tbody [data-row-index][data-column-index]',
    )!;
    const rowCells = firstCell.parentElement!.querySelectorAll<HTMLElement>(
      '[data-column-index]',
    );
    const columnWidth = 160 / rowCells.length;
    rowCells.forEach((cell, index) => {
      vi.spyOn(cell, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(200 - (index + 1) * columnWidth, 0, columnWidth, 48),
      );
    });
    const lastCell = dataCell(container, 2, 0);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => lastCell,
    });

    act(() => {
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
          clientY: 96,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });

    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(container.textContent).toContain(
      `${getTranslator('ar')('markdownTable.selection.selected')} 3`,
    );

    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
  });

  it('does not poll layout while a selection stays away from the edges', async () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    const measure = vi
      .spyOn(scroller, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 200, 200));
    act(() =>
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
          clientY: 100,
        }),
      ),
    );
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(measure).toHaveBeenCalled();
    measure.mockClear();
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    expect(measure).not.toHaveBeenCalled();
    act(() =>
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })),
    );
  });

  it('keeps hidden columns out of reordered selections', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');
    toggleTableColumn(container, 'Region');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));

    expect(container.textContent).toContain('Selected 4');
    expect(container.textContent).toContain('Non-empty 4');
    expect(container.textContent).toContain('Numeric 2');
    expect(container.textContent).toContain('Sum 12');
    expect(container.textContent).toContain('Average 6');
    expect(container.textContent).toContain('Min 2');
    expect(container.textContent).toContain('Max 10');

    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['10\tAlpha', '2\tBeta'].join('\n'));
  });

  it('toggles sticky classes for the action column and first visible column', () => {
    const container = renderWideTable();

    expect(container.textContent).not.toContain('Freeze first column');
    openColumnMenu(container, 'Score');
    expect(container.textContent).not.toContain('Freeze first column');
    openColumnMenu(container, 'Team');
    click(textButton(container, 'Freeze first column'));

    expect(
      container.querySelector<HTMLElement>('[class*="tableShell"]')?.className,
    ).toContain('hasFrozenColumn');
    expect(container.textContent).not.toContain('Unfreeze first column');
    expect(container.querySelector('thead th')?.className).toContain(
      'stickyActionHeaderCell',
    );
    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('frozenHeaderCell');
    expect(dataCell(container, 0, 0).className).toContain('frozenCell');

    click(button(container, 'Sort by Team'));
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('activeHeaderCell');
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('frozenHeaderCell');

    dragColumn(container, 'Move Score', 'Move Team');
    expect(
      button(container, 'Sort by Score').closest('th')?.className,
    ).toContain('frozenHeaderCell');

    openColumnMenu(container, 'Score');
    click(textButton(container, 'Unfreeze first column'));
    expect(container.textContent).not.toContain('Unfreeze first column');
    expect(container.querySelector('div')?.className).not.toContain(
      'hasFrozenColumn',
    );
    expect(
      button(container, 'Sort by Score').closest('th')?.className,
    ).not.toContain('frozenHeaderCell');
  });

  it('positions the frozen shadow from the rendered column edge', () => {
    const container = renderWideTable();
    const shell = container.querySelector<HTMLElement>('[class*="tableShell"]');
    const header = button(container, 'Sort by Team').closest('th');
    expect(shell).not.toBeNull();
    expect(header).not.toBeNull();
    Object.defineProperty(shell, 'clientLeft', {
      configurable: true,
      value: 1,
    });
    Object.defineProperty(shell, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 20 }) as DOMRect,
    });
    Object.defineProperty(header, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ right: 301 }) as DOMRect,
    });

    freezeFirstColumn(container);

    expect(
      container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
        ?.style.left,
    ).toBe('280px');
  });

  // Markdown.tsx renders this table inside a `dir="auto"` box, so an unpinned
  // shell takes its layout direction from the first strong character of the
  // content while the resize/freeze branches take theirs from the UI locale.
  // Pinning the shell is what keeps those two from disagreeing.
  it.each([
    ['en', 'ltr'],
    ['ar', 'rtl'],
  ] as const)(
    'pins the table shell to the %s UI direction',
    (language, dir) => {
      const container = renderTable(language);
      const shell = container.querySelector<HTMLElement>(
        '[class*="tableShell"]',
      )!;
      expect(shell.getAttribute('dir')).toBe(dir);
    },
  );

  it('positions the RTL frozen shadow outside the left edge of the frozen column', () => {
    const container = renderWideTable('ar');
    const shell = container.querySelector<HTMLElement>(
      '[class*="tableShell"]',
    )!;
    const header = container.querySelectorAll('thead th')[1];
    Object.defineProperty(shell, 'clientLeft', {
      configurable: true,
      value: 1,
    });
    Object.defineProperty(shell, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 20, right: 421 }) as DOMRect,
    });
    Object.defineProperty(header, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 261, right: 381 }) as DOMRect,
    });
    openColumnMenu(container, 'Team');
    click(
      textButton(
        container,
        getTranslator('ar')('markdownTable.freezeFirstColumn'),
      ),
    );
    expect(
      container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
        ?.style.left,
    ).toBe('226px');
  });

  it('repositions the frozen shadow when the language changes to RTL', () => {
    const children = [
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
        </tr>
      </tbody>,
    ];
    const container = renderTableContent(children);
    const { root, portalRoot } = mounted[mounted.length - 1];
    const shell = container.querySelector<HTMLElement>(
      '[class*="tableShell"]',
    )!;
    const header = container.querySelectorAll('thead th')[1];
    Object.defineProperty(shell, 'clientLeft', {
      configurable: true,
      value: 1,
    });
    Object.defineProperty(shell, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 20, right: 421 }) as DOMRect,
    });
    Object.defineProperty(header, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 261, right: 381 }) as DOMRect,
    });
    freezeFirstColumn(container);
    expect(
      container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
        ?.style.left,
    ).toBe('360px');
    act(() =>
      root.render(
        <WebShellPortalRootContext.Provider value={portalRoot!}>
          <I18nProvider language="ar">
            <EnhancedMarkdownTable>{children}</EnhancedMarkdownTable>
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      ),
    );
    expect(
      container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
        ?.style.left,
    ).toBe('226px');
  });

  it('repositions the frozen shadow when the ResizeObserver fires', () => {
    const callbacks: ResizeObserverCallback[] = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class CapturingResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
      CapturingResizeObserver;

    try {
      const container = renderWideTable();
      const shell = container.querySelector<HTMLElement>(
        '[class*="tableShell"]',
      );
      const header = button(container, 'Sort by Team').closest('th');
      expect(shell).not.toBeNull();
      expect(header).not.toBeNull();
      Object.defineProperty(shell, 'clientLeft', {
        configurable: true,
        value: 1,
      });
      Object.defineProperty(shell, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left: 20 }) as DOMRect,
      });
      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 301 }) as DOMRect,
      });

      freezeFirstColumn(container);

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('280px');

      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 351 }) as DOMRect,
      });
      act(() => {
        for (const cb of callbacks) {
          cb([], {} as ResizeObserver);
        }
      });

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('330px');
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
        OriginalResizeObserver;
    }
  });

  it('repositions the frozen shadow on window resize without ResizeObserver', () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    // @ts-expect-error -- force the window-resize fallback branch
    delete globalThis.ResizeObserver;

    try {
      const container = renderWideTable();
      const shell = container.querySelector<HTMLElement>(
        '[class*="tableShell"]',
      );
      const header = button(container, 'Sort by Team').closest('th');
      expect(shell).not.toBeNull();
      expect(header).not.toBeNull();
      Object.defineProperty(shell, 'clientLeft', {
        configurable: true,
        value: 1,
      });
      Object.defineProperty(shell, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left: 20 }) as DOMRect,
      });
      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 301 }) as DOMRect,
      });

      freezeFirstColumn(container);

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('280px');

      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 351 }) as DOMRect,
      });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('330px');
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  it('dismisses the first-column context menu without clearing the active column', () => {
    const container = renderWideTable();

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('activeHeaderCell');

    const escapeEvent = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });
    act(() => {
      document.dispatchEvent(escapeEvent);
    });

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(container.textContent).not.toContain('Freeze first column');
    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('activeHeaderCell');
  });

  it('keeps the active column while clicking inside the first-column context menu', () => {
    const container = renderWideTable();

    openColumnMenu(container, 'Team');

    act(() => {
      textButton(container, 'Freeze first column').dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });

    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('activeHeaderCell');
  });

  it('dismisses the first-column context menu on outside click, scroll, and resize', () => {
    const container = renderWideTable();

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    act(() => {
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    act(() => {
      document.dispatchEvent(new Event('scroll'));
    });
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(container.textContent).not.toContain('Freeze first column');
  });

  it('keeps column menus mutually exclusive while allowing native menus on other columns', () => {
    const container = renderWideTable();
    const scoreHeader = button(container, 'Sort by Score').closest('th');
    expect(scoreHeader).not.toBeNull();

    const nonFirstColumnEvent = rightClick(scoreHeader!);
    expect(nonFirstColumnEvent.defaultPrevented).toBe(false);
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    expect(container.textContent).not.toContain('Custom filter');
  });

  it('collapses long cells with a tooltip and expands them from the toolbar', () => {
    vi.useFakeTimers();
    const longText =
      'This is a long operational note with enough content to exceed the table preview threshold and prove that the full value remains available.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);
    const cell = dataCell(container, 0, 0);
    const cellText = cell.querySelector<HTMLElement>(
      '[data-overflow-tooltip="cell"]',
    )!;
    expect(cellText).not.toBeNull();
    expect(cell.querySelector('[title]')).toBeNull();

    Object.defineProperty(cellText, 'clientHeight', {
      configurable: true,
      value: 20,
    });
    Object.defineProperty(cellText, 'scrollHeight', {
      configurable: true,
      value: 60,
    });

    expect(cell.textContent).not.toContain('Expand text');
    expect(textButton(container, 'Expand text')).toBeDefined();
    expect(
      textButton(container, 'Expand text').querySelector('svg'),
    ).not.toBeNull();

    act(() => {
      cellText.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(
      container.querySelector('[data-overflow-tooltip-content]')?.textContent,
    ).toBe(longText);

    click(textButton(container, 'Expand text'));

    expect(textButton(container, 'Collapse text')).toBeDefined();
    expect(
      textButton(container, 'Collapse text').querySelector('svg'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Selected 1');
    expect(cell.querySelector('[title]')).toBeNull();
    expect(cell.querySelector('[data-overflow-tooltip]')).toBeNull();
    expect(
      container.querySelector('[data-overflow-tooltip-content]'),
    ).toBeNull();

    click(textButton(container, 'Collapse text'));
    expect(textButton(container, 'Expand text')).toBeDefined();
    const collapsedAgain = cell.querySelector<HTMLElement>(
      '[data-overflow-tooltip="cell"]',
    )!;
    expect(collapsedAgain).not.toBeNull();
    Object.defineProperty(collapsedAgain, 'clientHeight', {
      configurable: true,
      value: 20,
    });
    Object.defineProperty(collapsedAgain, 'scrollHeight', {
      configurable: true,
      value: 60,
    });
    act(() => {
      collapsedAgain.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true }),
      );
      vi.advanceTimersByTime(300);
    });
    expect(
      container.querySelector('[data-overflow-tooltip-content]')?.textContent,
    ).toBe(longText);
  });

  it('treats one-line long values as expandable text', () => {
    vi.useFakeTimers();
    const longText =
      'A single line note can still be visually long enough to need the collapsed table preview.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);
    const cell = dataCell(container, 0, 0);
    const cellText = cell.querySelector<HTMLElement>(
      '[data-overflow-tooltip="cell"]',
    )!;
    expect(cellText).not.toBeNull();
    expect(cell.querySelector('[title]')).toBeNull();

    Object.defineProperty(cellText, 'clientWidth', {
      configurable: true,
      value: 100,
    });
    Object.defineProperty(cellText, 'scrollWidth', {
      configurable: true,
      value: 280,
    });

    expect(textButton(container, 'Expand text')).toBeDefined();
    act(() => {
      cellText.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });
    expect(
      container.querySelector('[data-overflow-tooltip-content]')?.textContent,
    ).toBe(longText);

    click(textButton(container, 'Expand text'));

    expect(textButton(container, 'Collapse text')).toBeDefined();
    expect(cell.querySelector('[data-overflow-tooltip]')).toBeNull();
    expect(
      container.querySelector('[data-overflow-tooltip-content]'),
    ).toBeNull();
  });

  it('copies the full long cell value instead of the expanded preview text', () => {
    const writeText = mockClipboard();
    const longText =
      'A long cell value that should be copied in full even though the visual table shows an expand affordance for readability.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(longText);
  });

  it('flattens cell-internal newlines when copying a selection', () => {
    const writeText = mockClipboard();
    const multilineText = 'line 1\nline 2\nline 3';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{multilineText}</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith('line 1 line 2 line 3');
  });

  it('flattens cell-internal newlines when copying the visible table as text', async () => {
    const writeText = mockClipboard();
    const multilineText = 'line 1\nline 2\nline 3';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{multilineText}</td>
        </tr>
      </tbody>,
    ]);

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Note\nline 1 line 2 line 3');
  });

  it('flattens cell-internal tabs when copying a selection', () => {
    const writeText = mockClipboard();
    const tabbedText = 'data\t=CMD("calc")';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{tabbedText}</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith('data =CMD("calc")');
  });

  it('flattens cell-internal tabs when copying the visible table as text', async () => {
    const writeText = mockClipboard();
    const tabbedText = 'data\t=CMD("calc")';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{tabbedText}</td>
        </tr>
      </tbody>,
    ]);

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Note\ndata =CMD("calc")');
  });

  it('only shows the long text toolbar action for visible rows', () => {
    const longText =
      'A long visible note that should make the table show a toolbar expand text action before filtering.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Long</td>
          <td>{longText}</td>
        </tr>
        <tr>
          <td>Short</td>
          <td>ok</td>
        </tr>
      </tbody>,
    ]);

    expect(textButton(container, 'Expand text')).toBeDefined();

    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'equals',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Short',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Short|ok']);
    expect(container.textContent).not.toContain('Expand text');
  });

  it('only shows the long text toolbar action for visible columns', () => {
    const longText =
      'A hidden long note should not keep the expand text toolbar action visible.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);

    expect(textButton(container, 'Expand text')).toBeDefined();

    toggleTableColumn(container, 'Note');

    expect(rowTexts(container)).toEqual(['Alpha']);
    expect(container.textContent).not.toContain('Expand text');
  });

  it.each(['Copy', 'Table density'])(
    'opens %s without locking the page or hiding the table',
    (label) => {
      const container = renderTable();

      pointerClick(button(container, label));

      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      expect(document.body.style.pointerEvents).not.toBe('none');
      expect(document.body.hasAttribute('data-scroll-locked')).toBe(false);
      expect(
        container
          .querySelector('[data-web-shell-app-root]')
          ?.closest('[aria-hidden="true"]'),
      ).toBeNull();
    },
  );

  it('selects display density from the toolbar', () => {
    const container = renderTable();
    const shell = container.querySelector<HTMLElement>('[class*="tableShell"]');
    const columns = () => Array.from(container.querySelectorAll('col'));
    expect(shell?.className).toContain('densityStandard');
    expect(button(container, 'Table density').textContent).toContain(
      'Standard density',
    );
    expect(columns()[0]?.style.width).toBe('40px');
    expect(columns()[1]?.style.width).toContain('121px');

    selectDensity(container, 'compact');
    expect(shell?.className).toContain('densityCompact');
    expect(button(container, 'Table density').textContent).toContain(
      'Compact density',
    );
    expect(columns()[0]?.style.width).toBe('40px');
    expect(columns()[1]?.style.width).toContain('113px');
    expect(columns()[1]?.style.width).not.toContain('121px');

    selectDensity(container, 'comfortable');
    expect(shell?.className).toContain('densityComfortable');
    pointerClick(button(container, 'Table density'));
    expect(
      container
        .querySelector('[role="menuitemradio"][data-value="comfortable"]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      container
        .querySelector('[role="menuitemradio"][data-value="compact"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false');
    click(
      container.querySelector(
        '[role="menuitemradio"][data-value="comfortable"]',
      )!,
    );

    expect(button(container, 'Table density').textContent).toContain(
      'Comfortable density',
    );
    expect(columns()[0]?.style.width).toBe('40px');
    expect(columns()[1]?.style.width).toContain('129px');
  });

  it('renders compact row details with blank values and globally expandable long values', () => {
    const longText =
      'First line\nSecond line\nThird line\nFourth line for the detail panel preview.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Summary</th>
          <th>Owner</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
          <td></td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'View details for row 1'));

    expect(container.textContent).toContain('Row details');
    expect(container.textContent).toContain('(blank)');
    expect(textButton(container, 'Expand text')).toBeDefined();

    click(textButton(container, 'Expand text'));
    expect(textButton(container, 'Collapse text')).toBeDefined();
  });

  it('keeps the opened row anchored when the table scroller expands', () => {
    const container = renderTable();
    container.style.overflowY = 'auto';
    container.scrollTop = 40;
    const detailsButton = button(container, 'View details for row 3');
    const row = detailsButton.closest('tr');
    expect(row).not.toBeNull();
    const rowRect = vi
      .spyOn(row!, 'getBoundingClientRect')
      .mockReturnValueOnce({ top: 120 } as DOMRect)
      .mockReturnValueOnce({ top: 280 } as DOMRect);

    click(detailsButton);

    expect(rowRect).toHaveBeenCalledTimes(2);
    expect(container.scrollTop).toBe(200);
    expect(detailsButton.getAttribute('aria-expanded')).toBe('true');
  });

  it('falls back to window.scrollBy when no scroll ancestor exists', () => {
    const container = renderTable();
    const scrollBySpy = vi
      .spyOn(window, 'scrollBy')
      .mockImplementation(() => {});
    const detailsButton = button(container, 'View details for row 3');
    const row = detailsButton.closest('tr');
    expect(row).not.toBeNull();
    vi.spyOn(row!, 'getBoundingClientRect')
      .mockReturnValueOnce({ top: 120 } as DOMRect)
      .mockReturnValueOnce({ top: 280 } as DOMRect);

    click(detailsButton);

    expect(scrollBySpy).toHaveBeenCalledWith(0, 160);
    expect(detailsButton.getAttribute('aria-expanded')).toBe('true');
  });

  it('shows statistics for a numeric selection', () => {
    const container = renderTable();

    dragCells(dataCell(container, 0, 1), dataCell(container, 2, 1));

    expect(container.textContent).toContain('Selected 3');
    expect(container.textContent).toContain('Non-empty 3');
    expect(container.textContent).toContain('Numeric 3');
    expect(container.textContent).toContain('Sum 42');
    expect(container.textContent).toContain('Average 14');
    expect(container.textContent).toContain('Min 2');
    expect(container.textContent).toContain('Max 30');
  });

  it('clears a selection when updated rows no longer contain it', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (rows: string[]) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Value</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((value) => (
                  <tr key={value}>
                    <td>{value}</td>
                  </tr>
                ))}
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });

    render(['10', '20', '30']);
    dragCells(dataCell(container, 2, 0), dataCell(container, 2, 0));
    expect(container.textContent).toContain('Selected 1');

    render(['10']);

    expect(container.textContent).not.toContain('Selected');
    expect(container.textContent).not.toContain('Copy text');
  });

  it('clears a selection when clicking outside the table', () => {
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    expect(container.textContent).toContain('Selected 1');

    act(() => {
      document.body.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      );
    });

    expect(container.textContent).not.toContain('Selected');
    expect(container.textContent).not.toContain('Copy text');
  });

  it('uses numeric cells only for mixed-selection arithmetic', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Label</th>
          <th>Value</th>
          <th>Extra</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
          <td></td>
        </tr>
        <tr>
          <td>Beta</td>
          <td>2</td>
          <td>-4</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 2));

    expect(container.textContent).toContain('Selected 6');
    expect(container.textContent).toContain('Non-empty 5');
    expect(container.textContent).toContain('Numeric 3');
    expect(container.textContent).toContain('Sum 8');
    expect(container.textContent).toContain('Average 2.666667');
    expect(container.textContent).toContain('Min -4');
    expect(container.textContent).toContain('Max 10');
  });

  it('hides arithmetic statistics when the selection has no numbers', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
        </tr>
        <tr>
          <td></td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Selected 2');
    expect(container.textContent).toContain('Non-empty 1');
    expect(container.textContent).toContain('Numeric 0');
    expect(container.textContent).not.toContain('Sum ');
    expect(container.textContent).not.toContain('Average ');
    expect(container.textContent).not.toContain('Min ');
    expect(container.textContent).not.toContain('Max ');
  });

  it('preserves percent formatting for percent-only selections', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Ratio</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>40%</td>
        </tr>
        <tr>
          <td>60%</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Sum 100%');
    expect(container.textContent).toContain('Average 50%');
    expect(container.textContent).toContain('Min 40%');
    expect(container.textContent).toContain('Max 60%');
  });

  it('preserves a shared currency symbol for currency-only selections', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>$10</td>
        </tr>
        <tr>
          <td>$20</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Sum $30');
    expect(container.textContent).toContain('Average $15');
    expect(container.textContent).toContain('Min $10');
    expect(container.textContent).toContain('Max $20');
  });

  it('formats negative currency statistics with one leading sign', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>-$10</td>
        </tr>
        <tr>
          <td>-$20</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Sum -$30');
    expect(container.textContent).toContain('Average -$15');
    expect(container.textContent).toContain('Min -$20');
    expect(container.textContent).toContain('Max -$10');
    expect(container.textContent).not.toContain('--$');
  });

  it('omits aggregates for mixed currencies that were never converted', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>$10</td>
        </tr>
        <tr>
          <td>€20</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Numeric 2');
    expect(container.textContent).not.toContain('Sum ');
    expect(container.textContent).not.toContain('Average ');
  });

  it('normalizes negative zero in selection statistics', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>-0</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    expect(container.textContent).toContain('Sum 0');
    expect(container.textContent).toContain('Average 0');
    expect(container.textContent).toContain('Min 0');
    expect(container.textContent).toContain('Max 0');
    expect(container.textContent).not.toContain('Min -0');
    expect(container.textContent).not.toContain('Max -0');
  });

  it('localizes selection statistics', () => {
    const container = renderTable('zh-CN');

    dragCells(dataCell(container, 0, 1), dataCell(container, 2, 1));

    const statistics = container.querySelector<HTMLElement>('[role="group"]');
    expect(statistics?.getAttribute('aria-label')).toBe('数值选区统计');
    expect(statistics?.tabIndex).toBe(0);
    expect(container.textContent).toContain('已选 3');
    expect(container.textContent).toContain('非空 3');
    expect(container.textContent).toContain('数值 3');
    expect(container.textContent).toContain('求和 42');
    expect(container.textContent).toContain('平均 14');
    expect(container.textContent).toContain('最小 2');
    expect(container.textContent).toContain('最大 30');
  });

  it('keeps selected cell classes visible on a frozen column', () => {
    const container = renderWideTable();

    freezeFirstColumn(container);
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));

    expect(container.textContent).toContain('Selected 4');
    expect(dataCell(container, 0, 0).className).toContain('frozenCell');
    expect(dataCell(container, 0, 0).className).toContain('selectedCell');
    expect(dataCell(container, 0, 1).className).toContain('selectedCell');
  });

  it('copies reordered selections from the keyboard copy event', () => {
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    const scroller = container.querySelector('table')?.parentElement;
    expect(scroller).toBeDefined();
    const { event, setData } = dispatchCopy(scroller!);

    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith(
      'text/plain',
      ['10\tAlpha', '2\tBeta'].join('\n'),
    );
  });

  it('copies reordered selections after freezing the first column', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');
    freezeFirstColumn(container, 'Score');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['10\tAlpha', '2\tBeta'].join('\n'));
  });

  it('shows checkmark feedback after copying from the menu', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      button(container, 'Copy').querySelector('.lucide-check'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Copied!');
    expect(container.textContent).not.toContain('Copy');

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(container.textContent).not.toContain('✓');
    expect(container.textContent).toContain('Copy');
  });

  it('keeps copy feedback working under StrictMode effect replay', async () => {
    mockClipboard();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Team</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Alpha</td>
                </tr>
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>
        </StrictMode>,
      );
    });
    mounted.push({ root, container });

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');
  });

  it('keeps copy feedback visible for the latest click', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(container.textContent).toContain('Copied!');
    expect(container.textContent).not.toContain('Copy');

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  it('resets copy feedback when visible table data changes', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');

    click(button(container, 'Sort by Score'));

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  it('ignores stale copy feedback after visible data changes', async () => {
    const clipboard = mockClipboardDelayed();
    const container = renderTable();

    copyTableText(container);
    click(button(container, 'Sort by Score'));

    await act(async () => {
      clipboard.resolveCopy();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  it('resets copy feedback when filters change visible rows', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');

    click(button(container, 'Filter Team'));
    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(textButton(container, 'Confirm'));

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  it('does not show copied feedback when clipboard write fails', async () => {
    mockClipboardRejecting();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(warn).toHaveBeenCalled();
    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  it('shows text feedback after copying a selection', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    await act(async () => {
      textButton(container, 'Copy text').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');
    expect(container.textContent).not.toContain('Copy text');
    expect(textButton(container, 'Copied!').querySelector('svg')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(container.textContent).toContain('Copy text');
  });

  it('resets selection copy feedback when the selection changes', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    await act(async () => {
      textButton(container, 'Copy text').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');

    dragCells(dataCell(container, 1, 0), dataCell(container, 1, 0));

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy text');
  });

  it('ignores stale selection copy feedback after selection changes', async () => {
    const clipboard = mockClipboardDelayed();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    act(() => {
      textButton(container, 'Copy text').click();
    });
    dragCells(dataCell(container, 1, 0), dataCell(container, 1, 0));

    await act(async () => {
      clipboard.resolveCopy();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy text');
  });

  it('resets interactive state when table columns change', () => {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    portalRoot.dataset.webShellPortalRoot = '';
    portalRoot.dataset.webShellShadcn = '';
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    const root = createRoot(container);
    const render = (children: ReactNode) => {
      act(() => {
        root.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <I18nProvider language="en">
              <EnhancedMarkdownTable>{children}</EnhancedMarkdownTable>
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
    };

    render([
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
        </tr>
      </tbody>,
    ]);
    click(textButton(container, 'Custom columns'));
    click(customColumnCheckbox(document.body, 'Team'));
    expect(rowTexts(container)).toEqual(['10']);

    render([
      <thead key="head">
        <tr>
          <th>Name</th>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Beta</td>
          <td>20</td>
        </tr>
      </tbody>,
    ]);

    expect(rowTexts(container)).toEqual(['Beta|20']);
    mounted.push({ root, container, portalRoot });
  });

  it('clears hidden column filters and sort', () => {
    const container = renderTable();

    click(button(container, 'Sort by Team'));
    click(button(container, 'Sort by Team, ascending'));
    click(button(container, 'Filter Team'));
    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Gamma|30', 'Alpha|10']);

    toggleTableColumn(container, 'Team');

    expect(rowTexts(container)).toEqual(['10', '2', '30']);
    expect(container.textContent).toContain('3 rows');
  });

  it('selection copy skips hidden columns between selected cells', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    toggleTableColumn(container, 'Region');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['Alpha\t10', 'Beta\t2'].join('\n'));
  });

  it('copies selected cells from the focused keyboard copy event', () => {
    const container = renderTable();
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);
    outsideButton.focus();

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    const scroller = container.querySelector('table')?.parentElement;
    expect(scroller).toBeDefined();
    expect(document.activeElement).toBe(scroller);
    const { event, setData } = dispatchCopy(document.activeElement!);

    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith(
      'text/plain',
      ['Alpha\t10', 'Beta\t2'].join('\n'),
    );
    outsideButton.remove();
  });

  it('keeps native text selection copy behavior', () => {
    const container = renderTable();
    const selection = document.getSelection();
    const range = document.createRange();
    range.selectNodeContents(dataCell(container, 0, 0));
    act(() => {
      selection?.removeAllRanges();
      selection?.addRange(range);
    });

    const scroller = container.querySelector<HTMLElement>('div[tabindex="0"]');
    expect(scroller).not.toBeNull();
    const { event, setData } = dispatchCopy(scroller!);

    expect(event.defaultPrevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
  });

  it('keeps cross-boundary native text selection copy behavior', () => {
    const container = renderTable();
    const outside = document.createElement('span');
    outside.textContent = 'outside';
    document.body.appendChild(outside);
    const selection = document.getSelection();
    const range = document.createRange();
    const startNode = dataCell(container, 0, 0).firstChild;
    const endNode = outside.firstChild;
    expect(startNode).not.toBeNull();
    expect(endNode).not.toBeNull();
    range.setStart(startNode!, 0);
    range.setEnd(endNode!, outside.textContent.length);
    act(() => {
      selection?.removeAllRanges();
      selection?.addRange(range);
    });

    const scroller = container.querySelector<HTMLElement>('div[tabindex="0"]');
    expect(scroller).not.toBeNull();
    const { event, setData } = dispatchCopy(scroller!);

    expect(event.defaultPrevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
    outside.remove();
  });

  it('prevents native text selection when selecting cells with the mouse', () => {
    const container = renderTable();
    const event = new MouseEvent('mousedown', {
      bubbles: true,
      button: 0,
      cancelable: true,
    });

    act(() => {
      dataCell(container, 0, 0).dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
  });

  it('stops extending a selection after window blur', () => {
    const writeText = mockClipboard();
    const container = renderTable();
    const from = dataCell(container, 0, 0);
    const to = dataCell(container, 1, 1);

    act(() => {
      from.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      window.dispatchEvent(new Event('blur'));
      to.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, relatedTarget: from }),
      );
    });
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith('Alpha');
  });

  it('selects cells with touch drag', () => {
    vi.useFakeTimers();
    const writeText = mockClipboard();
    const container = renderTable();
    const from = dataCell(container, 0, 0);
    const to = dataCell(container, 1, 1);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => to),
    });

    act(() => {
      from.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 1, clientY: 1 }]),
      );
      vi.advanceTimersByTime(300);
      from.dispatchEvent(touchEvent('touchmove', [{ clientX: 2, clientY: 2 }]));
      from.dispatchEvent(touchEvent('touchend', []));
    });
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['Alpha\t10', 'Beta\t2'].join('\n'));
  });

  it('ignores collapsed row details during touch selection', () => {
    vi.useFakeTimers();
    const writeText = mockClipboard();
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
        </tr>
        <tr>
          <td>
            This detail text is long enough to show a collapsed row value with a
            tooltip.
          </td>
        </tr>
      </tbody>,
    ]);
    click(button(container, 'View details for row 2'));
    const detail = container.querySelector(
      '[data-overflow-tooltip="detail-value"]',
    );
    expect(detail).not.toBeNull();
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => detail),
    });

    const from = dataCell(container, 0, 0);
    act(() => {
      from.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 1, clientY: 1 }]),
      );
      vi.advanceTimersByTime(300);
      from.dispatchEvent(touchEvent('touchmove', [{ clientX: 2, clientY: 2 }]));
      from.dispatchEvent(touchEvent('touchend', []));
    });
    click(textButton(container, 'Copy text'));
    expect(writeText).toHaveBeenCalledWith('Alpha');
  });

  it('resets filter menu draft state when switching columns', async () => {
    const container = renderWideTable();

    click(button(container, 'Filter Team'));
    const teamSearch = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-option-search-0"]',
    );
    expect(teamSearch).not.toBeNull();
    inputValue(teamSearch!, 'Al');

    click(button(container, 'Filter Score'));
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    const scoreSearch = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-option-search-2"]',
    );
    expect(scoreSearch?.value).toBe('');
  });

  it('lets an outside header action close the filter and run immediately', async () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const scoreSort = button(container, 'Sort by Score');
    act(() => {
      scoreSort.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    act(() => {
      scoreSort.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      scoreSort.dispatchEvent(
        new MouseEvent('mouseup', { bubbles: true, button: 0 }),
      );
      scoreSort.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });

    expect(container.textContent).not.toContain('Custom filter');
    expect(rowTexts(container)).toEqual(['Beta|2', 'Alpha|10', 'Gamma|30']);
  });

  it('closes the filter menu when clicking outside it', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');
    act(() => {
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });

    expect(container.textContent).not.toContain('Custom filter');
  });

  it('returns focus to the filter trigger when Escape closes the menu', async () => {
    const container = renderTable();
    const filterButton = button(container, 'Filter Team');

    click(filterButton);
    expect(container.textContent).toContain('Custom filter');
    expect(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-option-search-0"]',
      ),
    ).toBe(document.activeElement);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    expect(container.textContent).not.toContain('Custom filter');
    expect(document.activeElement).toBe(filterButton);
  });

  it('keeps focus within the filter popover', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    const menu = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(menu).not.toBeNull();
    const focusableElements = Array.from(
      menu!.querySelectorAll<HTMLElement>('button, input, select'),
    ).filter((element) => !element.hasAttribute('disabled'));
    expect(focusableElements.length).toBeGreaterThan(1);
    focusableElements[0]!.focus();

    act(() => {
      focusableElements[0]!.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Tab',
          shiftKey: true,
        }),
      );
    });

    expect(document.activeElement).toBe(
      focusableElements[focusableElements.length - 1],
    );
  });

  it('does not trap Tab when focus is outside the filter popover', () => {
    const container = renderTable();
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);

    click(button(container, 'Filter Team'));
    act(() => outsideButton.focus());
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Tab',
    });
    act(() => {
      document.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(outsideButton);
    outsideButton.remove();
  });

  it('closes the filter menu on scroll', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');
    const filterMenu = container.querySelector<HTMLElement>(
      '[data-markdown-table-filter-owner]',
    );
    act(() => {
      filterMenu!.dispatchEvent(new Event('scroll'));
    });
    expect(container.textContent).toContain('Custom filter');

    const toolbar = container.querySelector(
      '[data-selection-copy-table] > [data-selection-copy-ignore]',
    );
    act(() => {
      toolbar!.dispatchEvent(new Event('scroll'));
    });
    expect(container.textContent).toContain('Custom filter');

    const unrelatedPopover = document.createElement('div');
    unrelatedPopover.dataset.markdownTableFilterOwner = 'unrelated';
    document.body.appendChild(unrelatedPopover);
    act(() => {
      unrelatedPopover.dispatchEvent(new Event('scroll'));
    });
    unrelatedPopover.remove();

    expect(container.textContent).not.toContain('Custom filter');
  });

  it('keeps sorting and column visibility out of the filter menu', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));

    expect(container.textContent).not.toContain('Hide column');
    expect(container.textContent).not.toContain('Sort ascending');
    expect(container.textContent).not.toContain('Sort descending');
  });

  it('controls row-detail fields independently from table columns', () => {
    const container = renderTable();

    const detailsButton = button(container, 'View details for row 2');
    click(detailsButton);
    const detailsId = detailsButton.getAttribute('aria-controls');
    expect(detailsId).toBeTruthy();
    const details = container.ownerDocument.getElementById(detailsId!);
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain('Team');
    expect(details?.textContent).toContain('Beta');
    expect(details?.textContent).toContain('Score');
    expect(details?.textContent).toContain('2');

    toggleDetailColumn(container, 'Team');
    expect(details?.textContent).not.toContain('Team');
    expect(details?.textContent).not.toContain('Beta');
    expect(details?.textContent).toContain('Score');
    expect(details?.textContent).toContain('2');
    expect(container.querySelector('thead')?.textContent).toContain('Team');
  });

  it('closes row details when the row is filtered out', () => {
    const container = renderTable();

    click(button(container, 'View details for row 2'));
    click(button(container, 'Filter Team'));
    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Alpha|10', 'Gamma|30']);
    expect(container.textContent).not.toContain('Row details');
    expect(container.textContent).not.toContain('Beta');
  });

  it('falls back for oversized tables', () => {
    const rows = Array.from({ length: 501 }, (_, index) => (
      <tr key={index}>
        <td>{index}</td>
      </tr>
    ));
    const container = renderTableContent(
      [
        <thead key="head">
          <tr>
            <th>Value</th>
          </tr>
        </thead>,
        <tbody key="body">{rows}</tbody>,
      ],
      'en',
      <table>
        <tbody>
          <tr>
            <td>plain fallback</td>
          </tr>
        </tbody>
      </table>,
    );

    expect(container.textContent).toContain('plain fallback');
    expect(container.textContent).not.toContain('Copy');
  });

  it('falls back when a table has no parsed columns', () => {
    const container = renderTableContent(
      <tbody>
        <tr />
      </tbody>,
      'en',
      <table>
        <tbody>
          <tr>
            <td>plain fallback</td>
          </tr>
        </tbody>
      </table>,
    );

    expect(container.textContent).toContain('plain fallback');
    expect(container.textContent).not.toContain('Copy');
  });

  it('shows a distinct message for empty tables', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
    ]);

    expect(container.textContent).toContain('This table has no data.');
    expect(container.textContent).not.toContain('No rows match the filters.');
  });

  it('keeps footer rows visible', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Item</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
        </tr>
      </tbody>,
      <tfoot key="foot">
        <tr>
          <td>Total</td>
        </tr>
      </tfoot>,
    ]);

    expect(rowTexts(container)).toEqual(['Alpha', 'Total']);
  });

  it('parses direct table row children', () => {
    const container = renderTableContent([
      <tr key="head">
        <th>Team</th>
        <th>Score</th>
      </tr>,
      <tr key="alpha">
        <td>Alpha</td>
        <td>10</td>
      </tr>,
    ]);

    expect(container.textContent).toContain('Copy');
    expect(rowTexts(container)).toEqual(['Alpha|10']);
  });

  it('localizes the new controls', () => {
    const longText =
      '这是一段足够长的中文备注，用来触发表格里的长文本折叠和统一展开控制，并验证本地化文案在工具栏和行详情中都能正确显示，避免后续回归。';
    const container = renderTableContent(
      [
        <thead key="head">
          <tr>
            <th>Team</th>
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>Alpha</td>
            <td>{longText}</td>
          </tr>
          <tr>
            <td>Beta</td>
            <td></td>
          </tr>
        </tbody>,
      ],
      'zh-CN',
    );

    expect(container.textContent).toContain('复制');
    expect(container.textContent).toContain('标准密度');
    expect(container.textContent).toContain('展开文本');
    expect(container.textContent).toContain('详情');

    click(textButton(container, '展开文本'));
    expect(container.textContent).toContain('收起文本');
    click(button(container, '查看第 2 行详情'));
    expect(container.textContent).toContain('(空白)');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('冻结首列');
    click(button(container, '筛选 Team'));
    expect(container.textContent).not.toContain('隐藏列');
    expect(container.textContent).not.toContain('升序排序');
  });

  describe('overflow tooltip', () => {
    function setHorizontalOverflow(el: HTMLElement, overflowing: boolean) {
      Object.defineProperty(el, 'clientWidth', {
        configurable: true,
        value: 120,
      });
      Object.defineProperty(el, 'scrollWidth', {
        configurable: true,
        value: overflowing ? 240 : 121,
      });
    }

    function setVerticalOverflow(el: HTMLElement, overflowing: boolean) {
      Object.defineProperty(el, 'clientHeight', {
        configurable: true,
        value: 20,
      });
      Object.defineProperty(el, 'scrollHeight', {
        configurable: true,
        value: overflowing ? 64 : 21,
      });
    }

    function hoverTarget(el: HTMLElement, advanceMs = 300) {
      act(() => {
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        if (advanceMs > 0) vi.advanceTimersByTime(advanceMs);
      });
    }

    function leaveTarget(
      el: HTMLElement,
      relatedTarget: EventTarget | null = null,
    ) {
      act(() => {
        el.dispatchEvent(
          new MouseEvent('mouseout', { bubbles: true, relatedTarget }),
        );
      });
    }

    function renderOverflowingCell() {
      const container = renderTableContent([
        <thead key="head">
          <tr>
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>
              Zulu is long enough to wrap beyond the visible text area of a
              collapsed table cell.
            </td>
          </tr>
          <tr>
            <td>Alpha</td>
          </tr>
        </tbody>,
      ]);
      const cell = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="cell"]',
      )!;
      setVerticalOverflow(cell, true);
      return { container, cell };
    }

    it('waits for a sustained hover and closes on ordinary pointer leave', () => {
      vi.useFakeTimers();
      const { container, cell } = renderOverflowingCell();
      const tooltip = () =>
        container.querySelector('[data-overflow-tooltip-content]');

      hoverTarget(cell, 299);
      expect(tooltip()).toBeNull();
      leaveTarget(cell);
      act(() => vi.advanceTimersByTime(1));
      expect(tooltip()).toBeNull();

      hoverTarget(cell);
      expect(tooltip()).not.toBeNull();
      leaveTarget(cell);
      act(() => vi.advanceTimersByTime(150));
      expect(tooltip()).toBeNull();
    });

    it('closes the tooltip when sorting without moving the pointer', () => {
      vi.useFakeTimers();
      const { container, cell } = renderOverflowingCell();
      const tooltip = () =>
        container.querySelector('[data-overflow-tooltip-content]');

      hoverTarget(cell);
      expect(tooltip()).not.toBeNull();
      click(button(container, 'Sort by Note'));
      expect(dataCell(container, 0, 0).textContent).toBe('Alpha');
      expect(tooltip()).toBeNull();

      hoverTarget(cell);
      expect(tooltip()).not.toBeNull();
      click(button(container, 'Sort by Note, ascending'));
      expect(dataCell(container, 1, 0).textContent).toBe('Alpha');
      expect(tooltip()).toBeNull();
    });

    it.each(['pointercancel', 'blur', 'visibilitychange'])(
      'closes after %s interrupts a tooltip press',
      (eventType) => {
        vi.useFakeTimers();
        const { container, cell } = renderOverflowingCell();
        hoverTarget(cell);
        const body = container.querySelector<HTMLElement>(
          '[data-overflow-tooltip-content]',
        )!;
        leaveTarget(cell, body);
        act(() => {
          body.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
          body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
          if (eventType === 'visibilitychange') {
            Object.defineProperty(document, 'hidden', {
              configurable: true,
              value: true,
            });
            document.dispatchEvent(new Event(eventType));
          } else {
            window.dispatchEvent(new Event(eventType));
          }
          vi.advanceTimersByTime(150);
        });
        expect(
          container.querySelector('[data-overflow-tooltip-content]'),
        ).toBeNull();
      },
    );

    it('names an empty column header without requiring hover', () => {
      const container = renderTableContent([
        <thead key="head">
          <tr>
            <th />
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>Alpha</td>
            <td>First note</td>
          </tr>
        </tbody>,
      ]);
      expect(
        container.querySelector('th[aria-sort]')?.getAttribute('aria-label'),
      ).toBe('Column 1');
    });

    it('renders zero tooltip DOM nodes or native titles while idle', () => {
      const longText =
        'This is a long note that exceeds sixty characters so the cell collapses cleanly.';
      const container = renderTableContent([
        <thead key="head">
          <tr>
            <th>VeryLongHeaderColumnName</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>{longText}</td>
          </tr>
        </tbody>,
      ]);

      expect(
        container.querySelector('[data-overflow-tooltip-anchor]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();
      expect(container.querySelector('table [title]')).toBeNull();

      click(button(container, 'View details for row 1'));
      expect(container.querySelector('table [title]')).toBeNull();
      expect(
        container.querySelector('[data-overflow-tooltip-anchor]'),
      ).toBeNull();
    });

    it('does not open a tooltip when targets are not overflowing', () => {
      vi.useFakeTimers();
      const longText =
        'This is a long note that exceeds sixty characters so the cell collapses cleanly.';
      const container = renderTableContent([
        <thead key="head">
          <tr>
            <th>ColumnName</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>{longText}</td>
          </tr>
        </tbody>,
      ]);

      const headerText = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="header"]',
      )!;
      setHorizontalOverflow(headerText, false);
      hoverTarget(headerText);
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();

      const cellText = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="cell"]',
      )!;
      setVerticalOverflow(cellText, false);
      hoverTarget(cellText);
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();

      click(button(container, 'View details for row 1'));
      const detailLabel = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="detail-label"]',
      )!;
      const detailValue = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="detail-value"]',
      )!;
      setHorizontalOverflow(detailLabel, false);
      setVerticalOverflow(detailValue, false);
      hoverTarget(detailLabel);
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();
      hoverTarget(detailValue);
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();
    });

    it('shows rich tooltips for the hovered column and sorted row', () => {
      vi.useFakeTimers();
      const longText =
        'This operational rule has more than sixty characters and contains inline code so rich formatting renders.';
      const container = renderTableContent([
        <thead key="head">
          <tr>
            <th>Team</th>
            <th>
              VeryLongHeaderWith<code>CodeTag</code>
            </th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>Zulu</td>
            <td>
              <code>rule_expr</code> {longText}
            </td>
          </tr>
          <tr>
            <td>Alpha</td>
            <td>Short note</td>
          </tr>
        </tbody>,
      ]);
      click(button(container, 'Sort by Team'));
      expect(
        container.querySelector('[data-row-index="0"][data-column-index="0"]')
          ?.textContent,
      ).toBe('Alpha');

      const headerText = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="header"][data-column-index="1"]',
      )!;
      setHorizontalOverflow(headerText, true);
      hoverTarget(headerText);
      const headerTooltip = container.querySelector(
        '[data-overflow-tooltip-content]',
      );
      expect(headerTooltip?.textContent).toBe('VeryLongHeaderWithCodeTag');
      expect(headerTooltip?.querySelector('code')?.textContent).toBe('CodeTag');

      const cellText = container.querySelector<HTMLElement>(
        '[data-row-index="1"][data-column-index="1"] [data-overflow-tooltip="cell"]',
      )!;
      setVerticalOverflow(cellText, true);
      hoverTarget(cellText, 0);
      const cellTooltip = container.querySelector(
        '[data-overflow-tooltip-content]',
      );
      expect(cellTooltip?.textContent).toBe(`rule_expr ${longText}`);
      expect(cellTooltip?.querySelector('code')?.textContent).toBe('rule_expr');

      click(button(container, 'View details for row 2'));
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();

      const detailLabel = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="detail-label"][data-column-index="1"]',
      )!;
      setHorizontalOverflow(detailLabel, true);
      hoverTarget(detailLabel);
      expect(
        container.querySelector('[data-overflow-tooltip-content]')?.textContent,
      ).toBe('VeryLongHeaderWithCodeTag');

      const detailValue = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="detail-value"][data-column-index="1"]',
      )!;
      setVerticalOverflow(detailValue, true);
      hoverTarget(detailValue, 0);
      const detailValueTooltip = container.querySelector(
        '[data-overflow-tooltip-content]',
      );
      expect(detailValueTooltip?.querySelector('code')?.textContent).toBe(
        'rule_expr',
      );
      expect(detailValueTooltip?.textContent).toContain(longText);
    });

    it('stays open when moving into the tooltip to select text and closes on leave', () => {
      vi.useFakeTimers();
      const longText =
        'Hovering into this tooltip lets the user scroll and select text without closing prematurely.';
      const container = renderTableContent([
        <thead key="head">
          <tr>
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>{longText}</td>
          </tr>
          <tr>
            <td>
              This second note also wraps beyond the collapsed cell and can
              display its own Tooltip.
            </td>
          </tr>
        </tbody>,
      ]);

      const cells = container.querySelectorAll<HTMLElement>(
        '[data-overflow-tooltip="cell"]',
      );
      const cellText = cells[0]!;
      const otherCell = cells[1]!;
      setVerticalOverflow(cellText, true);
      setVerticalOverflow(otherCell, true);
      hoverTarget(cellText);

      const body = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip-content]',
      )!;
      expect(body).not.toBeNull();
      const tooltipWrapper = body.parentElement!;

      leaveTarget(cellText);
      act(() => {
        vi.advanceTimersByTime(60);
        tooltipWrapper.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true }),
        );
        vi.advanceTimersByTime(300);
      });
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).not.toBeNull();

      // Releasing the mouse inside and then moving away preserves the selection.
      act(() => {
        tooltipWrapper.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
        );
      });
      hoverTarget(otherCell, 0);
      expect(
        container.querySelector('[data-overflow-tooltip-content]')?.textContent,
      ).toBe(longText);
      const textNode = body.firstChild!;
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 12);
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);

      act(() => {
        body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
        tooltipWrapper.dispatchEvent(
          new MouseEvent('pointerout', { bubbles: true }),
        );
        vi.advanceTimersByTime(300);
      });
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).not.toBeNull();

      // Clearing selection closes without the pointer re-entering the tooltip.
      act(() => {
        document.getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(160);
      });
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();
    });

    it('keeps the shadow portal tooltip open while a composed selection is active', () => {
      vi.useFakeTimers();
      const longText =
        'Shadow portal tooltips render in the shadow root and remain hoverable across the anchor gap.';
      const container = renderTableContent(
        [
          <thead key="head">
            <tr>
              <th>Note</th>
            </tr>
          </thead>,
          <tbody key="body">
            <tr>
              <td>{longText}</td>
            </tr>
          </tbody>,
        ],
        'en',
        undefined,
        { shadowPortal: true },
      );

      const portal = shadowPortalRoot(container);
      const cellText = container.querySelector<HTMLElement>(
        '[data-overflow-tooltip="cell"]',
      )!;
      setVerticalOverflow(cellText, true);
      hoverTarget(cellText);

      const body = portal.querySelector<HTMLElement>(
        '[data-overflow-tooltip-content]',
      )!;
      expect(body).not.toBeNull();
      expect(body.textContent).toBe(longText);

      leaveTarget(cellText);
      act(() => {
        vi.advanceTimersByTime(60);
        body.parentElement!.dispatchEvent(
          new MouseEvent('pointerover', { bubbles: true }),
        );
        vi.advanceTimersByTime(300);
      });
      expect(
        portal.querySelector('[data-overflow-tooltip-content]'),
      ).not.toBeNull();

      const textNode = body.firstChild!;
      const composedRange = {
        startContainer: textNode,
        startOffset: 0,
        endContainer: textNode,
        endOffset: 6,
      };
      const getComposedRanges = vi.fn(() => [composedRange]);
      vi.spyOn(document, 'getSelection').mockReturnValue({
        isCollapsed: true,
        rangeCount: 1,
        getComposedRanges,
      } as unknown as Selection);

      act(() => {
        body.parentElement!.dispatchEvent(
          new MouseEvent('pointerout', { bubbles: true }),
        );
        vi.advanceTimersByTime(160);
      });
      expect(
        portal.querySelector('[data-overflow-tooltip-content]'),
      ).not.toBeNull();
      expect(getComposedRanges).toHaveBeenCalledWith({
        shadowRoots: [portal.getRootNode()],
      });

      getComposedRanges.mockReturnValue([]);
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(160);
      });
      expect(
        portal.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();
    });

    it('closes the tooltip when scrolling the table or starting cell drag selection', () => {
      vi.useFakeTimers();
      const longText =
        'This cell content is long enough to collapse and demonstrate dismissal on scroll and selection.';
      const container = renderTableContent([
        <thead key="head">
          <tr>
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>{longText}</td>
          </tr>
        </tbody>,
      ]);

      const cell = dataCell(container, 0, 0);
      const cellText = cell.querySelector<HTMLElement>(
        '[data-overflow-tooltip="cell"]',
      )!;
      setVerticalOverflow(cellText, true);

      hoverTarget(cellText);
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).not.toBeNull();

      const scroller = cell.closest('table')!.parentElement!;
      act(() => {
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();

      hoverTarget(cellText);
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).not.toBeNull();

      act(() => {
        cell.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, button: 0 }),
        );
      });
      expect(
        container.querySelector('[data-overflow-tooltip-content]'),
      ).toBeNull();
    });
  });
});

describe('rendered table selection semantics', () => {
  it('preserves renderer-padded empty cells in copied rows', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Name</th>
          <th>Value</th>
          <th>Extra</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td></td>
          <td>42</td>
        </tr>
        <tr>
          <td>Beta</td>
        </tr>
      </tbody>,
    ]);
    const range = document.createRange();
    range.selectNodeContents(container);
    expect(getSelectedReplyContent(container, range)).toEqual({
      text: 'Name\tValue\tExtra\nAlpha\t\t42\nBeta\t\t',
      markdown:
        '| Name | Value | Extra |\n| --- | --- | --- |\n| Alpha |  | 42 |\n| Beta |  |  |',
    });
  });
  it('marks the real table interaction surface and omits toolbar/action chrome', () => {
    const container = renderTable();
    const range = document.createRange();
    range.selectNodeContents(container);
    expect(
      container.querySelector('[data-selection-copy-table] table'),
    ).not.toBeNull();
    expect(getSelectedReplyContent(container, range)).toEqual({
      text: 'Team\tScore\nAlpha\t10\nBeta\t2\nGamma\t30',
      markdown:
        '| Team | Score |\n| --- | --- |\n| Alpha | 10 |\n| Beta | 2 |\n| Gamma | 30 |',
    });
    expect(
      container
        .querySelector('thead th')
        ?.hasAttribute('data-selection-copy-ignore'),
    ).toBe(true);
    expect(
      container
        .querySelector('tbody td')
        ?.hasAttribute('data-selection-copy-ignore'),
    ).toBe(true);
  });
  it('omits an actual empty-table status from both copy projections', () => {
    const container = renderTableContent(
      <thead>
        <tr>
          <th>Name</th>
        </tr>
      </thead>,
    );
    expect(container.textContent).toContain('This table has no data.');
    const before = document.createElement('p');
    before.textContent = 'Before';
    container.prepend(before);
    const after = document.createElement('p');
    after.textContent = 'After';
    container.append(after);
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.text).toBe('Before\nName\nAfter');
    expect(value.markdown).toBe('Before\n\n| Name |\n| --- |\n\nAfter');
  });
  it('omits expanded row details while keeping the visible table once', () => {
    const container = renderTable();
    click(button(container, 'View details for row 1'));
    expect(container.textContent).toContain('Row details');
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.text).toBe('Team\tScore\nAlpha\t10\nBeta\t2\nGamma\t30');
    expect(value.markdown).not.toContain('Row details');
    expect(value.markdown.match(/Alpha/g)).toHaveLength(1);
  });
});
