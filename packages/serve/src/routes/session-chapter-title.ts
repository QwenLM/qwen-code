/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Response } from 'express';
import type { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  parseChapterTimeZoneQuery,
  parseTranscriptTurnAnchorQuery,
} from './session-transcript-query.js';

interface ChapterTitleRange {
  firstTurnId: string;
  lastTurnId: string;
  chapterTimeZone: string;
}

export function parseChapterTitleRange(
  body: Record<string, unknown>,
  res: Response,
): ChapterTitleRange | undefined {
  const firstTurnId = parseTranscriptTurnAnchorQuery(body['firstTurnId'], res);
  if (firstTurnId === null) return;
  const lastTurnId = parseTranscriptTurnAnchorQuery(body['lastTurnId'], res);
  if (lastTurnId === null) return;
  const chapterTimeZone = parseChapterTimeZoneQuery(
    body['chapterTimeZone'],
    res,
  );
  if (chapterTimeZone === null) return;
  if (!firstTurnId || !lastTurnId || !chapterTimeZone) {
    res
      .status(400)
      .json({ error: 'Chapter turn IDs and time zone are required' });
    return;
  }
  return { firstTurnId, lastTurnId, chapterTimeZone };
}

export async function readClosedChapterTitleInput(
  reader: SessionTranscriptReader,
  sessionId: string,
  { firstTurnId, lastTurnId, chapterTimeZone }: ChapterTitleRange,
  signal: AbortSignal,
): Promise<{ cacheKey: string; dialogue: string } | undefined> {
  const head = await reader.readTurnIndexPage(sessionId, {
    limit: 1,
    chapterTimeZone,
    signal,
  });
  const chapter = head.chapters?.find(
    (item) =>
      item.closed &&
      item.firstTurnId === firstTurnId &&
      item.lastTurnId === lastTurnId,
  );
  if (!chapter) return undefined;
  const { turns } = await reader.readTurnIndexPage(sessionId, {
    snapshot: head.snapshot,
    start: chapter.start,
    limit: chapter.endExclusive - chapter.start,
    signal,
  });
  const dialogue = JSON.stringify(
    turns.map(({ label, detail }) => ({
      user: label,
      ...(detail ? { reply: detail } : {}),
    })),
  );
  const cacheKey = createHash('sha256')
    .update(JSON.stringify([firstTurnId, lastTurnId, dialogue]))
    .digest('hex');
  return { cacheKey, dialogue };
}
