/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import {
  extractSelectionQuoteContext,
  getSelectedReplyContent,
  getSelectedReplyText,
} from '../../utils/selectionClipboard';
import { TableBody } from './TableRowWindow';
import { revealTableMatch } from '../../utils/table-copy-spacers';
import {
  MarkdownSourceContext,
  TableComposerProvider,
} from '../table-selection/TableSelectionAction';
import {
  captureSelectionContext,
  findMarkdownAnnotationRange,
} from '../artifacts/markdown-annotations';

function mountWindow({ portal = false, firstHeight = 44, long = false } = {}) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      if (this.dataset.tableRowIndex === '0') return firstHeight;
      return this.tagName === 'TBODY' ? 44 : 220;
    },
  );
  const host = document.createElement('div');
  host.setAttribute(
    portal ? 'data-web-shell-portal-root' : 'data-web-shell-root',
    '',
  );
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    document.getSelection()?.removeAllRanges();
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const lines = Array.from({ length: 120 }, (_, i) => `Item${i}`);
  if (long) {
    lines[60] = 'long '.repeat(20);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(20);
  }
  act(() =>
    root.render(
      <I18nProvider language="en">
        <TableComposerProvider
          value={{
            scope: 'session',
            editor: { current: null },
            enabled: true,
            isCurrent: () => true,
          }}
        >
          <EnhancedMarkdownTable>
            <thead>
              <tr>
                <th>Name</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line) => (
                <tr key={line}>
                  <td>{line}</td>
                </tr>
              ))}
            </tbody>
          </EnhancedMarkdownTable>
        </TableComposerProvider>
      </I18nProvider>,
    ),
  );
  const table = host.querySelector('table')!;
  const box = table.parentElement!;
  const scroll = (index: number) =>
    act(() => {
      box.scrollTop = index * 44;
      box.dispatchEvent(new Event('scroll'));
    });
  const range = document.createRange();
  range.selectNodeContents(table);
  const copy = (target: HTMLElement = host) => {
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const event = new Event('copy', { bubbles: true, cancelable: true });
    const setData = vi.fn();
    Object.defineProperty(event, 'clipboardData', { value: { setData } });
    act(() => {
      target.dispatchEvent(event);
    });
    return { claimed: event.defaultPrevented, setData };
  };
  return { host, table, box, scroll, range, copy, lines };
}

it('copies every row from a standalone fullscreen portal', () => {
  const { scroll, copy, lines } = mountWindow({ portal: true });
  scroll(60);
  const result = copy();
  expect(result.claimed).toBe(true);
  expect(result.setData).toHaveBeenCalledWith(
    'text/plain',
    ['Name', ...lines].join('\n'),
  );
});

it('restores the measured window when entering and leaving fullscreen', () => {
  const { host, scroll } = mountWindow({ firstHeight: 88 });
  scroll(60);
  const toggle = (label: string, index: number) => {
    const button = document.querySelector<HTMLButtonElement>(
      `button[aria-label="${label}"]`,
    )!;
    act(() => button.click());
    const box = document.querySelector<HTMLElement>('[data-row-window]')!;
    expect(box.scrollTop).toBe(index * 44);
    expect(box.querySelector(`td[data-row-index="${index}"]`)).not.toBeNull();
    expect(box.querySelector('td[data-row-index="0"]')).toBeNull();
    expect(box.style.getPropertyValue('--table-window-height')).toBe('5324px');
    return box;
  };
  const fullscreen = toggle('Fullscreen', 60);
  expect(fullscreen.closest('[role="dialog"]')).not.toBeNull();
  act(() => {
    fullscreen.scrollTop = 80 * 44;
    fullscreen.dispatchEvent(new Event('scroll'));
  });
  expect(host.contains(toggle('Exit fullscreen', 80))).toBe(true);
});

it('leaves message navigation and timeline indexes to message rows', () => {
  const { host, table } = mountWindow();
  const next = document.createElement('div');
  next.dataset.index = '2';
  next.dataset.webShellMessageRow = '';
  host.append(next);
  expect(host.querySelector('[data-index="2"]') === next).toBe(true);
  expect(host.querySelectorAll('[data-index]')).toHaveLength(1);
  expect(
    table.querySelectorAll('tbody[data-table-row-index]').length,
  ).toBeGreaterThan(2);
});

