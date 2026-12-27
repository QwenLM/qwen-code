/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DataResult } from '../messages/data-result';
import { sanitizeControlChars } from '../messages/toolFormatting';
import type { TableSelection } from './selection';

export function resultSelection({
  columns,
  rows,
  truncated,
  totalRows,
  resultId,
  source,
  revision,
}: DataResult): TableSelection {
  return {
    source: 'data-result/v1',
    result: { resultId, source, revision, returnedRows: rows.length },
    previewTruncated: truncated,
    totalRows,
    rowCount: rows.length,
    columns: columns.map((_, i) => i),
    heading: (column) => sanitizeControlChars(columns[column]!.name),
    sourceRow: (index) => index + 1,
    value: (index, column) => {
      const cell = rows[index]![column]!;
      return typeof cell === 'string' ? sanitizeControlChars(cell) : cell;
    },
  };
}
