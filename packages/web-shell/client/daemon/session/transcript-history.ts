/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionClient,
  DaemonSessionTranscriptPage,
  DaemonSessionTranscriptPageOptions,
} from '@qwen-code/sdk/daemon';
import { WEB_SHELL_HISTORY_PAGE_SIZE } from '../../constants/sessions.js';

export interface TranscriptHistory {
  sessionId?: string;
  beforeRecordId?: string;
  cursor?: string;
  initialPage?: 'pending' | 'attempted';
  hasMore: boolean;
  persistedReachable?: boolean;
  loading: boolean;
  capacityReached: boolean;
  paginationError: boolean;
  /**
   * Footprint of the last page rejected by admission. The eviction
   * re-open of the capacity latch consults it so the affordance only
   * reappears once enough capacity has been freed for that page to be
   * admitted; undefined when the latch came from replay saturation.
   */
  rejectedPage?: { blocks: number; bytes: number };
  prefetched?: {
    session: DaemonSessionClient;
    generation: number;
    cursor?: string;
    beforeRecordId?: string;
    mode: 'full' | 'summary';
    page: Promise<DaemonSessionTranscriptPage>;
  };
}

export function readHistoryPage(
  session: DaemonSessionClient,
  history: TranscriptHistory,
  generation: number,
  pageSize: number | undefined,
  mode: 'full' | 'summary',
) {
  const { cursor, beforeRecordId, prefetched } = history;
  if (
    prefetched &&
    prefetched.session === session &&
    prefetched.generation === generation &&
    prefetched.cursor === cursor &&
    prefetched.beforeRecordId === beforeRecordId &&
    prefetched.mode === mode &&
    pageSize === WEB_SHELL_HISTORY_PAGE_SIZE
  ) {
    return prefetched.page.then((page) => session.hydrateTranscriptPage(page));
  }
  return session.getTranscriptPage(
    pageOptions(session, history, pageSize, mode),
  );
}

function pageOptions(
  session: DaemonSessionClient,
  { cursor, beforeRecordId, initialPage }: TranscriptHistory,
  pageSize: number | undefined,
  mode: 'full' | 'summary',
): DaemonSessionTranscriptPageOptions {
  return {
    ...(mode === 'summary' ? { compactedReplayMode: 'summary' } : {}),
    ...(cursor !== undefined
      ? { cursor }
      : beforeRecordId !== undefined
        ? { beforeRecordId }
        : initialPage
          ? { direction: 'backward' }
          : {}),
    limit: pageSize ?? 100,
    clientId: session.clientId,
  };
}

export function prefetchHistoryPage(
  session: DaemonSessionClient,
  history: TranscriptHistory,
  generation: number,
  pageSize: number | undefined,
  mode: 'full' | 'summary',
) {
  if (
    pageSize !== WEB_SHELL_HISTORY_PAGE_SIZE ||
    typeof session.hydrateTranscriptPage !== 'function' ||
    session.sessionId !== history.sessionId ||
    !history.hasMore ||
    history.loading ||
    history.capacityReached ||
    history.paginationError ||
    (!history.cursor && !history.beforeRecordId)
  ) {
    return;
  }

  const page = session.client.getSessionTranscriptPage(
    session.sessionId,
    pageOptions(session, history, pageSize, mode),
  );
  history.prefetched = {
    session,
    generation,
    cursor: history.cursor,
    beforeRecordId: history.beforeRecordId,
    mode,
    page,
  };
  const discard = () => {
    if (history.prefetched?.page === page) history.prefetched = undefined;
  };
  // Only the regular page loader may surface an error or advance the anchor.
  void page.then((result) => {
    if (result.partial || result.replayError) discard();
  }, discard);
  return discard;
}
