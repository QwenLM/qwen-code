// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import DelimitedTablePreview, {
  type DelimitedTablePreviewProps,
} from './DelimitedTablePreview';
import {
  MAX_DELIMITED_PREVIEW_BYTES,
  MAX_DELIMITED_SOURCE_BYTES,
} from './delimited-table-parser';
import { copyTableButton } from '../../test/copy-table-button';
import { createDeferred } from '../../test/deferred';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { mockWriteClipboardText } = vi.hoisted(() => ({
  mockWriteClipboardText: vi.fn<(text: string) => Promise<void>>(),
}));

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: mockWriteClipboardText,
  warnClipboardWriteFailure: vi.fn(),
}));

let root: Root;
let container: HTMLDivElement;

const SAMPLE_CSV = [
  'ID,Region,Owner,Revenue,Notes',
  '101,APAC,"Chen, Wei",$128400,"Shipped on time"',
  '102,EMEA,"Müller, Anna",$51900,"Line 1\nLine 2"',
  '103,NA,"Patel, Raj",$215800,"Needs ""priority"" review"',
  '104,LATAM,"Silva, Lucas",,"Pending invoice"',
].join('\n');

const SAMPLE_TSV = ['Key\tValue', 'alpha\t10', 'beta\t20'].join('\n');

