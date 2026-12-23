/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  resolveSessionCatalogRouteKind,
  type SessionCatalogQuery,
  type SessionCatalogRouteCapabilities,
} from '../../session-catalog/session-catalog-store';
import { SIDEBAR_SESSION_PREVIEW_LIMIT } from '../../constants/sessions';

/**
 * Maximum number of server pages a single "Load more" click will walk when
 * intermediate pages contain only sub-sessions of already-loaded parents.
 */
export const MAX_AUTO_ADVANCE_PAGES = 5;

export interface WorkspaceSessionLoadMoreResult {
  addedSessions: number;
  addedTopLevel: number;
  addedTopLevelIds: string[];
}

const EMPTY_LOAD_MORE_RESULT: WorkspaceSessionLoadMoreResult = {
  addedSessions: 0,
  addedTopLevel: 0,
  addedTopLevelIds: [],
};

export interface UseWorkspaceSessionPagesOptions {
  client: DaemonClient | null | undefined;
  /** Optional catalog query descriptor providing routeKind, workspaceCwd, and pageOptions. */
  query?: SessionCatalogQuery | null;
  routeKind?: 'legacy' | 'qualified';
  capabilities?: SessionCatalogRouteCapabilities;
  workspaceCwd?: string | undefined;
  firstPageSessions: DaemonSessionSummary[];
  firstPageNextCursor: string | undefined;
  firstPageLoading?: boolean;
  pageOptions?: DaemonSessionListPageOptions;
  enabled: boolean;
  /**
   * Stable string representing the active query scope (workspace, sort, source,
   * organization, archive state). Any change resets appended pages and ignores
   * in-flight requests from the previous scope.
   */
  scopeKey: string;
  /**
   * Explicit mutation reload counter. When incremented while extra pages are
   * loaded, waits for page 1 to settle and re-walks the loaded extra page count
   * so renames, deletes, archives, pins, and group moves stay consistent on
   * page 2+ without snapping back to page 1.
   */
  reloadToken?: number;
  /**
   * When true, every returned row is rendered flat at top level (no parent/child
   * nesting, e.g. untrusted read-only workspaces).
   */
  flat?: boolean;
  /**
   * When true, pinned sessions are hoisted to a separate Pinned section and do
   * not count as newly revealed rows in the workspace body.
   */
  hidePinned?: boolean;
  /**
   * Grouped-view reveal hookup: after loadMore adds top-level rows, sections
   * that gained them are expanded to their root count.
   */
  groupedReveal?: {
    /** Return null while grouped sections are not renderable yet. */
    getSections: () => readonly GroupedSessionRevealSection[] | null;
    setVisibleCounts: (
      updater: (
        current: ReadonlyMap<string, number>,
      ) => ReadonlyMap<string, number>,
    ) => void;
  };
}

export interface GroupedSessionRevealSection {
  id: string;
  sessions: readonly DaemonSessionSummary[];
}

export interface UseWorkspaceSessionPagesResult {
  sessions: DaemonSessionSummary[];
  nextCursor: string | undefined;
  hasMore: boolean;
  loadingMore: boolean;
  loadMoreError: string | undefined;
  loadMore: () => Promise<WorkspaceSessionLoadMoreResult>;
  reset: () => void;
}

interface ExtraPagesState {
  extraSessions: DaemonSessionSummary[];
  hasLoadedExtra: boolean;
  extraNextCursor: string | undefined;
  loadedPageCount: number;
  loadingMore: boolean;
  loadMoreError: string | undefined;
}

const INITIAL_STATE: ExtraPagesState = {
  extraSessions: [],
  hasLoadedExtra: false,
  extraNextCursor: undefined,
  loadedPageCount: 0,
  loadingMore: false,
  loadMoreError: undefined,
};

function defaultCountsAsTopLevelRow(
  session: DaemonSessionSummary,
  knownSessionIds: ReadonlySet<string>,
): boolean {
  return (
    !session.parentSessionId || !knownSessionIds.has(session.parentSessionId)
  );
}

