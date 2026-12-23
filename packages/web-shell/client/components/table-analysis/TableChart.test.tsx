// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { WebShellPortalRootContext } from '../../portalRoot';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import DelimitedTablePreview from '../artifacts/DelimitedTablePreview';
import { EnhancedMarkdownTable } from '../messages/EnhancedMarkdownTable';
import {
  MarkdownSourceContext,
  TableComposerProvider,
  TableSelectionAction,
  type TableComposer,
} from '../table-selection/TableSelectionAction';
import type { TableSelection } from '../table-selection/selection';
import { chartMessages } from './messages';
import { TableChart } from './TableChart';

let host: HTMLElement;
let portal: HTMLElement;
let root: Root;
let target: TableComposer;
const draft = vi.fn();
const trigger = () =>
  host.querySelector<HTMLButtonElement>('[data-web-shell-table-chart-trigger]');
const dialog = () =>
  portal.querySelector<HTMLElement>('[data-web-shell-table-chart-dialog]');
const marks = () =>
  Array.from(
    portal.querySelectorAll<SVGGElement>('svg [data-selection-index]'),
    (el) => [el.dataset.selectionIndex, el.dataset.sourceRow],
  );
const selection: TableSelection = {
  source: 'CSV',
  path: 'orders.csv',
  columns: [2, 0, 4],
  rowCount: 4,
  heading: (c) => ['Value', '', 'Team', '', 'Delta'][c]!,
  sourceRow: (i) => [7, 6, 2, 4][i]!,
  value: (i, c) =>
    c === 2
      ? 'East'
      : c === 0
        ? ['1', '-2', '0', '2'][i]!
        : ['3', '', '1', '-1'][i]!,
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  host = document.createElement('div');
  portal = document.createElement('div');
  document.body.append(host, portal);
  root = createRoot(host);
  target = {
    scope: 'workspace/session',
    enabled: true,
    isCurrent: () => true,
    editor: {
      current: {
        getText: () => '',
        isShellMode: () => false,
        focus: vi.fn(),
        addTags: draft,
      },
    },
  };
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  portal.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
async function render(
  content: ReactNode = <TableSelectionAction selection={selection} />,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portal}>
          <TableComposerProvider value={target}>
            {content}
          </TableComposerProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}
