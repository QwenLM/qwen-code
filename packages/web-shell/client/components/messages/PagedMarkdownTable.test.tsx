/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebShellCustomizationProvider } from '../../customization';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { Markdown } from './Markdown';
import { AssistantMessage } from './AssistantMessage';
import { getSelectedReplyContent } from '../../utils/selectionClipboard';
import { indexLargeTable, pagedTableText } from './PagedMarkdownTable';
import katex from 'katex';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const text =
  '| A | B |\r\n| :- | -: |\r\n' +
  Array.from(
    { length: 501 },
    (_, i) => `| **${i + 1}** | [link](https://example.org) |`,
  ).join('\r\n');

function typePage(value: string) {
  const input = host.querySelector('input')!;
  input.focus();
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  return input;
}

it('copies all rendered rows from any page but keeps explicit selections local', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <AssistantMessage content={text} showFooterActions />
        </I18nProvider>,
      ),
    );
    const expected = [
      'A\tB',
      ...Array.from({ length: 501 }, (_, i) => `${i + 1}\tlink`),
    ].join('\n');
    for (const page of [1, 3, 6]) {
      const input = typePage(String(page));
      act(() => input.blur());
      const cell = host.querySelector('td strong')!;
      const range = document.createRange();
      range.selectNodeContents(cell);
      const first = String((page - 1) * 100 + 1);
      expect(cell.textContent).toBe(first);
      expect(getSelectedReplyContent(host, range)?.text.trim()).toBe(first);
      range.selectNodeContents(host.querySelector('[data-assistant-body]')!);
      const selected = getSelectedReplyContent(host, range)?.text;
      expect(selected).toMatch(/^A\tB\n/);
      expect(selected).not.toContain('501 rows');
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>(
            'button[aria-label="Copy content"]',
          )!
          .click(),
      );
      expect(writeText).toHaveBeenLastCalledWith(expected);
      writeText.mockClear();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the same first page across streamed appends and settlement, with GFM alignment and links', () => {
  function draw(content: string, isStreaming: boolean) {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <Markdown
            content={content}
            source="assistant"
            tableMode="advanced"
            isStreaming={isStreaming}
          />
        </I18nProvider>,
      ),
    );
  }
  draw(text, true);
  const table = host.querySelector('table');
  expect(table?.dataset.streamingTable).toBe('true');
  const input = typePage('4');
  const appended = text + '\r\n| 502 | end |';
  vi.useFakeTimers();
  try {
    draw(text + '\r', true);
    act(() => vi.advanceTimersByTime(100));
    expect(document.activeElement).toBe(input);
    draw(appended, true);
    act(() => vi.advanceTimersByTime(100));
    expect(host.textContent).toContain('502 rows');
    expect(input.value).toBe('4');
    expect(document.activeElement).toBe(input);
  } finally {
    vi.useRealTimers();
  }
  draw(appended, false);
  expect(input.value).toBe('4');
  expect(host.querySelector('table')).toBe(table);
  expect(table?.dataset.streamingTable).toBeUndefined();
  expect(host.querySelectorAll('tbody tr')).toHaveLength(100);
  expect(host.querySelector('td strong')?.textContent).toBe('1');
  expect(host.querySelector('td a')?.getAttribute('href')).toBe(
    'https://example.org',
  );
  expect(host.querySelector('td:last-child')?.getAttribute('style')).toContain(
    'right',
  );
  const [prev, next] = host.querySelectorAll('button');
  expect(document.activeElement).toBe(input);
  act(() => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  expect(document.activeElement).toBe(input);
  expect(host.querySelector('td strong')?.textContent).toBe('301');
  typePage('1');
  act(() => input.blur());
  act(() => next.click());
  expect(host.querySelector('td strong')?.textContent).toBe('101');
  act(() => prev.click());
  expect(host.querySelector('td strong')?.textContent).toBe('1');
});

it('retains trailing blank lines without bypassing the streaming character guard', () => {
  const content = text.replace('**1**', 'a'.repeat(32001)) + '\r\n\r\n';
  act(() =>
    root.render(
      <I18nProvider language="en">
        <Markdown source="assistant" content={content} isStreaming />
      </I18nProvider>,
    ),
  );
  expect(host.querySelector('[data-table-page]')).not.toBeNull();
  expect(
    host.querySelector('[data-markdown-streaming-plain-text="true"]'),
  ).not.toBeNull();
  expect(host.querySelector('pre')?.textContent).toContain('**100**');
  expect(host.textContent).not.toContain('**101**');
});

