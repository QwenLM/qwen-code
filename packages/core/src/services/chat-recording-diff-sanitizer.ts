/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCallResponseInfo } from '../core/turn.js';
import type { FileDiff } from '../tools/tools.js';
import { compactToolResultDisplayForRecording } from '../utils/toolResultDisplayCompaction.js';

const SESSION_FILE_DIFF_AGGREGATE_CHAR_LIMIT = 100_000;
const SESSION_FILE_DIFF_CHAR_LIMIT = 50_000;
const SESSION_FILE_CONTENT_CHAR_LIMIT = 16_000;

function isFileDiffDisplay(resultDisplay: unknown): resultDisplay is FileDiff {
  if (
    typeof resultDisplay !== 'object' ||
    resultDisplay === null ||
    !('fileDiff' in resultDisplay) ||
    !('fileName' in resultDisplay) ||
    !('originalContent' in resultDisplay) ||
    !('newContent' in resultDisplay)
  ) {
    return false;
  }

  const display = resultDisplay as Record<string, unknown>;
  const originalContent = display['originalContent'];
  return (
    typeof display['fileDiff'] === 'string' &&
    typeof display['fileName'] === 'string' &&
    typeof display['newContent'] === 'string' &&
    (originalContent === null || typeof originalContent === 'string')
  );
}

function stringLength(value: string | null | undefined): number {
  return typeof value === 'string' ? value.length : 0;
}

function truncateMiddleForSession(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }

  const marker = `\n[... truncated for saved session preview; original length: ${value.length} characters ...]\n`;
  const contentBudget = Math.max(0, limit - marker.length);
  const headLength = Math.ceil(contentBudget * 0.6);
  const tailLength = contentBudget - headLength;

  return (
    value.slice(0, headLength) +
    marker +
    (tailLength > 0 ? value.slice(value.length - tailLength) : '')
  );
}

function buildSyntheticDiffPreview(display: FileDiff): string {
  const originalLength = stringLength(display.originalContent);
  return [
    `--- ${display.fileName}`,
    `+++ ${display.fileName}`,
    '@@ -1 +1 @@',
    `-Full diff omitted from saved session history; original fileDiff length: ${display.fileDiff.length} characters.`,
    `+Saved session preview only; originalContent length: ${originalLength} characters, newContent length: ${display.newContent.length} characters.`,
  ].join('\n');
}

function sanitizeFileDiffForRecording(display: FileDiff): FileDiff {
  const fileDiffLength = display.fileDiff.length;
  const originalContentLength = stringLength(display.originalContent);
  const newContentLength = display.newContent.length;
  const aggregateLength =
    fileDiffLength + originalContentLength + newContentLength;

  const fileDiffTruncated = fileDiffLength > SESSION_FILE_DIFF_CHAR_LIMIT;
  const originalContentTruncated =
    originalContentLength > SESSION_FILE_CONTENT_CHAR_LIMIT;
  const newContentTruncated =
    newContentLength > SESSION_FILE_CONTENT_CHAR_LIMIT;

  if (
    aggregateLength <= SESSION_FILE_DIFF_AGGREGATE_CHAR_LIMIT &&
    !fileDiffTruncated &&
    !originalContentTruncated &&
    !newContentTruncated
  ) {
    return display;
  }

  return {
    ...display,
    fileDiff: fileDiffTruncated
      ? buildSyntheticDiffPreview(display)
      : display.fileDiff,
    originalContent:
      display.originalContent !== null && originalContentTruncated
        ? truncateMiddleForSession(
            display.originalContent,
            SESSION_FILE_CONTENT_CHAR_LIMIT,
          )
        : display.originalContent,
    newContent: newContentTruncated
      ? truncateMiddleForSession(
          display.newContent,
          SESSION_FILE_CONTENT_CHAR_LIMIT,
        )
      : display.newContent,
    truncatedForSession: true,
    fileDiffLength,
    originalContentLength,
    newContentLength,
    fileDiffTruncated,
    originalContentTruncated,
    newContentTruncated,
  };
}

export function sanitizeToolCallResultForRecording<
  T extends Partial<ToolCallResponseInfo>,
>(toolCallResult: T): T {
  const resultDisplay = toolCallResult.resultDisplay;
  if (isFileDiffDisplay(resultDisplay)) {
    const sanitizedResultDisplay = sanitizeFileDiffForRecording(resultDisplay);
    if (sanitizedResultDisplay === resultDisplay) {
      return toolCallResult;
    }

    return {
      ...toolCallResult,
      resultDisplay: sanitizedResultDisplay,
    } as T;
  }

  const sanitizedResultDisplay =
    compactToolResultDisplayForRecording(resultDisplay);
  if (sanitizedResultDisplay === resultDisplay) {
    return toolCallResult;
  }

  return {
    ...toolCallResult,
    resultDisplay: sanitizedResultDisplay,
  } as T;
}
