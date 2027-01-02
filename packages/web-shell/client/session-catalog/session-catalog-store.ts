import {
  DaemonUnavailableError,
  isDaemonUnavailableError,
} from '../daemon/availability.js';
import type {
  DaemonClient,
  DaemonSessionLiveState,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  applyOptimisticCreatedSessionToPage,
  buildOptimisticCreatedSession,
  selectOptimisticCreatedEntries,
  SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
  type OptimisticCreatedSessionInput,
} from './session-catalog-optimistic.js';

export {
  SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
  type OptimisticCreatedSessionInput,
};

import { sessionFamilyEntries } from '../components/sidebar/session-family-time.js';
import { WEB_SHELL_SESSION_SOURCE_TYPE } from '../constants/sessions.js';
import {
  hasCachedListingPage,
  isDefaultCatalogRow,
  isFreshLandedPage,
  isFreshRevisionEntry,
  isListingHeadOptions,
  listingScopeTier,
} from './session-catalog-listing.js';

export type SessionCatalogRouteKind = 'legacy' | 'qualified';

// Bound how long a live-state catalogVersion confirmation may extend a page's
// freshness past its fetch time so periodic catalog refreshes still detect
// external disk changes that never advance the bridge revision.
const LIVE_STATE_CATALOG_VERIFIED_MAX_AGE_MS = 25_000;

export type SessionCatalogRouteCapabilities = {
  features?: readonly string[];
  workspaces?: readonly { cwd: string; trusted: boolean }[];
};

function normalizeWorkspaceRouteCwd(cwd: string): string {
  const slashes = cwd.replace(/\\/g, '/');
  if (slashes.length <= 1) return slashes;
  if (/^[A-Za-z]:\/$/.test(slashes)) return slashes;
  return slashes.replace(/\/+$/, '');
}

export function resolveSessionCatalogRouteKind(
  client: Pick<DaemonClient, 'workspaceByCwd'> | undefined,
  capabilities?: SessionCatalogRouteCapabilities,
  workspaceCwd?: string,
): SessionCatalogRouteKind {
  if (
    !capabilities?.features?.includes('workspace_qualified_rest_core') ||
    typeof client?.workspaceByCwd !== 'function' ||
    typeof workspaceCwd !== 'string' ||
    workspaceCwd.length === 0
  ) {
    return 'legacy';
  }
  const normalized = normalizeWorkspaceRouteCwd(workspaceCwd);
  const trusted = capabilities.workspaces?.some(
    (entry) =>
      entry?.trusted === true &&
      typeof entry.cwd === 'string' &&
      normalizeWorkspaceRouteCwd(entry.cwd) === normalized,
  );
  return trusted === true ? 'qualified' : 'legacy';
}

export interface SessionCatalogQuery {
  routeKind: SessionCatalogRouteKind;
  workspaceCwd: string;
  options: DaemonSessionListPageOptions;
}

export function isCompatibleWorkspaceOptions(
  candidate: DaemonSessionListPageOptions,
  options: DaemonSessionListPageOptions,
): boolean {
  if (candidate.cursor !== undefined) return false;
  if (
    (candidate.archiveState ?? 'active') !== (options.archiveState ?? 'active')
  ) {
    return false;
  }
  if ((candidate.group ?? null) !== (options.group ?? null)) return false;
  if ((candidate.view ?? null) !== (options.view ?? null)) return false;
  if ((candidate.sortBy ?? null) !== (options.sortBy ?? null)) return false;
  if ((candidate.groupByParent ?? false) !== (options.groupByParent ?? false))
    return false;
  if ((candidate.sourceType ?? null) !== (options.sourceType ?? null)) {
    return false;
  }
  if ((candidate.sourceId ?? null) !== (options.sourceId ?? null)) {
    return false;
  }
  if ((candidate.parentSessionId ?? null) !== (options.parentSessionId ?? null))
    return false;
  if ((candidate.liveOnly ?? false) !== (options.liveOnly ?? false)) {
    return false;
  }
  return (candidate.pageSize ?? 0) >= (options.pageSize ?? 0);
}

export interface SessionCatalogSnapshot {
  page?: DaemonSessionListPage;
  loading: boolean;
  stale: boolean;
  error?: Error;
  updatedAt?: number;
  /**
   * When live-state last patched this page in place. The commit stamp
   * (updatedAt) does not advance on a live-state patch, so freshness checks
   * that must honour volatile permission/error state compare against this too.
   */
  liveStateAppliedAt?: number;
}

export interface SessionCatalogSubscriptionOptions {
  autoLoad?: boolean;
  maxAgeMs?: number;
  pollIntervalMs?: number;
  /**
   * Keep a landed page out of workspace-wide staged re-reads. A cursor chain
   * grows one page per reconcile, and every new page subscribes with an
   * interactive refresh request; without this, each stage re-fetches every
   * page the chain already landed, so reaching page N costs N(N+1)/2 reads.
   * Invalidation still re-reads the page.
   */
  excludeFromStagedRefresh?: boolean;
}

type RequestPriority = 'interactive' | 'initial' | 'poll';

interface Subscriber {
  listener: () => void;
  autoLoad: boolean;
  pollIntervalMs?: number;
  excludeFromStagedRefresh: boolean;
}

interface Waiter {
  revision: number;
  mode: 'direct' | 'live' | 'interactive-live';
  resolve: (page: DaemonSessionListPage) => void;
  reject: (error: Error) => void;
}

interface QueueJob {
  entry: CatalogEntry;
  priority: number;
  background: boolean;
  sequence: number;
  staged?: {
    revision: number;
    resolve: (page: DaemonSessionListPage) => void;
    reject: (error: Error) => void;
  };
}

interface CatalogEntry {
  key: string;
  query: SessionCatalogQuery;
  snapshot: SessionCatalogSnapshot;
  subscribers: Set<Subscriber>;
  desiredRevision: number;
  acceptedRevision: number;
  runningRevision?: number;
  runningRequest?: number;
  runningPromise?: Promise<void>;
  runningStaged?: boolean;
  queuedJob?: QueueJob;
  trailingPriority?: number;
  trailingBackground?: boolean;
  waiters: Waiter[];
  retryAt?: number;
  invalidated: boolean;
  /** Last `invalidateWorkspace` has not landed here yet (mutations, not polls). */
  contentInvalidated: boolean;
  liveStateCatalogVerifiedAt?: number;
  lastCommittedSeq?: number;
  loadedRequest?: number;
  stagedRequest?: number;
  stagedArchiveRevision?: number;
  pollTimer?: ReturnType<typeof setTimeout>;
  nextPollAt?: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

interface StagedCatalogPage {
  key: string;
  revision: number;
  page: DaemonSessionListPage;
}

export interface StagedWorkspaceSessionCatalog {
  workspaceCwd: string;
  pages: StagedCatalogPage[];
  complete: boolean;
}

interface PeekCandidate {
  /** Source entry retained for its commit-sequence and health rank. */
  entry: CatalogEntry;
  summary: DaemonSessionSummary;
}

/**
 * sessionId index over every cached page. Validated by snapshot identity on
 * each peek, so whichever code path replaces a snapshot or adds/removes an
 * entry invalidates it without a version counter.
 */
interface PeekIndex {
  sources: Array<{ entry: CatalogEntry; snapshot: SessionCatalogSnapshot }>;
  bySessionId: Map<string, PeekCandidate[]>;
}

const PRIORITY: Record<RequestPriority, number> = {
  interactive: 0,
  initial: 1,
  poll: 2,
};

export const SESSION_CATALOG_ERROR_RETRY_MS = 30_000;
export const SESSION_CATALOG_RETENTION_MS = 30_000;
export const SESSION_CATALOG_TRAILING_REFRESH_MS = 2_000;

const EMPTY_SNAPSHOT: SessionCatalogSnapshot = {
  loading: false,
  stale: true,
};

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function getSessionCatalogQueryKey(query: SessionCatalogQuery): string {
  const options = query.options;
  return JSON.stringify([
    query.routeKind,
    query.workspaceCwd,
    options?.sortBy ?? 'updatedAt',
    options?.groupByParent ?? false,
    options?.pageSize ?? null,
    options?.cursor ?? null,
    options?.archiveState ?? null,
    options?.view ?? null,
    options?.group ?? null,
    options?.parentSessionId ?? null,
    options?.sourceType ?? null,
    options?.sourceId ?? null,
    options?.liveOnly ?? null,
  ]);
}

function hasAutoLoadSubscriber(entry: CatalogEntry): boolean {
  return Array.from(entry.subscribers).some(
    (subscriber) => subscriber.autoLoad,
  );
}

/**
 * A landed page every subscriber agreed to retain. Skipping it leaves the
 * snapshot untouched rather than marking it stale, which would otherwise arm
 * an autoLoad re-read on the next subscribe and reintroduce the same storm.
 * `stale` alone covers invalidation: every path that sets `invalidated` also
 * marks the snapshot stale, and both clears happen together on commit.
 */
function retainsLandedStagedPage(entry: CatalogEntry): boolean {
  return (
    entry.snapshot.page !== undefined &&
    !entry.snapshot.stale &&
    !entry.snapshot.loading &&
    entry.waiters.length === 0 &&
    entry.subscribers.size > 0 &&
    Array.from(entry.subscribers).every(
      (subscriber) => subscriber.excludeFromStagedRefresh,
    )
  );
}

// Keep live reordering consistent with the requested server sort and cursor.
function getSessionActivityTime(
  session: DaemonSessionSummary,
  sortBy?: DaemonSessionListPageOptions['sortBy'],
): number {
  const time = Date.parse(
    (sortBy === 'recencyAt' ? session.recencyAt : session.updatedAt) ??
      session.createdAt ??
      '',
  );
  return Number.isFinite(time) ? time : 0;
}

function compareSessionsByActivity(
  organized: boolean,
  a: DaemonSessionSummary,
  b: DaemonSessionSummary,
  sortBy?: 'updatedAt' | 'recencyAt',
): number {
  if (organized) {
    const byPinned = Number(b.isPinned === true) - Number(a.isPinned === true);
    if (byPinned !== 0) return byPinned;
  }
  const byTime =
    getSessionActivityTime(b, sortBy) - getSessionActivityTime(a, sortBy);
  if (byTime !== 0) return byTime;
  return a.sessionId.localeCompare(b.sessionId);
}

// Only cursor-less, non-archived pages own an activity reorder: an archived
// page never accepts a live activity stamp, and a cursored page's rows are
// fenced by the cursor boundary, so a fresher row belongs to an earlier page.
function ownsActivityReorder(entry: CatalogEntry): boolean {
  return (
    entry.query.options.archiveState !== 'archived' &&
    entry.query.options.cursor === undefined
  );
}

function liveSessionSnapshotsEqual(
  previous: ReadonlyMap<string, DaemonSessionLiveState>,
  next: ReadonlyMap<string, DaemonSessionLiveState>,
): boolean {
  if (previous.size !== next.size) return false;
  for (const [sessionId, session] of next) {
    const prior = previous.get(sessionId);
    if (
      !prior ||
      prior.clientCount !== session.clientCount ||
      prior.hasActivePrompt !== session.hasActivePrompt ||
      prior.activeWorkState !== session.activeWorkState ||
      prior.hasRunningBackgroundTasks !== session.hasRunningBackgroundTasks ||
      JSON.stringify(prior.backgroundTurn) !==
        JSON.stringify(session.backgroundTurn) ||
      JSON.stringify(prior.retryStatus) !==
        JSON.stringify(session.retryStatus) ||
      prior.isWaitingForPermission !== session.isWaitingForPermission ||
      prior.isWaitingForUserQuestion !== session.isWaitingForUserQuestion ||
      prior.hasTurnError !== session.hasTurnError ||
      prior.updatedAt !== session.updatedAt ||
      prior.recencyAt !== session.recencyAt
    ) {
      return false;
    }
  }
  return true;
}

function getPollInterval(entry: CatalogEntry): number | undefined {
  let interval: number | undefined;
  for (const subscriber of entry.subscribers) {
    const candidate = subscriber.pollIntervalMs;
    if (candidate === undefined || candidate <= 0) continue;
    interval =
      interval === undefined ? candidate : Math.min(interval, candidate);
  }
  return interval;
}

const MAX_KNOWN_SESSION_DISPLAY_NAMES = 500;
const MAX_SESSION_VISIBILITY_MARKS = 10_000;

export class SessionCatalogStore {
  private readonly entries = new Map<string, CatalogEntry>();
  private peekIndex: PeekIndex | null = null;
  /**
   * Bounded title memory keyed by workspace+session and by session id alone.
   * Retains titles from non-catalog lists (Recent, Search, archived pages > 1,
   * Overview) and evicted catalog pages so switching into a known session does
   * not fall back to a placeholder while `/load` is in flight.
   */
  private readonly knownDisplayNamesByWorkspace = new Map<string, string>();
  private readonly knownDisplayNamesBySessionId = new Map<string, string>();
  private readonly deletedSessionIdsByWorkspace = new Map<string, true>();
  private readonly deletedSessionIds = new Map<string, true>();
  private readonly deletedStandaloneSessionIds = new Map<string, true>();
  private readonly archivedSessionIdsByWorkspace = new Map<string, number>();
  private readonly archivedSessionIds = new Map<string, number>();
  private archiveMarkRevision = 0;
  /**
   * Prompt-derived titles for sessions whose rename has not landed yet.
   * Applied to every published page so periodic and in-flight catalog reads
   * cannot surface the session-id fallback first.
   */
  private readonly pendingSessionTitles = new Map<
    string,
    Map<string, string>
  >();
  private readonly queue: QueueJob[] = [];
  private readonly trailingRefreshTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly createdSyncPendingWorkspaces = new Set<string>();
  private readonly liveStateWorkspaceUsers = new Map<string, number>();
  private liveStateWorkspaceVersion = 0;
  private disposeGeneration = 0;
  private readonly liveStateWorkspaceListeners = new Set<() => void>();
  private readonly liveStateWorkspaceRefreshRequests = new Map<
    string,
    'interactive' | 'invalidated'
  >();
  private readonly liveStateWakeHandlers = new Set<
    (workspaceCwd: string, bypassRetry?: boolean) => void
  >();
  private liveStateActivitySequence = 0;
  private readonly liveStatePendingActivity = new Map<
    string,
    Map<string, number>
  >();
  private readonly liveStateFailureStreaks = new Map<string, number>();
  private readonly liveStateErrors = new Map<string, Error>();
  private liveStateErrorsSnapshot: ReadonlyMap<string, Error> = new Map();
  private readonly liveStateErrorListeners = new Set<() => void>();
  private liveSessionRevision = 0;
  private readonly liveSessionRevisions = new Map<string, number>();
  private readonly liveSessionRequestTimes = new Map<string, number>();
  private readonly liveSessionsByWorkspace = new Map<
    string,
    ReadonlyMap<string, DaemonSessionLiveState>
  >();
  private readonly liveSessionListeners = new Map<string, Set<() => void>>();
  private readonly liveSessionObservationListeners = new Map<
    string,
    Set<() => void>
  >();
  private readonly workspacePageListeners = new Map<string, Set<() => void>>();
  private readonly catalogPageListeners = new Set<() => void>();
  private catalogRevision = 0;
  private commitSeq = 0;
  private activeRequests = 0;
  private activeBackgroundRequests = 0;
  private queueSequence = 0;
  private visibilityListening = false;
  private paused = false;
  private statusSurfaceVisibleSince = 0;

