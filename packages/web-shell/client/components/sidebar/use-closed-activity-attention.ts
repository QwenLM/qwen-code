/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type {
  DaemonClient,
  DaemonSessionLiveState,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogQueryKey,
  getSessionCatalogStore,
  type SessionCatalogQuery,
} from '../../session-catalog/session-catalog-store';
import { useSessionCatalogQueries } from '../../session-catalog/session-catalog-hooks';

const EMPTY_QUERIES: SessionCatalogQuery[] = [];

function liveSessionNeedsAttention(live: DaemonSessionLiveState): boolean {
  return (
    live.isWaitingForPermission ||
    live.isWaitingForUserQuestion ||
    live.hasTurnError === true
  );
}

function buildCompatibilityRootQuery(
  workspaceCwd: string,
  recencySortSupported: boolean,
): SessionCatalogQuery {
  return {
    routeKind: 'qualified',
    workspaceCwd,
    options: {
      archiveState: 'active',
      ...(recencySortSupported ? { sortBy: 'recencyAt' } : {}),
      view: 'organized',
      group: 'all',
      pageSize: 100,
    },
  };
}

export function useClosedActivityAttention({
  client,
  workspaceCwds,
  activityEnabled,
  activityOpen,
  liveStateEnabled,
  recencySortSupported,
}: {
  client: DaemonClient;
  workspaceCwds: readonly string[];
  activityEnabled: boolean;
  activityOpen: boolean;
  liveStateEnabled: boolean;
  recencySortSupported: boolean;
}): DaemonSessionSummary[] {
  const closedActive = activityEnabled && !activityOpen;
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const workspaceScope = JSON.stringify(workspaceCwds);
  const stableCwds = useMemo(
    () => JSON.parse(workspaceScope) as string[],
    [workspaceScope],
  );

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!closedActive || !liveStateEnabled || stableCwds.length === 0) {
        return () => undefined;
      }
      const unsubscribes: Array<() => void> = [];
      for (const cwd of stableCwds) {
        unsubscribes.push(store.subscribeLiveSessions(cwd, listener));
        unsubscribes.push(store.subscribeWorkspacePages(cwd, listener));
      }
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    [closedActive, liveStateEnabled, stableCwds, store],
  );

  const getNeededScope = useCallback((): string => {
    if (!closedActive || stableCwds.length === 0) return '';
    if (!liveStateEnabled) return workspaceScope;
    // Live state already reports every live session per workspace regardless
    // of source filter or collapse state. Only pull an unfiltered root page
    // for a workspace that has an unloaded waiting/error session once its
    // other active catalog pages have settled.
    const needed: string[] = [];
    for (const cwd of stableCwds) {
      const liveSessions = store.getWorkspaceLiveSessions(cwd);
      if (!liveSessions || liveSessions.size === 0) continue;
      const compatKey = getSessionCatalogQueryKey(
        buildCompatibilityRootQuery(cwd, recencySortSupported),
      );
      let hasUnloadedAttention = false;
      for (const live of liveSessions.values()) {
        if (!liveSessionNeedsAttention(live)) continue;
        if (!store.hasLoadedSessionOutsideKey(cwd, live.sessionId, compatKey)) {
          hasUnloadedAttention = true;
          break;
        }
      }
      if (!hasUnloadedAttention) continue;
      if (store.hasPendingCatalogPageOutsideKey(cwd, compatKey)) continue;
      needed.push(cwd);
    }
    return needed.length > 0 ? JSON.stringify(needed) : '';
  }, [
    closedActive,
    liveStateEnabled,
    recencySortSupported,
    stableCwds,
    store,
    workspaceScope,
  ]);

  const neededScope = useSyncExternalStore(subscribe, getNeededScope, () => '');
  const queries = useMemo(
    () =>
      neededScope
        ? (JSON.parse(neededScope) as string[]).map((cwd) =>
            buildCompatibilityRootQuery(cwd, recencySortSupported),
          )
        : EMPTY_QUERIES,
    [neededScope, recencySortSupported],
  );

  const active = queries.length > 0;
  const snapshots = useSessionCatalogQueries(client, queries, {
    enabled: active,
    autoLoad: active,
    ...(!liveStateEnabled && active ? { pollIntervalMs: 30_000 } : {}),
  });

  return useMemo(
    () =>
      snapshots.flatMap((snapshot, index) => {
        const cwd = queries[index]?.workspaceCwd;
        if (!cwd) return [];
        return (snapshot.page?.sessions ?? []).filter(
          (session) => session.workspaceCwd === cwd && !session.isArchived,
        );
      }),
    [queries, snapshots],
  );
}