it('keeps document and customized rendering whole', () => {
  const content = '|a|\n|-|\n' + '|b|\n'.repeat(501);
  const transformMarkdown = vi.fn((s: string) => s);
  act(() =>
    root.render(
      <>
        <Markdown content={content} />
        <TranscriptRenderModeProvider value="document">
          <Markdown content={content} source="assistant" />
        </TranscriptRenderModeProvider>
        <WebShellCustomizationProvider
          value={{ markdown: { transformMarkdown } }}
        >
          <Markdown source="assistant" content={content} />
        </WebShellCustomizationProvider>
      </>,
    ),
  );
  expect(transformMarkdown).toHaveBeenCalled();
  expect(host.querySelectorAll('tbody tr')).toHaveLength(1503);
});

function renderAssistant(content: string, isStreaming = false) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <Markdown
          source="assistant"
          tableMode="advanced"
          content={content}
          isStreaming={isStreaming}
        />
      </I18nProvider>,
    ),
  );
}

it('keeps 50 columns enhanced but falls back at 51', () => {
  for (const width of [50, 51]) {
    const row = '|a'.repeat(width) + '|\n';
    renderAssistant(row + row.replaceAll('a', '-') + row);
    if (width === 51) expect(host.querySelectorAll('td')).toHaveLength(51);
    expect(host.querySelectorAll('th[aria-sort]')).toHaveLength(
      width === 50 ? 50 : 0,
    );
  }
});

it('leaves HTML export and readonly panes whole', () => {
  const content = '|A|\n|-|\n' + '|b|\n'.repeat(501);
  vi.stubGlobal('__QWEN_HTML_EXPORT__', true);
  try {
    renderAssistant(content);
    expect(host.querySelector('[data-table-page]')).toBeNull();
    expect(host.querySelectorAll('tbody tr')).toHaveLength(501);
  } finally {
    vi.unstubAllGlobals();
  }
  act(() =>
    root.render(
      <TranscriptRenderModeProvider value="readonly">
        <Markdown content={content} source="assistant" />
      </TranscriptRenderModeProvider>,
    ),
  );
  expect(host.querySelector('[data-table-page]')).toBeNull();
  expect(host.querySelectorAll('tbody tr')).toHaveLength(501);
});

