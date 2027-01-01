/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import {
  extractSelectionQuoteContext,
  getSelectedReplyContent,
  getSelectedReplyText,
} from '../../utils/selectionClipboard';
import { TableBody } from './TableRowWindow';
import { revealTableMatch } from '../../utils/table-copy-spacers';
import { MarkdownSourceContext } from '../table-selection/TableSelectionAction';
import {
  captureSelectionContext,
  findMarkdownAnnotationRange,
} from '../artifacts/markdown-annotations';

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
    act(() =>
      root.render(
        <>
          <p>Before</p>
          <table>
            <TableBody
              rows={rows}
              columns={[2, 1]}
              dragAnchor={0}
              scroller={host}
              detailIndex={-1}
              revealRef={null}
              onRangeChange={() => {}}
            >
              {(row, i) => (
                <tr data-row={i}>
                  <td data-selection-copy-ignore />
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
      'Beforeitem238link238',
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
    const pivot = host.querySelector('[data-row="60"] strong')!.firstChild!;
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
    expect(
      revealTableMatch(host, {
        snippet: 'Item   98',
        matchStart: 0,
        matchEnd: 9,
      }),
    ).toBe(true);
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
    expect(button.isConnected).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