  constructor(private readonly client: DaemonClient) {}

  /**
   * Records when the closed-Activity surface last became visible. Retained
   * pages are fresh from `max(updatedAt, liveStateAppliedAt) >= visibleSince`,
   * so an agreeing live-state pass only needs to wake subscribers when it
   * flips a page from stale to fresh across this boundary.
   */
  noteStatusSurfaceVisible(visibleSince: number): void {
    if (visibleSince > this.statusSurfaceVisibleSince) {
      this.statusSurfaceVisibleSince = visibleSince;
    }
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      for (const timer of this.trailingRefreshTimers.values())
        clearTimeout(timer);
      this.trailingRefreshTimers.clear();
      this.createdSyncPendingWorkspaces.clear();
    }
    for (const entry of this.entries.values()) {
      this.clearPollTimer(entry);
      if (paused || entry.subscribers.size === 0) continue;
      entry.retryAt = undefined;
      if (this.isWorkspaceLiveStateEnabled(entry.query.workspaceCwd)) {
        this.requestLiveStateRefresh(entry.query.workspaceCwd, 'interactive');
      } else if (
        hasAutoLoadSubscriber(entry) ||
        getPollInterval(entry) !== undefined
      ) {
        // Recovery must not reuse a read started before the outage.
        if (entry.runningRevision !== undefined) entry.desiredRevision += 1;
        this.requestBackground(entry, 'initial');
      }
    }
    if (!paused) this.drainQueue();
  }

  getSnapshot(query: SessionCatalogQuery): SessionCatalogSnapshot {
    return this.getOrCreateEntry(query).snapshot;
  }