async function open() {
  await act(async () => trigger()!.click());
  expect(dialog()).not.toBeNull();
}
function choose(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('table chart', () => {
  it('reads only on demand, keeps duplicate labels and uses a real zero baseline', async () => {
    const value = vi.fn(selection.value);
    await render(<TableSelectionAction selection={{ ...selection, value }} />);
    expect(value).not.toHaveBeenCalled();
    await open();
    expect(marks()).toEqual([
      ['0', '7'],
      ['1', '6'],
      ['2', '2'],
      ['3', '4'],
    ]);
    expect(dialog()!.querySelectorAll('bdi[title="East"]')).toHaveLength(4);
    const bars = [...dialog()!.querySelectorAll('rect')];
    expect(
      bars.map((b) => [b.getAttribute('y'), b.getAttribute('height')]),
    ).toEqual([
      ['27.5%', '22.5%'],
      ['50%', '45%'],
      ['50%', '0%'],
      ['5%', '45%'],
    ]);
    const [dimension, measure] = dialog()!.querySelectorAll('select');
    expect([...dimension!.options].map((o) => o.text)).toEqual([
      'C · Team',
      'E · Delta',
    ]);
    expect(measure!.value).toBe('0');
    act(() =>
      dialog()!
        .querySelector<HTMLButtonElement>('button[aria-pressed=false]')!
        .click(),
    );
    choose(measure!, '4');
    choose(dimension!, '0');
    expect(marks()).toEqual([
      ['0', '7'],
      ['2', '2'],
      ['3', '4'],
    ]);
    expect(dialog()!.querySelectorAll('svg circle')).toHaveLength(3);
    expect(dialog()!.querySelectorAll('svg line[x1]')).toHaveLength(1);
    expect(dialog()!.textContent).toContain('Missing or invalid: 1 / 4');
    expect(dialog()!.querySelector('bdi[title="-2"]')).not.toBeNull();
    expect(value).toHaveBeenCalledTimes(12);
    expect(draft).not.toHaveBeenCalled();
  });

  it('discloses both caps and preview truncation even without a numeric column', async () => {
    await render(
      <TableChart
        selection={{
          ...selection,
          previewTruncated: true,
          filtered: true,
          rowCount: 123,
          columns: Array.from({ length: 23 }, (_, i) => i),
          sourceRow: (i) => i + 2,
          heading: () => '',
          value: (i, c) => (i >= 100 || c >= 20 ? '7' : '007'),
        }}
      />,
    );
    for (const text of [
      'Filtered rows 123 × 23',
      'First 100 × 20',
      '23 rows, 3 columns',
      'File preview truncated',
      'No usable numbers',
    ])
      expect(host.textContent).toContain(text);
    expect(host.querySelector('svg')).toBeNull();
  });

  it('uses text for untrusted inputs and renders zero without a non-finite coordinate', async () => {
    const unsafe = '<img src=x onerror=alert(1)>';
    await render(
      <TableChart
        selection={{
          ...selection,
          path: unsafe,
          heading: () => unsafe,
          value: (_, c) => (c === 0 ? '0' : unsafe),
        }}
      />,
    );
    expect(host.textContent).toContain(unsafe);
    expect(host.querySelector('img,script')).toBeNull();
    expect(host.querySelector('svg')!.outerHTML).not.toMatch(/NaN|Infinity/);
    expect(host.querySelectorAll('rect[height="0%"]')).toHaveLength(4);
    for (const locale of WEB_SHELL_LANGUAGES)
      expect(Object.keys(chartMessages[locale])).toEqual(
        Object.keys(chartMessages.en),
      );
  });

  it('requires a multi-row and multi-column selection or nonempty filter, never XLSX or static renders', async () => {
    for (const s of [
      undefined,
      { ...selection, rowCount: 1 },
      { ...selection, columns: [0] },
      { ...selection, filtered: true, rowCount: 0 },
      { ...selection, source: 'XLSX' as const },
    ]) {
      await render(<TableSelectionAction selection={s} />);
      expect(trigger()).toBeNull();
    }
    for (const mode of ['document', 'readonly'] as const) {
      await render(
        <TranscriptRenderModeProvider value={mode}>
          <TableSelectionAction selection={selection} />
        </TranscriptRenderModeProvider>,
      );
      expect(trigger()).toBeNull();
    }
    await render(
      <TableSelectionAction
        selection={{ ...selection, filtered: true, rowCount: 1, columns: [0] }}
      />,
    );
    await open();
    expect(marks()).toEqual([['0', '7']]);
  });

  it('rejects stale clicks and drops a portal on owner, selection or visibility loss', async () => {
    let current = false;
    target.isCurrent = () => current;
    await render();
    act(() => trigger()!.click());
    expect(dialog()).toBeNull();
    current = true;
    await open();
    current = false;
    await render();
    expect(dialog()).toBeNull();
    current = true;
    await render();
    expect(dialog()).toBeNull();
    await open();
    target = { ...target, scope: 'other' };
    await render();
    expect(dialog()).toBeNull();
    await open();
    await render(<TableSelectionAction />);
    expect(dialog()).toBeNull();
    await render();
    await open();
    await act(async () => {
      host.hidden = true;
    });
    expect(dialog()).toBeNull();
    act(() => trigger()!.click());
    expect(dialog()).toBeNull();
    host.hidden = false;
    await render();
    expect(dialog()).toBeNull();
    await open();
    await act(async () => {
      host.dataset.paneHidden = '';
    });
    expect(dialog()).toBeNull();
    delete host.dataset.paneHidden;
    await open();
    await act(async () => {
      host.style.display = 'none';
    });
    expect(dialog()).toBeNull();
    host.style.display = '';
    await open();
    target = { ...target, enabled: false };
    await render();
    expect(dialog()).toBeNull();
  });

  it('keeps a Markdown selection through a portaled control click and Escape', async () => {
    await render(
      <MarkdownSourceContext.Provider
        value={{ path: 'sales.md', version: 'v2' }}
      >
        <EnhancedMarkdownTable>
          <thead>
            <tr>
              <th>Team</th>
              <th>Sales</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>East</td>
              <td>2</td>
            </tr>
            <tr>
              <td>East</td>
              <td>1</td>
            </tr>
          </tbody>
        </EnhancedMarkdownTable>
      </MarkdownSourceContext.Provider>,
    );
    expect(trigger()).toBeNull();
    const grid = host.querySelector('[aria-description]')!;
    for (const key of ['Enter', 'ArrowDown', 'ArrowRight'])
      act(() => {
        grid.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            shiftKey: key !== 'Enter',
            bubbles: true,
          }),
        );
      });
    await open();
    expect(dialog()!.textContent).toContain('sales.md');
    act(() => {
      dialog()!
        .querySelector('select')!
        .dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, composed: true }),
        );
    });
    expect(marks()).toHaveLength(2);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    expect(draft).not.toHaveBeenCalled();
  });

  it('drops a range if an in-place preview update removes its anchor', async () => {
    const preview = (data: string) => (
      <DelimitedTablePreview workspacePath="sales.csv" previewContent={data} />
    );
    await render(preview('City,Sales\nEast,8\nWest,3'));
    act(() =>
      host
        .querySelector<HTMLElement>('tr[data-index="1"] td[data-col="1"]')!
        .click(),
    );
    act(() => {
      host
        .querySelector('tr[data-index="0"] td[data-col="0"]')!
        .dispatchEvent(
          new MouseEvent('click', { bubbles: true, shiftKey: true }),
        );
    });
    await open();
    expect(marks()).toHaveLength(2);
    await render(preview('City,Sales\nEast,8'));
    expect(dialog()).toBeNull();
    expect(trigger()).toBeNull();
  });

  it('plots sorted filtered TSV records and closes on filter invalidation', async () => {
    await render(
      <DelimitedTablePreview
        workspacePath="sales.tsv"
        previewContent={
          'City\tSales\tFlag\nEast\t8\tok\nNorth\t1\tprivate\nWest\t3\tok'
        }
      />,
    );
    act(() =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="Sort by Sales"]')!
        .click(),
    );
    expect(trigger()).toBeNull();
    const search = (text: string) => {
      const input = host.querySelector('input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    search('ok');
    await open();
    expect(dialog()!.textContent).toContain('TSV sales.tsv');
    expect(marks()).toEqual([
      ['0', '4'],
      ['1', '2'],
    ]);
    search('missing');
    expect(dialog()).toBeNull();
    expect(trigger()).toBeNull();
  });
});
