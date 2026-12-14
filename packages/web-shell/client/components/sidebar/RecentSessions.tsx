import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronRightIcon, SquarePenIcon } from 'lucide-react';
import type {
  DaemonClient,
  DaemonSessionCatalogError,
  DaemonSessionCatalogNotModified,
  DaemonSessionCatalogPage,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useDaemonAvailability } from '../../daemon/availability-context';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import { SessionList } from './SessionList';
import type { SessionSort } from './SessionSortMenu';
import styles from './WebShellSidebar.module.css';

const LIMIT = 20;
const PAGE_SIZE = 50;
const LIVE_STATE_IDLE_POLL_INTERVAL_MS = 60_000;
const NO_LIVE_STATE_WORKSPACES: readonly string[] = [];
const RECENT_POLL_INTERVAL_MS = 10_000;
const RECENT_CATALOG_BATCH_MAX_WORKSPACES = 20;

export interface RecentSessionEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
}

export function sortRecentSessions(
  entries: RecentSessionEntry[],
  sortBy?: SessionSort,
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
      : sortBy === 'recencyAt' || sortBy === 'createdAt'
        ? Date.parse(session[sortBy] ?? session.createdAt ?? '') || 0
        : Math.max(
            Date.parse(session.updatedAt ?? '') || 0,
            Date.parse(session.createdAt ?? '') || 0,
          );
  return [...unique.values()]
    .sort(
      (a, b) =>
        activity(b.session) - activity(a.session) ||
        (sortBy === 'createdAt' &&
          a.session.sessionId.localeCompare(b.session.sessionId)) ||
        JSON.stringify([a.workspaceCwd, a.session.sessionId]).localeCompare(
          JSON.stringify([b.workspaceCwd, b.session.sessionId]),
        ),
    )
    .slice(0, LIMIT);
}

async function readRecentPage(
  load: (cursor?: string) => Promise<DaemonSessionListPage>,
  workspaceCwd?: string,
  sortBy?: SessionSort,
  isDisposed?: () => boolean,
): Promise<RecentSessionEntry[]> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const entries: RecentSessionEntry[] = [];
  do {
    if (isDisposed?.()) return [];
    const page = await load(cursor);
    entries.push(
      ...page.sessions.map((session) => ({ session, workspaceCwd })),
    );
    const nextCursor = page.nextCursor;
    if (nextCursor && !seenCursors.has(nextCursor)) {
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    } else {
      cursor = undefined;
    }
  } while (cursor && sortRecentSessions(entries, sortBy).length < LIMIT);
  return entries;
}

function collectAmbiguousScopes(
  entries: readonly RecentSessionEntry[],
): ReadonlyMap<string, ReadonlySet<string | undefined>> {
  const scopesById = new Map<string, Set<string | undefined>>();
  for (const entry of entries) {
    const id = entry.session.sessionId;
    let scopes = scopesById.get(id);
    if (!scopes) {
      scopes = new Set();
      scopesById.set(id, scopes);
    }
    scopes.add(entry.workspaceCwd);
  }
  const ambiguous = new Map<string, ReadonlySet<string | undefined>>();
  for (const [id, scopes] of scopesById) {
    if (scopes.size >= 2) ambiguous.set(id, scopes);
  }
  return ambiguous;
}

function isBatchCatalogUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as {
    name?: unknown;
    capability?: unknown;
    status?: unknown;
  };
  if (record.name === 'DaemonCapabilityMissingError') {
    return record.capability === 'session_catalog_batch';
  }
  return (
    record.status === 404 || record.status === 405 || record.status === 501
  );
}

function isBatchCatalogBadRequestError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { status?: unknown }).status === 400
  );
}

function isBatchMemberNotModified(
  member: BatchCatalogMember,
): member is DaemonSessionCatalogNotModified {
  return 'notModified' in member && member.notModified === true;
}

