import { useDaemonAvailability } from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  useActions,
  useSessions,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonClient,
  DaemonBackgroundTurn,
  DaemonSessionArchiveState,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  getSessionCatalogQueryKey,
  getSessionCatalogStore,
  resolveSessionCatalogRouteKind,
  SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
  type OptimisticCreatedSessionInput,
  type SessionCatalogQuery,
  type SessionCatalogSnapshot,
} from './session-catalog-store';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';

const EMPTY_SNAPSHOTS: readonly SessionCatalogSnapshot[] = [];
const EMPTY_QUERIES: readonly SessionCatalogQuery[] = [];

interface SessionCatalogHookOptions {
  autoLoad?: boolean;
  enabled?: boolean;
  maxAgeMs?: number;
  pollIntervalMs?: number;
}

interface SessionCatalogQueriesOptions extends SessionCatalogHookOptions {
  pollQueries?: (query: SessionCatalogQuery, index: number) => boolean;
  retainStagedPage?: (query: SessionCatalogQuery, index: number) => boolean;
}

export interface WebShellSessionsOptions extends SessionCatalogHookOptions {
  sortBy?: DaemonSessionListPageOptions['sortBy'];
  groupByParent?: boolean;
  pageSize?: number;
  cursor?: string;
  archiveState?: DaemonSessionArchiveState;
  view?: 'organized';
  group?: string;
  sourceType?: string;
  sourceId?: string;
  parentSessionId?: string;
  liveOnly?: boolean;
}

export function useSessionCatalogQuery(
  client: DaemonClient,
  query: SessionCatalogQuery | undefined,
  options: SessionCatalogHookOptions = {},
) {
  const {
    autoLoad = false,
    enabled = true,
    maxAgeMs,
    pollIntervalMs,
  } = options;
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const queryKey = query ? getSessionCatalogQueryKey(query) : undefined;
  const stableQueryRef = useRef<{
    key?: string;
    query?: SessionCatalogQuery;
  }>({});
  if (stableQueryRef.current.key !== queryKey) {
    stableQueryRef.current = { key: queryKey, query };
  }
  const stableQuery = stableQueryRef.current.query;

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled || !stableQuery) return () => undefined;
      return store.subscribe(stableQuery, listener, {
        autoLoad,
        ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
        ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
      });
    },
    [autoLoad, enabled, maxAgeMs, pollIntervalMs, stableQuery, store],
  );
  const getSnapshot = useCallback(
    () =>
      enabled && stableQuery
        ? store.getSnapshot(stableQuery)
        : store.getEmptySnapshot(),
    [enabled, stableQuery, store],
  );
  const getServerSnapshot = useCallback(
    () => store.getEmptySnapshot(),
    [store],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );
  const reload = useCallback(
    (options: { interactive?: boolean } = {}) => {
      if (!enabled || !stableQuery) return Promise.resolve(undefined);
      return store.refresh(stableQuery, options);
    },
    [enabled, stableQuery, store],
  );

  return {
    ...snapshot,
    sessions: snapshot.page?.sessions ?? [],
    nextCursor: snapshot.page?.nextCursor,
    liveMergeFailed: snapshot.page?.liveMergeFailed === true,
    truncated: snapshot.page?.truncated === true,
    reload,
  };
}

