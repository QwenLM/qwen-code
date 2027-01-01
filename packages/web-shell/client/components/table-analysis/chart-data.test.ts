import { describe, expect, it, vi } from 'vitest';
import { chartNumber, chartSample } from './chart-data';

it.each([
  [100, 20, 0, 0],
  [101, 2, 1, 0],
  [3, 21, 0, 1],
])(
  'reports omissions relative to the %i × %i input',
  (rowCount, width, omittedRows, omittedColumns) => {
    const sample = chartSample({
      source: 'CSV',
      totalRows: 1000,
      totalColumns: 50,
      returnedRows: 200,
      filteredRows: 120,
      previewTruncated: true,
      rowCount,
      columns: Array.from({ length: width }, (_, i) => i),
      sourceRow: (i) => i + 2,
      heading: () => '',
      value: () => '',
    });
    expect(sample.scope).toStrictEqual({
      totalRows: 1000,
      totalColumns: 50,
      returnedRows: 200,
      filteredRows: 120,
      previewTruncated: true,
      input: 'selection',
      inputRows: rowCount,
      inputColumns: width,
      sampleRows: rowCount - omittedRows,
      sampleColumns: width - omittedColumns,
      omittedRows,
      omittedColumns,
    });
  },
);

it('builds result scope and numeric cells from one typed read per coordinate', () => {
  const values = [null, '', 0, false, 'NULL'];
  const value = vi.fn((i: number) => values[i]!);
  const sample = chartSample({
    source: 'data-result/v1',
    result: { returnedRows: values.length },
    previewTruncated: true,
    rowCount: values.length,
    columns: [0],
    sourceRow: (i) => i + 1,
    heading: () => 'Mixed',
    value,
  });
  expect(value).toHaveBeenCalledTimes(5);
  expect(sample.scope).toMatchObject({
    input: 'result',
    totalRows: undefined,
    returnedRows: 5,
    previewTruncated: true,
    omittedRows: 0,
    omittedColumns: 0,
  });
  expect(sample.columns[0]).toMatchObject({
    values,
    numbers: [null, null, 0, null, null],
    count: 1,
  });
});

describe('chart numbers', () => {
  it('accepts signed decimals, including exact zero and small fractions', () => {
    for (const raw of [
      '0',
      '-0.0',
      ' 12.3400 ',
      '+.05',
      '-9.01',
      '0.000000123',
      '9007199254740991',
    ]) {
      expect(chartNumber(raw)).toBe(Number(raw));
    }
  });

  it('does not coerce identifiers, missing values, other units or rounded values', () => {
    for (const raw of [
      '',
      ' ',
      'N/A',
      'NaN',
      '-Infinity',
      '0x10',
      '1e2',
      '1e309',
      '12%',
      '2ms',
      '1,000',
      '3 000',
      '$1',
      '0012',
      '-00.3',
      '+01',
      '.',
      '12px',
      '9007199254740992',
      '-9007199254740993',
      '9007199254740991.1',
      '1.0000000000000001',
      '0.' + '0'.repeat(400) + '1',
      '9'.repeat(400),
    ])
      expect(chartNumber(raw)).toBeNull();
  });
});

it('breaks measure ties in selection order without repeating column letters', () => {
  const sample = chartSample({
    source: 'TSV',
    rowCount: 2,
    columns: [2, 0],
    sourceRow: (i) => i + 2,
    heading: (c) => (c === 0 ? 'A' : 'Sales'),
    value: (i, c) => String(i + c),
  });
  expect(sample.best?.index).toBe(2);
  expect(sample.columns[1]?.label).toBe('A');
});

it('reads only the first 100 × 20 supplied coordinates, preserving raw cells and sorted record numbers', () => {
  const sourceRow = vi.fn((i: number) => 200 - i);
  const heading = vi.fn((col: number) => `Field ${col}`);
  const value = vi.fn((i: number, col: number) =>
    col === 21 ? ' +1.00 ' : i === 1 && col === 30 ? '4' : '',
  );
  const sample = chartSample({
    source: 'TSV',
    rowCount: 50000,
    columns: Array.from({ length: 30 }, (_, i) => 30 - i),
    sourceRow,
    heading,
    value,
  });
  expect(sample.scope).toEqual({
    input: 'selection',
    inputRows: 50000,
    inputColumns: 30,
    sampleRows: 100,
    sampleColumns: 20,
    omittedRows: 49900,
    omittedColumns: 10,
  });
  expect(sourceRow).toHaveBeenCalledTimes(100);
  expect(sample.rows).toEqual(Array.from({ length: 100 }, (_, i) => 200 - i));
  expect(heading).toHaveBeenCalledTimes(20);
  expect(value).toHaveBeenCalledTimes(2000);
  expect(
    value.mock.calls.every(([i, c]) => i >= 0 && i < 100 && c >= 11 && c <= 30),
  ).toBe(true);
  expect(sample.measures.map((c) => c.index)).toEqual([30, 21]);
  expect(sample.best?.cells[0]).toBe(' +1.00 ');
  expect(sample.best?.numbers[0]).toBe(1);
  expect(sample.columns[0]?.label).toBe('AE · Field 30');
});