function isBatchMemberTooLargeError(
  error: DaemonSessionCatalogError['error'] | undefined,
): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error.status === 413 || error.code === 'catalog_response_too_large')
  );
}

interface BatchWorkspaceState {
  cwd: string;
  cursor?: string;
  seenCursors: Set<string>;
  entries: RecentSessionEntry[];
  done: boolean;
  failed: boolean;
}

interface BatchCatalogCacheEntry {
  etag: string;
  page: DaemonSessionCatalogPage;
}

type BatchCatalogPageCache = Map<string, BatchCatalogCacheEntry>;
type BatchCatalogMember =
  | DaemonSessionCatalogPage
  | DaemonSessionCatalogNotModified
  | DaemonSessionCatalogError;

const MAX_BATCH_PAGE_CACHE_ENTRIES = 200;

function cacheBatchCatalogPage(
  cache: BatchCatalogPageCache,
  key: string,
  entry: BatchCatalogCacheEntry,
): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_BATCH_PAGE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

async function readBatchedWorkspacePages(
  client: DaemonClient,
  cwds: readonly string[],
  workspaceOptions: Omit<DaemonSessionListPageOptions, 'cursor' | 'liveOnly'>,
  sortBy: SessionSort | undefined,
  pageCache: BatchCatalogPageCache,
  onBatchUnsupported: () => void,
  readSingleWorkspace: (cwd: string) => Promise<RecentSessionEntry[]>,
  isDisposed: () => boolean,
  signal: AbortSignal,
): Promise<{ entries: RecentSessionEntry[]; failed: boolean }> {
  const states: BatchWorkspaceState[] = cwds.map((cwd) => ({
    cwd,
    seenCursors: new Set<string>(),
    entries: [],
    done: false,
    failed: false,
  }));
  const rereadWorkspaces = async (
    targets: readonly BatchWorkspaceState[],
  ): Promise<void> => {
    if (targets.length === 0 || isDisposed()) return;
    await Promise.all(
      targets.map(async (state) => {
        state.entries = [];
        state.cursor = undefined;
        state.seenCursors.clear();
        state.done = true;
        try {
          state.entries = await readSingleWorkspace(state.cwd);
        } catch {
          state.failed = true;
        }
      }),
    );
  };
  let batchUnsupported = false;
  let retriedBadRequest = false;
  const cacheKeyFor = (state: BatchWorkspaceState): string =>
    JSON.stringify([state.cwd, state.cursor ?? '', workspaceOptions]);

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

    let badRequestInIteration = false;
    await Promise.all(
      chunks.map(async (chunk) => {
        if (isDisposed()) return;
        let members: BatchCatalogMember[];
        let sentConditional = false;
        const sentEntries = new Map<
          BatchWorkspaceState,
          BatchCatalogCacheEntry
        >();
        try {
          const result = await client.listSessionsCatalog(
            {
              workspaces: chunk.map((state) => {
                const cached = pageCache.get(cacheKeyFor(state));
                if (cached) {
                  sentConditional = true;
                  sentEntries.set(state, cached);
                }
                return {
                  workspace: state.cwd,
                  ...(state.cursor ? { cursor: state.cursor } : {}),
                  ...(cached ? { etag: cached.etag } : {}),
                };
              }),
              options: workspaceOptions,
            },
            { signal },
          );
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
          // An older daemon's strict selector schema rejects additive `etag`
          // with HTTP 400; clear learned validators and retry unconditionally
          // once instead of pinning the list to permanent 400 failures.
          if (
            sentConditional &&
            !retriedBadRequest &&
            isBatchCatalogBadRequestError(error)
          ) {
            badRequestInIteration = true;
            pageCache.clear();
            return;
          }
          for (const state of chunk) {
            state.failed = true;
            state.done = true;
          }
          return;
        }

        const bySelector = new Map<string, BatchCatalogMember>();
        const byCwd = new Map<string, BatchCatalogMember>();
        for (const member of members) {
          if (!member || typeof member !== 'object') continue;
          if (typeof member.workspace === 'string') {
            bySelector.set(member.workspace, member);
          }
          if (typeof member.cwd === 'string' && member.cwd) {
            byCwd.set(member.cwd, member);
          }
        }

        const fallbackStates: BatchWorkspaceState[] = [];
        for (const state of chunk) {
          const cacheKey = cacheKeyFor(state);
          let member = bySelector.get(state.cwd) ?? byCwd.get(state.cwd);
          if (!member) {
            pageCache.delete(cacheKey);
            state.failed = true;
            state.done = true;
            continue;
          }
          if (isBatchMemberNotModified(member)) {
            const cached = pageCache.get(cacheKey) ?? sentEntries.get(state);
            if (cached && cached.etag === member.etag) {
              member = cached.page;
            } else if (!cached) {
              // Protocol violation: notModified arrived for a selector that
              // never sent an etag. Fall back to single-workspace GET so the
              // workspace stays visible instead of disappearing.
              pageCache.delete(cacheKey);
              fallbackStates.push(state);
              continue;
            } else {
              // Rotated validator: drop the entry so the next iteration sends
              // no etag and the server answers with a full member.
              pageCache.delete(cacheKey);
              continue;
            }
          }
          if ('error' in member) {
            if (isBatchMemberTooLargeError(member.error)) {
              pageCache.delete(cacheKey);
              fallbackStates.push(state);
            } else {
              state.failed = true;
              state.done = true;
            }
            continue;
          }
          if (!Array.isArray(member.sessions)) {
            pageCache.delete(cacheKey);
            state.failed = true;
            state.done = true;
            continue;
          }
          if (typeof member.etag === 'string') {
            cacheBatchCatalogPage(pageCache, cacheKey, {
              etag: member.etag,
              page: member,
            });
          } else {
            pageCache.delete(cacheKey);
          }
          state.entries.push(
            ...member.sessions.map((session) => ({
              session,
              workspaceCwd: state.cwd,
            })),
          );
          const nextCursor = member.nextCursor;
          const sorted = sortRecentSessions(state.entries, sortBy);
          if (
            !nextCursor ||
            state.seenCursors.has(nextCursor) ||
            sorted.length >= LIMIT
          ) {
            state.done = true;
          } else {
            state.seenCursors.add(nextCursor);
            state.cursor = nextCursor;
          }
        }

        await rereadWorkspaces(fallbackStates);
      }),
    );
    if (badRequestInIteration) {
      retriedBadRequest = true;
    }
  }

  if (batchUnsupported) {
    await rereadWorkspaces(states.filter((state) => !state.done));
  }

  return {
    entries: states.flatMap((state) => state.entries),
    failed: states.some((state) => state.failed),
  };
}