export function useSessionCatalogQueries(
  client: DaemonClient,
  queries: readonly SessionCatalogQuery[],
  options: SessionCatalogQueriesOptions = {},
): readonly SessionCatalogSnapshot[] {
  const {
    autoLoad = false,
    enabled = true,
    maxAgeMs,
    pollIntervalMs,
    pollQueries,
    retainStagedPage,
  } = options;
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const queriesKey = queries.map(getSessionCatalogQueryKey).join('\n');
  const stableQueriesRef = useRef<{
    key?: string;
    queries: readonly SessionCatalogQuery[];
  }>({ queries: EMPTY_QUERIES });
  if (stableQueriesRef.current.key !== queriesKey) {
    stableQueriesRef.current = { key: queriesKey, queries: [...queries] };
  }
  const stableQueries = stableQueriesRef.current.queries;
  const pollMask =
    pollIntervalMs === undefined
      ? ''
      : stableQueries
          .map((query, index) =>
            (pollQueries?.(query, index) ?? true) ? '1' : '0',
          )
          .join('');
  const cachedSnapshots = useRef<readonly SessionCatalogSnapshot[]>([]);
  const subscriptionOptions = useCallback(
    (poll: boolean, retain: boolean) => ({
      autoLoad,
      ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
      ...(pollIntervalMs !== undefined && poll ? { pollIntervalMs } : {}),
      ...(retain ? { excludeFromStagedRefresh: true } : {}),
    }),
    [autoLoad, maxAgeMs, pollIntervalMs],
  );
  const pollMaskRef = useRef(pollMask);
  pollMaskRef.current = pollMask;
  const subscriptionsRef = useRef<{
    listener: () => void;
    entries: { unsubscribe: () => void; poll: boolean }[];
  } | null>(null);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) return () => undefined;
      const entries = stableQueries.map((query, index) => {
        const poll = pollMaskRef.current[index] === '1';
        return {
          unsubscribe: store.subscribe(
            query,
            listener,
            subscriptionOptions(
              poll,
              retainStagedPage?.(query, index) ?? false,
            ),
          ),
          poll,
        };
      });
      subscriptionsRef.current = { listener, entries };
      return () => {
        subscriptionsRef.current = null;
        for (const entry of entries) entry.unsubscribe();
      };
    },
    [enabled, stableQueries, store, subscriptionOptions, retainStagedPage],
  );
  // Only the queries whose poll bit actually flipped are re-subscribed: a full
  // fan-out teardown would restart every other workspace's poll schedule and
  // could re-fetch its stale entries.
  useEffect(() => {
    const active = subscriptionsRef.current;
    if (!active) return;
    let changed = false;
    stableQueries.forEach((query, index) => {
      const entry = active.entries[index];
      if (!entry) return;
      const poll = pollMask[index] === '1';
      if (entry.poll === poll) return;
      entry.unsubscribe();
      entry.unsubscribe = store.subscribe(
        query,
        active.listener,
        subscriptionOptions(poll, retainStagedPage?.(query, index) ?? false),
      );
      entry.poll = poll;
      changed = true;
    });
    if (changed) active.listener();
  }, [pollMask, stableQueries, store, subscriptionOptions, retainStagedPage]);
  const getSnapshot = useCallback(() => {
    if (!enabled || stableQueries.length === 0) {
      cachedSnapshots.current = EMPTY_SNAPSHOTS;
      return cachedSnapshots.current;
    }
    const next = stableQueries.map((query) => store.getSnapshot(query));
    const current = cachedSnapshots.current;
    if (
      current.length === next.length &&
      current.every((snapshot, index) => snapshot === next[index])
    ) {
      return current;
    }
    cachedSnapshots.current = next;
    return next;
  }, [enabled, stableQueries, store]);

  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_SNAPSHOTS);
}

/**
 * Whether the daemon reports a prompt in flight for `sessionId`, together with
 * whether that answer is allowed to *settle* a running turn.
 *
 * Only a live-state response observed after this session became the target is
 * `authoritative`. A cached response can still light the indicator, but cannot
 * settle a newer `/load` snapshot. The catalog-page fallback cannot settle
 * either: the page is bounded, so a running session may simply have fallen off
 * a fresher first page (#9487).
 */
