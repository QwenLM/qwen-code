import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  ListErrorRetry,
  ListLoadMore,
} from '../../sidebar-core/AsyncListFeedback';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  collectManagedArchivedWorkspaceOptions,
  filterManagedArchivedSessions,
  type ManagedSidebarWorkspaceOption,
} from './managed-sidebar-bridge';

const ARCHIVED_SEARCH_DEBOUNCE_MS = 300;
const EMPTY_SESSIONS: ManagedAgentSessionSummary[] = [];

interface PageScope {
  provider: ManagedAgentProvider;
  clientId: string;
  query: string;
  enabled: boolean;
}

interface ArchivePageState extends PageScope {
  sessions: ManagedAgentSessionSummary[];
  nextCursor?: string;
  loading: boolean;
  error?: string;
}

interface ArchivePaginationState extends PageScope {
  cursor?: string;
  attempt: number;
}

function isSamePageScope(
  state: PageScope,
  provider: ManagedAgentProvider,
  clientId: string,
  query: string,
  enabled: boolean,
): boolean {
  return (
    state.provider === provider &&
    state.clientId === clientId &&
    state.query === query &&
    state.enabled === enabled
  );
}

function appendArchiveSessions(
  current: readonly ManagedAgentSessionSummary[],
  incoming: readonly ManagedAgentSessionSummary[],
): ManagedAgentSessionSummary[] {
  if (current.length === 0 && incoming.length === 0) {
    return EMPTY_SESSIONS;
  }
  return [
    ...new Map(
      [...current, ...incoming].map((session) => [session.sessionId, session]),
    ).values(),
  ];
}

function useArchivedSessionPage({
  provider,
  clientId,
  titleQuery,
  enabled,
  debounceMs,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  titleQuery?: string;
  enabled: boolean;
  debounceMs: number;
}) {
  const queryKey = enabled ? (titleQuery ?? '') : '';
  const [pagination, setPagination] = useState<ArchivePaginationState>({
    provider,
    clientId,
    query: queryKey,
    enabled,
    attempt: 0,
  });
  const [page, setPage] = useState<ArchivePageState>({
    provider,
    clientId,
    query: queryKey,
    enabled,
    sessions: EMPTY_SESSIONS,
    loading: enabled,
  });

  // Reset pagination and settled results synchronously on scope change so a
  // previous query's cursor, error, or rows never leak into the debounce
  // window and returning to an earlier query starts fresh from page 1.
  if (!isSamePageScope(pagination, provider, clientId, queryKey, enabled)) {
    setPagination({
      provider,
      clientId,
      query: queryKey,
      enabled,
      attempt: 0,
    });
  }
  if (!isSamePageScope(page, provider, clientId, queryKey, enabled)) {
    setPage({
      provider,
      clientId,
      query: queryKey,
      enabled,
      sessions: EMPTY_SESSIONS,
      loading: enabled,
    });
  }

  const paginationMatches = isSamePageScope(
    pagination,
    provider,
    clientId,
    queryKey,
    enabled,
  );
  const activeCursor = paginationMatches ? pagination.cursor : undefined;
  const activeAttempt = paginationMatches ? pagination.attempt : 0;

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    const runFetch = () => {
      setPage((current) => {
        if (
          !isSamePageScope(current, provider, clientId, queryKey, enabled) ||
          (current.loading && current.error === undefined)
        ) {
          return current;
        }
        return {
          ...current,
          loading: true,
          error: undefined,
        };
      });
      void provider
        .listSessions({
          clientId,
          archiveState: 'archived',
          ...(queryKey ? { titleQuery: queryKey } : {}),
          limit: 50,
          cursor: activeCursor,
          signal: abort.signal,
        })
        .then((result) => {
          if (abort.signal.aborted) return;
          setPage((current) => {
            if (
              !isSamePageScope(current, provider, clientId, queryKey, enabled)
            ) {
              return current;
            }
            const base =
              activeCursor !== undefined ? current.sessions : EMPTY_SESSIONS;
            return {
              provider,
              clientId,
              query: queryKey,
              enabled,
              sessions: appendArchiveSessions(base, result.sessions),
              nextCursor: result.nextCursor,
              loading: false,
            };
          });
        })
        .catch((error: unknown) => {
          if (abort.signal.aborted) return;
          setPage((current) => {
            if (
              !isSamePageScope(current, provider, clientId, queryKey, enabled)
            ) {
              return current;
            }
            return {
              ...current,
              loading: false,
              error: error instanceof Error ? error.message : String(error),
            };
          });
        });
    };

    if (debounceMs > 0 && activeCursor === undefined && activeAttempt === 0) {
      const timer = setTimeout(runFetch, debounceMs);
      return () => {
        clearTimeout(timer);
        abort.abort();
      };
    }

    runFetch();
    return () => abort.abort();
  }, [
    provider,
    clientId,
    queryKey,
    enabled,
    debounceMs,
    activeCursor,
    activeAttempt,
  ]);

  const pageMatches =
    enabled && isSamePageScope(page, provider, clientId, queryKey, enabled);
  const sessions = pageMatches ? page.sessions : EMPTY_SESSIONS;
  const nextCursor = pageMatches ? page.nextCursor : undefined;
  const loading = enabled ? !pageMatches || page.loading : false;
  const error = pageMatches ? page.error : undefined;

  const loadMore = () => {
    if (!nextCursor) return;
    setPagination({
      provider,
      clientId,
      query: queryKey,
      enabled,
      cursor: nextCursor,
      attempt: 0,
    });
  };

  const retry = () => {
    setPagination((current) => {
      const sameScope = isSamePageScope(
        current,
        provider,
        clientId,
        queryKey,
        enabled,
      );
      return {
        provider,
        clientId,
        query: queryKey,
        enabled,
        cursor: sameScope ? current.cursor : undefined,
        attempt: (sameScope ? current.attempt : 0) + 1,
      };
    });
  };

  return { sessions, nextCursor, loading, error, loadMore, retry };
}

