/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { estimateTextWidthPx } from '../messages/table-column-widths';

export const MIN_SPREADSHEET_COL_WIDTH = 72;
export const MAX_SPREADSHEET_COL_WIDTH = 420;
export const DEFAULT_EMPTY_COL_WIDTH = 96;
export const MAX_RESIZED_SPREADSHEET_COL_WIDTH = 640;

const DEFAULT_SAMPLE_ROWS = 200;
const CELL_HORIZONTAL_CHROME_PX = 20;
const DEFAULT_HEADER_CHROME_PX = 28;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function nearestRankPercentile(
  sortedAscending: readonly number[],
  percentile: number,
): number {
  if (sortedAscending.length === 0) return 0;
  const index = Math.min(
    sortedAscending.length - 1,
    Math.max(0, Math.ceil(sortedAscending.length * percentile) - 1),
  );
  return sortedAscending[index]!;
}

/**
 * Converts an Excel worksheet column width (expressed in Calibri 11pt average
 * character widths) into a bounded pixel width suitable for Web Shell preview.
 */
export function excelCharWidthToPx(
  charWidth: number | undefined,
): number | undefined {
  if (
    typeof charWidth !== 'number' ||
    !Number.isFinite(charWidth) ||
    charWidth <= 0
  ) {
    return undefined;
  }
  return clamp(
    charWidth * 8 + 12,
    MIN_SPREADSHEET_COL_WIDTH,
    MAX_SPREADSHEET_COL_WIDTH,
  );
}

export interface SpreadsheetColumnWidthInput {
  columnCount: number;
  rowCount: number;
  getCellText: (row: number, col: number) => string;
  getHeaderText?: (col: number) => string;
  explicitWidthsPx?: readonly (number | undefined)[];
  maxSampleRows?: number;
  headerChromePx?: number;
}

/**
 * Computes per-column pixel widths for Excel and CSV/TSV previews.
 * Explicit worksheet column widths take precedence; unspecified columns are
 * sized from sampled header and body cell widths (P90) so narrow columns stay
 * compact and wide text columns have room to breathe.
 */
export function computeSpreadsheetColumnWidths({
  columnCount,
  rowCount,
  getCellText,
  getHeaderText,
  explicitWidthsPx,
  maxSampleRows = DEFAULT_SAMPLE_ROWS,
  headerChromePx = DEFAULT_HEADER_CHROME_PX,
}: SpreadsheetColumnWidthInput): number[] {
  const sampleCount = Math.min(rowCount, maxSampleRows);
  const result: number[] = new Array(columnCount);

  for (let col = 0; col < columnCount; col++) {
    const explicit = explicitWidthsPx?.[col];
    if (
      typeof explicit === 'number' &&
      Number.isFinite(explicit) &&
      explicit > 0
    ) {
      result[col] = clamp(
        explicit,
        MIN_SPREADSHEET_COL_WIDTH,
        MAX_SPREADSHEET_COL_WIDTH,
      );
      continue;
    }

    const headerText = getHeaderText?.(col) ?? '';
    const headerWidth = headerText
      ? estimateTextWidthPx(headerText) + headerChromePx
      : 0;

    const sampledWidths: number[] = [];
    for (let row = 0; row < sampleCount; row++) {
      const text = getCellText(row, col);
      if (!text) continue;
      const estimated = estimateTextWidthPx(text);
      if (estimated > 0) {
        sampledWidths.push(estimated + CELL_HORIZONTAL_CHROME_PX);
      }
    }

    if (sampledWidths.length === 0 && headerWidth === 0) {
      result[col] = DEFAULT_EMPTY_COL_WIDTH;
      continue;
    }

    sampledWidths.sort((a, b) => a - b);
    const bodyWidth = nearestRankPercentile(sampledWidths, 0.9);
    result[col] = clamp(
      Math.max(headerWidth, bodyWidth),
      MIN_SPREADSHEET_COL_WIDTH,
      MAX_SPREADSHEET_COL_WIDTH,
    );
  }

  return result;
}

/**
 * Computes an expanded single-column width for double-click auto-fit on a
 * column resize handle, fitting the widest sampled value up to the resize cap.
 */
export function computeAutoFitSpreadsheetColumnWidth({
  col,
  rowCount,
  getCellText,
  getHeaderText,
  maxSampleRows = 500,
  headerChromePx = DEFAULT_HEADER_CHROME_PX,
}: {
  col: number;
  rowCount: number;
  getCellText: (row: number, col: number) => string;
  getHeaderText?: (col: number) => string;
  maxSampleRows?: number;
  headerChromePx?: number;
}): number {
  const sampleCount = Math.min(rowCount, maxSampleRows);
  const headerText = getHeaderText?.(col) ?? '';
  let maxWidth = headerText
    ? estimateTextWidthPx(headerText) + headerChromePx
    : 0;

  for (let row = 0; row < sampleCount; row++) {
    const text = getCellText(row, col);
    if (!text) continue;
    const width = estimateTextWidthPx(text) + CELL_HORIZONTAL_CHROME_PX;
    if (width > maxWidth) maxWidth = width;
  }

  return clamp(
    maxWidth || DEFAULT_EMPTY_COL_WIDTH,
    MIN_SPREADSHEET_COL_WIDTH,
    MAX_RESIZED_SPREADSHEET_COL_WIDTH,
  );
}
