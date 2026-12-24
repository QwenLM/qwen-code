// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WEB_SHELL_LANGUAGES } from '../../i18n-language';
import { InteractionBlockContext } from '../../interactionBlockContext';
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
  portalRoot: HTMLElement = portal,
) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <TableComposerProvider value={target}>
            {content}
          </TableComposerProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    ),
  );
}
async function open() {
  act(() => trigger()!.focus());
  await act(async () => trigger()!.click());
  expect(dialog()).not.toBeNull();
}
async function pressEscape() {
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
}
async function expectFocus(element: Element | null) {
  await vi.waitFor(() => expect(document.activeElement).toBe(element));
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
    expect(trigger()!.getAttribute('aria-label')).toBe('Chart');
    expect(trigger()!.querySelector('span')?.textContent).toBe('Chart');
    await open();
    expect(marks()).toEqual([
      ['0', '7'],
      ['1', '6'],
      ['2', '2'],
      ['3', '4'],
    ]);
    expect(dialog()!.querySelectorAll('bdi[title="East"]')).toHaveLength(4);
    const baseline = dialog()!.querySelector('svg line[x2="100%"]')!;
    expect(baseline.getAttribute('y1')).toBe('50%');
    expect(baseline.getAttribute('y2')).toBe('50%');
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

  it('uses a zero baseline for all-positive values', async () => {
    await render(
      <TableChart
        selection={{
          source: 'CSV',
          path: 'positive.csv',
          columns: [0, 1],
          rowCount: 2,
          heading: (c) => ['Label', 'Amount'][c]!,
          sourceRow: (i) => i + 2,
          value: (i, c) => (c === 0 ? ['A', 'B'][i]! : ['2', '4'][i]!),
        }}
      />,
    );
    expect(host.querySelector('svg line[x2="100%"]')!.getAttribute('y1')).toBe(
      '95%',
    );
    const bars = [...host.querySelectorAll('rect')];
    expect(
      bars.map((b) => [b.getAttribute('y'), b.getAttribute('height')]),
    ).toEqual([
      ['50%', '45%'],
      ['5%', '90%'],
    ]);
  });

  it('draws all-negative bars down from zero at the top', async () => {
    await render(
      <TableChart
        selection={{
          ...selection,
          columns: [2, 0],
          rowCount: 2,
          value: (i, c) => (c === 0 ? String(-1 - i) : 'East'),
        }}
      />,
    );
    const baseline = host.querySelector('svg line[x2="100%"]')!;
    expect(baseline.getAttribute('y1')).toBe('5%');
    expect(baseline.getAttribute('y2')).toBe('5%');
    expect(
      [...host.querySelectorAll('rect')].map((bar) => [
        bar.getAttribute('y'),
        bar.getAttribute('height'),
      ]),
    ).toEqual([
      ['5%', '45%'],
      ['5%', '90%'],
    ]);
  });

  it('discloses column-only omissions even when no rows are omitted', async () => {
    await render(
      <TableChart
        selection={{
          ...selection,
          rowCount: 2,
          columns: Array.from({ length: 23 }, (_, i) => i),
          heading: (c) => `H${c}`,
          value: (i, c) => String(c + i + 1),
        }}
      />,
    );
    expect(host.textContent).toContain('First 2 × 20');
    expect(host.textContent).toContain('Omitted: 0 rows, 3 columns');
  });

  it('defaults to the numeric column with the most valid values', async () => {
    await render(
      <TableChart
        selection={{
          ...selection,
          columns: [0, 1],
          rowCount: 2,
          heading: (c) => ['Partial', 'Complete'][c]!,
          sourceRow: (i) => i + 1,
          value: (i, c) =>
            c === 0 ? (i === 0 ? '1' : 'missing') : String(i + 2),
        }}
      />,
    );
    const [, measure] = host.querySelectorAll('select');
    expect(measure!.value).toBe('1');
    expect(host.querySelectorAll('svg [data-selection-index]')).toHaveLength(2);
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
    await render();
    expect(dialog()).toBeNull();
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
      host.setAttribute('inert', '');
    });
    expect(dialog()).toBeNull();
    host.removeAttribute('inert');
    await render();
    expect(dialog()).toBeNull();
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
    await pressEscape();
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    await expectFocus(trigger());
    expect(draft).not.toHaveBeenCalled();
  });

  it('keeps fullscreen open and restores chart trigger focus on Escape', async () => {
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
    act(() =>
      host
        .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')!
        .click(),
    );
    expect(portal.querySelector('[role="dialog"]')).not.toBeNull();
    const grid = portal.querySelector<HTMLElement>('[aria-description]')!;
    for (const key of ['Enter', 'ArrowDown', 'ArrowRight']) {
      act(() => {
        grid.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            shiftKey: key !== 'Enter',
            bubbles: true,
          }),
        );
      });
    }
    const fullscreenTrigger = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-table-chart-trigger]',
    )!;
    expect(fullscreenTrigger).not.toBeNull();
    act(() => {
      fullscreenTrigger.focus();
      fullscreenTrigger.click();
    });
    expect(
      portal.querySelector('[data-web-shell-table-chart-dialog]'),
    ).not.toBeNull();
    expect(portal.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    await pressEscape();
    expect(
      portal.querySelector('[data-web-shell-table-chart-dialog]'),
    ).toBeNull();
    expect(
      portal.querySelector('button[aria-label="Exit fullscreen"]'),
    ).not.toBeNull();
    await expectFocus(fullscreenTrigger);
  });

  it('registers and releases the interaction blocker while the chart is open', async () => {
    const release = vi.fn();
    const register = vi.fn(() => release);
    await render(
      <InteractionBlockContext.Provider value={register}>
        <TableSelectionAction selection={selection} />
      </InteractionBlockContext.Provider>,
    );
    expect(register).not.toHaveBeenCalled();
    await open();
    expect(register).toHaveBeenCalledTimes(1);
    await pressEscape();
    expect(dialog()).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('samples once on open and keeps its observer across parent rerenders', async () => {
    const value = vi.fn(selection.value);
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const content = () => (
      <TableSelectionAction selection={{ ...selection, value }} />
    );
    const rerender = async () => {
      target = { ...target, isCurrent: () => true };
      await render(content());
    };
    await rerender();
    expect(value).not.toHaveBeenCalled();
    await open();
    const sampled = value.mock.calls.length;
    const observed = observe.mock.calls.length;
    expect(sampled).toBeGreaterThan(0);
    await rerender();
    await rerender();
    expect(dialog()).not.toBeNull();
    expect(value).toHaveBeenCalledTimes(sampled);
    expect(observe).toHaveBeenCalledTimes(observed);
  });

  it('wraps Tab focus inside a shadow-root portal', async () => {
    const shadowHost = document.createElement('div');
    document.body.append(shadowHost);
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const shadowPortal = document.createElement('div');
    shadowRoot.append(shadowPortal);
    const originalPortal = portal;
    portal = shadowPortal;
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
      function (this: HTMLElement) {
        if (
          this.style.display === 'none' ||
          !this.matches('a[href], button, input, select, textarea, [tabindex]')
        )
          return [] as unknown as DOMRectList;
        return [
          {
            x: 0,
            y: 0,
            width: 1,
            height: 1,
            top: 0,
            right: 1,
            bottom: 1,
            left: 0,
            toJSON: () => ({}),
          },
        ] as unknown as DOMRectList;
      },
    );
    try {
      await render(
        <TableSelectionAction selection={selection} />,
        shadowPortal,
      );
      await open();
      const panel = dialog()!;
      expect(panel.getRootNode()).toBe(shadowRoot);
      const tabbables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'a[href], button, input, select, textarea, [tabindex]',
        ),
      ).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled'));
      const first = tabbables[0]!;
      const last = tabbables[tabbables.length - 1]!;
      expect(first).not.toBe(last);
      const hidden = document.createElement('button');
      hidden.style.display = 'none';
      const disabled = document.createElement('button');
      disabled.disabled = true;
      const skipped = document.createElement('button');
      skipped.tabIndex = -1;
      panel.prepend(hidden, disabled, skipped);
      act(() => last.focus());
      expect(shadowRoot.activeElement).toBe(last);
      const forward = new KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        last.dispatchEvent(forward);
      });
      expect(forward.defaultPrevented).toBe(true);
      expect(shadowRoot.activeElement).toBe(first);
      const backward = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        first.dispatchEvent(backward);
      });
      expect(backward.defaultPrevented).toBe(true);
      expect(shadowRoot.activeElement).toBe(last);
    } finally {
      portal = originalPortal;
      shadowHost.remove();
    }
  });

  it('closes when checkVisibility reports the trigger hidden', async () => {
    await render();
    const button = trigger()!;
    let visible = true;
    Object.defineProperty(button, 'checkVisibility', {
      configurable: true,
      value: () => visible,
    });
    await open();
    visible = false;
    await act(async () => {
      host.style.opacity = '0.9';
    });
    expect(dialog()).toBeNull();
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

  it('drops a range if an in-place preview update removes its column anchor', async () => {
    const preview = (data: string) => (
      <DelimitedTablePreview workspacePath="sales.csv" previewContent={data} />
    );
    await render(preview('City,Sales,Extra\nEast,8,3\nWest,3,4'));
    act(() =>
      host
        .querySelector<HTMLElement>('tr[data-index="1"] td[data-col="2"]')!
        .click(),
    );
    act(() => {
      host
        .querySelector('tr[data-index="0"] td[data-col="1"]')!
        .dispatchEvent(
          new MouseEvent('click', { bubbles: true, shiftKey: true }),
        );
    });
    await open();
    expect(marks()).toHaveLength(2);
    await render(preview('City,Sales\nEast,8\nWest,3'));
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
    act(() =>
      dialog()!
        .querySelector<HTMLButtonElement>('button[aria-pressed=false]')!
        .click(),
    );
    expect(dialog()!.querySelectorAll('svg circle')).toHaveLength(2);
    search('East');
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    await open();
    expect(
      dialog()!.querySelector<HTMLButtonElement>('button[aria-pressed=true]')!
        .textContent,
    ).toBe('Bar');
    expect(marks()).toEqual([['0', '2']]);
    search('West');
    expect(dialog()).toBeNull();
    expect(trigger()).not.toBeNull();
    await open();
    expect(marks()).toEqual([['0', '4']]);
    await pressEscape();
    search('missing');
    expect(dialog()).toBeNull();
    expect(trigger()).toBeNull();
  });

  it('remounts when a non-empty filter, sort, filter list, columns or row count changes', async () => {
    const base: TableSelection = {
      ...selection,
      filtered: true,
      search: 'East',
    };
    const content = (patch: Partial<TableSelection>) => (
      <TableSelectionAction selection={{ ...base, ...patch }} />
    );
    await render(content({}));
    await open();
    for (const patch of [
      { search: 'West' },
      { search: 'West', sort: 'A asc' },
      { search: 'West', sort: 'A asc', filters: ['A: X'] },
      {
        search: 'West',
        sort: 'A asc',
        filters: ['A: X'],
        columns: [0, 1],
      },
      {
        search: 'West',
        sort: 'A asc',
        filters: ['A: X'],
        columns: [0, 1],
        rowCount: 3,
      },
    ] satisfies Partial<TableSelection>[]) {
      await render(content(patch));
      expect(dialog()).toBeNull();
      expect(trigger()).not.toBeNull();
      await open();
    }
  });
});
