import { expect, it } from 'vitest';
import { parseDataResult, type DataResult } from './data-result';
import { compareResults } from './result-comparison';

function table(rows: DataResult['rows']) {
  const columns = ['id', 'value', 'value'].map((name) => ({
    name,
    type: 'scalar',
  }));
  return parseDataResult(
    'data-result/v1 ' + JSON.stringify({ columns, rows, truncated: false }),
  )!;
}

it('joins reordered keys and compares only explicit pairs, including duplicate column names', () => {
  const a = table([
    [1, 'a', 3],
    [2, 'b', null],
    [3, 'c', 0],
  ]);
  const b = table([
    [null, 2, 'b'],
    ['3', 1, 'A'],
    [1, 4, 'c'],
  ]);
  expect(
    compareResults(
      a,
      b,
      [0, 1],
      [
        [2, 0],
        [1, 2],
      ],
    ),
  ).toEqual({
    equal: 1,
    changed: [
      {
        key: 1,
        changes: [
          { i: 2, j: 0, before: 3, after: '3' },
          { i: 1, j: 2, before: 'a', after: 'A' },
        ],
      },
    ],
    sides: [
      { empty: 0, ambiguous: 0, only: [3] },
      { empty: 0, ambiguous: 0, only: [4] },
    ],
  });
  expect(compareResults(a, b, [0, 1], [])?.changed).toEqual([]);
});

it('excludes both sides of ambiguous keys, even without a counterpart, and counts empty rows', () => {
  const rows = (keys: Array<string | number | boolean | null>) =>
    table(keys.map((k) => [k, 0, 1]));
  const a = rows([null, '', '  ', 0, false, 1, 'two', 'two', 'three', 'three']);
  const b = rows(['0', false, 1, 1, 'two', 0, ' four ', 'four']);
  expect(compareResults(a, b, [0, 0], [[1, 1]])).toEqual({
    equal: 2,
    changed: [],
    sides: [
      { empty: 3, ambiguous: 5, only: [] },
      { empty: 0, ambiguous: 3, only: ['0', ' four ', 'four'] },
    ],
  });
});

it('does not match by position and distinguishes null, strings and booleans', () => {
  const a = table([
    [1, null, false],
    ['1', 'null', true],
  ]);
  const b = table([
    ['1', 'null', true],
    [1, 'null', 'false'],
  ]);
  expect(
    compareResults(
      a,
      b,
      [0, 0],
      [
        [1, 1],
        [2, 2],
      ],
    )?.changed,
  ).toEqual([
    {
      key: 1,
      changes: [
        { i: 1, j: 1, before: null, after: 'null' },
        { i: 2, j: 2, before: false, after: 'false' },
      ],
    },
  ]);
});

it('rejects stale, repeated and overlapping column selections even on empty inputs', () => {
  const a = table([]);
  expect(compareResults(a, a, [0, 0], [])?.equal).toBe(0);
  expect(compareResults(a, a, [3, 0], [])).toBeUndefined();
  expect(compareResults(a, a, [0, 0], [[1, 0]])).toBeUndefined();
  expect(
    compareResults(
      a,
      a,
      [0, 0],
      [
        [1, 2],
        [2, 2],
      ],
    ),
  ).toBeUndefined();
  expect(
    compareResults(
      a,
      a,
      [0, 0],
      [
        [1, 2],
        [1, 1],
      ],
    ),
  ).toBeUndefined();
  expect(compareResults(a, a, [0, 0], [[1, -1]])).toBeUndefined();
});
