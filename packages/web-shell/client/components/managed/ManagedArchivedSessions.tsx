import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import { useI18n } from '../../i18n';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { SessionDetailsTooltip } from '../sidebar/SessionDetailsTooltip';
import { Button } from '../ui/button';
import {
  ListErrorRetry,
  ListLoadMore,
} from '../../sidebar-core/AsyncListFeedback';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionSearchMatch,
} from './managed-agent-provider';
import {
  buildManagedSessionDetailsModel,
  formatManagedSessionFolder,
  formatManagedSessionStatusLabel,
} from './managed-session-details';
import {
  collectManagedArchivedWorkspaceOptions,
  collectManagedSearchHits,
  EMPTY_MANAGED_SEARCH_MATCHES,
  EMPTY_MANAGED_SESSIONS,
  filterManagedArchivedSessions,
  foldManagedSearchCase,
  managedWorkspaceIdFromFilter,
  type ManagedSidebarWorkspaceOption,
} from './managed-sidebar-bridge';
import {
  EMPTY_MANAGED_HIGHLIGHT_RANGES,
  ManagedHighlightText,
  resolveManagedHighlightRange,
  type ManagedHighlightRange,
} from './ManagedSearchHighlight';

const ARCHIVED_SEARCH_DEBOUNCE_MS = 300;
const EMPTY_SESSIONS = EMPTY_MANAGED_SESSIONS;

type ArchivePageMode = 'list' | 'content';

interface PageScope {
  provider: ManagedAgentProvider;
  clientId: string;
  query: string;
  mode: ArchivePageMode;
  workspaceId?: string;
  enabled: boolean;
}

interface ArchivePageState extends PageScope {
  sessions: ManagedAgentSessionSummary[];
  searchMatches: ReadonlyMap<string, ManagedSessionSearchMatch>;
  truncated: boolean;
  nextCursor?: string;
  loading: boolean;
  error?: string;
}

interface ArchivePaginationState extends PageScope {
  cursor?: string;
  attempt: number;
  immediate: boolean;
}

