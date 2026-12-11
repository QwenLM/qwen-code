/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';

export async function readClosedChapterTitleInput(
  reader: SessionTranscriptReader,
  sessionId: string,
  firstTurnId: string,
  lastTurnId: string,
  chapterTimeZone: string,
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
