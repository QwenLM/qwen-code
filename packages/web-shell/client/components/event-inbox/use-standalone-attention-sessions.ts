/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

type StandaloneSource = 'recent' | 'standalone' | 'queue';

const EMPTY_SESSIONS: readonly DaemonSessionSummary[] = [];

/**
 * Standalone summaries reported upward by the sidebar's existing standalone
 * fetchers (`StandaloneRecents`, `RecentSessions`, and the active action-queue
 * catalog when the regular tree is unmounted), fed to the Event Inbox
 * attention badge without adding any fetch or poll. Last completed report wins;
 * when one source resets or unmounts (`null`), the remaining active source
 * stays live so the badge does not flicker or drop out.
 */
export function useStandaloneAttentionSessions() {
  const [standaloneAttentionSessions, setStandaloneAttentionSessions] =
    useState<readonly DaemonSessionSummary[]>(EMPTY_SESSIONS);
  const [treeStandaloneSessions, setTreeStandaloneSessions] =
    useState<readonly DaemonSessionSummary[]>(EMPTY_SESSIONS);
  const keyRef = useRef('[]');
  const treeKeyRef = useRef('[]');
  const bySourceRef = useRef<
    Record<StandaloneSource, readonly DaemonSessionSummary[] | null>
  >({ recent: null, standalone: null, queue: null });

  const report = useCallback(
    (
      source: StandaloneSource,
      sessions: readonly DaemonSessionSummary[] | null,
    ) => {
      bySourceRef.current[source] = sessions;
      const bySource = bySourceRef.current;
      const fallback =
        source === 'recent'
          ? (bySource.standalone ?? bySource.queue)
          : source === 'standalone'
            ? (bySource.recent ?? bySource.queue)
            : (bySource.recent ?? bySource.standalone);
      const next = sessions ?? fallback ?? EMPTY_SESSIONS;
      const key = JSON.stringify(next);
      if (key !== keyRef.current) {
        keyRef.current = key;
        setStandaloneAttentionSessions(next);
      }
      if (source !== 'queue') {
        const treeNext =
          sessions ??
          (source === 'recent' ? bySource.standalone : bySource.recent) ??
          EMPTY_SESSIONS;
        const treeKey = JSON.stringify(treeNext);
        if (treeKey !== treeKeyRef.current) {
          treeKeyRef.current = treeKey;
          setTreeStandaloneSessions(treeNext);
        }
      }
    },
    [],
  );

  const onRecent = useCallback(
    (sessions: readonly DaemonSessionSummary[] | null) =>
      report('recent', sessions),
    [report],
  );
  const onStandalone = useCallback(
    (sessions: readonly DaemonSessionSummary[] | null) =>
      report('standalone', sessions),
    [report],
  );
  const onQueue = useCallback(
    (sessions: readonly DaemonSessionSummary[] | null) =>
      report('queue', sessions),
    [report],
  );

  return {
    sessions: standaloneAttentionSessions,
    treeSessions: treeStandaloneSessions,
    onRecent,
    onStandalone,
    onQueue,
  };
}