  private rememberBounded<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_KNOWN_SESSION_DISPLAY_NAMES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private rememberVisibilityMark<T>(
    map: Map<string, T>,
    key: string,
    value: T,
  ): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_SESSION_VISIBILITY_MARKS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private patchSessionsInWorkspace(
    workspaceCwd: string,
    sessionIds: ReadonlySet<string>,
    isArchived: boolean,
  ): boolean {
    let patched = false;
    const normalizedWorkspaceCwd = normalizeWorkspaceRouteCwd(workspaceCwd);
    for (const entry of this.entries.values()) {
      if (
        normalizeWorkspaceRouteCwd(entry.query.workspaceCwd) !==
        normalizedWorkspaceCwd
      ) {
        continue;
      }
      const page = entry.snapshot.page;
      if (!page) continue;
      let changed = false;
      const sessions = page.sessions.map((session) => {
        const sessionMatches =
          !session.workspaceCwd ||
          normalizeWorkspaceRouteCwd(session.workspaceCwd) ===
            normalizedWorkspaceCwd;
        if (
          sessionMatches &&
          sessionIds.has(session.sessionId) &&
          Boolean(session.isArchived) !== isArchived
        ) {
          changed = true;
          return {
            ...session,
            workspaceCwd: session.workspaceCwd || normalizedWorkspaceCwd,
            isArchived,
          };
        }
        return session;
      });
      if (!changed) continue;
      patched = true;
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: { ...page, sessions },
      });
    }
    return patched;
  }

  rememberSessionDisplayName(
    sessionId: string,
    displayName: string | undefined,
    workspaceCwd?: string,
  ): void {
    if (!sessionId || !displayName?.trim()) return;
    if (workspaceCwd) {
      this.rememberBounded(
        this.knownDisplayNamesByWorkspace,
        `${workspaceCwd}\0${sessionId}`,
        displayName,
      );
    }
    this.rememberBounded(
      this.knownDisplayNamesBySessionId,
      sessionId,
      displayName,
    );
  }

  rememberSessionDisplayNames(
    sessions: readonly {
      sessionId: string;
      displayName?: string;
      workspaceCwd?: string;
    }[],
    fallbackWorkspaceCwd?: string,
  ): void {
    for (const session of sessions) {
      this.rememberSessionDisplayName(
        session.sessionId,
        session.displayName,
        session.workspaceCwd ?? fallbackWorkspaceCwd,
      );
    }
  }

  /**
   * Reads a display name the catalog already holds for a session, scheduling
   * nothing. A history session's name may arrive only after `/load` settles on
   * older daemons, so the header seeds the title from this cache instead of
   * waiting for a round-trip.
   */
  peekSessionDisplayName(
    sessionId: string,
    workspaceCwd: string | undefined,
  ): string | undefined {
    if (!workspaceCwd) return undefined;
    let displayName: string | undefined;
    let updatedAt = -Infinity;
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      const name = entry.snapshot.page?.sessions.find(
        // A page can hold sessions from another workspace (the daemon merges
        // live runtime state), so match the row's workspace too, not just the
        // entry's.
        (session) =>
          session.sessionId === sessionId &&
          (!session.workspaceCwd || session.workspaceCwd === workspaceCwd),
      )?.displayName;
      const candidateUpdatedAt = entry.snapshot.updatedAt ?? 0;
      if (name?.trim() && candidateUpdatedAt >= updatedAt) {
        displayName = name;
        updatedAt = candidateUpdatedAt;
      }
    }
    if (displayName) return displayName;
    return this.knownDisplayNamesByWorkspace.get(
      `${workspaceCwd}\0${sessionId}`,
    );
  }

  /**
   * Like `peekSessionDisplayName`, but also resolves sessions without a
   * workspace scope (e.g. Live sessions where `connection.workspaceCwd` is
   * omitted) by falling back to the cross-workspace summary / title memory.
   */
  peekKnownSessionDisplayName(
    sessionId: string,
    workspaceCwd: string | undefined,
  ): string | undefined {
    if (workspaceCwd) {
      return this.peekSessionDisplayName(sessionId, workspaceCwd);
    }
    const summaryName = this.peekSessionSummary(sessionId)?.displayName;
    if (summaryName?.trim()) return summaryName;
    return this.knownDisplayNamesBySessionId.get(sessionId);
  }

  /**
   * Reads a session summary the catalog already holds, scheduling nothing.
   * Prefers `preferredWorkspaceCwd` and falls back across cached workspaces so
   * cross-workspace parent lookups resolve without extra fetches. Within each
   * bucket, pages rank by last server/metadata commit sequence first: a
   * retained page is last-known-good even when its latest refresh failed, so
   * neither an in-flight `stale` mark nor a retained `error` may demote a
   * fresher commit. Health and `updatedAt` only break ties within the same
   * commit sequence.
   */
  peekSessionSummary(
    sessionId: string,
    preferredWorkspaceCwd?: string,
  ): DaemonSessionSummary | undefined {
    interface Ranked {
      summary: DaemonSessionSummary;
      healthy: boolean;
      commitSeq: number;
      updatedAt: number;
    }
    let preferred: Ranked | undefined;
    let fallback: Ranked | undefined;
    const outranks = (candidate: Ranked, best: Ranked | undefined): boolean =>
      !best ||
      candidate.commitSeq > best.commitSeq ||
      (candidate.commitSeq === best.commitSeq &&
        (candidate.healthy !== best.healthy
          ? candidate.healthy
          : candidate.updatedAt >= best.updatedAt));
    for (const candidate of this.peekIndexFor().get(sessionId) ?? []) {
      const { entry, summary } = candidate;
      if (this.isSessionDeleted(sessionId, entry.query.workspaceCwd)) continue;
      const ranked: Ranked = {
        summary,
        // The entry remains the source of truth for ranking mutations: its
        // snapshot is checked for replacement by the index guard, while
        // lastCommittedSeq is always read at this exact moment.
        healthy: entry.snapshot.error === undefined,
        commitSeq: entry.lastCommittedSeq ?? 0,
        updatedAt: entry.snapshot.updatedAt ?? 0,
      };
      if (
        preferredWorkspaceCwd &&
        normalizeWorkspaceRouteCwd(entry.query.workspaceCwd) ===
          normalizeWorkspaceRouteCwd(preferredWorkspaceCwd)
      ) {
        if (outranks(ranked, preferred)) preferred = ranked;
      } else if (outranks(ranked, fallback)) {
        fallback = ranked;
      }
    }
    return (preferred ?? fallback)?.summary;
  }

  markSessionsDeleted(
    sessionIds: readonly string[],
    workspaceCwd?: string,
  ): void {
    let changed = false;
    const scopedWorkspaceCwd = workspaceCwd
      ? normalizeWorkspaceRouteCwd(workspaceCwd)
      : undefined;
    for (const rawId of sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId) continue;
      if (scopedWorkspaceCwd) {
        const key = `${scopedWorkspaceCwd}\0${sessionId}`;
        if (!this.deletedSessionIdsByWorkspace.has(key)) {
          changed = true;
        }
        this.rememberVisibilityMark(
          this.deletedSessionIdsByWorkspace,
          key,
          true,
        );
        this.knownDisplayNamesByWorkspace.delete(key);
      } else {
        if (!this.deletedSessionIds.has(sessionId)) {
          changed = true;
        }
        this.rememberVisibilityMark(this.deletedSessionIds, sessionId, true);
        this.knownDisplayNamesBySessionId.delete(sessionId);
      }
    }
    if (!changed) return;
    if (scopedWorkspaceCwd) {
      this.notifyWorkspacePageListeners(scopedWorkspaceCwd);
      return;
    }
    this.catalogRevision += 1;
    for (const listener of [...this.catalogPageListeners]) {
      listener();
    }
  }

  markStandaloneSessionsDeleted(sessionIds: readonly string[]): void {
    let changed = false;
    for (const rawId of sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId) continue;
      if (!this.deletedStandaloneSessionIds.has(sessionId)) changed = true;
      this.rememberVisibilityMark(
        this.deletedStandaloneSessionIds,
        sessionId,
        true,
      );
    }
    if (!changed) return;
    this.catalogRevision += 1;
    for (const listener of [...this.catalogPageListeners]) listener();
  }

  isSessionDeleted(sessionId: string, workspaceCwd?: string): boolean {
    if (!sessionId) return false;
    if (this.deletedSessionIds.has(sessionId)) return true;
    if (workspaceCwd) {
      return this.deletedSessionIdsByWorkspace.has(
        `${normalizeWorkspaceRouteCwd(workspaceCwd)}\0${sessionId}`,
      );
    }
    return this.deletedStandaloneSessionIds.has(sessionId);
  }

  private notifySessionVisibilityChanged(workspaceCwd?: string): void {
    if (workspaceCwd) {
      this.notifyWorkspacePageListeners(workspaceCwd);
      return;
    }
    this.catalogRevision += 1;
    for (const listener of [...this.catalogPageListeners]) listener();
  }

  markSessionsArchived(
    sessionIds: readonly string[],
    workspaceCwd?: string,
  ): void {
    let changed = false;
    const scopedWorkspaceCwd = workspaceCwd
      ? normalizeWorkspaceRouteCwd(workspaceCwd)
      : undefined;
    const workspaceSessionIds = new Set<string>();
    for (const rawId of sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId) continue;
      if (scopedWorkspaceCwd) {
        const key = `${scopedWorkspaceCwd}\0${sessionId}`;
        if (!this.archivedSessionIdsByWorkspace.has(key)) changed = true;
        this.rememberVisibilityMark(
          this.archivedSessionIdsByWorkspace,
          key,
          ++this.archiveMarkRevision,
        );
        workspaceSessionIds.add(sessionId);
      } else {
        if (!this.archivedSessionIds.has(sessionId)) changed = true;
        this.rememberVisibilityMark(
          this.archivedSessionIds,
          sessionId,
          ++this.archiveMarkRevision,
        );
      }
    }
    if (
      scopedWorkspaceCwd &&
      workspaceSessionIds.size > 0 &&
      this.patchSessionsInWorkspace(
        scopedWorkspaceCwd,
        workspaceSessionIds,
        true,
      )
    ) {
      changed = true;
    }
    if (changed) this.notifySessionVisibilityChanged(scopedWorkspaceCwd);
  }

  unmarkSessionsArchived(
    sessionIds: readonly string[],
    workspaceCwd?: string,
  ): void {
    let changed = false;
    const scopedWorkspaceCwd = workspaceCwd
      ? normalizeWorkspaceRouteCwd(workspaceCwd)
      : undefined;
    const workspaceSessionIds = new Set<string>();
    for (const rawId of sessionIds) {
      const sessionId = rawId.trim();
      if (!sessionId) continue;
      if (scopedWorkspaceCwd) {
        if (
          this.archivedSessionIdsByWorkspace.delete(
            `${scopedWorkspaceCwd}\0${sessionId}`,
          )
        ) {
          changed = true;
        }
        workspaceSessionIds.add(sessionId);
      } else if (this.archivedSessionIds.delete(sessionId)) {
        changed = true;
      }
    }
    if (
      scopedWorkspaceCwd &&
      workspaceSessionIds.size > 0 &&
      this.patchSessionsInWorkspace(
        scopedWorkspaceCwd,
        workspaceSessionIds,
        false,
      )
    ) {
      changed = true;
    }
    if (changed) this.notifySessionVisibilityChanged(scopedWorkspaceCwd);
  }

  reconcileActiveSessions(
    sessions: readonly DaemonSessionSummary[],
    revisionAtStart: number,
    workspaceCwd?: string,
  ): void {
    const marks = workspaceCwd
      ? this.archivedSessionIdsByWorkspace
      : this.archivedSessionIds;
    if (!marks.size) return;
    const restored: string[] = [];
    const cwd = workspaceCwd && normalizeWorkspaceRouteCwd(workspaceCwd);
    const prefix = cwd ? `${cwd}\0` : '';
    for (const session of sessions) {
      if (session.isArchived) continue;
      if (
        cwd &&
        session.workspaceCwd &&
        normalizeWorkspaceRouteCwd(session.workspaceCwd) !== cwd
      )
        continue;
      const revision = marks.get(prefix + session.sessionId);
      if (revision && revision <= revisionAtStart)
        restored.push(session.sessionId);
    }
    if (restored.length) this.unmarkSessionsArchived(restored, workspaceCwd);
  }

  getArchiveMarkRevision(): number {
    return this.archiveMarkRevision;
  }

  getSessionArchivedRevision(sessionId: string, workspaceCwd?: string): number {
    if (!sessionId) return 0;
    return workspaceCwd
      ? (this.archivedSessionIdsByWorkspace.get(
          `${normalizeWorkspaceRouteCwd(workspaceCwd)}\0${sessionId}`,
        ) ?? 0)
      : (this.archivedSessionIds.get(sessionId) ?? 0);
  }

  isSessionArchived(sessionId: string, workspaceCwd?: string): boolean {
    if (!sessionId) return false;
    return workspaceCwd
      ? this.archivedSessionIdsByWorkspace.has(
          `${normalizeWorkspaceRouteCwd(workspaceCwd)}\0${sessionId}`,
        )
      : this.archivedSessionIds.has(sessionId);
  }

  getCatalogRevision(): number {
    return this.catalogRevision;
  }

  subscribeCatalog(listener: () => void): () => void {
    this.catalogPageListeners.add(listener);
    return () => {
      this.catalogPageListeners.delete(listener);
    };
  }

  /**
   * Reads one coherent cached listing page without fetching, so stack
   * derivation and PR-watch classification never splice rows from different
   * snapshots into a graph no single page holds. With `sessionId`, only pages
   * containing it qualify. Default listings (`default`, then unscoped), then
   * fuller pages, then error-free pages rank first, breaking ties by the stable
   * query key so refreshes never switch pages. A failed page only yields to a
   * healthy candidate of the same listing tier and size; `invalidateWorkspace`
   * invalidated pages and failed live merges are never served.
   */
  peekWorkspaceSessions(
    workspaceCwd: string,
    sessionId?: string,
  ): readonly DaemonSessionSummary[] {
    interface Ranked {
      sessions: DaemonSessionSummary[];
      hasError: boolean;
      scopeTier: number;
      key: string;
    }
    const normalizedCwd = normalizeWorkspaceRouteCwd(workspaceCwd);
    const pages: Ranked[] = [];
    for (const entry of this.entries.values()) {
      if (
        entry.query.workspaceCwd !== workspaceCwd ||
        !isListingHeadOptions(entry.query.options) ||
        !hasCachedListingPage(entry)
      ) {
        continue;
      }
      const defaultRows =
        entry.query.options.sourceType === WEB_SHELL_SESSION_SOURCE_TYPE;
      const sessions: DaemonSessionSummary[] = [];
      for (const session of entry.snapshot.page.sessions) {
        if (
          (session.workspaceCwd &&
            normalizeWorkspaceRouteCwd(session.workspaceCwd) !==
              normalizedCwd) ||
          (defaultRows && !isDefaultCatalogRow(session))
        ) {
          continue;
        }
        sessions.push(
          session.workspaceCwd === workspaceCwd
            ? session
            : { ...session, workspaceCwd },
        );
      }
      if (
        sessionId !== undefined &&
        !sessions.some((session) => session.sessionId === sessionId)
      ) {
        continue;
      }
      pages.push({
        sessions,
        hasError: entry.snapshot.error !== undefined,
        scopeTier: listingScopeTier(entry.query.options),
        key: entry.key,
      });
    }
    pages.sort(
      (a, b) =>
        b.scopeTier - a.scopeTier ||
        b.sessions.length - a.sessions.length ||
        Number(a.hasError) - Number(b.hasError) ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
    const sessions = pages[0]?.sessions ?? [];
    if (
      sessions.length === 0 ||
      (this.deletedSessionIds.size === 0 &&
        this.deletedSessionIdsByWorkspace.size === 0)
    ) {
      return sessions;
    }
    return sessions.filter(
      (session) => !this.isSessionDeleted(session.sessionId, workspaceCwd),
    );
  }

  getWorkspaceRequestSequence(): number {
    return this.queueSequence;
  }

  getPendingHeadSequences(workspaces: ReadonlySet<string>): number[] {
    const sequences: number[] = [];
    for (const entry of this.entries.values()) {
      const { query, queuedJob, runningRequest, stagedRequest } = entry;
      if (
        query.routeKind !== 'qualified' ||
        query.options.cursor !== undefined ||
        !workspaces.has(query.workspaceCwd)
      )
        continue;
      if (queuedJob) sequences.push(queuedJob.sequence + 1);
      if (runningRequest !== undefined) sequences.push(runningRequest);
      // A staged read can finish before the workspace commits its pages.
      if (
        stagedRequest !== undefined &&
        stagedRequest > (entry.loadedRequest ?? 0)
      )
        sequences.push(stagedRequest);
    }
    return sequences.sort((a, b) => a - b);
  }

  // Unlike generic page notifications, only a new server snapshot can
  // certify that absent sessions are no longer active.
  subscribeQualifiedWorkspaceHead(
    workspaceCwd: string,
    listener: (
      page: DaemonSessionListPage,
      sequence: number,
      options: DaemonSessionListPageOptions,
    ) => void,
  ): () => void {
    const baseline = this.queueSequence;
    const seenByEntry = new WeakMap<CatalogEntry, number>();
    return this.subscribeWorkspacePages(workspaceCwd, () => {
      const ready: Array<{
        entry: CatalogEntry;
        page: DaemonSessionListPage;
        options: DaemonSessionListPageOptions;
        sequence: number;
      }> = [];
      for (const entry of this.entries.values()) {
        const seen = seenByEntry.get(entry) ?? baseline;
        const { page, error } = entry.snapshot;
        if (
          entry.loadedRequest === undefined ||
          entry.loadedRequest <= seen ||
          entry.query.routeKind !== 'qualified' ||
          entry.query.workspaceCwd !== workspaceCwd ||
          entry.query.options.cursor !== undefined ||
          !page ||
          error !== undefined ||
          !isFreshRevisionEntry(entry)
        )
          continue;
        ready.push({
          entry,
          page,
          options: entry.query.options,
          sequence: entry.loadedRequest,
        });
      }
      ready.sort((a, b) => a.sequence - b.sequence);
      for (const item of ready) {
        seenByEntry.set(item.entry, item.sequence);
        listener(item.page, item.sequence, item.options);
      }
    });
  }

  subscribeWorkspacePages(
    workspaceCwd: string,
    listener: () => void,
  ): () => void {
    const key = normalizeWorkspaceRouteCwd(workspaceCwd);
    let listeners = this.workspacePageListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.workspacePageListeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.workspacePageListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.workspacePageListeners.delete(key);
      }
    };
  }

  /**
   * Returns the current sessionId index, rebuilding it when any entry's
   * snapshot object was replaced since the last build. Candidates keep entry
   * insertion order and first-match order within a page, which is the order
   * the `>=` tie-breaks in `peekSessionSummary` rely on.
   */
  private peekIndexFor(): Map<string, PeekCandidate[]> {
    const index = this.peekIndex;
    if (index && index.sources.length === this.entries.size) {
      let current = true;
      for (const source of index.sources) {
        if (
          this.entries.get(source.entry.key) !== source.entry ||
          source.entry.snapshot !== source.snapshot
        ) {
          current = false;
          break;
        }
      }
      if (current) return index.bySessionId;
    }
    const sources: PeekIndex['sources'] = [];
    const bySessionId = new Map<string, PeekCandidate[]>();
    for (const entry of this.entries.values()) {
      sources.push({ entry, snapshot: entry.snapshot });
      const entryCwd = entry.query.workspaceCwd;
      const seen = new Set<string>();
      for (const session of entry.snapshot.page?.sessions ?? []) {
        if (session.workspaceCwd && session.workspaceCwd !== entryCwd) {
          continue;
        }
        if (seen.has(session.sessionId)) continue;
        seen.add(session.sessionId);
        const candidate = { entry, summary: session };
        const candidates = bySessionId.get(session.sessionId);
        if (candidates) candidates.push(candidate);
        else bySessionId.set(session.sessionId, [candidate]);
      }
    }
    this.peekIndex = { sources, bySessionId };
    return bySessionId;
  }

  getEmptySnapshot(): SessionCatalogSnapshot {
    return EMPTY_SNAPSHOT;
  }

  retainWorkspaceLiveState(workspaceCwd: string): () => void {
    const previous = this.liveStateWorkspaceUsers.get(workspaceCwd) ?? 0;
    this.liveStateWorkspaceUsers.set(workspaceCwd, previous + 1);
    if (previous === 0) {
      for (const entry of this.entries.values()) {
        if (entry.query.workspaceCwd !== workspaceCwd) continue;
        this.clearPollTimer(entry);
        entry.nextPollAt = undefined;
        if (
          entry.queuedJob?.background &&
          entry.queuedJob.priority === PRIORITY.poll &&
          entry.waiters.length === 0
        ) {
          this.removeQueuedJob(entry);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            loading: entry.runningRevision !== undefined,
          });
        }
      }
    }
    this.notifyWorkspaceLiveStateListeners();
    const generation = this.disposeGeneration;
    let released = false;
    return () => {
      if (released || this.disposeGeneration !== generation) return;
      released = true;
      const remaining =
        (this.liveStateWorkspaceUsers.get(workspaceCwd) ?? 1) - 1;
      if (remaining > 0) {
        this.liveStateWorkspaceUsers.set(workspaceCwd, remaining);
        queueMicrotask(() => {
          if (!this.liveStateWorkspaceUsers.has(workspaceCwd)) return;
          this.notifyWorkspaceLiveStateListeners();
        });
      } else {
        this.liveStateWorkspaceUsers.delete(workspaceCwd);
        // React releases the old view before retaining its same-commit
        // replacement. Let that handoff keep the authoritative snapshot.
        queueMicrotask(() => {
          if (this.liveStateWorkspaceUsers.has(workspaceCwd)) return;
          this.liveStateWorkspaceRefreshRequests.delete(workspaceCwd);
          this.liveStatePendingActivity.delete(workspaceCwd);
          this.liveStateFailureStreaks.delete(workspaceCwd);
          const hadLiveStateError = this.liveStateErrors.delete(workspaceCwd);
          if (hadLiveStateError) {
            this.liveStateErrorsSnapshot = new Map(this.liveStateErrors);
          }
          this.clearLiveSessions(workspaceCwd);
          for (const entry of this.entries.values()) {
            if (entry.query.workspaceCwd !== workspaceCwd) continue;
            this.resetPollSchedule(entry);
            if (entry.waiters.length > 0) {
              entry.desiredRevision += 1;
              if (entry.queuedJob?.staged) this.removeQueuedJob(entry);
              this.ensureScheduled(entry, PRIORITY.interactive, false);
            } else if (
              entry.subscribers.size > 0 &&
              (entry.invalidated ||
                (hasAutoLoadSubscriber(entry) &&
                  (entry.snapshot.page === undefined || entry.snapshot.stale)))
            ) {
              this.requestBackground(entry, 'initial');
            }
          }
          this.notifyWorkspaceLiveStateListeners();
          if (hadLiveStateError) this.notifyLiveStateErrorListeners();
        });
      }
    };
  }

  isWorkspaceLiveStateEnabled(workspaceCwd: string): boolean {
    return this.liveStateWorkspaceUsers.has(workspaceCwd);
  }

  getWorkspaceLiveStateUserCount(workspaceCwd: string): number {
    return this.liveStateWorkspaceUsers.get(workspaceCwd) ?? 0;
  }

  getWorkspaceLiveStateVersion(): number {
    return this.liveStateWorkspaceVersion;
  }

  subscribeWorkspaceLiveState(listener: () => void): () => void {
    this.liveStateWorkspaceListeners.add(listener);
    return () => {
      this.liveStateWorkspaceListeners.delete(listener);
    };
  }

  private notifyWorkspaceLiveStateListeners(): void {
    this.liveStateWorkspaceVersion += 1;
    for (const listener of [...this.liveStateWorkspaceListeners]) listener();
  }

  consumeWorkspaceLiveStateRefreshRequest(
    workspaceCwd: string,
  ): 'interactive' | 'invalidated' | undefined {
    const kind = this.liveStateWorkspaceRefreshRequests.get(workspaceCwd);
    if (kind !== undefined) {
      this.liveStateWorkspaceRefreshRequests.delete(workspaceCwd);
    }
    return kind;
  }

  /**
   * Non-consuming peek used by the poll loop to notice a refresh request that
   * was recorded after the in-flight poll already consumed its request — the
   * wake that carried it was dropped because a poll was in flight, so without
   * this the request would wait a full periodic tick to be served.
   */
  hasWorkspaceLiveStateRefreshRequest(workspaceCwd: string): boolean {
    return this.liveStateWorkspaceRefreshRequests.has(workspaceCwd);
  }

  /**
   * Whether any live subscriber of this workspace still lacks a fresh page.
   * Used to decide if a surviving refresh request is worth a re-poll: a
   * full workspace re-stage re-fetches every subscribed entry, so re-polling
   * for a request whose pages already landed would redundantly re-fetch them.
   */
  workspaceNeedsCatalogRefresh(workspaceCwd: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      if (entry.subscribers.size === 0 && entry.waiters.length === 0) continue;
      if (
        entry.snapshot.page === undefined ||
        entry.snapshot.stale ||
        entry.invalidated
      ) {
        return true;
      }
    }
    return false;
  }

  onLiveStateWake(
    handler: (workspaceCwd: string, bypassRetry?: boolean) => void,
  ): () => void {
    this.liveStateWakeHandlers.add(handler);
    return () => {
      this.liveStateWakeHandlers.delete(handler);
    };
  }

  requestWorkspaceLiveStateRefresh(workspaceCwd: string): void {
    if (!this.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
    this.requestLiveStateRefresh(workspaceCwd, 'interactive');
  }

  recordSessionActivity(workspaceCwd: string, sessionId: string): void {
    if (!this.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
    let pending = this.liveStatePendingActivity.get(workspaceCwd);
    if (!pending) {
      pending = new Map();
      this.liveStatePendingActivity.set(workspaceCwd, pending);
    }
    pending.set(sessionId, ++this.liveStateActivitySequence);
    for (const handler of this.liveStateWakeHandlers) handler(workspaceCwd);
  }

  snapshotSessionActivity(
    workspaceCwd: string,
  ): ReadonlyMap<string, number> | undefined {
    const pending = this.liveStatePendingActivity.get(workspaceCwd);
    if (!pending || pending.size === 0) return undefined;
    return new Map(pending);
  }

  resolveSessionActivity(
    workspaceCwd: string,
    sessionId: string,
    sequence: number,
  ): void {
    const pending = this.liveStatePendingActivity.get(workspaceCwd);
    // A completion recorded while the settling request was in flight bumps
    // the sequence; that newer pending entry must survive this settle.
    if (pending?.get(sessionId) !== sequence) return;
    pending.delete(sessionId);
    if (pending.size === 0) this.liveStatePendingActivity.delete(workspaceCwd);
  }

  private requestLiveStateRefresh(
    workspaceCwd: string,
    kind: 'interactive' | 'invalidated',
    bypassRetry = false,
  ): void {
    if (
      kind !== 'interactive' &&
      this.liveStateWorkspaceRefreshRequests.get(workspaceCwd) === 'interactive'
    ) {
      return;
    }
    this.liveStateWorkspaceRefreshRequests.set(workspaceCwd, kind);
    if (kind === 'interactive') {
      for (const handler of this.liveStateWakeHandlers) {
        handler(workspaceCwd, bypassRetry);
      }
    }
  }

  subscribe(
    query: SessionCatalogQuery,
    listener: () => void,
    options: SessionCatalogSubscriptionOptions = {},
  ): () => void {
    const entry = this.getOrCreateEntry(query);
    if (entry.cleanupTimer !== undefined) {
      clearTimeout(entry.cleanupTimer);
      entry.cleanupTimer = undefined;
    }
    const subscriber: Subscriber = {
      listener,
      autoLoad: options.autoLoad === true,
      excludeFromStagedRefresh: options.excludeFromStagedRefresh === true,
      ...(options.pollIntervalMs !== undefined
        ? { pollIntervalMs: options.pollIntervalMs }
        : {}),
    };
    entry.subscribers.add(subscriber);
    const liveStateEnabled = this.isWorkspaceLiveStateEnabled(
      query.workspaceCwd,
    );
    const retainedPageExpired =
      subscriber.autoLoad &&
      options.maxAgeMs !== undefined &&
      entry.snapshot.page !== undefined &&
      (entry.snapshot.updatedAt === undefined ||
        Date.now() - entry.snapshot.updatedAt >= options.maxAgeMs);
    if (
      liveStateEnabled &&
      (entry.snapshot.page === undefined ||
        entry.snapshot.stale ||
        retainedPageExpired)
    ) {
      if (retainedPageExpired) {
        // A subscribe can arrive after stageWorkspaceRefresh snapshots its
        // entries. Supersede that read instead of consuming the refresh as
        // moot after it commits the page this subscriber already rejected.
        entry.desiredRevision += 1;
        entry.invalidated = true;
        this.setSnapshot(entry, { ...entry.snapshot, stale: true });
      }
      if (
        this.liveStateFailureStreaks.has(query.workspaceCwd) &&
        (entry.invalidated || subscriber.autoLoad)
      ) {
        this.requestBackground(entry, 'initial', true);
      }
      this.requestLiveStateRefresh(query.workspaceCwd, 'interactive');
    }
    this.updateVisibilityListener();
    this.resetPollSchedule(entry);

    if (
      !liveStateEnabled &&
      (entry.invalidated ||
        (subscriber.autoLoad &&
          (entry.snapshot.page === undefined || entry.snapshot.stale)) ||
        retainedPageExpired)
    ) {
      this.requestBackground(entry, 'initial');
    }

    return () => {
      entry.subscribers.delete(subscriber);
      if (entry.subscribers.size === 0) {
        this.clearPollTimer(entry);
        if (entry.queuedJob?.background && entry.waiters.length === 0) {
          this.removeQueuedJob(entry);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            loading: entry.runningRevision !== undefined,
          });
        }
        this.scheduleCleanup(entry);
      } else {
        this.resetPollSchedule(entry);
      }
      this.updateVisibilityListener();
    };
  }

  async refresh(
    query: SessionCatalogQuery,
    options: { interactive?: boolean } = {},
  ): Promise<DaemonSessionListPage> {
    const retryMode =
      options.interactive === true
        ? 'bypass'
        : options.interactive === false
          ? 'respect'
          : undefined;
    return this.requestFresh(this.getOrCreateEntry(query), retryMode);
  }

  async loadOnce(
    query: SessionCatalogQuery,
    options: { fresh?: boolean; bypassRetry?: boolean } = {},
  ): Promise<DaemonSessionListPage> {
    const entry = this.getOrCreateEntry(query);
    if (
      options.fresh !== true &&
      entry.snapshot.page &&
      !entry.snapshot.stale
    ) {
      return entry.snapshot.page;
    }
    if (this.paused) throw new DaemonUnavailableError();
    let request: Promise<DaemonSessionListPage>;
    const reusableRunningRequest =
      entry.runningRevision !== undefined &&
      entry.snapshot.loading &&
      !entry.runningStaged;
    const reusableQueuedRequest = entry.queuedJob && !entry.queuedJob.staged;
    if (
      options.fresh !== true &&
      (reusableRunningRequest || reusableQueuedRequest)
    ) {
      request = this.createWaiter(entry, entry.desiredRevision);
      if (entry.queuedJob || entry.runningRevision !== entry.desiredRevision) {
        this.ensureScheduled(entry, PRIORITY.interactive, false);
      }
    } else {
      request = this.requestFresh(
        entry,
        options.bypassRetry === true ? 'bypass' : undefined,
      );
    }
    try {
      return await request;
    } finally {
      if (entry.subscribers.size === 0) this.scheduleCleanup(entry);
    }
  }

  invalidateWorkspace(
    workspaceCwd: string,
    options: { background?: boolean; interactive?: boolean } = {},
  ): void {
    this.createdSyncPendingWorkspaces.delete(workspaceCwd);
    const background = options.background === true;
    const hidden = this.isHidden();
    const liveStateEnabled = this.isWorkspaceLiveStateEnabled(workspaceCwd);
    if (liveStateEnabled) {
      this.requestLiveStateRefresh(
        workspaceCwd,
        options.interactive === true ? 'interactive' : 'invalidated',
        options.interactive === true,
      );
    }
    let touchedEntry = false;
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      if (!entry.contentInvalidated) touchedEntry = true;
      entry.desiredRevision += 1;
      entry.invalidated = true;
      entry.contentInvalidated = true;
      entry.liveStateCatalogVerifiedAt = undefined;
      entry.retryAt = undefined;
      this.setSnapshot(entry, { ...entry.snapshot, stale: true });
      if (background && hidden) entry.nextPollAt = Date.now();
      if (liveStateEnabled) {
        if (entry.queuedJob?.background) {
          this.removeQueuedJob(entry);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            loading: entry.runningRevision !== undefined,
          });
        }
        // Non-coordinated waiters (e.g. a pre-live `loadOnce` still in
        // flight) can never be resolved by the live-state reconcile path,
        // and their presence blocks `stageWorkspaceRefresh` for the whole
        // workspace — schedule a real job so they settle.
        if (entry.waiters.some((waiter) => waiter.mode === 'direct')) {
          this.ensureScheduled(entry, PRIORITY.interactive, false);
        }
        continue;
      }
      if (entry.waiters.length > 0) {
        this.ensureScheduled(entry, PRIORITY.interactive, false);
      } else if (entry.subscribers.size > 0 && (!background || !hidden)) {
        this.ensureScheduled(
          entry,
          background ? PRIORITY.initial : PRIORITY.interactive,
          background,
        );
      }
    }
    if (touchedEntry) {
      this.catalogRevision += 1;
      for (const listener of [...this.catalogPageListeners]) {
        listener();
      }
    }
  }

  patchSession(
    workspaceCwd: string,
    sessionId: string,
    patch: Partial<Omit<DaemonSessionSummary, 'sessionId' | 'workspaceCwd'>>,
  ): void {
    const notifiesSummaryMetadata =
      'prs' in patch || 'prsUnreadable' in patch || 'displayName' in patch;
    const normalizedWorkspaceCwd = normalizeWorkspaceRouteCwd(workspaceCwd);
    // Stamp each matching page with its own sequence, visited in the order of
    // the sequence it already holds. One shared stamp would tie the pages and
    // let the health tiebreak demote a fresher retained-error page below an
    // older healthy one; stamping in Map order would instead let insertion
    // order outrank freshness. Sorting first keeps both outranked by freshness.
    const matching = [...this.entries.values()]
      .filter(
        (entry) =>
          normalizeWorkspaceRouteCwd(entry.query.workspaceCwd) ===
            normalizedWorkspaceCwd &&
          entry.snapshot.page?.sessions.some(
            (session) =>
              (!session.workspaceCwd ||
                normalizeWorkspaceRouteCwd(session.workspaceCwd) ===
                  normalizedWorkspaceCwd) &&
              session.sessionId === sessionId,
          ),
      )
      .sort((a, b) => (a.lastCommittedSeq ?? 0) - (b.lastCommittedSeq ?? 0));
    let notifiedAny = false;
    for (const entry of matching) {
      const page = entry.snapshot.page;
      if (!page) continue;
      const sessions = page.sessions.map((session) =>
        (!session.workspaceCwd ||
          normalizeWorkspaceRouteCwd(session.workspaceCwd) ===
            normalizedWorkspaceCwd) &&
        session.sessionId === sessionId
          ? { ...session, ...patch }
          : session,
      );
      if (notifiesSummaryMetadata) {
        entry.lastCommittedSeq = ++this.commitSeq;
        notifiedAny = true;
      }
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: { ...page, sessions },
      });
    }
    if (
      'displayName' in patch &&
      typeof patch.displayName === 'string' &&
      patch.displayName.trim()
    ) {
      this.rememberSessionDisplayName(
        sessionId,
        patch.displayName,
        workspaceCwd,
      );
    }
    if (notifiedAny) {
      this.notifyWorkspacePageListeners(workspaceCwd);
    }
  }

  /**
   * Record a prompt-derived title for a session whose rename is still in
   * flight. Every subsequent page (poll, in-flight load, live merge) gets the
   * title until the daemon reports a real custom title, so no read can publish
   * the session-id fallback first.
   */
  setPendingSessionTitle(
    workspaceCwd: string,
    sessionId: string,
    displayName: string,
  ): void {
    this.rememberSessionDisplayName(sessionId, displayName, workspaceCwd);
    let pending = this.pendingSessionTitles.get(workspaceCwd);
    if (!pending) {
      pending = new Map();
      this.pendingSessionTitles.set(workspaceCwd, pending);
    }
    pending.set(sessionId, displayName);
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      this.setSnapshot(entry, entry.snapshot);
    }
  }

  /**
   * Drop a pending prompt title once a real rename lands (or the session is
   * closed), so a later catalog page cannot revive the provisional label.
   */
  clearPendingSessionTitle(workspaceCwd: string, sessionId: string): void {
    const pending = this.pendingSessionTitles.get(workspaceCwd);
    if (!pending?.delete(sessionId)) return;
    if (pending.size === 0) this.pendingSessionTitles.delete(workspaceCwd);
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      this.setSnapshot(entry, entry.snapshot);
    }
  }

  /**
   * Apply a pin toggle optimistically to every loaded page of the workspace,
   * so the store owns the optimistic state's lifetime (the R5-1 fix
   * direction). Pinned-view pages gain or lose the row; every other page
   * patches it in place. Because the toggle lands in the page data itself,
   * later local writes (`patchSession`, `applyLiveState`) churn around it
   * without dropping it, and only an authoritative refetch replaces it.
   * Rolling back is the same operation with the opposite target.
   */
  applySessionPinToggle(
    workspaceCwd: string,
    session: DaemonSessionSummary,
    toggle: { pinned: boolean; pinnedAt?: string },
  ): void {
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd || !entry.snapshot.page) {
        continue;
      }
      const page = entry.snapshot.page;
      const carriesRow = (candidate: DaemonSessionSummary): boolean =>
        candidate.workspaceCwd === workspaceCwd &&
        candidate.sessionId === session.sessionId;
      if (entry.query.options.group === 'pinned') {
        if (toggle.pinned) {
          const pinnedSession: DaemonSessionSummary = {
            ...session,
            workspaceCwd,
            isPinned: true,
            ...(toggle.pinnedAt !== undefined
              ? { pinnedAt: toggle.pinnedAt }
              : {}),
          };
          const exists = page.sessions.some(carriesRow);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            page: {
              ...page,
              sessions: exists
                ? page.sessions.map((candidate) =>
                    carriesRow(candidate) ? pinnedSession : candidate,
                  )
                : [...page.sessions, pinnedSession],
            },
          });
        } else if (page.sessions.some(carriesRow)) {
          this.setSnapshot(entry, {
            ...entry.snapshot,
            page: {
              ...page,
              sessions: page.sessions.filter(
                (candidate) => !carriesRow(candidate),
              ),
            },
          });
        }
        continue;
      }
      if (!page.sessions.some(carriesRow)) continue;
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: {
          ...page,
          sessions: page.sessions.map((candidate) => {
            if (!carriesRow(candidate)) return candidate;
            const next: DaemonSessionSummary = {
              ...candidate,
              isPinned: toggle.pinned,
            };
            if (toggle.pinned) {
              if (toggle.pinnedAt !== undefined) {
                next.pinnedAt = toggle.pinnedAt;
              }
            } else {
              delete next.pinnedAt;
            }
            return next;
          }),
        },
      });
    }
  }

  getLiveSession(
    workspaceCwd: string,
    sessionId: string,
  ): DaemonSessionLiveState | undefined {
    return this.liveSessionsByWorkspace.get(workspaceCwd)?.get(sessionId);
  }

  hasLiveSessions(workspaceCwd: string): boolean {
    return this.liveSessionsByWorkspace.has(workspaceCwd);
  }

  getLiveSessions(workspaceCwd: string): readonly DaemonSessionLiveState[] {
    const sessions = this.liveSessionsByWorkspace.get(workspaceCwd);
    return sessions ? [...sessions.values()] : [];
  }

  getLiveSessionRequestStartedAt(workspaceCwd: string): number | undefined {
    return this.liveSessionRequestTimes.get(workspaceCwd);
  }

  getLiveSessionRevision(workspaceCwd: string): number | undefined {
    return this.liveSessionRevisions.get(workspaceCwd);
  }

  getWorkspaceLiveSessions(
    workspaceCwd: string,
  ): ReadonlyMap<string, DaemonSessionLiveState> | undefined {
    return this.liveSessionsByWorkspace.get(workspaceCwd);
  }

  hasLoadedSessionOutsideKey(
    workspaceCwd: string,
    sessionId: string,
    excludedKeys: readonly string[],
  ): boolean {
    for (const entry of this.entries.values()) {
      if (
        excludedKeys.includes(entry.key) ||
        entry.query.workspaceCwd !== workspaceCwd ||
        entry.query.options.archiveState === 'archived' ||
        entry.subscribers.size === 0 ||
        !entry.snapshot.page
      ) {
        continue;
      }
      if (
        entry.snapshot.page.sessions.some(
          (session) =>
            session.workspaceCwd === workspaceCwd &&
            !session.isArchived &&
            session.sessionId === sessionId,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  hasPendingCatalogPageOutsideKey(
    workspaceCwd: string,
    excludedKeys: readonly string[],
  ): boolean {
    for (const entry of this.entries.values()) {
      if (
        !excludedKeys.includes(entry.key) &&
        entry.query.workspaceCwd === workspaceCwd &&
        entry.query.options.archiveState !== 'archived' &&
        entry.subscribers.size > 0 &&
        entry.snapshot.page === undefined &&
        !entry.snapshot.error
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Drop the retained live-state snapshot after its channel has failed for
   * long enough that the snapshot can no longer be called current. Readers
   * then report the answer as unknown rather than serving a last-known value
   * indefinitely — a daemon that dies mid-turn must not leave a pane believing
   * the turn is still running for the life of the tab (#9487).
   */
  markWorkspaceLiveStateUnavailable(workspaceCwd: string): void {
    this.clearLiveStateCatalogVerified(workspaceCwd);
    this.clearLiveSessions(workspaceCwd);
  }

  markLiveStateCatalogVerified(
    workspaceCwd: string,
    verifiedAt = Date.now(),
  ): void {
    const liveSessions = this.liveSessionsByWorkspace.get(workspaceCwd);
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      if (entry.query.options.archiveState === 'archived') continue;
      if (!isFreshLandedPage(entry)) {
        continue;
      }
      const { page } = entry.snapshot;
      if (
        page.nextCursor !== undefined &&
        liveSessions !== undefined &&
        liveSessions.size > 0
      ) {
        const pageIds = new Set(
          page.sessions.map((session) => session.sessionId),
        );
        let uncovered = false;
        for (const sessionId of liveSessions.keys()) {
          if (!pageIds.has(sessionId)) {
            uncovered = true;
            break;
          }
        }
        if (uncovered) {
          // A live session outside a paged snapshot can still move into the
          // page when its activity advances; leave freshness to the clock.
          entry.liveStateCatalogVerifiedAt = undefined;
          continue;
        }
      }
      entry.liveStateCatalogVerifiedAt = verifiedAt;
    }
  }

  clearLiveStateCatalogVerified(workspaceCwd: string): void {
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      entry.liveStateCatalogVerifiedAt = undefined;
    }
  }

  recordLiveStateFailure(workspaceCwd: string): number {
    this.clearLiveStateCatalogVerified(workspaceCwd);
    const streak = (this.liveStateFailureStreaks.get(workspaceCwd) ?? 0) + 1;
    this.liveStateFailureStreaks.set(workspaceCwd, streak);
    return streak;
  }

  recordLiveStateError(
    workspaceCwd: string,
    error: unknown,
    failInteractiveRefresh = false,
  ): void {
    const normalized = normalizeError(error);
    // A manual refresh can outlive its poll if the catalog changed during
    // reconciliation. Settle it before deduplicating repeated errors.
    if (failInteractiveRefresh) {
      for (const entry of this.entries.values()) {
        if (!entry.waiters.length || entry.query.workspaceCwd !== workspaceCwd)
          continue;
        entry.waiters = entry.waiters.filter((waiter) => {
          if (waiter.mode !== 'interactive-live') return true;
          waiter.reject(normalized);
          return false;
        });
      }
    }
    const previous = this.liveStateErrors.get(workspaceCwd);
    if (previous?.message === normalized.message) return;
    this.liveStateErrors.set(workspaceCwd, normalized);
    this.liveStateErrorsSnapshot = new Map(this.liveStateErrors);
    this.notifyLiveStateErrorListeners();
  }

  clearLiveStateError(workspaceCwd: string): void {
    if (!this.liveStateErrors.delete(workspaceCwd)) return;
    this.liveStateErrorsSnapshot = new Map(this.liveStateErrors);
    this.notifyLiveStateErrorListeners();
  }

  getLiveStateError(workspaceCwd: string): Error | undefined {
    return this.liveStateErrors.get(workspaceCwd);
  }

  getLiveStateErrors(): ReadonlyMap<string, Error> {
    return this.liveStateErrorsSnapshot;
  }

  subscribeLiveStateErrors(listener: () => void): () => void {
    this.liveStateErrorListeners.add(listener);
    return () => {
      this.liveStateErrorListeners.delete(listener);
    };
  }

  private notifyLiveStateErrorListeners(): void {
    for (const listener of [...this.liveStateErrorListeners]) listener();
  }

  subscribeLiveSessions(
    workspaceCwd: string,
    listener: () => void,
  ): () => void {
    const existing = this.liveSessionListeners.get(workspaceCwd);
    const listeners = existing ?? new Set<() => void>();
    if (!existing) this.liveSessionListeners.set(workspaceCwd, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.liveSessionListeners.delete(workspaceCwd);
      }
    };
  }

  subscribeLiveSessionObservations(
    workspaceCwd: string,
    listener: () => void,
  ): () => void {
    const existing = this.liveSessionObservationListeners.get(workspaceCwd);
    const listeners = existing ?? new Set<() => void>();
    if (!existing) {
      this.liveSessionObservationListeners.set(workspaceCwd, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.liveSessionObservationListeners.delete(workspaceCwd);
      }
    };
  }

  applyLiveState(
    workspaceCwd: string,
    liveSessions: readonly DaemonSessionLiveState[],
    requestStartedAt?: number,
  ): ReadonlySet<string> {
    if (requestStartedAt === undefined)
      this.liveSessionRequestTimes.delete(workspaceCwd);
    else this.liveSessionRequestTimes.set(workspaceCwd, requestStartedAt);
    this.recordLiveSessions(workspaceCwd, liveSessions);
    const liveById = new Map(
      liveSessions.map((session) => [session.sessionId, session]),
    );
    // Session ids whose live activity watermark was usable on a loaded,
    // reorder-owning page (stamped or already at least as fresh). The settle
    // loop consumes this instead of re-deriving the index and acceptance
    // rules, so the two sites cannot drift apart.
    const absorbed = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd || !entry.snapshot.page) {
        continue;
      }
      const acceptsActivity = ownsActivityReorder(entry);
      let changed = false;
      let activityAdvanced = false;
      let sessions = entry.snapshot.page.sessions.map((session) => {
        // A page can hold sessions from another workspace (the daemon merges
        // live runtime state); a workspace-scoped live-state response cannot
        // list them, so applying it would zero their volatile state.
        if (session.workspaceCwd && session.workspaceCwd !== workspaceCwd) {
          return session;
        }
        const live = liveById.get(session.sessionId);
        const clientCount = live?.clientCount ?? 0;
        const hasActivePrompt = live?.hasActivePrompt ?? false;
        const activeWorkState = live?.activeWorkState;
        const isWaitingForPermission = live?.isWaitingForPermission ?? false;
        const isWaitingForUserQuestion =
          live?.isWaitingForUserQuestion ?? false;
        const hasTurnError = live?.hasTurnError ?? session.hasTurnError;
        // The daemon watermark only ever advances recency; an equal or older
        // stamp (e.g. a staged page committed fresher data mid-flight) must
        // not regress the row.
        const liveUpdatedAt =
          acceptsActivity && session.isArchived !== true
            ? live?.updatedAt
            : undefined;
        const liveActivityTime =
          liveUpdatedAt !== undefined ? Date.parse(liveUpdatedAt) : Number.NaN;
        if (Number.isFinite(liveActivityTime)) absorbed.add(session.sessionId);
        const activityAdvances =
          liveUpdatedAt !== undefined &&
          Number.isFinite(liveActivityTime) &&
          liveActivityTime > getSessionActivityTime(session);
        const updatedAt = activityAdvances ? liveUpdatedAt : session.updatedAt;
        const liveRecencyAt =
          acceptsActivity && session.isArchived !== true
            ? live?.recencyAt
            : undefined;
        const recencyAdvances =
          liveRecencyAt !== undefined &&
          Number.isFinite(Date.parse(liveRecencyAt)) &&
          Date.parse(liveRecencyAt) >
            getSessionActivityTime(session, 'recencyAt');
        const recencyAt = recencyAdvances ? liveRecencyAt : session.recencyAt;
        // A terminal observed in the current bridge that is newer than the
        // row's persisted activity supersedes the cut-off hint: the
        // continuation (or a fresh prompt) already settled, so the stale
        // ledger evidence must not wait for the rate-limited full catalog
        // reconcile to clear.
        const needsContinuation = activityAdvances
          ? undefined
          : session.needsContinuation;
        if (
          session.clientCount === clientCount &&
          session.hasActivePrompt === hasActivePrompt &&
          session.activeWorkState === activeWorkState &&
          session.hasRunningBackgroundTasks ===
            live?.hasRunningBackgroundTasks &&
          JSON.stringify(session.backgroundTurn) ===
            JSON.stringify(live?.backgroundTurn) &&
          JSON.stringify(session.retryStatus) ===
            JSON.stringify(live?.retryStatus) &&
          session.isWaitingForPermission === isWaitingForPermission &&
          session.isWaitingForUserQuestion === isWaitingForUserQuestion &&
          session.hasTurnError === hasTurnError &&
          session.needsContinuation === needsContinuation &&
          session.updatedAt === updatedAt &&
          session.recencyAt === recencyAt
        ) {
          return session;
        }
        changed = true;
        if (
          entry.query.options.sortBy === 'recencyAt'
            ? session.recencyAt !== recencyAt
            : session.updatedAt !== updatedAt
        )
          activityAdvanced = true;
        return {
          ...session,
          clientCount,
          hasActivePrompt,
          activeWorkState,
          backgroundTurn: live?.backgroundTurn,
          retryStatus: live?.retryStatus,
          hasRunningBackgroundTasks: live?.hasRunningBackgroundTasks,
          isWaitingForPermission,
          isWaitingForUserQuestion,
          hasTurnError,
          needsContinuation,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
          ...(recencyAt !== undefined ? { recencyAt } : {}),
        };
      });
      if (!changed) {
        // Stamp every applied pass, not only mutations: an agreeing retained
        // page must stay fresh across a hide->show cycle, otherwise the
        // visible-window boundary drops it and the bell goes dark for a
        // session that has been waiting the whole time. Advance the stamp in
        // place unless this pass flips the page from stale to fresh relative
        // to the visible window; minting a new snapshot on every poll would
        // wake every subscriber.
        const appliedAt = Date.now();
        const boundary = this.statusSurfaceVisibleSince;
        if (
          boundary > (entry.snapshot.updatedAt ?? 0) &&
          boundary > (entry.snapshot.liveStateAppliedAt ?? 0) &&
          appliedAt >= boundary
        ) {
          this.setSnapshot(entry, {
            ...entry.snapshot,
            liveStateAppliedAt: appliedAt,
          });
        } else {
          entry.snapshot.liveStateAppliedAt = appliedAt;
        }
        continue;
      }
      const { groupByParent, sortBy, view } = entry.query.options;
      if (
        activityAdvanced &&
        (sortBy === undefined ||
          sortBy === 'updatedAt' ||
          sortBy === 'recencyAt')
      ) {
        if (groupByParent) {
          sessions = sessionFamilyEntries(sessions, sortBy)
            .sort((a, b) => {
              if (view === 'organized') {
                const byPinned =
                  Number(b.session.isPinned === true) -
                  Number(a.session.isPinned === true);
                if (byPinned !== 0) return byPinned;
              }
              return (
                b.time - a.time ||
                b.height - a.height ||
                a.session.sessionId.localeCompare(b.session.sessionId)
              );
            })
            .map((entry) => entry.session);
        } else {
          sessions.sort((a, b) =>
            compareSessionsByActivity(view === 'organized', a, b, sortBy),
          );
        }
      }
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: { ...entry.snapshot.page, sessions },
        liveStateAppliedAt: Date.now(),
      });
    }
    return absorbed;
  }

  // The live-state response lists every live session regardless of catalog
  // paging; keep it so a per-session lookup never depends on the connected
  // session happening to sit inside a loaded page (#9487).
  private recordLiveSessions(
    workspaceCwd: string,
    liveSessions: readonly DaemonSessionLiveState[],
  ): void {
    this.liveStateFailureStreaks.delete(workspaceCwd);
    const next = new Map<string, DaemonSessionLiveState>();
    for (const session of liveSessions) {
      next.set(session.sessionId, session);
    }
    const previous = this.liveSessionsByWorkspace.get(workspaceCwd);
    const changed = !previous || !liveSessionSnapshotsEqual(previous, next);
    if (changed) this.liveSessionsByWorkspace.set(workspaceCwd, next);
    this.liveSessionRevisions.set(workspaceCwd, ++this.liveSessionRevision);
    const observationListeners =
      this.liveSessionObservationListeners.get(workspaceCwd);
    if (observationListeners) {
      for (const listener of [...observationListeners]) listener();
    }
    if (!changed) return;
    const listeners = this.liveSessionListeners.get(workspaceCwd);
    if (listeners) {
      for (const listener of [...listeners]) listener();
    }
  }

  private clearLiveSessions(workspaceCwd: string): void {
    if (!this.liveSessionsByWorkspace.delete(workspaceCwd)) return;
    this.liveSessionRevisions.delete(workspaceCwd);
    this.liveSessionRequestTimes.delete(workspaceCwd);
    const observationListeners =
      this.liveSessionObservationListeners.get(workspaceCwd);
    if (observationListeners) {
      for (const listener of [...observationListeners]) listener();
    }
    const listeners = this.liveSessionListeners.get(workspaceCwd);
    if (listeners) {
      for (const listener of [...listeners]) listener();
    }
  }

  async stageWorkspaceRefresh(
    workspaceCwd: string,
    options: { onlyKeys?: readonly string[] } = {},
  ): Promise<StagedWorkspaceSessionCatalog> {
    if (this.paused) throw new DaemonUnavailableError();
    const workspaceEntries = [...this.entries.values()].filter(
      (entry) => entry.query.workspaceCwd === workspaceCwd,
    );
    if (
      workspaceEntries.some((entry) =>
        entry.waiters.some((waiter) => waiter.mode === 'direct'),
      )
    ) {
      return { workspaceCwd, pages: [], complete: false };
    }
    const targets: Array<{ entry: CatalogEntry; revision: number }> = [];
    for (const entry of workspaceEntries) {
      // A caller reconciling only its own pages must not re-read a sibling
      // subscription's page — the closed-Activity compatibility root, for one.
      if (options.onlyKeys && !options.onlyKeys.includes(entry.key)) continue;
      if (retainsLandedStagedPage(entry)) continue;
      if (
        entry.subscribers.size > 0 ||
        entry.snapshot.loading ||
        entry.waiters.length > 0
      ) {
        this.clearPollTimer(entry);
        this.removeQueuedJob(entry);
        entry.trailingPriority = undefined;
        entry.trailingBackground = undefined;
        entry.desiredRevision += 1;
        entry.invalidated = true;
        entry.retryAt = undefined;
        this.setSnapshot(entry, {
          ...entry.snapshot,
          loading: true,
          stale: true,
        });
        targets.push({ entry, revision: entry.desiredRevision });
        continue;
      }
      entry.desiredRevision += 1;
      entry.invalidated = true;
      entry.retryAt = undefined;
      this.setSnapshot(entry, { ...entry.snapshot, stale: true });
    }
    const results = await Promise.all(
      targets.map(
        async ({
          entry,
          revision,
        }): Promise<
          | {
              entry: CatalogEntry;
              revision: number;
              page: DaemonSessionListPage;
            }
          | { entry: CatalogEntry; revision: number; superseded: true }
          | { entry: CatalogEntry; revision: number; error: Error }
        > => {
          if (entry.runningPromise) await entry.runningPromise;
          if (entry.desiredRevision !== revision) {
            return { entry, revision, superseded: true };
          }
          try {
            return {
              entry,
              revision,
              page: await this.fetchStagedPage(entry, revision),
            };
          } catch (error) {
            return { entry, revision, error: normalizeError(error) };
          }
        },
      ),
    );
    const pages: StagedCatalogPage[] = [];
    let complete = true;
    let firstFailure: Error | undefined;
    for (const result of results) {
      if ('page' in result) {
        pages.push({
          key: result.entry.key,
          revision: result.revision,
          page: result.page,
        });
        continue;
      }
      complete = false;
      if ('superseded' in result) continue;
      firstFailure ??= result.error;
      if (result.entry.desiredRevision !== result.revision) continue;
      if (this.paused || isDaemonUnavailableError(result.error)) {
        this.setSnapshot(result.entry, {
          ...result.entry.snapshot,
          loading: false,
        });
        this.rejectWaiters(result.entry, result.revision, result.error);
        continue;
      }
      // Scope the failure to the entry whose own fetch rejected; entries
      // that already staged successfully keep their old page and commit on
      // the next reconcile.
      this.setSnapshot(
        result.entry,
        {
          ...result.entry.snapshot,
          loading: false,
          stale: true,
          error: result.error,
        },
        { notifyWorkspacePages: true },
      );
      this.rejectWaiters(result.entry, result.revision, result.error);
    }
    if (firstFailure) {
      for (const result of results) {
        if ('page' in result && result.entry.snapshot.loading) {
          this.setSnapshot(result.entry, {
            ...result.entry.snapshot,
            loading: false,
          });
        }
      }
      throw firstFailure;
    }
    return { workspaceCwd, pages, complete };
  }

  commitWorkspaceRefresh(staged: StagedWorkspaceSessionCatalog): boolean {
    if (!staged.complete) return false;
    const entries: Array<{
      entry: CatalogEntry;
      stagedPage: StagedCatalogPage;
    }> = [];
    for (const stagedPage of staged.pages) {
      const entry = this.entries.get(stagedPage.key);
      if (
        !entry ||
        entry.query.workspaceCwd !== staged.workspaceCwd ||
        entry.desiredRevision !== stagedPage.revision
      ) {
        return false;
      }
      entries.push({ entry, stagedPage });
    }
    for (const { entry, stagedPage } of entries) {
      entry.acceptedRevision = stagedPage.revision;
      entry.invalidated = false;
      entry.contentInvalidated = false;
      entry.retryAt = undefined;
      entry.lastCommittedSeq = ++this.commitSeq;
      entry.loadedRequest = entry.stagedRequest;
      entry.snapshot = {
        page: this.applyPendingSessionTitlesToPage(
          staged.workspaceCwd,
          this.applyInFlightArchiveMarks(
            entry.query,
            stagedPage.page,
            entry.stagedArchiveRevision ?? 0,
          ),
        ),
        loading: false,
        stale: false,
        updatedAt: Date.now(),
      };
    }
    // Clearing marks can notify other pages. Install the whole stage first.
    for (const { entry, stagedPage } of entries) {
      this.reconcileCommittedPage(
        entry.query,
        stagedPage.page,
        entry.stagedArchiveRevision ?? 0,
      );
    }
    for (const { entry, stagedPage } of entries) {
      for (const subscriber of entry.subscribers) subscriber.listener();
      this.resolveWaiters(entry, entry.snapshot.page ?? stagedPage.page);
    }
    if (entries.length > 0) {
      this.notifyWorkspacePageListeners(staged.workspaceCwd);
    }
    return true;
  }

  insertCreatedSession(
    workspaceCwd: string,
    sessionId: string,
    metadata?: OptimisticCreatedSessionInput,
  ): boolean {
    if (!workspaceCwd || !sessionId) return false;
    const pendingTitle = this.pendingSessionTitles
      .get(workspaceCwd)
      ?.get(sessionId);
    const displayName = metadata?.displayName?.trim() || pendingTitle;
    if (displayName) {
      this.rememberSessionDisplayName(sessionId, displayName, workspaceCwd);
    }
    const optimistic = buildOptimisticCreatedSession(
      workspaceCwd,
      sessionId,
      displayName,
      metadata,
    );
    const matching = selectOptimisticCreatedEntries(
      this.entries.values(),
      workspaceCwd,
      optimistic,
    );
    if (matching.length === 0) return false;
    for (const entry of matching) {
      const page = entry.snapshot.page;
      if (!page) continue;
      entry.lastCommittedSeq = ++this.commitSeq;
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: applyOptimisticCreatedSessionToPage(
          page,
          workspaceCwd,
          sessionId,
          optimistic,
          displayName,
          metadata,
          entry.query.options?.pageSize,
        ),
      });
    }
    this.notifyWorkspacePageListeners(workspaceCwd);
    return true;
  }

  hasPendingCreatedSync(workspaceCwd: string): boolean {
    return this.createdSyncPendingWorkspaces.has(workspaceCwd);
  }

  scheduleCreatedWorkspaceSync(
    workspaceCwd: string,
    delayMs = SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
  ): void {
    if (this.paused) return;
    this.createdSyncPendingWorkspaces.add(workspaceCwd);
    this.scheduleWorkspaceRefresh(workspaceCwd, delayMs);
  }

  scheduleWorkspaceRefresh(
    workspaceCwd: string,
    delayMs = SESSION_CATALOG_TRAILING_REFRESH_MS,
  ): void {
    if (this.paused) return;
    const current = this.trailingRefreshTimers.get(workspaceCwd);
    if (current !== undefined) clearTimeout(current);
    const timer = setTimeout(() => {
      this.trailingRefreshTimers.delete(workspaceCwd);
      this.createdSyncPendingWorkspaces.delete(workspaceCwd);
      this.invalidateWorkspace(workspaceCwd, { background: true });
    }, delayMs);
    this.trailingRefreshTimers.set(workspaceCwd, timer);
  }

  dispose(): void {
    const error = new Error('Session catalog store disposed');
    for (const entry of this.entries.values()) {
      this.clearPollTimer(entry);
      if (entry.cleanupTimer !== undefined) clearTimeout(entry.cleanupTimer);
      for (const waiter of entry.waiters) waiter.reject(error);
      entry.waiters = [];
    }
    for (const job of this.queue) job.staged?.reject(error);
    for (const timer of this.trailingRefreshTimers.values())
      clearTimeout(timer);
    this.trailingRefreshTimers.clear();
    this.createdSyncPendingWorkspaces.clear();
    const hadLiveStateUsers = this.liveStateWorkspaceUsers.size > 0;
    this.disposeGeneration += 1;
    this.liveStateWorkspaceUsers.clear();
    this.liveStateWorkspaceRefreshRequests.clear();
    this.liveStatePendingActivity.clear();
    this.liveStateFailureStreaks.clear();
    this.liveStateErrors.clear();
    this.liveStateErrorsSnapshot = new Map();
    this.liveStateErrorListeners.clear();
    this.liveSessionRevisions.clear();
    this.liveSessionRequestTimes.clear();
    this.liveSessionsByWorkspace.clear();
    this.liveSessionListeners.clear();
    this.liveSessionObservationListeners.clear();
    this.workspacePageListeners.clear();
    this.catalogPageListeners.clear();
    this.knownDisplayNamesByWorkspace.clear();
    this.knownDisplayNamesBySessionId.clear();
    this.deletedSessionIdsByWorkspace.clear();
    this.deletedSessionIds.clear();
    this.deletedStandaloneSessionIds.clear();
    this.archivedSessionIdsByWorkspace.clear();
    this.archivedSessionIds.clear();
    this.archiveMarkRevision = 0;
    this.entries.clear();
    this.peekIndex = null;
    this.queue.length = 0;
    this.statusSurfaceVisibleSince = 0;
    this.removeVisibilityListener();
    if (hadLiveStateUsers) this.notifyWorkspaceLiveStateListeners();
    this.liveStateWorkspaceListeners.clear();
  }

  private getOrCreateEntry(query: SessionCatalogQuery): CatalogEntry {
    const key = getSessionCatalogQueryKey(query);
    const existing = this.entries.get(key);
    if (existing) return existing;
    const entry: CatalogEntry = {
      key,
      query: {
        ...query,
        options: { ...query.options },
      },
      snapshot: EMPTY_SNAPSHOT,
      subscribers: new Set(),
      desiredRevision: 0,
      acceptedRevision: 0,
      invalidated: false,
      contentInvalidated: false,
      waiters: [],
    };
    this.entries.set(key, entry);
    this.scheduleCleanup(entry);
    return entry;
  }

  private requestFresh(
    entry: CatalogEntry,
    retryMode?: 'bypass' | 'respect',
  ): Promise<DaemonSessionListPage> {
    if (this.paused) return Promise.reject(new DaemonUnavailableError());
    const liveStateCoordinated = this.isWorkspaceLiveStateEnabled(
      entry.query.workspaceCwd,
    );
    if (
      !liveStateCoordinated &&
      retryMode === 'respect' &&
      entry.retryAt !== undefined
    ) {
      const delay = entry.retryAt - Date.now();
      if (delay > 0) {
        if (entry.runningRevision !== undefined || entry.queuedJob) {
          return this.createWaiter(entry, entry.desiredRevision);
        }
        if (!this.isHidden()) this.scheduleEntryTimer(entry, delay);
        // Settles when the retry timer runs requestBackground (or an interactive
        // refresh bypasses backoff) and bumps desiredRevision to this revision.
        return this.createWaiter(entry, entry.desiredRevision + 1);
      }
    }
    entry.desiredRevision += 1;
    const revision = entry.desiredRevision;
    this.setSnapshot(entry, { ...entry.snapshot, stale: true });
    if (liveStateCoordinated) {
      const bypassRetry = retryMode === 'bypass';
      const promise = this.createWaiter(
        entry,
        revision,
        bypassRetry ? 'interactive-live' : 'live',
      );
      this.requestLiveStateRefresh(
        entry.query.workspaceCwd,
        'interactive',
        bypassRetry,
      );
      if (entry.waiters.some((waiter) => waiter.mode === 'direct')) {
        this.ensureScheduled(entry, PRIORITY.interactive, false);
      }
      return promise;
    }
    const promise = this.createWaiter(entry, revision);
    this.ensureScheduled(entry, PRIORITY.interactive, false);
    return promise;
  }

  private createWaiter(
    entry: CatalogEntry,
    revision: number,
    mode: Waiter['mode'] = 'direct',
  ): Promise<DaemonSessionListPage> {
    return new Promise<DaemonSessionListPage>((resolve, reject) => {
      entry.waiters.push({
        revision,
        mode,
        resolve,
        reject,
      });
    });
  }

  private requestBackground(
    entry: CatalogEntry,
    priority: 'initial' | 'poll',
    allowWhileLiveStateFailing = false,
  ): void {
    if (this.paused) return;
    if (
      this.isWorkspaceLiveStateEnabled(entry.query.workspaceCwd) &&
      !(
        allowWhileLiveStateFailing &&
        this.liveStateFailureStreaks.has(entry.query.workspaceCwd)
      )
    ) {
      return;
    }
    if (this.isHidden()) {
      entry.nextPollAt = Date.now();
      this.setSnapshot(entry, { ...entry.snapshot, stale: true });
      return;
    }
    const now = Date.now();
    if (entry.retryAt !== undefined && now < entry.retryAt) {
      this.scheduleEntryTimer(entry, entry.retryAt - now);
      return;
    }
    if (
      priority === 'poll' &&
      (entry.runningRevision !== undefined || entry.queuedJob)
    ) {
      this.schedulePollFromNow(entry);
      return;
    }
    if (entry.queuedJob) {
      this.ensureScheduled(entry, PRIORITY[priority], true);
      return;
    }
    if (entry.runningRevision !== undefined) {
      if (entry.runningRevision < entry.desiredRevision) {
        this.ensureScheduled(entry, PRIORITY[priority], true);
      }
      return;
    }
    entry.desiredRevision += 1;
    this.setSnapshot(entry, { ...entry.snapshot, stale: true });
    this.ensureScheduled(entry, PRIORITY[priority], true);
  }

  private ensureScheduled(
    entry: CatalogEntry,
    priority: number,
    background: boolean,
  ): void {
    if (entry.runningRevision !== undefined) {
      entry.trailingPriority = Math.min(
        entry.trailingPriority ?? priority,
        priority,
      );
      entry.trailingBackground =
        (entry.trailingBackground ?? true) && background;
      return;
    }
    if (entry.queuedJob) {
      if (
        entry.queuedJob.staged &&
        entry.desiredRevision > entry.queuedJob.staged.revision
      ) {
        entry.trailingPriority = Math.min(
          entry.trailingPriority ?? priority,
          priority,
        );
        entry.trailingBackground =
          (entry.trailingBackground ?? true) && background;
        return;
      }
      entry.queuedJob.priority = Math.min(entry.queuedJob.priority, priority);
      entry.queuedJob.background = entry.queuedJob.background && background;
      this.sortQueue();
      this.drainQueue();
      return;
    }
    const job: QueueJob = {
      entry,
      priority,
      background,
      sequence: this.queueSequence++,
    };
    entry.queuedJob = job;
    this.queue.push(job);
    this.setSnapshot(entry, { ...entry.snapshot, loading: true });
    this.sortQueue();
    this.drainQueue();
  }

  private sortQueue(): void {
    this.queue.sort(
      (left, right) =>
        left.priority - right.priority || left.sequence - right.sequence,
    );
  }

  private drainQueue(): void {
    if (this.paused) return;
    while (this.activeRequests < 2) {
      const index = this.queue.findIndex(
        (job) => !job.background || this.activeBackgroundRequests < 1,
      );
      if (index < 0) return;
      const [job] = this.queue.splice(index, 1);
      if (!job) return;
      job.entry.queuedJob = undefined;
      this.startJob(job);
    }
  }

  private startJob(job: QueueJob): void {
    const entry = job.entry;
    const revision = job.staged?.revision ?? entry.desiredRevision;
    entry.runningRevision = revision;
    entry.runningStaged = job.staged !== undefined;
    this.activeRequests += 1;
    if (job.background) this.activeBackgroundRequests += 1;

    const sequence = job.sequence + 1;
    entry.runningRequest = sequence;
    const archiveRevision = this.archiveMarkRevision;
    const request = this.fetchPage(entry.query);
    let completion: Promise<void>;
    if (job.staged) {
      const staged = job.staged;
      let result: DaemonSessionListPage | undefined;
      let failure: Error | undefined;
      completion = request
        .then(
          (page) => {
            entry.stagedRequest = sequence;
            entry.stagedArchiveRevision = archiveRevision;
            result = page;
          },
          (error: unknown) => {
            failure = normalizeError(error);
          },
        )
        .finally(() => this.finishJob(entry, job, revision))
        .then(() => {
          if (failure) staged.reject(failure);
          else staged.resolve(result!);
        });
    } else {
      // A staged job at the same revision owns it: a trailing non-staged
      // job materialized by finishJob for a staged-owned revision must not
      // publish a page or settle waiters ahead of (or against) the staged
      // commit.
      const stagedOwnsRevision = (): boolean =>
        entry.queuedJob?.staged?.revision === revision ||
        (entry.runningStaged === true && entry.runningRevision === revision);
      completion = request
        .then(
          (page) => {
            if (entry.desiredRevision === revision) {
              if (stagedOwnsRevision()) return;
              entry.acceptedRevision = revision;
              entry.loadedRequest = sequence;
              entry.invalidated = false;
              entry.contentInvalidated = false;
              entry.retryAt = undefined;
              page = this.applyInFlightArchiveMarks(
                entry.query,
                page,
                archiveRevision,
              );
              this.setSnapshot(
                entry,
                {
                  page,
                  loading: false,
                  stale: false,
                  updatedAt: Date.now(),
                },
                { notifyWorkspacePages: true },
              );
              this.reconcileCommittedPage(entry.query, page, archiveRevision);
              this.clearLiveStateError(entry.query.workspaceCwd);
              this.resolveWaiters(entry, page);
            }
          },
          (error: unknown) => {
            if (entry.desiredRevision !== revision) return;
            if (stagedOwnsRevision()) return;
            const normalized = normalizeError(error);
            if (this.paused || isDaemonUnavailableError(error)) {
              this.setSnapshot(entry, { ...entry.snapshot, loading: false });
              this.rejectWaiters(entry, revision, normalized);
              return;
            }
            entry.retryAt = Date.now() + SESSION_CATALOG_ERROR_RETRY_MS;
            this.setSnapshot(
              entry,
              {
                ...entry.snapshot,
                loading: false,
                stale: true,
                error: normalized,
              },
              { notifyWorkspacePages: true },
            );
            this.rejectWaiters(entry, revision, normalized);
          },
        )
        .finally(() => this.finishJob(entry, job, revision));
    }
    entry.runningPromise = completion;
    void completion;
  }

  private finishJob(
    entry: CatalogEntry,
    job: QueueJob,
    revision: number,
  ): void {
    entry.runningRevision = undefined;
    entry.runningRequest = undefined;
    entry.runningPromise = undefined;
    entry.runningStaged = undefined;
    this.activeRequests -= 1;
    if (job.background) this.activeBackgroundRequests -= 1;
    if (
      entry.desiredRevision > revision &&
      entry.trailingPriority !== undefined
    ) {
      const priority = entry.trailingPriority;
      const background = entry.trailingBackground ?? true;
      entry.trailingPriority = undefined;
      entry.trailingBackground = undefined;
      if (!background || (!this.isHidden() && entry.subscribers.size > 0)) {
        this.ensureScheduled(entry, priority, background);
      } else {
        if (entry.snapshot.loading) {
          this.setSnapshot(entry, { ...entry.snapshot, loading: false });
        }
        this.schedulePollFromNow(entry);
        if (entry.subscribers.size === 0) this.scheduleCleanup(entry);
      }
    } else {
      entry.trailingPriority = undefined;
      entry.trailingBackground = undefined;
      if (entry.snapshot.loading) {
        this.setSnapshot(entry, { ...entry.snapshot, loading: false });
      }
      this.schedulePollFromNow(entry);
      if (entry.subscribers.size === 0) this.scheduleCleanup(entry);
    }
    this.drainQueue();
  }

  private fetchStagedPage(
    entry: CatalogEntry,
    revision: number,
  ): Promise<DaemonSessionListPage> {
    return new Promise((resolve, reject) => {
      // A staged fetch supersedes a pending non-staged job for the same
      // entry — its waiters settle via the fenced commit instead.
      if (entry.queuedJob && !entry.queuedJob.staged) {
        this.removeQueuedJob(entry);
      }
      const job: QueueJob = {
        entry,
        priority: PRIORITY.interactive,
        background: false,
        sequence: this.queueSequence++,
        staged: { revision, resolve, reject },
      };
      entry.queuedJob = job;
      this.queue.push(job);
      this.setSnapshot(entry, { ...entry.snapshot, loading: true });
      this.sortQueue();
      this.drainQueue();
    });
  }

  private reconcileCommittedPage(
    query: SessionCatalogQuery,
    page: DaemonSessionListPage,
    archiveRevision: number,
  ): void {
    if ((query.options.archiveState ?? 'active') === 'active') {
      this.reconcileActiveSessions(
        page.sessions,
        archiveRevision,
        query.workspaceCwd,
      );
    }
  }

  private applyInFlightArchiveMarks(
    query: SessionCatalogQuery,
    page: DaemonSessionListPage,
    archiveRevision: number,
  ): DaemonSessionListPage {
    if (
      this.archiveMarkRevision === archiveRevision ||
      !this.archivedSessionIdsByWorkspace.size ||
      (query.options.archiveState ?? 'active') !== 'active'
    )
      return page;
    const cwd = normalizeWorkspaceRouteCwd(query.workspaceCwd);
    return {
      ...page,
      sessions: page.sessions.map((row) =>
        normalizeWorkspaceRouteCwd(row.workspaceCwd) === cwd &&
        this.getSessionArchivedRevision(row.sessionId, cwd) > archiveRevision
          ? { ...row, isArchived: true }
          : row,
      ),
    };
  }

  private async fetchPage(
    query: SessionCatalogQuery,
  ): Promise<DaemonSessionListPage> {
    const page = await (query.routeKind === 'qualified'
      ? this.client
          .workspaceByCwd(query.workspaceCwd)
          .listWorkspaceSessionsPage(query.options)
      : this.client.listWorkspaceSessionsPage(
          query.workspaceCwd,
          query.options,
        ));
    return {
      ...page,
      sessions: page.sessions.map((session) =>
        session.workspaceCwd
          ? session
          : { ...session, workspaceCwd: query.workspaceCwd },
      ),
    };
  }

  private resolveWaiters(
    entry: CatalogEntry,
    page: DaemonSessionListPage,
  ): void {
    const pending: Waiter[] = [];
    for (const waiter of entry.waiters) {
      if (waiter.revision <= entry.acceptedRevision) waiter.resolve(page);
      else pending.push(waiter);
    }
    entry.waiters = pending;
  }

  private rejectWaiters(
    entry: CatalogEntry,
    revision: number,
    error: Error,
  ): void {
    const pending: Waiter[] = [];
    for (const waiter of entry.waiters) {
      if (waiter.revision <= revision) waiter.reject(error);
      else pending.push(waiter);
    }
    entry.waiters = pending;
  }

  private setSnapshot(
    entry: CatalogEntry,
    snapshot: SessionCatalogSnapshot,
    options: { notifyWorkspacePages?: boolean } = {},
  ): void {
    const next = this.applyPendingSessionTitles(
      entry.query.workspaceCwd,
      snapshot,
    );
    if (entry.snapshot === next) return;
    const pageChanged = entry.snapshot.page !== next.page;
    const errorChanged = entry.snapshot.error !== next.error;
    if (options.notifyWorkspacePages === true && pageChanged) {
      entry.lastCommittedSeq = ++this.commitSeq;
    }
    entry.snapshot = next;
    if (pageChanged && next.page) {
      this.rememberSessionDisplayNames(
        next.page.sessions,
        entry.query.workspaceCwd,
      );
    }
    for (const subscriber of entry.subscribers) subscriber.listener();
    if (
      options.notifyWorkspacePages === true &&
      (pageChanged || errorChanged)
    ) {
      this.notifyWorkspacePageListeners(entry.query.workspaceCwd);
    }
  }

  private notifyWorkspacePageListeners(workspaceCwd: string): void {
    this.catalogRevision += 1;
    for (const listener of [...this.catalogPageListeners]) listener();
    const listeners = this.workspacePageListeners.get(
      normalizeWorkspaceRouteCwd(workspaceCwd),
    );
    if (!listeners || listeners.size === 0) return;
    for (const listener of [...listeners]) listener();
  }

  private applyPendingSessionTitles(
    workspaceCwd: string,
    snapshot: SessionCatalogSnapshot,
  ): SessionCatalogSnapshot {
    const page = snapshot.page;
    if (!page) return snapshot;
    const nextPage = this.applyPendingSessionTitlesToPage(workspaceCwd, page);
    return nextPage === page ? snapshot : { ...snapshot, page: nextPage };
  }

  private applyPendingSessionTitlesToPage(
    workspaceCwd: string,
    page: DaemonSessionListPage,
  ): DaemonSessionListPage {
    const pending = this.pendingSessionTitles.get(workspaceCwd);
    if (!pending || pending.size === 0 || page.sessions.length === 0) {
      return page;
    }
    let changed = false;
    const sessions = page.sessions.map((session) => {
      const pendingTitle = pending.get(session.sessionId);
      if (pendingTitle === undefined) return session;
      // A real custom title confirms the rename; stop overriding and keep
      // the daemon's authoritative name.
      if (session.titleSource !== undefined) {
        pending.delete(session.sessionId);
        return session;
      }
      // The pending title also beats the daemon's first-prompt label (which
      // has no titleSource) until the rename lands.
      if (session.displayName === pendingTitle) return session;
      changed = true;
      return { ...session, displayName: pendingTitle };
    });
    return changed ? { ...page, sessions } : page;
  }

  private resetPollSchedule(entry: CatalogEntry): void {
    this.schedulePollFromNow(entry);
  }

  private schedulePollFromNow(entry: CatalogEntry): void {
    this.clearPollTimer(entry);
    if (this.paused) return;
    if (this.isWorkspaceLiveStateEnabled(entry.query.workspaceCwd)) {
      entry.nextPollAt = undefined;
      return;
    }
    const now = Date.now();
    if (this.isHidden() && entry.invalidated) {
      entry.nextPollAt = Math.min(entry.nextPollAt ?? now, now);
      return;
    }
    const interval = getPollInterval(entry);
    if (
      interval === undefined &&
      (entry.retryAt === undefined || !hasAutoLoadSubscriber(entry))
    ) {
      entry.nextPollAt = undefined;
      return;
    }
    const delay = Math.max(
      0,
      entry.retryAt !== undefined && entry.retryAt > now
        ? entry.retryAt - now
        : (interval ?? SESSION_CATALOG_ERROR_RETRY_MS),
    );
    entry.nextPollAt = now + delay;
    if (!this.isHidden()) this.scheduleEntryTimer(entry, delay);
  }

  private scheduleEntryTimer(entry: CatalogEntry, delay: number): void {
    this.clearPollTimer(entry);
    entry.pollTimer = setTimeout(
      () => {
        entry.pollTimer = undefined;
        const interval = getPollInterval(entry);
        if (entry.retryAt !== undefined && Date.now() >= entry.retryAt) {
          this.requestBackground(entry, 'initial');
        } else if (interval !== undefined) {
          this.requestBackground(entry, 'poll');
        } else if (
          hasAutoLoadSubscriber(entry) &&
          (entry.snapshot.page === undefined || entry.snapshot.stale)
        ) {
          this.requestBackground(entry, 'initial');
        }
      },
      Math.max(0, delay),
    );
  }

  private clearPollTimer(entry: CatalogEntry): void {
    if (entry.pollTimer !== undefined) clearTimeout(entry.pollTimer);
    entry.pollTimer = undefined;
  }

  private removeQueuedJob(entry: CatalogEntry): void {
    const job = entry.queuedJob;
    if (!job) return;
    const index = this.queue.indexOf(job);
    if (index >= 0) this.queue.splice(index, 1);
    entry.queuedJob = undefined;
    job.staged?.reject(new Error('Staged session catalog request superseded'));
  }

  private scheduleCleanup(entry: CatalogEntry): void {
    if (entry.cleanupTimer !== undefined) clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = setTimeout(() => {
      entry.cleanupTimer = undefined;
      if (
        entry.subscribers.size > 0 ||
        entry.runningRevision !== undefined ||
        entry.queuedJob ||
        entry.waiters.length > 0
      ) {
        this.scheduleCleanup(entry);
        return;
      }
      const hadPage = entry.snapshot.page !== undefined;
      this.entries.delete(entry.key);
      // Drop the index too: it is the last reference keeping the evicted
      // page's summaries alive between this cleanup and the next peek.
      this.peekIndex = null;
      if (hadPage) {
        this.notifyWorkspacePageListeners(entry.query.workspaceCwd);
      }
    }, SESSION_CATALOG_RETENTION_MS);
  }

  private isHidden(): boolean {
    return typeof document !== 'undefined' && document.hidden;
  }

  private updateVisibilityListener(): void {
    const needsListener = Array.from(this.entries.values()).some(
      (entry) => entry.subscribers.size > 0,
    );
    if (
      needsListener &&
      !this.visibilityListening &&
      typeof document !== 'undefined'
    ) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.visibilityListening = true;
    } else if (!needsListener) {
      this.removeVisibilityListener();
    }
  }

  private isCompatibleWorkspaceEntry(
    entry: CatalogEntry,
    workspaceCwd: string,
    options: DaemonSessionListPageOptions,
  ): boolean {
    return (
      entry.query.workspaceCwd === workspaceCwd &&
      isCompatibleWorkspaceOptions(entry.query.options, options)
    );
  }

  /**
   * Returns a freshly committed page from a compatible workspace query when
   * still within `maxAgeMs` and not invalidated, allowing multi-workspace
   * surfaces like RecentSessions to avoid redundant same-second fetches.
   */
  getFreshWorkspacePage(
    workspaceCwd: string,
    options: DaemonSessionListPageOptions,
    maxAgeMs: number,
    routeKind?: SessionCatalogRouteKind,
  ): DaemonSessionListPage | undefined {
    const now = Date.now();
    let bestPage: DaemonSessionListPage | undefined;
    let bestUpdatedAt = -1;
    for (const entry of this.entries.values()) {
      if (routeKind && entry.query.routeKind !== routeKind) continue;
      if (!this.isCompatibleWorkspaceEntry(entry, workspaceCwd, options)) {
        continue;
      }
      const { snapshot } = entry;
      if (!isFreshLandedPage(entry) || snapshot.updatedAt === undefined) {
        continue;
      }
      const liveVerifiedAt =
        entry.liveStateCatalogVerifiedAt !== undefined &&
        entry.liveStateCatalogVerifiedAt > snapshot.updatedAt &&
        entry.query.options.archiveState !== 'archived' &&
        this.isWorkspaceLiveStateEnabled(workspaceCwd) &&
        this.liveSessionsByWorkspace.has(workspaceCwd)
          ? Math.min(
              entry.liveStateCatalogVerifiedAt,
              snapshot.updatedAt + LIVE_STATE_CATALOG_VERIFIED_MAX_AGE_MS,
            )
          : snapshot.updatedAt;
      const freshnessAt = Math.max(snapshot.updatedAt, liveVerifiedAt);
      const ageMs = now - freshnessAt;
      if (ageMs < 0 || ageMs > maxAgeMs) continue;
      if (freshnessAt > bestUpdatedAt) {
        bestUpdatedAt = freshnessAt;
        bestPage = snapshot.page;
      }
    }
    return bestPage;
  }

  async getFreshOrInFlightWorkspacePage(
    workspaceCwd: string,
    options: DaemonSessionListPageOptions,
    maxAgeMs: number,
    signal?: AbortSignal,
    routeKind?: SessionCatalogRouteKind,
  ): Promise<DaemonSessionListPage | undefined> {
    const fresh = this.getFreshWorkspacePage(
      workspaceCwd,
      options,
      maxAgeMs,
      routeKind,
    );
    if (fresh !== undefined) return fresh;
    let pending: Promise<void> | undefined;
    for (const entry of this.entries.values()) {
      if (routeKind && entry.query.routeKind !== routeKind) continue;
      if (!this.isCompatibleWorkspaceEntry(entry, workspaceCwd, options)) {
        continue;
      }
      if (entry.runningPromise !== undefined) {
        pending = entry.runningPromise;
        break;
      }
    }
    if (!pending || signal?.aborted) return undefined;
    await new Promise<void>((resolve) => {
      if (!signal) {
        void pending.finally(resolve);
        return;
      }
      const onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      void pending.finally(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
    if (signal?.aborted) return undefined;
    return this.getFreshWorkspacePage(
      workspaceCwd,
      options,
      maxAgeMs,
      routeKind,
    );
  }

  private removeVisibilityListener(): void {
    if (!this.visibilityListening || typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.visibilityListening = false;
  }

  private readonly onVisibilityChange = (): void => {
    if (this.paused) return;
    if (this.isHidden()) {
      for (const entry of this.entries.values()) {
        this.clearPollTimer(entry);
        if (entry.queuedJob?.background && entry.waiters.length === 0) {
          entry.nextPollAt = Date.now();
          this.removeQueuedJob(entry);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            loading: entry.runningRevision !== undefined,
          });
        }
      }
      return;
    }
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (entry.subscribers.size === 0) continue;
      if (
        entry.snapshot.stale &&
        entry.nextPollAt !== undefined &&
        entry.nextPollAt <= now
      ) {
        entry.nextPollAt = undefined;
        this.requestBackground(entry, 'initial');
        continue;
      }
      if (
        hasAutoLoadSubscriber(entry) &&
        (entry.snapshot.page === undefined || entry.snapshot.stale)
      ) {
        this.requestBackground(entry, 'initial');
        continue;
      }
      const interval = getPollInterval(entry);
      if (interval === undefined) continue;
      if (entry.nextPollAt !== undefined && entry.nextPollAt <= now) {
        this.requestBackground(entry, 'poll');
      } else {
        this.scheduleEntryTimer(
          entry,
          Math.max(0, (entry.nextPollAt ?? now + interval) - now),
        );
      }
    }
  };
}

