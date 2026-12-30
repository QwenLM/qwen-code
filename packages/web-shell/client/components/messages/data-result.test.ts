import { describe, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import {
  acpDataResult,
  parseDataResult,
  resultTsv,
  resultValue,
} from './data-result';
import { detectTablePaste } from '../../utils/largePaste';

const column = { name: 'total', type: 'decimal' };
const sample = { columns: [column], rows: [[10]], truncated: false };
const encode = (change: Record<string, unknown>) =>
  'data-result/v1 ' + JSON.stringify({ ...sample, ...change });

describe('data-result/v1 and v2', () => {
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
        'data-result/v3 {}',
        '```json\n' + encode({}) + '\n```',
        'log ' + encode({}),
        large,
        'data-result/v2 ' +
          JSON.stringify({
            ...sample,
            rows: Array(12).fill(['x'.repeat(2000)]),
            execution: { status: 'success' },
          }),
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
    { execution: { status: 'success' } },
    { error: 'failure' },
    { sql: 'hidden' },
    { canCopy: false },
  ])('falls back for invalid case %#', (change) => {
    expect(parseDataResult(encode(change))).toBeUndefined();
  });

  it('keeps v1 strict and adds optional execution metadata only to v2', () => {
    const execution = {
      status: 'success',
      durationMs: 1250,
      timestamp: '2026-12-28T10:15:30.250Z',
      engine: 'DuckDB 1.1.3',
    };
    expect(
      parseDataResult(
        'data-result/v2 ' + JSON.stringify({ ...sample, execution }),
      ),
    ).toEqual({ ...sample, execution });
    expect(parseDataResult('data-result/v2 ' + JSON.stringify(sample))).toEqual(
      sample,
    );
    expect(parseDataResult(encode({ execution }))).toBeUndefined();
  });

  it('bounds v2 execution values and rejects malformed or non-canonical payloads', () => {
    for (const execution of [
      { status: 'success' },
      { status: 'error' },
      { status: 'cancelled' },
      { durationMs: 0 },
      { durationMs: Number.MAX_SAFE_INTEGER },
      { timestamp: '2026-12-28T10:15:30Z' },
      { timestamp: '2024-02-29T23:59:59.999Z' },
      { engine: 'e'.repeat(128) },
    ]) {
      const text = 'data-result/v2 ' + JSON.stringify({ ...sample, execution });
      expect(parseDataResult(text)).toEqual({ ...sample, execution });
    }
    const payload = (execution: unknown) =>
      'data-result/v2 ' + JSON.stringify({ ...sample, execution });
    for (const execution of [
      null,
      [],
      {},
      { status: 'failed' },
      { status: 'SUCCESS' },
      { status: 1 },
      { durationMs: -1 },
      { durationMs: 1.5 },
      { durationMs: Number.MAX_SAFE_INTEGER + 1 },
      { durationMs: '10' },
      { timestamp: '2026-12-28' },
      { timestamp: '2026-12-28T10:15:30+00:00' },
      { timestamp: '2026-02-30T10:15:30Z' },
      { timestamp: '2026-12-28T24:00:00Z' },
      { timestamp: '2026-12-28T10:15:60Z' },
      { timestamp: '2026-12-28T10:15:30.25Z' },
      { timestamp: 1798452930 },
      { engine: ' ' },
      { engine: 1 },
      { engine: 'e'.repeat(129) },
      { status: 'success', extra: true },
    ])
      expect(parseDataResult(payload(execution))).toBeUndefined();
    for (const text of [
      'data-result/v2 {}',
      payload({ status: 'success' }).replace(
        '"status"',
        '"status":"success","status"',
      ),
      payload({ durationMs: 1000 }).replace('1000', '1e3'),
      payload({ durationMs: 1000 }).replace('1000', '1000.0'),
      payload({ engine: 'DB' }).replace('DB', 'D\\u0042'),
      payload({ status: 'success' }).replace('{', '{ '),
    ])
      expect(parseDataResult(text)).toBeUndefined();
  });

  it('keeps v1 resultValue unchanged and orders v2 metadata deterministically', () => {
    expect(resultValue(sample)).toBe(
      '{"columns":[{"name":"total","type":"decimal"}],"rows":[[10]],"truncated":false}',
    );
    const execution = {
      engine: 'DuckDB',
      timestamp: '2026-12-28T10:15:30Z',
      durationMs: 25,
      status: 'success',
    };
    const left = parseDataResult(
      'data-result/v2 ' + JSON.stringify({ ...sample, execution }),
    )!;
    const right = parseDataResult(
      'data-result/v2 ' +
        JSON.stringify({
          execution: {
            status: 'success',
            durationMs: 25,
            timestamp: '2026-12-28T10:15:30Z',
            engine: 'DuckDB',
          },
          truncated: false,
          rows: [[10]],
          columns: [{ type: 'decimal', name: 'total' }],
        }),
    )!;
    expect(resultValue(right)).toBe(resultValue(left));
    expect(resultValue(left)).toBe(
      '{"columns":[{"name":"total","type":"decimal"}],"rows":[[10]],"truncated":false,"execution":{"status":"success","durationMs":25,"timestamp":"2026-12-28T10:15:30Z","engine":"DuckDB"}}',
    );
  });

  it('projects v2 metadata from a single unambiguous ACP text result', () => {
    const text =
      'data-result/v2 ' +
      JSON.stringify({ ...sample, execution: { status: 'cancelled' } });
    const tool = (change: Partial<ACPToolCall> = {}): ACPToolCall => ({
      callId: 'call',
      toolName: 'query',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
      ...change,
    });
    expect(acpDataResult(tool())?.execution).toEqual({ status: 'cancelled' });
    expect(acpDataResult(tool({ rawOutput: 'different' }))).toBeUndefined();
    expect(acpDataResult(tool({ wasCancelled: true }))).toBeUndefined();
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
