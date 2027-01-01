/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedTask,
} from './managed-agent-provider';

export function destinationKey(task: ManagedTask) {
  return task.kind === 'session_delegation' &&
    task.targetWorkspaceId &&
    task.targetSessionId
    ? JSON.stringify([task.targetWorkspaceId, task.targetSessionId])
    : undefined;
}

export function useDelegationTargets(
  provider: Pick<ManagedAgentProvider, 'listSessions'> | undefined,
  clientId: string,
  scope: string,
) {
  const [revision, setRevision] = useState(0);
  const owner = useMemo(
    () => ({ provider, clientId, scope, revision }),
    [provider, clientId, scope, revision],
  );
  const [snapshot, setSnapshot] = useState<{
    owner: typeof owner;
    sessions: ManagedAgentSessionSummary[];
  }>();
  useEffect(() => {
    if (!provider || !scope) return;
    const abort = new AbortController();
    void provider
      .listSessions({
        clientId,
        signal: abort.signal,
        archiveState: 'unarchived',
        limit: 50,
      })
      .then(({ sessions }) => {
        if (!abort.signal.aborted) setSnapshot({ owner, sessions });
      })
      .catch(() => {
        if (!abort.signal.aborted) setSnapshot({ owner, sessions: [] });
      });
    return () => abort.abort();
  }, [owner, provider, clientId, scope]);
  return {
    refresh: () => setRevision((value) => value + 1),
    loading: !!provider && !!scope && snapshot?.owner !== owner,
    find(task: ManagedTask) {
      if (!destinationKey(task) || snapshot?.owner !== owner) return;
      const matches = snapshot.sessions.filter(
        (row) =>
          row.sessionId === task.targetSessionId &&
          row.workspace?.workspaceId === task.targetWorkspaceId,
      );
      return matches.length === 1 ? matches[0] : undefined;
    },
  };
}
