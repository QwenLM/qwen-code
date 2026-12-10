import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronRightIcon, SquarePenIcon } from 'lucide-react';
import type {
  DaemonClient,
  DaemonSessionCatalogError,
  DaemonSessionCatalogPage,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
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
const PAGE_SIZE = 50;
const LIVE_STATE_IDLE_POLL_INTERVAL_MS = 60_000;
const NO_LIVE_STATE_WORKSPACES: readonly string[] = [];
export const RECENT_POLL_INTERVAL_MS = 10_000;
export const RECENT_CATALOG_BATCH_MAX_WORKSPACES = 20;

export interface RecentSessionEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
}

export function sortRecentSessions(
  entries: RecentSessionEntry[],
  sortBy?: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt',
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
      (session.sourceType &&
        !['default', 'standalone'].includes(session.sourceType))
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
  isDisposed?: () => boolean,
): Promise<RecentSessionEntry[]> {
  let cursor: string | undefined;
  const entries: RecentSessionEntry[] = [];
  do {
    if (isDisposed?.()) return [];
    const page = await load(cursor);
    if (isDisposed?.()) return [];
    entries.push(
      ...page.sessions.map((session) => ({ session, workspaceCwd })),
    );
    const nextCursor = page.nextCursor;
    cursor = nextCursor && nextCursor !== cursor ? nextCursor : undefined;
  } while (cursor && sortRecentSessions(entries, sortBy).length < LIMIT);
  return sortRecentSessions(entries, sortBy);
}

function isBatchCatalogUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as {
    name?: unknown;
    status?: unknown;
    code?: unknown;
    body?: unknown;
  };
  if (
    record.name === 'DaemonCapabilityMissingError' ||
    record.name === 'DaemonUnsupportedCapabilityError'
  ) {
    return true;
  }
  if (record.status === 404 || record.status === 405 || record.status === 501) {
    return true;
  }
  const bodyCode =
    record.body && typeof record.body === 'object'
      ? (record.body as { code?: unknown }).code
      : undefined;
  return (record.code ?? bodyCode) === 'unsupported_capability';
}

function isBatchMemberTooLargeError(
  error: DaemonSessionCatalogError['error'] | undefined,
): boolean {
  return (
    error !== undefined &&
    (error.status === 413 || error.code === 'catalog_response_too_large')
  );
}

interface BatchWorkspaceState {
  cwd: string;
  cursor?: string;
  entries: RecentSessionEntry[];
  done: boolean;
  failed: boolean;
}

