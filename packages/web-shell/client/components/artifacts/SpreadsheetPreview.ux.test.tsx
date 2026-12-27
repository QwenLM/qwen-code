// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import SpreadsheetPreview from './SpreadsheetPreview';
import { TableComposerProvider } from '../table-selection/TableSelectionAction';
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

const scopeData = new NodeBlob(['xlsx']) as unknown as Blob;
const scopeEditor = {
  addTags: vi.fn(),
  getText: () => '',
  isShellMode: () => false,
  focus: vi.fn(),
};

async function renderWithSheetScope(scope: string) {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <TableComposerProvider
          value={{
            scope,
            editor: { current: scopeEditor },
            enabled: true,
            isCurrent: () => true,
          }}
        >
          <SpreadsheetPreview data={scopeData} workspacePath="metrics.xlsx" />
        </TableComposerProvider>
      </I18nProvider>,
    );
  });
}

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
    vi.useRealTimers();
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

  it('adds the merged master and sheet version but never the formula, adjacent cells or an uncalculated value', async () => {
    const editor = {
      addTags: vi.fn(),
      getText: () => '',
      isShellMode: () => false,
      focus: vi.fn(),
    };
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <TableComposerProvider
            value={{
              scope: 's',
              editor: { current: editor },
              enabled: true,
              isCurrent: () => true,
            }}
          >
            <SpreadsheetPreview
              data={new NodeBlob(['xlsx']) as unknown as Blob}
              workspacePath="sales.xlsx"
              artifactVersion="rev"
            />
          </TableComposerProvider>
        </I18nProvider>,
      ),
    );
    const worker = workers.at(-1)!;
    act(() =>
      worker.onmessage?.({
        data: { type: 'loaded', workbook: { sheetNames: ['Figures'] } },
      }),
    );
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'sheet',
          index: 0,
          sheet: {
            name: 'Figures',
            columns: 3,
            truncated: true,
            merges: [{ top: 0, left: 0, bottom: 0, right: 1 }],
            rows: [
              [
                { text: '42', formula: 'SECRET()', style: {} },
                null,
                {
                  text: 'unknown',
                  formula: 'PENDING()',
                  uncalculated: true,
                  style: {},
                },
              ],
            ],
          },
        },
      }),
    );
    const first = container.querySelector<HTMLTableCellElement>(
      'tbody tr[data-index] td',
    )!;
    act(() => first.click());
    const add = () =>
      act(() =>
        [...container.querySelectorAll('button')]
          .find((button) => button.textContent === 'Add to chat')!
          .click(),
      );
    add();
    const tag = editor.addTags.mock.lastCall![0][0];
    expect(tag.value).toContain('Figures · A1:B1');
    expect(tag.serialized).toContain('"values":["42"]');
    expect(tag.serialized).toContain('"previewTruncated":true');
    expect(tag.serialized).toContain('"version":"rev"');
    expect(tag.serialized).not.toMatch(/SECRET|PENDING|unknown/);
    act(() => {
      first.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    add();
    const next = editor.addTags.mock.lastCall![0][0];
    expect(next.value).toContain('C1');
    expect(next.serialized).toContain('"uncalculated":true');
    expect(next.serialized).not.toMatch(/SECRET|PENDING|unknown|42/);
  });

  it('moves downward out of a small merge instead of staying on its master', async () => {
    await renderWithSheet({
      name: 'Figures',
      columns: 3,
      truncated: false,
      merges: [{ top: 0, left: 0, bottom: 1, right: 1 }],
      rows: [
        [{ text: 'Total', style: {} }, null, null],
        [null, null, null],
        [{ text: 'Below', style: {} }, { text: 'Right', style: {} }, null],
      ],
    });
    const from = container.querySelector<HTMLTableCellElement>(
      'tr[data-index="0"] td[data-col="0"]',
    )!;
    const below = container.querySelector<HTMLTableCellElement>(
      'tr[data-index="2"] td[data-col="0"]',
    )!;
    act(() => {
      from.focus();
      from.click();
      from.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(below);
    expect(below.dataset.selected).toBe('true');
    expect(
      container.querySelector('[data-web-shell-spreadsheet-inspector]')
        ?.textContent,
    ).toContain('A3');
  });

  it('leaves a merge taller than the virtual window, mounts the destination, and references it', async () => {
    const editor = {
      addTags: vi.fn(),
      getText: () => '',
      isShellMode: () => false,
      focus: vi.fn(),
    };
    const rows = Array.from({ length: 500 }, (_, index) => [
      index === 0
        ? { text: 'Merged', style: {} }
        : index < 100
          ? null
          : { text: `row ${index + 1}`, style: {} },
      { text: `B${index + 1}`, style: {} },
    ]);
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <TableComposerProvider
            value={{
              scope: 's',
              editor: { current: editor },
              enabled: true,
              isCurrent: () => true,
            }}
          >
            <SpreadsheetPreview
              data={new NodeBlob(['xlsx']) as unknown as Blob}
              workspacePath="metrics.xlsx"
            />
          </TableComposerProvider>
        </I18nProvider>,
      );
    });
    const worker = workers.at(-1)!;
    act(() =>
      worker.onmessage?.({
        data: { type: 'loaded', workbook: { sheetNames: ['Tall'] } },
      }),
    );
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'sheet',
          index: 0,
          sheet: {
            name: 'Tall',
            columns: 2,
            truncated: false,
            merges: [{ top: 0, left: 0, bottom: 99, right: 0 }],
            rows,
          },
        },
      }),
    );
    const scroller = container.querySelector<HTMLDivElement>(
      '[data-web-shell-excel-scroll]',
    )!;
    Object.defineProperty(scroller, 'clientHeight', {
      configurable: true,
      value: 600,
    });
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      value: 29 * 501,
    });
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: ({ top }: { top: number }) => {
        Object.defineProperty(scroller, 'scrollTop', {
          configurable: true,
          writable: true,
          value: top,
        });
        scroller.dispatchEvent(new Event('scroll'));
      },
    });
    const first = container.querySelector<HTMLTableCellElement>(
      'tr[data-index="0"] td[data-col="0"]',
    )!;
    expect(first.rowSpan).toBeLessThan(100);
    act(() => {
      first.focus();
      first.click();
    });
    const down = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      first.dispatchEvent(down);
      await Promise.resolve();
    });
    expect(down.defaultPrevented).toBe(true);
    const destination = container.querySelector<HTMLTableCellElement>(
      'tr[data-index="100"] td[data-col="0"]',
    );
    expect(destination).not.toBeNull();
    expect(document.activeElement).toBe(destination);
    expect(destination!.dataset.selected).toBe('true');
    const inspector = container.querySelector(
      '[data-web-shell-spreadsheet-inspector]',
    )!;
    expect(inspector.textContent).toContain('A101');
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-table-add]')!.click(),
    );
    const tag = editor.addTags.mock.lastCall![0][0];
    expect(tag.value).toContain('A101');
    expect(tag.serialized).toContain('"row":101');
    expect(tag.serialized).toContain('row 101');
    act(() => {
      destination!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowUp',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const selected = container.querySelector<HTMLTableCellElement>(
      'td[data-selected="true"]',
    );
    expect(selected?.textContent).toBe('Merged');
    expect(document.activeElement).toBe(selected);
    expect(inspector.textContent).toContain('A1:A100');
  });

  it('drops the selected cell when the composer scope changes', async () => {
    await renderWithSheetScope('one');
    const worker = workers.at(-1)!;
    act(() =>
      worker.onmessage?.({
        data: { type: 'loaded', workbook: { sheetNames: ['Figures'] } },
      }),
    );
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'sheet',
          index: 0,
          sheet: {
            name: 'Figures',
            columns: 2,
            truncated: false,
            merges: [],
            rows: [
              [
                { text: '42', style: {} },
                { text: 'other', style: {} },
              ],
            ],
          },
        },
      }),
    );
    const cell = container.querySelector<HTMLTableCellElement>(
      'tbody tr[data-index] td',
    )!;
    act(() => cell.click());
    expect(cell.dataset.selected).toBe('true');
    expect(container.querySelector('[data-table-add]')).not.toBeNull();

    await renderWithSheetScope('two');
    expect(container.querySelector('[data-selected="true"]')).toBeNull();
    expect(container.querySelector('[data-table-add]')).toBeNull();
    await renderWithSheetScope('one');
    expect(container.querySelector('[data-selected="true"]')).toBeNull();
    expect(container.querySelector('[data-table-add]')).toBeNull();
  });

  it('drops a queued keyboard focus when the composer scope changes', async () => {
    await renderWithSheetScope('one');
    const worker = workers.at(-1)!;
    act(() =>
      worker.onmessage?.({
        data: { type: 'loaded', workbook: { sheetNames: ['Tall'] } },
      }),
    );
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'sheet',
          index: 0,
          sheet: {
            name: 'Tall',
            columns: 2,
            truncated: false,
            merges: [{ top: 0, left: 0, bottom: 99, right: 0 }],
            rows: Array.from({ length: 200 }, (_, index) => [
              index === 0
                ? { text: 'Merged', style: {} }
                : index < 100
                  ? null
                  : { text: `row ${index + 1}`, style: {} },
              { text: `B${index + 1}`, style: {} },
            ]),
          },
        },
      }),
    );
    const scroller = container.querySelector<HTMLDivElement>(
      '[data-web-shell-excel-scroll]',
    )!;
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: undefined,
    });
    const first = container.querySelector<HTMLTableCellElement>(
      'tr[data-index="0"] td[data-col="0"]',
    )!;
    act(() => {
      first.focus();
      first.click();
    });
    const down = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      first.dispatchEvent(down);
      await Promise.resolve();
    });
    expect(down.defaultPrevented).toBe(true);
    expect(container.querySelector('tr[data-index="100"]')).toBeNull();

    await renderWithSheetScope('two');
    act(() => {
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        writable: true,
        value: 29 * 100,
      });
      scroller.dispatchEvent(new Event('scroll'));
    });
    const destination = container.querySelector<HTMLTableCellElement>(
      'tr[data-index="100"] td[data-col="0"]',
    );
    expect(destination).not.toBeNull();
    expect(document.activeElement).not.toBe(destination);
  });

  it.each([
    [0, 2, 'ArrowLeft'],
    [1, 2, 'ArrowLeft'],
    [2, 1, 'ArrowUp'],
    [2, 0, 'ArrowUp'],
  ] as const)(
    'moves from (%i, %i) into a covered cell with %s',
    async (row, col, key) => {
      await renderWithSheet({
        name: 'Figures',
        columns: 3,
        truncated: false,
        merges: [{ top: 0, left: 0, bottom: 1, right: 1 }],
        rows: [
          [{ text: 'Total', style: {} }, null, null],
          [null, null, null],
          [null, null, null],
        ],
      });
      const cell = (r: number, c: number) =>
        container.querySelector<HTMLTableCellElement>(
          `tr[data-index="${r}"] td[data-col="${c}"]`,
        )!;
      const from = cell(row, col);
      act(() => {
        from.focus();
        from.click();
      });
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        from.dispatchEvent(event);
      });
      expect(document.activeElement).toBe(cell(0, 0));
      expect(event.defaultPrevented).toBe(true);
      expect(cell(0, 0).dataset.selected).toBe('true');
      expect(
        container.querySelector('[data-web-shell-spreadsheet-inspector]')
          ?.textContent,
      ).toContain('A1:B2');
    },
  );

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

  it('prevents an earlier slow Copy value promise from overwriting a later Copy formula confirmation', async () => {
    let resolveValueCopy!: () => void;
    mockWriteClipboardText
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveValueCopy = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);

    await renderWithSheet({
      name: 'CopyRace',
      columns: 1,
      truncated: false,
      merges: [],
      rows: [
        [
          {
            text: '42',
            formula: 'SUM(B1:B2)',
            uncalculated: false,
            style: {},
          },
        ],
      ],
    });

    const inspector = container.querySelector(
      '[data-web-shell-spreadsheet-inspector]',
    )!;
    act(() =>
      container
        .querySelector<HTMLTableCellElement>('tbody tr[data-index] td')!
        .click(),
    );

    // Start slow value copy, then immediately trigger fast formula copy.
    act(() =>
      inspector
        .querySelector<HTMLButtonElement>('button[aria-label="Copy value"]')!
        .click(),
    );
    await act(async () =>
      inspector
        .querySelector<HTMLButtonElement>('button[aria-label="Copy formula"]')!
        .click(),
    );

    const buttonsAfterFormula = [...inspector.querySelectorAll('button')];
    expect(
      buttonsAfterFormula.some((b) => b.textContent?.includes('Copied')),
    ).toBe(true);
    expect(
      inspector.querySelector('button[aria-label="Copy value"]'),
    ).not.toBeNull();

    // Now resolve the stale first promise; formula copy state must remain active.
    await act(async () => {
      resolveValueCopy();
    });
    expect(
      inspector.querySelector('button[aria-label="Copy value"]'),
    ).not.toBeNull();
    expect(
      inspector.querySelector('button[aria-label="Copy formula"]'),
    ).toBeNull();
  });

  it('preserves a keyboard tab stop on the first mounted row when a selected cell scrolls out of the virtual window', async () => {
    vi.useFakeTimers();
    const rows = Array.from({ length: 120 }, (_, i) => [
      { text: `Row ${i + 1}`, style: {} },
      { text: `${i + 1}`, style: {} },
    ]);
    await renderWithSheet({
      name: 'TallSheet',
      columns: 2,
      truncated: false,
      merges: [],
      rows,
    });

    // Select row 0.
    const row0Cell = container.querySelector<HTMLTableCellElement>(
      'tbody tr[data-index="0"] td',
    )!;
    act(() => row0Cell.click());
    expect(row0Cell.getAttribute('tabindex')).toBe('0');

    // Scroll far down so row 0 is unmounted from the virtualized tbody.
    const scroller = container.querySelector<HTMLDivElement>(
      '[data-web-shell-excel-scroll]',
    )!;
    act(() => {
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        value: 2500,
      });
      scroller.dispatchEvent(new Event('scroll'));
    });
    // Flush @tanstack/react-virtual's debounced isScrolling reset before teardown.
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(container.querySelector('tbody tr[data-index="0"]')).toBeNull();
    const tabStops = container.querySelectorAll('tbody td[tabindex="0"]');
    expect(tabStops).toHaveLength(1);
    const firstMountedRow = container.querySelector('tbody tr[data-index]');
    expect(tabStops[0]?.closest('tr')).toBe(firstMountedRow);
  });
});
