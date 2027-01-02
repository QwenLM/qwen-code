import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  SquarePenIcon,
} from 'lucide-react';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonSessionArchiveState,
  type DaemonSessionListPageOptions,
  type DaemonSessionSummary,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useStreamingState,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  getSessionCatalogStore,
  markSessionCatalogArchived,
  markStandaloneSessionCatalogDeleted,
  rememberSessionDisplayNames,
  unmarkSessionCatalogArchived,
} from '../../session-catalog/session-catalog-store';
import {
  getDaemonErrorCode,
  isSessionWriterBlockedCode,
} from '../../daemon/session/session-context';
import { useI18n } from '../../i18n';
import { isAbortError } from '../../utils/errorDetail';
import { DialogShell } from '../dialogs/DialogShell';
import { SessionRenameDialog } from '../dialogs/SessionRenameDialog';
import {
  invalidateSessionTitleHistoryCache,
  isSessionTitleHistorySupported,
} from './sessionTitleHistory';
import { isSessionTitleSuggestionSupported } from './sessionTitleSuggestion';
import { Button } from '../ui/button';
import {
  compareArchivedSessions,
  matchesArchivedSearch,
  type ArchivedSessionSort,
} from './archived-session-sort';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import { SessionList } from './SessionList';
import { WorkingSessionsFold } from './WorkingSessionsFold';
import { partitionWorkingEntries } from './working-fold';
import sidebarStyles from './WebShellSidebar.module.css';
import workspaceStyles from './WorkspaceSection.module.css';

function isStandaloneSessionListed(
  session: Pick<DaemonStandaloneSessionSummary, 'sessionId'>,
  catalogStore: ReturnType<typeof getSessionCatalogStore>,
  archiveState: DaemonSessionArchiveState,
): boolean {
  return (
    !catalogStore.isSessionDeleted(session.sessionId) &&
    (archiveState !== 'active' ||
      !catalogStore.isSessionArchived(session.sessionId))
  );
}

interface StandaloneRecentsProps {
  sortBy?: DaemonSessionListPageOptions['sortBy'];
  clientSort?: ArchivedSessionSort;
  archiveState: DaemonSessionArchiveState;
  currentSessionId?: string;
  currentSessionReady?: boolean;
  refreshKey?: number;
  searchQuery?: string;
  hideWhenSearchEmpty?: boolean;
  groupCountLabel?: (count: number, hasMore: boolean) => string;
  groupLabel?: string | false;
  showCount?: boolean;
  hideHeaderNewSessionAction?: boolean;
  onNewSession?: () => void;
  newSessionDisabled?: boolean;
  renderSession: (
    session: DaemonStandaloneSessionSummary,
    options: {
      busy: boolean;
      actionsBusy: boolean;
      isArchived: boolean;
      onOpen: () => void;
      onRename: () => void;
      onExport: () => void;
      onArchive?: () => void;
      onUnarchive?: () => void;
      onDelete: () => void;
    },
  ) => ReactNode;
  hideSessionGroup?: boolean;
  renderRecent?: (adapter?: StandaloneAdapter) => ReactNode;
  onSessionIdsChange?: (sessionIds: ReadonlySet<string>) => void;
  /** Reports all loaded standalone summaries (including child sessions) after
   * each completed load or local removal, and `null` when unsupported or
   * unmounted, so the Event Inbox badge can count standalone blockers even when
   * `RecentSessions` is not mounted. */
  onSessionsChange?: (sessions: readonly DaemonSessionSummary[] | null) => void;
  onLoadSession: (
    sessionId: string,
    displayName?: string,
  ) => Promise<void> | void;
  onRenameSession?: (sessionId: string, displayName: string) => void;
  onMutated?: () => void;
  onStatusChange?: (status: {
    count: number;
    matchedCount?: number;
    hasMore?: boolean;
    loading: boolean;
    error: boolean;
  }) => void;
  onError: (error: unknown, fallback: string) => void;
  onNotice: (message: string) => void;
  /** Fold autonomously running sessions without attention needs into a collapsible Working section. */
  foldWorking?: boolean;
  isSessionUnread?: (session: DaemonSessionSummary) => boolean;
}

type StandaloneAdapter = (
  session: DaemonSessionSummary,
) => Parameters<StandaloneRecentsProps['renderSession']>[1];

const PAGE_SIZE = 50;
function sessionLabel(session: DaemonSessionSummary): string {
  return session.displayName?.trim() || session.sessionId.slice(0, 8);
}

function withoutChildren(
  sessions: readonly DaemonStandaloneSessionSummary[],
): DaemonStandaloneSessionSummary[] {
  return sessions.filter((session) => !session.parentSessionId);
}

