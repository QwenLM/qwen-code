// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTableChartHarness } from '../../test/tableChartHarness';
import { TableSelectionAction } from '../table-selection/TableSelectionAction';
import { TableAnalysisPanel } from './TableAnalysisPanel';
import { chartSample } from './chart-data';

const h = createTableChartHarness();
beforeEach(() => {
  h.setup();
  h.target.analysis = {
    Panel: TableAnalysisPanel,
    destination: h.portal,
    dismiss: { current: undefined },
  };
});
afterEach(() => h.cleanup());
const report = () =>
  h.portal.querySelector('[data-web-shell-analysis-report]')!;
const click = async (selector: string, index = 0) => {
  await act(async () =>
    report().querySelectorAll<HTMLElement>(selector)[index]!.click(),
  );
};
async function open() {
  await h.render();
  await h.open();
  await act(async () => h.move()!.click());
  await click('button');
}
function preview() {
  const frame = report().querySelector('iframe')!;
  expect(frame.getAttribute('sandbox')).toBe('');
  const parser = new DOMParser();
  const inner = parser
    .parseFromString(frame.srcdoc, 'text/html')
    .querySelector('iframe')!;
  return parser.parseFromString(inner.srcdoc, 'text/html');
}
it('rejects a live table change while adding a snapshot', async () => {
  const add = vi.fn();
  h.target.openReport = add;
  let changed = false;
  const selection = {
    ...h.selection,
    value: (i: number, c: number) =>
      changed && c === 2 ? 'Changed' : h.selection.value(i, c),
  };
  await h.render(<TableSelectionAction selection={selection} />);
  await h.open();
  await act(async () => h.move()!.click());
  await click('button');
  await click('input');
  const button = [...report().querySelectorAll('button')].find(
    (b) => b.textContent === 'Add to session report',
  )!;
  await act(async () => {
    button.click();
    changed = true;
  });
  expect(add).not.toHaveBeenCalled();
  changed = false;
  await act(async () => button.click());
  expect(add).toHaveBeenCalledOnce();
});
it('allows an explicit report capture without enabling composer actions', async () => {
  const add = vi.fn();
  h.target.enabled = false;
  h.target.openReport = add;
  await open();
  expect(h.host.querySelector('[data-table-add]')).toBeNull();
  await click('input');
  await click('button', 2);
  expect(add).toHaveBeenCalledOnce();
  expect(h.draft).not.toHaveBeenCalled();
});
it('freezes only plotted columns, excluding point metadata, hidden DOM and unrelated sample values', async () => {
  await open();
  const point = h.panel()!.querySelector('[data-web-shell-chart-point]')!;
  const hidden = document.createElement('span');
  hidden.hidden = true;
  hidden.textContent = 'SECRET';
  point.append(hidden);
  await click('input', 1);
  const select = h
    .panel()!
    .querySelectorAll<HTMLSelectElement>(
      '[data-web-shell-table-chart] select',
    )[1]!;
  act(() => {
    select.value = '4';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('button', 1);
  const doc = preview();
  expect(doc.body.textContent).toContain('Value');
  expect(doc.body.textContent).not.toMatch(/SECRET|Delta|orders.csv/);
  expect(doc.querySelector('table,[data-source-row],script')).toBeNull();
  expect(doc.querySelectorAll('rect')).toHaveLength(4);
  expect(doc.querySelectorAll('circle')).toHaveLength(1);
  expect(h.draft).not.toHaveBeenCalled();
});
it.each(['Line', 'Histogram'])(
  'captures %s without relying on one button per source row',
  async (mode) => {
    await open();
    const chart = h.panel()!.querySelector('[data-web-shell-table-chart]')!;
    act(() =>
      Array.from(chart.querySelectorAll('button'))
        .find((b) => b.textContent === mode)!
        .click(),
    );
    if (mode === 'Line') {
      h.choose(chart.querySelectorAll('select')[2]!, '4');
      h.choose(chart.querySelectorAll('select')[3]!, 'percent');
    }
    await click('input', 1);
    expect(report().querySelector('[role="alert"]')).toBeNull();
    await click('button', 1);
    const doc = preview();
    expect(doc.querySelector('table')).toBeNull();
    expect(doc.querySelector('svg')!.textContent).toContain(
      'Analysis sample: First 4 × 3',
    );
    if (mode === 'Line') {
      expect(doc.querySelectorAll('circle')).toHaveLength(7);
      expect(doc.querySelectorAll('line[stroke-dasharray="6 4"]')).toHaveLength(
        1,
      );
      expect(doc.body.textContent).toContain('300.00%');
    } else {
      expect(doc.body.textContent).toContain('[-2, 0)');
      expect(doc.body.textContent).not.toContain('East');
    }
  },
);

it('escapes selected cells and headings without serializing result metadata or omitted rows', async () => {
  const selection = {
    ...h.selection,
    source: 'data-result/v1' as const,
    result: { returnedRows: 101, source: 'SELECT private', resultId: 'SECRET' },
    rowCount: 101,
    previewTruncated: true,
    sourceRow: (i: number) => i + 1,
    heading: () => '<img src=x>',
    value: (i: number) => (i === 100 ? 'hidden' : '</td><script>&'),
  };
  await h.render(<TableSelectionAction selection={selection} />);
  await h.open();
  await act(async () => h.move()!.click());
  await click('button');
  await click('input');
  await click('button', 1);
  const doc = preview();
  expect(doc.querySelectorAll('tbody tr')).toHaveLength(100);
  expect(doc.querySelector('td')!.textContent).toBe('</td><script>&');
  expect(doc.querySelector('script,img,svg')).toBeNull();
  expect(doc.body.textContent).toContain('Result truncated');
  expect(doc.body.textContent).toContain('Omitted: 1 rows');
  expect(doc.documentElement.outerHTML).not.toMatch(
    /SELECT private|SECRET|hidden|orders.csv/,
  );
});
it('distinguishes missing result values from literal NULL in the table and plotted dimension', async () => {
  const selection = {
    ...h.selection,
    source: 'data-result/v1' as const,
    result: { returnedRows: 4 },
    value: (i: number, c: number) =>
      c === 2 ? (i === 0 ? null : 'NULL') : h.selection.value(i, c),
  };
  await h.render(<TableSelectionAction selection={selection} />);
  await h.open();
  await act(async () => h.move()!.click());
  await click('button');
  await click('input');
  await click('input', 1);
  await click('button', 1);
  const doc = preview();
  const cells = doc.querySelectorAll('tbody tr td:first-child');
  expect(cells[0]!.querySelector('i')?.textContent).toBe('∅ NULL');
  expect(cells[1]!.querySelector('i')).toBeNull();
  expect(cells[1]!.textContent).toContain('NULL');
  const labels = doc.querySelector('svg')!.textContent;
  expect(labels).toContain('#7 · 1 · ∅ NULL');
  expect(labels).toContain('#6 · -2 · NULL');
  expect(
    doc
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute('content'),
  ).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  );
});
it('does not export an unpaired scatter coordinate or unrelated column', async () => {
  await h.render(
    <TableSelectionAction
      selection={{
        ...h.selection,
        value: (i, c) =>
          c === 0 && i === 1 ? 87654321 : h.selection.value(i, c),
      }}
    />,
  );
  await h.open();
  await act(async () => h.move()!.click());
  act(() =>
    Array.from(h.panel()!.querySelectorAll('button'))
      .find((b) => b.textContent === 'Scatter')!
      .click(),
  );
  await click('button');
  await click('input', 1);
  await click('button', 1);
  const doc = preview();
  expect(doc.querySelectorAll('circle')).toHaveLength(3);
  expect(doc.documentElement.outerHTML).not.toMatch(
    /87654321|East|orders.csv|data-source-row/,
  );
});

it('exports a conclusion alone without source or sample data', async () => {
  await open();
  const note = report().querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(note, '<img src="https://invalid.example">');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('button', 1);
  const doc = preview();
  expect(doc.body.textContent).toContain('<img src="https://invalid.example">');
  expect(doc.body.textContent).not.toMatch(
    /CSV|orders.csv|East|Delta|Analysis sample/,
  );
  expect(doc.querySelector('svg,table,img,script')).toBeNull();
});

it('keeps typed report state when the live range is temporarily stale', async () => {
  const sample = chartSample(h.selection);
  const close = vi.fn();
  let allowed = true;
  const render = () =>
    h.render(
      <TableAnalysisPanel
        destination={h.portal}
        preview={false}
        closeRef={{ current: null }}
        sample={sample}
        source={h.selection.source}
        canReport={() => allowed}
        snapshot={() => '<svg xmlns="http://www.w3.org/2000/svg"></svg>'}
        valid
        onInvalidate={vi.fn()}
        onClose={close}
        onCloseAutoFocus={() => {}}
      >
        {null}
      </TableAnalysisPanel>,
    );
  await render();
  await act(async () => {
    [...h.portal.querySelectorAll('button')]
      .find((button) => button.textContent === 'Analysis report')!
      .click();
  });
  const note = () => report().querySelector('textarea') as HTMLTextAreaElement;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(note(), 'Keep this conclusion');
    note().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(note().value).toBe('Keep this conclusion');
  allowed = false;
  await render();
  expect(report()).toBeNull();
  allowed = true;
  await render();
  expect(note().value).toBe('Keep this conclusion');
});

it('closes on Escape from report inputs but keeps the conclusion textarea', async () => {
  const sample = chartSample(h.selection);
  const close = vi.fn();
  await h.render(
    <TableAnalysisPanel
      destination={h.portal}
      preview={false}
      closeRef={{ current: null }}
      sample={sample}
      source={h.selection.source}
      canReport={() => true}
      snapshot={() => '<svg xmlns="http://www.w3.org/2000/svg"></svg>'}
      valid
      onInvalidate={vi.fn()}
      onClose={close}
      onCloseAutoFocus={() => {}}
    >
      {null}
    </TableAnalysisPanel>,
  );
  await act(async () => {
    [...h.portal.querySelectorAll('button')]
      .find((button) => button.textContent === 'Analysis report')!
      .click();
  });
  const checkbox = report().querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  )!;
  act(() => {
    checkbox.focus();
    checkbox.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(close).toHaveBeenCalledOnce();
  close.mockClear();
  const note = report().querySelector('textarea')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(note, 'Keep this draft');
    note.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => {
    note.focus();
    note.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(close).not.toHaveBeenCalled();
  expect(
    (report().querySelector('textarea') as HTMLTextAreaElement).value,
  ).toBe('Keep this draft');
});

it.each(['session', 'revoked', 'download'])(
  'drops report on %s',
  async (mode) => {
    const current = vi.fn(() => true);
    h.target.isCurrent = current;
    await open();
    await click('input');
    await click('button', 1);
    expect(preview().querySelector('table')).not.toBeNull();
    const create = vi.fn();
    vi.stubGlobal(
      'URL',
      class extends URL {
        static override createObjectURL = create;
      },
    );
    if (mode === 'download') {
      current.mockReturnValue(false);
      act(() =>
        h
          .panel()!
          .querySelector<HTMLButtonElement>('[title="Save chart as SVG"]')!
          .click(),
      );
      expect(create).not.toHaveBeenCalled();
      await click('button', 2);
    } else {
      if (mode === 'session') h.target.scope = 'other';
      else h.target.enabled = false;
      await h.render();
    }
    expect(create).not.toHaveBeenCalled();
    expect(report()).toBeNull();
  },
);
