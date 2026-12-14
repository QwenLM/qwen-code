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
  const [cursor, setCursor] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState<{
    sessions: ManagedAgentSessionSummary[];
    nextCursor?: string;
    loading: boolean;
    error?: string;
  }>({ sessions: [], loading: true });

  useEffect(() => {
    const abort = new AbortController();
    setPage((current) => ({ ...current, loading: true, error: undefined }));
    void provider
      .listSessions({
        clientId,
        archiveState: 'archived',
        limit: 50,
        cursor,
        signal: abort.signal,
      })
      .then((result) => {
        if (abort.signal.aborted) return;
        setPage((current) => ({
          sessions: [
            ...new Map(
              [...current.sessions, ...result.sessions].map((session) => [
                session.sessionId,
                session,
              ]),
            ).values(),
          ],
          nextCursor: result.nextCursor,
          loading: false,
        }));
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setPage((current) => ({
            ...current,
            loading: false,
            error: error instanceof Error ? error.message : String(error),
          }));
      });
    return () => abort.abort();
  }, [provider, clientId, cursor, attempt]);

  const filteredSessions = useMemo(
    () =>
      filterManagedArchivedSessions(page.sessions, {
        searchQuery,
        workspaceFilter,
        workspaceNames,
      }),
    [page.sessions, searchQuery, workspaceFilter, workspaceNames],
  );
  const archivedWorkspaces = useMemo(
    () => collectManagedArchivedWorkspaceOptions(page.sessions, workspaceNames),
    [page.sessions, workspaceNames],
  );

  useEffect(
    () => onSessionsChange(page.sessions),
    [onSessionsChange, page.sessions],
  );
  // Hold the host callback in a ref: it is commonly an inline arrow whose
  // identity changes on every host render, and re-running on that identity
  // would emit a fresh status object forever (render → emit → render).
  const statusChange = useRef(onStatusChange);
  useEffect(() => {
    statusChange.current = onStatusChange;
  }, [onStatusChange]);
  const statusCount = page.sessions.length;
  const statusMatchedCount = filteredSessions.length;
  const statusLoading = page.loading;
  const statusError = Boolean(page.error);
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

  if (!filteredSessions.length && !page.loading && !page.error) {
    return null;
  }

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
      {page.loading && <p role="status">{t('managed.loading')}</p>}
      {page.error && (
        <ListErrorRetry
          error={page.error}
          retryLabel={t('managed.retry')}
          onRetry={() => setAttempt((value) => value + 1)}
        />
      )}
      {page.nextCursor && !page.error && (
        <ListLoadMore
          ghost
          label={t('managed.more')}
          ariaLabel={`${t('managed.more')} ${t('sidebar.archivedTitle')}`}
          loading={page.loading}
          onClick={() => setCursor(page.nextCursor)}
        />
      )}
    </div>
  );
}
