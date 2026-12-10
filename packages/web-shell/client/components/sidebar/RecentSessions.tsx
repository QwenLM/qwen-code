import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronRightIcon, SquarePenIcon } from 'lucide-react';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import styles from './WebShellSidebar.module.css';

const LIMIT = 20;

export interface RecentSessionEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
}

export function sortRecentSessions(
  entries: RecentSessionEntry[],
  sortBy?: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt',
  allowedSources: readonly string[] = ['default', 'standalone'],
) {
  const unique = new Map<string, RecentSessionEntry>();
  for (const entry of entries) {
    const { session } = entry;
    if (
      session.parentSessionId ||
      session.isArchived ||
      session.isPinned ||
      session.sourceType === 'qwen-live' ||
      session.sourceId?.startsWith('realtime_voice:') ||
      !allowedSources.includes(session.sourceType ?? 'default')
    )
      continue;
    unique.set(JSON.stringify([entry.workspaceCwd, session.sessionId]), entry);
  }
  const activity = (session: DaemonSessionSummary) =>
    sortBy === 'lastUserPromptAt'
      ? Number.isFinite(Date.parse(session.lastUserPromptAt ?? ''))
        ? Date.parse(session.lastUserPromptAt!)
        : Number.MIN_SAFE_INTEGER
      : sortBy === 'recencyAt'
        ? Date.parse(session.recencyAt ?? session.createdAt ?? '') || 0
        : Math.max(
            Date.parse(session.updatedAt ?? '') || 0,
            Date.parse(session.createdAt ?? '') || 0,
          );
  return [...unique.values()]
    .sort(
      (a, b) =>
        activity(b.session) - activity(a.session) ||
        JSON.stringify([a.workspaceCwd, a.session.sessionId]).localeCompare(
          JSON.stringify([b.workspaceCwd, b.session.sessionId]),
        ),
    )
    .slice(0, LIMIT);
}

async function readRecentPage(
  load: (cursor?: string) => Promise<DaemonSessionListPage>,
  workspaceCwd?: string,
  sortBy?: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt',
  allowedSources: readonly string[] = ['default', 'standalone'],
): Promise<RecentSessionEntry[]> {
  let cursor: string | undefined;
  const entries: RecentSessionEntry[] = [];
  do {
    const page = await load(cursor);
    entries.push(
      ...page.sessions.map((session) => ({ session, workspaceCwd })),
    );
    cursor = page.nextCursor;
  } while (
    cursor &&
    sortRecentSessions(entries, sortBy, allowedSources).length < LIMIT
  );
  return sortRecentSessions(entries, sortBy, allowedSources);
}

interface RecentSessionsProps {
  sortBy?: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt';
  client: DaemonClient;
  workspaces: DaemonWorkspaceCapability[];
  includeStandalone: boolean;
  sourceMetadataEnabled: boolean;
  sessionSource?: 'default' | 'channel' | 'scheduled_task';
  organizationEnabled: boolean;
  currentSessionId?: string;
  refreshKey: number;
  refreshPaused?: boolean;
  onNewSession: () => void;
  newSessionDisabled: boolean;
  renderSession: (entry: RecentSessionEntry) => ReactNode;
  onVisibleRowsChange?: (keys: string) => void;
}

