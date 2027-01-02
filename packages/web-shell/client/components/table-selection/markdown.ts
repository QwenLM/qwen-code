/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { KeyboardEvent } from 'react';
import type {
  EnhancedTableData,
  EnhancedTableRow,
  ColumnFilter,
} from '../messages/EnhancedMarkdownTable';
import { excelColumnLabel } from '../artifacts/excel-preview-types';
import type { SelectionRange } from '../messages/table-value-format';
import {
  isChartEligible,
  selectionRevision,
  type TableSelection,
} from './selection';

const contentRevisions = new WeakMap<EnhancedTableData, string>();
const rowIndexes = new WeakMap<
  EnhancedTableData,
  Map<EnhancedTableRow, number>
>();
const visibleRevisions = new WeakMap<
  EnhancedTableData,
  WeakMap<EnhancedTableRow[], string>
>();

function visibleRevision(
  table: EnhancedTableData,
  rows: EnhancedTableRow[],
): string {
  let cache = visibleRevisions.get(table);
  if (!cache) {
    cache = new WeakMap();
    visibleRevisions.set(table, cache);
  }
  const cached = cache.get(rows);
  if (cached !== undefined) return cached;
  let indexes = rowIndexes.get(table);
  if (!indexes) {
    indexes = new Map(table.rows.map((row, index) => [row, index]));
    rowIndexes.set(table, indexes);
  }
  const signature = `${rows.length}:${rows.map((row) => indexes!.get(row) ?? -1).join(',')}`;
  cache.set(rows, signature);
  return signature;
}

function contentRevision(table: EnhancedTableData): string {
  const cached = contentRevisions.get(table);
  if (cached) return cached;
  let first = 2166136261;
  let second = 374761393;
  const mix = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      first = Math.imul(first ^ code, 16777619);
      second = Math.imul(second ^ code, 2246822519);
    }
  };
  const mixText = (text: string) => {
    mix(String(text.length));
    mix(':');
    mix(text);
  };
  for (const header of table.headers) {
    mixText(header.text);
    mix('\0');
  }
  table.rows.forEach((row, index) => {
    mixText(String(index));
    mix('\0');
    for (const cell of row.cells) {
      mixText(cell.text);
      mix('\0');
    }
    mix('\0');
  });
  const revision = `${table.columnCount}:${table.rows.length}:${first >>> 0}:${second >>> 0}`;
  contentRevisions.set(table, revision);
  return revision;
}

export function markdownSelection(
  table: EnhancedTableData,
  rows: EnhancedTableRow[],
  columns: number[],
  bounds: { minRow: number; maxRow: number } | null,
  search: string,
  filters: Record<number, ColumnFilter>,
  sort: { columnIndex: number; direction: string } | null,
): TableSelection | undefined {
  const hasFilter = search.trim() !== '' || Object.keys(filters).length > 0;
  if ((!bounds && !hasFilter) || (bounds && bounds.maxRow >= rows.length))
    return undefined;
  const start = bounds?.minRow ?? 0;
  const filtered = !bounds;
  const rowCount = bounds ? bounds.maxRow - start + 1 : rows.length;
  const chartEligible = isChartEligible({ rowCount, columns, filtered });
  return {
    source: 'Markdown',
    totalRows: table.rows.length,
    totalColumns: table.columnCount,
    filteredRows: hasFilter ? rows.length : undefined,
    startRow: start,
    viewRevision: () =>
      `${contentRevision(table)}:${visibleRevision(table, rows)}`,
    filtered,
    search: search.trim() || undefined,
    filters: Object.entries(filters).map(([index, f]) => {
      const rules = [
        f.selectedValues && `in ${f.selectedValues.length} values`,
        f.textFilter && `${f.textFilter.operator} ${f.textFilter.value}`,
        f.numberFilter &&
          `${f.numberFilter.operator} ${f.numberFilter.value} ${f.numberFilter.valueTo ?? ''}`.trim(),
      ];
      return `${excelColumnLabel(Number(index))}: ${rules.filter(Boolean).join(', ')}`;
    }),
    sort: sort
      ? `${excelColumnLabel(sort.columnIndex)} ${sort.direction}`
      : undefined,
    rowCount,
    columns,
    dataRevision: chartEligible
      ? `${contentRevision(table)}:${visibleRevision(table, rows)}:${bounds?.minRow ?? ''}:${bounds?.maxRow ?? ''}`
      : rowCount && columns.length
        ? selectionRevision([table, rows, start])
        : undefined,
    heading: (col) => table.headers[col]?.text ?? '',
    sourceRow: (i) => table.rows.indexOf(rows[start + i]!) + 1,
    value: (i, col) => rows[start + i]!.cells[col]?.text ?? '',
  };
}

export function selectWithKeyboard(
  event: KeyboardEvent<HTMLDivElement>,
  selection: SelectionRange | null,
  rowCount: number,
  columns: number[],
  rtl: boolean,
  setSelection: (selection: SelectionRange | null) => void,
) {
  if (
    event.target !== event.currentTarget ||
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    !rowCount ||
    !columns.length
  )
    return;
  if (event.key === 'Escape') {
    setSelection(null);
    return;
  }
  if (
    !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', ' '].includes(
      event.key,
    )
  )
    return;
  event.preventDefault();
  const dx =
    (event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0) *
    (rtl ? -1 : 1);
  const dy = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
  const row = selection
    ? Math.max(0, Math.min(rowCount - 1, selection.focusRow + dy))
    : 0;
  const col =
    columns[
      selection
        ? Math.max(
            0,
            Math.min(
              columns.length - 1,
              columns.indexOf(selection.focusCol) + dx,
            ),
          )
        : 0
    ]!;
  const extend = selection && event.shiftKey;
  setSelection({
    anchorRow: extend ? selection.anchorRow : row,
    anchorCol: extend ? selection.anchorCol : col,
    focusRow: row,
    focusCol: col,
  });
}
