/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionLiveState,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogQueryKey,
  getSessionCatalogStore,
  type SessionCatalogQuery,
  type SessionCatalogStore,
} from '../../session-catalog/session-catalog-store';
import { useSessionCatalogQueries } from '../../session-catalog/session-catalog-hooks';
import type { SessionSort } from './session-display-options';

const EMPTY_QUERIES: SessionCatalogQuery[] = [];

// Safety bound on cursor-following for a single workspace's compatibility
// root; the chain normally stops as soon as the live-state attention session
// is located, so this only caps pathological catalogs.
const MAX_COMPAT_PAGES = 50;

function liveSessionNeedsAttention(live: DaemonSessionLiveState): boolean {
  return (
    live.isWaitingForPermission ||
    live.isWaitingForUserQuestion ||
    live.hasTurnError === true
  );
}

function buildCompatibilityRootQuery(
  workspaceCwd: string,
  sortBy?: SessionSort,
): SessionCatalogQuery {
  return {
    routeKind: 'qualified',
    workspaceCwd,
    options: {
      archiveState: 'active',
      ...(sortBy ? { sortBy } : {}),
      view: 'organized',
      group: 'all',
      pageSize: 100,
    },
  };
}

function collectAttentionIds(
  liveSessions: ReadonlyMap<string, DaemonSessionLiveState> | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!liveSessions) return ids;
  for (const live of liveSessions.values()) {
    if (liveSessionNeedsAttention(live)) ids.add(live.sessionId);
  }
  return ids;
}

/**
 * The compatibility root page plus, on live-state daemons, the cursor pages
 * needed to reach a waiting/error session that fell past the truncated root.
 * Both the scope gate and the subscription list derive from this one chain so
 * the gate never treats the hook's own pending cursor page as a reason to
 * disarm the workspace it is still loading.
 */
function buildCompatibilityChain(
  store: SessionCatalogStore,
  workspaceCwd: string,
  sortBy: SessionSort | undefined,
  attentionIds: ReadonlySet<string>,
  followCursors: boolean,
): SessionCatalogQuery[] {
  const chain: SessionCatalogQuery[] = [];
  const remaining = new Set(attentionIds);
  let query = buildCompatibilityRootQuery(workspaceCwd, sortBy);
  for (let depth = 0; depth < MAX_COMPAT_PAGES; depth += 1) {
    chain.push(query);
    if (!followCursors || remaining.size === 0) break;
    const page = store.getSnapshot(query).page;
    // Stop only once every attention session is located: stopping at the first
    // page that holds one would hide a second waiting session further down.
    for (const session of page?.sessions ?? []) {
      remaining.delete(session.sessionId);
    }
    if (remaining.size === 0 || !page?.nextCursor) break;
    query = {
      ...query,
      options: { ...query.options, cursor: page.nextCursor },
    };
  }
  return chain;
}

/**
 * Only cursor pages are retained across staged refreshes. The root stays the
 * freshness anchor: it is the page a newly waiting session lands on, so
 * retaining it would leave a re-armed chain walking deeper forever instead of
 * re-reading the window that now carries the session.
 */
function retainsCompatibilityPage(query: SessionCatalogQuery): boolean {
  return query.options?.cursor !== undefined;
}

export function useClosedActivityAttention({
  client,
  workspaceCwds,
  activityEnabled,
  activityOpen,
  liveStateEnabled,
  sortBy,
}: {
  client: DaemonClient;
  workspaceCwds: readonly string[];
  activityEnabled: boolean;
  activityOpen: boolean;
  liveStateEnabled: boolean;
  sortBy?: SessionSort;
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
      const attentionIds = collectAttentionIds(
        store.getWorkspaceLiveSessions(cwd),
      );
      if (attentionIds.size === 0) continue;
      const chainKeys = buildCompatibilityChain(
        store,
        cwd,
        sortBy,
        attentionIds,
        true,
      ).map(getSessionCatalogQueryKey);
      let hasUnloadedAttention = false;
      for (const sessionId of attentionIds) {
        if (!store.hasLoadedSessionOutsideKey(cwd, sessionId, chainKeys)) {
          hasUnloadedAttention = true;
          break;
        }
      }
      if (!hasUnloadedAttention) continue;
      if (store.hasPendingCatalogPageOutsideKey(cwd, chainKeys)) continue;
      needed.push(cwd);
    }
    return needed.length > 0 ? JSON.stringify(needed) : '';
  }, [
    closedActive,
    liveStateEnabled,
    sortBy,
    stableCwds,
    store,
    workspaceScope,
  ]);

  const neededScope = useSyncExternalStore(subscribe, getNeededScope, () => '');
  const neededCwds = useMemo(
    () => (neededScope ? (JSON.parse(neededScope) as string[]) : []),
    [neededScope],
  );

  // Re-read store snapshots whenever a needed workspace's pages change so the
  // cursor chain below advances as each compatibility page lands. Live-state
  // passes matter too: a second session that starts waiting past a settled
  // chain changes neither the needed scope nor any committed page, so without
  // this the walk would not resume until an unrelated reconcile. Re-subscribing
  // is not a risk here: the queries memo keys on the chain's query keys, so an
  // unchanged chain keeps its subscriptions (pinned by the churn witness).
  const [pagesVersion, setPagesVersion] = useState(0);
  useEffect(() => {
    if (!liveStateEnabled || neededCwds.length === 0) return undefined;
    const bump = () => setPagesVersion((v) => v + 1);
    const unsubscribes = neededCwds.flatMap((cwd) => [
      store.subscribeWorkspacePages(cwd, bump),
      store.subscribeLiveSessions(cwd, bump),
    ]);
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [liveStateEnabled, neededCwds, store]);

  const queries = useMemo(() => {
    if (neededCwds.length === 0) return EMPTY_QUERIES;
    const result: SessionCatalogQuery[] = [];
    for (const cwd of neededCwds) {
      const attentionIds = collectAttentionIds(
        store.getWorkspaceLiveSessions(cwd),
      );
      // Only live-state daemons know which session needs attention, so only
      // they follow cursors; legacy keeps the single bounded root page.
      result.push(
        ...buildCompatibilityChain(
          store,
          cwd,
          sortBy,
          attentionIds,
          liveStateEnabled,
        ),
      );
    }
    return result;
    // pagesVersion drives re-reads of the store snapshots above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [neededCwds, sortBy, store, pagesVersion, liveStateEnabled]);

  const active = queries.length > 0;
  const snapshots = useSessionCatalogQueries(client, queries, {
    enabled: active,
    autoLoad: active,
    // Each landed cursor page is read once for its own cursor. Re-reading the
    // whole chain on every reconcile made reaching page N cost N(N+1)/2 reads.
    retainStagedPage: retainsCompatibilityPage,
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