function isSamePageScope(a: PageScope, b: PageScope): boolean {
  return (
    a.provider === b.provider &&
    a.clientId === b.clientId &&
    a.query === b.query &&
    a.mode === b.mode &&
    a.workspaceId === b.workspaceId &&
    a.enabled === b.enabled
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

const SNIPPET_PREFIX_CHARS = 12;

function useArchivedSessionPage({
  provider,
  clientId,
  query,
  mode,
  workspaceId,
  enabled,
  debounceMs,
  onPage,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  query?: string;
  mode: ArchivePageMode;
  workspaceId?: string;
  enabled: boolean;
  debounceMs: number;
  onPage?: (sessions: ManagedAgentSessionSummary[]) => void;
}) {
  const queryKey = query ?? '';
  const scope = useMemo<PageScope>(
    () => ({
      provider,
      clientId,
      query: queryKey,
      mode,
      workspaceId,
      enabled,
    }),
    [provider, clientId, queryKey, mode, workspaceId, enabled],
  );
  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  const [pagination, setPagination] = useState<ArchivePaginationState>({
    ...scope,
    attempt: 0,
    immediate: false,
  });
  const [page, setPage] = useState<ArchivePageState>({
    ...scope,
    sessions: EMPTY_SESSIONS,
    searchMatches: EMPTY_MANAGED_SEARCH_MATCHES,
    truncated: false,
    loading: enabled,
  });

  // Reset pagination and settled results synchronously on scope change so a
  // previous query's cursor, error, or rows never leak into the debounce
  // window and returning to an earlier query starts fresh from page 1.
  if (!isSamePageScope(pagination, scope)) {
    const immediate =
      enabled &&
      pagination.provider === provider &&
      pagination.clientId === clientId &&
      pagination.mode === mode &&
      pagination.query === queryKey &&
      queryKey.length > 0 &&
      (pagination.workspaceId !== workspaceId || !pagination.enabled);
    setPagination({ ...scope, attempt: 0, immediate });
  }
  if (!isSamePageScope(page, scope)) {
    setPage({
      ...scope,
      sessions: EMPTY_SESSIONS,
      searchMatches: EMPTY_MANAGED_SEARCH_MATCHES,
      truncated: false,
      loading: enabled,
    });
  }

  const paginationMatches = isSamePageScope(pagination, scope);
  const activeCursor = paginationMatches ? pagination.cursor : undefined;
  const activeAttempt = paginationMatches ? pagination.attempt : 0;
  const activeImmediate = paginationMatches ? pagination.immediate : false;

  useEffect(() => {
    if (!scope.enabled) return;
    const abort = new AbortController();
    const runFetch = () => {
      setPage((current) => {
        if (
          !isSamePageScope(current, scope) ||
          (current.loading && current.error === undefined)
        ) {
          return current;
        }
        return { ...current, loading: true, error: undefined };
      });

      const request =
        scope.mode === 'content' &&
        typeof scope.provider.searchSessions === 'function'
          ? scope.provider
              .searchSessions({
                clientId: scope.clientId,
                query: scope.query,
                archiveState: 'archived',
                ...(scope.workspaceId
                  ? { workspaceId: scope.workspaceId }
                  : {}),
                limit: 50,
                signal: abort.signal,
              })
              .then((result) => ({
                ...collectManagedSearchHits(result),
                nextCursor: undefined,
              }))
          : scope.provider
              .listSessions({
                clientId: scope.clientId,
                archiveState: 'archived',
                ...(scope.query ? { titleQuery: scope.query } : {}),
                limit: 50,
                cursor: activeCursor,
                signal: abort.signal,
              })
              .then((result) => ({
                sessions: result.sessions,
                searchMatches: EMPTY_MANAGED_SEARCH_MATCHES,
                truncated: false,
                nextCursor: result.nextCursor,
              }));

      void request
        .then((result) => {
          if (abort.signal.aborted) return;
          onPageRef.current?.(result.sessions);
          setPage((current) => {
            if (!isSamePageScope(current, scope)) return current;
            const base =
              scope.mode === 'list' && activeCursor !== undefined
                ? current.sessions
                : EMPTY_SESSIONS;
            return {
              ...scope,
              sessions:
                scope.mode === 'content'
                  ? result.sessions
                  : appendArchiveSessions(base, result.sessions),
              searchMatches: result.searchMatches,
              truncated: result.truncated,
              nextCursor: result.nextCursor,
              loading: false,
            };
          });
        })
        .catch((error: unknown) => {
          if (abort.signal.aborted) return;
          setPage((current) => {
            if (!isSamePageScope(current, scope)) return current;
            return {
              ...current,
              loading: false,
              error: error instanceof Error ? error.message : String(error),
            };
          });
        });
    };

    if (
      debounceMs > 0 &&
      !activeImmediate &&
      activeCursor === undefined &&
      activeAttempt === 0
    ) {
      const timer = setTimeout(runFetch, debounceMs);
      return () => {
        clearTimeout(timer);
        abort.abort();
      };
    }

    runFetch();
    return () => abort.abort();
  }, [scope, debounceMs, activeCursor, activeAttempt, activeImmediate]);

  const pageMatches = enabled && isSamePageScope(page, scope);
  const sessions = pageMatches ? page.sessions : EMPTY_SESSIONS;
  const searchMatches = pageMatches
    ? page.searchMatches
    : EMPTY_MANAGED_SEARCH_MATCHES;
  const truncated = pageMatches ? page.truncated : false;
  const nextCursor = pageMatches ? page.nextCursor : undefined;
  const loading = enabled ? !pageMatches || page.loading : false;
  const error = pageMatches ? page.error : undefined;

  const loadMore = () => {
    if (!nextCursor) return;
    setPagination({
      ...scope,
      cursor: nextCursor,
      attempt: 0,
      immediate: false,
    });
  };

  const retry = () => {
    setPagination((current) => {
      const sameScope = isSamePageScope(current, scope);
      return {
        ...scope,
        cursor: sameScope ? current.cursor : undefined,
        attempt: (sameScope ? current.attempt : 0) + 1,
        immediate: sameScope ? current.immediate : false,
      };
    });
  };

  return {
    sessions,
    searchMatches,
    truncated,
    nextCursor,
    loading,
    error,
    loadMore,
    retry,
  };
}

interface QueryWorkspaceCache {
  provider: ManagedAgentProvider;
  clientId: string;
  query: string;
  sessions: ManagedAgentSessionSummary[];
}

function hasNewWorkspaceSession(
  retained: readonly ManagedAgentSessionSummary[],
  incoming: readonly ManagedAgentSessionSummary[],
): boolean {
  if (incoming.length === 0) return false;
  const byId = new Map(
    retained.map((s) => [s.sessionId, s.workspace?.workspaceId]),
  );
  return incoming.some(
    (s) =>
      !byId.has(s.sessionId) ||
      byId.get(s.sessionId) !== s.workspace?.workspaceId,
  );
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
  getRefreshPrsAction,
  renderSessionActions,
  onSessionsChange,
  onFetchedSessions,
  onStatusChange,
  onListsCompleteChange,
  navigationRef,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  sessionId?: string;
  active: boolean;
  searchQuery?: string;
  workspaceFilter?: string;
  workspaceNames?: ReadonlyMap<string, string>;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  getRefreshPrsAction?: (
    session: ManagedAgentSessionSummary,
  ) => (() => Promise<void> | void) | undefined;
  renderSessionActions: (session: ManagedAgentSessionSummary) => ReactNode;
  onSessionsChange: (sessions: ManagedAgentSessionSummary[]) => void;
  onFetchedSessions?: (sessions: ManagedAgentSessionSummary[]) => void;
  onStatusChange?: (status: ManagedArchivedSessionsStatus) => void;
  onListsCompleteChange?: (complete: boolean) => void;
  navigationRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useI18n();
  const trimmedQuery = (searchQuery ?? '').trim();
  const effectiveWorkspaceFilter = workspaceFilter ?? 'all';
  const targetManagedWorkspaceId = managedWorkspaceIdFromFilter(
    effectiveWorkspaceFilter,
  );
  const workspaceSuppressed =
    effectiveWorkspaceFilter !== 'all' &&
    targetManagedWorkspaceId === undefined;
  const hasContentSearch = typeof provider.searchSessions === 'function';
  const useContentSearch =
    !workspaceSuppressed && trimmedQuery.length > 0 && hasContentSearch;
  const serverSearchActive =
    !workspaceSuppressed &&
    trimmedQuery.length > 0 &&
    (hasContentSearch || Boolean(provider.titleSearch));

  const unfiltered = useArchivedSessionPage({
    provider,
    clientId,
    mode: 'list',
    enabled: true,
    debounceMs: 0,
    onPage: onFetchedSessions,
  });
  const search = useArchivedSessionPage({
    provider,
    clientId,
    query: trimmedQuery,
    mode: hasContentSearch ? 'content' : 'list',
    workspaceId: hasContentSearch ? targetManagedWorkspaceId : undefined,
    enabled: serverSearchActive,
    debounceMs: ARCHIVED_SEARCH_DEBOUNCE_MS,
    onPage: onFetchedSessions,
  });

  const [queryWorkspaceCache, setQueryWorkspaceCache] =
    useState<QueryWorkspaceCache>({
      provider,
      clientId,
      query: trimmedQuery,
      sessions: EMPTY_SESSIONS,
    });
  const sameQueryWorkspaceScope =
    queryWorkspaceCache.provider === provider &&
    queryWorkspaceCache.clientId === clientId &&
    queryWorkspaceCache.query === trimmedQuery;
  const activeSearchSessions = serverSearchActive
    ? search.sessions
    : EMPTY_SESSIONS;

  if (!sameQueryWorkspaceScope) {
    setQueryWorkspaceCache({
      provider,
      clientId,
      query: trimmedQuery,
      sessions: trimmedQuery.length > 0 ? activeSearchSessions : EMPTY_SESSIONS,
    });
  } else if (
    trimmedQuery.length > 0 &&
    hasNewWorkspaceSession(queryWorkspaceCache.sessions, activeSearchSessions)
  ) {
    setQueryWorkspaceCache({
      provider,
      clientId,
      query: trimmedQuery,
      sessions: appendArchiveSessions(
        queryWorkspaceCache.sessions,
        activeSearchSessions,
      ),
    });
  }

  const retainedQuerySessions =
    sameQueryWorkspaceScope && trimmedQuery.length > 0
      ? queryWorkspaceCache.sessions
      : EMPTY_SESSIONS;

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
    const extra =
      retainedQuerySessions.length > 0
        ? appendArchiveSessions(retainedQuerySessions, activeSearchSessions)
        : activeSearchSessions;
    if (extra.length === 0) {
      return unfiltered.sessions;
    }
    return appendArchiveSessions(unfiltered.sessions, extra);
  }, [unfiltered.sessions, retainedQuerySessions, activeSearchSessions]);

  const activeSearchMatches = useContentSearch
    ? search.searchMatches
    : EMPTY_MANAGED_SEARCH_MATCHES;

  const filteredSessions = useMemo(
    () =>
      filterManagedArchivedSessions(combinedSessions, {
        searchQuery,
        workspaceFilter,
        workspaceNames,
        ...(useContentSearch ? { searchMatches: activeSearchMatches } : {}),
      }),
    [
      combinedSessions,
      searchQuery,
      workspaceFilter,
      workspaceNames,
      useContentSearch,
      activeSearchMatches,
    ],
  );
  const archivedWorkspaces = useMemo(
    () =>
      collectManagedArchivedWorkspaceOptions(
        workspaceSourceSessions,
        workspaceNames,
      ),
    [workspaceSourceSessions, workspaceNames],
  );
  const foldedQuery = useMemo(
    () =>
      useContentSearch
        ? foldManagedSearchCase(trimmedQuery).replace(/\s+/g, ' ')
        : '',
    [useContentSearch, trimmedQuery],
  );
  const archivedSnippetRanges = useMemo(() => {
    if (!useContentSearch) {
      return EMPTY_MANAGED_HIGHLIGHT_RANGES;
    }
    const ranges = new Map<string, ManagedHighlightRange>();
    for (const session of filteredSessions) {
      const match = activeSearchMatches.get(session.sessionId);
      if (
        (match?.field !== 'content' && match?.field !== 'title_history') ||
        !match.snippet
      ) {
        continue;
      }
      const prefix =
        match.field === 'title_history'
          ? t('sidebar.searchFormerTitlePrefix')
          : '';
      const range = resolveManagedHighlightRange({
        text: `${prefix}${match.snippet}`,
        matchStart:
          match.matchStart === undefined
            ? undefined
            : match.matchStart + prefix.length,
        matchEnd:
          match.matchEnd === undefined
            ? undefined
            : match.matchEnd + prefix.length,
        foldedQuery,
      });
      if (range) {
        ranges.set(session.sessionId, range);
      }
    }
    return ranges;
  }, [useContentSearch, filteredSessions, activeSearchMatches, foldedQuery, t]);

  const activeLoading = serverSearchActive
    ? search.loading || unfiltered.loading
    : unfiltered.loading;
  const activeError = serverSearchActive ? search.error : unfiltered.error;
  const activeNextCursor = workspaceSuppressed
    ? undefined
    : serverSearchActive
      ? search.nextCursor
      : unfiltered.nextCursor;

  useEffect(
    () => onSessionsChange(combinedSessions),
    [onSessionsChange, combinedSessions],
  );
  // The archived page is "search hits union the unfiltered first page", so both
  // sources must settle before absence can mean deletion.
  const archivedListsComplete =
    !unfiltered.loading &&
    !search.loading &&
    !unfiltered.error &&
    !search.error &&
    !unfiltered.nextCursor &&
    !search.nextCursor &&
    !search.truncated;
  useEffect(
    () => onListsCompleteChange?.(archivedListsComplete),
    [onListsCompleteChange, archivedListsComplete],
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
    <div ref={navigationRef} data-managed-archived-sessions tabIndex={-1}>
      {useContentSearch && search.truncated && !activeError && (
        <p
          className="px-2.5 pb-1.5 text-xs text-muted-foreground"
          data-managed-search-truncated
        >
          {t('managed.searchTruncated')}
        </p>
      )}
      {filteredSessions.map((session) => {
        const match = useContentSearch
          ? activeSearchMatches.get(session.sessionId)
          : undefined;
        const contentSnippet =
          (match?.field === 'content' || match?.field === 'title_history') &&
          match.snippet
            ? match.field === 'title_history'
              ? `${t('sidebar.searchFormerTitlePrefix')}${match.snippet}`
              : match.snippet
            : undefined;
        const label = session.title || session.sessionId;
        const workspaceLabel = session.workspace?.workspaceId
          ? workspaceNames?.get(session.workspace.workspaceId)
          : undefined;
        const folder = formatManagedSessionFolder(session, workspaceLabel, t);
        const detailsModel = buildManagedSessionDetailsModel({
          session,
          label,
          folder,
          completedUnread: false,
          statusLabel: formatManagedSessionStatusLabel(session, t),
          onRefreshPrs: getRefreshPrsAction?.(session),
        });
        return (
          <PrConsoleOpenerContext.Provider
            key={session.sessionId}
            value={undefined}
          >
            <SessionDetailsTooltip
              session={detailsModel.session}
              sidebarRow
              disablePrActions
              label={detailsModel.label}
              time={detailsModel.time}
              completedUnread={detailsModel.completedUnread}
              statusLabel={detailsModel.statusLabel}
              childSessionCount={detailsModel.childSessionCount}
              onRefreshPr={detailsModel.onRefreshPr}
              details={
                session.worktree ? (
                  <ManagedWorktreeStatus worktree={session.worktree} />
                ) : undefined
              }
            >
              <div className="flex min-w-0 items-center">
                <Button
                  data-managed-session-id={session.sessionId}
                  variant={
                    active && sessionId === session.sessionId
                      ? 'secondary'
                      : 'ghost'
                  }
                  className="h-auto min-w-0 flex-1 justify-start py-2 text-start"
                  aria-current={
                    active && sessionId === session.sessionId
                      ? 'page'
                      : undefined
                  }
                  onClick={() =>
                    onSelectSession(
                      session.sessionId,
                      session.workspace?.workspaceId,
                    )
                  }
                >
                  {contentSnippet ? (
                    <span className="flex min-w-0 flex-1 flex-col items-start">
                      <span className="w-full truncate">{label}</span>
                      <span
                        className="mt-0.5 w-full truncate text-xs font-normal text-muted-foreground"
                        data-managed-search-snippet
                      >
                        <ManagedHighlightText
                          text={contentSnippet}
                          range={archivedSnippetRanges.get(session.sessionId)}
                          prefixWindowChars={SNIPPET_PREFIX_CHARS}
                        />
                      </span>
                    </span>
                  ) : (
                    <span className="truncate">{label}</span>
                  )}
                </Button>
                {renderSessionActions(session)}
              </div>
            </SessionDetailsTooltip>
          </PrConsoleOpenerContext.Provider>
        );
      })}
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
