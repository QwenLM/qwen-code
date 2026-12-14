// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import SpreadsheetPreview from './SpreadsheetPreview';
import type {
  ExcelPreviewResult,
  ExcelPreviewSheet,
} from './excel-preview-types';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { workers, mockWriteClipboardText } = vi.hoisted(() => ({
  workers: [] as Array<{
    onmessage?: (event: { data: ExcelPreviewResult }) => void;
    onerror?: () => void;
    terminate: ReturnType<typeof vi.fn>;
    postMessage: ReturnType<typeof vi.fn>;
  }>,
  mockWriteClipboardText: vi.fn<(text: string) => Promise<void>>(),
}));

vi.mock('./excel-preview.worker?worker&inline', () => ({
  default: class {
    terminate = vi.fn();
    postMessage = vi.fn();
    constructor() {
      workers.push(this);
    }
  },
}));

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: mockWriteClipboardText,
  warnClipboardWriteFailure: vi.fn(),
}));

let root: Root;
let container: HTMLDivElement;

async function renderWithSheet(
  sheet: ExcelPreviewSheet,
  language: WebShellLanguage = 'en',
) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <SpreadsheetPreview
          data={new NodeBlob(['xlsx']) as unknown as Blob}
          workspacePath="metrics.xlsx"
        />
      </I18nProvider>,
    );
  });
  const worker = workers.at(-1)!;
  act(() => {
    worker.onmessage?.({
      data: { type: 'loaded', workbook: { sheetNames: [sheet.name] } },
    });
  });
  act(() => {
    worker.onmessage?.({
      data: { type: 'sheet', index: 0, sheet },
    });
  });
}

