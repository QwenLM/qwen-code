// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DelimitedTablePreview from '../artifacts/DelimitedTablePreview';
import { EnhancedMarkdownTable } from '../messages/EnhancedMarkdownTable';
import { TableSelectionAction } from '../table-selection/TableSelectionAction';
import { TableAnalysisPanel } from './TableAnalysisPanel';
import { createTableChartHarness } from '../../test/tableChartHarness';
import * as profiles from './column-profile';

const h = createTableChartHarness();
const profileToggle = () =>
  h.portal.querySelector<HTMLButtonElement>(
    '[data-web-shell-column-profile-toggle]',
  );
const enableDock = () => {
  h.target.analysis = {
    Panel: TableAnalysisPanel,
    destination: h.portal,
    dismiss: { current: undefined },
  };
};

beforeEach(() => h.setup());
afterEach(() => h.cleanup());

it('does not infer a file total from an externally supplied CSV', async () => {
  await h.render(
    <DelimitedTablePreview
      workspacePath="orders.csv"
      previewContent={'Team,Count\nEast,2\nEast,5\nWest,8'}
    />,
  );
  const search = h.host.querySelector('input[type="search"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(search, 'East');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await h.open();
  expect(h.dialog()!.textContent).toContain(
    'Total rows: unknown · Preview rows: 3 · Filtered rows 2 × 2',
  );
  expect(h.dialog()!.textContent).not.toContain('File preview truncated');
});

it.each(['returnedRows', 'filteredRows'] as const)(
  'retires a same-size panel when only %s changes',
  async (field) => {
    enableDock();
    const selection = { ...h.selection, returnedRows: 150, filteredRows: 12 };
    await h.render(<TableSelectionAction selection={selection} />);
    await h.open();
    await act(async () => h.move()!.click());
    expect(h.panel()).not.toBeNull();
    await h.render(
      <TableSelectionAction
        selection={{ ...selection, [field]: selection[field] + 1 }}
      />,
    );
    expect(h.panel()).toBeNull();
  },
);

it('keeps preview truncation distinct from clipping a filtered subset', async () => {
  const selection = {
    ...h.selection,
    totalRows: 900,
    returnedRows: 150,
    previewTruncated: true,
    filteredRows: 12,
  };
  await h.render(
    <TableSelectionAction selection={selection} />,
    h.portal,
    'zh-CN',
  );
  await h.open();
  const text = h.portal.textContent;
  for (const label of [
    '总行数: 900',
    '预览行数: 150',
    '文件预览已截断',
    '筛选结果: 12',
    '选区 4 × 3',
    '分析样本: 4 × 3',
    '上限: 取前 100 行, 20 列',
  ])
    expect(text).toContain(label);
  expect(text).not.toContain('已省略');
  await h.render(
    <TableSelectionAction selection={{ ...selection, totalRows: 901 }} />,
    h.portal,
    'zh-CN',
  );
  expect(h.dialog()).toBeNull();
});

it('keeps a single Markdown column on equivalent replay, not on replacement', async () => {
  enableDock();
  const show = (team: string) =>
    h.render(
      <EnhancedMarkdownTable>
        <thead>
          <tr>
            <th>ID</th>
            <th>Team</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>1</td>
            <td>East</td>
          </tr>
          <tr>
            <td>2</td>
            <td>{team}</td>
          </tr>
        </tbody>
      </EnhancedMarkdownTable>,
    );
  await show('East');
  const grid = h.host.querySelector('[aria-description]')!;
  for (const key of ['Enter', 'ArrowRight', 'ArrowDown']) {
    act(() => {
      grid.dispatchEvent(
        new KeyboardEvent('keydown', {
          key,
          shiftKey: key === 'ArrowDown',
          bubbles: true,
        }),
      );
    });
  }
  expect(h.trigger()).toBeNull();
  const stats = () =>
    h.host.querySelector<HTMLButtonElement>(
      '[data-web-shell-profile-trigger]',
    )!;
  act(() => stats().click());
  const panel = h.panel()!;
  expect(panel.querySelector('select')!.selectedOptions[0]!.text).toBe(
    'B · Team',
  );
  expect(panel.textContent).toContain('Selection 2 × 1');
  expect(panel.querySelector('[data-web-shell-table-chart]')).toBeNull();
  const column = panel.querySelector('select')!;
  column.focus();
  await show('East');
  expect(h.panel()).toBe(panel);
  expect(document.activeElement).toBe(column);
  await show('West');
  expect(h.panel()).toBeNull();
  expect(h.draft).not.toHaveBeenCalled();
});

it('opens statistics for a single text column without enabling Chart', async () => {
  enableDock();
  const selection = {
    ...h.selection,
    columns: [2],
    value: vi.fn(h.selection.value),
  };
  const show = () => h.render(<TableSelectionAction selection={selection} />);
  const stats = () =>
    h.host.querySelector<HTMLButtonElement>('[data-web-shell-profile-trigger]');
  await show();
  expect(h.trigger()).toBeNull();
  expect(selection.value).not.toHaveBeenCalled();
  await act(async () => stats()!.click());
  expect(h.dialog()).toBeNull();
  expect(h.panel()!.querySelector('select')!.selectedOptions[0]!.text).toBe(
    'C · Team',
  );
  expect(
    Array.from(
      h.panel()!.querySelectorAll('dl dd'),
      (node) => node.textContent,
    ),
  ).toEqual(['0 / 4 · 0%', '1', '3', '0 / 4 · 0%']);
  expect(h.panel()!.querySelector('[data-web-shell-table-chart]')).toBeNull();
  expect(selection.value).toHaveBeenCalledTimes(4);
  expect(h.draft).not.toHaveBeenCalled();
  act(() => profileToggle()!.click());
  act(() => stats()!.click());
  expect(profileToggle()!.getAttribute('aria-expanded')).toBe('true');
  h.target.analysis = undefined;
  await show();
  expect(h.panel()).toBeNull();
  expect(stats()).toBeNull();
});

it('gates direct entry and rechecks ownership before sampling', async () => {
  enableDock();
  const value = vi.fn(h.selection.value);
  const selection = { ...h.selection, value };
  const stats = () =>
    h.host.querySelector<HTMLButtonElement>('[data-web-shell-profile-trigger]');
  for (const invalid of [
    { ...selection, source: 'XLSX' as const },
    { ...selection, rowCount: 0 },
    { ...selection, columns: [] },
  ]) {
    await h.render(<TableSelectionAction selection={invalid} />);
    expect(stats()).toBeNull();
  }
  await h.render(
    <TableSelectionAction selection={selection} onAdded={vi.fn()} />,
  );
  expect(stats()).toBeNull();
  expect(h.trigger()).not.toBeNull();
  h.target.analysis!.destination = 'preview';
  await h.render(
    <TableSelectionAction selection={{ ...selection, source: 'Markdown' }} />,
  );
  expect(stats()).toBeNull();
  expect(h.trigger()).not.toBeNull();
  enableDock();
  let current = true;
  h.target.isCurrent = () => current;
  const show = () =>
    h.render(<TableSelectionAction selection={selection} />, h.portal, 'zh-CN');
  await show();
  expect(stats()!.getAttribute('aria-label')).toBe('列统计');
  current = false;
  act(() => stats()!.click());
  expect(value).not.toHaveBeenCalled();
  current = true;
  act(() => stats()!.click());
  expect(profileToggle()!.getAttribute('aria-expanded')).toBe('true');
  current = false;
  await show();
  expect(h.panel()).toBeNull();
});

it('profiles only the bounded sample on demand even without measures', async () => {
  enableDock();
  const value = vi.fn((i: number, c: number) => {
    if (i >= 100 || c >= 20) throw new Error('outside the sample');
    return c === 19 ? ' ' : '007';
  });
  await h.render(
    <TableSelectionAction
      selection={{
        ...h.selection,
        value,
        rowCount: 101,
        previewTruncated: true,
        columns: Array.from({ length: 21 }, (_, i) => i),
        heading: () => 'Code',
        sourceRow: (i) => i + 2,
      }}
    />,
  );
  act(() =>
    h.host
      .querySelector<HTMLButtonElement>('[data-web-shell-profile-trigger]')!
      .click(),
  );
  expect(h.panel()!.textContent).toContain('Selection 101 × 21');
  expect(h.panel()!.textContent).toContain('Total rows: unknown');
  expect(h.panel()!.textContent).toContain('Analysis sample: First 100 × 20');
  expect(h.panel()!.textContent!.match(/Analysis sample:/g)).toHaveLength(1);
  expect(h.panel()!.textContent).toContain('File preview truncated');
  expect(h.panel()!.textContent).toContain('Omitted: 1 rows, 1 columns');
  expect(value).toHaveBeenCalledTimes(2000);
  value.mockClear();
  await h.open();
  expect(profileToggle()).toBeNull();
  await act(async () => h.move()!.click());
  const view = h.panel()!;
  expect(view.querySelector('svg[role="img"]')).toBeNull();
  expect(view.textContent).toContain('No usable numbers');
  expect(view.textContent).toContain('Total rows: unknown');
  expect(view.textContent).not.toContain('Preview rows:');
  expect(view.textContent).toContain('Analysis sample: First 100 × 20');
  expect(view.textContent).toContain('File preview truncated');
  expect(view.textContent).toContain('Omitted: 1 rows, 1 columns');
  const toggle = profileToggle()!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(view.querySelector('select')).toBeNull();
  expect(value).toHaveBeenCalledTimes(2000);
  act(() => toggle.click());
  const select = view.querySelector('select')!;
  const contentId = toggle.getAttribute('aria-controls')!;
  expect(document.getElementById(contentId)?.contains(select)).toBe(true);
  expect(select.options).toHaveLength(20);
  expect(select.options[19]!.text).toBe('T · Code');
  const metrics = () =>
    Array.from(view.querySelectorAll('dd'), (node) => node.textContent);
  expect(view.textContent).toContain('Sample 100 × 20');
  expect(view.textContent).toContain('Blank + NULL 100 / 2000');
  expect(view.textContent).toContain('Other values only 19');
  expect(view.textContent).toContain('All blank 1');
  expect(metrics()).toEqual(['0 / 100 · 0%', '1', '99', '0 / 100 · 0%']);
  h.choose(select, '19');
  expect(metrics()).toEqual([
    '100 / 100 · 100%',
    '0',
    '0',
    'No nonblank values',
  ]);
  act(() => toggle.click());
  expect(view.querySelector('select')).toBeNull();
  expect(value).toHaveBeenCalledTimes(2000);
  expect(h.draft).not.toHaveBeenCalled();
});

it('keeps a localized profile across equivalent Markdown samples', async () => {
  enableDock();
  const value = (i: number, c: number) =>
    i === 3 && c === 4 ? 'n/a' : h.selection.value(i, c);
  const show = () =>
    h.render(
      <TableSelectionAction
        selection={{ ...h.selection, source: 'Markdown', value }}
      />,
      h.portal,
      'zh-CN',
    );
  const calculate = vi.spyOn(profiles, 'columnProfile');
  await show();
  await h.open();
  await act(async () => h.move()!.click());
  const toggle = profileToggle()!;
  expect(toggle.textContent).toBe('列统计与数据质量');
  expect(calculate).not.toHaveBeenCalled();
  act(() => toggle.click());
  const select =
    h.portal.querySelector<HTMLSelectElement>('[aria-label="统计列"]')!;
  expect(select.selectedOptions[0]!.text).toBe('C · Team');
  h.choose(select, '4');
  await show();
  expect(calculate).toHaveBeenCalledTimes(2);
  expect(select.selectedOptions[0]!.text).toBe('E · Delta');
  const metrics = h.panel()!.querySelector('dl')!;
  expect(metrics.textContent).toContain('可绘图数值占非空比例');
  expect(metrics.textContent).toContain('平均');
  expect(
    Array.from(metrics.querySelectorAll('dd'), (d) => d.textContent),
  ).toEqual(['1 / 4 · 25%', '3', '0', '2 / 3 · 66.7%', '1', '3', '2']);
});

it('discards an expanded profile and selected column on invalidation', async () => {
  enableDock();
  const show = (value = h.selection.value) =>
    h.render(<TableSelectionAction selection={{ ...h.selection, value }} />);
  await show();
  await h.open();
  await act(async () => h.move()!.click());
  const toggle = profileToggle()!;
  act(() => toggle.click());
  const select = h.portal.querySelector<HTMLSelectElement>(
    '[data-web-shell-column-profile] select',
  )!;
  h.choose(select, '4');
  expect(select.value).toBe('4');
  await show(() => '99');
  expect(h.panel()).toBeNull();
  await show();
  await h.open();
  await act(async () => h.move()!.click());
  const reopened = profileToggle()!;
  expect(reopened.getAttribute('aria-expanded')).toBe('false');
  expect(
    h.portal.querySelector('[data-web-shell-column-profile] select'),
  ).toBeNull();
  act(() => reopened.click());
  const reselected = h.portal.querySelector<HTMLSelectElement>(
    '[data-web-shell-column-profile] select',
  )!;
  expect(reselected.value).toBe('2');
});