export interface ManagedArchivedSessionsStatus {
  count: number;
  matchedCount?: number;
  loading: boolean;
  error: boolean;
  workspaces?: readonly ManagedSidebarWorkspaceOption[];
}

export function ManagedArchivedSessions({
  provider,
  clientId,
  sessionId,
  active,
  searchQuery,
  workspaceFilter,
  workspaceNames,
  onSelectSession,
  renderSessionActions,
  onSessionsChange,
  onStatusChange,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  sessionId?: string;
  active: boolean;
  searchQuery?: string;
  workspaceFilter?: string;
  workspaceNames?: ReadonlyMap<string, string>;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  renderSessionActions: (session: ManagedAgentSessionSummary) => ReactNode;
  onSessionsChange: (sessions: ManagedAgentSessionSummary[]) => void;
  onStatusChange?: (status: ManagedArchivedSessionsStatus) => void;
}) {
  const { t } = useI18n();
  const trimmedQuery = (searchQuery ?? '').trim();
  const serverSearchActive =
    Boolean(provider.titleSearch) && trimmedQuery.length > 0;

  const unfiltered = useArchivedSessionPage({
    provider,
    clientId,
    enabled: true,
    debounceMs: 0,
  });
  const search = useArchivedSessionPage({
    provider,
    clientId,
    titleQuery: trimmedQuery,
    enabled: serverSearchActive,
    debounceMs: ARCHIVED_SEARCH_DEBOUNCE_MS,
  });

  const combinedSessions = useMemo(() => {
    if (!serverSearchActive || search.sessions.length === 0) {
      return unfiltered.sessions;
    }
    const merged = new Map<string, ManagedAgentSessionSummary>();
    for (const session of search.sessions) {
      merged.set(session.sessionId, session);
    }
    for (const session of unfiltered.sessions) {
      if (!merged.has(session.sessionId)) {
        merged.set(session.sessionId, session);
      }
    }
    return [...merged.values()];
  }, [serverSearchActive, search.sessions, unfiltered.sessions]);

  const workspaceSourceSessions = useMemo(() => {
    if (!serverSearchActive || search.sessions.length === 0) {
      return unfiltered.sessions;
    }
    return appendArchiveSessions(unfiltered.sessions, search.sessions);
  }, [serverSearchActive, search.sessions, unfiltered.sessions]);

  const filteredSessions = useMemo(
    () =>
      filterManagedArchivedSessions(combinedSessions, {
        searchQuery,
        workspaceFilter,
        workspaceNames,
      }),
    [combinedSessions, searchQuery, workspaceFilter, workspaceNames],
  );
  const archivedWorkspaces = useMemo(
    () =>
      collectManagedArchivedWorkspaceOptions(
        workspaceSourceSessions,
        workspaceNames,
      ),
    [workspaceSourceSessions, workspaceNames],
  );

  const activeLoading = serverSearchActive
    ? search.loading || unfiltered.loading
    : unfiltered.loading;
  const activeError = serverSearchActive ? search.error : unfiltered.error;
  const activeNextCursor = serverSearchActive
    ? search.nextCursor
    : unfiltered.nextCursor;

  useEffect(
    () => onSessionsChange(combinedSessions),
    [onSessionsChange, combinedSessions],
  );
  // Hold the host callback in a ref: it is commonly an inline arrow whose
  // identity changes on every host render, and re-running on that identity
  // would emit a fresh status object forever (render → emit → render).
  const statusChange = useRef(onStatusChange);
  useEffect(() => {
    statusChange.current = onStatusChange;
  }, [onStatusChange]);
  const statusCount = combinedSessions.length;
  const statusMatchedCount = filteredSessions.length;
  const statusLoading = activeLoading;
  const statusError = Boolean(activeError);
  // Presence, not identity: a host may supply the callback only after the
  // list has settled (a props update or `shell.update`), and the ref alone
  // would never deliver the current status to it.
  const hasStatusChange = onStatusChange !== undefined;
  const filterActive =
    searchQuery !== undefined || workspaceFilter !== undefined;
  useEffect(() => {
    statusChange.current?.({
      count: statusCount,
      loading: statusLoading,
      error: statusError,
      ...(filterActive
        ? {
            matchedCount: statusMatchedCount,
            workspaces: archivedWorkspaces,
          }
        : {}),
    });
  }, [
    statusCount,
    statusMatchedCount,
    statusLoading,
    statusError,
    archivedWorkspaces,
    filterActive,
    hasStatusChange,
  ]);

  return (
    <div data-managed-archived-sessions>
      {filteredSessions.map((session) => (
        <div key={session.sessionId} className="flex min-w-0 items-center">
          <Button
            variant={
              active && sessionId === session.sessionId ? 'secondary' : 'ghost'
            }
            className="h-auto min-w-0 flex-1 justify-start py-2 text-start"
            aria-current={
              active && sessionId === session.sessionId ? 'page' : undefined
            }
            onClick={() =>
              onSelectSession(session.sessionId, session.workspace?.workspaceId)
            }
          >
            <span className="truncate">
              {session.title || session.sessionId}
            </span>
          </Button>
          {renderSessionActions(session)}
        </div>
      ))}
      {activeLoading && <p role="status">{t('managed.loading')}</p>}
      {activeError && (
        <ListErrorRetry
          error={activeError}
          retryLabel={t('managed.retry')}
          onRetry={serverSearchActive ? search.retry : unfiltered.retry}
        />
      )}
      {activeNextCursor && !activeError && (
        <ListLoadMore
          ghost
          label={t('managed.more')}
          ariaLabel={`${t('managed.more')} ${t('sidebar.archivedTitle')}`}
          loading={activeLoading}
          onClick={serverSearchActive ? search.loadMore : unfiltered.loadMore}
        />
      )}
    </div>
  );
}
