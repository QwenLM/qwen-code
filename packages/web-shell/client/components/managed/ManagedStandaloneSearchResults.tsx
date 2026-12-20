import { CloudIcon, CornerDownLeftIcon, SearchIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import {
  isManagedSessionRunning,
  type ManagedAgentSessionSummary,
  type ManagedSessionSearchMatch,
} from './managed-agent-provider';
import {
  MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS,
  matchesManagedSearchQuery,
} from './managed-sidebar-bridge';

export const MANAGED_STANDALONE_SEARCH_DEBOUNCE_MS =
  MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS;

export interface ManagedSessionListScope {
  readonly provider: unknown;
  readonly clientId: string;
  readonly archiveState: 'unarchived' | 'archived';
  readonly listRevision: number;
  readonly searchWorkspaceId?: string;
  readonly titleQuery?: string;
}

export function planManagedSessionListFetch(
  prev: ManagedSessionListScope | undefined,
  next: ManagedSessionListScope,
  options: { gateway: boolean; home?: boolean; titleQuery: string },
): {
  catalogChanged: boolean;
  preserveSessions: boolean;
  delayMs: number;
} {
  const catalogChanged =
    prev !== undefined &&
    (prev.provider !== next.provider ||
      prev.clientId !== next.clientId ||
      prev.archiveState !== next.archiveState);
  const revisionChanged =
    prev !== undefined && prev.listRevision !== next.listRevision;
  const searchWorkspaceChangedOnly =
    prev !== undefined &&
    prev.searchWorkspaceId !== next.searchWorkspaceId &&
    (prev.titleQuery ?? '') === options.titleQuery;
  const debouncedSurface = options.gateway || Boolean(options.home);
  return {
    catalogChanged,
    preserveSessions: debouncedSurface && !catalogChanged,
    delayMs:
      prev !== undefined &&
      debouncedSurface &&
      !catalogChanged &&
      !revisionChanged &&
      !searchWorkspaceChangedOnly &&
      Boolean(options.titleQuery)
        ? MANAGED_STANDALONE_SEARCH_DEBOUNCE_MS
        : 0,
  };
}

export function syncManagedSessionSummary(
  rows: ManagedAgentSessionSummary[],
  summary: ManagedAgentSessionSummary,
  allowAppend: boolean,
): ManagedAgentSessionSummary[] {
  const previous = rows.find((row) => row.sessionId === summary.sessionId);
  if (previous === summary || (!allowAppend && !previous)) return rows;
  return previous
    ? rows.map((row) => (row.sessionId === summary.sessionId ? summary : row))
    : [...rows, summary];
}

export interface ManagedStandaloneSearchError {
  readonly httpError?: {
    readonly status: number;
    readonly code: string;
    readonly requestId?: string;
    readonly traceId?: string;
  };
}

export interface ManagedStandaloneSearchItem {
  readonly session: ManagedAgentSessionSummary;
  readonly title: string;
  readonly workspaceLabel?: string;
  readonly running: boolean;
  readonly snippet?: string;
  readonly matchStart?: number;
  readonly matchEnd?: number;
  readonly matchRole?: 'user' | 'assistant';
}

export function computeManagedStandaloneSearchItems({
  query,
  sessions,
  unfilteredSessions,
  settledQuery,
  workspaceLabelMap,
  archiveState,
  searchMatches,
}: {
  query: string;
  sessions: readonly ManagedAgentSessionSummary[];
  unfilteredSessions: readonly ManagedAgentSessionSummary[];
  settledQuery?: string;
  workspaceLabelMap?: ReadonlyMap<string, string>;
  archiveState?: 'unarchived' | 'archived';
  searchMatches?: ReadonlyMap<string, ManagedSessionSearchMatch>;
}): ManagedStandaloneSearchItem[] {
  const trimmed = query.trim();
  const effectiveSettled = settledQuery ?? trimmed;
  const matchesArchive = (session: ManagedAgentSessionSummary) =>
    !archiveState ||
    (archiveState === 'archived'
      ? session.lifecycleStatus === 'archived'
      : session.lifecycleStatus !== 'archived');
  const snippetFor = (sessionId: string) => {
    if (!trimmed) return undefined;
    const match = searchMatches?.get(sessionId);
    return match?.field === 'content' && match.snippet ? match : undefined;
  };
  const matchesQuery = (session: ManagedAgentSessionSummary) => {
    const wsId = session.workspace?.workspaceId;
    return matchesManagedSearchQuery(
      {
        sessionId: session.sessionId,
        title: session.title,
        workspaceId: wsId,
        workspaceLabel: wsId ? workspaceLabelMap?.get(wsId) : undefined,
        snippet: snippetFor(session.sessionId)?.snippet,
      },
      trimmed,
    );
  };
  const merged = new Map<string, ManagedAgentSessionSummary>();
  const addFresher = (list: readonly ManagedAgentSessionSummary[]) => {
    for (const session of list) {
      if (!matchesArchive(session)) continue;
      const existing = merged.get(session.sessionId);
      if (!existing || session.updatedAt > existing.updatedAt) {
        merged.set(session.sessionId, session);
      }
    }
  };

  if (!trimmed) {
    addFresher(unfilteredSessions);
    if (effectiveSettled === '') {
      addFresher(sessions);
    }
  } else if (effectiveSettled === trimmed) {
    for (const session of sessions) {
      if (matchesArchive(session)) merged.set(session.sessionId, session);
    }
    for (const session of unfilteredSessions) {
      if (
        !merged.has(session.sessionId) &&
        matchesArchive(session) &&
        matchesQuery(session)
      ) {
        merged.set(session.sessionId, session);
      }
    }
  } else {
    const pool = new Map<string, ManagedAgentSessionSummary>();
    for (const session of sessions) {
      if (matchesArchive(session)) pool.set(session.sessionId, session);
    }
    for (const session of unfilteredSessions) {
      if (!matchesArchive(session)) continue;
      const existing = pool.get(session.sessionId);
      if (!existing || session.updatedAt > existing.updatedAt) {
        pool.set(session.sessionId, session);
      }
    }
    for (const session of pool.values()) {
      if (matchesQuery(session)) merged.set(session.sessionId, session);
    }
  }

  return [...merged.values()].map((session) => {
    const wsId = session.workspace?.workspaceId;
    const contentMatch = snippetFor(session.sessionId);
    return {
      session,
      title: session.title.trim() || session.sessionId,
      workspaceLabel: wsId ? (workspaceLabelMap?.get(wsId) ?? wsId) : undefined,
      running: isManagedSessionRunning(session.phase),
      ...(contentMatch?.snippet
        ? {
            snippet: contentMatch.snippet,
            ...(contentMatch.matchStart !== undefined
              ? { matchStart: contentMatch.matchStart }
              : {}),
            ...(contentMatch.matchEnd !== undefined
              ? { matchEnd: contentMatch.matchEnd }
              : {}),
            ...(contentMatch.role !== undefined
              ? { matchRole: contentMatch.role }
              : {}),
          }
        : {}),
    };
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const match = new RegExp(escapeRegExp(query), 'i').exec(text);
  if (!match) return text;
  const start = match.index;
  const end = start + match[0].length;
  return (
    <>
      {text.slice(0, start)}
      <mark className="bg-transparent font-semibold text-foreground">
        {text.slice(start, end)}
      </mark>
      {text.slice(end)}
    </>
  );
}

function HighlightSnippet({
  snippet,
  matchStart,
  matchEnd,
  query,
}: {
  snippet: string;
  matchStart?: number;
  matchEnd?: number;
  query: string;
}) {
  if (
    typeof matchStart === 'number' &&
    typeof matchEnd === 'number' &&
    matchStart >= 0 &&
    matchEnd > matchStart &&
    matchEnd <= snippet.length
  ) {
    return (
      <>
        {snippet.slice(0, matchStart)}
        <mark className="bg-transparent font-semibold text-foreground">
          {snippet.slice(matchStart, matchEnd)}
        </mark>
        {snippet.slice(matchEnd)}
      </>
    );
  }
  return <HighlightMatch text={snippet} query={query} />;
}

export function ManagedStandaloneSearchResults({
  listId,
  query,
  items,
  activeIndex,
  keyboardMode,
  loading,
  error,
  truncated = false,
  archiveState,
  onArchiveStateChange,
  onActiveIndexChange,
  onSelectItem,
  onRetry,
}: {
  listId: string;
  query: string;
  items: readonly ManagedStandaloneSearchItem[];
  activeIndex: number;
  keyboardMode: boolean;
  loading: boolean;
  error?: ManagedStandaloneSearchError;
  truncated?: boolean;
  archiveState?: 'unarchived' | 'archived';
  onArchiveStateChange?: (state: 'unarchived' | 'archived') => void;
  onActiveIndexChange: (index: number) => void;
  onSelectItem: (item: ManagedStandaloneSearchItem) => void;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const trimmed = query.trim();
  const normalizedQuery = trimmed.toLocaleLowerCase();
  const queryPattern = trimmed ? new RegExp(escapeRegExp(trimmed), 'i') : null;
  const errorDetails = error?.httpError
    ? [
        t('managed.errorDetails', {
          status: error.httpError.status,
          code: error.httpError.code,
          requestId: error.httpError.requestId ?? '',
        }),
        error.httpError.traceId
          ? `Trace ID: ${error.httpError.traceId}`
          : undefined,
      ]
        .filter(Boolean)
        .join(' · ')
    : undefined;

  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-2 pb-3 text-xs font-medium text-muted-foreground">
        <span className="truncate">
          {trimmed ? t('sidebar.searchResults') : t('sidebar.recentSessions')}
        </span>
        {archiveState && onArchiveStateChange ? (
          <div
            role="group"
            aria-label={t('managed.historyFilter')}
            className="ms-auto flex shrink-0 overflow-hidden rounded-md border border-border/60"
          >
            {(['unarchived', 'archived'] as const).map((state) => (
              <button
                key={state}
                type="button"
                aria-pressed={archiveState === state}
                onClick={() => onArchiveStateChange(state)}
                className={`px-2 py-1 text-xs font-normal focus-visible:outline-2 focus-visible:outline-ring ${
                  archiveState === state
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:bg-accent/60'
                }`}
              >
                {t(`managed.history.${state}`)}
              </button>
            ))}
          </div>
        ) : archiveState === 'archived' ? (
          <span className="ms-auto shrink-0 rounded-md border border-border/60 px-2 py-0.5 text-xs font-normal text-muted-foreground">
            {t('managed.history.archived')}
          </span>
        ) : null}
      </div>
      {Boolean(trimmed) && truncated && !loading && !error && (
        <div
          className="px-3 pb-2 text-xs text-muted-foreground"
          data-managed-search-truncated
        >
          {t('managed.searchTruncated')}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 px-3 pb-3 text-xs text-destructive"
        >
          <span className="min-w-0">
            <span className="block">
              {trimmed
                ? t('sidebar.searchPartialFailure')
                : t('managed.listLoadFailed')}
            </span>
            {errorDetails && (
              <span className="block break-words text-muted-foreground">
                {errorDetails}
              </span>
            )}
          </span>
          {onRetry && (
            <button
              type="button"
              disabled={loading}
              onClick={onRetry}
              className="shrink-0 rounded px-2 py-1 text-foreground hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            >
              {t('common.retry')}
            </button>
          )}
        </div>
      )}
      <div
        id={listId}
        role="listbox"
        tabIndex={-1}
        aria-label={t('sidebar.searchResults')}
        aria-busy={loading}
      >
        {items.map((item, index) => {
          const timestamp = item.session.updatedAt || item.session.createdAt;
          const relativeTime =
            Number.isFinite(timestamp) && timestamp > 0
              ? formatRelativeTime(new Date(timestamp).toISOString(), t)
              : '';
          const showMatchedId =
            Boolean(normalizedQuery) &&
            item.title !== item.session.sessionId &&
            !(queryPattern?.test(item.title) ?? false) &&
            item.session.sessionId
              .toLocaleLowerCase()
              .includes(normalizedQuery);
          return (
            <div
              id={`${listId}-${index}`}
              key={item.session.sessionId}
              role="option"
              aria-selected={index === activeIndex}
              data-managed-session-id={item.session.sessionId}
              className={`group flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 ${
                index === activeIndex
                  ? 'bg-accent'
                  : keyboardMode
                    ? ''
                    : 'hover:bg-accent/60'
              }`}
              onPointerMove={(event) => {
                if (event.pointerType === 'mouse') onActiveIndexChange(index);
              }}
              onClick={() => onSelectItem(item)}
            >
              <CloudIcon
                className="size-[18px] shrink-0 text-muted-foreground"
                strokeWidth={1.5}
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-sm text-foreground">
                    <HighlightMatch text={item.title} query={trimmed} />
                  </span>
                  {item.running && (
                    <span
                      className={`${sidebarStyles.sessionStatusDot} ${sidebarStyles.sessionStatusDotRunning} shrink-0`}
                      data-web-shell-session-running
                      role="img"
                      aria-label={t('sidebar.running')}
                      title={t('sidebar.running')}
                    />
                  )}
                </div>
                {item.snippet ? (
                  <div
                    className="mt-1 truncate text-xs text-muted-foreground"
                    data-managed-search-snippet
                  >
                    <HighlightSnippet
                      snippet={item.snippet}
                      matchStart={item.matchStart}
                      matchEnd={item.matchEnd}
                      query={trimmed}
                    />
                  </div>
                ) : (
                  showMatchedId && (
                    <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                      <HighlightMatch
                        text={item.session.sessionId}
                        query={trimmed}
                      />
                    </div>
                  )
                )}
              </div>
              {item.workspaceLabel && (
                <span
                  title={item.workspaceLabel}
                  className="max-w-28 truncate text-xs text-muted-foreground"
                >
                  <HighlightMatch text={item.workspaceLabel} query={trimmed} />
                </span>
              )}
              {relativeTime && (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {relativeTime}
                </span>
              )}
              <CornerDownLeftIcon
                className={`hidden size-3.5 shrink-0 text-muted-foreground sm:block ${index === activeIndex ? '' : 'invisible'}`}
                aria-hidden="true"
              />
            </div>
          );
        })}
      </div>
      {!items.length && !error && (
        <div
          role="status"
          className="flex h-60 flex-col items-center justify-center gap-3 px-6 text-center"
        >
          <SearchIcon
            className="size-7 text-muted-foreground/60"
            strokeWidth={1.5}
            aria-hidden="true"
          />
          <p className="text-sm text-muted-foreground">
            {loading
              ? t('sidebar.searchLoading')
              : trimmed
                ? t('sidebar.searchEmpty')
                : archiveState === 'archived'
                  ? t('sidebar.archivedEmpty')
                  : t('sidebar.searchRecentEmpty')}
          </p>
        </div>
      )}
    </>
  );
}
