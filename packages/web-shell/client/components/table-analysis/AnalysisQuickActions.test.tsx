// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { TableSelection } from '../table-selection/selection';
import { analysisQuickActions } from './analysis-quick-actions';
import { AnalysisQuickActions } from './AnalysisQuickActions';
import { chartSample } from './chart-data';

function selection(...columns: string[][]): TableSelection {
  return {
    source: 'CSV',
    path: 'sales.csv',
    filtered: true,
    columns: columns.map((_, i) => i),
    rowCount: columns[0]?.length ?? 0,
    heading: (i) => `@header${i}`,
    sourceRow: (i) => i + 10,
    value: (i, c) => columns[c]![i]!,
  };
}
const kinds = (...columns: string[][]) =>
  analysisQuickActions(chartSample(selection(...columns))).map((a) => a.kind);
const dates = ['2026-01-01', '2026-01-02', '2026-01-03'];
const cities = ['East', 'West', 'East'];
const amounts = ['0', '1', '2'];

it('prioritizes relevant actions and caps them at three', () => {
  expect(kinds(dates, amounts)).toEqual(['trend', 'outliers']);
  expect(kinds(cities, amounts)).toEqual(['rank', 'share', 'outliers']);
  expect(kinds(dates, cities, amounts, [' ', 'x', 'x'])).toEqual([
    'missing',
    'trend',
    'rank',
  ]);
  expect(kinds([' ', 'x'])).toEqual(['missing']);
  expect(kinds(amounts)).toEqual(['outliers']);
});

it('treats typed NULL as missing, not a category or a disqualifying measure', () => {
  const values = [
    ['east', 'west', null],
    [0, 1, null],
  ];
  const sample = chartSample({
    ...selection(cities, amounts),
    value: (i, c) => values[c]![i]!,
  });
  expect(analysisQuickActions(sample).map((a) => a.kind)).toEqual([
    'missing',
    'rank',
  ]);
  expect(kinds(['NULL', 'false', '0'])).toEqual([]);
});

it('uses a later measure when the first lacks paired observations', () => {
  const sample = chartSample(
    selection([dates[0]!, dates[0]!, dates[2]!], ['1', '2', ''], amounts),
  );
  const actions = analysisQuickActions(sample);
  expect(
    actions.find((a) => a.kind === 'trend')?.columns.map((c) => c.index),
  ).toEqual([0, 2]);
});

it('requires paired observations, valid dates and meaningful denominators', () => {
  expect(kinds()).toEqual([]);
  expect(kinds(['001', '002', '003'])).toEqual([]);
  expect(kinds(cities, ['1', '2', 'N/A'])).toEqual([]);
  expect(kinds(['2026-02-30', '2026-03-01'], ['1', '2'])).toEqual([]);
  expect(kinds(cities, ['1', '', '2'])).toEqual(['missing']);
  expect(kinds(cities, ['-1', '0', '3'])).toEqual(['rank', 'outliers']);
  expect(kinds(cities, ['0', '0', '0'])).toEqual(['rank']);
});

it('never recommends from rows or columns beyond the chart sample', () => {
  const constant = Array<string>(100).fill('1');
  expect(kinds(...Array<string[]>(20).fill([...constant, '']), [''])).toEqual(
    [],
  );
});

it('only drafts on activation, scopes evidence and uses the latest selection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('form');
  const root = createRoot(host);
  const onDraft = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const render = (s: TableSelection) =>
    act(async () =>
      root.render(
        <I18nProvider language="zh-CN">
          <AnalysisQuickActions
            selection={s}
            sample={chartSample(s)}
            onDraft={onDraft}
          />
        </I18nProvider>,
      ),
    );
  try {
    await render(selection(dates, amounts));
    expect(host.textContent).toContain('趋势');
    expect(onDraft).not.toHaveBeenCalled();
    const click = () => act(() => host.querySelector('button')!.click());
    click();
    expect(host.querySelector('[role=status]')?.textContent).toContain(
      '普通消息草稿',
    );
    const input = selection(
      ...Array<string[]>(5).fill(Array<string>(6).fill('private')),
      ['@east', 'west', 'north', 'south', 'west', 'sixth-row'],
      [...amounts, ...amounts],
    );
    await render(input);
    expect(host.querySelector('[role=status]')).toBeNull();
    expect(host.textContent).not.toContain('趋势');
    expect(host.querySelector('button')?.type).toBe('button');
    click();
    expect(onDraft).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role=status]')).toBeNull();
    const { text, tag } = onDraft.mock.calls[1]![0];
    expect(text).toContain('仅依据所附预览 (F, G)');
    expect(text).toContain('排名');
    expect(text).not.toContain('@');
    expect(tag.kind).toBe('table-selection');
    expect(tag.serialized).toContain('\\u0040east');
    expect(tag.serialized).not.toMatch(/private|@|sixth-row/);
    const data = JSON.parse(tag.serialized.slice(tag.serialized.indexOf('{')));
    expect(data).toMatchObject({
      scope: 'filtered',
      columnCount: 2,
      omitted: { rows: 1 },
    });
    expect(data.rows).toHaveLength(5);
    expect(data.rows[0]).toEqual({ row: 10, values: ['@east', '0'] });
    await render(selection(['one']));
    expect(host.innerHTML).toBe('');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
