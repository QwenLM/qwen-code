/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  areDimensionsComparable,
  compareCellText,
  formatSelectionStatistic,
  getSelectionStatistics,
  isMostlyNumericColumn,
  matchesNumberFilter,
  parseNumericValue,
  type TableRowCellsLike,
} from './table-value-format';

function rowsOf(matrix: string[][]): TableRowCellsLike[] {
  return matrix.map((cells) => ({
    cells: cells.map((text) => ({ text })),
  }));
}

describe('parseNumericValue', () => {
  it('parses signed numbers, leading-dot decimals, and thousand separators', () => {
    expect(parseNumericValue('42')).toEqual({ value: 42, dimension: 'number' });
    expect(parseNumericValue('+12')).toEqual({
      value: 12,
      dimension: 'number',
    });
    expect(parseNumericValue('-3.14')).toEqual({
      value: -3.14,
      dimension: 'number',
    });
    expect(parseNumericValue('−4.5')).toEqual({
      value: -4.5,
      dimension: 'number',
    });
    expect(parseNumericValue('.5')).toEqual({
      value: 0.5,
      dimension: 'number',
    });
    expect(parseNumericValue('+.25')).toEqual({
      value: 0.25,
      dimension: 'number',
    });
    expect(parseNumericValue('-.75')).toEqual({
      value: -0.75,
      dimension: 'number',
    });
    expect(parseNumericValue('+1,234.56')).toEqual({
      value: 1234.56,
      dimension: 'number',
    });
    expect(parseNumericValue('12,345,678')).toEqual({
      value: 12345678,
      dimension: 'number',
    });
  });

  it('accepts trailing-symbol currency and space-grouped thousands, rejects leading-zero groups', () => {
    expect(parseNumericValue('5 €')).toEqual({
      value: 5,
      dimension: 'currency',
      currencySymbol: '€',
    });
    expect(parseNumericValue('950 €')).toEqual({
      value: 950,
      dimension: 'currency',
      currencySymbol: '€',
    });
    expect(parseNumericValue('-1 234')).toEqual({
      value: -1234,
      dimension: 'number',
    });
    expect(parseNumericValue('1 200.50')).toEqual({
      value: 1200.5,
      dimension: 'number',
    });
    for (const ambiguous of ['0,123', '00,123', '0,123.5', '0 123']) {
      expect(parseNumericValue(ambiguous)).toBeNull();
    }
  });

  it('pins the comparator ordering rules: numeric before text, then family rank', () => {
    expect(compareCellText('42', 'abc')).toBeLessThan(0);
    expect(compareCellText('abc', '42')).toBeGreaterThan(0);
    expect(compareCellText('900 ms', '2 KB')).toBeLessThan(0);
    expect(compareCellText('2 KB', '1.5x')).toBeLessThan(0);
    expect(compareCellText('42', '900 ms')).toBeLessThan(0);
    expect(compareCellText('1.5x', '900 ms')).toBeGreaterThan(0);
  });

  it('skips blank cells when judging mostly-numeric columns at the 0.7 boundary', () => {
    // Counting blanks would give 3/5 = 0.6 and drop the numeric treatment;
    // skipping them keeps 3/3 = 1.0 above the 0.7 cut.
    expect(
      isMostlyNumericColumn(rowsOf([['1'], ['2'], ['3'], [''], ['']]), 0),
    ).toBe(true);
    expect(isMostlyNumericColumn(rowsOf([['1'], ['2'], ['3'], ['']]), 0)).toBe(
      true,
    );
    expect(
      isMostlyNumericColumn(rowsOf([['1'], ['2'], ['x'], [''], ['']]), 0),
    ).toBe(false);
  });

  it('filters percent cells monotonically on the percentage-point scale', () => {
    expect(matchesNumberFilter('75%', { operator: 'gte', value: '75' })).toBe(
      true,
    );
    expect(matchesNumberFilter('75%', { operator: 'gt', value: '75' })).toBe(
      false,
    );
    expect(
      matchesNumberFilter('75%', {
        operator: 'between',
        value: '50',
        valueTo: '80',
      }),
    ).toBe(true);
    expect(matchesNumberFilter('40%', { operator: 'gte', value: '50' })).toBe(
      false,
    );
    expect(matchesNumberFilter('75%', { operator: 'gt', value: '50' })).toBe(
      true,
    );
    expect(
      matchesNumberFilter('75%', {
        operator: 'between',
        value: '80',
        valueTo: '50',
      }),
    ).toBe(true);
    expect(
      matchesNumberFilter('40%', {
        operator: 'between',
        value: '50',
        valueTo: '80',
      }),
    ).toBe(false);
    expect(
      matchesNumberFilter('5%', {
        operator: 'between',
        value: '0.9',
        valueTo: '1',
      }),
    ).toBe(false);
    expect(matchesNumberFilter('5%', { operator: 'gt', value: '0.99' })).toBe(
      true,
    );
    expect(matchesNumberFilter('5%', { operator: 'gt', value: '1' })).toBe(
      true,
    );
    expect(matchesNumberFilter('5%', { operator: 'gt', value: '6' })).toBe(
      false,
    );
    expect(matchesNumberFilter('0.1%', { operator: 'gt', value: '0.2' })).toBe(
      false,
    );
    expect(matchesNumberFilter('0.5%', { operator: 'gt', value: '0.2' })).toBe(
      true,
    );
    expect(matchesNumberFilter('0.9%', { operator: 'gt', value: '0.2' })).toBe(
      true,
    );
  });

  it('normalizes signed zero to positive zero at parse time', () => {
    for (const token of [
      '-0',
      '−0',
      '-0.0',
      '-0%',
      '-$0',
      '-0 ms',
      '-0 B',
      '-0x',
    ]) {
      const parsed = parseNumericValue(token)!;
      expect(parsed).not.toBeNull();
      expect(Object.is(parsed.value, -0)).toBe(false);
      expect(parsed.value).toBe(0);
    }
  });

  it('parses percentages and currencies with optional signs', () => {
    expect(parseNumericValue('75%')).toEqual({
      value: 0.75,
      dimension: 'percent',
    });
    expect(parseNumericValue('+3.5%')).toEqual({
      value: 0.035,
      dimension: 'percent',
    });
    expect(parseNumericValue('-0.5 %')).toEqual({
      value: -0.005,
      dimension: 'percent',
    });
    expect(parseNumericValue('$1,200.50')).toEqual({
      value: 1200.5,
      dimension: 'currency',
      currencySymbol: '$',
    });
    expect(parseNumericValue('-$10')).toEqual({
      value: -10,
      dimension: 'currency',
      currencySymbol: '$',
    });
    expect(parseNumericValue('$-10')).toEqual({
      value: -10,
      dimension: 'currency',
      currencySymbol: '$',
    });
    expect(parseNumericValue('+$25')).toEqual({
      value: 25,
      dimension: 'currency',
      currencySymbol: '$',
    });
    expect(parseNumericValue('€ 99')).toEqual({
      value: 99,
      dimension: 'currency',
      currencySymbol: '€',
    });
  });

  it('parses duration units normalized to milliseconds', () => {
    expect(parseNumericValue('500 ns')).toEqual({
      value: 0.0005,
      dimension: 'duration',
    });
    expect(parseNumericValue('120 µs')).toEqual({
      value: 0.12,
      dimension: 'duration',
    });
    expect(parseNumericValue('120 μs')).toEqual({
      value: 0.12,
      dimension: 'duration',
    });
    expect(parseNumericValue('120us')).toEqual({
      value: 0.12,
      dimension: 'duration',
    });
    expect(parseNumericValue('+120 ms')).toEqual({
      value: 120,
      dimension: 'duration',
    });
    expect(parseNumericValue('1.2 s')).toEqual({
      value: 1200,
      dimension: 'duration',
    });
    expect(parseNumericValue('-0.5s')).toEqual({
      value: -500,
      dimension: 'duration',
    });
    expect(parseNumericValue('2 min')).toEqual({
      value: 120_000,
      dimension: 'duration',
    });
  });

  it('parses decimal and binary byte units into separate families', () => {
    expect(parseNumericValue('512 B')).toEqual({
      value: 512,
      dimension: 'bytes-base',
    });
    expect(parseNumericValue('120 KB')).toEqual({
      value: 120_000,
      dimension: 'bytes-dec',
    });
    expect(parseNumericValue('120 kB')).toEqual({
      value: 120_000,
      dimension: 'bytes-dec',
    });
    expect(parseNumericValue('1.5 MB')).toEqual({
      value: 1_500_000,
      dimension: 'bytes-dec',
    });
    expect(parseNumericValue('2.4 GB')).toEqual({
      value: 2_400_000_000,
      dimension: 'bytes-dec',
    });
    expect(parseNumericValue('1 TB')).toEqual({
      value: 1_000_000_000_000,
      dimension: 'bytes-dec',
    });
    expect(parseNumericValue('512 KiB')).toEqual({
      value: 524_288,
      dimension: 'bytes-bin',
    });
    expect(parseNumericValue('1.5 MiB')).toEqual({
      value: 1_572_864,
      dimension: 'bytes-bin',
    });
    expect(parseNumericValue('2 GiB')).toEqual({
      value: 2 * 1024 ** 3,
      dimension: 'bytes-bin',
    });
    expect(parseNumericValue('1 TiB')).toEqual({
      value: 1024 ** 4,
      dimension: 'bytes-bin',
    });
  });

  it('parses multiplier values preserving the symbol variant', () => {
    expect(parseNumericValue('1.5x')).toEqual({
      value: 1.5,
      dimension: 'multiplier',
      multiplierSymbol: 'x',
    });
    expect(parseNumericValue('2X')).toEqual({
      value: 2,
      dimension: 'multiplier',
      multiplierSymbol: 'x',
    });
    expect(parseNumericValue('2.3×')).toEqual({
      value: 2.3,
      dimension: 'multiplier',
      multiplierSymbol: '×',
    });
    expect(parseNumericValue('+0.5x')).toEqual({
      value: 0.5,
      dimension: 'multiplier',
      multiplierSymbol: 'x',
    });
  });

  it.each([
    '',
    '   ',
    'v2.0',
    'V1.2',
    '#123',
    '2026-12-14',
    '10a',
    'foo12ms',
    '12msfoo',
    's',
    'B',
    'ms',
    'KB',
    'x',
    '×',
    '%',
    '$',
    '10b',
    '10kb',
    '10Mb',
    '10S',
    '10MS',
    '10m',
    '10h',
    '1.2.3',
    '12:30',
    '10/20',
    '1,2',
    '1,23',
    '12 34',
    '$$10',
    '-$-10',
    '+$+10',
    '++5',
    '--5',
    '0x10',
    '1e5',
    'NaN',
    'Infinity',
    '-Infinity',
    '.',
    '+.',
    '-.',
    '1.',
  ])('rejects non-numeric or ambiguous token %j', (token) => {
    expect(parseNumericValue(token)).toBeNull();
  });
});

