/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  normalizeArtifactMimeType,
  workspaceFileExtension,
} from './artifact-mime';

export const MAX_DELIMITED_PREVIEW_BYTES = 10 * 1024 * 1024;
export const MAX_DELIMITED_SOURCE_BYTES = 4 * 1024 * 1024;
export const MAX_DELIMITED_PREVIEW_CELLS = 100_000;
export const MAX_DELIMITED_PREVIEW_ROWS = 50_000;
export const MAX_DELIMITED_PREVIEW_COLUMNS = 500;

export type DelimitedSeparator = ',' | '\t';

export type DelimitedTruncationReason = 'cells' | 'rows' | 'columns';

export interface DelimitedTableParseOptions {
  delimiter?: DelimitedSeparator | 'auto';
  workspacePath?: string;
  mimeType?: string;
  maxCells?: number;
  maxRows?: number;
  maxColumns?: number;
}

export interface DelimitedTableParseResult {
  delimiter: DelimitedSeparator;
  rows: string[][];
  columnCount: number;
  truncated: boolean;
  truncatedReason?: DelimitedTruncationReason;
}

const UTF8_BOM = '\uFEFF';

export function stripUtf8Bom(text: string): string {
  return text.startsWith(UTF8_BOM) ? text.slice(1) : text;
}

function countSeparatorPerLine(
  text: string,
  separator: DelimitedSeparator,
  maxLines: number,
): { total: number; nonZeroLines: number; consistentLines: number } {
  let inQuotes = false;
  let lineCount = 0;
  let currentHits = 0;
  const counts: number[] = [];

  for (let i = 0; i < text.length && lineCount < maxLines; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i++;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === separator) {
      currentHits++;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      counts.push(currentHits);
      currentHits = 0;
      lineCount++;
    }
  }
  if (lineCount < maxLines && (currentHits > 0 || counts.length === 0)) {
    counts.push(currentHits);
  }

  let total = 0;
  let nonZeroLines = 0;
  const freq = new Map<number, number>();
  for (const count of counts) {
    total += count;
    if (count > 0) {
      nonZeroLines++;
      freq.set(count, (freq.get(count) ?? 0) + 1);
    }
  }
  let consistentLines = 0;
  for (const occurrences of freq.values()) {
    if (occurrences > consistentLines) consistentLines = occurrences;
  }
  return { total, nonZeroLines, consistentLines };
}

export function detectDelimiter(
  rawText: string,
  options?: Pick<
    DelimitedTableParseOptions,
    'delimiter' | 'workspacePath' | 'mimeType'
  >,
): DelimitedSeparator {
  if (options?.delimiter === ',' || options?.delimiter === '\t') {
    return options.delimiter;
  }
  const ext = workspaceFileExtension(options?.workspacePath);
  const mime = normalizeArtifactMimeType(options?.mimeType);
  if (ext === '.tsv' || (!ext && mime === 'text/tab-separated-values')) {
    return '\t';
  }
  const text = stripUtf8Bom(rawText);
  const commaStats = countSeparatorPerLine(text, ',', 20);
  const tabStats = countSeparatorPerLine(text, '\t', 20);
  if (ext === '.csv' || (!ext && mime === 'text/csv')) {
    if (commaStats.total === 0 && tabStats.total > 0) {
      return '\t';
    }
    return ',';
  }
  if (tabStats.total === 0 && commaStats.total === 0) {
    return ',';
  }
  if (tabStats.consistentLines !== commaStats.consistentLines) {
    return tabStats.consistentLines > commaStats.consistentLines ? '\t' : ',';
  }
  if (tabStats.nonZeroLines !== commaStats.nonZeroLines) {
    return tabStats.nonZeroLines > commaStats.nonZeroLines ? '\t' : ',';
  }
  return tabStats.total > commaStats.total ? '\t' : ',';
}

