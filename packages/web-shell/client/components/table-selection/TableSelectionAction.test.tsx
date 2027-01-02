// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  TranscriptRenderModeProvider,
  type TranscriptRenderMode,
} from '../../transcriptRenderMode';
import { EnhancedMarkdownTable } from '../messages/EnhancedMarkdownTable';
import { DelimitedSelectionBar } from './SelectionBar';
import { TooltipProvider } from '../ui/tooltip';
import DelimitedTablePreview from '../artifacts/DelimitedTablePreview';
import { copyTableButton } from '../../test/copy-table-button';
import { createDeferred } from '../../test/deferred';
import {
  TableComposerProvider,
  TableSelectionAction,
  type TableComposer,
} from './TableSelectionAction';

const markdown = (
  <div data-message-row-key="msg:123">
    <EnhancedMarkdownTable>
      <thead>
        <tr>
          <th>City</th>
          <th>Sales</th>
          <th>Notes</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>East</td>
          <td>8</td>
          <td>Not selected</td>
        </tr>
        <tr>
          <td>West</td>
          <td>3</td>
          <td>Omitted note</td>
        </tr>
      </tbody>
    </EnhancedMarkdownTable>
  </div>
);
const markdownForLayout = (
  <div data-message-row-key="msg:456">
    <EnhancedMarkdownTable>
      <thead>
        <tr>
          <th>City</th>
          <th>Sales</th>
          <th>Notes</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>East</td>
          <td>8</td>
          <td>Not selected</td>
        </tr>
        <tr>
          <td>North</td>
          <td>5</td>
          <td>Kept note</td>
        </tr>
        <tr>
          <td>West</td>
          <td>3</td>
          <td>Omitted note</td>
        </tr>
      </tbody>
    </EnhancedMarkdownTable>
  </div>
);
const file = (
  <DelimitedTablePreview
    workspacePath="data/sales.tsv"
    artifactVersion="v2"
    previewContent={
      'City\tSales\tFlag\nEast\t8\tok\nNorth\t1\tprivate\nWest\t3\tok'
    }
  />
);
const editor = {
  addTags: vi.fn(),
  getText: vi.fn(),
  isShellMode: vi.fn(),
  focus: vi.fn(),
};
let target: TableComposer;
let root: Root;
let container: HTMLDivElement;
let frame: FrameRequestCallback;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    frame = fn;
    return 1;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return this.tagName === 'TR' ? 29 : 400;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  editor.getText.mockReturnValue('draft');
  editor.isShellMode.mockReturnValue(false);
  target = {
    enabled: true,
    scope: 'workspace/session',
    editor: { current: editor },
    isCurrent: () => true,
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function render(
  content: ReactNode,
  mode: TranscriptRenderMode = 'interactive',
  available = true,
  blocked = false,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider value={mode}>
          <TableComposerProvider
            value={available ? target : undefined}
            blocked={blocked}
          >
            {content}
          </TableComposerProvider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    ),
  );
}
function button() {
  return [...container.querySelectorAll('button')].find((b) =>
    /Add .*to chat/.test(b.textContent ?? ''),
  );
}
function key(el: Element, code: string, shiftKey = false) {
  act(() => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', { key: code, bubbles: true, shiftKey }),
    );
  });
}
function search(text: string) {
  const input = container.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function snapshot() {
  const [[tag], opts] = editor.addTags.mock.lastCall!;
  expect(opts).toEqual({ placement: 'top' });
  expect(tag.kind).toBe('table-selection');
  const text: string = tag.serialized;
  return JSON.parse(text.slice(text.indexOf('{'))) as unknown;
}

describe('selection statistics', () => {
  const bar = () => container.querySelector('[data-table-statistics]');

  it('copies only the summary, not raw cells or a chat draft', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    await render(markdown);
    const grid = container.querySelector('[aria-description]')!;
    key(grid, 'Enter');
    expect(bar()).toBeNull();
    key(grid, 'ArrowRight', true);
    key(grid, 'ArrowDown', true);
    await act(async () => bar()!.querySelector('button')!.click());
    expect(writeText).toHaveBeenCalledWith(
      'Selected 4\tNon-empty 4\tNumeric 2\tBlank 0\tSum 11\tAverage 5.5\tMin 3\tMax 8',
    );
    expect(editor.addTags).not.toHaveBeenCalled();
    key(grid, 'Escape');
    expect(bar()).toBeNull();
  });

  it('keeps the preview scope in the clipboard and discards over-budget metrics', async () => {
    const selection = {
      source: 'CSV' as const,
      previewTruncated: true,
      search: 'private',
      rowCount: 2,
      columns: [0],
      value: (row: number) => (row ? '  ' : '0.1'),
      heading: () => 'Sales',
      sourceRow: (row: number) => row + 1,
    };
    const writeText = vi.spyOn(navigator.clipboard, 'writeText');
    await render(<DelimitedSelectionBar selection={selection} />);
    await act(async () => bar()!.querySelector('button')!.click());
    expect(writeText).toHaveBeenCalledWith(
      'Preview only · Filtered selection\tSelected 2\tNon-empty 1\tNumeric 1\tBlank 1\tSum 0.1\tAverage 0.1\tMin 0.1\tMax 0.1',
    );
    await render(
      <DelimitedSelectionBar selection={{ ...selection, rowCount: 25001 }} />,
    );
    expect(bar()?.textContent).toContain('Selection too large');
    expect(bar()?.textContent).not.toContain('Sum');
    expect(bar()?.querySelector('button')).toBeNull();
  });

  it('limits TSV statistics to the explicit filtered range and reports copy failure', async () => {
    await render(file);
    search('ok');
    expect(bar()).toBeNull();
    const cell =
      container.querySelector<HTMLTableCellElement>('td[data-col="1"]')!;
    act(() => cell.click());
    key(cell, 'ArrowDown', true);
    expect(bar()?.textContent).toContain('Filtered selection');
    expect(bar()?.textContent).toContain('Sum 11');
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(
      new Error('denied'),
    );
    await act(async () => bar()!.querySelector('button')!.click());
    expect(bar()?.textContent).toContain('Could not copy');
    search('North');
    expect(bar()).toBeNull();
  });
});