async function renderPreview(
  props: Partial<DelimitedTablePreviewProps> = {},
  language: WebShellLanguage = 'en',
) {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <DelimitedTablePreview
          workspacePath="reports/sales.csv"
          previewContent={SAMPLE_CSV}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

describe('DelimitedTablePreview', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function (this: HTMLElement) {
        return this.tagName === 'TR' ? 29 : 600;
      },
    );
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    mockWriteClipboardText.mockReset().mockResolvedValue(undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('renders CSV as a virtualized table by default and switches between Table and Source views', async () => {
    const renderSource = vi.fn((raw: string) => (
      <div data-testid="custom-source">{raw}</div>
    ));
    await renderPreview({ renderSource });

    const preview = container.querySelector(
      '[data-web-shell-delimited-preview]',
    );
    expect(preview).not.toBeNull();
    expect(
      container.querySelector('[data-web-shell-delimited-format]')?.textContent,
    ).toBe('CSV');
    expect(container.querySelector('table')?.textContent).toContain(
      'Chen, Wei',
    );
    expect(container.querySelector('table')?.textContent).toContain(
      'Needs "priority" review',
    );

    // Trailing filler col absorbs min-w-full slack so gutter stays exact.
    const cols = [...container.querySelectorAll('colgroup col')];
    expect(cols).toHaveLength(7);
    expect((cols[0] as HTMLElement).style.width).toContain('max(48px');
    expect((cols.at(-1) as HTMLElement).style.width).toBe('');
    // All data cols (including last) have explicit widths so resize works.
    expect((cols[5] as HTMLElement).style.width).not.toBe('');

    // Switch to Source view and verify custom sourceRenderer receives verbatim CSV.
    const sourceBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Source'),
    )!;
    act(() => sourceBtn.click());
    expect(container.querySelector('table')).toBeNull();
    expect(
      container.querySelector('[data-testid="custom-source"]')?.textContent,
    ).toBe(SAMPLE_CSV);
    expect(renderSource).toHaveBeenCalledWith(SAMPLE_CSV);

    // Switch back to Table view.
    const tableBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Table'),
    )!;
    act(() => tableBtn.click());
    expect(container.querySelector('table')).not.toBeNull();
  });

  it('auto-detects TSV files and toggles Header row mode', async () => {
    await renderPreview({
      workspacePath: 'metrics.tsv',
      previewContent: SAMPLE_TSV,
    });

    expect(
      container.querySelector('[data-web-shell-delimited-format]')?.textContent,
    ).toBe('TSV');
    expect(container.textContent).toContain('2 rows');
    const headersBefore = [
      ...container.querySelectorAll('thead th[scope="col"]'),
    ].map((el) => el.getAttribute('aria-label'));
    expect(headersBefore).toEqual(['Key', 'Value']);

    const headerToggle = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Header row'),
    )!;
    expect(headerToggle.getAttribute('aria-pressed')).toBe('true');
    act(() => headerToggle.click());
    expect(headerToggle.getAttribute('aria-pressed')).toBe('false');
    expect(container.textContent).toContain('3 rows');

    const headersAfter = [
      ...container.querySelectorAll('thead th[scope="col"]'),
    ].map((el) => el.getAttribute('aria-label'));
    expect(headersAfter).toEqual(['A', 'B']);
    expect(container.querySelector('tbody')?.textContent).toContain('Key');
  });

  it('sorts numeric currency columns ascending/descending with empty values last and filters rows', async () => {
    await renderPreview();

    const revenueSortBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Sort by Revenue"]',
    )!;
    const revenueTh = revenueSortBtn.closest('th')!;
    expect(revenueTh.getAttribute('aria-sort')).toBe('none');

    // Ascending: $51900, $128400, $215800, then empty ('') last.
    act(() => revenueSortBtn.click());
    expect(revenueTh.getAttribute('aria-sort')).toBe('ascending');
    const ascOwners = [
      ...container.querySelectorAll('tbody tr[data-index]'),
    ].map((tr) => tr.querySelectorAll('td')[2]?.textContent);
    expect(ascOwners).toEqual([
      'Müller, Anna',
      'Chen, Wei',
      'Patel, Raj',
      'Silva, Lucas',
    ]);

    // Descending: $215800, $128400, $51900, then empty ('') still last.
    act(() => revenueSortBtn.click());
    expect(revenueTh.getAttribute('aria-sort')).toBe('descending');
    const descOwners = [
      ...container.querySelectorAll('tbody tr[data-index]'),
    ].map((tr) => tr.querySelectorAll('td')[2]?.textContent);
    expect(descOwners).toEqual([
      'Patel, Raj',
      'Chen, Wei',
      'Müller, Anna',
      'Silva, Lucas',
    ]);

    // Third click clears sort.
    act(() => revenueSortBtn.click());
    expect(revenueTh.getAttribute('aria-sort')).toBe('none');

    // Filter rows via search input.
    const search = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setter.call(search, 'EMEA');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('1 / 4 rows');
    expect(container.querySelectorAll('tbody tr[data-index]')).toHaveLength(1);
    expect(container.querySelector('tbody')?.textContent).toContain(
      'Müller, Anna',
    );

    // Copy filtered table writes header + filtered row as TSV.
    await act(async () => copyTableButton(container).click());
    expect(mockWriteClipboardText).toHaveBeenCalledWith(
      'ID\tRegion\tOwner\tRevenue\tNotes\n102\tEMEA\tMüller, Anna\t$51900\t"Line 1\nLine 2"',
    );

    // Non-matching query displays empty filter state.
    act(() => {
      setter.call(search, 'no-such-value');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain(
      'No rows match the current filter.',
    );
    expect(container.querySelector('table')).toBeNull();

    // Clear search button restores rows.
    const clearBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear filter"]',
    )!;
    act(() => clearBtn.click());
    expect(container.querySelectorAll('tbody tr[data-index]')).toHaveLength(4);
  });

  it('inspects and copies selected cells and opens expanded detail dialog', async () => {
    await renderPreview();

    const multilineCell = [...container.querySelectorAll('tbody td')].find(
      (td) => td.textContent?.includes('Line 1'),
    )!;
    act(() => multilineCell.click());

    expect(multilineCell.getAttribute('data-selected')).toBe('true');
    const inspector = container.querySelector(
      '[data-web-shell-spreadsheet-inspector]',
    )!;
    expect(
      inspector.querySelector('[data-web-shell-cell-address]')?.textContent,
    ).toBe('E3');
    expect(inspector.textContent).toContain('Notes');
    expect(inspector.textContent).toContain('Line 1 ↵ Line 2');

    // Copy value writes original multiline text (not the ↵ preview symbol).
    const copyBtn = inspector.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy value"]',
    )!;
    await act(async () => copyBtn.click());
    expect(mockWriteClipboardText).toHaveBeenCalledWith('Line 1\nLine 2');

    // Open expanded cell detail dialog.
    const expandBtn = inspector.querySelector<HTMLButtonElement>(
      'button[aria-label="Expand cell"]',
    )!;
    act(() => expandBtn.click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Cell E3');
    expect(dialog?.textContent).toContain('Line 1\nLine 2');

    // Clear selection via Escape key on selected cell.
    act(() => {
      multilineCell.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(multilineCell.getAttribute('data-selected')).toBeNull();
  });

  it('rejects >10 MiB workspace CSV without reading content and guards >4 MiB source view', async () => {
    const actions = {
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: MAX_DELIMITED_PREVIEW_BYTES + 1,
        modifiedMs: 1,
      }),
      readWorkspaceFile: vi.fn(),
      readFileBytes: vi.fn(),
      listScheduledTasks: vi.fn(),
      updateScheduledTask: vi.fn(),
      deleteScheduledTask: vi.fn(),
    };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <DelimitedTablePreview
            workspacePath="huge.csv"
            workspaceActions={actions}
          />
        </I18nProvider>,
      );
    });
    expect(actions.stat).toHaveBeenCalledWith('huge.csv');
    expect(actions.readWorkspaceFile).not.toHaveBeenCalled();
    expect(actions.readFileBytes).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '10 MiB',
    );

    // Files between 4 MiB and 10 MiB preview as Table, but Source view shows the 4 MiB notice.
    await renderPreview({
      previewContent: 'A,B\n1,2',
      previewSizeBytes: MAX_DELIMITED_SOURCE_BYTES + 1,
    });
    expect(container.querySelector('table')).not.toBeNull();
    const sourceBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Source'),
    )!;
    act(() => sourceBtn.click());
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      '4 MiB',
    );
  });

  it('renders localized zh-CN controls and inspector labels', async () => {
    await renderPreview({}, 'zh-CN');
    expect(container.textContent).toContain('表格');
    expect(container.textContent).toContain('源码');
    expect(container.textContent).toContain('首行作表头');
    expect(container.textContent).toContain('复制表格');
    expect(container.textContent).toContain('共 4 行');
    expect(container.textContent).toContain('点击单元格查看完整内容或公式');
  });

  it('over-budget in-memory attachment keeps Source view reachable (R1-4)', async () => {
    await renderPreview({
      previewContent: 'A,B\n1,2',
      previewSizeBytes: MAX_DELIMITED_PREVIEW_BYTES + 1,
    });
    // Table branch shows the over-budget notice, not a fatal alert.
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('10 MiB');
    // Source view is still reachable.
    const sourceBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Source'),
    )!;
    act(() => sourceBtn.click());
    expect(container.textContent).toContain('4 MiB');
  });

  it('keyboard ArrowRight on resize separator grows the column (R1-8)', async () => {
    await renderPreview();
    const handle = container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize column ID"]',
    )!;
    expect(handle.getAttribute('tabindex')).toBe('0');
    expect(handle.getAttribute('aria-valuenow')).toBeTruthy();
    const colsBefore = [...container.querySelectorAll('colgroup col')];
    const widthBefore = Number.parseInt(
      (colsBefore[1] as HTMLElement).style.width,
      10,
    );
    act(() => {
      handle.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    const colsAfter = [...container.querySelectorAll('colgroup col')];
    const widthAfter = Number.parseInt(
      (colsAfter[1] as HTMLElement).style.width,
      10,
    );
    expect(widthAfter).toBe(widthBefore + 16);
  });

  it('keeps a keyboard tab stop on the first visible cell when filtering hides the selected row', async () => {
    await renderPreview();
    const firstCell = container.querySelector<HTMLTableCellElement>(
      'tbody tr[data-index="0"] td',
    )!;
    act(() => firstCell.click());
    expect(firstCell.getAttribute('tabindex')).toBe('0');

    // Filter out row 0 ("APAC" / "Chen, Wei") so only EMEA remains mounted.
    const search = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setter.call(search, 'EMEA');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const tabStops = container.querySelectorAll('tbody td[tabindex="0"]');
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0]?.textContent).toBe('102');
  });

  it('aborts an in-progress column resize drag when switching files', async () => {
    const pointerEvent = (
      type: string,
      { clientX = 0, pointerId }: { clientX?: number; pointerId: number },
    ) => {
      const event = new MouseEvent(type, { clientX, bubbles: true });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      return event;
    };

    await renderPreview({ workspacePath: 'reports/first.csv' });
    const handle = container.querySelector<HTMLElement>(
      '[role="separator"][aria-label="Resize column ID"]',
    )!;
    act(() => {
      handle.dispatchEvent(
        pointerEvent('pointerdown', { clientX: 100, pointerId: 7 }),
      );
    });

    // Switch files mid-drag (before pointerup).
    await renderPreview({
      workspacePath: 'reports/second.csv',
      previewContent: 'Code,Name\n1,Alpha',
    });
    const widthOnNewFile = Number.parseInt(
      (container.querySelectorAll('colgroup col')[1] as HTMLElement).style
        .width,
      10,
    );

    // Stale pointermove from the aborted drag must not mutate the new file's columns.
    act(() => {
      window.dispatchEvent(
        pointerEvent('pointermove', { clientX: 350, pointerId: 7 }),
      );
    });
    const widthAfterStaleMove = Number.parseInt(
      (container.querySelectorAll('colgroup col')[1] as HTMLElement).style
        .width,
      10,
    );
    expect(widthAfterStaleMove).toBe(widthOnNewFile);
  });

  it('clears out-of-range selection and sort state when previewContent shrinks columns on the same path', async () => {
    await renderPreview();
    // Sort by and select column 4 ("Notes").
    const notesSortBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Sort by Notes"]',
    )!;
    act(() => notesSortBtn.click());
    const notesCell = container.querySelectorAll<HTMLTableCellElement>(
      'tbody tr[data-index="0"] td',
    )[4]!;
    act(() => notesCell.click());
    expect(
      container.querySelector('[data-web-shell-cell-address]')?.textContent,
    ).toMatch(/^E\d+$/);

    // Rerender with the same workspacePath but only 2 columns.
    await renderPreview({ previewContent: 'A,B\n1,2\n3,4' });
    expect(container.querySelector('[data-web-shell-cell-address]')).toBeNull();
    expect(container.querySelector('td[data-selected=true]')).toBeNull();
    expect(
      [...container.querySelectorAll('thead th[scope="col"]')].every(
        (th) => th.getAttribute('aria-sort') === 'none',
      ),
    ).toBe(true);
    expect(container.querySelectorAll('tbody td[tabindex="0"]')).toHaveLength(
      1,
    );
  });

  it('clears copy confirmation when switching files and ignores a delayed write', async () => {
    await renderPreview({ workspacePath: 'reports/first.csv' });
    const copyButton = () => copyTableButton(container);
    await act(async () => {
      copyButton().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(copyButton().textContent).toBe('Copied');

    await renderPreview({
      workspacePath: 'reports/second.csv',
      previewContent: 'Code,Name\n1,Alpha',
    });
    expect(copyButton().textContent).toBe('Copy table');

    const writeDone = createDeferred<void>();
    mockWriteClipboardText.mockImplementationOnce(() => writeDone.promise);
    await act(async () => {
      copyButton().click();
      await Promise.resolve();
    });
    expect(mockWriteClipboardText).toHaveBeenLastCalledWith(
      'Code\tName\n1\tAlpha',
    );
    await renderPreview({
      workspacePath: 'reports/third.csv',
      previewContent: 'Code,Name\n2,Beta',
    });
    await act(async () => {
      writeDone.resolve();
      await writeDone.promise;
      await Promise.resolve();
    });
    expect(copyButton().textContent).toBe('Copy table');
  });

  it('clears copy confirmation when only the artifact version changes', async () => {
    await renderPreview({
      workspacePath: 'reports/first.csv',
      artifactVersion: 'v1',
    });
    await act(async () => {
      copyTableButton(container).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(copyTableButton(container).textContent).toBe('Copied');

    await renderPreview({
      workspacePath: 'reports/first.csv',
      artifactVersion: 'v2',
    });
    expect(copyTableButton(container).textContent).toBe('Copy table');
  });

  it('clears copy confirmation when a later copy write fails', async () => {
    await renderPreview();
    await act(async () => {
      copyTableButton(container).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(copyTableButton(container).textContent).toBe('Copied');

    mockWriteClipboardText.mockRejectedValueOnce(new Error('denied'));
    await act(async () => {
      copyTableButton(container).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(copyTableButton(container).textContent).toBe('Copy table');
  });

  it('clears a stale copy confirmation when a later copy write never settles', async () => {
    vi.useFakeTimers();
    try {
      await renderPreview();
      await act(async () => {
        copyTableButton(container).click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(copyTableButton(container).textContent).toBe('Copied');

      const writeDone = createDeferred<void>();
      mockWriteClipboardText.mockImplementationOnce(() => writeDone.promise);
      await act(async () => {
        copyTableButton(container).click();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(copyTableButton(container).textContent).toBe('Copy table');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears copy confirmation when sorting, filtering, or toggling the header row changes the copied rows', async () => {
    await renderPreview();
    const copyAndExpectConfirmed = async () => {
      await act(async () => {
        copyTableButton(container).click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(copyTableButton(container).textContent).toBe('Copied');
    };
    const setSearch = (value: string) => {
      const search = container.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(search, value);
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.dispatchEvent(new Event('change', { bubbles: true }));
    };

    await copyAndExpectConfirmed();
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Sort by Revenue"]',
        )!
        .click();
    });
    expect(copyTableButton(container).textContent).toBe('Copy table');

    await copyAndExpectConfirmed();
    act(() => setSearch('EMEA'));
    expect(copyTableButton(container).textContent).toBe('Copy table');

    await copyAndExpectConfirmed();
    act(() => {
      [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.includes('Header row'))!
        .click();
    });
    expect(copyTableButton(container).textContent).toBe('Copy table');
  });
});