interface RecentSessionsProps {
  sortBy?: SessionSort;
  client: DaemonClient;
  workspaces: DaemonWorkspaceCapability[];
  includeStandalone: boolean;
  sourceMetadataEnabled: boolean;
  organizationEnabled: boolean;
  batchCatalogEnabled?: boolean;
  liveStateEnabled?: boolean;
  liveStateWorkspaceCwds?: readonly string[];
  currentSessionId?: string;
  refreshKey: number;
  /**
   * Live-state wake counter. Deliberately kept out of `refreshKey`: summing it
   * in would make every volatile tick a dependency change of the load effect,
   * tearing down and restarting a full reload. When a reload outlasts the wake
   * interval that starves `setEntries` for the whole turn.
   */
  liveStateChangeToken?: number;
  refreshPaused?: boolean;
  onNewSession: () => void;
  newSessionDisabled: boolean;
  renderSession: (entry: RecentSessionEntry, ambiguousId: boolean) => ReactNode;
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
  liveStateEnabled = false,
  liveStateWorkspaceCwds = NO_LIVE_STATE_WORKSPACES,
  currentSessionId,
  refreshKey,
  liveStateChangeToken = 0,
  refreshPaused = false,
  renderSession,
  onVisibleRowsChange,
  onNewSession,
  newSessionDisabled,
}: RecentSessionsProps) {
  const { t } = useI18n();
  const daemonAvailable = useDaemonAvailability() === 'available';
  const [expanded, setExpanded] = useState(() =>
    readWorkspaceExpanded('recent-sessions'),
  );
  const [visibleCount, setVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [entries, setEntries] = useState<RecentSessionEntry[]>([]);
  const [ambiguousScopes, setAmbiguousScopes] = useState<
    ReadonlyMap<string, ReadonlySet<string | undefined>>
  >(() => new Map());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const batchUnsupportedClientRef = useRef<DaemonClient | undefined>(undefined);
  const batchPageCacheRef = useRef<BatchCatalogPageCache>(new Map());
  const reloadRequestRef = useRef<(() => void) | undefined>(undefined);
  const lastLiveStateTokenRef = useRef(liveStateChangeToken);
  if (!batchCatalogEnabled && batchUnsupportedClientRef.current === client) {
    batchUnsupportedClientRef.current = undefined;
  }
  const workspaceKey = JSON.stringify(
    workspaces.filter((ws) => ws.trusted).map((ws) => ws.cwd),
  );

  useEffect(() => {
    if (!batchCatalogEnabled) {
      batchPageCacheRef.current.clear();
    }
  }, [batchCatalogEnabled]);

  useEffect(() => {
    batchPageCacheRef.current.clear();
    setEntries([]);
    setAmbiguousScopes(new Map());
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

  // Standalone rows have no live-state channel, so the lengthened idle cadence
  // only applies to a workspace-only list; otherwise keep the 10s poll.
  const liveStateCoversWorkspaces =
    liveStateEnabled &&
    !includeStandalone &&
    workspaces.some((workspace) => workspace.trusted) &&
    workspaces.every(
      (workspace) =>
        !workspace.trusted || liveStateWorkspaceCwds.includes(workspace.cwd),
    );

  useEffect(() => {
    if (!expanded || refreshPaused || !daemonAvailable) return;
    let disposed = false;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let scheduledIntervalMs: number | undefined;
    let lastLoadCompletedAt: number | undefined;
    let inFlight = false;
    let pendingReload = false;
    const cwds: string[] = JSON.parse(workspaceKey);
    const catalogStore = getSessionCatalogStore(client);
    const isLiveStateHealthy = () =>
      liveStateCoversWorkspaces &&
      cwds.length > 0 &&
      cwds.every((cwd) => catalogStore.hasLiveSessions(cwd));
    const currentPollIntervalMs = () =>
      isLiveStateHealthy()
        ? LIVE_STATE_IDLE_POLL_INTERVAL_MS
        : RECENT_POLL_INTERVAL_MS;
    const isHidden = () => typeof document !== 'undefined' && document.hidden;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        scheduledIntervalMs = undefined;
      }
    };
    const scheduleNextPoll = (delayOverrideMs?: number) => {
      clearTimer();
      if (disposed || isHidden()) return;
      const intervalMs = currentPollIntervalMs();
      scheduledIntervalMs = intervalMs;
      const delayMs = delayOverrideMs ?? intervalMs;
      timer = setTimeout(() => {
        timer = undefined;
        scheduledIntervalMs = undefined;
        if (!disposed && !isHidden()) {
          void load();
        }
      }, delayMs);
    };
    const onLiveStateHealthChange = () => {
      if (disposed || isHidden() || inFlight || timer === undefined) return;
      const nextIntervalMs = currentPollIntervalMs();
      if (nextIntervalMs === scheduledIntervalMs) return;
      const elapsed =
        lastLoadCompletedAt === undefined
          ? 0
          : Math.max(0, Date.now() - lastLoadCompletedAt);
      scheduleNextPoll(Math.max(0, nextIntervalMs - elapsed));
    };
    const unsubscribes = liveStateCoversWorkspaces
      ? cwds.map((cwd) =>
          catalogStore.subscribeLiveSessions(cwd, onLiveStateHealthChange),
        )
      : [];
    const load = async () => {
      clearTimer();
      // Consume the outstanding refresh request at the start of the new load,
      // so its completion cannot mistake that same request for another one.
      pendingReload = false;
      inFlight = true;
      try {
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
              batchPageCacheRef.current,
              () => {
                batchUnsupportedClientRef.current = client;
              },
              readSingleWorkspace,
              () => disposed,
              controller.signal,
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
        catalogStore.rememberSessionDisplayNames(
          allEntries.map((entry) => ({
            sessionId: entry.session.sessionId,
            displayName: entry.session.displayName,
            workspaceCwd: entry.workspaceCwd ?? entry.session.workspaceCwd,
          })),
        );
        setAmbiguousScopes(collectAmbiguousScopes(allEntries));
        setEntries(sortRecentSessions(allEntries, sortBy));
        setFailed(anyFailed);
        setLoading(false);
      } finally {
        inFlight = false;
        lastLoadCompletedAt = Date.now();
        if (!disposed) {
          if (pendingReload && !isHidden()) {
            pendingReload = false;
            void load();
          } else {
            scheduleNextPoll();
          }
        }
      }
    };
    // Coalesce every out-of-band wake (visibility return, live-state activity)
    // into at most one follow-up reload, so an in-flight load still commits its
    // rows instead of being discarded by an effect restart.
    const requestReload = () => {
      if (disposed || isHidden()) return;
      if (inFlight) {
        pendingReload = true;
        return;
      }
      void load();
    };
    reloadRequestRef.current = requestReload;
    const onVisibilityChange = () => {
      if (disposed) return;
      if (isHidden()) {
        clearTimer();
        return;
      }
      requestReload();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (!isHidden()) {
      void load();
    }
    return () => {
      disposed = true;
      controller.abort();
      clearTimer();
      if (reloadRequestRef.current === requestReload) {
        reloadRequestRef.current = undefined;
      }
      for (const unsubscribe of unsubscribes) unsubscribe();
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
    liveStateCoversWorkspaces,
    sortBy,
    expanded,
    refreshPaused,
    daemonAvailable,
    currentSessionId,
    refreshKey,
    retry,
  ]);

  useEffect(() => {
    if (lastLiveStateTokenRef.current === liveStateChangeToken) return;
    lastLiveStateTokenRef.current = liveStateChangeToken;
    reloadRequestRef.current?.();
  }, [liveStateChangeToken]);

  const workspaceCwds = new Set(JSON.parse(workspaceKey) as string[]);
  const scopedEntries = entries.filter((entry) =>
    entry.workspaceCwd === undefined
      ? includeStandalone
      : workspaceCwds.has(entry.workspaceCwd),
  );
  const isAmbiguousEntry = (entry: RecentSessionEntry): boolean => {
    const scopes = ambiguousScopes.get(entry.session.sessionId);
    if (!scopes) return false;
    let activeScopes = 0;
    for (const cwd of scopes) {
      if (cwd === undefined ? includeStandalone : workspaceCwds.has(cwd)) {
        activeScopes += 1;
        if (activeScopes >= 2) return true;
      }
    }
    return false;
  };
  // Count renderable rows, not raw entries: renderSession returns null for
  // entries this list does not draw (e.g. an optimistically pinned session),
  // and the expand label must promise only rows the click actually reveals.
  const renderableRows = expanded
    ? scopedEntries
        .map((entry) => ({
          key: JSON.stringify([entry.workspaceCwd, entry.session.sessionId]),
          node: renderSession(entry, isAmbiguousEntry(entry)),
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
        <SessionList className={styles.pinnedSessionList} scope={sortBy}>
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
        </SessionList>
      )}
    </section>
  );
}
