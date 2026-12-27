/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transcript query-string parsers for the serve session routes. Each takes the
 * raw query value and the response, replies 400 itself on a malformed value,
 * and returns `undefined` when absent or `null` when it already responded.
 */
import type { Response } from 'express';
import { SESSION_TRANSCRIPT_MAX_LIMIT } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';

export function parseTranscriptLimitQuery(
  rawLimit: unknown,
  res: Response,
): number | undefined | null {
  if (rawLimit === undefined) return undefined;
  if (typeof rawLimit !== 'string' || rawLimit.trim() === '') {
    res.status(400).json({
      error: '`limit` must be a positive integer',
      code: 'invalid_transcript_limit',
    });
    return null;
  }
  if (!/^\d+$/.test(rawLimit)) {
    res.status(400).json({
      error: '`limit` must be a positive integer',
      code: 'invalid_transcript_limit',
    });
    return null;
  }
  const limit = Number(rawLimit);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SESSION_TRANSCRIPT_MAX_LIMIT
  ) {
    res.status(400).json({
      error: `\`limit\` must be between 1 and ${SESSION_TRANSCRIPT_MAX_LIMIT}`,
      code: 'invalid_transcript_limit',
      maxLimit: SESSION_TRANSCRIPT_MAX_LIMIT,
    });
    return null;
  }
  return limit;
}

export function parseTranscriptCursorQuery(
  rawCursor: unknown,
  res: Response,
): string | undefined | null {
  if (rawCursor === undefined) return undefined;
  if (typeof rawCursor !== 'string' || rawCursor.trim() === '') {
    res.status(400).json({
      error: '`cursor` must be a non-empty string',
      code: 'invalid_transcript_cursor',
    });
    return null;
  }
  return rawCursor;
}

export function parseTranscriptDirectionQuery(
  rawDirection: unknown,
  res: Response,
): 'backward' | undefined | null {
  if (rawDirection === undefined) return undefined;
  if (rawDirection !== 'backward') {
    res.status(400).json({
      error: '`direction` must be `backward`',
      code: 'invalid_transcript_cursor',
    });
    return null;
  }
  return rawDirection;
}

export function parseTranscriptSnapshotQuery(
  rawSnapshot: unknown,
  res: Response,
): string | undefined | null {
  if (rawSnapshot === undefined) return undefined;
  if (typeof rawSnapshot !== 'string' || rawSnapshot.trim() === '') {
    res.status(400).json({
      error: '`snapshot` must be a non-empty string',
      code: 'invalid_transcript_cursor',
    });
    return null;
  }
  return rawSnapshot;
}

export function parseTranscriptStartQuery(
  rawStart: unknown,
  res: Response,
): number | undefined | null {
  if (rawStart === undefined) return undefined;
  if (typeof rawStart !== 'string' || !/^\d+$/.test(rawStart)) {
    res.status(400).json({
      error: '`start` must be a non-negative integer',
      code: 'invalid_transcript_cursor',
    });
    return null;
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start)) {
    res.status(400).json({
      error: '`start` must be a non-negative safe integer',
      code: 'invalid_transcript_cursor',
    });
    return null;
  }
  return start;
}

export function parseChapterTimeZoneQuery(
  rawTimeZone: unknown,
): string | undefined;
export function parseChapterTimeZoneQuery(
  rawTimeZone: unknown,
  res: Response,
): string | undefined | null;
export function parseChapterTimeZoneQuery(
  rawTimeZone: unknown,
  res?: Response,
): string | undefined | null {
  if (rawTimeZone === undefined) return undefined;
  if (
    typeof rawTimeZone === 'string' &&
    /^[A-Za-z][A-Za-z0-9_+/-]{0,127}$/.test(rawTimeZone)
  ) {
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: rawTimeZone,
      }).resolvedOptions().timeZone;
    } catch {
      // Browser and daemon time zone data may differ.
    }
  }
  if (!res) return undefined;
  res.status(400).json({
    error: '`chapterTimeZone` must be a valid IANA time zone',
    code: 'invalid_transcript_cursor',
  });
  return null;
}

export function parseIncludeBookmarksQuery(raw: unknown): boolean {
  return raw === '1' || raw === 'true';
}

export function parseTranscriptRecordBoundaryQuery(
  rawBoundary: unknown,
  res: Response,
): string | undefined | null {
  if (rawBoundary === undefined) return undefined;
  if (
    typeof rawBoundary !== 'string' ||
    rawBoundary.trim() === '' ||
    rawBoundary.length > 200
  ) {
    res.status(400).json({
      error: '`beforeRecordId` must be a non-empty record id',
      code: 'invalid_transcript_cursor',
    });
    return null;
  }
  return rawBoundary;
}

export function parseTranscriptTurnAnchorQuery(
  rawAnchor: unknown,
  res: Response,
): string | undefined | null {
  if (rawAnchor === undefined) return undefined;
  if (
    typeof rawAnchor !== 'string' ||
    rawAnchor.trim() === '' ||
    rawAnchor.length > 200
  ) {
    res.status(400).json({
      error: '`atRecordId` must be a non-empty record id',
      code: 'invalid_turn_anchor',
    });
    return null;
  }
  return rawAnchor;
}