function appendUnique(
  current: readonly DaemonStandaloneSessionSummary[],
  incoming: readonly DaemonStandaloneSessionSummary[],
): DaemonStandaloneSessionSummary[] {
  const known = new Set(current.map((session) => session.sessionId));
  return [
    ...current,
    ...incoming.filter((session) => !known.has(session.sessionId)),
  ];
}

function downloadExport(result: {
  content: string;
  filename: string;
  mimeType: string;
}): void {
  const url = URL.createObjectURL(
    new Blob([result.content], { type: result.mimeType || 'text/html' }),
  );
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = result.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function StandaloneRecents({
  sortBy,
  clientSort,
  archiveState,
  currentSessionId,
  currentSessionReady = false,
  refreshKey,
  searchQuery = '',
  hideWhenSearchEmpty = false,
  groupCountLabel,
  groupLabel,
  showCount = false,
  hideHeaderNewSessionAction = false,
  onNewSession,
  newSessionDisabled = false,
  renderSession,
  hideSessionGroup = false,
  renderRecent,
  onLoadSession,
  onRenameSession,
  onMutated,
  onSessionIdsChange,
  onSessionsChange,
  onStatusChange,
  onError,
  onNotice,
  foldWorking = false,
  isSessionUnread,
}: StandaloneRecentsProps) {
  const workspace = useWorkspace();
  const connection = useConnection();
  const streamingState = useStreamingState();
  const previousStreamingStateRef = useRef(streamingState);
  const loadGenerationRef = useRef(0);
  const loadedRef = useRef(false);
  const previousRefreshKeyRef = useRef(refreshKey);
  const busySessionIdRef = useRef<string | undefined>(undefined);
  const openGenerationRef = useRef(0);
  const openingSessionIdRef = useRef<string | undefined>(undefined);
  const { t } = useI18n();
  const [sessions, setSessions] = useState<DaemonStandaloneSessionSummary[]>(
    [],
  );
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const rawSessionsRef = useRef<DaemonStandaloneSessionSummary[]>([]);
  const [familyChildrenByParentId, setFamilyChildrenByParentId] = useState<
    ReadonlyMap<string, readonly DaemonSessionSummary[]>
  >(() => new Map());
  const syncRawFamilyChildren = useCallback(
    (rawSessions: readonly DaemonStandaloneSessionSummary[]) => {
      const byId = new Map<string, DaemonStandaloneSessionSummary>();
      for (const session of rawSessions) byId.set(session.sessionId, session);
      const next = new Map<string, DaemonSessionSummary[]>();
      for (const session of rawSessions) {
        let parentId = session.parentSessionId;
        if (!parentId) continue;
        const seen = new Set<string>([session.sessionId]);
        let cursor = session;
        while (parentId) {
          if (seen.has(parentId)) break;
          const parent = byId.get(parentId);
          if (!parent) break;
          seen.add(parentId);
          const list = next.get(parentId) ?? [];
          list.push(session);
          next.set(parentId, list);
          cursor = parent;
          parentId = cursor.parentSessionId;
        }
      }
      setFamilyChildrenByParentId(next);
    },
    [],
  );
  const onSessionsChangeRef = useRef(onSessionsChange);
  onSessionsChangeRef.current = onSessionsChange;
  const lastListedRef = useRef<DaemonStandaloneSessionSummary[] | null>(null);
  const reportListed = useCallback(() => {
    const store = getSessionCatalogStore(workspace.client);
    const listed = rawSessionsRef.current.filter((session) =>
      isStandaloneSessionListed(session, store, archiveState),
    );
    const previous = lastListedRef.current;
    if (
      previous?.length === listed.length &&
      listed.every((row, i) => row === previous[i])
    )
      return;
    lastListedRef.current = listed;
    syncRawFamilyChildren(listed);
    onSessionsChangeRef.current?.(listed);
  }, [archiveState, syncRawFamilyChildren, workspace.client]);
  const [cursor, setCursor] = useState<string>();
  const expansionId = `standalone:${archiveState}`;
  const [expanded, setExpanded] = useState(() =>
    readWorkspaceExpanded(expansionId),
  );
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const [visibleCount, setVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [loadedSort, setLoadedSort] = useState(sortBy);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<{ cursor?: string }>();
  const [busySessionId, setBusySessionId] = useState<string>();
  const [sessionError, setSessionError] = useState<{
    sessionId: string;
    kind: 'open' | 'action';
    messageKey: 'session.writerBlocked' | 'session.loadFailed';
    retry: () => void;
  }>();
  const [renameCandidate, setRenameCandidate] =
    useState<DaemonSessionSummary>();
  const [renameValue, setRenameValue] = useState('');
  const [deleteCandidate, setDeleteCandidate] =
    useState<DaemonSessionSummary>();
  const supported =
    workspace.capabilities?.features?.includes(
      STANDALONE_SESSIONS_CAPABILITY,
    ) === true;

  const reconcilePageSessions = useCallback(
    (
      pageSessions: readonly DaemonStandaloneSessionSummary[],
      archiveRevisionAtStart: number,
    ) => {
      const catalogStore = getSessionCatalogStore(workspace.client);
      if (archiveState === 'active') {
        catalogStore.reconcileActiveSessions(
          pageSessions,
          archiveRevisionAtStart,
        );
      }
      return pageSessions.filter((session) =>
        isStandaloneSessionListed(session, catalogStore, archiveState),
      );
    },
    [archiveState, workspace.client],
  );

  const load = useCallback(
    async (preservePages = false) => {
      if (!supported) return;
      const generation = loadGenerationRef.current + 1;
      loadGenerationRef.current = generation;
      const catalogStore = getSessionCatalogStore(workspace.client);
      const archiveRevisionAtStart = catalogStore.getArchiveMarkRevision();
      setLoadingMore(false);
      setLoading(true);
      // A discarded page must not leave its cursor behind: it is bound to the
      // sort that produced it, and the daemon rejects it under another sort.
      if (!preservePages) setCursor(undefined);
      try {
        const targetCount = preservePages
          ? sessionsRef.current.filter((session) =>
              isStandaloneSessionListed(session, catalogStore, archiveState),
            ).length
          : 0;
        let page = await workspace.client.listStandaloneSessionsPage({
          archiveState,
          ...(sortBy !== undefined ? { sortBy } : {}),
          pageSize: PAGE_SIZE,
        });
        if (loadGenerationRef.current !== generation) return;
        const acceptPage = (sessions: DaemonStandaloneSessionSummary[]) =>
          reconcilePageSessions(sessions, archiveRevisionAtStart);
        const firstPage = acceptPage(page.sessions);
        let loaded = withoutChildren(firstPage);
        let rawLoaded = appendUnique([], firstPage);
        while (page.nextCursor && loaded.length < targetCount) {
          page = await workspace.client.listStandaloneSessionsPage({
            archiveState,
            ...(sortBy !== undefined ? { sortBy } : {}),
            cursor: page.nextCursor,
            pageSize: PAGE_SIZE,
          });
          if (loadGenerationRef.current !== generation) return;
          const accepted = acceptPage(page.sessions);
          loaded = appendUnique(loaded, withoutChildren(accepted));
          rawLoaded = appendUnique(rawLoaded, accepted);
        }
        loadedRef.current = true;
        setLoadedSort(sortBy);
        rememberSessionDisplayNames(workspace.client, loaded);
        rawSessionsRef.current = rawLoaded;
        reportListed();
        setSessions(loaded);
        setCursor(page.nextCursor);
        setLoadError(undefined);
      } catch (error) {
        if (loadGenerationRef.current !== generation) return;
        console.warn('[web-shell] standalone session list failed:', error);
        setLoadError({});
      } finally {
        if (loadGenerationRef.current === generation) setLoading(false);
      }
    },
    [
      archiveState,
      reconcilePageSessions,
      sortBy,
      supported,
      reportListed,
      workspace.client,
    ],
  );

  useEffect(() => {
    const store = getSessionCatalogStore(workspace.client);
    return store.subscribeCatalog(() =>
      setCatalogVersion((version) => version + 1),
    );
  }, [workspace.client]);

  useEffect(() => {
    if (!supported || !loadedRef.current) return;
    const catalogStore = getSessionCatalogStore(workspace.client);
    const isNotDeleted = (session: DaemonStandaloneSessionSummary) =>
      !catalogStore.isSessionDeleted(session.sessionId);
    const current = sessionsRef.current;
    const filtered = current.filter(isNotDeleted);
    if (filtered.length !== current.length) {
      setSessions(filtered);
    }
    rawSessionsRef.current = rawSessionsRef.current.filter(isNotDeleted);
    reportListed();
  }, [catalogVersion, reportListed, supported, workspace.client]);

  useEffect(() => {
    setSessionError((current) =>
      current?.kind === 'open' ? undefined : current,
    );
    if (openingSessionIdRef.current !== currentSessionId)
      ++openGenerationRef.current;
  }, [currentSessionId]);

  useEffect(() => {
    if (currentSessionReady) {
      setSessionError((current) =>
        current?.kind === 'open' && current.sessionId === currentSessionId
          ? undefined
          : current,
      );
    }
  }, [currentSessionId, currentSessionReady]);

  const previousSortRef = useRef(sortBy);
  useEffect(() => {
    const refreshRequested = previousRefreshKeyRef.current !== refreshKey;
    previousRefreshKeyRef.current = refreshKey;
    const sortChanged = previousSortRef.current !== sortBy;
    previousSortRef.current = sortBy;
    if (sortChanged) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    if (!loadedRef.current || refreshRequested || sortChanged)
      void load(!sortChanged);
  }, [load, refreshKey, sortBy]);

  useEffect(() => {
    const previous = previousStreamingStateRef.current;
    previousStreamingStateRef.current = streamingState;
    if (
      archiveState === 'active' &&
      connection.sessionContext?.kind === 'standalone' &&
      previous !== 'idle' &&
      streamingState === 'idle'
    ) {
      void load(true);
    }
  }, [archiveState, connection.sessionContext?.kind, load, streamingState]);

  const query = searchQuery.trim().toLowerCase();
  const listedSessions = useMemo(() => {
    void catalogVersion;
    const catalogStore = getSessionCatalogStore(workspace.client);
    return sessions.filter((session) =>
      isStandaloneSessionListed(session, catalogStore, archiveState),
    );
  }, [archiveState, catalogVersion, sessions, workspace.client]);
  const visibleSessions = useMemo(() => {
    const filtered = query
      ? listedSessions.filter((session) =>
          archiveState === 'archived'
            ? matchesArchivedSearch(session, query)
            : sessionLabel(session).toLowerCase().includes(query) ||
              session.sessionId.toLowerCase().includes(query),
        )
      : listedSessions;
    if (
      archiveState === 'archived' &&
      (clientSort === 'createdAt' || clientSort === 'alphabetical') &&
      sortBy !== clientSort
    ) {
      return [...filtered].sort((a, b) =>
        compareArchivedSessions(a, b, clientSort),
      );
    }
    return filtered;
  }, [archiveState, clientSort, listedSessions, query, sortBy]);

  const hasMore = Boolean(cursor);
  useEffect(() => {
    onStatusChange?.({
      count: listedSessions.length,
      matchedCount: visibleSessions.length,
      hasMore,
      loading,
      error: !!loadError,
    });
  }, [
    hasMore,
    listedSessions.length,
    loadError,
    loading,
    onStatusChange,
    visibleSessions.length,
  ]);

  useEffect(() => {
    if (!expanded) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [expanded]);

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore || loading) return;
    const generation = loadGenerationRef.current;
    const catalogStore = getSessionCatalogStore(workspace.client);
    const archiveRevisionAtStart = catalogStore.getArchiveMarkRevision();
    setLoadingMore(true);
    try {
      const page = await workspace.client.listStandaloneSessionsPage({
        archiveState,
        ...(sortBy !== undefined ? { sortBy } : {}),
        cursor,
        pageSize: PAGE_SIZE,
      });
      if (loadGenerationRef.current !== generation) return;
      const pageSessions = reconcilePageSessions(
        page.sessions,
        archiveRevisionAtStart,
      );
      const appended = withoutChildren(pageSessions);
      rememberSessionDisplayNames(workspace.client, appended);
      rawSessionsRef.current = appendUnique(
        rawSessionsRef.current,
        pageSessions,
      );
      reportListed();
      setSessions((current) => appendUnique(current, appended));
      // A fetched page must stay visible in full: reveal the already-loaded
      // catalog plus the appended page, rather than adding the page length to
      // a count that may still trail the catalog (e.g. the five-row preview).
      // Skip the reveal if the group collapsed while the page was in flight —
      // the collapse reset already returned it to the preview, and writing a
      // reveal here would re-expand it on the next open. The data is kept.
      if (expandedRef.current) {
        const listedCurrent = sessionsRef.current.filter((session) =>
          isStandaloneSessionListed(session, catalogStore, archiveState),
        ).length;
        setVisibleCount(
          (count) => Math.max(count, listedCurrent) + appended.length,
        );
      }
      setCursor(page.nextCursor);
      setLoadError(undefined);
    } catch (error) {
      if (loadGenerationRef.current === generation) {
        console.warn('[web-shell] standalone session page failed:', error);
        setLoadError({ cursor });
      }
    } finally {
      if (loadGenerationRef.current === generation) setLoadingMore(false);
    }
  }, [
    archiveState,
    reconcilePageSessions,
    sortBy,
    cursor,
    loading,
    loadingMore,
    reportListed,
    workspace.client,
  ]);

  const canShowInlineError = useCallback(
    (sessionId: string) =>
      !hideSessionGroup &&
      sessionsRef.current.some((entry) => entry.sessionId === sessionId) &&
      isStandaloneSessionListed(
        { sessionId },
        getSessionCatalogStore(workspace.client),
        archiveState,
      ),
    [archiveState, hideSessionGroup, workspace.client],
  );

  const run = useCallback(
    async (
      sessionId: string,
      action: () => Promise<void>,
    ): Promise<boolean> => {
      if (busySessionIdRef.current) return false;
      busySessionIdRef.current = sessionId;
      setBusySessionId(sessionId);
      setSessionError(undefined);
      try {
        await action();
        return true;
      } catch (error) {
        if (isSessionWriterBlockedCode(getDaemonErrorCode(error))) {
          console.warn(
            '[web-shell] standalone session action blocked by writer fence:',
            error,
          );
          setRenameCandidate((current) =>
            current?.sessionId === sessionId ? undefined : current,
          );
          setDeleteCandidate((current) =>
            current?.sessionId === sessionId ? undefined : current,
          );
          if (canShowInlineError(sessionId)) {
            setSessionError({
              sessionId,
              kind: 'action',
              messageKey: 'session.writerBlocked',
              retry: () => {
                void run(sessionId, action);
              },
            });
          } else {
            onError(error, t('session.writerBlocked'));
          }
        } else {
          onError(error, t('sidebar.standaloneActionFailed'));
        }
        return false;
      } finally {
        busySessionIdRef.current = undefined;
        setBusySessionId(undefined);
      }
    },
    [canShowInlineError, onError, t],
  );

  const removeMutated = useCallback(
    (sessionId: string) => {
      rawSessionsRef.current = rawSessionsRef.current.filter(
        (entry) => entry.sessionId !== sessionId,
      );
      setSessions((current) =>
        current.filter((entry) => entry.sessionId !== sessionId),
      );
      reportListed();
      onMutated?.();
    },
    [onMutated, reportListed],
  );

  const reportMissing = useCallback(
    (sessionId: string, message: string) => {
      markStandaloneSessionCatalogDeleted(workspace.client, [sessionId]);
      removeMutated(sessionId);
      onError(new Error(message), message);
    },
    [onError, removeMutated, workspace.client],
  );

  const archiveSession = useCallback(
    async (session: DaemonSessionSummary) => {
      await run(session.sessionId, async () => {
        const result = await workspace.client.archiveStandaloneSessions([
          session.sessionId,
        ]);
        if (result.notFound?.includes(session.sessionId)) {
          reportMissing(session.sessionId, t('sidebar.archiveFailed'));
          return;
        }
        if (
          result.archived.includes(session.sessionId) ||
          result.alreadyArchived.includes(session.sessionId)
        ) {
          markSessionCatalogArchived(workspace.client, [session.sessionId]);
          removeMutated(session.sessionId);
          return;
        }
        const failure = result.errors.find(
          (entry) => entry.sessionId === session.sessionId,
        );
        throw Object.assign(
          new Error(failure?.message ?? t('sidebar.standaloneActionFailed')),
          { body: failure },
        );
      });
    },
    [removeMutated, reportMissing, run, t, workspace.client],
  );

  const unarchiveSession = useCallback(
    async (session: DaemonSessionSummary) => {
      await run(session.sessionId, async () => {
        const result = await workspace.client.unarchiveStandaloneSessions([
          session.sessionId,
        ]);
        if (result.notFound?.includes(session.sessionId)) {
          reportMissing(session.sessionId, t('sidebar.unarchiveFailed'));
          return;
        }
        if (
          result.unarchived.includes(session.sessionId) ||
          result.alreadyActive.includes(session.sessionId)
        ) {
          unmarkSessionCatalogArchived(workspace.client, [session.sessionId]);
          removeMutated(session.sessionId);
          return;
        }
        const failure = result.errors.find(
          (entry) => entry.sessionId === session.sessionId,
        );
        throw Object.assign(
          new Error(failure?.message ?? t('sidebar.standaloneActionFailed')),
          { body: failure },
        );
      });
    },
    [removeMutated, reportMissing, run, t, workspace.client],
  );

  const deleteSession = useCallback(
    async (session: DaemonSessionSummary): Promise<boolean> => {
      const succeeded = await run(session.sessionId, async () => {
        const result = await workspace.client.deleteStandaloneSessions([
          session.sessionId,
        ]);
        if (
          !result.removed.includes(session.sessionId) &&
          !result.notFound.includes(session.sessionId)
        ) {
          const failure = result.errors.find(
            (entry) => entry.sessionId === session.sessionId,
          );
          throw Object.assign(
            new Error(failure?.message ?? t('sidebar.standaloneActionFailed')),
            { body: failure },
          );
        }
        if (result.fileCleanupPending.includes(session.sessionId)) {
          onNotice(t('sidebar.standaloneCleanupPending'));
        }
        markStandaloneSessionCatalogDeleted(workspace.client, [
          session.sessionId,
        ]);
        removeMutated(session.sessionId);
      });
      return succeeded;
    },
    [onNotice, removeMutated, run, t, workspace.client],
  );

  const openSession = useCallback(
    async (session: DaemonSessionSummary) => {
      const { sessionId } = session;
      const generation = ++openGenerationRef.current;
      openingSessionIdRef.current = sessionId;
      setSessionError(undefined);
      try {
        await onLoadSession(
          sessionId,
          sessionsRef.current.find((session) => session.sessionId === sessionId)
            ?.displayName ?? session.displayName,
        );
      } catch (error) {
        if (generation !== openGenerationRef.current) return;
        if (isAbortError(error)) return;
        if (isSessionWriterBlockedCode(getDaemonErrorCode(error))) return;
        console.warn('[web-shell] standalone session load failed:', error);
        if (canShowInlineError(sessionId)) {
          setSessionError({
            sessionId,
            kind: 'open',
            messageKey: 'session.loadFailed',
            retry: () => {
              void openSession(session);
            },
          });
        } else {
          onError(error, t('session.loadFailed'));
        }
      }
    },
    [canShowInlineError, onError, onLoadSession, t],
  );

  const lastEmittedSessionIdsRef = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (!onSessionIdsChange) return;
    const next: ReadonlySet<string> = supported
      ? new Set(listedSessions.map((entry) => entry.sessionId))
      : new Set();
    const prev = lastEmittedSessionIdsRef.current;
    if (
      prev &&
      prev.size === next.size &&
      Array.from(next).every((id) => prev.has(id))
    )
      return;
    lastEmittedSessionIdsRef.current = next;
    onSessionIdsChange(next);
  }, [listedSessions, onSessionIdsChange, supported]);

  useEffect(() => {
    if (!supported) {
      rawSessionsRef.current = [];
      lastListedRef.current = null;
      onSessionsChangeRef.current?.(null);
    }
  }, [supported]);

  useEffect(
    () => () => {
      rawSessionsRef.current = [];
      lastListedRef.current = null;
      onSessionsChangeRef.current?.(null);
    },
    [],
  );

  useEffect(() => {
    if (!onSessionIdsChange) return;
    return () => {
      lastEmittedSessionIdsRef.current = null;
      onSessionIdsChange(new Set());
    };
  }, [onSessionIdsChange]);

  const partitionedSessions = useMemo(
    () =>
      partitionWorkingEntries(visibleSessions, (session) => session, {
        enabled: archiveState === 'active' && foldWorking,
        getExtraFamilyMembers: (session) =>
          familyChildrenByParentId.get(session.sessionId),
        isCurrentSession: (session) =>
          currentSessionId !== undefined &&
          session.sessionId === currentSessionId,
        isSessionUnread,
        isEditingSession: (session) =>
          renameCandidate?.sessionId === session.sessionId,
      }),
    [
      archiveState,
      currentSessionId,
      familyChildrenByParentId,
      foldWorking,
      isSessionUnread,
      renameCandidate?.sessionId,
      visibleSessions,
    ],
  );

  if (!supported) return renderRecent?.(undefined) ?? null;
  const groupSessionError =
    sessionError &&
    listedSessions.some((entry) => entry.sessionId === sessionError.sessionId)
      ? sessionError
      : undefined;
  const hideGroup =
    !loadError &&
    !groupSessionError &&
    !loading &&
    !hasMore &&
    (listedSessions.length === 0 ||
      (hideWhenSearchEmpty && Boolean(query) && visibleSessions.length === 0));
  const activeSessions = partitionedSessions.active;
  const workingSessions = partitionedSessions.working;
  const sessionsLimited =
    archiveState === 'active' && !query && activeSessions.length > visibleCount;
  const displayedSessions = sessionsLimited
    ? activeSessions.slice(0, visibleCount)
    : activeSessions;

  const adapter: StandaloneAdapter = (session) => ({
    busy: busySessionId === session.sessionId,
    actionsBusy: busySessionId !== undefined,
    isArchived: archiveState === 'archived',
    onOpen: () => void openSession(session),
    onRename: () => {
      setRenameCandidate(session);
      setRenameValue(sessionLabel(session));
    },
    onExport: () => {
      void run(session.sessionId, async () => {
        downloadExport(
          await workspace.client.exportStandaloneSession(session.sessionId, {
            format: 'html',
          }),
        );
      });
    },
    onArchive:
      archiveState === 'active'
        ? () => void archiveSession(session)
        : undefined,
    onUnarchive:
      archiveState === 'archived'
        ? () => void unarchiveSession(session)
        : undefined,
    onDelete: () => setDeleteCandidate(session),
  });
  const renderRows = () =>
    displayedSessions.map((session) =>
      renderSession(session, adapter(session)),
    );

  function renderGroup() {
    if (hideGroup) return null;
    const customLabel =
      typeof groupLabel === 'string' ? groupLabel.trim() : undefined;
    const resolvedGroupLabel =
      groupLabel === undefined
        ? t('sidebar.noWorkspaceSessions')
        : customLabel || '';
    const showActiveHeader =
      archiveState !== 'active' || (groupLabel !== false && customLabel !== '');
    const isSimpleLabelHeader =
      archiveState === 'active' && Boolean(customLabel);
    const showSessionsBody =
      expanded || isSimpleLabelHeader || !showActiveHeader || Boolean(query);
    return (
      <section
        className={
          archiveState === 'active'
            ? workspaceStyles.section
            : `${workspaceStyles.section} mb-3`
        }
        aria-label={
          archiveState === 'active'
            ? resolvedGroupLabel || t('sidebar.noWorkspaceSessions')
            : `${t('sidebar.archivedTitle')}: ${resolvedGroupLabel || t('sidebar.noWorkspaceSessions')}`
        }
        data-testid={`standalone-${archiveState}-group`}
      >
        {showActiveHeader && (
          <div
            className={
              archiveState === 'active'
                ? sidebarStyles.projectsHeader
                : `${workspaceStyles.headerRow} group`
            }
            data-has-actions={
              archiveState === 'active' &&
              onNewSession &&
              !hideHeaderNewSessionAction
                ? 'true'
                : undefined
            }
          >
            {isSimpleLabelHeader ? (
              <span
                className={`${sidebarStyles.projectsHeaderToggle} ${sidebarStyles.projectsHeaderStatic}`}
              >
                <span>{resolvedGroupLabel}</span>
              </span>
            ) : (
              <button
                type="button"
                className={
                  archiveState === 'active'
                    ? sidebarStyles.projectsHeaderToggle
                    : workspaceStyles.header
                }
                aria-expanded={expanded}
                disabled={Boolean(query)}
                onClick={(event) => {
                  const nextExpanded = !expanded;
                  writeWorkspaceExpanded(expansionId, nextExpanded);
                  setExpanded(nextExpanded);
                  if (event.detail > 0) event.currentTarget.blur();
                }}
              >
                {archiveState === 'active' ? (
                  <>
                    <span>{resolvedGroupLabel}</span>
                    {expanded ? (
                      <ChevronDownIcon size={14} aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon
                        size={14}
                        className="rtl:-scale-x-100"
                        aria-hidden="true"
                      />
                    )}
                  </>
                ) : (
                  <>
                    <CircleDashedIcon
                      className={workspaceStyles.folderIcon}
                      size={14}
                      strokeWidth={1.4}
                      aria-hidden="true"
                    />
                    <span className={workspaceStyles.headerContent}>
                      <span className={workspaceStyles.name}>
                        {resolvedGroupLabel}
                      </span>
                    </span>
                  </>
                )}
              </button>
            )}
            {archiveState === 'active' &&
              showCount &&
              !loading &&
              visibleSessions.length > 0 && (
                <span className="ml-auto shrink-0 pr-1 text-xs tabular-nums text-muted-foreground">
                  {cursor
                    ? `${visibleSessions.length}+`
                    : String(visibleSessions.length)}
                </span>
              )}
            {archiveState === 'archived' && groupCountLabel && (
              <span className="ml-auto shrink-0 pr-1 text-xs tabular-nums text-muted-foreground">
                {groupCountLabel(visibleSessions.length, Boolean(cursor))}
              </span>
            )}
            {archiveState === 'active' &&
              onNewSession &&
              !hideHeaderNewSessionAction && (
                <div className={sidebarStyles.projectsHeaderActions}>
                  <button
                    className={sidebarStyles.workspaceHeaderAction}
                    type="button"
                    title={t('sidebar.newTask')}
                    aria-label={t('sidebar.newTask')}
                    disabled={newSessionDisabled}
                    onClick={onNewSession}
                  >
                    <SquarePenIcon size={16} strokeWidth={1.2} />
                  </button>
                </div>
              )}
          </div>
        )}
        {groupSessionError && (
          <div role="alert" className="px-2 py-1 text-xs text-muted-foreground">
            <span>
              {groupSessionError.sessionId.slice(0, 8)}:{' '}
              {t(groupSessionError.messageKey)}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={!!busySessionId}
              onClick={groupSessionError.retry}
            >
              {t('common.retry')}
            </Button>
          </div>
        )}
        {loadError && (
          <div role="alert" className="px-2 py-1 text-xs text-muted-foreground">
            {t('sidebar.standaloneLoadFailed')}
            <Button
              variant="ghost"
              size="sm"
              disabled={loading || loadingMore}
              onClick={() => {
                void (loadError.cursor ? loadMore() : load(true));
              }}
            >
              {t('common.retry')}
            </Button>
          </div>
        )}
        {showSessionsBody && (
          <SessionList
            scope={
              archiveState === 'active' && !query && loadedSort === sortBy
                ? sortBy
                : null
            }
            className={
              archiveState === 'active'
                ? sidebarStyles.pinnedSessionList
                : 'flex flex-col gap-1.5'
            }
          >
            {archiveState === 'archived'
              ? displayedSessions.length > 0 && (
                  <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {renderRows()}
                  </div>
                )
              : renderRows()}
            {!loading &&
              !loadError &&
              visibleSessions.length === 0 &&
              (archiveState === 'active' || !hasMore) && (
                <div className={workspaceStyles.empty}>
                  {archiveState === 'active'
                    ? t('sidebar.noSessions')
                    : t('sidebar.archivedEmpty')}
                </div>
              )}
            {sessionsLimited && (
              <button
                type="button"
                className={sidebarStyles.showAllSessions}
                onClick={() =>
                  setVisibleCount(
                    (count) => count + SIDEBAR_SESSION_EXPAND_STEP,
                  )
                }
              >
                {t('sidebar.showMoreSessions', {
                  count: Math.min(
                    SIDEBAR_SESSION_EXPAND_STEP,
                    activeSessions.length - visibleCount,
                  ),
                })}
              </button>
            )}
            {cursor && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="w-full"
                disabled={loading || loadingMore}
                onClick={() => void loadMore()}
              >
                {t('sidebar.showAllSessions')}
              </Button>
            )}
            {archiveState === 'active' && (
              <WorkingSessionsFold
                scopeId="standalone"
                count={partitionedSessions.workingRootCount}
                itemCount={workingSessions.length}
                forceExpanded={Boolean(query)}
                renderChildren={(limit) =>
                  workingSessions
                    .slice(0, limit)
                    .map((session) => renderSession(session, adapter(session)))
                }
              />
            )}
          </SessionList>
        )}
      </section>
    );
  }

  return (
    <>
      {!hideSessionGroup && renderGroup()}
      {renderRecent?.(adapter)}
      {renameCandidate && (
        <SessionRenameDialog
          value={renameValue}
          busy={busySessionId === renameCandidate.sessionId}
          onChange={setRenameValue}
          onClose={() => setRenameCandidate(undefined)}
          onSuggestTitle={
            isSessionTitleSuggestionSupported(workspace.capabilities)
              ? (signal) =>
                  workspace.client.suggestStandaloneSessionTitle(
                    renameCandidate.sessionId,
                    { signal },
                  )
              : undefined
          }
          onLoadTitleHistory={
            isSessionTitleHistorySupported(workspace.capabilities)
              ? (signal) =>
                  workspace.client.getStandaloneSessionTitleHistory(
                    renameCandidate.sessionId,
                    { signal },
                  )
              : undefined
          }
          titleHistoryCacheKey={`standalone:${renameCandidate.sessionId}:${renameCandidate.displayName ?? ''}`}
          onSubmit={(displayName) => {
            void run(renameCandidate.sessionId, async () => {
              await workspace.client.renameStandaloneSession(
                renameCandidate.sessionId,
                displayName,
              );
              invalidateSessionTitleHistoryCache(renameCandidate.sessionId);
              setSessions((current) =>
                current.map((session) =>
                  session.sessionId === renameCandidate.sessionId
                    ? { ...session, displayName }
                    : session,
                ),
              );
              onRenameSession?.(renameCandidate.sessionId, displayName);
              onMutated?.();
            }).then((succeeded) => {
              if (succeeded) setRenameCandidate(undefined);
            });
          }}
        />
      )}
      {deleteCandidate && (
        <DialogShell
          title={t('sidebar.delete')}
          size="sm"
          onClose={() => setDeleteCandidate(undefined)}
        >
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              {t('sidebar.standaloneDeleteConfirm')}
            </p>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => setDeleteCandidate(undefined)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  void deleteSession(deleteCandidate).then((succeeded) => {
                    if (succeeded) setDeleteCandidate(undefined);
                  });
                }}
              >
                {t('sidebar.delete')}
              </Button>
            </div>
          </div>
        </DialogShell>
      )}
    </>
  );
}
