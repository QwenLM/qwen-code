import {
  Fragment,
  cloneElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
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
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import { SessionList } from './SessionList';
import type { SessionVisit } from './session-visits';
import type { SessionSort, SessionView } from './SessionSortMenu';
import { sessionFamilyEntries } from './session-family-time';
import {
  WorkingSessionsFold,
  useWorkingSectionExpanded,
} from './WorkingSessionsFold';
import { partitionWorkingEntries } from './working-fold';
import styles from './WebShellSidebar.module.css';

const LIMIT = 20;

const EMPTY_FAMILY_CHILDREN: ReadonlyMap<
  string,
  readonly DaemonSessionSummary[]
> = new Map();
const PAGE_SIZE = 50;
const LIVE_STATE_IDLE_POLL_INTERVAL_MS = 60_000;
const NO_LIVE_STATE_WORKSPACES: readonly string[] = [];
const RECENT_POLL_INTERVAL_MS = 10_000;
const RECENT_CATALOG_BATCH_MAX_WORKSPACES = 64;
const LEGACY_CATALOG_BATCH_MAX_WORKSPACES = 20;
const RECENT_STORE_REUSE_WINDOW_MS = 1_500;

export interface RecentSessionEntry {
  session: DaemonSessionSummary;
  workspaceCwd?: string;
  stale?: boolean;
}

function isRecentEntryInScope(
  { workspaceCwd, session, stale }: RecentSessionEntry,
  client: DaemonClient,
  includeStandalone: boolean,
  workspaceCwds: ReadonlySet<string>,
): boolean {
  if (
    workspaceCwd === undefined
      ? !includeStandalone
      : !workspaceCwds.has(workspaceCwd)
  ) {
    return false;
  }
  const store = getSessionCatalogStore(client);
  if (
    store.isSessionDeleted(session.sessionId, workspaceCwd) ||
    store.isSessionArchived(session.sessionId, workspaceCwd)
  ) {
    return false;
  }
  if (!stale) return true;
  const latest = workspaceCwd
    ? store
        .peekWorkspaceSessions(workspaceCwd, session.sessionId)
        .find((candidate) => candidate.sessionId === session.sessionId)
    : undefined;
  return latest?.isArchived !== true && latest?.isPinned !== true;
}

function isHidden() {
  return typeof document !== 'undefined' && document.hidden;
}

function isCancelled(signal: AbortSignal) {
  return signal.aborted || isHidden();
}

function isRecentSession(
  session: DaemonSessionSummary,
  includeChildren = false,
) {
  return !(
    (!includeChildren && session.parentSessionId) ||
    session.isArchived ||
    session.isPinned ||
    session.sourceType === 'qwen-live' ||
    session.sourceId?.startsWith('realtime_voice:') ||
    (session.sourceType &&
      !['default', 'standalone'].includes(session.sourceType))
  );
}

// Count each source independently. Keep the raw rows for title lookup and
// cross-scope ID disambiguation, including rows outside the Recent window.
function hasEnoughRecentSessions(
  sessions: readonly DaemonSessionSummary[],
  eligibleIds = new Set<string>(),
) {
  for (const session of sessions) {
    if (!isRecentSession(session)) continue;
    eligibleIds.add(session.sessionId);
    if (eligibleIds.size >= LIMIT) return true;
  }
  return false;
}

export function sortRecentSessions(
  entries: RecentSessionEntry[],
  sortBy?: SessionSort,
) {
  const unique = new Map<
    string,
    { entry: RecentSessionEntry; time: number; height: number }
  >();
  const candidates = entries.filter(({ session }) =>
    isRecentSession(session, true),
  );
  const resolved = sessionFamilyEntries(
    candidates.map(({ session, workspaceCwd }) =>
      workspaceCwd === undefined ? session : { ...session, workspaceCwd },
    ),
    sortBy,
  );
  for (const [index, entry] of candidates.entries()) {
    const result = resolved[index]!;
    if (result.session.parentSessionId) continue;
    const sessionKey = JSON.stringify([
      entry.workspaceCwd,
      result.session.sessionId,
    ]);
    unique.set(sessionKey, {
      entry: {
        ...entry,
        session: {
          ...entry.session,
          groupSortAt: result.session.groupSortAt,
        },
      },
      time: result.time,
      height: result.height,
    });
  }
  return [...unique.entries()]
    .sort(
      ([keyA, a], [keyB, b]) =>
        b.time - a.time ||
        b.height - a.height ||
        a.entry.session.sessionId.localeCompare(b.entry.session.sessionId) ||
        keyA.localeCompare(keyB),
    )
    .map(([, item]) => item.entry);
}

async function readRecentPage(
  load: (cursor?: string) => Promise<DaemonSessionListPage>,
  signal: AbortSignal,
  partialScopes: Set<string | undefined>,
  workspaceCwd?: string,
): Promise<RecentSessionEntry[]> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const eligibleIds = new Set<string>();
  const entries: RecentSessionEntry[] = [];
  while (!isCancelled(signal)) {
    const page = await load(cursor);
    if (isCancelled(signal)) return [];
    entries.push(
      ...page.sessions.map((session) => ({ session, workspaceCwd })),
    );
    cursor = page.nextCursor;
    if (
      !cursor ||
      seenCursors.has(cursor) ||
      hasEnoughRecentSessions(page.sessions, eligibleIds)
    ) {
      if (cursor || page.truncated) partialScopes.add(workspaceCwd);
      break;
    }
    seenCursors.add(cursor);
  }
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

function isBatchCatalogTooManyWorkspacesError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    code?: unknown;
    body?: unknown;
    message?: unknown;
  };
  if (candidate.code === 'too_many_workspaces') return true;
  const body = candidate.body;
  if (
    body !== null &&
    typeof body === 'object' &&
    (body as { code?: unknown }).code === 'too_many_workspaces'
  ) {
    return true;
  }
  return (
    typeof candidate.message === 'string' &&
    /too_many_workspaces|at most \d+ workspaces/i.test(candidate.message)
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
  eligibleIds: Set<string>;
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
  pageCache: BatchCatalogPageCache,
  initialMaxWorkspaces: number,
  onBatchLimitDowngraded: () => void,
  onBatchUnsupported: () => void,
  readSingleWorkspace: (cwd: string) => Promise<RecentSessionEntry[]>,
  partialScopes: Set<string | undefined>,
  signal: AbortSignal,
): Promise<Map<string, RecentSessionEntry[]>> {
  const states: BatchWorkspaceState[] = cwds.map((cwd) => ({
    cwd,
    seenCursors: new Set<string>(),
    eligibleIds: new Set<string>(),
    entries: [],
    done: false,
    failed: false,
  }));
  const rereadWorkspaces = async (
    targets: readonly BatchWorkspaceState[],
  ): Promise<void> => {
    if (targets.length === 0 || isCancelled(signal)) return;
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
  let maxWorkspaces = initialMaxWorkspaces;
  const cacheKeyFor = (state: BatchWorkspaceState): string =>
    JSON.stringify([state.cwd, state.cursor ?? '', workspaceOptions]);

  while (!batchUnsupported && !isCancelled(signal)) {
    const active = states.filter((state) => !state.done && !state.failed);
    if (active.length === 0) break;

    const chunks: BatchWorkspaceState[][] = [];
    for (let i = 0; i < active.length; i += maxWorkspaces) {
      chunks.push(active.slice(i, i + maxWorkspaces));
    }

    let badRequestInIteration = false;
    let downgradedLimitInIteration = false;
    await Promise.all(
      chunks.map(async (chunk) => {
        if (isCancelled(signal)) return;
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
          if (isCancelled(signal)) return;
          if (!result || !Array.isArray(result.workspaces)) {
            for (const state of chunk) {
              state.failed = true;
              state.done = true;
            }
            return;
          }
          members = result.workspaces;
        } catch (error) {
          if (isCancelled(signal)) return;
          if (isBatchCatalogUnsupportedError(error)) {
            batchUnsupported = true;
            onBatchUnsupported();
            return;
          }
          // Older daemons cap POST /sessions/catalog at 20 selectors and return
          // HTTP 400 (`too_many_workspaces`). Downgrade once per client and
          // retry cleanly with 20-workspace chunks.
          if (
            chunk.length > LEGACY_CATALOG_BATCH_MAX_WORKSPACES &&
            maxWorkspaces > LEGACY_CATALOG_BATCH_MAX_WORKSPACES &&
            isBatchCatalogBadRequestError(error) &&
            (!sentConditional || isBatchCatalogTooManyWorkspacesError(error))
          ) {
            downgradedLimitInIteration = true;
            onBatchLimitDowngraded();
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
          if (
            !nextCursor ||
            state.seenCursors.has(nextCursor) ||
            hasEnoughRecentSessions(member.sessions, state.eligibleIds)
          ) {
            if (nextCursor || member.truncated) partialScopes.add(state.cwd);
            state.done = true;
          } else {
            state.seenCursors.add(nextCursor);
            state.cursor = nextCursor;
          }
        }

        await rereadWorkspaces(fallbackStates);
      }),
    );
    if (downgradedLimitInIteration) {
      maxWorkspaces = LEGACY_CATALOG_BATCH_MAX_WORKSPACES;
    }
    if (badRequestInIteration) {
      retriedBadRequest = true;
    }
  }

  if (batchUnsupported) {
    await rereadWorkspaces(states.filter((state) => !state.done));
  }

  const entriesByWorkspace = new Map<string, RecentSessionEntry[]>();
  for (const state of states) {
    if (!state.failed) entriesByWorkspace.set(state.cwd, state.entries);
  }
  return entriesByWorkspace;
}

// A secondary workspace, group or Working fold can expand without a sidebar render.
function useVisibleWorkspaceRows(listRef?: RefObject<HTMLDivElement | null>) {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  useLayoutEffect(() => {
    const list = listRef?.current;
    const surface = list?.parentElement;
    if (!surface) return;
    const update = () => {
      const next = new Set<string>();
      for (const row of surface.querySelectorAll<HTMLElement>(
        '[data-workspace-row]',
      )) {
        if (!row.closest('[hidden]')) next.add(row.dataset.workspaceRow!);
      }
      setKeys((previous) =>
        previous.size === next.size &&
        [...next].every((key) => previous.has(key))
          ? previous
          : next,
      );
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(surface, {
      childList: true,
      subtree: true,
      attributeFilter: ['data-workspace-row', 'hidden'],
    });
    return () => observer.disconnect();
  }, [listRef]);
  return listRef ? keys : undefined;
}

// Visits outlive list remounts during filtering. A new visit gets a new identity.
const excludedVisits = new WeakSet<SessionVisit>();

interface RecentSessionsProps {
  view?: SessionView;
  visits?: readonly SessionVisit[];
  workspaceListRef?: RefObject<HTMLDivElement | null>;
  sortBy?: SessionSort;
  groupByParent?: boolean;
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
  standaloneMutationKey?: number;
  /**
   * Live-state wake counter. Deliberately kept out of `refreshKey`: summing it
   * in would make every volatile tick a dependency change of the load effect,
   * tearing down and restarting a full reload. When a reload outlasts the wake
   * interval that starves `setEntries` for the whole turn.
   */
  liveStateChangeToken?: number;
  /**
   * Optional drain callback returning the exact workspace CWDs whose
   * catalogVersion/live-state changed since the last wake. When provided,
   * targeted live-state wakes refresh only those workspaces instead of
   * re-fetching every workspace in the sidebar.
   */
  consumeLiveStateDirtyWorkspaces?: () => ReadonlySet<string> | undefined;
  refreshPaused?: boolean;
  onNewSession: () => void;
  newSessionDisabled: boolean;
  renderSession: (entry: RecentSessionEntry, ambiguousId: boolean) => ReactNode;
  /** Reports the standalone summaries this list already fetches, so the
   * sidebar can count them for the Event Inbox badge without a new fetch.
   * Emits the last-known set on each completed load while `includeStandalone`
   * is true, and `null` when disabled, reset, or unmounted. */
  onStandaloneSessionsChange?: (
    sessions: readonly DaemonSessionSummary[] | null,
  ) => void;
  /** Fold autonomously running sessions without attention needs into a collapsible Working section. */
  foldWorking?: boolean;
  /** Suspend folding while bulk selection is active so every row is selectable. */
  selectionMode?: boolean;
  isCurrentSession?: (
    session: DaemonSessionSummary,
    workspaceCwd?: string,
  ) => boolean;
  isSessionUnread?: (
    session: DaemonSessionSummary,
    workspaceCwd?: string,
  ) => boolean;
  isEditingSession?: (
    session: DaemonSessionSummary,
    workspaceCwd?: string,
  ) => boolean;
  /** True only when the active rename editor is hosted by this Recent list. */
  editingRecent?: boolean;
}

export function RecentSessions({
  view = 'workspace',
  visits = [],
  workspaceListRef,
  sortBy,
  groupByParent = false,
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
  standaloneMutationKey,
  liveStateChangeToken = 0,
  consumeLiveStateDirtyWorkspaces,
  refreshPaused = false,
  renderSession,
  onStandaloneSessionsChange,
  onNewSession,
  newSessionDisabled,
  foldWorking = false,
  selectionMode = false,
  isCurrentSession,
  isSessionUnread,
  isEditingSession,
  editingRecent = false,
}: RecentSessionsProps) {
  const { t } = useI18n();
  const supplemental = view === 'workspace';
  const visited = view === 'visited';
  const workspaceKey = JSON.stringify(
    workspaces.filter((ws) => ws.trusted).map((ws) => ws.cwd),
  );
  const [catalogVersion, setCatalogVersion] = useState(0);
  useEffect(() => {
    const store = getSessionCatalogStore(client);
    return store.subscribeCatalog(() =>
      setCatalogVersion((version) => version + 1),
    );
  }, [client]);
  const daemonAvailable = useDaemonAvailability() === 'available';
  const [supplementExpanded, setExpanded] = useState(() =>
    readWorkspaceExpanded('recent-sessions'),
  );
  const expanded = !supplemental || supplementExpanded;
  const workingFold = useWorkingSectionExpanded('recent');
  const [visibleCount, setVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [entries, setEntries] = useState<RecentSessionEntry[]>([]);
  const visitsRef = useRef(visits);
  visitsRef.current = visits;
  const [catalog, setCatalog] = useState<{
    client: DaemonClient;
    entries: RecentSessionEntry[];
    partialScopes?: ReadonlySet<string | undefined>;
    standalone?: RecentSessionEntry[];
  }>({ client, entries: [] });
  const [resolvedStandalone, setResolvedStandalone] = useState<{
    client: DaemonClient;
    sessions: ReadonlyMap<string, DaemonSessionSummary | null>;
  }>(() => ({ client, sessions: new Map() }));
  const rawEntries = catalog.entries;
  const workspaceCwds = useMemo(
    () => new Set(JSON.parse(workspaceKey) as string[]),
    [workspaceKey],
  );
  const familyChildrenByKey = useMemo(() => {
    if (!foldWorking || rawEntries.length === 0 || catalog.client !== client) {
      return EMPTY_FAMILY_CHILDREN;
    }
    void catalogVersion;
    const familyEntries = rawEntries.filter(
      (entry) =>
        !entry.stale &&
        isRecentEntryInScope(entry, client, includeStandalone, workspaceCwds),
    );
    const entriesByKey = new Map<string, RecentSessionEntry>();
    const parentIdByKey = new Map<string, string | undefined>();
    for (const entry of familyEntries) {
      const key = JSON.stringify([entry.workspaceCwd, entry.session.sessionId]);
      entriesByKey.set(key, entry);
      parentIdByKey.set(key, entry.session.parentSessionId);
    }
    const next = new Map<string, DaemonSessionSummary[]>();
    for (const entry of familyEntries) {
      const entryKey = JSON.stringify([
        entry.workspaceCwd,
        entry.session.sessionId,
      ]);
      let parentId = parentIdByKey.get(entryKey);
      if (!parentId) continue;
      const scope = entry.workspaceCwd;
      const descendant =
        scope === undefined || entry.session.workspaceCwd === scope
          ? entry.session
          : { ...entry.session, workspaceCwd: scope };
      const seen = new Set<string>([entryKey]);
      while (parentId) {
        const parentKey = JSON.stringify([scope, parentId]);
        const parentEntry = entriesByKey.get(parentKey);
        if (!parentEntry || seen.has(parentKey)) break;
        seen.add(parentKey);
        const list = next.get(parentKey) ?? [];
        list.push(descendant);
        next.set(parentKey, list);
        parentId = parentIdByKey.get(parentKey);
      }
    }
    return next;
  }, [
    catalog.client,
    catalogVersion,
    client,
    foldWorking,
    includeStandalone,
    rawEntries,
    workspaceCwds,
  ]);
  const ambiguousScopes = useMemo(
    () => collectAmbiguousScopes(rawEntries),
    [rawEntries],
  );
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const batchUnsupportedClientRef = useRef<DaemonClient | undefined>(undefined);
  const batchLimitDowngradedClientRef = useRef<DaemonClient | undefined>(
    undefined,
  );
  const batchPageCacheRef = useRef<BatchCatalogPageCache>(new Map());
  const reloadRequestRef = useRef<
    ((dirtyWorkspaces?: ReadonlySet<string>) => void) | undefined
  >(undefined);
  const lastLiveStateTokenRef = useRef(liveStateChangeToken);
  // Read through a ref so a changing callback identity never tears down and
  // restarts the load/poll effect.
  const onStandaloneSessionsChangeRef = useRef(onStandaloneSessionsChange);
  onStandaloneSessionsChangeRef.current = onStandaloneSessionsChange;
  const reportedRows = useRef<DaemonSessionSummary[] | null>(null);
  useEffect(() => {
    if (!onStandaloneSessionsChangeRef.current) return;
    const store = getSessionCatalogStore(client);
    const listed =
      catalog.client === client && includeStandalone && catalog.standalone
        ? catalog.standalone.flatMap(({ session }) =>
            session.isArchived ||
            store.isSessionArchived(session.sessionId) ||
            store.isSessionDeleted(session.sessionId)
              ? []
              : [session],
          )
        : null;
    const previous = reportedRows.current;
    if (
      listed === previous ||
      (listed &&
        previous &&
        listed.length === previous.length &&
        listed.every((row, i) => row === previous[i]))
    )
      return;
    reportedRows.current = listed;
    onStandaloneSessionsChangeRef.current(listed);
  }, [
    client,
    includeStandalone,
    catalog.client,
    catalog.standalone,
    catalogVersion,
  ]);
  if (!batchCatalogEnabled && batchUnsupportedClientRef.current === client) {
    batchUnsupportedClientRef.current = undefined;
  }
  if (
    !batchCatalogEnabled &&
    batchLimitDowngradedClientRef.current === client
  ) {
    batchLimitDowngradedClientRef.current = undefined;
  }
  useEffect(() => {
    if (!batchCatalogEnabled) {
      batchPageCacheRef.current.clear();
    }
  }, [batchCatalogEnabled]);

  useEffect(() => {
    batchPageCacheRef.current.clear();
    setEntries([]);
    setCatalog((previous) => {
      if (previous.client !== client) return { client, entries: [] };
      const currentVisits = visitsRef.current;
      return {
        client,
        entries: previous.entries
          .filter(({ workspaceCwd, session }) =>
            currentVisits.some(
              (visit) =>
                visit.workspaceCwd === workspaceCwd &&
                visit.sessionId === session.sessionId,
            ),
          )
          .map((entry) => ({ ...entry, stale: true })),
      };
    });
    setFailed(false);
    setLoading(true);
    setVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    reportedRows.current = null;
    onStandaloneSessionsChangeRef.current?.(null);
  }, [
    client,
    workspaceKey,
    includeStandalone,
    sourceMetadataEnabled,
    organizationEnabled,
    sortBy,
    groupByParent,
  ]);

  useEffect(
    () => () => {
      onStandaloneSessionsChangeRef.current?.(null);
    },
    [],
  );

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

  // A persisted collapse still needs the first page to decide whether to show its toggle.
  const [loadedKey, setLoadedKey] = useState(refreshKey);
  const shouldLoad = expanded || loading || refreshKey !== loadedKey;
  useEffect(() => {
    if (!shouldLoad || refreshPaused || !daemonAvailable) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let scheduledIntervalMs: number | undefined;
    let lastLoadCompletedAt: number | undefined;
    let inFlight: AbortController | undefined;
    let pendingFullReload = false;
    const pendingDirtyWorkspaces = new Set<string>();
    let hasCompletedInitialLoad = false;
    const workspaceEntriesCache = new Map<string, RecentSessionEntry[]>();
    const partialScopes = new Set<string | undefined>();
    const failedScopes = new Set<string>();
    let standaloneEntriesCache: RecentSessionEntry[] = [];
    // A rejected fetch empties the cache for the list's own error state. That
    // empty array must never be reported as a real standalone result, and the
    // invalidity outlives the load: a later targeted reload skips the
    // standalone fetch, so it would otherwise report the emptied cache and
    // overwrite the other attention source until the next full poll.
    let standaloneCacheInvalid = false;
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
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        scheduledIntervalMs = undefined;
      }
    };
    const scheduleNextPoll = (delayOverrideMs?: number) => {
      clearTimer();
      if (!expanded || disposed || isHidden()) return;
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
    const load = async (dirtyWorkspaces?: ReadonlySet<string>) => {
      clearTimer();
      // Consume the outstanding refresh request at the start of the new load,
      // so its completion cannot mistake that same request for another one.
      if (!dirtyWorkspaces || dirtyWorkspaces.size === 0) {
        pendingFullReload = false;
        pendingDirtyWorkspaces.clear();
      }
      const archiveRevisionAtStart = catalogStore.getArchiveMarkRevision();
      inFlight = new AbortController();
      const { signal } = inFlight;
      try {
        const activeOptions = {
          archiveState: 'active' as const,
          ...(sortBy !== undefined ? { sortBy } : {}),
        };
        const workspaceOptions = {
          ...activeOptions,
          ...(groupByParent ? { groupByParent: true } : {}),
          ...(organizationEnabled
            ? { view: 'organized' as const, group: 'all' }
            : {}),
          pageSize: PAGE_SIZE,
          ...(sourceMetadataEnabled ? { sourceType: 'default' } : {}),
        };
        const readSingleWorkspace = (cwd: string) =>
          readRecentPage(
            (cursor) =>
              client.listWorkspaceSessionsPage(
                cwd,
                { ...workspaceOptions, cursor },
                { signal },
              ),
            signal,
            partialScopes,
            cwd,
          );
        const readStandalone = () =>
          readRecentPage(
            (cursor) =>
              client.listStandaloneSessionsPage(
                {
                  ...activeOptions,
                  pageSize: PAGE_SIZE,
                  cursor,
                },
                { signal },
              ),
            signal,
            partialScopes,
          );

        const targeted =
          dirtyWorkspaces !== undefined &&
          dirtyWorkspaces.size > 0 &&
          hasCompletedInitialLoad;
        const targetCwds = targeted
          ? cwds.filter(
              (cwd) =>
                dirtyWorkspaces.has(cwd) ||
                failedScopes.has(cwd) ||
                !workspaceEntriesCache.has(cwd),
            )
          : cwds;

        const storeChecks = await Promise.all(
          targetCwds.map(async (cwd) => ({
            cwd,
            page: await catalogStore.getFreshOrInFlightWorkspacePage(
              cwd,
              workspaceOptions,
              RECENT_STORE_REUSE_WINDOW_MS,
              signal,
            ),
          })),
        );
        if (isCancelled(signal)) return;

        const cwdsToFetch: string[] = [];
        const freshEntries = new Map<
          string | undefined,
          RecentSessionEntry[]
        >();
        if (!targeted) partialScopes.clear();
        for (const { cwd, page } of storeChecks) {
          partialScopes.delete(cwd);
          failedScopes.delete(cwd);
          if (
            page &&
            (!page.nextCursor || hasEnoughRecentSessions(page.sessions))
          ) {
            if (page.nextCursor || page.truncated) partialScopes.add(cwd);
            const entries = page.sessions.map((session) => ({
              session,
              workspaceCwd: cwd,
            }));
            workspaceEntriesCache.set(cwd, entries);
            continue;
          }
          cwdsToFetch.push(cwd);
        }

        const useBatch =
          batchCatalogEnabled &&
          cwds.length > 1 &&
          batchUnsupportedClientRef.current !== client &&
          typeof client.listSessionsCatalog === 'function';
        const initialBatchLimit =
          batchLimitDowngradedClientRef.current === client
            ? LEGACY_CATALOG_BATCH_MAX_WORKSPACES
            : RECENT_CATALOG_BATCH_MAX_WORKSPACES;
        const shouldFetchStandalone = includeStandalone && !targeted;

        const workspaceReads = useBatch
          ? readBatchedWorkspacePages(
              client,
              cwdsToFetch,
              workspaceOptions,
              batchPageCacheRef.current,
              initialBatchLimit,
              () => {
                batchLimitDowngradedClientRef.current = client;
              },
              () => {
                batchUnsupportedClientRef.current = client;
              },
              readSingleWorkspace,
              partialScopes,
              signal,
            )
          : Promise.allSettled(cwdsToFetch.map(readSingleWorkspace)).then(
              (results) => {
                const pages = new Map<string, RecentSessionEntry[]>();
                results.forEach((result, index) => {
                  if (result.status === 'fulfilled')
                    pages.set(cwdsToFetch[index]!, result.value);
                });
                return pages;
              },
            );
        const [pages, standalone] = await Promise.all([
          workspaceReads,
          shouldFetchStandalone
            ? readStandalone().catch(() => undefined)
            : undefined,
        ]);
        if (isCancelled(signal)) return;
        for (const cwd of cwdsToFetch) {
          const rows = pages.get(cwd);
          if (rows) {
            workspaceEntriesCache.set(cwd, rows);
            freshEntries.set(cwd, rows);
          } else {
            failedScopes.add(cwd);
            partialScopes.add(cwd);
            if (!targeted) workspaceEntriesCache.delete(cwd);
          }
        }
        if (shouldFetchStandalone) {
          standaloneCacheInvalid = !standalone;
          standaloneEntriesCache = standalone ?? [];
          if (standalone) freshEntries.set(undefined, standalone);
          else partialScopes.add(undefined);
        }
        hasCompletedInitialLoad = true;
        const allEntries: RecentSessionEntry[] = [
          ...cwds.flatMap((cwd) => workspaceEntriesCache.get(cwd) ?? []),
          ...(includeStandalone ? standaloneEntriesCache : []),
        ];
        catalogStore.rememberSessionDisplayNames(
          allEntries.map((entry) => ({
            sessionId: entry.session.sessionId,
            displayName: entry.session.displayName,
            workspaceCwd: entry.workspaceCwd ?? entry.session.workspaceCwd,
          })),
        );
        for (const [cwd, rows] of freshEntries) {
          catalogStore.reconcileActiveSessions(
            rows.map(({ session }) => session),
            archiveRevisionAtStart,
            cwd,
          );
        }
        // A failed or partial page cannot disprove a visit. Keep only previously seen
        // visits from those scopes, never feeding them back into activity.
        const currentVisits = visitsRef.current;
        const partial = new Set(partialScopes);
        for (const visit of currentVisits) {
          const cwd = visit.workspaceCwd;
          if (cwd === undefined) {
            if (!includeStandalone || !shouldFetchStandalone) continue;
            if (
              standaloneEntriesCache.some(
                (entry) => entry.session.sessionId === visit.sessionId,
              )
            ) {
              excludedVisits.delete(visit);
            } else if (!partial.has(undefined) && !standaloneCacheInvalid) {
              excludedVisits.add(visit);
            }
            continue;
          }
          if (!cwds.includes(cwd)) continue;
          if (
            allEntries.some(
              (entry) =>
                entry.workspaceCwd === cwd &&
                entry.session.sessionId === visit.sessionId,
            )
          ) {
            excludedVisits.delete(visit);
          } else if (!partial.has(cwd)) {
            excludedVisits.add(visit);
          }
        }
        const standaloneRows =
          includeStandalone && !standaloneCacheInvalid
            ? standaloneEntriesCache
            : undefined;
        setCatalog((previous) => {
          const retained =
            previous.client === client && partial.size
              ? previous.entries.filter(
                  ({ workspaceCwd, session }) =>
                    partial.has(workspaceCwd) &&
                    currentVisits.some(
                      (visit) =>
                        visit.workspaceCwd === workspaceCwd &&
                        visit.sessionId === session.sessionId,
                    ) &&
                    !allEntries.some(
                      (entry) =>
                        entry.workspaceCwd === workspaceCwd &&
                        entry.session.sessionId === session.sessionId,
                    ),
                )
              : [];
          return {
            client,
            partialScopes: partial,
            standalone: standaloneRows,
            entries: [
              ...allEntries,
              ...retained.map((entry) => ({ ...entry, stale: true })),
            ],
          };
        });
        setEntries(sortRecentSessions(allEntries, sortBy));
        setFailed(failedScopes.size > 0 || standaloneCacheInvalid);
        setLoadedKey(refreshKey);
        setLoading(false);
      } finally {
        inFlight = undefined;
        lastLoadCompletedAt = Date.now();
        if (!disposed) {
          if (pendingFullReload && !isHidden()) {
            pendingFullReload = false;
            pendingDirtyWorkspaces.clear();
            void load();
          } else if (pendingDirtyWorkspaces.size > 0 && !isHidden()) {
            const nextDirty = new Set(pendingDirtyWorkspaces);
            pendingDirtyWorkspaces.clear();
            void load(nextDirty);
          } else {
            scheduleNextPoll();
          }
        }
      }
    };
    // Coalesce wakes into one follow-up. Live-state wakes leave the current
    // load intact so frequent updates cannot starve the list.
    const requestReload = (dirtyWorkspaces?: ReadonlySet<string>) => {
      if (disposed || isHidden()) return;
      if (inFlight) {
        if (dirtyWorkspaces && dirtyWorkspaces.size > 0) {
          for (const cwd of dirtyWorkspaces) {
            pendingDirtyWorkspaces.add(cwd);
          }
        } else {
          pendingFullReload = true;
        }
        return;
      }
      void load(dirtyWorkspaces);
    };
    reloadRequestRef.current = requestReload;
    const onVisibilityChange = () => {
      if (disposed) return;
      if (isHidden()) {
        clearTimer();
        inFlight?.abort();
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
      inFlight?.abort();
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
    groupByParent,
    sortBy,
    shouldLoad,
    expanded,
    refreshPaused,
    daemonAvailable,
    currentSessionId,
    refreshKey,
    standaloneMutationKey,
    retry,
  ]);

  useEffect(() => {
    if (lastLiveStateTokenRef.current === liveStateChangeToken) return;
    lastLiveStateTokenRef.current = liveStateChangeToken;
    const dirtyWorkspaces = consumeLiveStateDirtyWorkspaces?.();
    reloadRequestRef.current?.(dirtyWorkspaces);
  }, [liveStateChangeToken, consumeLiveStateDirtyWorkspaces]);

  useEffect(() => {
    if (
      !includeStandalone ||
      !daemonAvailable ||
      catalog.client !== client ||
      !catalog.partialScopes?.has(undefined) ||
      visits.length === 0
    )
      return;
    const known =
      resolvedStandalone.client === client
        ? resolvedStandalone.sessions
        : undefined;
    const missing = visits.filter(
      (visit) =>
        visit.workspaceCwd === undefined &&
        !excludedVisits.has(visit) &&
        !rawEntries.some(
          (entry) =>
            entry.workspaceCwd === undefined &&
            entry.session.sessionId === visit.sessionId,
        ) &&
        !known?.has(visit.sessionId),
    );
    if (missing.length === 0) return;
    let cancelled = false;
    void Promise.all(
      missing.map(
        async (
          visit,
        ): Promise<readonly [string, DaemonSessionSummary | null]> => {
          if (typeof client.getStandaloneSession !== 'function') {
            return [visit.sessionId, null] as const;
          }
          try {
            const lookup = await client.getStandaloneSession(visit.sessionId);
            const session =
              lookup &&
              'sourceType' in lookup &&
              lookup.sourceType === 'standalone'
                ? (lookup as DaemonSessionSummary)
                : null;
            return [visit.sessionId, session] as const;
          } catch {
            return [visit.sessionId, null] as const;
          }
        },
      ),
    ).then((entries) => {
      if (cancelled) return;
      setResolvedStandalone((previous) => {
        const sessions = new Map(
          previous.client === client ? previous.sessions : undefined,
        );
        let changed = false;
        for (const [sessionId, session] of entries) {
          if (!sessions.has(sessionId)) {
            sessions.set(sessionId, session);
            changed = true;
          }
        }
        return changed ? { client, sessions } : previous;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    includeStandalone,
    daemonAvailable,
    client,
    catalog.client,
    catalog.partialScopes,
    rawEntries,
    visits,
    resolvedStandalone,
  ]);

  const inScope = (entry: RecentSessionEntry) =>
    catalog.client === client &&
    isRecentEntryInScope(entry, client, includeStandalone, workspaceCwds);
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
  const renderRow = (entry: RecentSessionEntry, key: string) => {
    const content = renderSession(entry, isAmbiguousEntry(entry));
    return {
      entry,
      key,
      node:
        isValidElement(content) && content.type !== Fragment
          ? cloneElement(
              content as ReactElement<{ 'data-focus-key'?: string }>,
              { 'data-focus-key': key },
            )
          : content,
    };
  };
  const visibleWorkspaceRows = useVisibleWorkspaceRows(
    supplemental ? workspaceListRef : undefined,
  );
  const candidates = visited
    ? visits.map((visit) => {
        const { sessionId, workspaceCwd } = visit;
        let listed: RecentSessionEntry | undefined = rawEntries.find(
          (entry) =>
            entry.workspaceCwd === workspaceCwd &&
            entry.session.sessionId === sessionId,
        );
        if (
          !listed &&
          workspaceCwd === undefined &&
          includeStandalone &&
          catalog.client === client &&
          resolvedStandalone.client === client &&
          !excludedVisits.has(visit)
        ) {
          const session = resolvedStandalone.sessions.get(sessionId);
          if (session) {
            listed = { workspaceCwd: undefined, session, stale: true };
          }
        }
        if (
          listed ||
          !workspaceCwd ||
          catalog.client !== client ||
          !workspaceCwds.has(workspaceCwd) ||
          excludedVisits.has(visit) ||
          !catalog.partialScopes?.has(workspaceCwd)
        )
          return listed;
        const session = getSessionCatalogStore(client)
          .peekWorkspaceSessions(workspaceCwd, sessionId)
          .find((row) => row.sessionId === sessionId);
        return session && { workspaceCwd, session, stale: true };
      })
    : entries;
  const renderableRows = [];
  for (const entry of candidates) {
    if (
      !entry ||
      !inScope(entry) ||
      (visited && !isRecentSession(entry.session, true))
    )
      continue;
    const key = JSON.stringify([entry.workspaceCwd, entry.session.sessionId]);
    if (
      visibleWorkspaceRows?.has(key) &&
      !(editingRecent && isEditingSession?.(entry.session, entry.workspaceCwd))
    )
      continue;
    const row = renderRow(entry, key);
    if (row.node !== null) renderableRows.push(row);
    if (
      renderableRows.length === LIMIT ||
      (!expanded && renderableRows.length > 0)
    )
      break;
  }
  const partitionedRows = partitionWorkingEntries(
    renderableRows,
    (row) =>
      row.entry.workspaceCwd === undefined
        ? row.entry.session
        : { ...row.entry.session, workspaceCwd: row.entry.workspaceCwd },
    {
      enabled: foldWorking && !selectionMode && !visited,
      getScope: (row) => row.entry.workspaceCwd,
      getExtraFamilyMembers: (row) =>
        familyChildrenByKey.get(
          JSON.stringify([row.entry.workspaceCwd, row.entry.session.sessionId]),
        ),
      isCurrentSession: (session) =>
        isCurrentSession
          ? isCurrentSession(session, session.workspaceCwd)
          : currentSessionId !== undefined &&
            session.sessionId === currentSessionId,
      isSessionUnread: isSessionUnread
        ? (session) => isSessionUnread(session, session.workspaceCwd)
        : undefined,
      isEditingSession: isEditingSession
        ? (session) => isEditingSession(session, session.workspaceCwd)
        : undefined,
    },
  );
  const activeRows = partitionedRows.active;
  const workingRows = partitionedRows.working;
  const editingRowIndex =
    editingRecent && isEditingSession
      ? activeRows.findIndex((row) => {
          const entry = row.entry;
          const session =
            entry.workspaceCwd === undefined ||
            entry.session.workspaceCwd === entry.workspaceCwd
              ? entry.session
              : { ...entry.session, workspaceCwd: entry.workspaceCwd };
          return isEditingSession(session, session.workspaceCwd);
        })
      : -1;
  const previewLimit =
    editingRowIndex >= visibleCount ? editingRowIndex + 1 : visibleCount;
  const rows = supplemental ? activeRows.slice(0, previewLimit) : activeRows;
  const showEmpty = !loading && !failed && renderableRows.length === 0;
  const sectionLabel = t(
    visited ? 'sidebar.recentlyVisited' : 'sidebar.recentActivity',
  );
  const sectionRef = useRef<HTMLElement | null>(null);
  const focusedControlRef = useRef<{
    key: string;
    element: HTMLElement;
  } | null>(null);
  const pendingRevealFocusRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const focused = focusedControlRef.current;
    if (!focused || focused.element.isConnected) return;
    focusedControlRef.current = null;
    const pendingRevealKey = pendingRevealFocusRef.current;
    pendingRevealFocusRef.current = null;
    const section = sectionRef.current;
    const list = workspaceListRef?.current;
    const root = (section ?? list)?.getRootNode();
    if (!root || !isFocusUnclaimed(root)) return;
    const restoreKey =
      focused.key === 'show-all' && pendingRevealKey
        ? pendingRevealKey
        : focused.key;
    const target = section
      ? ([...section.querySelectorAll<HTMLElement>('[data-focus-key]')].find(
          (candidate) => candidate.dataset.focusKey === restoreKey,
        ) ??
        section.querySelector<HTMLElement>('[data-focus-key="toggle"]') ??
        section)
      : list?.parentElement?.querySelector<HTMLElement>(
          '[data-session-view-header] button',
        );
    target?.focus();
  });
  if (supplemental && !failed && !renderableRows.length) return null;
  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-label={sectionLabel}
      data-testid="recent-sessions"
      onFocus={(event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const key =
          target.closest<HTMLElement>('[data-focus-key]')?.dataset.focusKey;
        focusedControlRef.current = key ? { key, element: target } : null;
      }}
      onBlur={(event) => {
        if (getShadowAwareActiveElement(event.currentTarget) !== event.target) {
          focusedControlRef.current = null;
        }
      }}
    >
      {supplemental && (
        <div className={styles.projectsHeader} data-has-actions="true">
          <button
            className={styles.projectsHeaderToggle}
            type="button"
            data-focus-key="toggle"
            aria-expanded={expanded}
            onClick={() =>
              setExpanded((value) => {
                writeWorkspaceExpanded('recent-sessions', !value);
                return !value;
              })
            }
          >
            <span>{sectionLabel}</span>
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
              data-focus-key="new-task"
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
      )}
      {expanded && (
        <SessionList
          className={styles.pinnedSessionList}
          scope={`${view}:${sortBy}`}
        >
          {showEmpty && (
            <div
              role="status"
              className="px-3 py-1 text-xs text-muted-foreground"
            >
              {t('sidebar.noSessions')}
            </div>
          )}
          {failed && (
            <button
              className={styles.retry}
              type="button"
              data-focus-key="retry"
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
          {rows.map((row) => (
            <Fragment key={row.key}>{row.node}</Fragment>
          ))}
          {activeRows.length > rows.length && (
            <button
              type="button"
              className={styles.showAllSessions}
              data-focus-key="show-all"
              onClick={() => {
                const nextVisibleCount = Math.max(
                  visibleCount + SIDEBAR_SESSION_EXPAND_STEP,
                  rows.length + SIDEBAR_SESSION_EXPAND_STEP,
                );
                if (activeRows.length <= nextVisibleCount) {
                  pendingRevealFocusRef.current =
                    activeRows[rows.length]?.key ?? null;
                }
                setVisibleCount((count) =>
                  Math.max(
                    count + SIDEBAR_SESSION_EXPAND_STEP,
                    rows.length + SIDEBAR_SESSION_EXPAND_STEP,
                  ),
                );
              }}
            >
              {t('sidebar.showMoreSessions', {
                count: Math.min(
                  SIDEBAR_SESSION_EXPAND_STEP,
                  activeRows.length - rows.length,
                ),
              })}
            </button>
          )}
          <WorkingSessionsFold
            scopeId="recent"
            count={partitionedRows.workingRootCount}
            itemCount={workingRows.length}
            expanded={workingFold.expanded}
            onToggle={workingFold.toggle}
            limitSessions={supplemental}
            renderChildren={(limit) =>
              workingRows
                .slice(0, limit)
                .map((row) => <Fragment key={row.key}>{row.node}</Fragment>)
            }
          />
        </SessionList>
      )}
    </section>
  );
}
