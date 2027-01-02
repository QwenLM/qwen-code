/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonSessionClient,
  DaemonSessionStatsStatus,
  DaemonSessionSummary,
  DaemonSessionTurnIndexPage,
  DaemonSessionTurnIndexPageOptions,
} from '@qwen-code/sdk/daemon';

const clientInFlightMaps = new WeakMap<object, Map<string, Promise<unknown>>>();

export function getInFlightMap(owner: object): Map<string, Promise<unknown>> {
  let map = clientInFlightMaps.get(owner);
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    clientInFlightMaps.set(owner, map);
  }
  return map;
}

/**
 * Coalesces concurrent identical read-only requests on the same owner/key so
 * multiple hooks or effects mounting in the same tick share one HTTP request.
 */
export function dedupInFlight<T>(
  owner: object,
  key: string,
  fetcher: () => Promise<T>,
): Promise<T> {
  const map = getInFlightMap(owner);
  const existing = map.get(key) as Promise<T> | undefined;
  if (existing) return existing;

  let pending: Promise<T>;
  try {
    pending = fetcher();
  } catch (error) {
    return Promise.reject(error);
  }
  const tracked = pending.finally(() => {
    if (map.get(key) === tracked) {
      map.delete(key);
    }
  });
  map.set(key, tracked);
  return tracked;
}

export function fetchSessionStatusDeduped(
  client: Pick<DaemonClient, 'sessionStatus'>,
  sessionId: string,
  clientId?: string,
): Promise<DaemonSessionSummary> {
  const key = `sessionStatus:${sessionId}:${clientId ?? ''}`;
  return dedupInFlight(client, key, () =>
    clientId !== undefined
      ? client.sessionStatus(sessionId, clientId)
      : client.sessionStatus(sessionId),
  );
}

export function fetchSessionStatsDeduped(
  client: Pick<DaemonClient, 'sessionStats'>,
  sessionId: string,
): Promise<DaemonSessionStatsStatus> {
  return dedupInFlight(client, `sessionStats:${sessionId}`, () =>
    client.sessionStats(sessionId),
  );
}

export function fetchTurnIndexPageDeduped(
  owner: object,
  sessionId: string,
  options: DaemonSessionTurnIndexPageOptions | undefined,
  fetcher: (
    opts?: DaemonSessionTurnIndexPageOptions,
  ) => Promise<DaemonSessionTurnIndexPage>,
  workspaceKey = '',
): Promise<DaemonSessionTurnIndexPage> {
  const key = `turnIndex:${workspaceKey}:${sessionId}:${options?.start ?? ''}:${options?.limit ?? ''}:${options?.snapshot ?? ''}:${options?.chapterTimeZone ?? ''}:${options?.clientId ?? ''}:${options?.includeBookmarks ? '1' : '0'}`;
  return dedupInFlight(owner, key, () => fetcher(options));
}

export function fetchSessionContextDeduped(
  session: DaemonSessionClient,
  silent: boolean | undefined,
): ReturnType<DaemonSessionClient['context']> {
  return silent
    ? dedupInFlight(session, 'silentContext', () => session.context())
    : session.context();
}

export function fetchSessionMidTurnMessagesDeduped(
  session: DaemonSessionClient,
  opts?: { signal?: AbortSignal },
): ReturnType<DaemonSessionClient['getMidTurnMessages']> {
  return opts?.signal
    ? session.getMidTurnMessages(opts)
    : dedupInFlight(session, 'midTurnMessages', () =>
        session.getMidTurnMessages(opts),
      );
}

export function buildSessionTasksQuery(opts?: {
  includeSubSessions?: boolean;
  includeRemoteSubSessions?: boolean;
  includeManagedSubSessions?: boolean;
  includeMonitorEvents?: boolean;
}) {
  return {
    ...(opts?.includeSubSessions ? { includeSubSessions: true } : {}),
    ...(opts?.includeSubSessions && opts.includeRemoteSubSessions
      ? { includeRemoteSubSessions: true }
      : {}),
    ...(opts?.includeSubSessions && opts.includeManagedSubSessions
      ? { includeManagedSubSessions: true }
      : {}),
    ...(opts?.includeMonitorEvents ? { includeMonitorEvents: true } : {}),
  };
}

export function fetchSessionTasksDeduped(
  session: DaemonSessionClient,
  opts?: Parameters<typeof buildSessionTasksQuery>[0],
): ReturnType<DaemonSessionClient['tasks']> {
  const taskRequest = buildSessionTasksQuery(opts);
  const key = `tasks:${JSON.stringify(taskRequest)}`;
  return dedupInFlight(session, key, () => session.tasks(taskRequest));
}

export function fetchSessionAttachmentsDeduped(
  session: DaemonSessionClient,
): ReturnType<DaemonSessionClient['listAttachments']> {
  return dedupInFlight(session, 'attachments', () => session.listAttachments());
}

export function fetchSessionWorkflowTasksDeduped(
  session: DaemonSessionClient,
  forceRefresh = false,
): ReturnType<DaemonSessionClient['workflowTasks']> {
  if (forceRefresh) getInFlightMap(session).delete('workflowTasks');
  return dedupInFlight(session, 'workflowTasks', () => session.workflowTasks());
}

export function fetchSessionStatsFromSessionDeduped(
  session: DaemonSessionClient,
): ReturnType<DaemonSessionClient['stats']> {
  return dedupInFlight(session, 'stats', () => session.stats());
}

export function fetchSessionSourcesDeduped(
  session: DaemonSessionClient,
  includeSessions = false,
): ReturnType<DaemonSessionClient['listSources']> {
  // A source_changed event can arrive while the previous read is in flight.
  const key = `sources:${includeSessions}:${session.lastEventId ?? ''}`;
  return dedupInFlight(session, key, () =>
    includeSessions
      ? session.listSources({ includeSessions })
      : session.listSources(),
  );
}

export function fetchSessionArtifactsDeduped(
  session: DaemonSessionClient,
): ReturnType<DaemonSessionClient['artifacts']> {
  return dedupInFlight(session, 'artifacts', () => session.artifacts());
}

/**
 * Returns true only when `session` was freshly created by this client with
 * strictly empty history and no in-flight work (`attached === false`).
 * Existing sessions (`attached !== false`), reloads, resumes, and sessions
 * with any replay or active work always return false.
 */
export function isFreshEmptySessionClient(
  session: DaemonSessionClient | undefined,
  createdByThisClient: boolean,
): boolean {
  if (!createdByThisClient || !session) return false;
  if (session.session?.attached !== false) return false;
  if (session.hasActivePrompt === true) return false;
  if (session.backgroundTurn !== undefined) return false;
  if (session.hasRunningBackgroundTasks === true) return false;
  if (session.historyHasMore === true) return false;
  if (session.replayPartial === true || session.replayDegraded === true) {
    return false;
  }
  if (typeof session.lastEventId === 'number' && session.lastEventId > 0) {
    return false;
  }
  if ((session.restoredArtifacts?.length ?? 0) > 0) {
    return false;
  }
  const replay = session.replaySnapshot;
  if (
    replay &&
    (replay.compactedReplay.length > 0 ||
      replay.liveJournal.length > 0 ||
      (replay.lifecycleReplay?.length ?? 0) > 0)
  ) {
    return false;
  }
  return true;
}