function countSessionRoots(sessions: readonly DaemonSessionSummary[]): number {
  const topLevelIds = new Set<string>();
  let roots = 0;
  for (const session of sessions) {
    if (!session.parentSessionId) {
      roots += 1;
      topLevelIds.add(session.sessionId);
    }
  }
  for (const session of sessions) {
    if (session.parentSessionId && !topLevelIds.has(session.parentSessionId)) {
      roots += 1;
    }
  }
  return roots;
}

function normalizeWorkspaceSessions(
  sessions: readonly DaemonSessionSummary[],
  workspaceCwd: string,
): DaemonSessionSummary[] {
  return sessions.map((session) =>
    session.workspaceCwd ? session : { ...session, workspaceCwd },
  );
}

interface WalkWorkspacePagesOptions {
  client: DaemonClient;
  routeKind: 'legacy' | 'qualified';
  workspaceCwd: string;
  pageOptions?: DaemonSessionListPageOptions;
  startCursor: string;
  maxPages: number;
  knownIds: Set<string>;
  generationRef: { current: number };
  generation: number;
  countsAsTopLevelRow?: (
    session: DaemonSessionSummary,
    knownSessionIds: ReadonlySet<string>,
  ) => boolean;
  shouldStop?: (state: {
    addedTopLevel: number;
    cursor: string | undefined;
    pageSessions: number;
  }) => boolean;
}

interface WalkWorkspacePagesResult {
  status: 'ok' | 'cancelled' | 'error';
  error?: unknown;
  sessions: DaemonSessionSummary[];
  cursor: string | undefined;
  pagesFetched: number;
  addedTopLevel: number;
  topLevelIds: string[];
}

async function walkWorkspacePages({
  client,
  routeKind,
  workspaceCwd,
  pageOptions,
  startCursor,
  maxPages,
  knownIds,
  generationRef,
  generation,
  countsAsTopLevelRow,
  shouldStop,
}: WalkWorkspacePagesOptions): Promise<WalkWorkspacePagesResult> {
  const seenCursors = new Set<string>([startCursor]);
  const collected: DaemonSessionSummary[] = [];
  let cursor: string | undefined = startCursor;
  let pagesFetched = 0;
  let addedTopLevel = 0;
  const topLevelIds: string[] = [];

  const result = (
    status: WalkWorkspacePagesResult['status'],
    error?: unknown,
  ): WalkWorkspacePagesResult => ({
    status,
    ...(error !== undefined ? { error } : {}),
    sessions: collected,
    cursor,
    pagesFetched,
    addedTopLevel,
    topLevelIds,
  });

  try {
    while (cursor && pagesFetched < maxPages) {
      const page = await fetchWorkspacePage(client, routeKind, workspaceCwd, {
        ...pageOptions,
        cursor,
      });
      if (generationRef.current !== generation) {
        return result('cancelled');
      }

      const batchNew: DaemonSessionSummary[] = [];
      for (const session of page.sessions) {
        if (knownIds.has(session.sessionId)) continue;
        knownIds.add(session.sessionId);
        batchNew.push(session);
      }
      if (countsAsTopLevelRow) {
        for (const session of batchNew) {
          if (countsAsTopLevelRow(session, knownIds)) {
            addedTopLevel += 1;
            topLevelIds.push(session.sessionId);
          }
        }
      }
      collected.push(...batchNew);
      pagesFetched += 1;

      const next =
        page.nextCursor && !seenCursors.has(page.nextCursor)
          ? page.nextCursor
          : undefined;
      if (next) seenCursors.add(next);
      cursor = next;

      if (
        shouldStop?.({
          addedTopLevel,
          cursor,
          pageSessions: page.sessions.length,
        })
      ) {
        break;
      }
    }
    return result('ok');
  } catch (error) {
    return result('error', error);
  }
}

function loadMoreErrorMessage(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : 'load_more_failed';
}

function canFetchWorkspacePage(
  client: DaemonClient | null | undefined,
  routeKind: 'legacy' | 'qualified',
): boolean {
  if (!client) return false;
  if (routeKind === 'qualified') {
    return typeof client.workspaceByCwd === 'function';
  }
  return typeof client.listWorkspaceSessionsPage === 'function';
}