async function readBatchedWorkspacePages(
  client: DaemonClient,
  cwds: readonly string[],
  workspaceOptions: Omit<DaemonSessionListPageOptions, 'cursor' | 'liveOnly'>,
  sortBy: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt' | undefined,
  onBatchUnsupported: () => void,
  readSingleWorkspace: (cwd: string) => Promise<RecentSessionEntry[]>,
  isDisposed: () => boolean,
): Promise<{ entries: RecentSessionEntry[]; failed: boolean }> {
  const states: BatchWorkspaceState[] = cwds.map((cwd) => ({
    cwd,
    entries: [],
    done: false,
    failed: false,
  }));
  let batchUnsupported = false;

  while (!batchUnsupported && !isDisposed()) {
    const active = states.filter((state) => !state.done && !state.failed);
    if (active.length === 0) break;

    const chunks: BatchWorkspaceState[][] = [];
    for (
      let i = 0;
      i < active.length;
      i += RECENT_CATALOG_BATCH_MAX_WORKSPACES
    ) {
      chunks.push(active.slice(i, i + RECENT_CATALOG_BATCH_MAX_WORKSPACES));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        if (isDisposed()) return;
        let members: Array<
          DaemonSessionCatalogPage | DaemonSessionCatalogError
        >;
        try {
          const result = await client.listSessionsCatalog({
            workspaces: chunk.map((state) => ({
              workspace: state.cwd,
              ...(state.cursor ? { cursor: state.cursor } : {}),
            })),
            options: workspaceOptions,
          });
          if (isDisposed()) return;
          if (!result || !Array.isArray(result.workspaces)) {
            for (const state of chunk) {
              state.failed = true;
              state.done = true;
            }
            return;
          }
          members = result.workspaces;
        } catch (error) {
          if (isDisposed()) return;
          if (isBatchCatalogUnsupportedError(error)) {
            batchUnsupported = true;
            onBatchUnsupported();
            return;
          }
          for (const state of chunk) {
            state.failed = true;
            state.done = true;
          }
          return;
        }

        const bySelector = new Map<
          string,
          DaemonSessionCatalogPage | DaemonSessionCatalogError
        >();
        const byCwd = new Map<
          string,
          DaemonSessionCatalogPage | DaemonSessionCatalogError
        >();
        for (const member of members) {
          if (!member || typeof member !== 'object') continue;
          if (typeof member.workspace === 'string') {
            bySelector.set(member.workspace, member);
          }
          if (typeof member.cwd === 'string' && member.cwd) {
            byCwd.set(member.cwd, member);
          }
        }

        const tooLargeStates: BatchWorkspaceState[] = [];
        for (const state of chunk) {
          const member = bySelector.get(state.cwd) ?? byCwd.get(state.cwd);
          if (!member) {
            state.failed = true;
            state.done = true;
            continue;
          }
          if ('error' in member) {
            if (isBatchMemberTooLargeError(member.error)) {
              tooLargeStates.push(state);
            } else {
              state.failed = true;
              state.done = true;
            }
            continue;
          }
          if (!Array.isArray(member.sessions)) {
            state.failed = true;
            state.done = true;
            continue;
          }
          state.entries.push(
            ...member.sessions.map((session) => ({
              session,
              workspaceCwd: state.cwd,
            })),
          );
          const nextCursor = member.nextCursor;
          if (
            !nextCursor ||
            nextCursor === state.cursor ||
            sortRecentSessions(state.entries, sortBy).length >= LIMIT
          ) {
            state.entries = sortRecentSessions(state.entries, sortBy);
            state.done = true;
          } else {
            state.cursor = nextCursor;
          }
        }

        if (tooLargeStates.length > 0 && !isDisposed()) {
          await Promise.all(
            tooLargeStates.map(async (state) => {
              state.entries = [];
              state.cursor = undefined;
              state.done = true;
              try {
                state.entries = await readSingleWorkspace(state.cwd);
              } catch {
                state.failed = true;
              }
            }),
          );
        }
      }),
    );
  }

  if (batchUnsupported && !isDisposed()) {
    const remaining = states.filter((state) => !state.done);
    await Promise.all(
      remaining.map(async (state) => {
        state.entries = [];
        state.cursor = undefined;
        state.done = true;
        try {
          state.entries = await readSingleWorkspace(state.cwd);
        } catch {
          state.failed = true;
        }
      }),
    );
  }

  return {
    entries: states.flatMap((state) => state.entries),
    failed: states.some((state) => state.failed),
  };
}

