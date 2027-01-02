// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language';
import { ColumnProfile } from './ColumnProfile';
import { chartSample } from './chart-data';

let host: HTMLElement;
let root: Root;

const sampleFor = (cells: string[], columns = [7]) =>
  chartSample({
    source: 'CSV',
    columns,
    rowCount: cells.length,
    sourceRow: (i) => i + 1,
    heading: () => 'Amount',
    value: (i) => cells[i] ?? '',
  });
const renderProfile = async (
  sample: ReturnType<typeof chartSample>,
  language: WebShellLanguage = 'en',
) => {
  await act(async () =>
    root.render(
      <I18nProvider language={language}>
        <ColumnProfile sample={sample} />
      </I18nProvider>,
    ),
  );
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('omits the column profile when the sample has no rows', async () => {
  await renderProfile(sampleFor([], [0]));
  expect(
    host.querySelector('[data-web-shell-column-profile-toggle]'),
  ).toBeNull();
});

it('omits the column profile when the sample has no columns', async () => {
  await renderProfile(sampleFor(['', '', ''], []));
  expect(
    host.querySelector('[data-web-shell-column-profile-toggle]'),
  ).toBeNull();
});

it('summarizes sampled columns without rereading cells or treating blanks as mixed', async () => {
  const values = [
    ['0', '1', '001', ' ', 'A'],
    ['', 'n/a', '002', '\t', 'B'],
    ['2', ' ', '', '\u00a0', 'NULL'],
  ];
  const value = vi.fn((i: number, c: number) => values[i]![c]!);
  await renderProfile(
    chartSample({
      source: 'CSV',
      columns: [0, 1, 2, 3, 4],
      rowCount: values.length,
      sourceRow: (i) => i + 1,
      heading: () => 'Value',
      value,
    }),
  );
  const overview = () =>
    host.querySelector('[data-web-shell-dataset-overview]');
  expect(overview()).toBeNull();
  act(() => host.querySelector('button')!.click());
  expect(overview()!.textContent).toContain('Sample 3 × 5 (rows × columns)');
  expect(overview()!.textContent).toContain('Blank + NULL 6 / 15');
  expect(
    Array.from(overview()!.querySelectorAll('li'), (li) => li.textContent),
  ).toEqual([
    'Plottable numbers only 1',
    'Other values only 2',
    'All blank 1',
    'Mixed 1',
  ]);
  expect(overview()!.textContent).toContain(
    'both plottable numbers and other nonblank values',
  );
  expect(value).toHaveBeenCalledTimes(15);

  await renderProfile(sampleFor(['', '0']), 'zh-CN');
  expect(overview()!.textContent).toContain('空白单元格 + NULL 1 / 2');
  expect(overview()!.textContent).toContain('混合 0');
  expect(overview()!.querySelector('p')).toBeNull();
});

it('names the not-applicable numeric ratio for an all-blank column', async () => {
  await renderProfile(sampleFor([' ', '\t', '']));
  const toggle = host.querySelector<HTMLButtonElement>(
    '[data-web-shell-column-profile-toggle]',
  )!;
  act(() => toggle.click());
  const cells = Array.from(host.querySelectorAll('dd'), (d) => d.textContent);
  expect(cells[3]).toBe('No nonblank values');
  expect(cells[3]).not.toBe('—');
});

it('renders localized Arabic labels, percent and LTR isolation', async () => {
  await renderProfile(sampleFor(['2', '', '1', 'n/a']), 'ar');
  const toggle = host.querySelector<HTMLButtonElement>(
    '[data-web-shell-column-profile-toggle]',
  )!;
  expect(toggle.textContent).toBe('إحصاءات العمود وجودة البيانات');
  act(() => toggle.click());
  expect(host.querySelector('select')!.getAttribute('aria-label')).toBe(
    'العمود',
  );
  expect(host.querySelectorAll('dt')[3]!.textContent).toBe(
    'أرقام قابلة للرسم من غير الفارغة',
  );
  const numeric = host.querySelectorAll('dd')[3]!;
  expect(numeric.getAttribute('dir')).toBe('ltr');
  expect(numeric.textContent).toBe(
    `2 / 3 · ${(2 / 3).toLocaleString('ar', { style: 'percent', maximumFractionDigits: 1 })}`,
  );
  expect(host.querySelector('bdi')!.getAttribute('dir')).toBe('ltr');
});

it('renders Russian percent formatting with local decimal separator', async () => {
  await renderProfile(sampleFor(['2', '', '1', 'n/a']), 'ru');
  act(() =>
    host
      .querySelector<HTMLButtonElement>(
        '[data-web-shell-column-profile-toggle]',
      )!
      .click(),
  );
  const numeric = host.querySelectorAll('dd')[3]!;
  expect(numeric.textContent).toBe(
    `2 / 3 · ${(2 / 3).toLocaleString('ru', { style: 'percent', maximumFractionDigits: 1 })}`,
  );
  expect(numeric.textContent).toContain('66,7');
  expect(host.querySelector('bdi')!.getAttribute('dir')).toBe('ltr');
});