describe('SpreadsheetPreview UX upgrades', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function (this: HTMLElement) {
        return this.tagName === 'TR' ? 29 : 600;
      },
    );
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    workers.length = 0;
    mockWriteClipboardText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:excel-ux'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('uses semantic theme classes for unstyled cells while preserving paired explicit colors and contrast guards', async () => {
    await renderWithSheet({
      name: 'Theme',
      columns: 4,
      truncated: false,
      merges: [],
      rows: [
        [
          {
            text: 'Styled Header',
            style: {
              fontWeight: 'bold',
              color: '#FFFFFF',
              backgroundColor: '#1E3A5F',
            },
          },
          {
            text: 'Unstyled Cell',
            style: {},
          },
          {
            text: 'Explicit Font Only',
            style: { color: '#000000' },
          },
          {
            text: 'Unpaired Fill Only',
            style: { fontWeight: 'bold', backgroundColor: '#000000' },
          },
        ],
      ],
    });

    const cells = [
      ...container.querySelectorAll<HTMLTableCellElement>(
        'tbody tr[data-index] td',
      ),
    ];
    expect(cells).toHaveLength(5); // 4 data + 1 filler

    // 1. Both explicit color + fill preserved.
    expect(cells[0]!.style.color).toBe('rgb(255, 255, 255)');
    expect(cells[0]!.style.backgroundColor).toBe('rgb(30, 58, 95)');

    // 2. Unstyled cell has NO hardcoded black/white inline styles and uses semantic classes.
    expect(cells[1]!.style.color).toBe('');
    expect(cells[1]!.style.backgroundColor).toBe('');
    expect(cells[1]!.className).toContain('bg-card');
    expect(cells[1]!.className).toContain('text-foreground');

    // 3. Explicit font color without fill pairs with white canvas to guarantee dark-mode contrast.
    expect(cells[2]!.style.color).toBe('rgb(0, 0, 0)');
    expect(cells[2]!.style.backgroundColor).toBe('rgb(255, 255, 255)');

    // 4. Unpaired background fill without foreground falls back to theme while keeping bold.
    expect(cells[3]!.style.fontWeight).toBe('bold');
    expect(cells[3]!.style.color).toBe('');
    expect(cells[3]!.style.backgroundColor).toBe('');
  });

  it('applies explicit Excel column widths, adaptive widths for unset columns, and drag/double-click resize', async () => {
    await renderWithSheet({
      name: 'Widths',
      columns: 4,
      columnWidths: [8, undefined, undefined, undefined],
      truncated: false,
      merges: [],
      rows: [
        [
          { text: '1', style: {} },
          { text: 'OK', style: {} },
          {
            text: 'Comprehensive quarterly analysis covering regional throughput improvements',
            style: {},
          },
          { text: 'Tail', style: {} },
        ],
      ],
    });

    const cols = [...container.querySelectorAll<HTMLElement>('colgroup col')];
    expect(cols).toHaveLength(6); // gutter + 4 data + filler
    // Col 0: explicit width 8 -> 8*8 + 12 = 76px
    expect(cols[1]!.style.width).toBe('76px');
    // Col 1 (narrow content 'OK') < Col 2 (long narrative content)
    const narrowPx = Number.parseInt(cols[2]!.style.width, 10);
    const widePx = Number.parseInt(cols[3]!.style.width, 10);
    expect(narrowPx).toBeGreaterThanOrEqual(72);
    expect(narrowPx).toBeLessThan(120);
    expect(widePx).toBeGreaterThan(250);
    // All data cols have explicit widths (resize works on every column).
    expect(cols[4]!.style.width).not.toBe('');
    // Trailing filler col absorbs min-w-full slack so gutter stays exact.
    expect(cols[5]!.style.width).toBe('');

    // Drag resize on column B separator updates its width.
    const handleB = container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize column B"]',
    )!;
    act(() => {
      handleB.dispatchEvent(
        new MouseEvent('pointerdown', { clientX: 100, bubbles: true }),
      );
      window.dispatchEvent(
        new MouseEvent('pointermove', { clientX: 180, bubbles: true }),
      );
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });
    expect(Number.parseInt(cols[2]!.style.width, 10)).toBe(narrowPx + 80);

    // Double-click auto-fit on column B fits its content width cleanly.
    act(() => {
      handleB.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(Number.parseInt(cols[2]!.style.width, 10)).toBeLessThan(
      narrowPx + 80,
    );
  });

  it('ignores foreign pointerId moves and releases during a column resize drag (R1-7)', async () => {
    const pointerEvent = (
      type: string,
      { clientX = 0, pointerId }: { clientX?: number; pointerId: number },
    ) => {
      const event = new MouseEvent(type, { clientX, bubbles: true });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      return event;
    };

    await renderWithSheet({
      name: 'MultiPointer',
      columns: 3,
      columnWidths: [10, 12, 14],
      truncated: false,
      merges: [],
      rows: [
        [
          { text: 'A', style: {} },
          { text: 'B', style: {} },
          { text: 'C', style: {} },
        ],
      ],
    });

    const cols = [...container.querySelectorAll<HTMLElement>('colgroup col')];
    const startWidth = Number.parseInt(cols[2]!.style.width, 10);
    const handleB = container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize column B"]',
    )!;

    act(() => {
      handleB.dispatchEvent(
        pointerEvent('pointerdown', { clientX: 100, pointerId: 1 }),
      );
      // A second pointer moving or lifting must neither resize column B nor end pointer 1's drag.
      window.dispatchEvent(
        pointerEvent('pointermove', { clientX: 300, pointerId: 2 }),
      );
      window.dispatchEvent(
        pointerEvent('pointerup', { clientX: 300, pointerId: 2 }),
      );
    });
    expect(Number.parseInt(cols[2]!.style.width, 10)).toBe(startWidth);

    // The initiating pointer still resizes and ends the drag cleanly.
    act(() => {
      window.dispatchEvent(
        pointerEvent('pointermove', { clientX: 160, pointerId: 1 }),
      );
    });
    expect(Number.parseInt(cols[2]!.style.width, 10)).toBe(startWidth + 60);

    act(() => {
      window.dispatchEvent(
        pointerEvent('pointerup', { clientX: 160, pointerId: 1 }),
      );
      window.dispatchEvent(
        pointerEvent('pointermove', { clientX: 260, pointerId: 1 }),
      );
    });
    expect(Number.parseInt(cols[2]!.style.width, 10)).toBe(startWidth + 60);
  });

  it('displays selected formula, computed value, merged range, copy actions and detail dialog', async () => {
    await renderWithSheet({
      name: 'Formulas',
      columns: 3,
      truncated: false,
      merges: [{ top: 1, left: 0, bottom: 1, right: 1 }],
      rows: [
        [
          {
            text: '$294,500',
            formula: 'SUM(D2:D6)',
            uncalculated: false,
            style: {},
          },
          {
            text: '',
            formula: 'PENDING_CALC()',
            uncalculated: true,
            style: {},
          },
          { text: 'Plain text', style: {} },
        ],
        [
          { text: 'Merged summary note', style: {} },
          null,
          { text: '', style: {} },
        ],
      ],
    });

    const inspector = container.querySelector(
      '[data-web-shell-spreadsheet-inspector]',
    )!;
    expect(inspector.textContent).toContain(
      'Select a cell to inspect its value or formula',
    );

    // Click calculated formula cell A1.
    const formulaCell = container.querySelectorAll<HTMLTableCellElement>(
      'tbody tr[data-index] td',
    )[0]!;
    act(() => formulaCell.click());
    expect(formulaCell.getAttribute('data-selected')).toBe('true');
    expect(
      inspector.querySelector('[data-web-shell-cell-address]')?.textContent,
    ).toBe('A1');
    expect(
      inspector.querySelector('[data-web-shell-cell-formula]')?.textContent,
    ).toBe('=SUM(D2:D6)');
    expect(
      inspector.querySelector('[data-web-shell-cell-value]')?.textContent,
    ).toBe('$294,500');

    // Copy value & Copy formula buttons write the exact strings.
    await act(async () =>
      inspector
        .querySelector<HTMLButtonElement>('button[aria-label="Copy value"]')!
        .click(),
    );
    expect(mockWriteClipboardText).toHaveBeenLastCalledWith('$294,500');

    await act(async () =>
      inspector
        .querySelector<HTMLButtonElement>('button[aria-label="Copy formula"]')!
        .click(),
    );
    expect(mockWriteClipboardText).toHaveBeenLastCalledWith('=SUM(D2:D6)');

    // Expand dialog shows both formula and value.
    act(() =>
      inspector
        .querySelector<HTMLButtonElement>('button[aria-label="Expand cell"]')!
        .click(),
    );
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Cell A1');
    expect(dialog?.textContent).toContain('=SUM(D2:D6)');
    expect(dialog?.textContent).toContain('$294,500');

    // Click uncalculated formula cell B1: shows Not calculated and hides Copy value.
    const uncalcCell = container.querySelectorAll<HTMLTableCellElement>(
      'tbody tr[data-index] td',
    )[1]!;
    act(() => uncalcCell.click());
    expect(
      inspector.querySelector('[data-web-shell-cell-value]')?.textContent,
    ).toBe('Not calculated');
    expect(
      inspector.querySelector('button[aria-label="Copy value"]'),
    ).toBeNull();
    expect(
      inspector.querySelector('button[aria-label="Copy formula"]'),
    ).not.toBeNull();

    // Click merged cell A2:B2: displays full merged coordinate range.
    const mergedCell = [
      ...container.querySelectorAll<HTMLTableCellElement>(
        'tbody tr[data-index] td',
      ),
    ].find((td) => td.textContent === 'Merged summary note')!;
    act(() => mergedCell.click());
    expect(
      inspector.querySelector('[data-web-shell-cell-address]')?.textContent,
    ).toBe('A2:B2');
  });

  it('renders localized zh-CN formula bar labels', async () => {
    await renderWithSheet(
      {
        name: '报表',
        columns: 1,
        truncated: false,
        merges: [],
        rows: [
          [
            {
              text: '100',
              formula: 'SUM(B1:B2)',
              uncalculated: false,
              style: {},
            },
          ],
        ],
      },
      'zh-CN',
    );
    const inspector = container.querySelector(
      '[data-web-shell-spreadsheet-inspector]',
    )!;
    expect(inspector.textContent).toContain('点击单元格查看完整内容或公式');
    act(() =>
      container
        .querySelector<HTMLTableCellElement>('tbody tr[data-index] td')!
        .click(),
    );
    expect(inspector.textContent).toContain('复制值');
    expect(inspector.textContent).toContain('复制公式');
  });
});
