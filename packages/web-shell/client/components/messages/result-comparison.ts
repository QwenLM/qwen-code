import type { DataResult } from './data-result';

type Row = DataResult['rows'][number];
type Key = NonNullable<Row[number]>;
type Pair = readonly [number, number];

function indexRows(result: DataResult, column: number) {
  const groups = new Map<Key, Row[]>();
  let empty = 0;
  for (const row of result.rows) {
    const key = row[column];
    if (key == null || (typeof key === 'string' && !key.trim())) {
      empty++;
      continue;
    }
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return { groups, empty, ambiguous: 0, only: [] as Key[] };
}

export function compareResults(
  left: DataResult,
  right: DataResult,
  keys: Pair,
  fields: readonly Pair[],
) {
  for (const [side, result] of [left, right].entries()) {
    const columns = [keys, ...fields].map((pair) => pair[side]);
    if (
      new Set(columns).size !== columns.length ||
      columns.some((i) => !Number.isInteger(i) || !result.columns[i])
    )
      return undefined;
  }
  const a = indexRows(left, keys[0]);
  const b = indexRows(right, keys[1]);
  let equal = 0;
  const changed = [];
  for (const key of new Set([...a.groups.keys(), ...b.groups.keys()])) {
    const x = a.groups.get(key) ?? [];
    const y = b.groups.get(key) ?? [];
    if (x.length > 1 || y.length > 1) {
      a.ambiguous += x.length;
      b.ambiguous += y.length;
    } else if (!x.length) b.only.push(key);
    else if (!y.length) a.only.push(key);
    else {
      const changes = fields
        .filter(([i, j]) => x[0][i] !== y[0][j])
        .map(([i, j]) => ({ i, j, before: x[0][i], after: y[0][j] }));
      if (changes.length) changed.push({ key, changes });
      else equal++;
    }
  }
  return {
    equal,
    changed,
    sides: [a, b].map(({ empty, ambiguous, only }) => ({
      empty,
      ambiguous,
      only,
    })),
  };
}
