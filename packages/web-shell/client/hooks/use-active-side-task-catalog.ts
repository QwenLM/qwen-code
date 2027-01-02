/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { SideTaskListItem } from '../components/artifacts/ArtifactPanel';
import {
  SIDE_TASK_PAGE_SIZE,
  WEB_SHELL_SIDE_TASK_SOURCE_TYPE,
} from '../constants/sessions';
import { useI18n } from '../i18n';
import {
  loadSessionCatalogOnce,
  resolveSessionCatalogRouteKind,
  type SessionCatalogRouteCapabilities,
} from '../session-catalog/session-catalog-store';

interface SideTaskCatalogState {
  parentSessionId?: string;
  items: SideTaskListItem[];
  loaded: boolean;
  nextCursor?: string;
  pageFailed?: boolean;
  generation?: number;
  failedGeneration?: number;
}

export function canArchiveSideTaskSummary(
  session: Pick<
    DaemonSessionSummary,
    'activeWorkState' | 'hasActivePrompt' | 'hasRunningBackgroundTasks'
  >,
): boolean {
  return (
    !session.hasActivePrompt &&
    !session.hasRunningBackgroundTasks &&
    (session.activeWorkState === undefined ||
      session.activeWorkState === 'idle')
  );
}

// Merge a fresh side-task listing into the cached catalog. The listing is
// authoritative: a cached item survives only while it is still listed or is a
// locally created draft the daemon has not echoed back yet (optimisticIds).
// Without the optimistic guard, a task deleted or archived on another client
// would be re-added from the cache forever.
export function mergeSideTaskCatalog(
  catalog: SideTaskCatalogState,
  parentSessionId: string,
  listedItems: SideTaskListItem[],
  optimisticIds: ReadonlySet<string>,
  append = false,
): SideTaskCatalogState {
  const previous =
    catalog.parentSessionId === parentSessionId ? catalog.items : [];
  const items = new Map<string, SideTaskListItem>();
  if (append) {
    const listedIds = new Set(listedItems.map((item) => item.sessionId));
    for (const item of previous) {
      if (!listedIds.has(item.sessionId)) items.set(item.sessionId, item);
    }
  }
  for (const item of listedItems) items.set(item.sessionId, item);
  if (!append) {
    for (const item of previous) {
      if (optimisticIds.has(item.sessionId) && !items.has(item.sessionId))
        items.set(item.sessionId, item);
    }
  }
  return { parentSessionId, loaded: true, items: [...items.values()] };
}

export const RESTORED_SIDE_TASK_RETENTION_MS = 5 * 60 * 1000;

interface RestoredEntry {
  item: SideTaskListItem;
  restoredAt: number;
}

function restoredScopeKey(
  scopeKey: string | undefined,
  parentSessionId: string | undefined,
): string {
  return `${scopeKey ?? ''}\0${parentSessionId ?? ''}`;
}

const empty: SideTaskCatalogState = { items: [], loaded: false };

