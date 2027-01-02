import { useI18n } from '../../i18n';
import { useMemo } from 'react';
import type { DataResult } from './data-result';
import { compareResults } from './result-comparison';
import { shelfMessages } from './result-shelf-messages';
import { sanitizeControlChars } from './toolFormatting';

type Side = { label: string; result: DataResult };
function column(result: DataResult, i: number) {
  const { name, type } = result.columns[i];
  return sanitizeControlChars(`#${i + 1} ${name} (${type})`);
}
function show(value: DataResult['rows'][number][number]) {
  return sanitizeControlChars(JSON.stringify(value));
}

export function ResultComparison({
  left,
  right,
  keys,
  fields,
  onKeysChange,
  onFieldsChange,
}: {
  left: Side;
  right: Side;
  keys: [string, string];
  fields: Map<number, number>;
  onKeysChange: (keys: [string, string]) => void;
  onFieldsChange: (fields: Map<number, number>) => void;
}) {
  const m = shelfMessages[useI18n().language];
  const [a, b] = keys.map(Number);
  const used = new Set(fields.values());
  const diff = useMemo(
    () =>
      keys.every(Boolean)
        ? compareResults(left.result, right.result, [a, b], [...fields])
        : undefined,
    [a, b, fields, keys, left.result, right.result],
  );
  const style =
    'block w-full min-w-0 rounded-md border border-input bg-background p-1.5 text-foreground';
  return (
    <div className="space-y-3 border-t border-border pt-3">
      <p className="font-medium">{m.scope}</p>
      {[left, right].map(({ label, result }, side) => (
        <label key={side} className="block">
          {side ? 'B' : 'A'} · <bdi>{label}</bdi> · {m.key}
          <select
            className={style}
            value={keys[side]}
            onChange={(event) =>
              onKeysChange(
                keys.map((key, i) =>
                  i === side ? event.target.value : key,
                ) as [string, string],
              )
            }
          >
            <option value="">—</option>
            {result.columns.map((_, i) => (
              <option key={i} value={i}>
                {column(result, i)}
              </option>
            ))}
          </select>
        </label>
      ))}
      {diff && (
        <>
          <fieldset className="min-w-0 space-y-2">
            <legend className="font-medium">{m.map}</legend>
            {left.result.columns.map(
              (_, i) =>
                i !== a && (
                  <label key={i} className="block">
                    <bdi>{column(left.result, i)}</bdi>
                    <select
                      className={style}
                      value={fields.get(i) ?? ''}
                      onChange={(event) => {
                        const next = new Map(fields);
                        if (event.target.value === '') next.delete(i);
                        else next.set(i, Number(event.target.value));
                        onFieldsChange(next);
                      }}
                    >
                      <option value="">{m.skip}</option>
                      {right.result.columns.map(
                        (_, j) =>
                          j !== b && (
                            <option
                              key={j}
                              value={j}
                              disabled={fields.get(i) !== j && used.has(j)}
                            >
                              {column(right.result, j)}
                            </option>
                          ),
                      )}
                    </select>
                  </label>
                ),
            )}
          </fieldset>
          <p role="status" className="font-medium">
            {m.matched}: {diff.equal + diff.changed.length}
            {fields.size > 0 &&
              ` · ${m.equal}: ${diff.equal} · ${m.changed}: ${diff.changed.length}`}
          </p>
          {diff.sides.map(({ empty, ambiguous, only }, side) => (
            <div key={side}>
              <strong>{side ? 'B' : 'A'}</strong> · {m.missing}: {empty} ·{' '}
              {m.ambiguous}: {ambiguous}
              <p>
                {m.only} ({only.length})
                {only.length > 0 && (
                  <bdi className="block font-mono whitespace-pre-wrap">
                    {only.map(show).join(', ')}
                  </bdi>
                )}
              </p>
            </div>
          ))}
          {diff.changed.map(({ key, changes }) => (
            <div
              key={JSON.stringify(key)}
              className="border-t border-border pt-2"
            >
              <strong>
                {m.key}: <bdi className="whitespace-pre-wrap">{show(key)}</bdi>
              </strong>
              {changes.map(({ i, j, before, after }) => (
                <p key={i} className="whitespace-pre-wrap">
                  <bdi>
                    A · {column(left.result, i)}: {show(before)}
                  </bdi>
                  <br />
                  <bdi>
                    B · {column(right.result, j)}: {show(after)}
                  </bdi>
                </p>
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
