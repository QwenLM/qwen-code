/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type { DaemonTurnNavigationClient } from './turn-navigation-store.js';

export function createTurnNavigationClient(
  session: DaemonSessionClient,
  readSummary: () => boolean,
  materializeTranscriptEvents: DaemonTurnNavigationClient['materializeTranscriptEvents'],
): DaemonTurnNavigationClient {
  const chapterTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    owner: session,
    chapterTimeZone,
    getTurnIndexPage: (options) => session.getTurnIndexPage(options),
    getChapterTitle: async (firstTurnId, lastTurnId) => {
      const { title } = await session.getTurnChapterTitle({
        firstTurnId,
        lastTurnId,
        chapterTimeZone,
      });
      return title;
    },
    getTranscriptPage: (options) =>
      session.getTranscriptPage({
        ...options,
        ...(readSummary() ? { compactedReplayMode: 'summary' as const } : {}),
      }),
    materializeTranscriptEvents,
  };
}