export function useSessionActivePromptState(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): {
  hasActivePrompt: boolean;
  activeWorkState: DaemonSessionSummary['activeWorkState'];
  backgroundTurn?: DaemonBackgroundTurn;
  authoritative: boolean;
  observationRevision: number | undefined;
  requestStartedAt?: number;
} {
  const available = useDaemonAvailability() === 'available';
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const subscribeLiveSessionObservations = useCallback(
    (listener: () => void) =>
      workspaceCwd
        ? store.subscribeLiveSessionObservations(workspaceCwd, listener)
        : () => undefined,
    [store, workspaceCwd],
  );
  // Track the session's own live flag, not just whether the workspace has any
  // live-state coverage: a coverage boolean stays `true` across polls, so
  // `useSyncExternalStore` would bail out of re-rendering on the one change
  // that matters — this session's prompt starting or finishing — and the
  // reader would keep serving whatever it last happened to render (#9487).
  // `undefined` distinguishes "no live-state response covers this workspace"
  // from "covered, and this session has no prompt in flight".
  const getLiveSessionRevision = useCallback(
    () =>
      workspaceCwd ? store.getLiveSessionRevision(workspaceCwd) : undefined,
    [store, workspaceCwd],
  );
  const liveSessionRevision = useSyncExternalStore(
    subscribeLiveSessionObservations,
    getLiveSessionRevision,
    () => undefined,
  );
  const liveSession =
    liveSessionRevision !== undefined && sessionId !== undefined
      ? store.getLiveSession(workspaceCwd!, sessionId)
      : undefined;
  const liveActivePrompt =
    liveSessionRevision === undefined
      ? undefined
      : liveSession?.hasActivePrompt === true;
  const liveActiveWorkState = liveSession?.activeWorkState;
  const hasLiveSessions = liveActivePrompt !== undefined;
  const authorityBaselineRef = useRef<
    | {
        workspaceCwd: string | undefined;
        sessionId: string | undefined;
        revision: number | undefined;
      }
    | undefined
  >(undefined);
  if (
    !authorityBaselineRef.current ||
    authorityBaselineRef.current.workspaceCwd !== workspaceCwd ||
    authorityBaselineRef.current.sessionId !== sessionId
  ) {
    authorityBaselineRef.current = {
      workspaceCwd,
      sessionId,
      revision: liveSessionRevision,
    };
  }
  const liveAnswerIsFreshForTarget =
    available &&
    liveSessionRevision !== undefined &&
    liveSessionRevision !== authorityBaselineRef.current.revision;
  // The live-state response is authoritative and independent of catalog
  // paging. Arm the full-catalog fallback only when nothing tracks live-state
  // for this workspace — i.e. the daemon lacks workspace_session_live_state.
  // Evaluating in an effect (after mount) lets the sidebar's live-state
  // retain win first; deciding at render time would fire one redundant
  // full-catalog fetch on every page load before the first live-state
  // response arrives, breaking the "no catalog polling" smoke contract.
  const [catalogFallbackArmed, setCatalogFallbackArmed] = useState(false);
  useEffect(() => {
    setCatalogFallbackArmed(
      Boolean(
        workspaceCwd &&
          !hasLiveSessions &&
          !store.isWorkspaceLiveStateEnabled(workspaceCwd),
      ),
    );
  }, [store, workspaceCwd, hasLiveSessions]);
  const catalogQuery = useMemo<SessionCatalogQuery | undefined>(() => {
    if (!catalogFallbackArmed || hasLiveSessions || !workspaceCwd) {
      return undefined;
    }
    return { routeKind: 'qualified', workspaceCwd, options: {} };
  }, [catalogFallbackArmed, hasLiveSessions, workspaceCwd]);
  // autoLoad keeps the fallback page loading (and the store's error-retry
  // timer armed) for observer panes that never trigger an invalidation.
  const { sessions, page } = useSessionCatalogQuery(client, catalogQuery, {
    autoLoad: true,
  });
  if (!workspaceCwd || !sessionId) {
    return {
      hasActivePrompt: false,
      activeWorkState: undefined,
      authoritative: false,
      observationRevision: undefined,
    };
  }
  if (liveActivePrompt !== undefined) {
    return {
      hasActivePrompt: liveActivePrompt,
      activeWorkState: liveActiveWorkState,
      backgroundTurn: store.getLiveSession(workspaceCwd, sessionId)
        ?.backgroundTurn,
      authoritative: liveAnswerIsFreshForTarget,
      observationRevision: liveSessionRevision,
      requestStartedAt: store.getLiveSessionRequestStartedAt(workspaceCwd),
    };
  }
  const row = page
    ? sessions.find((session) => session.sessionId === sessionId)
    : undefined;
  return {
    hasActivePrompt: row?.hasActivePrompt === true,
    activeWorkState: row?.activeWorkState,
    backgroundTurn: row?.backgroundTurn,
    // Never settle-grade, whether or not the row is on the page. A row that
    // drops off a bounded page between refetches is indistinguishable from one
    // whose turn ended, and treating that as "the turn ended" is exactly the
    // bug this signal exists to prevent.
    authoritative: false,
    observationRevision: undefined,
  };
}

/**
 * Read the daemon's live prompt state for the surrounding
 * `DaemonSessionProvider`'s session, and publish it back into that provider.
 *
 * Every view that owns a provider needs its own bridge: a split pane and a
 * side task each mount one (via ChatPane), and each is an observer of a turn
 * it did not submit — the case where the event stream alone cannot tell a long
 * silent tool call from a finished turn (#9487). Before authority is available,
 * `undefined` leaves the existing heuristics alone; losing known activity
 * reconciles the provider against a fresh session snapshot.
 *
 * Returns both live facts for callers that need them; the boolean wrapper
 * below preserves the existing prompt-only API.
 */