const stores = new WeakMap<DaemonClient, SessionCatalogStore>();

export function getSessionCatalogStore(
  client: DaemonClient,
): SessionCatalogStore {
  let store = stores.get(client);
  if (!store) {
    store = new SessionCatalogStore(client);
    stores.set(client, store);
  }
  return store;
}

export function loadSessionCatalogOnce(
  client: DaemonClient,
  query: SessionCatalogQuery,
  options?: { fresh?: boolean; bypassRetry?: boolean },
): Promise<DaemonSessionListPage> {
  return getSessionCatalogStore(client).loadOnce(query, options);
}

/** Sync read of a cached display name; see `SessionCatalogStore.peekSessionDisplayName`. */
export function peekSessionCatalogDisplayName(
  client: DaemonClient,
  sessionId: string | undefined,
  workspaceCwd: string | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  return getSessionCatalogStore(client).peekSessionDisplayName(
    sessionId,
    workspaceCwd,
  );
}

/** Sync read of a known display name, including workspace-less sessions (e.g. Live). */
export function peekKnownSessionDisplayName(
  client: DaemonClient,
  sessionId: string | undefined,
  workspaceCwd: string | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  return getSessionCatalogStore(client).peekKnownSessionDisplayName(
    sessionId,
    workspaceCwd,
  );
}

