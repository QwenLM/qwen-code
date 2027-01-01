/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellComposerTag } from '../../customization';
import type { WebShellLanguage } from '../../i18n-language';
import { randomUUID } from '../../utils/random-uuid';
import { TABLE_PREVIEW_PREFIX } from '../../utils/table-preview';
import { excelColumnLabel } from '../artifacts/excel-preview-types';
import { selectionMessages } from './messages';

export interface TableSelection {
  source:
    | 'Markdown'
    | 'CSV'
    | 'TSV'
    | 'XLSX'
    | 'data-result/v1'
    | 'data-result/v2';
  result?: {
    resultId?: string;
    source?: string;
    revision?: string;
    returnedRows: number;
  };
  path?: string;
  messageRow?: string;
  version?: string;
  sheet?: string;
  address?: string;
  uncalculated?: boolean;
  totalRows?: number;
  totalColumns?: number;
  returnedRows?: number;
  filteredRows?: number;
  previewTruncated?: boolean;
  filtered?: boolean;
  search?: string;
  filters?: string[];
  sort?: string;
  rowCount: number;
  columns: number[];
  dataRevision?: string;
  viewRevision?: () => string;
  startRow?: number;
  locate?: (sourceRow: number, column: number) => void;
  heading: (column: number) => string;
  sourceRow: (index: number) => number;
  value: (index: number, column: number) => string | number | boolean | null;
}

export function isDataResultSelection(
  source: TableSelection['source'],
): boolean {
  return source === 'data-result/v1' || source === 'data-result/v2';
}

const SAMPLE_LIMIT = 5;
const revisionIds = new WeakMap<object, number>();
let nextRevisionId = 0;

export function isChartEligible(
  selection: Pick<TableSelection, 'rowCount' | 'columns' | 'filtered'>,
): boolean {
  return (
    selection.rowCount > 0 &&
    selection.columns.length > 0 &&
    (!!selection.filtered ||
      (selection.rowCount > 1 && selection.columns.length > 1))
  );
}

function escapePromptChar(char: string): string {
  if (char === '\n' || char === '\t' || char === '\r') return char;
  // Emit one escape per UTF-16 code unit, including both halves of a pair.
  return char
    .split('')
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .join('');
}

// Prompt routing scans the full text for mentions, even inside annotations.
function escapePromptText(text: string): string {
  return text.replace(/[@<>`!$\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, escapePromptChar);
}

// SQL drafts keep normal operators and parameters; only @ can divert an agent.
export function escapeSqlPromptText(text: string): string {
  return text.replace(/[@\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, escapePromptChar);
}

export function selectionRevision(parts: readonly unknown[]): string {
  return JSON.stringify(
    parts.map((part) => {
      if (
        part === null ||
        (typeof part !== 'object' && typeof part !== 'function')
      )
        return part ?? null;
      const key = part as object;
      let id = revisionIds.get(key);
      if (!id) {
        id = ++nextRevisionId;
        revisionIds.set(key, id);
      }
      return `#${id}`;
    }),
  );
}

export function selectionTag(
  selection: TableSelection,
  language: WebShellLanguage,
): WebShellComposerTag {
  const {
    source,
    path,
    sheet,
    version,
    address,
    columns,
    rowCount,
    filters = [],
  } = selection;
  const messages = selectionMessages[language];
  let clipped = false;
  const clip = (text: string, limit = 80) => {
    const clean = text
      .slice(0, limit + 1)
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
    if (clean.length <= limit) return clean;
    clipped = true;
    return clean.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '') + '…';
  };
  const id = randomUUID();
  const context = selection.result;
  const result = context && {
    snapshot: id.slice(0, 8),
    resultId: context.resultId,
    source: context.source,
    revision: context.revision,
    returnedRows: context.returnedRows,
    totalRows: selection.totalRows ?? 'unknown',
  };
  const sampleColumns = columns.slice(0, SAMPLE_LIMIT);
  // Only an explicit point may include the last returned row.
  const available = result && !address ? rowCount - 1 : rowCount;
  const rows = Array.from(
    { length: Math.min(available, SAMPLE_LIMIT) },
    (_, i) => ({
      row: selection.sourceRow(i),
      values: sampleColumns.map((col) => {
        const value = selection.value(i, col);
        return typeof value === 'string' ? clip(value) : value;
      }),
    }),
  );
  const data = {
    source,
    path: path && clip(path, 160),
    messageRow: selection.messageRow && clip(selection.messageRow),
    version: version && clip(version, 128),
    sheet: sheet && clip(sheet),
    address,
    uncalculated: selection.uncalculated,
    previewTruncated: selection.previewTruncated,
    result,
    scope: result
      ? 'limited snapshot; labels only, no retrieval'
      : selection.filtered
        ? 'filtered'
        : 'selection',
    search: selection.search && clip(selection.search),
    filters: filters.slice(0, SAMPLE_LIMIT).map((f) => clip(f)),
    sort: selection.sort,
    rowBasis: isDataResultSelection(source)
      ? 'preview body, 1-based'
      : source === 'Markdown'
        ? 'original body, 1-based'
        : source === 'XLSX'
          ? 'worksheet'
          : 'original records including header, 1-based',
    rowCount,
    columnCount: columns.length,
    columns: sampleColumns.map((col) => ({
      column: excelColumnLabel(col),
      name: clip(selection.heading(col)),
    })),
    rows,
    omitted: {
      rows: rowCount - rows.length,
      columns: columns.length - sampleColumns.length,
      filters: Math.max(0, filters.length - SAMPLE_LIMIT),
      clipped,
    },
  };
  const incomplete =
    data.previewTruncated || Object.values(data.omitted).some(Boolean);
  const name = path ? clip(path.slice(path.lastIndexOf('/') + 1), 32) : source;
  const coord =
    address ??
    (rowCount === 1 && columns.length === 1
      ? `${excelColumnLabel(columns[0]!)}${selection.sourceRow(0)}`
      : `${rowCount}×${columns.length}`);
  const value = [
    result ? `#${result.snapshot}` : name,
    result?.resultId && clip(result.resultId, 20),
    result?.revision && clip(result.revision, 16),
    sheet && clip(sheet, 20),
    coord,
    result ? messages.snapshot : messages.preview,
    incomplete && messages.omitted,
  ]
    .filter(Boolean)
    .join(' · ');
  const json = escapePromptText(JSON.stringify(data));
  return {
    id: `table-selection:${id}`,
    kind: 'table-selection',
    value,
    serialized: TABLE_PREVIEW_PREFIX + json,
  };
}
