// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTableChartHarness } from '../../test/tableChartHarness';
import { TableChart } from './TableChart';
import { plotMessages } from './plot-messages';

const h = createTableChartHarness();
beforeEach(() => h.setup());
afterEach(() => h.cleanup());
const mode = (name: string) =>
  act(() =>
    Array.from(h.host.querySelectorAll('button'))
      .find((b) => b.textContent === name)!
      .click(),
  );
const choose = (i: number, value: string) =>
  h.choose(h.host.querySelectorAll('select')[i]!, value);
const click = (selector: string) =>
  act(() => h.host.querySelector<HTMLButtonElement>(selector)!.click());

it('keeps series identity through gaps, formatting, sorted locate and draft', async () => {
  const value = vi.fn(h.selection.value);
  const add = vi.fn(() => true as const);
  const locate = vi.fn();
  await h.render(
    <TableChart
      selection={{ ...h.selection, value }}
      onLocate={locate}
      onAdd={add}
    />,
  );
  mode('Line');
  choose(2, '4');
  choose(3, 'percent');
  expect(h.host.querySelectorAll('line[stroke-dasharray]')).toHaveLength(1);
  expect(h.host.querySelectorAll('circle')).toHaveLength(7);
  const buttons = h.host.querySelectorAll<HTMLButtonElement>(
    '[data-web-shell-chart-point="2"]',
  );
  expect(buttons[1]!.textContent).toContain('100.00%');
  act(() => buttons[1]!.click());
  click('[data-web-shell-chart-locate]');
  click('[data-web-shell-chart-point-add]');
  expect(locate).toHaveBeenCalledWith(2, 4);
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({ columns: [2, 4], address: 'C2, E2' }),
  );
  expect(value).toHaveBeenCalledTimes(12);
  await h.render(<TableChart selection={{ ...h.selection, columns: [0] }} />);
  expect(
    h.host.querySelector('[data-web-shell-chart-point-details]'),
  ).toBeNull();
});
it('pairs only valid coordinates and does not treat bins as records', async () => {
  const value = vi.fn(h.selection.value);
  await h.render(
    <TableChart selection={{ ...h.selection, value }} onLocate={vi.fn()} />,
  );
  mode('Horizontal');
  expect(h.host.querySelector('rect')!.getAttribute('width')).toBe('22.5%');
  mode('Scatter');
  expect(
    Array.from(h.host.querySelectorAll('circle'), (c) => c.getAttribute('cx')),
  ).toEqual(['95%', '50%', '5%']);
  choose(2, 'fixed');
  click('[data-web-shell-chart-point="2"]');
  expect(h.host.querySelector('[data-web-shell-chart-locate]')).not.toBeNull();
  mode('Histogram');
  expect(h.host.querySelector('svg')!.textContent).toBe('');
  expect(h.host.querySelectorAll('rect')).toHaveLength(2);
  expect(
    h.host.querySelector(
      '[data-source-row],[data-selection-index],[data-web-shell-chart-point],[data-web-shell-chart-locate]',
    ),
  ).toBeNull();
  expect(h.host.textContent).toContain('[-2, 0)Count: 1');
  expect(h.host.textContent).toContain('[0, 2]Count: 3');
  expect(value).toHaveBeenCalledTimes(12);
});
it('has no scatter points for disjoint typed pairs', async () => {
  await h.render(
    <TableChart
      selection={{
        ...h.selection,
        columns: [0, 1],
        value: (i, c) => (i % 2 === c ? null : i),
      }}
    />,
  );
  mode('Scatter');
  expect(h.host.querySelector('svg')).toBeNull();
  expect(h.host.textContent).toContain('Missing or invalid: 4 / 4');
});
it('includes all chart labels in each language', () => {
  for (const labels of Object.values(plotMessages))
    expect(Object.keys(labels).sort()).toEqual(
      Object.keys(plotMessages.en).sort(),
    );
});