describe('compareCellText and matchesNumberFilter', () => {
  it('sorts durations, bytes, and multipliers by normalized physical value', () => {
    const durations = ['1.2 s', '900 ms', '500 µs', '2 min', '+120 ms'];
    expect([...durations].sort(compareCellText)).toEqual([
      '500 µs',
      '+120 ms',
      '900 ms',
      '1.2 s',
      '2 min',
    ]);

    const bytes = ['1.5 MB', '120 KB', '512 B', '1.5 MiB', '2 GB'];
    expect([...bytes].sort(compareCellText)).toEqual([
      '512 B',
      '120 KB',
      '1.5 MB',
      '1.5 MiB',
      '2 GB',
    ]);

    const multipliers = ['10x', '1.5x', '0.8x', '2.3×'];
    expect([...multipliers].sort(compareCellText)).toEqual([
      '0.8x',
      '1.5x',
      '2.3×',
      '10x',
    ]);
  });

  it('does not cross-compare incompatible dimensions numerically', () => {
    expect(areDimensionsComparable('duration', 'bytes-dec')).toBe(false);
    expect(areDimensionsComparable('duration', 'number')).toBe(false);
    expect(areDimensionsComparable('bytes-dec', 'bytes-bin')).toBe(true);
    expect(areDimensionsComparable('bytes-base', 'bytes-bin')).toBe(true);
    expect(
      matchesNumberFilter('1.2 s', { operator: 'gt', value: '1000 ms' }),
    ).toBe(true);
    expect(
      matchesNumberFilter('900 ms', { operator: 'gt', value: '1 s' }),
    ).toBe(false);
    expect(
      matchesNumberFilter('1.2 s', {
        operator: 'between',
        value: '500 ms',
        valueTo: '2 s',
      }),
    ).toBe(true);
    expect(
      matchesNumberFilter('1.2 s', { operator: 'gt', value: '100 KB' }),
    ).toBe(false);
    expect(matchesNumberFilter('1.2 s', { operator: 'gt', value: '100' })).toBe(
      false,
    );
    expect(
      matchesNumberFilter('1.5 MB', { operator: 'gte', value: '500 KB' }),
    ).toBe(true);
    expect(
      matchesNumberFilter('1.2 s', {
        operator: 'between',
        value: '2 s',
        valueTo: '500 ms',
      }),
    ).toBe(true);
    expect(
      matchesNumberFilter('1 s', {
        operator: 'between',
        value: '1 s',
        valueTo: '2 s',
      }),
    ).toBe(true);
    expect(
      matchesNumberFilter('2 s', {
        operator: 'between',
        value: '1 s',
        valueTo: '2 s',
      }),
    ).toBe(true);
    expect(
      matchesNumberFilter('300 ms', {
        operator: 'between',
        value: '2 s',
        valueTo: '500 ms',
      }),
    ).toBe(false);
  });

  it('keeps compareCellText a consistent total order across mixed families', () => {
    // Regression: per-pair numeric-vs-locale mixing made the comparator
    // non-transitive (900 ms < 1.2 s < 2 KB < 900 ms), so Array.sort order
    // depended on the engine. A total order must leave no inversion after
    // sorting, for every permutation of a mixed-family matrix.
    const matrix = [
      '900 ms',
      '1.2 s',
      '2 KB',
      '1.5 MB',
      '512 KiB',
      '1.5x',
      '2.3×',
      '42',
      '+3.5%',
      '$10',
      'abc',
      '500abc',
      'v2.0',
    ];
    const hasInversion = (sorted: string[]) => {
      for (let i = 0; i < sorted.length; i++)
        for (let j = i + 1; j < sorted.length; j++)
          if (compareCellText(sorted[j]!, sorted[i]!) < 0) return true;
      return false;
    };
    expect(hasInversion([...matrix].sort(compareCellText))).toBe(false);
    expect(hasInversion([...matrix].reverse().sort(compareCellText))).toBe(
      false,
    );
    const cycle = ['900 ms', '1.2 s', '2 KB'];
    expect(compareCellText('900 ms', '1.2 s')).toBeLessThan(0);
    expect(compareCellText('1.2 s', '2 KB')).toBeLessThan(0);
    expect(compareCellText('2 KB', '900 ms')).toBeGreaterThan(0);
    expect(hasInversion([...cycle].sort(compareCellText))).toBe(false);
  });

  it('identifies mostly numeric columns including unit-bearing values', () => {
    expect(
      isMostlyNumericColumn(
        rowsOf([['900 ms'], ['1.2 s'], ['+120 ms'], ['']]),
        0,
      ),
    ).toBe(true);
    expect(
      isMostlyNumericColumn(rowsOf([['120 KB'], ['1.5 MB'], ['512 B']]), 0),
    ).toBe(true);
    expect(
      isMostlyNumericColumn(rowsOf([['v2.0'], ['#123'], ['2026-12-14']]), 0),
    ).toBe(false);
    expect(
      isMostlyNumericColumn(rowsOf([['120 ms'], ['alpha'], ['beta']]), 0),
    ).toBe(false);
  });
});

