/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

type StandaloneSource = 'recent' | 'standalone';

const EMPTY_SESSIONS: readonly DaemonSessionSummary[] = [];

/**
 * Standalone summaries reported upward by the sidebar's existing standalone
 * fetchers (`StandaloneRecents` and `RecentSessions`), fed to the Event Inbox
 * attention badge without adding any fetch or poll. Last completed report wins;
 * when one source resets or unmounts (`null`), the other active source stays
 * live so the badge does not flicker or drop out when `RecentSessions` is
 * unmounted (e.g. without `workspace_qualified_rest_core`).
 */
export function useStandaloneAttentionSessions() {
  const [standaloneAttentionSessions, setStandaloneAttentionSessions] =
    useState<readonly DaemonSessionSummary[]>(EMPTY_SESSIONS);
  const keyRef = useRef('[]');
  const bySourceRef = useRef<
    Record<StandaloneSource, readonly DaemonSessionSummary[] | null>
  >({ recent: null, standalone: null });

  const report = useCallback(
    (
      source: StandaloneSource,
      sessions: readonly DaemonSessionSummary[] | null,
    ) => {
      bySourceRef.current[source] = sessions;
      const other: StandaloneSource =
        source === 'recent' ? 'standalone' : 'recent';
      const next = sessions ?? bySourceRef.current[other] ?? EMPTY_SESSIONS;
      const key = JSON.stringify(next);
      if (key === keyRef.current) return;
      keyRef.current = key;
      setStandaloneAttentionSessions(next);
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

  return {
    sessions: standaloneAttentionSessions,
    onRecent,
    onStandalone,
  };
}