export function RecentSessions({
  sortBy,
  client,
  workspaces,
  includeStandalone,
  sourceMetadataEnabled,
  sessionSource,
  organizationEnabled,
  currentSessionId,
  refreshKey,
  refreshPaused = false,
  renderSession,
  onVisibleRowsChange,
  onNewSession,
  newSessionDisabled,
}: RecentSessionsProps) {
  // The section follows the active source switch, so a non-default source
  // never leaks default sessions into Recent (and standalone rows only
  // belong to the default source).
  const activeSource = sourceMetadataEnabled ? sessionSource : undefined;
  const allowedRecentSources = useMemo(
    () =>
      activeSource === undefined || activeSource === 'default'
        ? (['default', 'standalone'] as const)
        : ([activeSource] as const),
    [activeSource],
  );
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(() =>
    readWorkspaceExpanded('recent-sessions'),
  );
  const [visibleCount, setVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [entries, setEntries] = useState<RecentSessionEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const workspaceKey = JSON.stringify(
    workspaces.filter((ws) => ws.trusted).map((ws) => ws.cwd),
  );

  useEffect(() => {
    setEntries([]);
    setLoading(true);
    setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [
    client,
    workspaceKey,
    includeStandalone,
    sourceMetadataEnabled,
    sessionSource,
    organizationEnabled,
    sortBy,
  ]);

  useEffect(() => {
    if (!expanded) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [expanded]);

  useEffect(() => {
    if (!expanded || refreshPaused) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      const cwds: string[] = JSON.parse(workspaceKey);
      const requests = cwds.map((cwd) =>
        readRecentPage(
          (cursor) =>
            client.listWorkspaceSessionsPage(cwd, {
              archiveState: 'active',
              ...(sortBy !== undefined ? { sortBy } : {}),
              ...(organizationEnabled
                ? { view: 'organized' as const, group: 'all' }
                : {}),
              pageSize: 50,
              cursor,
              ...(activeSource
                ? { sourceType: activeSource }
                : sourceMetadataEnabled
                  ? { sourceType: 'default' as const }
                  : {}),
            }),
          cwd,
          sortBy,
          allowedRecentSources,
        ),
      );
      if (
        includeStandalone &&
        (activeSource === undefined || activeSource === 'default')
      )
        requests.push(
          readRecentPage(
            (cursor) =>
              client.listStandaloneSessionsPage({
                archiveState: 'active',
                ...(sortBy !== undefined ? { sortBy } : {}),
                pageSize: 50,
                cursor,
              }),
            undefined,
            sortBy,
            allowedRecentSources,
          ),
        );
      const results = await Promise.allSettled(requests);
      if (disposed) return;
      setEntries(
        sortRecentSessions(
          results.flatMap((result) =>
            result.status === 'fulfilled' ? result.value : [],
          ),
          sortBy,
          allowedRecentSources,
        ),
      );
      setFailed(results.some((result) => result.status === 'rejected'));
      setLoading(false);
      timer = setTimeout(() => {
        void load();
      }, 10_000);
    };
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [
    client,
    workspaceKey,
    includeStandalone,
    sourceMetadataEnabled,
    sessionSource,
    organizationEnabled,
    sortBy,
    expanded,
    refreshPaused,
    currentSessionId,
    refreshKey,
    retry,
    activeSource,
    allowedRecentSources,
  ]);

  const workspaceCwds = new Set(JSON.parse(workspaceKey) as string[]);
  const scopedEntries = entries.filter((entry) =>
    entry.workspaceCwd === undefined
      ? includeStandalone
      : workspaceCwds.has(entry.workspaceCwd),
  );
  // Count renderable rows, not raw entries: renderSession returns null for
  // entries this list does not draw (e.g. an optimistically pinned session),
  // and the expand label must promise only rows the click actually reveals.
  const renderableRows = expanded
    ? scopedEntries
        .map((entry) => ({
          key: JSON.stringify([entry.workspaceCwd, entry.session.sessionId]),
          node: renderSession(entry),
        }))
        .filter((row) => row.node !== null)
    : [];
  const rows = renderableRows.slice(0, visibleCount);
  const visibleKeys = JSON.stringify(rows.map((row) => row.key));
  useEffect(() => {
    onVisibleRowsChange?.(visibleKeys);
  }, [onVisibleRowsChange, visibleKeys]);
  useEffect(() => () => onVisibleRowsChange?.('[]'), [onVisibleRowsChange]);

  return (
    <section
      aria-label={t('sidebar.recentSessions')}
      data-testid="recent-sessions"
    >
      <div className={styles.projectsHeader}>
        <button
          className={styles.projectsHeaderToggle}
          type="button"
          aria-expanded={expanded}
          onClick={() =>
            setExpanded((value) => {
              writeWorkspaceExpanded('recent-sessions', !value);
              return !value;
            })
          }
        >
          <span>{t('sidebar.recentSessions')}</span>
          {expanded ? (
            <ChevronDownIcon size={14} />
          ) : (
            <ChevronRightIcon size={14} className="rtl:-scale-x-100" />
          )}
        </button>
        <div className={styles.projectsHeaderActions}>
          <button
            type="button"
            className={styles.workspaceHeaderAction}
            title={t('sidebar.newTask')}
            aria-label={t('sidebar.newTask')}
            disabled={newSessionDisabled}
            onClick={() => {
              setExpanded(true);
              writeWorkspaceExpanded('recent-sessions', true);
              onNewSession();
            }}
          >
            <SquarePenIcon size={16} strokeWidth={1.2} />
          </button>
        </div>
      </div>
      {expanded && (
        <div className={styles.pinnedSessionList}>
          {failed && (
            <button
              className={styles.retry}
              type="button"
              onClick={() => setRetry((value) => value + 1)}
            >
              {t('sidebar.loadFailed')}
            </button>
          )}
          {loading && (
            <div
              className="px-3 py-1 text-xs text-muted-foreground"
              role="status"
            >
              {t('common.loading')}
            </div>
          )}
          {!loading && !failed && entries.length === 0 && (
            <div className="px-3 py-1 text-xs text-muted-foreground">
              {t('sidebar.noSessions')}
            </div>
          )}
          {rows.map((row) => (
            <Fragment key={row.key}>{row.node}</Fragment>
          ))}
          {renderableRows.length > visibleCount && (
            <button
              type="button"
              className={styles.showAllSessions}
              onClick={() =>
                setVisibleCount((count) => count + SIDEBAR_SESSION_EXPAND_STEP)
              }
            >
              {t('sidebar.showMoreSessions', {
                count: Math.min(
                  SIDEBAR_SESSION_EXPAND_STEP,
                  renderableRows.length - visibleCount,
                ),
              })}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
