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
import type { SessionCatalogQuery } from '../../session-catalog/session-catalog-store';

/**
 * Maximum number of server pages a single "Load more" click will walk when
 * intermediate pages contain only sub-sessions of already-loaded parents.
 */
export const MAX_AUTO_ADVANCE_PAGES = 5;

export interface WorkspaceSessionLoadMoreResult {
  addedSessions: number;
  addedTopLevel: number;
}

export interface UseWorkspaceSessionPagesOptions {
  client: DaemonClient | null | undefined;
  /** Optional catalog query descriptor providing routeKind, workspaceCwd, and pageOptions. */
  query?: SessionCatalogQuery | null;
  routeKind?: 'legacy' | 'qualified';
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
   * Optional custom override determining whether a newly fetched session
   * contributes a visible top-level row in the caller's list.
   */
  countsAsTopLevelRow?: (
    session: DaemonSessionSummary,
    knownSessionIds: ReadonlySet<string>,
  ) => boolean;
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

function normalizeWorkspaceSessions(
  sessions: readonly DaemonSessionSummary[],
  workspaceCwd: string,
): DaemonSessionSummary[] {
  return sessions.map((session) =>
    session.workspaceCwd ? session : { ...session, workspaceCwd },
  );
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
  countsAsTopLevelRow,
}: UseWorkspaceSessionPagesOptions): UseWorkspaceSessionPagesResult {
  const routeKind = query?.routeKind ?? routeKindOption ?? 'legacy';
  const workspaceCwd = query?.workspaceCwd ?? workspaceCwdOption;
  const pageOptions = query?.options ?? pageOptionsOption;
  const [state, setState] = useState<ExtraPagesState>(INITIAL_STATE);
  const stateRef = useRef<ExtraPagesState>(state);
  stateRef.current = state;

  const firstPageSessionsRef = useRef(firstPageSessions);
  firstPageSessionsRef.current = firstPageSessions;
  const firstPageNextCursorRef = useRef(firstPageNextCursor);
  firstPageNextCursorRef.current = firstPageNextCursor;
  const pageOptionsRef = useRef(pageOptions);
  pageOptionsRef.current = pageOptions;
  const effectiveCountsAsTopLevelRow = useMemo(() => {
    if (countsAsTopLevelRow) return countsAsTopLevelRow;
    return (
      session: DaemonSessionSummary,
      knownSessionIds: ReadonlySet<string>,
    ): boolean => {
      if (hidePinned && session.isPinned) return false;
      if (flat) return true;
      return defaultCountsAsTopLevelRow(session, knownSessionIds);
    };
  }, [countsAsTopLevelRow, flat, hidePinned]);
  const countsAsTopLevelRowRef = useRef(effectiveCountsAsTopLevelRow);
  countsAsTopLevelRowRef.current = effectiveCountsAsTopLevelRow;

  const generationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const lastReloadTokenRef = useRef(reloadToken);
  const pendingReloadPagesRef = useRef(0);

  const reset = useCallback(() => {
    generationRef.current += 1;
    loadingMoreRef.current = false;
    pendingReloadPagesRef.current = 0;
    setState((current) =>
      current === INITIAL_STATE ? current : INITIAL_STATE,
    );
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
          setState((prev) =>
            prev.loadingMore ? { ...prev, loadingMore: false } : prev,
          );
        }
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
    loadingMoreRef.current = false;

    void (async () => {
      const seenCursors = new Set<string>([firstPageNextCursor]);
      const seenIds = new Set(
        firstPageSessionsRef.current.map((s) => s.sessionId),
      );
      const collected: DaemonSessionSummary[] = [];
      let cursor: string | undefined = firstPageNextCursor;
      let walkedPages = 0;

      try {
        while (cursor && walkedPages < targetPages) {
          const page = await fetchWorkspacePage(
            client,
            routeKind,
            workspaceCwd,
            {
              ...pageOptionsRef.current,
              cursor,
            },
          );
          if (generationRef.current !== generation) return;
          for (const session of page.sessions) {
            if (seenIds.has(session.sessionId)) continue;
            seenIds.add(session.sessionId);
            collected.push(session);
          }
          walkedPages += 1;
          const next =
            page.nextCursor && !seenCursors.has(page.nextCursor)
              ? page.nextCursor
              : undefined;
          if (next) seenCursors.add(next);
          cursor = next;
        }
        if (generationRef.current !== generation) return;
        setState({
          extraSessions: collected,
          hasLoadedExtra: true,
          extraNextCursor: cursor,
          loadedPageCount: walkedPages,
          loadingMore: false,
          loadMoreError: undefined,
        });
      } catch {
        if (generationRef.current !== generation) return;
        // Drop stale extra pages rather than leaving deleted/archived rows
        // behind; the user can immediately reload from page 1's fresh cursor.
        setState(INITIAL_STATE);
      }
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
        return { addedSessions: 0, addedTopLevel: 0 };
      }

      const current = stateRef.current;
      const startCursor = current.hasLoadedExtra
        ? current.extraNextCursor
        : firstPageNextCursorRef.current;
      if (!startCursor) {
        return { addedSessions: 0, addedTopLevel: 0 };
      }

      const generation = ++generationRef.current;
      loadingMoreRef.current = true;
      pendingReloadPagesRef.current = 0;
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

      const seenCursors = new Set<string>([startCursor]);
      const collected: DaemonSessionSummary[] = [];
      let cursor: string | undefined = startCursor;
      let pagesFetched = 0;
      let addedTopLevel = 0;

      try {
        while (cursor && pagesFetched < MAX_AUTO_ADVANCE_PAGES) {
          const page = await fetchWorkspacePage(
            client,
            routeKind,
            workspaceCwd,
            {
              ...pageOptionsRef.current,
              cursor,
            },
          );
          if (generationRef.current !== generation) {
            return { addedSessions: 0, addedTopLevel: 0 };
          }

          const batchNew: DaemonSessionSummary[] = [];
          for (const session of page.sessions) {
            if (knownIds.has(session.sessionId)) continue;
            knownIds.add(session.sessionId);
            batchNew.push(session);
          }
          for (const session of batchNew) {
            if (countsAsTopLevelRowRef.current(session, knownIds)) {
              addedTopLevel += 1;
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

          if (addedTopLevel > 0 || !cursor || page.sessions.length === 0) {
            break;
          }
        }

        if (generationRef.current !== generation) {
          return { addedSessions: 0, addedTopLevel: 0 };
        }

        loadingMoreRef.current = false;
        setState((prev) => ({
          extraSessions:
            collected.length > 0
              ? [...prev.extraSessions, ...collected]
              : prev.extraSessions,
          hasLoadedExtra: true,
          extraNextCursor: cursor,
          loadedPageCount: prev.loadedPageCount + pagesFetched,
          loadingMore: false,
          loadMoreError: undefined,
        }));
        return { addedSessions: collected.length, addedTopLevel };
      } catch (err) {
        if (generationRef.current !== generation) {
          return { addedSessions: 0, addedTopLevel: 0 };
        }
        loadingMoreRef.current = false;
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'load_more_failed';
        setState((prev) => ({
          extraSessions:
            collected.length > 0
              ? [...prev.extraSessions, ...collected]
              : prev.extraSessions,
          hasLoadedExtra: pagesFetched > 0 ? true : prev.hasLoadedExtra,
          extraNextCursor: pagesFetched > 0 ? cursor : prev.extraNextCursor,
          loadedPageCount: prev.loadedPageCount + pagesFetched,
          loadingMore: false,
          loadMoreError: message,
        }));
        return { addedSessions: collected.length, addedTopLevel };
      }
    }, [client, enabled, routeKind, workspaceCwd]);

  const sessions = useMemo(
    () =>
      mergeWorkspaceSessionPages(
        firstPageSessions,
        state.extraSessions,
        workspaceCwd,
      ),
    [firstPageSessions, state.extraSessions, workspaceCwd],
  );

  const nextCursor = state.hasLoadedExtra
    ? state.extraNextCursor
    : firstPageNextCursor;

  const hasMore =
    enabled &&
    Boolean(workspaceCwd) &&
    canFetchWorkspacePage(client, routeKind) &&
    Boolean(nextCursor);

  return {
    sessions,
    nextCursor,
    hasMore,
    loadingMore: state.loadingMore,
    loadMoreError: state.loadMoreError,
    loadMore,
    reset,
  };
}
