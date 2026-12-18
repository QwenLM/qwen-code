/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import {
  addSessionBookmark,
  removeSessionBookmark,
  sessionBookmarksSidecarPath,
  type SessionTranscriptTurnBookmark,
} from './session-bookmarks-sidecar.js';
import type { SessionTranscriptReader } from './session-transcript-reader.js';

export function getSessionBookmarksSidecarPath(
  reader: SessionTranscriptReader,
  sessionId: string,
): string {
  return sessionBookmarksSidecarPath(
    path.dirname(reader.getSessionFilePath(sessionId)),
    sessionId,
  );
}

export async function mutateSessionTurnBookmark(
  reader: SessionTranscriptReader,
  sessionId: string,
  action: 'add' | 'remove',
  turnId: string,
  options: { signal?: AbortSignal; beforeWrite?: () => void } = {},
): Promise<SessionTranscriptTurnBookmark[] | null> {
  const validTurnIds = await reader.readNavigationTurnIds(
    sessionId,
    options.signal,
  );
  if (action === 'add' && !validTurnIds.has(turnId)) return null;
  options.beforeWrite?.();
  const sidecarPath = getSessionBookmarksSidecarPath(reader, sessionId);
  const persisted =
    action === 'add'
      ? addSessionBookmark(sidecarPath, turnId, { validTurnIds })
      : removeSessionBookmark(sidecarPath, turnId, { validTurnIds });
  if (persisted.length === 0) return [];
  const page = await reader.readTurnIndexPage(sessionId, {
    limit: 1,
    includeBookmarks: true,
    signal: options.signal,
  });
  return page.bookmarks ?? [];
}
