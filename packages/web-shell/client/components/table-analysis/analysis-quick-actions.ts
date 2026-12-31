/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChartSample } from './chart-data';
import { isNonblank } from './column-profile';

type Column = ChartSample['columns'][number];
type Action = {
  kind: 'missing' | 'trend' | 'rank' | 'share' | 'outliers';
  columns: Column[];
};

function isDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)
  );
}

export function analysisQuickActions({ columns }: ChartSample): Action[] {
  const actions: Action[] = [];
  const missing = columns.find((c) => c.values.some((v) => !isNonblank(v)));
  if (missing) actions.push({ kind: 'missing', columns: [missing] });

  const measures = columns.filter(
    (c) =>
      c.count >= 2 &&
      c.values.every((v, i) => !isNonblank(v) || c.numbers[i] !== null),
  );
  if (!measures.length) return actions;

  let trend: Column[] | undefined;
  let rank: Column[] | undefined;
  let share: Column[] | undefined;
  for (const column of columns) {
    if (column.count) continue;
    const labels = column.values.map((v) => String(v ?? '').trim());
    const time = labels.every((v) => !v || isDate(v));
    if (!time && labels.some((v) => /^[+-]?\d/.test(v))) continue;
    const measure = measures.find((c) => {
      const paired = labels.filter((v, i) => v && c.numbers[i] !== null);
      return new Set(paired).size >= 2;
    });
    if (!measure) continue;
    if (time) {
      trend ??= [column, measure];
    } else {
      rank ??= [column, measure];
      if (!share && labels.every(Boolean)) {
        const additive = measures.find(
          (c) =>
            c.numbers.every((n) => n !== null && n >= 0) &&
            c.numbers.some((n) => n !== null && n > 0),
        );
        if (additive) share = [column, additive];
      }
    }
  }
  if (trend) actions.push({ kind: 'trend', columns: trend });
  if (rank) actions.push({ kind: 'rank', columns: rank });
  if (share) actions.push({ kind: 'share', columns: share });
  const varying = measures.find(
    (c) =>
      c.count >= 3 && new Set(c.numbers.filter((n) => n !== null)).size > 1,
  );
  if (varying) actions.push({ kind: 'outliers', columns: [varying] });
  return actions.slice(0, 3);
}
