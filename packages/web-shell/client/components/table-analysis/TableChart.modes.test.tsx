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
it('selects the series nearest the pointer when two line hit areas overlap', async () => {
  const locate = vi.fn();
  const selection = {
    ...h.selection,
    columns: [0, 2],
    heading: (c: number) => (c === 0 ? 'First' : 'Second'),
    sourceRow: (i: number) => i + 1,
    value: (i: number, c: number) =>
      c === 0
        ? String([100, 0, 10, -5][i])
        : c === 2
          ? String([104, 0, 12, -3][i])
          : 'x',
  };
  await h.render(<TableChart selection={selection} onLocate={locate} />);
  mode('Line');
  choose(1, '0');
  choose(2, '2');
  const marks = h.host.querySelectorAll('svg [data-selection-index="0"]');
  marks.forEach((mark, i) =>
    vi
      .spyOn(mark, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(3.5, -0.7 - 3.3 * i, 18, 18)),
  );
  act(() =>
    marks[1]!.querySelector('ellipse')!.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        clientX: 12.5,
        clientY: 8.3,
      }),
    ),
  );
  click('[data-web-shell-chart-locate]');
  expect(locate).toHaveBeenCalledWith(1, 0);
});

it('swaps the old measure into the second line when the measure becomes the second line', async () => {
  await h.render(<TableChart selection={h.selection} />);
  mode('Line');
  choose(2, '4');
  choose(1, '4');
  expect(h.host.querySelectorAll('select')[2]!.value).toBe('0');
  expect(
    h.host.querySelectorAll('line[stroke-dasharray]').length,
  ).toBeGreaterThan(0);
});

it('resolves an exact tie between coincident line marks to the painted series', async () => {
  const locate = vi.fn();
  const selection = {
    ...h.selection,
    columns: [0, 2],
    heading: (c: number) => (c === 0 ? 'First' : 'Second'),
    sourceRow: (i: number) => i + 1,
    value: (i: number, c: number) =>
      c === 0
        ? String([100, 0, 10, -5][i])
        : c === 2
          ? String([100, 0, 12, -3][i])
          : 'x',
  };
  await h.render(<TableChart selection={selection} onLocate={locate} />);
  mode('Line');
  choose(1, '0');
  choose(2, '2');
  const marks = h.host.querySelectorAll('svg [data-selection-index="0"]');
  marks.forEach((mark) =>
    vi
      .spyOn(mark, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 18, 18)),
  );
  act(() =>
    marks[1]!.querySelector('ellipse')!.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        clientX: 9,
        clientY: 9,
      }),
    ),
  );
  click('[data-web-shell-chart-locate]');
  expect(locate).toHaveBeenCalledWith(1, 2);
});

it('locates and drafts the nearest scatter row through an overlapping hit area', async () => {
  const locate = vi.fn();
  const add = vi.fn(() => true as const);
  await h.render(
    <TableChart
      selection={{
        ...h.selection,
        columns: [0, 4],
        rowCount: 2,
        value: (i, c) => (c === 0 ? [100, 105][i]! : 5),
      }}
      onLocate={locate}
      onAdd={add}
    />,
  );
  mode('Scatter');
  const marks = h.host.querySelectorAll<SVGGElement>('[data-selection-index]');
  marks.forEach((mark, i) =>
    vi
      .spyOn(mark, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(91, 106 - 7 * i, 18, 18)),
  );
  const hit = marks[1]!.querySelector('ellipse')!;
  const press = (clientY: number) =>
    act(() => {
      hit.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 100, clientY }),
      );
    });
  press(108);
  click('[data-web-shell-chart-locate]');
  expect(locate).toHaveBeenLastCalledWith(6, 0);
  press(115);
  click('[data-web-shell-chart-locate]');
  click('[data-web-shell-chart-point-add]');
  expect(locate).toHaveBeenLastCalledWith(7, 0);
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({ address: 'E7, A7' }),
  );
});

it('keeps keyboard coordinates across gaps in a second line', async () => {
  await h.render(<TableChart selection={h.selection} />);
  mode('Line');
  choose(2, '4');
  const [a1, b1, a2, b2, a3, b3] = h.host.querySelectorAll<HTMLButtonElement>(
    '[data-web-shell-chart-point]',
  );
  const press = (key: string) =>
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true }),
      );
    });
  expect(b2!.disabled).toBe(true);
  act(() => a2!.focus());
  press('ArrowRight');
  expect(document.activeElement).toBe(a3);
  press('ArrowLeft');
  expect(document.activeElement).toBe(a2);
  press('ArrowDown');
  expect(document.activeElement).toBe(a2);
  press('ArrowRight');
  press('ArrowDown');
  expect(document.activeElement).toBe(b3);
  press('ArrowLeft');
  expect(document.activeElement).toBe(b1);
  press('ArrowRight');
  expect(document.activeElement).toBe(b3);
  press('Home');
  expect(document.activeElement).toBe(a1);
});

it('keeps both lines tabbable when they have no shared valid row', async () => {
  await h.render(
    <TableChart
      selection={{
        ...h.selection,
        columns: [0, 4],
        rowCount: 3,
        value: (i, c) => (i % 2 === (c === 0 ? 0 : 1) ? i : null),
      }}
    />,
  );
  mode('Line');
  choose(2, '4');
  const stops = h.host.querySelectorAll<HTMLButtonElement>(
    '[data-web-shell-chart-point]:enabled[tabindex="0"]',
  );
  expect(Array.from(stops, (b) => b.dataset.webShellChartPoint)).toEqual([
    '0',
    '1',
  ]);
});

it('includes all chart labels in each language', () => {
  for (const labels of Object.values(plotMessages))
    expect(Object.keys(labels).sort()).toEqual(
      Object.keys(plotMessages.en).sort(),
    );
});
