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
    for (const item of previous) items.set(item.sessionId, item);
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
          for (const item of listed)
            optimisticIds.current.delete(item.sessionId);
          if (cursor) seen.current.add(cursor);
          else seen.current.clear();
          const nextCursor =
            page.nextCursor && !seen.current.has(page.nextCursor)
              ? page.nextCursor
              : undefined;
          setCatalog((previous) => ({
            ...mergeSideTaskCatalog(
              previous,
              parentSessionId,
              listed,
              optimisticIds.current,
              Boolean(cursor),
            ),
            nextCursor,
            generation: request,
          }));
        })
        .catch(() => {
          if (request !== generation.current) return;
          setCatalog((previous) =>
            cursor
              ? {
                  ...previous,
                  loaded: true,
                  generation: request,
                  pageFailed: true,
                }
              : {
                  ...previous,
                  loaded: true,
                  generation: request,
                  nextCursor: undefined,
                  pageFailed: false,
                },
          );
        });
    },
    [client, enabled, panelOpen, parentSessionId, routeKind, t, workspaceCwd],
  );

  const owner = useRef({ client, scopeKey });
  useLayoutEffect(() => {
    owner.current = { client, scopeKey };
  }, [client, scopeKey]);
  useLayoutEffect(() => {
    setCatalog(empty);
    if (!enabled) return;
    optimisticIds.current.clear();
    seen.current.clear();
  }, [enabled, parentSessionId, scopeKey, workspaceCwd]);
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
  useEffect(() => {
    load();
  }, [load, revision, scopeKey]);

  const current = catalog.parentSessionId === parentSessionId ? catalog : empty;
  return {
    items: current.items,
    loading: !current.items.length && !current.loaded,
    setCatalog,
    optimisticIds,
    refresh,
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
