// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import DelimitedTablePreview from './DelimitedTablePreview';
import SpreadsheetPreview from './SpreadsheetPreview';
import type { ExcelPreviewResult } from './excel-preview-types';

const { writeClipboardText, worker } = vi.hoisted(() => ({
  writeClipboardText: vi.fn<(text: string) => Promise<void>>(),
  worker: {
    onmessage: (_event: { data: ExcelPreviewResult }) => {},
    postMessage: vi.fn(),
    terminate: vi.fn(),
  },
}));

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText,
  warnClipboardWriteFailure: vi.fn(),
}));
vi.mock('./excel-preview.worker?worker&inline', () => ({
  default: vi.fn(() => worker),
}));

let root: Root;
let container: HTMLDivElement;

function openTable(content: string, path = 'data.csv') {
  act(() => {
    root.render(
      <I18nProvider language="zh-CN">
        <DelimitedTablePreview workspacePath={path} previewContent={content} />
      </I18nProvider>,
    );
  });
}

function button(label: string) {
  return [...container.querySelectorAll('button')].find(
    (b) => b.textContent === label,
  )!;
}

function filter(value: string) {
  const input = container.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('spreadsheet preview scope', () => {
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    writeClipboardText.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('counts preview records, filters within them and copies only the matches plus the header', async () => {
    const row = (id: string) => `${id}${',x'.repeat(99)}`;
    const header = row('OrderKey');
    const match = row('inside');
    openTable(
      [
        header,
        match,
        ...Array<string>(998).fill(row('other')),
        row('outside'),
      ].join('\n'),
    );
    expect(container.textContent).toContain('预览 999 行 · 100 列');
    expect(container.textContent).not.toContain('共 999 行');
    expect(container.textContent).toContain('部分行未显示');
    expect(container.textContent).toContain(
      `${(100_000).toLocaleString()} 个单元格`,
    );
    expect(container.textContent).toContain('表头不计入行数');
    expect(container.querySelector('input')?.getAttribute('aria-label')).toBe(
      '筛选预览数据…',
    );
    filter('outside');
    expect(container.textContent).toContain('预览内匹配 0 / 999 行 · 100 列');
    expect(container.textContent).toContain('预览范围内没有匹配的行。');
    filter('inside');
    expect(container.textContent).toContain('预览内匹配 1 / 999 行');
    await act(async () => button('复制预览结果').click());
    expect(writeClipboardText).toHaveBeenCalledWith(
      `${header}\n${match}`.replaceAll(',', '\t'),
    );
    expect(container.textContent).toContain('已复制预览结果');
    filter('OrderKey');
    expect(container.textContent).toContain('预览内匹配 0 / 999 行');
    act(() => button('首行作表头').click());
    expect(container.textContent).toContain('预览内匹配 1 / 1000 行');
    expect(container.textContent).toContain('首行作为数据');
    expect(container.textContent).not.toContain('表头不计入行数');
  });

  it('does not imply dropped rows when only columns were clipped', async () => {
    const row = `a${'\tb'.repeat(499)}`;
    const match = `hit${'\tb'.repeat(499)}`;
    openTable(`${row}\n${row}\n${match}\textra`, 'data.tsv');
    expect(container.textContent).toContain('预览 2 行 · 500 列');
    expect(container.textContent).toContain('部分列未显示');
    expect(container.textContent).not.toContain('部分行未显示');
    expect(container.textContent).toContain('预览上限为 500 列');
    filter('extra');
    expect(container.textContent).toContain('预览内匹配 0 / 2 行 · 500 列');
    filter('hit');
    await act(async () => button('复制预览结果').click());
    expect(writeClipboardText).toHaveBeenCalledWith(`${row}\n${match}`);
  });

  it('uses retained dimensions when a later wide record exceeds both column and cell limits', () => {
    openTable(`${'a,b\n'.repeat(200)}a${',b'.repeat(500)}`);
    expect(container.textContent).toContain('预览 199 行 · 2 列');
    expect(container.textContent).toContain('预览上限为 500 列');
  });

  it('distinguishes an exact row limit from a preview missing one record', () => {
    const exact = 'a\n'.repeat(50_000);
    openTable(exact);
    expect(container.textContent).toContain('共 49999 行');
    expect(container.querySelector('[role="status"]')).toBeNull();
    openTable(`${exact}last`);
    expect(container.textContent).toContain('预览 49999 行 · 1 列');
    expect(container.textContent).toContain(`${(50_000).toLocaleString()} 行`);
  });

  it('reports the current sheet rectangle, not a formula range or a stale tab', async () => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL() {
          return 'blob:sheet';
        }
        static override revokeObjectURL() {}
      },
    );
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <SpreadsheetPreview
            data={new NodeBlob(['xlsx']) as unknown as Blob}
            workspacePath="budget.xlsx"
          />
        </I18nProvider>,
      );
    });
    act(() =>
      worker.onmessage({
        data: { type: 'loaded', workbook: { sheetNames: ['Long', 'Short'] } },
      }),
    );
    const sheet = {
      name: 'Long',
      columns: 51,
      rows: Array.from({ length: 1960 }, () => Array<null>(51).fill(null)),
      merges: [],
      truncated: true,
    };
    act(() => worker.onmessage({ data: { type: 'sheet', index: 0, sheet } }));
    const status = container.querySelector('[role="status"]')!;
    expect(status.textContent).toContain('A1:AY1960');
    expect(status.textContent).toContain('Formulas are not recalculated');
    expect(status.textContent).toContain(`${(100_000).toLocaleString()} cells`);
    act(() => button('Short').focus());
    expect(container.textContent).not.toContain('A1:AY1960');
    act(() =>
      worker.onmessage({
        data: {
          type: 'sheet',
          index: 1,
          sheet: {
            ...sheet,
            name: 'Short',
            rows: [[null]],
            columns: 1,
            truncated: false,
          },
        },
      }),
    );
    expect(container.querySelector('[role="status"]')).toBeNull();
  });
});