it.each(['top', 'bottom'])(
  'copies and quotes through a %s spacer endpoint',
  (side) => {
    const { host, table, range, scroll, copy, lines } = mountWindow();
    scroll(60);
    const pivot = table.querySelector(
      'td[data-row-index="60"] [data-overflow-tooltip]',
    )!.firstChild!;
    const gaps = table.querySelectorAll('tbody[data-selection-copy-ignore] td');
    if (side === 'bottom') {
      range.setStart(pivot, 2);
      range.setEnd(gaps[1]!, 0);
    } else {
      range.setStart(gaps[0]!, 0);
      range.setEnd(pivot, 2);
    }
    const expected =
      side === 'bottom'
        ? ['em60', ...lines.slice(61)]
        : [...lines.slice(0, 60), 'It'];
    expect
      .soft(copy().setData)
      .toHaveBeenCalledWith('text/plain', expected.join('\n'));
    act(() => {
      expect
        .soft(getSelectedReplyContent(host, range)?.text)
        .toBe(expected.join('\n'));
    });
    expect(extractSelectionQuoteContext(host, range)?.renderedText).toBe(
      expected.join(''),
    );
  },
);

it('does not claim editable or non-gap copies', () => {
  const { host, range, table, copy } = mountWindow();
  for (const tag of ['input', 'textarea', 'div']) {
    const target = document.createElement(tag);
    host.append(target);
    if (tag === 'div')
      Object.defineProperty(target, 'isContentEditable', { value: true });
    expect(copy(target).claimed).toBe(false);
  }
  range.selectNodeContents(table.querySelector('thead')!);
  expect(copy().claimed).toBe(false);
  const p = document.createElement('p');
  p.textContent = 'outside';
  host.append(p);
  range.selectNodeContents(p);
  expect(copy().claimed).toBe(false);
});

it('preserves measured height, both spacers and top-gap context after scrolling', () => {
  const { host, box, table, scroll, lines, range } = mountWindow({
    firstHeight: 88,
  });
  scroll(60);
  expect(box.style.getPropertyValue('--table-window-height')).toBe('5324px');
  const mounted = table.querySelectorAll<HTMLElement>(
    'tbody[data-table-row-index]',
  );
  const gaps = table.querySelectorAll<HTMLElement>(
    'tbody[data-selection-copy-ignore] td',
  );
  expect(gaps[0]!.style.height).toBe(
    `${44 * (Number(mounted[0]!.dataset.tableRowIndex) + 1)}px`,
  );
  expect(gaps[1]!.style.height).toBe(
    `${44 * (119 - Number(mounted[mounted.length - 1]!.dataset.tableRowIndex))}px`,
  );
  range.selectNodeContents(table);
  expect(extractSelectionQuoteContext(host, range)?.renderedText).toBe(
    'Name' + lines.join(''),
  );
});

it('keeps long text expansion available before the long row mounts', () => {
  const { host, table } = mountWindow({ long: true });
  expect(table.querySelector('td[data-row-index="60"]')).toBeNull();
  const toggle = host.querySelector<HTMLButtonElement>(
    '[aria-label="Expand text"]',
  )!;
  expect(toggle).not.toBeNull();
  act(() => toggle.click());
  expect(host.querySelector('[aria-label="Collapse text"]')).not.toBeNull();
});

it('mounts all transcript rows', () => {
  vi.stubEnv('MODE', 'transcript');
  const { table, box } = mountWindow();
  expect(box.hasAttribute('data-row-window')).toBe(false);
  expect(table.querySelectorAll('td[data-row-index]')).toHaveLength(120);
});

it('reveals an unmounted keyboard target after a manual scroll', () => {
  const { box, scroll, table } = mountWindow();
  scroll(90);
  expect(table.querySelector('td[data-row-index="0"]')).toBeNull();
  box.focus();
  act(() => {
    box.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
  });
  expect(box.scrollTop).toBe(0);
  act(() => {
    box.dispatchEvent(new Event('scroll'));
  });
  expect(table.querySelector('td[data-row-index="0"]')).not.toBeNull();
});