export function useActiveSideTaskCatalog({
  client,
  capabilities,
  scopeKey,
  parentSessionId,
  workspaceCwd,
  enabled,
  panelOpen,
}: {
  client: DaemonClient;
  capabilities?: SessionCatalogRouteCapabilities;
  scopeKey?: string;
  parentSessionId?: string;
  workspaceCwd?: string;
  enabled: boolean;
  panelOpen: boolean;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState(empty);
  const optimisticIds = useRef(new Set<string>());
  const generation = useRef(0);
  const seen = useRef(new Set<string>());
  const restoredByScope = useRef(new Map<string, Map<string, RestoredEntry>>());
  const currentScope = useRef({ scopeKey, parentSessionId });
  useLayoutEffect(() => {
    currentScope.current = { scopeKey, parentSessionId };
  }, [parentSessionId, scopeKey]);
  const pruneExpiredRestored = useCallback(() => {
    const now = Date.now();
    const expired = new Set<string>();
    for (const [key, pending] of restoredByScope.current) {
      for (const [id, entry] of pending) {
        if (now - entry.restoredAt >= RESTORED_SIDE_TASK_RETENTION_MS) {
          pending.delete(id);
          expired.add(id);
        }
      }
      if (pending.size === 0) restoredByScope.current.delete(key);
    }
    for (const id of expired) optimisticIds.current.delete(id);
    return expired;
  }, []);
  const applyRestoredItems = useCallback(
    (parentId: string, items: readonly SideTaskListItem[]) => {
      if (!items.length) return;
      for (const item of items) optimisticIds.current.add(item.sessionId);
      setCatalog((previous) => {
        if (
          previous.parentSessionId !== undefined &&
          previous.parentSessionId !== parentId
        ) {
          return previous;
        }
        const next = [...previous.items];
        for (const sideTask of items) {
          const existingIndex = next.findIndex(
            (item) => item.sessionId === sideTask.sessionId,
          );
          if (existingIndex !== -1) {
            next[existingIndex] = { ...next[existingIndex], ...sideTask };
            continue;
          }
          const restoredItem = { ...sideTask };
          const updatedAt = Date.parse(sideTask.updatedAt ?? '') || 0;
          const index = next.findIndex(
            (item) => (Date.parse(item.updatedAt ?? '') || 0) < updatedAt,
          );
          if (index === -1) next.push(restoredItem);
          else next.splice(index, 0, restoredItem);
        }
        return { ...previous, parentSessionId: parentId, items: next };
      });
    },
    [],
  );
  const rememberRestored = useCallback(
    (
      items: readonly SideTaskListItem[],
      origin: { scopeKey?: string; parentSessionId?: string },
    ) => {
      if (items.length === 0 || !origin.parentSessionId) return false;
      const key = restoredScopeKey(origin.scopeKey, origin.parentSessionId);
      let pending = restoredByScope.current.get(key);
      if (!pending) {
        pending = new Map();
        restoredByScope.current.set(key, pending);
      }
      const restoredAt = Date.now();
      for (const item of items) {
        pending.set(item.sessionId, { item, restoredAt });
      }
      if (
        currentScope.current.scopeKey !== origin.scopeKey ||
        currentScope.current.parentSessionId !== origin.parentSessionId
      ) {
        return false;
      }
      applyRestoredItems(origin.parentSessionId, items);
      return true;
    },
    [applyRestoredItems],
  );
  const forgetOptimistic = useCallback((ids: Iterable<string>) => {
    const removed = new Set(ids);
    for (const id of removed) optimisticIds.current.delete(id);
    for (const [key, pending] of restoredByScope.current) {
      for (const id of removed) pending.delete(id);
      if (pending.size === 0) restoredByScope.current.delete(key);
    }
  }, []);
  const routeKind = resolveSessionCatalogRouteKind(
    client,
    capabilities,
    workspaceCwd,
  );
  const load = useCallback(
    (cursor?: string) => {
      if (!enabled || !parentSessionId || !workspaceCwd || !panelOpen) return;
      const request = ++generation.current;
      setCatalog((previous) => ({
        ...previous,
        parentSessionId,
        loaded: false,
      }));
      void loadSessionCatalogOnce(
        client,
        {
          routeKind,
          workspaceCwd,
          options: {
            pageSize: SIDE_TASK_PAGE_SIZE,
            archiveState: 'active',
            sourceType: WEB_SHELL_SIDE_TASK_SOURCE_TYPE,
            sourceId: parentSessionId,
            ...(cursor ? { cursor } : {}),
          },
        },
        { fresh: true, bypassRetry: true },
      )
        .then((page) => {
          if (request !== generation.current) return;
          const listed = page.sessions.map((session) => ({
            sessionId: session.sessionId,
            title:
              session.displayName?.trim() ||
              `${t('sideTask.title')} ${session.sessionId.slice(0, 8)}`,
            workspaceCwd: session.workspaceCwd || workspaceCwd,
            updatedAt: session.updatedAt || session.createdAt,
            archivable: canArchiveSideTaskSummary(session),
          }));
          const expired = pruneExpiredRestored();
          const pending = restoredByScope.current.get(
            restoredScopeKey(scopeKey, parentSessionId),
          );
          for (const item of listed) {
            optimisticIds.current.delete(item.sessionId);
            pending?.delete(item.sessionId);
          }
          if (pending?.size === 0)
            restoredByScope.current.delete(
              restoredScopeKey(scopeKey, parentSessionId),
            );
          if (cursor) seen.current.add(cursor);
          else seen.current.clear();
          const nextCursor =
            page.nextCursor && !seen.current.has(page.nextCursor)
              ? page.nextCursor
              : undefined;
          setCatalog((previous) => {
            const base = expired.size
              ? {
                  ...previous,
                  items: previous.items.filter(
                    (item) => !expired.has(item.sessionId),
                  ),
                }
              : previous;
            return {
              ...mergeSideTaskCatalog(
                base,
                parentSessionId,
                listed,
                optimisticIds.current,
                Boolean(cursor),
              ),
              nextCursor,
              generation: request,
            };
          });
        })
        .catch(() => {
          if (request !== generation.current) return;
          const expired = pruneExpiredRestored();
          setCatalog((previous) => {
            const base = expired.size
              ? {
                  ...previous,
                  items: previous.items.filter(
                    (item) => !expired.has(item.sessionId),
                  ),
                }
              : previous;
            return cursor
              ? {
                  ...base,
                  loaded: true,
                  generation: request,
                  pageFailed: true,
                }
              : {
                  ...base,
                  loaded: true,
                  generation: request,
                  nextCursor: undefined,
                  pageFailed: false,
                  failedGeneration: request,
                };
          });
        });
    },
    [
      client,
      enabled,
      panelOpen,
      parentSessionId,
      pruneExpiredRestored,
      routeKind,
      scopeKey,
      t,
      workspaceCwd,
    ],
  );

  const owner = useRef({ client, scopeKey });
  useLayoutEffect(() => {
    owner.current = { client, scopeKey };
  }, [client, scopeKey]);
  useLayoutEffect(() => {
    setCatalog(empty);
    optimisticIds.current.clear();
    seen.current.clear();
    pruneExpiredRestored();
    if (!enabled || !parentSessionId) return;
    const pending = restoredByScope.current.get(
      restoredScopeKey(scopeKey, parentSessionId),
    );
    if (pending?.size)
      applyRestoredItems(
        parentSessionId,
        [...pending.values()].map((entry) => entry.item),
      );
  }, [
    applyRestoredItems,
    enabled,
    parentSessionId,
    pruneExpiredRestored,
    scopeKey,
    workspaceCwd,
  ]);
  useLayoutEffect(
    () => () => {
      generation.current += 1;
    },
    [load, scopeKey],
  );
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => {
    if (owner.current.client !== client || owner.current.scopeKey !== scopeKey)
      return false;
    generation.current += 1;
    setRevision((value) => value + 1);
    return true;
  }, [client, scopeKey]);
  const retryFirstPage = useCallback(
    (failedGeneration: number) => {
      if (
        !enabled ||
        !parentSessionId ||
        !workspaceCwd ||
        !panelOpen ||
        generation.current !== failedGeneration
      ) {
        return false;
      }
      generation.current += 1;
      setCatalog((previous) =>
        previous.parentSessionId === parentSessionId
          ? { ...previous, loaded: false }
          : previous,
      );
      setRevision((value) => value + 1);
      return true;
    },
    [enabled, parentSessionId, panelOpen, workspaceCwd],
  );
  useEffect(() => {
    load();
  }, [load, revision, scopeKey]);

  const current = catalog.parentSessionId === parentSessionId ? catalog : empty;
  return {
    items: current.items,
    loading: !current.items.length && !current.loaded,
    loaded: current.loaded,
    failedGeneration: current.failedGeneration,
    requestGeneration: generation.current,
    setCatalog,
    optimisticIds,
    rememberRestored,
    forgetOptimistic,
    refresh,
    retryFirstPage,
    more: current.nextCursor
      ? {
          loading: !current.loaded,
          failed: current.pageFailed === true,
          load: () => {
            if (current.generation === generation.current)
              load(current.nextCursor);
          },
        }
      : undefined,
  };
}
