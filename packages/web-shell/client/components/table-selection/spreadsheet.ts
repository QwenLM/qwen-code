/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { excelColumnLabel } from '../artifacts/excel-preview-types';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import type { ArtifactWorkspaceOwner } from '../artifacts/artifact-workspace-target';
import type { ExcelPreviewSheet } from '../artifacts/excel-preview-types';
import { selectionRevision } from './selection';

type MergedRange = ExcelPreviewSheet['merges'][number];

export function matchesTableOwner(
  tab: ArtifactPanelTab | undefined,
  owner: ArtifactWorkspaceOwner | undefined,
  sessionId?: string,
) {
  if (
    !owner ||
    (tab?.kind !== 'files' && tab?.kind !== 'file' && tab?.kind !== 'artifact')
  )
    return false;
  return (
    tab.workspaceCwd === owner.cwd &&
    tab.workspaceId === owner.id &&
    (tab.kind === 'files' ||
      !tab.sourceSessionId ||
      tab.sourceSessionId === sessionId)
  );
}

interface Cell {
  row: number;
  col: number;
}

export function delimitedSelection(
  focus: (Cell & { anchor?: Cell }) | undefined,
  rows: { sourceRowIndex: number; cells: string[] }[],
  headers: string[],
  search: string,
  sort?: { column: number; direction: string },
) {
  if (!focus && !search.trim()) return undefined;
  const anchor = focus?.anchor ?? focus;
  const top = focus && anchor ? Math.min(focus.row, anchor.row) : 0;
  const bottom =
    focus && anchor ? Math.max(focus.row, anchor.row) : rows.length - 1;
  const left = focus && anchor ? Math.min(focus.col, anchor.col) : 0;
  const right =
    focus && anchor ? Math.max(focus.col, anchor.col) : headers.length - 1;
  // The preview can shrink one render before its layout effect clears focus.
  if (bottom >= rows.length || right >= headers.length) return undefined;
  return {
    includes: (row: number, col: number) =>
      Boolean(
        focus && row >= top && row <= bottom && col >= left && col <= right,
      ),
    sample: {
      filtered: !focus,
      search: search.trim() || undefined,
      sort: sort
        ? `${excelColumnLabel(sort.column)} ${sort.direction}`
        : undefined,
      rowCount: bottom - top + 1,
      columns: Array.from({ length: right - left + 1 }, (_, i) => i + left),
      dataRevision: selectionRevision([
        rows,
        headers,
        focus,
        top,
        bottom,
        left,
        right,
      ]),
      heading: (col: number) => headers[col]!,
      sourceRow: (i: number) => rows[top + i]!.sourceRowIndex + 1,
      value: (i: number, col: number) => rows[top + i]!.cells[col] ?? '',
    },
  };
}

export function nextSpreadsheetCell(
  key: string,
  row: number,
  col: number,
  rowCount: number,
  columnCount: number,
  merges: readonly MergedRange[],
): { row: number; col: number } | undefined {
  const source = merges.find(
    (merge) =>
      row >= merge.top &&
      row <= merge.bottom &&
      col >= merge.left &&
      col <= merge.right,
  );
  let nextRow = row;
  let nextCol = col;
  if (source) {
    if (key === 'ArrowDown') {
      nextRow = source.bottom + 1;
      nextCol = source.left;
    } else if (key === 'ArrowUp') {
      nextRow = source.top - 1;
      nextCol = source.left;
    } else if (key === 'ArrowRight') {
      nextRow = source.top;
      nextCol = source.right + 1;
    } else if (key === 'ArrowLeft') {
      nextRow = source.top;
      nextCol = source.left - 1;
    } else return undefined;
  } else if (key === 'ArrowDown') nextRow++;
  else if (key === 'ArrowUp') nextRow--;
  else if (key === 'ArrowRight') nextCol++;
  else if (key === 'ArrowLeft') nextCol--;
  else return undefined;
  if (
    nextRow < 0 ||
    nextRow >= rowCount ||
    nextCol < 0 ||
    nextCol >= columnCount
  ) {
    return undefined;
  }
  const target = merges.find(
    (merge) =>
      nextRow >= merge.top &&
      nextRow <= merge.bottom &&
      nextCol >= merge.left &&
      nextCol <= merge.right,
  );
  return target
    ? { row: target.top, col: target.left }
    : { row: nextRow, col: nextCol };
}