it('keeps file preview annotations anchored to the last row on reopen', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (key: number) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <MarkdownSourceContext.Provider value={{ path: 'notes.md' }}>
            <EnhancedMarkdownTable key={key}>
              <thead>
                <tr>
                  <th>Name</th>
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: 120 }, (_, i) => (
                  <tr key={i}>
                    <td>Item{i}</td>
                  </tr>
                ))}
              </tbody>
            </EnhancedMarkdownTable>
          </MarkdownSourceContext.Provider>
        </I18nProvider>,
      ),
    );
  try {
    render(1);
    const cell = host.querySelector('td[data-row-index="119"]');
    expect(cell).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(cell!);
    const note = captureSelectionContext(host, range);
    render(2);
    expect(findMarkdownAnnotationRange(host, note)?.toString()).toBe('Item119');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('copies only intersecting gaps in view order without flattening rich content', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(44);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  host.dataset.webShellRoot = '';
  host.dataset.rowWindow = 'true';
  const rows = Array.from({ length: 240 }, (_, i) => ({
    key: String(i),
    cells: ['hidden', `link${i}`, `item${i}`].map((text, j) => ({
      key: text,
      text,
      isHeader: false,
      content:
        j === 1 ? (
          <a href="https://example.org/">{text}</a>
        ) : (
          <strong>{text}</strong>
        ),
    })),
  }))
    .filter((_, i) => i % 2 === 0)
    .reverse();
  try {
    const render = (dragAnchor?: number) =>
      act(() =>
        root.render(
          <>
            <p>Before</p>
            <table>
              <TableBody
                rows={rows}
                columns={[2, 1]}
                dragAnchor={dragAnchor}
                scroller={host}
                detailIndex={-1}
                initialPosition={null}
                onExpandText={() => {}}
                onRangeChange={() => {}}
              >
                {(row, i) => (
                  <tr data-row={i}>
                    <td data-selection-copy-ignore>{row.cells[0]!.content}</td>
                    <td>{row.cells[2]!.content}</td>
                    <td>{row.cells[1]!.content}</td>
                  </tr>
                )}
              </TableBody>
            </table>
            <p>After</p>
          </>,
        ),
      );
    host.scrollTop = 60 * 44;
    render();
    expect(host.querySelector('[data-row="60"]')).not.toBeNull();
    expect(host.querySelector('[data-row="0"]')).toBeNull();
    render(119);
    expect(host.querySelector('[data-row="119"]')).not.toBeNull();
    render();
    expect(host.querySelector('[data-row="119"]')).toBeNull();
    act(() => {
      host.scrollTop = 0;
      host.dispatchEvent(new Event('scroll'));
    });
    render(0);
    const anchor = host.querySelector('[data-row="0"] strong')!;
    act(() => {
      host.scrollTop = 60 * 44;
      host.dispatchEvent(new Event('scroll'));
    });
    expect(anchor.isConnected).toBe(true);
    expect(host.querySelector('[data-row="20"]')).toBeNull();
    const range = document.createRange();
    range.selectNodeContents(host);
    const lines = rows.map((r) => `item${r.key}\tlink${r.key}`);
    const copy = () => {
      let result: ReturnType<typeof getSelectedReplyContent> = null;
      act(() => {
        result = getSelectedReplyContent(host, range);
      });
      return result as ReturnType<typeof getSelectedReplyContent>;
    };
    const whole = copy()!;
    const snippet = ['Before', ...lines, 'After'].join('').replaceAll('\t', '');
    const projected = revealTableMatch(document.body, {
      snippet,
      matchStart: 0,
      matchEnd: snippet.length,
    });
    expect(projected instanceof Range && projected.toString()).toBe(
      host.textContent,
    );
    const partial = revealTableMatch(document.body, {
      snippet,
      matchStart: 0,
      matchEnd: 30,
    });
    expect(partial instanceof Range && partial.toString()).toBe(
      'Beforehiddenitem238link238',
    );
    expect(
      extractSelectionQuoteContext(document.body, range)?.renderedText,
    ).toBe(['Before', ...lines, 'After'].join('').replaceAll('\t', ''));
    expect(whole.text).toBe(['Before', ...lines, 'After'].join('\n'));
    expect(whole.markdown).toContain(
      '**item238** | [link238](https://example.org/)',
    );
    expect(whole.markdown).toContain(
      '**item0** | [link0](https://example.org/)',
    );
    expect(whole.markdown).not.toContain('hidden');
    act(() => expect(getSelectedReplyText(host, range)).toBe(whole.text));
    const next = document.createElement('p');
    next.dataset.assistantBody = '';
    next.textContent = 'Next reply';
    host.append(next);
    range.setEndAfter(next);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const event = new Event('copy', { bubbles: true, cancelable: true });
    const setData = vi.fn();
    Object.defineProperty(event, 'clipboardData', { value: { setData } });
    act(() => {
      host.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith(
      'text/plain',
      `${whole.text}\nNext reply`,
    );
    const tableRange = document.createRange();
    tableRange.selectNodeContents(host.querySelector('table')!);
    selection.removeAllRanges();
    selection.addRange(tableRange);
    const tableCopy = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(tableCopy, 'clipboardData', { value: { setData } });
    act(() => {
      host.dispatchEvent(tableCopy);
    });
    expect(setData).toHaveBeenCalledWith(
      'text/html',
      expect.stringMatching(/^<table[\s>]/),
    );
    selection.removeAllRanges();
    next.remove();
    const pivot = host.querySelector(
      '[data-row="60"] td:not([data-selection-copy-ignore]) strong',
    )!.firstChild!;
    range.setEnd(pivot, 2);
    expect(copy()?.text).toBe(
      ['Before', ...lines.slice(0, 60), 'it'].join('\n'),
    );
    range.selectNodeContents(host);
    range.setStart(pivot, 2);
    expect(copy()?.text).toBe(
      [lines[60]!.slice(2), ...lines.slice(61), 'After'].join('\n'),
    );
    range.selectNodeContents(pivot);
    expect(copy()?.text).toBe('item118');
    expect(host.querySelectorAll('tr').length).toBeLessThan(30);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('keeps logical coordinates across windows and counts the expanded detail separately', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return this.tagName === 'TBODY' ? 44 : 220;
    },
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const render = (count: number) =>
    act(() =>
      root.render(
        <I18nProvider language="en">
          <EnhancedMarkdownTable>
            <thead>
              <tr>
                <th>Name</th>
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: count }, (_, i) => (
                <tr key={i}>
                  <td>Item {i}</td>
                </tr>
              ))}
            </tbody>
          </EnhancedMarkdownTable>
        </I18nProvider>,
      ),
    );
  try {
    render(99);
    expect(host.querySelectorAll('td[data-row-index]')).toHaveLength(99);
    render(100);
    const table = host.querySelector('table')!;
    expect(table.getAttribute('aria-rowcount')).toBe('101');
    expect(table.querySelectorAll('td[data-row-index]').length).toBeLessThan(
      30,
    );
    const box = table.parentElement!;
    Object.defineProperty(box, 'scrollHeight', { value: 4400 });
    Object.defineProperty(box, 'clientHeight', { value: 220 });
    expect(table.querySelector('thead tr')?.getAttribute('aria-rowindex')).toBe(
      '1',
    );
    expect(
      revealTableMatch(host, {
        snippet: 'Item   98',
        matchStart: 0,
        matchEnd: 9,
      }),
    ).toBe(true);
    expect(box.scrollTop).toBe(4180);
    const first = table.querySelector<HTMLButtonElement>('tbody button')!;
    first.focus();
    expect(document.activeElement).toBe(first);
    act(() => {
      box.scrollTop = 95 * 44;
      box.dispatchEvent(new Event('scroll'));
    });
    expect(document.activeElement).toBe(box);
    expect(table.querySelector('[data-row-index="0"]')).toBeNull();
    const cell = table.querySelector('td[data-row-index="98"]')!;
    expect(cell.textContent).toBe('Item 98');
    const button = cell.closest('tr')!.querySelector('button')!;
    act(() => button.click());
    expect(table.getAttribute('aria-rowcount')).toBe('102');
    expect(table.querySelector('[aria-rowindex="102"]')?.textContent).toContain(
      'Item 99',
    );
    expect(
      cell.closest('tr')!.nextElementSibling?.getAttribute('aria-rowindex'),
    ).toBe('101');
    const indexes = Array.from(
      table.querySelectorAll('tr[aria-rowindex]'),
      (row) => row.getAttribute('aria-rowindex'),
    );
    expect(new Set(indexes).size).toBe(indexes.length);
    expect(button.isConnected).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