async function fetchWorkspacePage(
  client: DaemonClient,
  routeKind: 'legacy' | 'qualified',
  workspaceCwd: string,
  options: DaemonSessionListPageOptions,
): Promise<DaemonSessionListPage> {
  const page =
    routeKind === 'qualified'
      ? await client
          .workspaceByCwd(workspaceCwd)
          .listWorkspaceSessionsPage(options)
      : await client.listWorkspaceSessionsPage(workspaceCwd, options);
  return {
    ...page,
    sessions: normalizeWorkspaceSessions(page.sessions ?? [], workspaceCwd),
  };
}

export function mergeWorkspaceSessionPages(
  firstPageSessions: DaemonSessionSummary[],
  extraSessions: readonly DaemonSessionSummary[],
  workspaceCwd?: string,
): DaemonSessionSummary[] {
  if (extraSessions.length === 0) return firstPageSessions;
  const seen = new Set<string>();
  const merged: DaemonSessionSummary[] = [];
  for (const session of firstPageSessions) {
    if (seen.has(session.sessionId)) continue;
    seen.add(session.sessionId);
    merged.push(session);
  }
  for (const session of extraSessions) {
    if (seen.has(session.sessionId)) continue;
    seen.add(session.sessionId);
    merged.push(
      session.workspaceCwd || !workspaceCwd
        ? session
        : { ...session, workspaceCwd },
    );
  }
  return merged;
}