describe('getSelectionStatistics and formatSelectionStatistic', () => {
  const fullRange = (rowCount: number, colCount = 1) => ({
    anchorRow: 0,
    anchorCol: 0,
    focusRow: rowCount - 1,
    focusCol: colCount - 1,
  });

  it('aggregates durations across units and formats with adaptive units', () => {
    const stats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['900 ms'], ['1.2 s']]),
      [0],
    )!;
    expect(stats.canAggregate).toBe(true);
    expect(stats.format).toBe('duration');
    expect(formatSelectionStatistic(stats.sum, stats, 'en')).toBe('2.1 s');
    expect(formatSelectionStatistic(stats.average, stats, 'en')).toBe('1.05 s');
    expect(formatSelectionStatistic(stats.min, stats, 'en')).toBe('900 ms');
    expect(formatSelectionStatistic(stats.max, stats, 'en')).toBe('1.2 s');

    const microStats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['500 ns'], ['250 µs']]),
      [0],
    )!;
    expect(formatSelectionStatistic(microStats.min, microStats, 'en')).toBe(
      '500 ns',
    );
    expect(formatSelectionStatistic(microStats.max, microStats, 'en')).toBe(
      '250 µs',
    );
  });

  it('aggregates decimal bytes and binary bytes separately while folding B into either', () => {
    const decStats = getSelectionStatistics(
      fullRange(3),
      rowsOf([['500 B'], ['120 KB'], ['1.5 MB']]),
      [0],
    )!;
    expect(decStats.canAggregate).toBe(true);
    expect(decStats.format).toBe('bytes-dec');
    expect(formatSelectionStatistic(decStats.sum, decStats, 'en')).toBe(
      '1.621 MB',
    );
    expect(formatSelectionStatistic(decStats.min, decStats, 'en')).toBe(
      '500 B',
    );
    expect(formatSelectionStatistic(decStats.max, decStats, 'en')).toBe(
      '1.5 MB',
    );

    const binStats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['512 KiB'], ['1.5 MiB']]),
      [0],
    )!;
    expect(binStats.canAggregate).toBe(true);
    expect(binStats.format).toBe('bytes-bin');
    expect(formatSelectionStatistic(binStats.sum, binStats, 'en')).toBe(
      '2 MiB',
    );
    expect(formatSelectionStatistic(binStats.average, binStats, 'en')).toBe(
      '1 MiB',
    );
    expect(formatSelectionStatistic(binStats.min, binStats, 'en')).toBe(
      '512 KiB',
    );
    expect(formatSelectionStatistic(binStats.max, binStats, 'en')).toBe(
      '1.5 MiB',
    );

    const baseThenBin = getSelectionStatistics(
      fullRange(2),
      rowsOf([['512 B'], ['1 KiB']]),
      [0],
    )!;
    expect(baseThenBin.canAggregate).toBe(true);
    expect(baseThenBin.format).toBe('bytes-bin');
    // Mirrored order pins the incoming==='bytes-base' fold branch.
    const binWithBase = getSelectionStatistics(
      fullRange(2),
      rowsOf([['1 KiB'], ['512 B']]),
      [0],
    )!;
    expect(binWithBase.canAggregate).toBe(true);
    expect(binWithBase.format).toBe('bytes-bin');
    expect(formatSelectionStatistic(binWithBase.sum, binWithBase, 'en')).toBe(
      '1.5 KiB',
    );
  });

  it('aggregates multipliers and preserves the × symbol when uniform', () => {
    const xStats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['1.5x'], ['2.5x']]),
      [0],
    )!;
    expect(xStats.canAggregate).toBe(true);
    expect(formatSelectionStatistic(xStats.sum, xStats, 'en')).toBe('4x');
    expect(formatSelectionStatistic(xStats.average, xStats, 'en')).toBe('2x');

    const timesStats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['1.5×'], ['2.5×']]),
      [0],
    )!;
    expect(timesStats.canAggregate).toBe(true);
    expect(formatSelectionStatistic(timesStats.sum, timesStats, 'en')).toBe(
      '4×',
    );
  });

  it('degrades safely without aggregating incompatible dimensions', () => {
    const mixedDurationBytes = getSelectionStatistics(
      fullRange(1, 2),
      rowsOf([['120 ms', '1.5 MB']]),
      [0, 1],
    )!;
    expect(mixedDurationBytes.numericCount).toBe(2);
    expect(mixedDurationBytes.canAggregate).toBe(false);

    const mixedDecBinBytes = getSelectionStatistics(
      fullRange(2),
      rowsOf([['1 KB'], ['1 KiB']]),
      [0],
    )!;
    expect(mixedDecBinBytes.numericCount).toBe(2);
    expect(mixedDecBinBytes.canAggregate).toBe(false);

    const mixedDurationNumber = getSelectionStatistics(
      fullRange(2),
      rowsOf([['120 ms'], ['42']]),
      [0],
    )!;
    expect(mixedDurationNumber.numericCount).toBe(2);
    expect(mixedDurationNumber.canAggregate).toBe(false);

    const mixedMultiplierPercent = getSelectionStatistics(
      fullRange(2),
      rowsOf([['2x'], ['50%']]),
      [0],
    )!;
    expect(mixedMultiplierPercent.numericCount).toBe(2);
    expect(mixedMultiplierPercent.canAggregate).toBe(false);
  });

  it('only aggregates uniform scalar selections and normalizes negative zero', () => {
    const mixedCurrency = getSelectionStatistics(
      fullRange(2),
      rowsOf([['$10'], ['€20']]),
      [0],
    )!;
    expect(mixedCurrency.numericCount).toBe(2);
    expect(mixedCurrency.canAggregate).toBe(false);

    const sameCurrency = getSelectionStatistics(
      fullRange(2),
      rowsOf([['$10'], ['$20']]),
      [0],
    )!;
    expect(sameCurrency.canAggregate).toBe(true);
    expect(sameCurrency.format).toBe('currency');
    expect(formatSelectionStatistic(sameCurrency.sum, sameCurrency, 'en')).toBe(
      '$30',
    );

    const percentPlusPlain = getSelectionStatistics(
      fullRange(2),
      rowsOf([['50%'], ['42']]),
      [0],
    )!;
    expect(percentPlusPlain.numericCount).toBe(2);
    expect(percentPlusPlain.canAggregate).toBe(false);

    const tinyNegativePercent = getSelectionStatistics(
      fullRange(3),
      rowsOf([['70%'], ['-30%'], ['-40%']]),
      [0],
    )!;
    expect(tinyNegativePercent.canAggregate).toBe(true);
    expect(
      formatSelectionStatistic(
        tinyNegativePercent.sum,
        tinyNegativePercent,
        'en',
      ),
    ).toBe('0%');

    const negZeroDuration = getSelectionStatistics(
      fullRange(1),
      rowsOf([['-0 ms']]),
      [0],
    )!;
    expect(
      formatSelectionStatistic(negZeroDuration.sum, negZeroDuration, 'en'),
    ).toBe('0 ms');
    expect(formatSelectionStatistic(-1e-10, negZeroDuration, 'ar')).not.toMatch(
      /^-/,
    );
    const multStats = getSelectionStatistics(fullRange(1), rowsOf([['1x']]), [
      0,
    ])!;
    expect(formatSelectionStatistic(-1e-4, multStats, 'ar')).not.toMatch(/^-/);
  });

  it('keeps Intl bidi isolation when formatting negative aggregates for RTL', () => {
    const durationStats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['-120 ms'], ['-30 ms']]),
      [0],
    )!;
    expect(
      formatSelectionStatistic(durationStats.sum, durationStats, 'en'),
    ).toBe('-150 ms');
    expect(
      formatSelectionStatistic(durationStats.sum, durationStats, 'ar'),
    ).toBe('\u200E-150 ms');

    const currencyStats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['-$10'], ['-$20']]),
      [0],
    )!;
    expect(
      formatSelectionStatistic(currencyStats.sum, currencyStats, 'en'),
    ).toBe('-$30');
    expect(
      formatSelectionStatistic(currencyStats.sum, currencyStats, 'ar'),
    ).toBe('\u200E-$30');

    const multiplierStats = getSelectionStatistics(
      fullRange(2),
      rowsOf([['-1x'], ['-2x']]),
      [0],
    )!;
    expect(
      formatSelectionStatistic(multiplierStats.sum, multiplierStats, 'ar'),
    ).toBe('\u200E-3x');
  });
});