export function rememberSessionDisplayName(
  client: DaemonClient,
  sessionId: string | undefined,
  displayName: string | undefined,
  workspaceCwd?: string,
): void {
  if (!sessionId || !displayName?.trim()) return;
  getSessionCatalogStore(client).rememberSessionDisplayName(
    sessionId,
    displayName,
    workspaceCwd,
  );
}

export function rememberSessionDisplayNames(
  client: DaemonClient,
  sessions: readonly {
    sessionId: string;
    displayName?: string;
    workspaceCwd?: string;
  }[],
  fallbackWorkspaceCwd?: string,
): void {
  if (sessions.length === 0) return;
  getSessionCatalogStore(client).rememberSessionDisplayNames(
    sessions,
    fallbackWorkspaceCwd,
  );
}

export function mergeWorkspacePageSessions<
  T extends { sessionId: string; displayName?: string; workspaceCwd?: string },
>(
  client: DaemonClient,
  previous: readonly T[] | undefined,
  incoming: readonly T[],
  workspaceCwd: string,
  getKey: (session: T) => string,
): T[] {
  const normalized = incoming.map((session) =>
    session.workspaceCwd ? session : { ...session, workspaceCwd },
  );
  rememberSessionDisplayNames(client, normalized, workspaceCwd);
  const merged = new Map<string, T>();
  for (const session of [...(previous ?? []), ...normalized]) {
    merged.set(getKey(session), session);
  }
  return [...merged.values()];
}

