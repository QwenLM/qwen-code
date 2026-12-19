/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

/**
 * Standalone summaries reported upward by the Recent list's existing fetch,
 * fed to the Event Inbox attention badge so standalone blockers count too.
 * The JSON-key dedup skips state updates when the Recent list re-reports an
 * unchanged set, so the badge does not recompute on unrelated re-renders.
 */
export function useStandaloneAttentionSessions() {
  const [standaloneAttentionSessions, setStandaloneAttentionSessions] =
    useState<readonly DaemonSessionSummary[]>([]);
  const standaloneAttentionKeyRef = useRef('[]');
  const handleStandaloneAttentionSessions = useCallback(
    (sessions: readonly DaemonSessionSummary[]) => {
      const key = JSON.stringify(sessions);
      if (key === standaloneAttentionKeyRef.current) return;
      standaloneAttentionKeyRef.current = key;
      setStandaloneAttentionSessions(sessions);
    },
    [],
  );
  return { standaloneAttentionSessions, handleStandaloneAttentionSessions };
}
