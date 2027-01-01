/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { selectionStatistics } from '../messages/table-value-format';

function stats(cells: string[]) {
  return selectionStatistics({
    source: 'CSV',
    rowCount: cells.length,
    columns: [2],
    value: (row, column) => (column === 2 ? cells[row]! : '999'),
  })!;
}

describe('selection statistics', () => {
  it('does not scan a typed result preview as a selected rectangle', () => {
    const value = vi.fn(() => null);
    expect(
      selectionStatistics({
        source: 'data-result/v1',
        rowCount: 2,
        columns: [0, 1],
        value,
      }),
    ).toBeNull();
    expect(value).not.toHaveBeenCalled();
  });

  it('counts whitespace separately and respects chart number exclusions', () => {
    expect(
      stats([
        ' ',
        '\t',
        'NULL',
        '007',
        '2%',
        '1e2',
        '1.0000000000000001',
        '9007199254740992',
        '-.5',
        '+0',
      ]),
    ).toMatchObject({
      selectedCount: 10,
      nonEmptyCount: 8,
      numericCount: 2,
      min: -0.5,
      max: 0,
      sum: -0.5,
    });
    expect(stats([' ', 'N/A']).canAggregate).toBe(false);
  });

  it('preserves decimal cancellation, unsafe totals and very small means', () => {
    const large = '9007199254740991';
    expect(stats([large, '0.1', '0.2', `-${large}`]).total.format('en')).toBe(
      '0.3',
    );
    const total = stats([large, '2']).total;
    expect(total.format('en')).toBe('9,007,199,254,740,993');
    expect(total.format('en', 2)).toBe('4,503,599,627,370,496.5');
    expect(stats(['-0.00000001', '0']).total.format('en', 2)).toBe(
      '-0.000000005',
    );
    expect(stats(['1', '0', '0']).total.format('ru', 3)).toBe('0,333333 ≈');
    expect(stats(['-0', '0']).total.format('en')).toBe('0');
  });

  it('keeps Markdown grouping, rejects lossy numbers and sums currency independently of order', () => {
    const markdown = (cells: string[]) =>
      selectionStatistics({
        source: 'Markdown',
        rowCount: cells.length,
        columns: [0],
        value: (row) => cells[row]!,
      });
    expect(
      markdown(['−1,234', '1 000', '9007199254740992', '1.0000000000000001']),
    ).toMatchObject({ numericCount: 2, sum: -234 });
    expect(markdown(['x'.repeat(4097)])).toMatchObject({
      selectedCount: 1,
      nonEmptyCount: 1,
      numericCount: 0,
    });
    expect(markdown(['$9007199254740993', '$1'])).toMatchObject({
      numericCount: 1,
      sum: 1,
    });
    expect(markdown(['$007', '$1'])).toMatchObject({ numericCount: 2, sum: 8 });
    expect(markdown(['007%', '1%'])).toMatchObject({
      numericCount: 2,
      sum: 0.08,
    });
    expect(markdown(['007 KB', '1 KB'])).toMatchObject({
      numericCount: 2,
      sum: 8000,
    });
    expect(markdown(['007', '1'])).toMatchObject({ numericCount: 1, sum: 1 });
    expect(markdown(['$09007199254740993', '$01'])).toMatchObject({
      numericCount: 1,
      sum: 1,
    });
    expect(
      markdown(['9007199254740993%', '1.0000000000000001%']),
    ).toMatchObject({
      numericCount: 0,
      canAggregate: false,
    });
    expect(markdown(['−1,000%', '50%'])).toMatchObject({
      numericCount: 2,
      sum: -9.5,
    });
    const large = '$9007199254740991';
    for (const cells of [
      [large, '$0.5', `-${large}`],
      ['$0.5', large, `-${large}`],
    ]) {
      expect(markdown(cells)).toMatchObject({ sum: 0.5, average: 0.5 / 3 });
    }
  });

  it('reads beyond the chart sample but never reports a partial result', () => {
    expect(stats(Array<string>(4096).fill('1')).sum).toBe(4096);
    expect(stats([...Array<string>(100).fill('0'), '42']).sum).toBe(42);
    const value = vi.fn(() => '1');
    const range = { source: 'TSV' as const, columns: [0], value };
    expect(selectionStatistics({ ...range, rowCount: 4097 })).toBeNull();
    expect(value).not.toHaveBeenCalled();
    value.mockReturnValue('x'.repeat(4096));
    expect(selectionStatistics({ ...range, rowCount: 100 })).toBeNull();
    expect(value).toHaveBeenCalledTimes(65);
    expect(stats(['1', 'x'.repeat(4097)])).toBeNull();
  });
});