/** Sync read of a cached session summary across workspaces; see `SessionCatalogStore.peekSessionSummary`. */
export function peekSessionCatalogSummary(
  client: DaemonClient,
  sessionId: string | undefined,
  preferredWorkspaceCwd?: string,
): DaemonSessionSummary | undefined {
  if (!sessionId) return undefined;
  return getSessionCatalogStore(client).peekSessionSummary(
    sessionId,
    preferredWorkspaceCwd,
  );
}

export function subscribeSessionCatalogWorkspacePages(
  client: DaemonClient,
  workspaceCwd: string,
  listener: () => void,
): () => void {
  return getSessionCatalogStore(client).subscribeWorkspacePages(
    workspaceCwd,
    listener,
  );
}

/** Sync read of one coherent cached listing page; see `SessionCatalogStore.peekWorkspaceSessions`. */
export function peekSessionCatalogWorkspaceSessions(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  sessionId?: string,
): readonly DaemonSessionSummary[] {
  if (!workspaceCwd) return [];
  return getSessionCatalogStore(client).peekWorkspaceSessions(
    workspaceCwd,
    sessionId,
  );
}

/** Records permanently deleted sessions so orphan child views drop stale parent links immediately. */
export function markSessionCatalogDeleted(
  client: DaemonClient,
  sessionIds: readonly string[],
  workspaceCwd?: string,
): void {
  if (sessionIds.length === 0) return;
  getSessionCatalogStore(client).markSessionsDeleted(sessionIds, workspaceCwd);
}