export function parseDelimitedTable(
  rawText: string,
  options?: DelimitedTableParseOptions,
): DelimitedTableParseResult {
  const text = stripUtf8Bom(rawText);
  const delimiter = detectDelimiter(text, options);
  const maxCells = options?.maxCells ?? MAX_DELIMITED_PREVIEW_CELLS;
  const maxRows = options?.maxRows ?? MAX_DELIMITED_PREVIEW_ROWS;
  const maxColumns = options?.maxColumns ?? MAX_DELIMITED_PREVIEW_COLUMNS;

  if (text.length === 0) {
    return {
      delimiter,
      rows: [],
      columnCount: 0,
      truncated: false,
    };
  }

  const rows: string[][] = [];
  let columnCount = 0;
  let truncated = false;
  let truncatedReason: DelimitedTruncationReason | undefined;

  let currentRow: string[] = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;

  const pushField = () => {
    if (currentRow.length < maxColumns) {
      currentRow.push(field);
    } else {
      truncated = true;
      truncatedReason ??= 'columns';
    }
    field = '';
    atFieldStart = true;
  };

  const commitRow = (): boolean => {
    if (rows.length >= maxRows) {
      truncated = true;
      truncatedReason ??= 'rows';
      return false;
    }
    const nextColumns = Math.max(columnCount, currentRow.length);
    if (rows.length === 0 && nextColumns > maxCells) {
      rows.push(currentRow.slice(0, maxCells));
      columnCount = Math.max(0, maxCells);
      truncated = true;
      truncatedReason ??= 'cells';
      return false;
    }
    if ((rows.length + 1) * nextColumns > maxCells) {
      truncated = true;
      truncatedReason ??= 'cells';
      return false;
    }
    rows.push(currentRow);
    columnCount = nextColumns;
    currentRow = [];
    return true;
  };

  let i = 0;
  let stopped = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
      continue;
    }

    if (atFieldStart && ch === '"') {
      inQuotes = true;
      atFieldStart = false;
      i++;
      continue;
    }

    if (ch === delimiter) {
      pushField();
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      pushField();
      if (!commitRow()) {
        stopped = true;
        break;
      }
      if (ch === '\r' && text[i + 1] === '\n') {
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    field += ch;
    atFieldStart = false;
    i++;
  }

  if (
    !stopped &&
    (currentRow.length > 0 || field.length > 0 || !atFieldStart)
  ) {
    pushField();
    commitRow();
  }

  return {
    delimiter,
    rows,
    columnCount,
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
  };
}

function escapeTsvCell(value: string): string {
  if (/[\t\r\n"]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function serializeRowsAsTsv(
  rows: readonly (readonly string[])[],
  columnCount: number,
): string {
  return rows
    .map((row) =>
      Array.from({ length: columnCount }, (_, c) =>
        escapeTsvCell(row[c] ?? ''),
      ).join('\t'),
    )
    .join('\n');
}

const NUMERIC_PREFIX_SUFFIX_RE =
  /^\s*[+-]?[$€£¥₹]?[+-]?\s*(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d*)?|\.\d+)%?\s*$/;

/**
 * Parses a display value into a comparable finite number when it looks like a
 * formatted number (plain numeric, thousands-separated, currency, or percent).
 */
export function parseSortableNumber(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !NUMERIC_PREFIX_SUFFIX_RE.test(trimmed)) return undefined;
  const isPercent = trimmed.endsWith('%');
  const cleaned = trimmed.replace(/[$€£¥₹,%\s]/g, '');
  if (!cleaned || cleaned === '+' || cleaned === '-') return undefined;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return undefined;
  return isPercent ? num / 100 : num;
}

export function compareDelimitedCells(left: string, right: string): number {
  const leftNum = parseSortableNumber(left);
  const rightNum = parseSortableNumber(right);
  if (leftNum !== undefined && rightNum !== undefined) {
    return leftNum - rightNum;
  }
  // Partition numeric vs text to guarantee a total order (no cycles).
  if (leftNum !== undefined) return -1;
  if (rightNum !== undefined) return 1;
  return left.localeCompare(right, undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}