interface RecentSessionsProps {
  sortBy?: 'updatedAt' | 'lastUserPromptAt' | 'recencyAt';
  client: DaemonClient;
  workspaces: DaemonWorkspaceCapability[];
  includeStandalone: boolean;
  sourceMetadataEnabled: boolean;
  organizationEnabled: boolean;
  batchCatalogEnabled?: boolean;
  pollIntervalMs?: number;
  liveStateEnabled?: boolean;
  liveStateWorkspaceCwds?: readonly string[];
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
  organizationEnabled,
  batchCatalogEnabled = false,
  pollIntervalMs,
  liveStateEnabled = false,
  liveStateWorkspaceCwds = NO_LIVE_STATE_WORKSPACES,
  currentSessionId,
  refreshKey,
  refreshPaused = false,
  renderSession,
  onVisibleRowsChange,
  onNewSession,
  newSessionDisabled,
}: RecentSessionsProps) {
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
  const batchUnsupportedClientRef = useRef<DaemonClient | undefined>(undefined);
  if (!batchCatalogEnabled && batchUnsupportedClientRef.current === client) {
    batchUnsupportedClientRef.current = undefined;
  }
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
    organizationEnabled,
    sortBy,
  ]);

  useEffect(() => {
    if (!expanded) setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
  }, [expanded]);

  const liveStateCoversWorkspaces =
    liveStateEnabled &&
    workspaces.some((workspace) => workspace.trusted) &&
    workspaces.every(
      (workspace) =>
        !workspace.trusted || liveStateWorkspaceCwds.includes(workspace.cwd),
    );

  useEffect(() => {
    if (!expanded || refreshPaused) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let pendingVisibleReload = false;
    const effectivePollIntervalMs = liveStateCoversWorkspaces
      ? LIVE_STATE_IDLE_POLL_INTERVAL_MS
      : pollIntervalMs !== undefined &&
          Number.isFinite(pollIntervalMs) &&
          pollIntervalMs > 0
        ? pollIntervalMs
        : RECENT_POLL_INTERVAL_MS;
    const isHidden = () => typeof document !== 'undefined' && document.hidden;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const scheduleNextPoll = () => {
      clearTimer();
      if (disposed || isHidden()) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!disposed && !isHidden()) {
          void load();
        }
      }, effectivePollIntervalMs);
    };
    const load = async () => {
      clearTimer();
      // Consume a visibility-requested refresh at the start of the new load,
      // so its completion cannot mistake that same request for another one.
      pendingVisibleReload = false;
      inFlight = true;
      try {
        const cwds: string[] = JSON.parse(workspaceKey);
        const workspaceOptions = {
          archiveState: 'active' as const,
          ...(sortBy !== undefined ? { sortBy } : {}),
          ...(organizationEnabled
            ? { view: 'organized' as const, group: 'all' }
            : {}),
          pageSize: PAGE_SIZE,
          ...(sourceMetadataEnabled ? { sourceType: 'default' } : {}),
        };
        const readSingleWorkspace = (cwd: string) =>
          readRecentPage(
            (cursor) =>
              client.listWorkspaceSessionsPage(cwd, {
                ...workspaceOptions,
                cursor,
              }),
            cwd,
            sortBy,
            () => disposed,
          );
        const readStandalone = () =>
          readRecentPage(
            (cursor) =>
              client.listStandaloneSessionsPage({
                archiveState: 'active',
                ...(sortBy !== undefined ? { sortBy } : {}),
                pageSize: PAGE_SIZE,
                cursor,
              }),
            undefined,
            sortBy,
            () => disposed,
          );

        const useBatch =
          batchCatalogEnabled &&
          cwds.length > 1 &&
          batchUnsupportedClientRef.current !== client &&
          typeof client.listSessionsCatalog === 'function';

        let allEntries: RecentSessionEntry[];
        let anyFailed: boolean;

        if (useBatch) {
          const [batchResult, standaloneResult] = await Promise.all([
            readBatchedWorkspacePages(
              client,
              cwds,
              workspaceOptions,
              sortBy,
              () => {
                batchUnsupportedClientRef.current = client;
              },
              readSingleWorkspace,
              () => disposed,
            ),
            includeStandalone
              ? readStandalone().then(
                  (value) => ({ status: 'fulfilled' as const, value }),
                  (reason) => ({ status: 'rejected' as const, reason }),
                )
              : Promise.resolve(undefined),
          ]);
          allEntries = [
            ...batchResult.entries,
            ...(standaloneResult?.status === 'fulfilled'
              ? standaloneResult.value
              : []),
          ];
          anyFailed =
            batchResult.failed || standaloneResult?.status === 'rejected';
        } else {
          const requests = cwds.map((cwd) => readSingleWorkspace(cwd));
          if (includeStandalone) requests.push(readStandalone());
          const results = await Promise.allSettled(requests);
          allEntries = results.flatMap((result) =>
            result.status === 'fulfilled' ? result.value : [],
          );
          anyFailed = results.some((result) => result.status === 'rejected');
        }
        if (disposed) return;
        setEntries(sortRecentSessions(allEntries, sortBy));
        setFailed(anyFailed);
        setLoading(false);
      } finally {
        inFlight = false;
        if (!disposed) {
          if (pendingVisibleReload && !isHidden()) {
            pendingVisibleReload = false;
            void load();
          } else {
            scheduleNextPoll();
          }
        }
      }
    };
    const onVisibilityChange = () => {
      if (disposed) return;
      if (isHidden()) {
        clearTimer();
        return;
      }
      if (inFlight) {
        pendingVisibleReload = true;
        return;
      }
      void load();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (!isHidden()) {
      void load();
    }
    return () => {
      disposed = true;
      clearTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [
    batchCatalogEnabled,
    client,
    workspaceKey,
    includeStandalone,
    sourceMetadataEnabled,
    organizationEnabled,
    pollIntervalMs,
    liveStateCoversWorkspaces,
    sortBy,
    expanded,
    refreshPaused,
    currentSessionId,
    refreshKey,
    retry,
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