export function markStandaloneSessionCatalogDeleted(
  client: DaemonClient,
  sessionIds: readonly string[],
): void {
  if (sessionIds.length === 0) return;
  getSessionCatalogStore(client).markStandaloneSessionsDeleted(sessionIds);
}

export function isSessionCatalogDeleted(
  client: DaemonClient,
  sessionId: string | undefined,
  workspaceCwd?: string,
): boolean {
  if (!sessionId) return false;
  return getSessionCatalogStore(client).isSessionDeleted(
    sessionId,
    workspaceCwd,
  );
}

export function markSessionCatalogArchived(
  client: DaemonClient,
  sessionIds: readonly string[],
  workspaceCwd?: string,
): void {
  if (sessionIds.length === 0) return;
  getSessionCatalogStore(client).markSessionsArchived(sessionIds, workspaceCwd);
}

export function unmarkSessionCatalogArchived(
  client: DaemonClient,
  sessionIds: readonly string[],
  workspaceCwd?: string,
): void {
  if (sessionIds.length === 0) return;
  getSessionCatalogStore(client).unmarkSessionsArchived(
    sessionIds,
    workspaceCwd,
  );
}

export function isSessionCatalogArchived(
  client: DaemonClient,
  sessionId: string | undefined,
  workspaceCwd?: string,
): boolean {
  if (!sessionId) return false;
  return getSessionCatalogStore(client).isSessionArchived(
    sessionId,
    workspaceCwd,
  );
}