it('keeps full Markdown exact and normalizes only TSV fields', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const source =
    '\r\n  |A|B|\r\n|-|-|\r\n|=1+1|a\tb|\r\n|**@value**|a&#10;b&#13;c&#9;d|\r\n' +
    '|ok|1|\r\n'.repeat(499);
  try {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <AssistantMessage content={source} showFooterActions />
        </I18nProvider>,
      ),
    );
    expect(host.querySelectorAll('tbody tr')).toHaveLength(100);
    const input = typePage('6');
    act(() => input.blur());
    await act(async () =>
      Array.from(host.querySelectorAll('button'))
        .find((b) => b.textContent === 'Copy Markdown')!
        .click(),
    );
    expect(writeText).toHaveBeenLastCalledWith(source);
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('button[aria-label="Copy content"]')!
        .click(),
    );
    expect(writeText).toHaveBeenLastCalledWith(
      "A\tB\n'=1+1\ta b\n'@value\ta b c d" + '\nok\t1'.repeat(499),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it('copies identifiers literally and parses emphasis and links after CJK punctuation', () => {
  renderAssistant(
    '|A|B|\n|-|-|\n' +
      '|item_0|a_b_c|\n'.repeat(499) +
      '|_emphasis_|__bold__|\n' +
      '|https://example.org（[名字](https://docs.example)）|end|',
  );
  expect(pagedTableText(host)).toBe(
    'A\tB\n' +
      'item_0\ta_b_c\n'.repeat(499) +
      'emphasis\tbold\n' +
      'https://example.org（名字）\tend',
  );
});

it('shares lazy text with reveal and invalidates it on source changes', () => {
  const source = '|A|\n|-|\n' + '|ok|\n'.repeat(500) + '|$x^2$|';
  renderAssistant(source);
  const render = vi.spyOn(katex, 'render');
  try {
    expect(pagedTableText(host)?.endsWith('x^2')).toBe(true);
    host.querySelector('input')!.dispatchEvent(
      new CustomEvent('qwen:reveal-table-match', {
        detail: { snippet: 'missing', matchStart: 0, matchEnd: 7 },
      }),
    );
    expect(pagedTableText(host)?.endsWith('x^2')).toBe(true);
    expect(render).toHaveBeenCalledTimes(1);
    renderAssistant(source.replace('x^2', 'y^3'));
    expect(pagedTableText(host)?.endsWith('y^3')).toBe(true);
    expect(render).toHaveBeenCalledTimes(2);
  } finally {
    render.mockRestore();
  }
});

it('validates page input and clamps after shrink', () => {
  const source = '|A|\n|-|\n' + '|row|\n'.repeat(501);
  renderAssistant(source + '|last|\n'.repeat(100));
  const [prev, next] = host.querySelectorAll('button');
  expect(prev.disabled).toBe(true);
  for (const value of ['0', '-1', '2.5', '99', '2e0', '0x2', '']) {
    const input = typePage(value);
    act(() => input.blur());
    expect(input.value).toBe('1');
  }
  const input = typePage('7');
  act(() => input.blur());
  expect(next.disabled).toBe(true);
  renderAssistant(source);
  expect(input.value).toBe('6');
  expect(host.querySelectorAll('tbody tr')).toHaveLength(1);
});

it('announces navigation, not streamed counts, and discards pending drafts', () => {
  renderAssistant(text, true);
  expect(
    host.querySelector('[aria-live="polite"]')?.textContent ?? '',
  ).not.toContain('501');
  renderAssistant(text);
  const [prev, next] = host.querySelectorAll('button');
  const input = typePage('5');
  act(() => next.click());
  expect(input.value).toBe('2');
  expect(host.querySelector('[aria-live="polite"]')?.textContent).toContain(
    'Page 2 of 6',
  );
  typePage('4');
  act(() => prev.click());
  expect(input.value).toBe('1');
  act(() => {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
    );
  });
  expect(host.querySelector('td strong')?.textContent).toBe('101');
});

it('distinguishes streaming, cell budget and ambiguous syntax', () => {
  const row = '|x'.repeat(10) + '|\n';
  const header = row + row.replaceAll('x', '-');
  expect(
    indexLargeTable(header + row.repeat(100), true, false),
  ).toBeUndefined();
  expect(indexLargeTable(header + row.repeat(149), true, false)?.size).toBe(
    100,
  );
  expect(
    indexLargeTable(header + row.repeat(500), false, false),
  ).toBeUndefined();
  expect(indexLargeTable('\n' + text, false, true)?.offsets).toHaveLength(501);
  expect(indexLargeTable('    ' + text, false, true)).toBeUndefined();
  expect(indexLargeTable(text + '\n|a\\|b|', false, true)).toBeUndefined();
  expect(indexLargeTable(text + '\n|a|b|extra', false, true)).toBeUndefined();
  expect(
    indexLargeTable(text.replace('| A | B |', '| A |'), false, true),
  ).toBeUndefined();
  expect(
    indexLargeTable(
      '|A|\n|-|\n' + '|$\\alpha$ C:\\tmp|\n'.repeat(501),
      false,
      true,
    )?.size,
  ).toBe(100);
});

it('preserves the enhanced envelope and bounds wider basic pages', () => {
  const line = '|a'.repeat(50) + '|\n';
  const source = line + line.replaceAll('a', '-') + line.repeat(500);
  expect(indexLargeTable(source, false, true)).toBeUndefined();
  expect(indexLargeTable(source, false, false)?.size).toBe(20);
  expect(indexLargeTable(source + line, false, true)?.size).toBe(20);
  expect(indexLargeTable(source + '|a', true, false)?.offsets).toHaveLength(
    501,
  );
  expect(indexLargeTable(source + '|a', false, false)).toBeUndefined();
});

it.each(['\n\nmore', '\n|a|', '\n|a|b|c|', '\n|a\\|b|c|', '\n```'])(
  'does not page ambiguous input: %s',
  (suffix) => {
    expect(indexLargeTable(text + suffix, false, true)).toBeUndefined();
  },
);