export function useDaemonSessionActivityBridge(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): {
  hasActivePrompt: boolean;
  activeWorkState: DaemonSessionSummary['activeWorkState'];
} {
  const {
    hasActivePrompt,
    activeWorkState,
    authoritative,
    observationRevision,
    backgroundTurn,
    requestStartedAt,
  } = useSessionActivePromptState(client, workspaceCwd, sessionId);
  // Idempotent, so the main view and its ChatPane sharing one provider both
  // publishing the same value is harmless; a split pane, which renders a
  // ChatPane without an App around it, needs its own.
  const { setDaemonActivePrompt } = useActions();
  // Publish only what may settle a turn. On the catalog-fallback path this is
  // always `undefined`, so the provider never sees a `true` there and no
  // fallback refetch can produce the `true -> undefined` transition that
  // reconciles. A genuine loss of live-state coverage still does.
  const daemonActivePrompt = authoritative ? hasActivePrompt : undefined;
  useEffect(() => {
    // A retained snapshot from before this session became the target may still
    // render its status, but publishing it would let old `false` consume a
    // newer `/load` snapshot. Leave the provider's current owner-scoped value
    // untouched until a fresh response arrives. No revision means coverage was
    // actually lost, so `undefined` must still be published.
    if (!authoritative && observationRevision !== undefined) return;
    setDaemonActivePrompt(
      daemonActivePrompt,
      { workspaceCwd, sessionId },
      backgroundTurn,
      requestStartedAt,
    );
  }, [
    authoritative,
    backgroundTurn,
    daemonActivePrompt,
    observationRevision,
    requestStartedAt,
    sessionId,
    setDaemonActivePrompt,
    workspaceCwd,
  ]);
  return { hasActivePrompt, activeWorkState };
}

export function useDaemonActivePromptBridge(
  client: DaemonClient,
  workspaceCwd: string | undefined,
  sessionId: string | undefined,
): boolean {
  return useDaemonSessionActivityBridge(client, workspaceCwd, sessionId)
    .hasActivePrompt;
}

export interface WorkspaceLiveStateCoverage {
  readonly version: number;
  readonly isEnabled: (workspaceCwd: string) => boolean;
  readonly getUserCount: (workspaceCwd: string) => number;
}

export function useWorkspaceLiveStateCoverage(
  client: DaemonClient,
): WorkspaceLiveStateCoverage {
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeWorkspaceLiveState(listener),
    [store],
  );
  const getSnapshot = useCallback(
    () => store.getWorkspaceLiveStateVersion(),
    [store],
  );
  const version = useSyncExternalStore(subscribe, getSnapshot, () => 0);
  return useMemo(
    () => ({
      version,
      isEnabled: (workspaceCwd: string) =>
        store.isWorkspaceLiveStateEnabled(workspaceCwd),
      getUserCount: (workspaceCwd: string) =>
        store.getWorkspaceLiveStateUserCount(workspaceCwd),
    }),
    [store, version],
  );
}

