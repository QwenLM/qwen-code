/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { excelColumnLabel } from '../artifacts/excel-preview-types';
import type { TableSelection } from '../table-selection/selection';

export function chartNumber(raw: string): number | null {
  const text = raw.trim();
  if (!/^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+)$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER)
    return null;

  // Compare decimal spellings, not just isSafeInteger: 1.0000000000000001
  // would round to the safe integer 1. JS prints very small values as 1e-7.
  const [whole, fraction] = text.replace(/^[+-]/, '').split('.');
  const decimals = fraction?.match(/^\d*[1-9]/)?.[0];
  const normalized = (whole || '0') + (decimals ? `.${decimals}` : '');
  const [digits, exponent] = String(Math.abs(value)).split('e-');
  const printed = exponent
    ? `0.${'0'.repeat(Number(exponent) - 1)}${digits!.replace('.', '')}`
    : digits;
  return printed === normalized ? value : null;
}

export type ChartSample = ReturnType<typeof chartSample>;

export function sameSample(a: ChartSample, b: ChartSample) {
  return (
    a === b ||
    (a.rows.length === b.rows.length &&
      a.columns.length === b.columns.length &&
      a.rows.every((row, i) => row === b.rows[i]) &&
      a.columns.every((c, i) => {
        const next = b.columns[i]!;
        return (
          c.index === next.index &&
          c.name === next.name &&
          c.cells.every((cell, j) => cell === next.cells[j])
        );
      }))
  );
}

export function chartSample(selection: TableSelection) {
  const rows = Array.from(
    { length: Math.min(100, selection.rowCount) },
    (_, i) => selection.sourceRow(i),
  );
  const columns = selection.columns.slice(0, 20).map((index) => {
    const cells = rows.map((_, i) => selection.value(i, index));
    const numbers = cells.map(chartNumber);
    const letter = excelColumnLabel(index);
    const name = selection.heading(index);
    return {
      index,
      letter,
      name,
      label: name && name !== letter ? `${letter} · ${name}` : letter,
      cells,
      numbers,
      count: numbers.filter((n) => n !== null).length,
    };
  });
  const measures = columns.filter((column) => column.count > 0);
  const best = Math.max(0, ...measures.map((column) => column.count));
  return {
    rows,
    columns,
    measures,
    best: measures.find((c) => c.count === best),
  };
}
