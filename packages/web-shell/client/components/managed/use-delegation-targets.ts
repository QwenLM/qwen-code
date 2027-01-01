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

const MAX_PAGES = 3;
const PAGE_SIZE = 50;

type Catalog = Pick<ManagedAgentProvider, 'listSessions'>;

async function locateTargets(
  provider: Catalog,
  clientId: string,
  destinations: Set<string>,
  signal: AbortSignal,
) {
  const matches = new Map<string, ManagedAgentSessionSummary>();
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { sessions, nextCursor } = await provider.listSessions({
      clientId,
      signal,
      archiveState: 'unarchived',
      limit: PAGE_SIZE,
      cursor,
    });
    if (signal.aborted || sessions.length > PAGE_SIZE) return;
    if (nextCursor && (!sessions.length || cursors.has(nextCursor))) return;
    for (const row of sessions) {
      if (ids.has(row.sessionId)) return;
      ids.add(row.sessionId);
      if (
        row.lifecycleStatus === 'archived' ||
        row.lifecycleStatus === 'deleted'
      )
        continue;
      const key = JSON.stringify([row.workspace?.workspaceId, row.sessionId]);
      if (destinations.has(key)) matches.set(key, row);
    }
    if (!nextCursor || matches.size === destinations.size) break;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return matches;
}

export function useDelegationTargets(
  provider: Catalog | undefined,
  clientId: string,
  sessionId: string,
  catalogRevision: number | undefined,
  destinations: ReadonlySet<string>,
) {
  const [revision, setRevision] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const keys = destinations.size
    ? JSON.stringify([...destinations].sort())
    : '';
  const owner = useMemo(
    () => ({
      provider,
      clientId,
      sessionId,
      catalogRevision,
      keys,
      revision,
      visible,
    }),
    [provider, clientId, sessionId, catalogRevision, keys, revision, visible],
  );
  const [snapshot, setSnapshot] = useState<{
    owner: typeof owner;
    matches?: Map<string, ManagedAgentSessionSummary>;
  }>();
  useEffect(() => {
    if (!provider || !keys || !visible) return;
    const abort = new AbortController();
    void locateTargets(
      provider,
      clientId,
      new Set<string>(JSON.parse(keys)),
      abort.signal,
    )
      .then((matches) => {
        if (!abort.signal.aborted) setSnapshot({ owner, matches });
      })
      .catch(() => {
        if (!abort.signal.aborted) setSnapshot({ owner });
      });
    return () => abort.abort();
  }, [owner, provider, clientId, keys, visible]);
  return {
    refresh: () => setRevision((value) => value + 1),
    loading: visible && !!provider && !!keys && snapshot?.owner !== owner,
    find(task: ManagedTask) {
      const key = destinationKey(task);
      if (key && snapshot?.owner === owner) return snapshot.matches?.get(key);
      return undefined;
    },
  };
}