export function useWorkspaceSessionPages({
  client,
  query,
  routeKind: routeKindOption,
  capabilities,
  workspaceCwd: workspaceCwdOption,
  firstPageSessions,
  firstPageNextCursor,
  firstPageLoading = false,
  pageOptions: pageOptionsOption,
  enabled,
  scopeKey,
  reloadToken = 0,
  flat = false,
  hidePinned = false,
  groupedReveal,
}: UseWorkspaceSessionPagesOptions): UseWorkspaceSessionPagesResult {
  const workspaceCwd = query?.workspaceCwd ?? workspaceCwdOption;
  const routeKind =
    query?.routeKind ??
    routeKindOption ??
    resolveSessionCatalogRouteKind(
      client ?? undefined,
      capabilities,
      workspaceCwd,
    );
  const pageOptions = query?.options ?? pageOptionsOption;
  const [state, setState] = useState<ExtraPagesState>(INITIAL_STATE);
  const [stateScopeKey, setStateScopeKey] = useState(scopeKey);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const scopedState = stateScopeKey === scopeKey ? state : INITIAL_STATE;
  const stateRef = useRef<ExtraPagesState>(scopedState);
  stateRef.current = scopedState;

  const firstPageSessionsRef = useRef(firstPageSessions);
  firstPageSessionsRef.current = firstPageSessions;
  const firstPageNextCursorRef = useRef(firstPageNextCursor);
  firstPageNextCursorRef.current = firstPageNextCursor;
  const firstPageLoadingRef = useRef(firstPageLoading);
  firstPageLoadingRef.current = firstPageLoading;
  const pageOptionsRef = useRef(pageOptions);
  pageOptionsRef.current = pageOptions;
  const countsAsTopLevelRow = useMemo(
    () =>
      (
        session: DaemonSessionSummary,
        knownSessionIds: ReadonlySet<string>,
      ): boolean => {
        if (hidePinned && session.isPinned) return false;
        if (flat) return true;
        return defaultCountsAsTopLevelRow(session, knownSessionIds);
      },
    [flat, hidePinned],
  );
  const countsAsTopLevelRowRef = useRef(countsAsTopLevelRow);
  countsAsTopLevelRowRef.current = countsAsTopLevelRow;
  const groupedRevealRef = useRef(groupedReveal);
  groupedRevealRef.current = groupedReveal;
  const pendingGroupRevealRef = useRef<string[] | null>(null);

  const generationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const lastReloadTokenRef = useRef(reloadToken);
  const pendingReloadPagesRef = useRef(0);

  const reset = useCallback(() => {
    generationRef.current += 1;
    loadingMoreRef.current = false;
    pendingReloadPagesRef.current = 0;
    pendingGroupRevealRef.current = null;
    setState((current) =>
      current === INITIAL_STATE ? current : INITIAL_STATE,
    );
    setStateScopeKey(scopeKeyRef.current);
  }, []);

  // Reset extra pages on scope change, client/workspace change, or collapse.
  useEffect(() => {
    reset();
  }, [client, routeKind, workspaceCwd, scopeKey, enabled, reset]);

  // Invalidate in-flight fetches on unmount.
  useEffect(
    () => () => {
      generationRef.current += 1;
      loadingMoreRef.current = false;
      pendingReloadPagesRef.current = 0;
      pendingGroupRevealRef.current = null;
    },
    [],
  );

  // Track explicit mutation reloads so loaded extra pages refresh in place once
  // page 1 settles.
  useEffect(() => {
    if (reloadToken !== lastReloadTokenRef.current) {
      lastReloadTokenRef.current = reloadToken;
      if (stateRef.current.loadedPageCount > 0 || loadingMoreRef.current) {
        pendingReloadPagesRef.current = Math.max(
          stateRef.current.loadedPageCount,
          1,
        );
        if (loadingMoreRef.current) {
          generationRef.current += 1;
          loadingMoreRef.current = false;
        }
        setState((prev) => ({
          ...prev,
          loadingMore: true,
          loadMoreError: undefined,
        }));
      }
    }
    if (
      pendingReloadPagesRef.current <= 0 ||
      !enabled ||
      firstPageLoading ||
      !workspaceCwd ||
      !client ||
      !canFetchWorkspacePage(client, routeKind)
    ) {
      return;
    }
    const targetPages = pendingReloadPagesRef.current;
    pendingReloadPagesRef.current = 0;

    if (!firstPageNextCursor) {
      generationRef.current += 1;
      loadingMoreRef.current = false;
      setState(INITIAL_STATE);
      return;
    }

    const generation = ++generationRef.current;
    loadingMoreRef.current = true;

    void (async () => {
      const walk = await walkWorkspacePages({
        client,
        routeKind,
        workspaceCwd,
        pageOptions: pageOptionsRef.current,
        startCursor: firstPageNextCursor,
        maxPages: targetPages,
        knownIds: new Set(firstPageSessionsRef.current.map((s) => s.sessionId)),
        generationRef,
        generation,
      });
      if (walk.status === 'cancelled') return;
      loadingMoreRef.current = false;
      if (walk.status === 'error') {
        // Drop stale extra pages rather than leaving deleted/archived rows
        // behind; expose the failure so the footer offers a retry from page 1.
        setState({
          ...INITIAL_STATE,
          loadMoreError: loadMoreErrorMessage(walk.error),
        });
        return;
      }
      setState({
        extraSessions: walk.sessions,
        hasLoadedExtra: true,
        extraNextCursor: walk.cursor,
        loadedPageCount: walk.pagesFetched,
        loadingMore: false,
        loadMoreError: undefined,
      });
    })();
  }, [
    reloadToken,
    firstPageLoading,
    firstPageNextCursor,
    enabled,
    workspaceCwd,
    client,
    routeKind,
  ]);

  const loadMore =
    useCallback(async (): Promise<WorkspaceSessionLoadMoreResult> => {
      if (
        !enabled ||
        !workspaceCwd ||
        !client ||
        !canFetchWorkspacePage(client, routeKind) ||
        loadingMoreRef.current
      ) {
        return EMPTY_LOAD_MORE_RESULT;
      }
      // A pending mutation reload owns the cursor chain until page 1 settles.
      if (pendingReloadPagesRef.current > 0 || firstPageLoadingRef.current) {
        return EMPTY_LOAD_MORE_RESULT;
      }

      const current = stateRef.current;
      const startCursor = current.hasLoadedExtra
        ? current.extraNextCursor
        : firstPageNextCursorRef.current;
      if (!startCursor) {
        return EMPTY_LOAD_MORE_RESULT;
      }

      const generation = ++generationRef.current;
      loadingMoreRef.current = true;
      setState((prev) => ({
        ...prev,
        loadingMore: true,
        loadMoreError: undefined,
      }));

      const knownIds = new Set<string>();
      for (const session of firstPageSessionsRef.current) {
        knownIds.add(session.sessionId);
      }
      for (const session of current.extraSessions) {
        knownIds.add(session.sessionId);
      }

      const walk = await walkWorkspacePages({
        client,
        routeKind,
        workspaceCwd,
        pageOptions: pageOptionsRef.current,
        startCursor,
        maxPages: MAX_AUTO_ADVANCE_PAGES,
        knownIds,
        generationRef,
        generation,
        countsAsTopLevelRow: countsAsTopLevelRowRef.current,
        shouldStop: ({ addedTopLevel, cursor, pageSessions }) =>
          addedTopLevel > 0 || !cursor || pageSessions === 0,
      });

      if (walk.status === 'cancelled') {
        return EMPTY_LOAD_MORE_RESULT;
      }
      loadingMoreRef.current = false;
      if (walk.topLevelIds.length > 0 && groupedRevealRef.current) {
        pendingGroupRevealRef.current = walk.topLevelIds;
      }

      if (walk.status === 'error') {
        setState((prev) => ({
          extraSessions:
            walk.sessions.length > 0
              ? [...prev.extraSessions, ...walk.sessions]
              : prev.extraSessions,
          hasLoadedExtra: walk.pagesFetched > 0 ? true : prev.hasLoadedExtra,
          extraNextCursor:
            walk.pagesFetched > 0 ? walk.cursor : prev.extraNextCursor,
          loadedPageCount: prev.loadedPageCount + walk.pagesFetched,
          loadingMore: false,
          loadMoreError: loadMoreErrorMessage(walk.error),
        }));
        return {
          addedSessions: walk.sessions.length,
          addedTopLevel: walk.addedTopLevel,
          addedTopLevelIds: walk.topLevelIds,
        };
      }

      setState((prev) => ({
        extraSessions:
          walk.sessions.length > 0
            ? [...prev.extraSessions, ...walk.sessions]
            : prev.extraSessions,
        hasLoadedExtra: true,
        extraNextCursor: walk.cursor,
        loadedPageCount: prev.loadedPageCount + walk.pagesFetched,
        loadingMore: false,
        loadMoreError: undefined,
      }));
      return {
        addedSessions: walk.sessions.length,
        addedTopLevel: walk.addedTopLevel,
        addedTopLevelIds: walk.topLevelIds,
      };
    }, [client, enabled, routeKind, workspaceCwd]);

  const sessions = useMemo(
    () =>
      mergeWorkspaceSessionPages(
        firstPageSessions,
        scopedState.extraSessions,
        workspaceCwd,
      ),
    [firstPageSessions, scopedState.extraSessions, workspaceCwd],
  );

  const nextCursor = scopedState.hasLoadedExtra
    ? scopedState.extraNextCursor
    : firstPageNextCursor;

  const hasMore =
    enabled &&
    Boolean(workspaceCwd) &&
    canFetchWorkspacePage(client, routeKind) &&
    Boolean(nextCursor);

  const loadMoreError = hasMore ? scopedState.loadMoreError : undefined;

  useEffect(() => {
    if (hasMore) return;
    setState((prev) =>
      prev.loadMoreError === undefined
        ? prev
        : { ...prev, loadMoreError: undefined },
    );
  }, [hasMore]);

  useEffect(() => {
    const addedIds = pendingGroupRevealRef.current;
    const reveal = groupedRevealRef.current;
    if (!addedIds || addedIds.length === 0 || !reveal) return;
    const sections = reveal.getSections();
    if (sections === null) return;
    pendingGroupRevealRef.current = null;
    const idSet = new Set(addedIds);
    const reveals = new Map<string, number>();
    for (const section of sections) {
      if (!section.sessions.some((session) => idSet.has(session.sessionId))) {
        continue;
      }
      const rootCount = countSessionRoots(section.sessions);
      reveals.set(
        section.id,
        Math.max(reveals.get(section.id) ?? 0, rootCount),
      );
    }
    if (reveals.size === 0) return;
    reveal.setVisibleCounts((current) => {
      let changed = false;
      const next = new Map(current);
      for (const [sectionId, rootCount] of reveals) {
        const previous = next.get(sectionId) ?? SIDEBAR_SESSION_PREVIEW_LIMIT;
        if (rootCount > previous) {
          next.set(sectionId, rootCount);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  });

  return useMemo(
    () => ({
      sessions,
      nextCursor,
      hasMore,
      loadingMore: scopedState.loadingMore,
      loadMoreError,
      loadMore,
      reset,
    }),
    [
      sessions,
      nextCursor,
      hasMore,
      scopedState.loadingMore,
      loadMoreError,
      loadMore,
      reset,
    ],
  );
}
