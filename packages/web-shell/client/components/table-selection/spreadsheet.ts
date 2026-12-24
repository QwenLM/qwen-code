/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { KeyboardEvent } from 'react';
import { excelColumnLabel } from '../artifacts/excel-preview-types';
import type { ArtifactPanelTab } from '../artifacts/ArtifactPanel';
import type { ArtifactWorkspaceOwner } from '../artifacts/artifact-workspace-target';
import { selectionRevision } from './selection';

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

export function moveCell(
  event: KeyboardEvent<HTMLTableCellElement>,
  row: number,
  col: number,
) {
  if (
    event.altKey ||
    event.metaKey ||
    event.ctrlKey ||
    !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)
  )
    return;
  const cell = event.currentTarget;
  const y =
    event.key === 'ArrowDown' ? cell.rowSpan : event.key === 'ArrowUp' ? -1 : 0;
  const x =
    event.key === 'ArrowRight'
      ? cell.colSpan
      : event.key === 'ArrowLeft'
        ? -1
        : 0;
  const body = cell.closest('tbody');
  const targetRow = row + y;
  const targetCol = col + x;
  if (!body || targetRow < 0 || targetCol < 0) return;
  let next = body.querySelector<HTMLTableCellElement>(
    `tr[data-index="${targetRow}"] td[data-col="${targetCol}"]`,
  );
  // A covered coordinate has no td. The mounted span may start below the
  // source master when the sheet is virtualized.
  if (!next) {
    for (const span of body.querySelectorAll<HTMLTableCellElement>(
      'td[data-col][rowspan],td[data-col][colspan]',
    )) {
      const top = Number(span.parentElement?.dataset.index);
      const left = Number(span.dataset.col);
      if (
        top <= targetRow &&
        targetRow < top + span.rowSpan &&
        left <= targetCol &&
        targetCol < left + span.colSpan
      ) {
        next = span;
        break;
      }
    }
  }
  if (!next) return;
  event.preventDefault();
  next.focus();
  return {
    row: Number(next.parentElement?.dataset.index),
    col: Number(next.dataset.col),
  };
}
