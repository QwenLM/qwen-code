import { describe, expect, it, vi } from 'vitest';
import { parseDataResult, resultTsv } from './data-result';
import { detectTablePaste } from '../../utils/largePaste';

const column = { name: 'total', type: 'decimal' };
const sample = { columns: [column], rows: [[10]], truncated: false };
const encode = (change: Record<string, unknown>) =>
  'data-result/v1 ' + JSON.stringify({ ...sample, ...change });

describe('data-result/v1', () => {
  it('keeps positional duplicate names and accepts the exact row and cell limits', () => {
    const rows = Array.from({ length: 200 }, () => [
      null,
      0,
      true,
      false,
      -12.7,
      '999999999999999999',
      '',
      '0',
      1,
      2,
    ]);
    const value = { columns: Array(10).fill(column), rows, totalRows: 200 };
    expect(parseDataResult(encode(value) + '\n')).toEqual({
      ...sample,
      ...value,
    });
    expect(parseDataResult(encode({ rows: [], totalRows: 0 }))).toMatchObject({
      rows: [],
      totalRows: 0,
    });
    expect(parseDataResult(encode({ truncated: true }))).toEqual({
      ...sample,
      truncated: true,
    });
  });

  it('never parses unmarked or oversized payloads, even valid envelopes', () => {
    const parse = vi.spyOn(JSON, 'parse');
    const large = encode({ rows: Array(12).fill(['x'.repeat(2000)]) });
    try {
      for (const text of [
        JSON.stringify(sample),
        'data-result/v2 {}',
        '```json\n' + encode({}) + '\n```',
        'log ' + encode({}),
        large,
      ]) {
        expect(parseDataResult(text)).toBeUndefined();
      }
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('rejects duplicate keys, lossy numeric literals, wrappers, clipping and nested data', () => {
    for (const text of [
      encode({}).replace('"truncated"', '"truncated":true,"truncated"'),
      encode({}).replace('10', '10.0000000000000001'),
      encode({}).replace('10', '1e999'),
      encode({}).replace('10', '['.repeat(8000) + ']'.repeat(8000)),
      encode({}).slice(0, -1),
      encode({}) + '\nwarning',
      encode({}) + '\n' + encode({}),
      'data-result/v1 null',
      'data-result/v1 []',
      'data-result/v1 ' + JSON.stringify(encode({})),
    ])
      expect(parseDataResult(text)).toBeUndefined();
  });

  it.each([
    { columns: [] },
    { columns: [null] },
    { columns: [{ name: 'x' }] },
    { columns: [{ ...column, name: ' ' }] },
    { columns: [{ ...column, type: 'x'.repeat(65) }] },
    { columns: [{ ...column, extra: 'error' }] },
    { columns: Array(41).fill(column), rows: [] },
    {
      columns: Array(40).fill(column),
      rows: Array(51).fill(Array(40).fill(1)),
    },
    { rows: Array(201).fill([1]) },
    { rows: [[]] },
    { rows: [[1, 2]] },
    { rows: '1' },
    { rows: [['x'.repeat(2049)]] },
    { rows: [[{}]] },
    { rows: [[Number.MAX_SAFE_INTEGER + 1]] },
    { totalRows: null },
    { totalRows: -1 },
    { totalRows: 0 },
    { totalRows: 2 },
    { totalRows: '1' },
    { truncated: undefined },
    { truncated: 'false' },
    { truncated: true, totalRows: 1 },
    { truncated: true, totalRows: 1.5 },
    { truncated: true, totalRows: 1e20 },
    { resultId: 4 },
    { revision: '' },
    { source: 'x'.repeat(257) },
    { displaySql: 'x'.repeat(4097) },
    { error: 'failure' },
    { sql: 'hidden' },
    { canCopy: false },
  ])('falls back for invalid case %#', (change) => {
    expect(parseDataResult(encode(change))).toBeUndefined();
  });

  it('can paste copied rows with quoted text back into the composer', () => {
    const tsv = resultTsv(
      {
        columns: [column, { name: 'a"b', type: 'text' }],
        rows: [
          [1, 'a"b'],
          [2, '=1+1'],
        ],
        truncated: false,
      },
      false,
    );
    expect(detectTablePaste(tsv, '', 0)?.sample).toEqual([
      ['total', 'a"b'],
      ['1', 'a"b'],
      ['2', "'=1+1"],
    ]);
  });

  it('neutralizes formula prefixes, quotes and extra clipboard cells in both grids', () => {
    const data = {
      columns: [{ name: '=id', type: '@text' }],
      rows: [
        [' \t+2'],
        ['\n-1'],
        ['\u200b@cmd'],
        ['＝1'],
        ['"=a"'],
        ['x\ty\nz\r\u2028a'],
        [-42],
        [null],
      ],
      truncated: false,
    };
    expect(resultTsv(data, false)).toBe(
      `'=id\n'  +2\n' -1\n'\u200b@cmd\n'＝1\n"'""=a"""\nx y z\\r a\n-42\n`,
    );
    expect(resultTsv(data, true)).toBe("Field\tType\n'=id\t'@text");
  });
});
