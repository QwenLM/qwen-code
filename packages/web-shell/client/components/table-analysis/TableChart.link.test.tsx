// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTableChartHarness } from '../../test/tableChartHarness';
import { TableSelectionAction } from '../table-selection/TableSelectionAction';
import { TableAnalysisPanel } from './TableAnalysisPanel';

const h = createTableChartHarness();
beforeEach(() => h.setup());
afterEach(() => h.cleanup());
const action = () =>
  h.portal.querySelector<HTMLButtonElement>('[role=group] button');

it('checks the live draft and owner before either edit and never resamples', async () => {
  const editor = h.target.editor.current!;
  const insert = vi.fn();
  const value = vi.fn(h.selection.value);
  const selection = { ...h.selection, value, dataRevision: 'original' };
  await h.render(<TableSelectionAction selection={selection} />);
  await h.open();
  expect(h.dialog()!.textContent).toContain('first 5 rows');
  const click = () => act(() => action()!.click());
  click();
  editor.insertText = insert;
  for (const text of [' /help', ' !ls', ' ！ls']) {
    editor.getText = () => text;
    click();
  }
  editor.getText = () => 'retain';
  editor.isShellMode = () => true;
  click();
  editor.isShellMode = () => false;
  let current = true;
  h.target.isCurrent = () => current;
  await h.render(<TableSelectionAction selection={selection} />);
  current = false;
  click();
  current = true;
  h.target.enabled = false;
  click();
  h.target.enabled = true;
  h.target.scope = 'other';
  click();
  h.target.scope = 'workspace/session';
  selection.dataRevision = 'changed';
  click();
  selection.dataRevision = 'original';
  expect(insert).not.toHaveBeenCalled();
  expect(h.draft).not.toHaveBeenCalled();
  click();
  expect(h.draft).not.toHaveBeenCalled();
  insert.mockClear().mockImplementation((suffix: string) => {
    editor.getText = () => 'retain' + suffix;
  });
  await act(async () => action()!.click());
  expect(insert).toHaveBeenCalledExactlyOnceWith(
    '\nUse only the attached preview (E): Which values are missing and how might this affect analysis?',
    { position: 'end', suppressSessionSuggestion: true },
  );
  expect(h.draft).toHaveBeenCalledOnce();
  const [[tag]] = h.draft.mock.calls[0]!;
  expect(tag.serialized).toContain('"row":6,"values":[""]');
  expect(tag.serialized).not.toContain('East');
  expect(value).toHaveBeenCalledTimes(12);
});

it.each([
  { values: [null] },
  { values: [null, 'withheld'] },
  { values: [null, false, 0, '', 'NULL', 'withheld'] },
])('keeps typed result omissions in quick drafts %#', async ({ values }) => {
  const value = vi.fn((i: number) => values[i]!);
  const editor = h.target.editor.current!;
  let text = 'keep';
  editor.getText = () => text;
  editor.insertText = (suffix) => {
    text += suffix;
  };
  await h.render(
    <TableSelectionAction
      selection={{
        source: 'data-result/v1',
        result: { returnedRows: values.length },
        rowCount: values.length,
        columns: [0],
        sourceRow: (i) => i + 1,
        heading: () => 'Mixed',
        value,
      }}
    />,
  );
  await h.open();
  expect(action()!.textContent).toContain('Blanks');
  await act(async () => action()!.click());
  expect(text).toMatch(/^keep\nUse only/);
  const serialized = h.draft.mock.calls[0]![0][0].serialized;
  const data = JSON.parse(serialized.slice(serialized.indexOf('{')));
  expect(data.rows.map((r: { values: unknown[] }) => r.values[0])).toEqual(
    values.slice(0, -1),
  );
  expect(data.omitted.rows).toBe(1);
  expect(data.result.returnedRows).toBe(values.length);
  expect(value).toHaveBeenCalledTimes(values.length);
});

it('links a moving range to a pinned plot but never drafts stale data', async () => {
  h.target.analysis = {
    Panel: TableAnalysisPanel,
    destination: h.portal,
    dismiss: { current: undefined },
  };
  const locate = vi.fn();
  const show = (startRow: number, rowCount: number, revision = 'v1') =>
    h.render(
      <TableSelectionAction
        viewColumns={[2, 0, 4]}
        locate={locate}
        selection={{
          ...h.selection,
          source: 'Markdown',
          startRow,
          rowCount,
          dataRevision: rowCount > 1 ? `${revision}:${startRow}` : undefined,
          viewRevision: () => revision,
        }}
      />,
    );
  await show(4, 4);
  await h.open();
  await act(async () => h.move()!.click());
  expect(action()).not.toBeNull();
  expect(
    h.panel()!.querySelector('[title="Save chart as SVG"]'),
  ).not.toBeNull();
  await show(5, 1);
  expect(action()).toBeNull();
  expect(
    h
      .panel()!
      .querySelector(
        '[title="Save chart as SVG"], [data-web-shell-analysis-report]',
      ),
  ).toBeNull();
  const selected = () =>
    Array.from(h.portal.querySelectorAll('[data-table-highlighted]'), (node) =>
      node.getAttribute('data-web-shell-chart-point'),
    );
  expect(selected()).toEqual(['1']);
  await show(6, 3);
  expect(selected()).toEqual(['2', '3']);
  await show(9, 1);
  expect(selected()).toEqual([]);
  await show(9, 1, 'v2');
  expect(h.panel()).toBeNull();
  expect(h.draft).not.toHaveBeenCalled();
});

it.each([
  { point: 0, row: 7, filtered: false },
  { point: 2, row: 4, filtered: true },
])(
  'locates original row $row and the active measure with repeated labels',
  async ({ point, row, filtered }) => {
    const locate = vi.fn();
    const indices = filtered ? [1, 2, 3] : [0, 1, 2, 3];
    await h.render(
      <TableSelectionAction
        selection={{
          ...h.selection,
          rowCount: indices.length,
          sourceRow: (i) => h.selection.sourceRow(indices[i]!),
          value: (i, c) => h.selection.value(indices[i]!, c),
          filtered,
          sort: filtered ? 'Value ascending' : undefined,
          locate,
        }}
      />,
    );
    await h.open();
    h.choose(h.dialog()!.querySelectorAll('select')[1]!, '4');
    act(() =>
      h
        .dialog()!
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-chart-point="${point}"]`,
        )!
        .click(),
    );
    await act(async () =>
      h
        .dialog()!
        .querySelector<HTMLButtonElement>('[data-web-shell-chart-locate]')!
        .click(),
    );
    await vi.waitFor(() =>
      expect(locate).toHaveBeenCalledExactlyOnceWith(row, 4),
    );
    expect(h.dialog()).toBeNull();
    expect(h.draft).not.toHaveBeenCalled();
  },
);
