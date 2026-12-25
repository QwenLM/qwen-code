// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

it('keeps the original viewer without an eligible destination', async () => {
  await h.render();
  await h.open();
  expect(h.move()).toBeNull();
  expect(profileToggle()).toBeNull();
  expect(h.marks()).toHaveLength(4);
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
  await h.open();
  expect(profileToggle()).toBeNull();
  await act(async () => h.move()!.click());
  const view = h.panel()!;
  expect(view.querySelector('svg[role="img"]')).toBeNull();
  expect(view.textContent).toContain('No usable numbers');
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
