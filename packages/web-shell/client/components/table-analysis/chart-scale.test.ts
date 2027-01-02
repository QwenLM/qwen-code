import { expect, it } from 'vitest';
import { chartNumber } from './chart-data';
import { histogram, numericPosition } from './chart-scale';

it('starts the right bin at the exact midpoint of tiny decimal inputs', () => {
  const values = [
    '0.0000000000000001',
    '0.0000000000000003',
    '0.0000000000000005',
  ].map((text) => chartNumber(text)!);
  expect(values).toEqual([1e-16, 3e-16, 5e-16]);
  expect(histogram(values)).toEqual([
    { label: '[1e-16, 3e-16)', count: 1 },
    { label: '[3e-16, 5e-16]', count: 2 },
  ]);
});

it('counts boundary values once and keeps empty intervals', () => {
  expect(histogram([-3, -3, -3, -1, 3, 3, 3, 3, 3])).toEqual([
    { label: '[-3, -1)', count: 3 },
    { label: '[-1, 1)', count: 1 },
    { label: '[1, 3]', count: 5 },
  ]);
  expect(histogram([0, 0, 0, 10, 10]).map((b) => b.count)).toEqual([3, 0, 2]);
  expect(histogram([0.1, 0.3, 0.5])).toEqual([
    { label: '[0.1, 0.3)', count: 1 },
    { label: '[0.3, 0.5]', count: 2 },
  ]);
  expect(
    histogram([0.1, 0.29999999999999993, 0.5]).map((b) => b.count),
  ).toEqual([2, 1]);
  expect(histogram([])).toEqual([]);
});
it('collapses constant or unrepresentable ranges and centers coincident points', () => {
  expect(histogram([4, 4])).toEqual([{ label: '[4, 4]', count: 2 }]);
  expect(histogram([1, 1 + Number.EPSILON])).toHaveLength(1);
  expect(numericPosition([4, 4])(4)).toBe('50%');
  const x = numericPosition([9, 1, 3]);
  expect([9, 1, 3].map(x)).toEqual(['95%', '5%', '27.5%']);
});

it('keeps distinct histogram boundaries and never rounds a sample into another bin', () => {
  const bins = histogram([1000000, 1000001, 1000002, 1000003, 1000004]);
  expect(bins.map((b) => b.count)).toEqual([2, 1, 2]);
  for (const [i, bin] of bins.entries()) {
    const [start, end] = bin.label.slice(1, -1).split(', ').map(Number);
    expect(start).toBeCloseTo(1000000 + (4 * i) / 3, 4);
    expect(end).toBeCloseTo(1000000 + (4 * (i + 1)) / 3, 4);
  }
  expect(histogram([1, 1.234567, 1.469134])).toEqual([
    { label: '[1, 1.234567)', count: 1 },
    { label: '[1.234567, 1.469134]', count: 2 },
  ]);
});