describe('table draft references', () => {
  it('selects a rectangle by keyboard, keeps only the selected columns and focuses the original editor', async () => {
    await render(markdown);
    expect(button()).toBeUndefined();
    const scroller = container.querySelector('[aria-description]')!;
    const targetCell = scroller.querySelector<HTMLElement>(
      'td[data-row-index="1"][data-column-index="1"]',
    )!;
    targetCell.scrollIntoView = vi.fn();
    key(scroller, 'Enter');
    key(scroller, 'ArrowDown', true);
    key(scroller, 'ArrowRight', true);
    expect(targetCell.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
      block: 'nearest',
      inline: 'nearest',
    });
    act(() => button()!.click());
    expect(snapshot()).toMatchObject({
      source: 'Markdown',
      messageRow: 'msg:123',
      columns: [{ name: 'City' }, { name: 'Sales' }],
      rows: [
        { row: 1, values: ['East', '8'] },
        { row: 2, values: ['West', '3'] },
      ],
    });
    frame(0);
    expect(editor.focus).toHaveBeenCalledOnce();
    expect(editor.addTags).toHaveBeenCalledOnce();
    target = { ...target, scope: 'workspace/other' };
    await render(markdown);
    expect(button()).toBeUndefined();
  });

  it('keeps Markdown sorting, filters and column settings while clearing the selection when the composer returns', async () => {
    await render(markdownForLayout);
    const sort = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Sort by Sales"]',
    )!;
    act(() => sort.click());

    const filter = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Filter City"]',
    )!;
    act(() => filter.click());
    const eastOption = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-name^="markdown-table-filter-option-0-"]',
      ),
    ].find((option) => option.parentElement?.textContent?.includes('East'))!;
    expect(eastOption).toBeDefined();
    act(() => eastOption.click());
    const confirm = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Confirm')!;
    expect(confirm).toBeDefined();
    act(() => confirm.click());

    const customColumns = [
      ...container.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Custom columns')!;
    act(() => customColumns.click());
    const notesLabel = [
      ...document.querySelectorAll<HTMLLabelElement>('label'),
    ].find((label) => label.textContent === 'Notes')!;
    expect(notesLabel).toBeDefined();
    const notesCheckbox = document.getElementById(
      notesLabel.htmlFor,
    ) as HTMLButtonElement;
    act(() => notesCheckbox.click());
    act(() =>
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
    );

    const scroller = container.querySelector('[aria-description]')!;
    key(scroller, 'Enter');
    expect(button()).toBeDefined();
    expect(
      container.querySelectorAll('td[class*="selectedCell"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('th[aria-sort="ascending"]')?.textContent,
    ).toContain('Sales');
    const visibleRows = () =>
      [...container.querySelectorAll('tbody tr')]
        .map((row) => row.textContent ?? '')
        .filter((text) => /East|West|North/.test(text));
    expect(visibleRows()).toEqual([
      expect.stringContaining('West'),
      expect.stringContaining('North'),
    ]);
    expect(container.textContent).toContain('2/3 rows');
    key(scroller, 'ArrowRight');
    key(scroller, 'ArrowDown', true);
    const stats = container.querySelector('[data-table-statistics]');
    expect(stats?.textContent).toContain('Filtered selection');
    expect(stats?.textContent).toContain('Sum 8');

    await render(markdownForLayout, 'interactive', false);
    await render(markdownForLayout);
    expect(button()?.textContent).toContain('filtered');
    expect(
      container.querySelectorAll('td[class*="selectedCell"]'),
    ).toHaveLength(0);
    expect(
      container.querySelector('th[aria-sort="ascending"]')?.textContent,
    ).toContain('Sales');
    expect(visibleRows()).toEqual([
      expect.stringContaining('West'),
      expect.stringContaining('North'),
    ]);
    expect(container.textContent).toContain('2/3 rows');
    expect(container.querySelector('thead')?.textContent).not.toContain(
      'Notes',
    );
    expect(container.querySelector('[aria-description]')).toBe(scroller);
  });

  it('clears copied feedback and the active column highlight when the composer scope changes', async () => {
    await render(markdown);
    const copyButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy"]',
    )!;
    act(() => {
      copyButton.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
      copyButton.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const copyItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ]
      .filter((item) => item.textContent === 'Copy text')
      .at(-1)!;
    expect(copyItem).toBeDefined();
    act(() => {
      copyItem.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      copyItem.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Copied');

    const header = container.querySelector<HTMLTableCellElement>(
      'thead th[aria-sort]',
    )!;
    act(() =>
      header.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
        }),
      ),
    );
    expect(
      container.querySelector('th[class*="activeHeaderCell"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Copied');

    target = { ...target, scope: 'another/session' };
    await render(markdown);

    expect(container.textContent).not.toContain('Copied');
    expect(container.querySelector('th[class*="activeHeaderCell"]')).toBeNull();
  });

  it('stops an active drag when the composer scope changes', async () => {
    await render(markdown);
    const cell = container.querySelector<HTMLTableCellElement>(
      'tbody td[data-row-index][data-column-index]',
    )!;
    act(() => {
      cell.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });
    expect(container.querySelector('[class*="dragging"]')).not.toBeNull();

    target = { ...target, scope: 'another/session' };
    await render(markdown);

    expect(container.querySelector('[class*="dragging"]')).toBeNull();
    expect(button()).toBeUndefined();
  });

  it('closes fullscreen and cell dialogs when the composer scope changes', async () => {
    await render(markdown);
    const fullscreen = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    )!;
    act(() => fullscreen.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    target = { ...target, scope: 'another/session' };
    await render(markdown);
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const cell = container.querySelector<HTMLTableCellElement>(
      'tbody td[data-row-index][data-column-index]',
    )!;
    act(() =>
      cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    target = { ...target, scope: 'workspace/session' };
    await render(markdown);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('omits a stale Markdown message row when no current message owns the action', async () => {
    await render(
      <TooltipProvider>
        <TableSelectionAction
          selection={{
            source: 'Markdown',
            messageRow: 'msg:stale',
            columns: [0],
            rowCount: 1,
            heading: () => 'City',
            sourceRow: () => 1,
            value: () => 'East',
          }}
        />
      </TooltipProvider>,
    );
    act(() => button()!.click());
    const tag = snapshot();
    expect(tag).toMatchObject({ source: 'Markdown' });
    expect(tag).not.toHaveProperty('messageRow');
  });

  it('keeps the originating message row when adding from a fullscreen Markdown table', async () => {
    await render(markdown);
    const fullscreen = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    )!;
    expect(fullscreen).not.toBeNull();
    act(() => fullscreen.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const cell = dialog!.querySelector<HTMLTableCellElement>(
      'td[data-row-index="0"][data-column-index="0"]',
    )!;
    expect(cell).not.toBeNull();
    act(() => {
      cell.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const add = [...dialog!.querySelectorAll<HTMLButtonElement>('button')].find(
      (candidate) => /Add .*to chat/.test(candidate.textContent ?? ''),
    );
    expect(add).toBeTruthy();
    act(() => add!.click());
    expect(snapshot()).toMatchObject({
      messageRow: 'msg:123',
      rows: [{ row: 1, values: ['East'] }],
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(editor.focus).toHaveBeenCalledOnce();
  });

  it('uses filtered results only when nonempty, and disables an old editor scope before insertion or focus', async () => {
    let current = true;
    target.isCurrent = () => current;
    await render(markdown);
    search('none');
    expect(button()).toBeUndefined();
    search('West');
    expect(button()?.textContent).toContain('filtered');
    act(() => button()!.click());
    expect(snapshot()).toMatchObject({
      scope: 'filtered',
      rows: [{ row: 2, values: ['West', '3', 'Omitted note'] }],
    });
    current = false;
    frame(0);
    act(() => button()!.click());
    expect(editor.addTags).toHaveBeenCalledOnce();
    expect(editor.focus).not.toHaveBeenCalled();
  });

  it('keeps filters across a temporary block and never inserts from a hidden tab', async () => {
    await render(markdown);
    search('West');
    expect(button()).toBeDefined();
    await render(markdown, 'interactive', true, true);
    expect(button()).toBeUndefined();
    await render(markdown);
    expect(container.querySelector('input')?.value).toBe('West');
    expect(button()).toBeDefined();
    container.hidden = true;
    act(() => button()!.click());
    expect(editor.addTags).not.toHaveBeenCalled();
    container.hidden = false;
    container.dataset.paneHidden = '';
    act(() => button()!.click());
    expect(editor.addTags).not.toHaveBeenCalled();
    delete container.dataset.paneHidden;
    act(() => button()!.click());
    expect(editor.addTags).toHaveBeenCalledOnce();
  });

  it('does not add from a shadow host that is inert or hidden', async () => {
    await render(file);
    search('ok');
    const wrapper = document.createElement('div');
    document.body.append(wrapper);
    const shadow = wrapper.attachShadow({ mode: 'open' });
    shadow.append(container);
    try {
      wrapper.setAttribute('inert', '');
      act(() => button()!.click());
      expect(editor.addTags).not.toHaveBeenCalled();
      wrapper.removeAttribute('inert');
      wrapper.hidden = true;
      act(() => button()!.click());
      expect(editor.addTags).not.toHaveBeenCalled();
      wrapper.hidden = false;
      act(() => button()!.click());
      expect(editor.addTags).toHaveBeenCalledOnce();
    } finally {
      wrapper.remove();
    }
  });

  it('does not add when the visibility fallback hides the button', async () => {
    await render(file);
    search('ok');
    const addButton = button()!;
    Object.defineProperty(addButton, 'checkVisibility', {
      configurable: true,
      value: undefined,
    });
    addButton.style.visibility = 'hidden';
    act(() => addButton.click());
    expect(editor.addTags).not.toHaveBeenCalled();
    addButton.style.visibility = '';
    act(() => addButton.click());
    expect(editor.addTags).toHaveBeenCalledOnce();
  });

  it('references sorted TSV records, not ranks; extends with Shift and drops a hidden selection', async () => {
    await render(file);
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Sort by Sales"]')!
        .click(),
    );
    search('ok');
    act(() => button()!.click());
    expect(snapshot()).toMatchObject({
      source: 'TSV',
      scope: 'filtered',
      path: 'data/sales.tsv',
      version: 'v2',
      search: 'ok',
      sort: 'B asc',
      rows: [
        { row: 4, values: ['West', '3', 'ok'] },
        { row: 2, values: ['East', '8', 'ok'] },
      ],
    });
    const cell =
      container.querySelector<HTMLTableCellElement>('td[data-col="1"]')!;
    act(() => cell.click());
    key(cell, 'ArrowDown', true);
    expect(container.querySelectorAll('td[data-selected=true]')).toHaveLength(
      2,
    );
    act(() => button()!.click());
    expect(snapshot()).toMatchObject({
      scope: 'selection',
      columns: [{ column: 'B', name: 'Sales' }],
      rows: [
        { row: 4, values: ['3'] },
        { row: 2, values: ['8'] },
      ],
    });
    search('North');
    expect(container.querySelector('td[data-selected=true]')).toBeNull();
    act(() => button()!.click());
    expect(snapshot()).toMatchObject({
      rows: [{ row: 3, values: ['North', '1', 'private'] }],
    });
    search('');
    expect(button()).toBeUndefined();
  });

  it('remaps a selected cell to its original record when sorting a filtered view', async () => {
    await render(file);
    search('ok');
    const selected = container.querySelector<HTMLTableCellElement>(
      'tbody tr[data-index="0"] td[data-col="1"]',
    )!;
    act(() => selected.click());
    key(selected, 'ArrowDown', true);
    expect(container.querySelectorAll('td[data-selected=true]')).toHaveLength(
      2,
    );
    key(
      container.querySelector<HTMLTableCellElement>(
        'tbody tr[data-index="1"] td[data-col="1"]',
      )!,
      'ArrowUp',
      true,
    );
    expect(container.querySelectorAll('td[data-selected=true]')).toHaveLength(
      1,
    );
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Sort by Sales"]')!
        .click(),
    );
    expect(
      container.querySelector('[data-web-shell-cell-address]')?.textContent,
    ).toBe('B2');
    expect(container.querySelectorAll('td[data-selected=true]')).toHaveLength(
      1,
    );
    expect(
      container.querySelector<HTMLTableCellElement>(
        'tbody tr[data-index="1"] td[data-col="1"]',
      )?.dataset.selected,
    ).toBe('true');
    expect(button()?.textContent).not.toContain('filtered');
    act(() => button()!.click());
    expect(snapshot()).toMatchObject({
      scope: 'selection',
      columns: [{ column: 'B', name: 'Sales' }],
      rows: [{ row: 2, values: ['8'] }],
    });
  });

  it('never reuses a file selection after the owning session changes', async () => {
    await render(file);
    act(() =>
      container
        .querySelector<HTMLTableCellElement>('td[data-col="1"]')!
        .click(),
    );
    expect(button()).toBeDefined();
    target = { ...target, scope: 'another/session' };
    await render(file);
    expect(button()).toBeUndefined();
    expect(container.querySelector('td[data-selected=true]')).toBeNull();
  });

  it('clears CSV copy confirmation when the composer scope changes', async () => {
    vi.spyOn(navigator.clipboard, 'writeText');
    const preview = (
      <DelimitedTablePreview
        workspacePath="data/sales.csv"
        artifactVersion="v1"
        previewContent={'A,B\n1,2\n3,4'}
      />
    );
    await render(preview);
    const copyButton = () => copyTableButton(container);
    await act(async () => {
      copyButton().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(copyButton().textContent).toBe('Copied');
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
      'A\tB\n1\t2\n3\t4',
    );

    target = { ...target, scope: 'another/session' };
    await render(preview);

    expect(copyButton().textContent).toBe('Copy table');

    const clipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      'clipboard',
    )!;
    const writeDone = createDeferred<void>();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(() => writeDone.promise) },
    });
    try {
      await act(async () => {
        copyButton().click();
        await Promise.resolve();
      });
      expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(
        'A\tB\n1\t2\n3\t4',
      );
      target = { ...target, scope: 'workspace/session' };
      await render(preview);
      await act(async () => {
        writeDone.resolve();
        await writeDone.promise;
        await Promise.resolve();
      });
      expect(copyButton().textContent).toBe('Copy table');
    } finally {
      Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
    }
  });

  it('drops a queued CSV keyboard focus when the composer scope changes', async () => {
    const content = [
      'A,B,C,D',
      ...Array.from({ length: 120 }, (_, row) =>
        Array.from({ length: 4 }, (_, col) => `${row}-${col}`).join(','),
      ),
    ].join('\n');
    const preview = (
      <DelimitedTablePreview
        workspacePath="data/long.csv"
        artifactVersion="v1"
        previewContent={content}
      />
    );
    await render(preview);
    const scroller = container.querySelector<HTMLDivElement>(
      '[data-web-shell-delimited-scroll]',
    )!;
    Object.defineProperty(scroller, 'scrollTo', {
      configurable: true,
      value: undefined,
    });
    const first = container.querySelector<HTMLTableCellElement>(
      'tbody tr[data-index="0"] td[data-col="0"]',
    )!;
    act(() => first.click());
    let targetRow = 0;
    while (
      targetRow < 80 &&
      container.querySelector(`tbody tr[data-index="${targetRow + 1}"]`)
    ) {
      const selected = container.querySelector<HTMLTableCellElement>(
        'tbody td[data-selected="true"]',
      )!;
      key(selected, 'ArrowDown');
      targetRow += 1;
    }
    const selected = container.querySelector<HTMLTableCellElement>(
      'tbody td[data-selected="true"]',
    )!;
    key(selected, 'ArrowDown');
    const pendingRow = targetRow + 1;
    expect(
      container.querySelector(`tbody tr[data-index="${pendingRow}"]`),
    ).toBeNull();

    target = { ...target, scope: 'another/session' };
    await render(preview);
    act(() => {
      scroller.scrollTop = 32 + pendingRow * 29;
      scroller.dispatchEvent(new Event('scroll'));
    });
    const destination = container.querySelector<HTMLTableCellElement>(
      `tbody tr[data-index="${pendingRow}"] td[data-col="0"]`,
    );
    expect(destination).not.toBeNull();
    expect(document.activeElement).not.toBe(destination);
  });

  it.each(['document', 'readonly', 'missing', 'disabled'] as const)(
    'does not offer an action for %s',
    async (state) => {
      target.enabled = state !== 'disabled';
      await render(
        file,
        state === 'document' || state === 'readonly' ? state : 'interactive',
        state !== 'missing',
      );
      const cell =
        container.querySelector<HTMLTableCellElement>('td[data-col="1"]')!;
      act(() => cell.click());
      expect(cell.dataset.selected).toBe('true');
      expect(button()).toBeUndefined();
    },
  );

  it.each(['shell', ' !ls', ' /clear', 'no editor'])(
    'does not write into %s',
    async (draft) => {
      await render(file);
      search('West');
      editor.isShellMode.mockReturnValue(draft === 'shell');
      editor.getText.mockReturnValue(draft);
      if (draft === 'no editor') target.editor.current = null;
      act(() => button()!.click());
      expect(editor.addTags).not.toHaveBeenCalled();
      expect(editor.focus).not.toHaveBeenCalled();
    },
  );
});
