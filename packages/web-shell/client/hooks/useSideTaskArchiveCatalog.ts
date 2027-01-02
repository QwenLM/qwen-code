import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import {
  SESSION_LIST_PAGE_SIZE,
  WEB_SHELL_SIDE_TASK_SOURCE_TYPE,
} from '../constants/sessions';
import type { SideTaskListItem } from '../components/artifacts/ArtifactPanel';
import { useI18n } from '../i18n';
import {
  loadSessionCatalogOnce,
  resolveSessionCatalogRouteKind,
  type SessionCatalogRouteCapabilities,
} from '../session-catalog/session-catalog-store';
import { canArchiveSideTaskSummary } from './use-active-side-task-catalog';

interface SideTaskArchiveCatalog {
  parentSessionId?: string;
  items: SideTaskListItem[];
  loadFailed: boolean;
  retrying: boolean;
}

type ArchiveLoadTrigger = 'panel' | 'reopen' | 'retry' | 'mutation';

const emptyCatalog: SideTaskArchiveCatalog = {
  items: [],
  loadFailed: false,
  retrying: false,
};

export function useSideTaskArchiveCatalog({
  client,
  capabilities,
  scopeKey,
  parentSessionId,
  workspaceCwd,
  enabled,
  panelOpen,
  hasSavedTabs,
}: {
  client: DaemonClient;
  capabilities?: SessionCatalogRouteCapabilities;
  scopeKey?: string;
  parentSessionId?: string;
  workspaceCwd?: string;
  enabled: boolean;
  panelOpen: boolean;
  hasSavedTabs: () => boolean;
}) {
  const { t } = useI18n();
  const routeKind = resolveSessionCatalogRouteKind(
    client,
    capabilities,
    workspaceCwd,
  );
  const [catalog, setCatalog] = useState(emptyCatalog);
  const request = useRef({ generation: 0, started: false, pending: false });
  const panelWasOpen = useRef(false);
  const activeScope = useRef(scopeKey);

  const activeLoad = useRef<
    | ((trigger: ArchiveLoadTrigger, restoredIds?: ReadonlySet<string>) => void)
    | null
  >(null);
  const load = useCallback(
    function loadArchive(
      trigger: ArchiveLoadTrigger,
      restoredIds?: ReadonlySet<string>,
    ) {
      if (
        activeLoad.current !== loadArchive ||
        activeScope.current !== scopeKey ||
        !enabled ||
        !parentSessionId ||
        !workspaceCwd
      )
        return;
      if (
        request.current.pending &&
        trigger !== 'mutation' &&
        trigger !== 'reopen'
      )
        return;
      const generation = request.current.generation + 1;
      request.current = { generation, started: true, pending: true };
      const isCurrent = () => request.current.generation === generation;
      setCatalog((previous) => ({
        parentSessionId,
        items:
          previous.parentSessionId === parentSessionId
            ? restoredIds
              ? previous.items.filter(
                  (item) => !restoredIds.has(item.sessionId),
                )
              : previous.items
            : [],
        loadFailed: false,
        retrying: trigger === 'retry',
      }));

      void (async () => {
        const items = new Map<string, SideTaskListItem>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        let loadFailed = false;
        const loadPage = () =>
          loadSessionCatalogOnce(
            client,
            {
              routeKind,
              workspaceCwd,
              options: {
                pageSize: SESSION_LIST_PAGE_SIZE,
                archiveState: 'archived',
                ...(cursor === undefined ? {} : { cursor }),
                sourceType: WEB_SHELL_SIDE_TASK_SOURCE_TYPE,
                sourceId: parentSessionId,
              },
            },
            { fresh: true },
          );
        try {
          do {
            const page = await loadPage().catch((error: unknown) => {
              if (!isCurrent()) throw error;
              return loadPage();
            });
            if (!isCurrent()) return;
            for (const session of page.sessions) {
              items.set(session.sessionId, {
                sessionId: session.sessionId,
                title: session.displayName?.trim() ?? '',
                workspaceCwd: session.workspaceCwd || workspaceCwd,
                updatedAt: session.updatedAt || session.createdAt,
                archivable: canArchiveSideTaskSummary(session),
              });
            }
            cursor = page.nextCursor;
            if (cursor && seenCursors.has(cursor)) {
              loadFailed = true;
              break;
            }
            if (cursor) seenCursors.add(cursor);
          } while (cursor);
        } catch {
          loadFailed = true;
        }
        if (!isCurrent()) return;
        request.current.pending = false;
        setCatalog((previous) => ({
          parentSessionId,
          // Keep the last known items if the new scan could not load any rows.
          items:
            loadFailed && items.size === 0
              ? previous.items
              : [...items.values()],
          loadFailed,
          retrying: false,
        }));
      })();
    },
    [client, enabled, parentSessionId, routeKind, scopeKey, workspaceCwd],
  );

  useLayoutEffect(() => {
    activeLoad.current = load;
    activeScope.current = scopeKey;
    panelWasOpen.current = false;
    setCatalog(emptyCatalog);
    return () => {
      activeLoad.current = null;
      request.current = {
        generation: request.current.generation + 1,
        started: false,
        pending: false,
      };
    };
  }, [load, scopeKey]);

  useEffect(() => {
    const reopening =
      panelOpen && !panelWasOpen.current && request.current.started;
    panelWasOpen.current = panelOpen;
    if (panelOpen || (!request.current.started && hasSavedTabs())) {
      load(reopening ? 'reopen' : 'panel');
    }
  }, [hasSavedTabs, load, panelOpen, scopeKey]);

  const retry = useCallback(() => load('retry'), [load]);
  const refreshAfterMutation = useCallback(
    (restoredIds?: ReadonlySet<string>) => {
      if (activeScope.current !== scopeKey || !activeLoad.current) return;
      activeLoad.current('mutation', restoredIds);
    },
    [scopeKey],
  );
  const localizedItems = useMemo(
    () =>
      catalog.items.map((item) =>
        item.title
          ? item
          : {
              ...item,
              title: `${t('sideTask.title')} ${item.sessionId.slice(0, 8)}`,
            },
      ),
    [catalog.items, t],
  );
  return {
    catalog: { ...catalog, items: localizedItems },
    retry,
    refreshAfterMutation,
  };
}
