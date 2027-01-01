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
import { indexLargeTable } from './PagedMarkdownTable';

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