export function useSessionCatalogPolling(
  client: DaemonClient,
  query: SessionCatalogQuery | undefined,
  pollIntervalMs: number | undefined,
): void {
  useSessionCatalogQuery(client, query, {
    enabled: pollIntervalMs !== undefined,
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
}

export function useSessionCatalogController(client: DaemonClient) {
  const store = useMemo(() => getSessionCatalogStore(client), [client]);
  return useMemo(() => {
    const update = (operation: () => void): void => {
      try {
        operation();
      } catch (error) {
        console.warn('[session-catalog] failed to update catalog:', error);
      }
    };
    return {
      refreshQueries(queries: readonly SessionCatalogQuery[]) {
        for (const query of queries) {
          void store.loadOnce(query, { fresh: true }).catch((error) => {
            if (isDaemonUnavailableError(error)) return;
            console.warn('[session-catalog] failed to refresh catalog:', error);
          });
        }
      },
      invalidateWorkspace(workspaceCwd: string) {
        update(() => store.invalidateWorkspace(workspaceCwd));
      },
      refreshWorkspace(workspaceCwd: string) {
        update(() =>
          store.invalidateWorkspace(workspaceCwd, { interactive: true }),
        );
      },
      sessionCreated(
        workspaceCwd: string,
        sessionId: string,
        metadata?: OptimisticCreatedSessionInput,
      ) {
        update(() => {
          store.insertCreatedSession(workspaceCwd, sessionId, metadata);
          // Coalesce bursty post-create updates (create + rename + first
          // prompt) into one background catalog reconciliation instead of
          // firing an immediate full scan plus a second trailing scan.
          store.scheduleCreatedWorkspaceSync(
            workspaceCwd,
            SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
          );
        });
      },
      promptAdmitted(workspaceCwd: string, sessionId: string) {
        update(() => {
          store.patchSession(workspaceCwd, sessionId, {
            hasActivePrompt: true,
          });
          if (store.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
          if (store.hasPendingCreatedSync(workspaceCwd)) {
            store.scheduleCreatedWorkspaceSync(
              workspaceCwd,
              SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
            );
            return;
          }
          store.invalidateWorkspace(workspaceCwd);
          store.scheduleWorkspaceRefresh(workspaceCwd);
        });
      },
      promptAdmissionUncertain(workspaceCwd: string) {
        update(() => {
          store.invalidateWorkspace(workspaceCwd);
          if (store.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
          store.scheduleWorkspaceRefresh(workspaceCwd);
        });
      },
      renamed(workspaceCwd: string, sessionId: string, displayName: string) {
        update(() => {
          // A landed rename is authoritative; drop the provisional title so
          // the following stale snapshot cannot restore it over this name.
          store.clearPendingSessionTitle(workspaceCwd, sessionId);
          store.patchSession(workspaceCwd, sessionId, { displayName });
          if (
            !store.isWorkspaceLiveStateEnabled(workspaceCwd) &&
            store.hasPendingCreatedSync(workspaceCwd)
          ) {
            store.scheduleCreatedWorkspaceSync(
              workspaceCwd,
              SESSION_CATALOG_CREATED_SYNC_DEBOUNCE_MS,
            );
            return;
          }
          store.invalidateWorkspace(workspaceCwd);
        });
      },
      clearPendingSessionTitle(workspaceCwd: string, sessionId: string) {
        update(() => {
          store.clearPendingSessionTitle(workspaceCwd, sessionId);
        });
      },
      setPendingSessionTitle(
        workspaceCwd: string,
        sessionId: string,
        displayName: string,
      ) {
        update(() => {
          store.setPendingSessionTitle(workspaceCwd, sessionId, displayName);
        });
      },
      toggleSessionPinned(
        workspaceCwd: string,
        session: DaemonSessionSummary,
        toggle: { pinned: boolean; pinnedAt?: string },
      ) {
        update(() =>
          store.applySessionPinToggle(workspaceCwd, session, toggle),
        );
      },
      turnCompleted(workspaceCwd: string, sessionId: string) {
        update(() => {
          if (store.isWorkspaceLiveStateEnabled(workspaceCwd)) {
            // The catalog revision doesn't advance on turn completion; record
            // the completion so the live-state loop can settle it from the
            // response's updatedAt watermark instead of a full catalog scan.
            store.recordSessionActivity(workspaceCwd, sessionId);
            return;
          }
          // Mirror promptAdmitted's optimistic patch: a failed clearing
          // refresh must not pin hasActivePrompt true forever (#9487).
          store.patchSession(workspaceCwd, sessionId, {
            hasActivePrompt: false,
          });
          store.invalidateWorkspace(workspaceCwd);
          store.scheduleWorkspaceRefresh(workspaceCwd);
        });
      },
    };
  }, [store]);
}

export function useWebShellSessions(options: WebShellSessionsOptions = {}) {
  const generatedUiOwner = useContext(McpAppGeneratedUiOwnerContext);
  const {
    autoLoad = false,
    enabled = true,
    maxAgeMs,
    pollIntervalMs,
    sortBy,
    groupByParent,
    pageSize,
    cursor,
    archiveState,
    view,
    group,
    sourceType,
    sourceId,
    parentSessionId,
    liveOnly,
  } = options;
  const workspace = useWorkspace();
  const legacy = useSessions({
    autoLoad: false,
    enabled: false,
    pageSize,
    cursor,
    archiveState,
    view,
    group,
    sourceType,
  });
  const legacyReleaseSession = legacy.releaseSession;
  const controller = useSessionCatalogController(workspace.client);
  const workspaceCwd = workspace.workspaceCwd;
  const listOptions = useMemo<DaemonSessionListPageOptions>(
    () => ({
      ...(sortBy !== undefined ? { sortBy } : {}),
      ...(groupByParent ? { groupByParent: true } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(archiveState !== undefined ? { archiveState } : {}),
      ...(view !== undefined ? { view } : {}),
      ...(group !== undefined ? { group } : {}),
      ...(sourceType !== undefined ? { sourceType } : {}),
      ...(sourceId !== undefined ? { sourceId } : {}),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      ...(liveOnly === true ? { liveOnly: true } : {}),
    }),
    [
      sortBy,
      groupByParent,
      archiveState,
      cursor,
      group,
      liveOnly,
      pageSize,
      parentSessionId,
      sourceId,
      sourceType,
      view,
    ],
  );
  const routeKind = resolveSessionCatalogRouteKind(
    workspace.client,
    workspace.capabilities,
    workspaceCwd,
  );
  const query = useMemo<SessionCatalogQuery | undefined>(
    () =>
      workspaceCwd
        ? {
            routeKind,
            workspaceCwd,
            options: listOptions,
          }
        : undefined,
    [listOptions, routeKind, workspaceCwd],
  );
  const result = useSessionCatalogQuery(workspace.client, query, {
    autoLoad,
    enabled: enabled && Boolean(workspaceCwd),
    ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
  });
  const reloadPage = result.reload;
  const reload = useCallback(
    async (
      reloadOptions: { interactive?: boolean; failOnError?: boolean } = {},
    ) => {
      try {
        return (await reloadPage(reloadOptions))?.sessions;
      } catch (error) {
        if (reloadOptions.failOnError) throw error;
        return undefined;
      }
    },
    [reloadPage],
  );
  const invalidate = useCallback(() => {
    if (workspaceCwd) controller.refreshWorkspace(workspaceCwd);
  }, [controller, workspaceCwd]);
  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        const invalidateDeleted =
          generatedUiOwner?.captureSessionDeletion(workspaceCwd);
        const removed = await workspace.actions.deleteSession(sessionId);
        if (removed) invalidateDeleted?.([sessionId]);
        return removed;
      } finally {
        invalidate();
      }
    },
    [generatedUiOwner, invalidate, workspace.actions, workspaceCwd],
  );
  const deleteSessions = useCallback(
    async (sessionIds: string[]) => {
      try {
        const invalidateDeleted =
          generatedUiOwner?.captureSessionDeletion(workspaceCwd);
        const result = await workspace.actions.deleteSessions(sessionIds);
        invalidateDeleted?.([...result.removed, ...result.notFound]);
        return result;
      } finally {
        invalidate();
      }
    },
    [generatedUiOwner, invalidate, workspace.actions, workspaceCwd],
  );
  const archiveSession = useCallback(
    async (sessionId: string) => {
      try {
        const archived = await workspace.actions.archiveSession(sessionId);
        if (archived && workspaceCwd) {
          getSessionCatalogStore(workspace.client).markSessionsArchived(
            [sessionId],
            workspaceCwd,
          );
        }
        return archived;
      } finally {
        invalidate();
      }
    },
    [invalidate, workspace.actions, workspace.client, workspaceCwd],
  );
  const unarchiveSession = useCallback(
    async (sessionId: string) => {
      try {
        const unarchived = await workspace.actions.unarchiveSession(sessionId);
        if (unarchived && workspaceCwd) {
          getSessionCatalogStore(workspace.client).unmarkSessionsArchived(
            [sessionId],
            workspaceCwd,
          );
        }
        return unarchived;
      } finally {
        invalidate();
      }
    },
    [invalidate, workspace.actions, workspace.client, workspaceCwd],
  );
  const releaseSession = useCallback(
    async (sessionId: string) => {
      try {
        if (!legacyReleaseSession) return;
        return await legacyReleaseSession(sessionId);
      } finally {
        invalidate();
      }
    },
    [invalidate, legacyReleaseSession],
  );
  const page = result.page;
  return {
    data: page ? page.sessions : undefined,
    sessions: result.sessions,
    loading: result.loading,
    error: result.error,
    // A retained page after a failed refresh (or a hidden-tab deferral) is
    // not a fresh answer from the daemon — readers that prune on absence must
    // treat it as "not in this page" rather than "gone".
    stale: result.stale,
    reload,
    nextCursor: page?.nextCursor,
    liveMergeFailed: page?.liveMergeFailed === true,
    truncated: page?.truncated === true,
    loadSession: legacy.loadSession,
    resumeSession: legacy.resumeSession,
    newSession: legacy.newSession,
    releaseSession: legacyReleaseSession ? releaseSession : undefined,
    releaseSessionAction: legacyReleaseSession,
    deleteSession,
    deleteSessions,
    exportSession: legacy.exportSession,
    archiveSession,
    unarchiveSession,
    catalogQuery: query,
  };
}
