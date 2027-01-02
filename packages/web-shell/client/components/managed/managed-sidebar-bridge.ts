/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type DragEvent,
  type HTMLAttributes,
  type SetStateAction,
} from 'react';
import { valuesEqual } from './use-managed-user-messages';
import {
  isManagedSessionRunning,
  type ManagedAgentProvider,
  type ManagedAgentSessionSummary,
  type ManagedAgentWorkspace,
  type ManagedSessionSearchMatch,
  type ManagedSessionSearchResult,
} from './managed-agent-provider';
import {
  hasWorkerWorkspaceContext,
  usePersonalWorkerCatalog,
} from './compute-nodes/PersonalWorkerCatalogProvider';
import {
  formatPersonalWorkerBadgeParts,
  type PersonalWorkerBadgeStatus,
  formatPersonalWorkerTooltip,
} from './compute-nodes/personal-worker-workspace-meta';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';

export const MANAGED_WORKSPACE_FILTER_PREFIX = 'managed:';
export const MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS = 300;
export const EMPTY_MANAGED_SESSIONS: ManagedAgentSessionSummary[] = [];
export const EMPTY_MANAGED_SEARCH_MATCHES: ReadonlyMap<
  string,
  ManagedSessionSearchMatch
> = new Map();

export type ManagedNavigationSearchScope = 'all' | 'current';

export type ManagedSearchTarget =
  | { readonly mode: 'all' }
  | { readonly mode: 'workspace'; readonly workspaceId: string }
  | { readonly mode: 'unassigned' }
  | { readonly mode: 'suppressed' };

export interface ManagedSearchResultState {
  readonly matches: ReadonlyMap<string, ManagedSessionSearchMatch>;
  readonly truncated: boolean;
}

export const EMPTY_MANAGED_SEARCH_STATE: ManagedSearchResultState = {
  matches: EMPTY_MANAGED_SEARCH_MATCHES,
  truncated: false,
};

export function resolveManagedSearchTarget(options: {
  home: boolean;
  navigationActive: boolean;
  query: string;
  supportsContentSearch: boolean;
  scope: ManagedNavigationSearchScope;
  activeWorkspaceId?: string;
}): ManagedSearchTarget {
  if (!options.home || options.scope !== 'current' || !options.query) {
    return { mode: 'all' };
  }
  if (!options.navigationActive) {
    return { mode: 'suppressed' };
  }
  if (!options.supportsContentSearch) {
    return { mode: 'all' };
  }
  return options.activeWorkspaceId
    ? { mode: 'workspace', workspaceId: options.activeWorkspaceId }
    : { mode: 'unassigned' };
}

export function managedSearchTargetKey(target: ManagedSearchTarget): string {
  return target.mode === 'workspace'
    ? `workspace:${target.workspaceId}`
    : target.mode;
}

export interface ManagedSidebarWorkspaceOption {
  readonly workspaceId: string;
  readonly label: string;
  readonly count?: number;
  readonly executionLabel?: string;
  readonly executionStatus?: PersonalWorkerBadgeStatus;
  readonly remoteWorker?: boolean;
  readonly title?: string;
}

export interface ManagedSidebarSearchCandidate {
  readonly sessionId: string;
  readonly title: string;
  readonly workspaceId?: string;
  readonly workspaceLabel?: string;
  readonly workspaceSearchText?: string;
  readonly updatedAt?: number;
  readonly snippet?: string;
  readonly matchStart?: number;
  readonly matchEnd?: number;
  readonly matchRole?: 'user' | 'assistant';
  readonly onSelect: () => void;
}

export interface ManagedSidebarWorkspaceOrder {
  readonly scope: string;
  readonly order: readonly string[];
  readonly ready: boolean;
  readonly canReorder: boolean;
  readonly saveOrder: (next: readonly string[]) => Promise<boolean>;
}

export interface ManagedSidebarSnapshot {
  readonly workspaces: readonly ManagedSidebarWorkspaceOption[];
  readonly canCreateWorkspace?: boolean;
  readonly workspaceOrder?: ManagedSidebarWorkspaceOrder;
  readonly searchCandidates: readonly ManagedSidebarSearchCandidate[];
  readonly searchLoading?: boolean;
  readonly searchFailed?: boolean;
  readonly searchTruncated?: boolean;
  readonly onRetrySearch?: () => void;
  readonly onSearchScopeChange?: (scope: ManagedNavigationSearchScope) => void;
  readonly activeWorkspaceId?: string;
  readonly activeWorkspaceCwdRelative?: string;
  readonly activeSessionTitle?: string;
  readonly artifactLibraryAvailable?: boolean;
  readonly sessionTitles?: ReadonlyArray<{
    readonly sessionId: string;
    readonly title: string;
  }>;
}

export function collectManagedSearchHits(
  result: Pick<ManagedSessionSearchResult, 'hits' | 'truncated'>,
): {
  sessions: ManagedAgentSessionSummary[];
  searchMatches: ReadonlyMap<string, ManagedSessionSearchMatch>;
  truncated: boolean;
} {
  const matches = new Map<string, ManagedSessionSearchMatch>();
  const sessions: ManagedAgentSessionSummary[] = [];
  for (const hit of result.hits) {
    if (!matches.has(hit.session.sessionId)) {
      sessions.push(hit.session);
      matches.set(hit.session.sessionId, hit.match);
    }
  }
  return {
    sessions: sessions.length === 0 ? EMPTY_MANAGED_SESSIONS : sessions,
    searchMatches: matches.size === 0 ? EMPTY_MANAGED_SEARCH_MATCHES : matches,
    truncated: result.truncated,
  };
}

export async function fetchManagedSessionCatalogOrSearch(
  provider: ManagedAgentProvider,
  options: {
    clientId: string;
    archiveState: 'unarchived' | 'archived';
    query: string;
    useContentSearch: boolean;
    workspaceId?: string;
    unassignedOnly?: boolean;
    limit: number;
    signal: AbortSignal;
  },
): Promise<{
  sessions: ManagedAgentSessionSummary[];
  nextCursor?: string;
  searchMatches: ReadonlyMap<string, ManagedSessionSearchMatch>;
  truncated: boolean;
}> {
  if (
    options.useContentSearch &&
    options.query &&
    typeof provider.searchSessions === 'function'
  ) {
    const result = await provider.searchSessions({
      clientId: options.clientId,
      query: options.query,
      ...(provider.lifecycle ? { archiveState: options.archiveState } : {}),
      ...(options.unassignedOnly
        ? { unassignedOnly: true }
        : options.workspaceId
          ? { workspaceId: options.workspaceId }
          : {}),
      limit: options.limit,
      signal: options.signal,
    });
    return {
      ...collectManagedSearchHits(result),
      nextCursor: undefined,
    };
  }
  const page = await provider.listSessions({
    clientId: options.clientId,
    ...(provider.lifecycle ? { archiveState: options.archiveState } : {}),
    ...(options.query ? { titleQuery: options.query } : {}),
    limit: options.limit,
    signal: options.signal,
  });
  return {
    sessions: page.sessions,
    nextCursor: page.nextCursor,
    searchMatches: EMPTY_MANAGED_SEARCH_MATCHES,
    truncated: false,
  };
}

// Only sessions/query projects attention, independently of session updatedAt.
export function withManagedListAttention(
  detail: ManagedAgentSessionSummary,
  list: ManagedAgentSessionSummary,
): ManagedAgentSessionSummary {
  if (detail.workspace?.workspaceId !== list.workspace?.workspaceId)
    return detail;
  const { pendingApproval, pendingQuestion } = list;
  return detail.pendingApproval === pendingApproval &&
    detail.pendingQuestion === pendingQuestion
    ? detail
    : { ...detail, pendingApproval, pendingQuestion };
}

/**
 * Counters are suppressed at zero, so omission means "no longer true" rather
 * than "not reported". PR links are separate: a binding never moves
 * `updatedAt`, so a background page read before the bind cannot tell a link
 * was added and must not clear one.
 */
function applySummaryCounters(
  target: ManagedAgentSessionSummary,
  source: ManagedAgentSessionSummary,
): ManagedAgentSessionSummary {
  if (source.queuedMessageCount !== undefined) {
    target.queuedMessageCount = source.queuedMessageCount;
  } else {
    delete target.queuedMessageCount;
  }
  if (source.hasRunningBackgroundTasks !== undefined) {
    target.hasRunningBackgroundTasks = source.hasRunningBackgroundTasks;
  } else {
    delete target.hasRunningBackgroundTasks;
  }
  if (source.childSessionCount !== undefined) {
    target.childSessionCount = source.childSessionCount;
  } else {
    delete target.childSessionCount;
  }
  return target;
}

function applySessionPrs(
  target: ManagedAgentSessionSummary,
  source: ManagedAgentSessionSummary,
  clearWhenAbsent: boolean,
): ManagedAgentSessionSummary {
  if (source.prs !== undefined) {
    target.prs = source.prs;
  } else if (clearWhenAbsent) {
    delete target.prs;
  }
  return target;
}

function mergeSameTimestampCatalogSummary(
  previous: ManagedAgentSessionSummary,
  incoming: ManagedAgentSessionSummary,
): ManagedAgentSessionSummary {
  const prevSeq = previous.lastSequence ?? 0;
  const nextSeq = incoming.lastSequence ?? 0;
  if (nextSeq > prevSeq) {
    return incoming;
  }
  if (nextSeq < prevSeq) {
    return withManagedListAttention(previous, incoming);
  }
  const next = applySessionPrs(
    applySummaryCounters(
      { ...withManagedListAttention(previous, incoming) },
      incoming,
    ),
    incoming,
    true,
  );
  if (isManagedSessionRunning(next.phase)) {
    const retryStatus = isManagedSessionRunning(incoming.phase)
      ? incoming.retryStatus
      : next.retryStatus;
    if (retryStatus !== undefined) next.retryStatus = retryStatus;
    else delete next.retryStatus;
  } else {
    delete next.retryStatus;
  }
  if (
    incoming.lastTurnStartedAt !== undefined &&
    (next.lastTurnStartedAt === undefined ||
      incoming.lastTurnStartedAt > next.lastTurnStartedAt)
  ) {
    next.lastTurnStartedAt = incoming.lastTurnStartedAt;
  }
  return next;
}

function isCurrentBackgroundRead(
  row: ManagedAgentSessionSummary,
  read: ManagedAgentSessionSummary,
): boolean {
  if (
    row.sessionId !== read.sessionId ||
    row.workspace?.workspaceId !== read.workspace?.workspaceId
  )
    return false;
  if (row.updatedAt !== read.updatedAt) return read.updatedAt > row.updatedAt;
  return (
    read.lastSequence === undefined ||
    row.lastSequence === undefined ||
    read.lastSequence >= row.lastSequence
  );
}

export function mergeManagedBackgroundSession(
  row: ManagedAgentSessionSummary,
  detail: ManagedAgentSessionSummary | undefined,
  list: ManagedAgentSessionSummary | undefined,
): ManagedAgentSessionSummary {
  const current =
    detail && isCurrentBackgroundRead(row, detail)
      ? withManagedListAttention(detail, row)
      : row;
  if (!list || !isCurrentBackgroundRead(current, list)) return current;
  // A background page is a patch, not a replacement: omission cannot resolve a request.
  const pendingApproval =
    typeof list.pendingApproval === 'boolean'
      ? list.pendingApproval
      : current.pendingApproval;
  const pendingQuestion =
    typeof list.pendingQuestion === 'boolean'
      ? list.pendingQuestion
      : current.pendingQuestion;
  return applySessionPrs(
    applySummaryCounters(
      { ...current, pendingApproval, pendingQuestion },
      list,
    ),
    list,
    // A bind never moves `updatedAt`, so this page may predate one: it can add
    // a link it carries but cannot retract one it omits.
    false,
  );
}

export interface ManagedSidebarPage {
  cursor?: string;
  probeCursor?: string;
  snapshot: ManagedAgentSessionSummary;
}

export function useManagedBackgroundPoll({
  provider,
  clientId,
  archiveState,
  sidebarQuery,
  listRevision,
  hostSessionOnly,
  navigationTarget,
  listLoading,
  sessionId,
  navigationActive,
  sidebarUsesCatalog,
  sessions,
  unfilteredSessions,
  pages,
  nextPage,
  onUpdate,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  archiveState: 'unarchived' | 'archived';
  sidebarQuery: string;
  listRevision: number;
  hostSessionOnly: boolean;
  navigationTarget?: HTMLElement | null;
  listLoading: boolean;
  sessionId?: string;
  navigationActive: boolean;
  sidebarUsesCatalog: boolean;
  sessions: readonly ManagedAgentSessionSummary[];
  unfilteredSessions: readonly ManagedAgentSessionSummary[];
  pages: Map<string, ManagedSidebarPage>;
  nextPage: () => number;
  onUpdate: (
    apply: (rows: ManagedAgentSessionSummary[]) => ManagedAgentSessionSummary[],
  ) => void;
}) {
  const backgroundPoll = useMemo(() => {
    const detailIds = new Set<string>();
    for (const row of sessions) {
      if (row.sessionId !== sessionId && isManagedSessionRunning(row.phase))
        detailIds.add(row.sessionId);
    }
    const targets = new Map<string, ManagedAgentSessionSummary>();
    for (const row of sidebarUsesCatalog ? unfilteredSessions : sessions) {
      if (navigationActive && row.sessionId === sessionId) continue;
      if (
        row.pendingApproval ||
        row.pendingQuestion ||
        row.hasRunningBackgroundTasks ||
        isManagedSessionRunning(row.phase)
      )
        targets.set(row.sessionId, row);
    }
    return { detailIds, targets, sessionId };
  }, [
    sessions,
    sessionId,
    sidebarUsesCatalog,
    unfilteredSessions,
    navigationActive,
  ]);
  const backgroundPollRef = useRef(backgroundPoll);
  backgroundPollRef.current = backgroundPoll;
  const pollingBackground =
    backgroundPoll.detailIds.size > 0 || backgroundPoll.targets.size > 0;
  const callbacks = useRef({ pages, nextPage, onUpdate, listLoading });
  callbacks.current = { pages, nextPage, onUpdate, listLoading };
  useEffect(() => {
    if (hostSessionOnly || navigationTarget === null || !pollingBackground)
      return;
    return startManagedBackgroundPoll({
      provider,
      clientId,
      archiveState,
      sidebarQuery,
      read: () => backgroundPollRef.current,
      pages: callbacks.current.pages,
      nextPage: () => callbacks.current.nextPage(),
      onUpdate: (apply) => callbacks.current.onUpdate(apply),
      isListLoading: () => callbacks.current.listLoading,
    });
  }, [
    provider,
    clientId,
    pollingBackground,
    listRevision,
    hostSessionOnly,
    navigationTarget,
    archiveState,
    sidebarQuery,
  ]);
}

export function startManagedBackgroundPoll({
  provider,
  clientId,
  archiveState,
  sidebarQuery,
  read,
  pages,
  nextPage,
  onUpdate,
  isListLoading,
}: {
  provider: ManagedAgentProvider;
  clientId: string;
  archiveState: 'unarchived' | 'archived';
  sidebarQuery: string;
  read: () => {
    detailIds: ReadonlySet<string>;
    targets: ReadonlyMap<string, ManagedAgentSessionSummary>;
    sessionId?: string;
  };
  pages: Map<string, ManagedSidebarPage>;
  nextPage: () => number;
  onUpdate: (
    apply: (rows: ManagedAgentSessionSummary[]) => ManagedAgentSessionSummary[],
  ) => void;
  isListLoading: () => boolean;
}) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listRequest: AbortController | undefined;
  const detailRequests = new Map<string, AbortController>();
  const isHidden = () =>
    document.hidden || document.visibilityState === 'hidden';
  const clearTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const abortRequests = () => {
    listRequest?.abort();
    listRequest = undefined;
    for (const request of detailRequests.values()) request.abort();
    detailRequests.clear();
  };
  const stop = () => {
    stopped = true;
    clearTimer();
    abortRequests();
  };
  const applyUpdates = (
    updates?: Map<string, ManagedAgentSessionSummary>,
    attention?: Map<string, ManagedAgentSessionSummary>,
  ) => {
    if (!updates?.size && !attention?.size) return;
    onUpdate((rows) => {
      let changed = false;
      const next = rows.map((row) => {
        const update = mergeManagedBackgroundSession(
          row,
          updates?.get(row.sessionId),
          attention?.get(row.sessionId),
        );
        if (update === row || valuesEqual(row, update)) return row;
        changed = true;
        return update;
      });
      return changed ? next : rows;
    });
  };
  const requestDetail = (id: string) => {
    if (stopped || isHidden() || detailRequests.has(id)) return;
    const request = new AbortController();
    detailRequests.set(id, request);
    void provider
      .getSession(id, { clientId, signal: request.signal })
      .then((detail) => {
        if (
          stopped ||
          request.signal.aborted ||
          detail.sessionId !== id ||
          read().sessionId === id
        )
          return;
        const previous = pages.get(id)?.snapshot;
        if (previous && !isCurrentBackgroundRead(previous, detail)) return;
        applyUpdates(new Map([[id, detail]]));
      })
      .catch(() => {})
      .finally(() => {
        if (detailRequests.get(id) === request) detailRequests.delete(id);
      });
  };
  const pollList = () => {
    if (stopped || isHidden() || listRequest || isListLoading()) return;
    const { targets } = read();
    if (!targets.size) return;
    const requestedPages = new Map<string, ManagedSidebarPage>();
    const groups = new Map<string | undefined, ManagedSidebarPage[]>();
    for (const [id, row] of targets) {
      const previous = pages.get(id);
      if (
        !previous ||
        previous.snapshot.workspace?.workspaceId !== row.workspace?.workspaceId
      )
        continue;
      requestedPages.set(id, previous);
      const group = groups.get(previous.cursor) ?? [];
      group.push(previous);
      groups.set(previous.cursor, group);
    }
    if (!groups.size) groups.set(undefined, []);
    // A probe borrows its original page's turn so other pages keep their slots.
    const [anchor, group] = [...groups][nextPage() % groups.size]!;
    const probe = group.find((entry) => entry.probeCursor)?.probeCursor;
    const cursor = probe ?? anchor;
    const request = new AbortController();
    listRequest = request;
    const finish = (
      page?: Awaited<ReturnType<ManagedAgentProvider['listSessions']>>,
    ) => {
      if (stopped || request.signal.aborted || listRequest !== request) return;
      const rows = page?.sessions ?? [];
      const tail = rows.at(-1);
      const next = page?.nextCursor;
      const activeGroup = group.filter(
        (entry) => pages.get(entry.snapshot.sessionId) === entry,
      );
      // A probe never follows its own continuation. A miss returns to the anchor.
      if (probe) {
        for (const entry of activeGroup) delete entry.probeCursor;
      } else if (
        tail &&
        typeof next === 'string' &&
        next.trim() &&
        !groups.has(next)
      ) {
        for (const entry of activeGroup) {
          const { createdAt, sessionId } = entry.snapshot;
          if (
            (tail.createdAt > createdAt ||
              (tail.createdAt === createdAt && tail.sessionId > sessionId)) &&
            !rows.some((row) => row.sessionId === sessionId)
          ) {
            entry.probeCursor = next;
          }
        }
      }
      const current = read();
      const attention = new Map<string, ManagedAgentSessionSummary>();
      const confirm = new Set<string>();
      for (const snapshot of rows) {
        const id = snapshot.sessionId;
        const target = current.targets.get(id);
        // A foreground reload can replace the flags without changing the version.
        const entry = pages.get(id);
        if (
          !target ||
          entry !== requestedPages.get(id) ||
          target.workspace?.workspaceId !== snapshot.workspace?.workspaceId ||
          (snapshot.lifecycleStatus === 'archived') !==
            (archiveState === 'archived')
        )
          continue;
        // The list can lead the detail. Never advance the detail's own clock.
        const previous = entry?.snapshot;
        if (
          previous &&
          (previous.createdAt !== snapshot.createdAt ||
            previous.agentId !== snapshot.agentId ||
            !isCurrentBackgroundRead(previous, snapshot))
        )
          continue;
        pages.set(id, { snapshot, cursor });
        attention.set(id, snapshot);
        // Only rows hidden by search lack a regular detail refresh.
        if (
          id !== current.sessionId &&
          !current.detailIds.has(id) &&
          isManagedSessionRunning(target.phase) &&
          !isManagedSessionRunning(snapshot.phase)
        )
          confirm.add(id);
      }
      applyUpdates(undefined, attention);
      for (const id of confirm) requestDetail(id);
    };
    void provider
      .listSessions({
        clientId,
        ...(provider.lifecycle ? { archiveState } : {}),
        ...(sidebarQuery ? { titleQuery: sidebarQuery } : {}),
        ...(cursor ? { cursor } : {}),
        limit: 50,
        signal: request.signal,
      })
      .then(
        (page) => finish(page),
        () => finish(),
      )
      .finally(() => {
        if (listRequest === request) listRequest = undefined;
      });
  };
  const tick = () => {
    clearTimer();
    if (stopped || isHidden()) return;
    const { detailIds, targets } = read();
    if (!detailIds.size && !targets.size) return;
    schedule();
    for (const id of detailIds) requestDetail(id);
    if (!isListLoading()) pollList();
  };
  const schedule = () => {
    if (!stopped && !isHidden()) timer = setTimeout(tick, 3000);
  };
  const onVisibilityChange = () => {
    clearTimer();
    if (isHidden()) abortRequests();
    else tick();
  };
  schedule();
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    stop();
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

export function replaceManagedSessionCatalog(
  current: readonly ManagedAgentSessionSummary[],
  page: readonly ManagedAgentSessionSummary[],
): ManagedAgentSessionSummary[] {
  const known = new Map(current.map((session) => [session.sessionId, session]));
  return page.map((session) => {
    const previous = known.get(session.sessionId);
    if (
      !previous ||
      previous.workspace?.workspaceId !== session.workspace?.workspaceId
    ) {
      return session;
    }
    if (previous.updatedAt > session.updatedAt) {
      return withManagedListAttention(previous, session);
    }
    if (previous.updatedAt === session.updatedAt) {
      return mergeSameTimestampCatalogSummary(previous, session);
    }
    return session;
  });
}

export function mergeManagedSessionCatalog(
  current: readonly ManagedAgentSessionSummary[],
  page: readonly ManagedAgentSessionSummary[],
): ManagedAgentSessionSummary[] {
  const merged = new Map(
    replaceManagedSessionCatalog(current, page).map((session) => [
      session.sessionId,
      session,
    ]),
  );
  for (const session of current) {
    if (!merged.has(session.sessionId)) merged.set(session.sessionId, session);
  }
  return [...merged.values()];
}

export const MANAGED_STANDALONE_SEARCH_DEBOUNCE_MS =
  MANAGED_NAVIGATION_SEARCH_DEBOUNCE_MS;

export interface ManagedSessionListScope {
  readonly provider: unknown;
  readonly clientId: string;
  readonly archiveState: 'unarchived' | 'archived';
  readonly listRevision: number;
  readonly searchTargetKey?: string;
  readonly titleQuery?: string;
}

export function planManagedSessionListFetch(
  prev: ManagedSessionListScope | undefined,
  next: ManagedSessionListScope,
  options: { gateway: boolean; home?: boolean; titleQuery: string },
): {
  catalogChanged: boolean;
  preserveSessions: boolean;
  delayMs: number;
} {
  const catalogChanged =
    prev !== undefined &&
    (prev.provider !== next.provider ||
      prev.clientId !== next.clientId ||
      prev.archiveState !== next.archiveState);
  const revisionChanged =
    prev !== undefined && prev.listRevision !== next.listRevision;
  const searchTargetChangedOnly =
    prev !== undefined &&
    prev.searchTargetKey !== next.searchTargetKey &&
    (prev.titleQuery ?? '') === options.titleQuery;
  const debouncedSurface = options.gateway || Boolean(options.home);
  return {
    catalogChanged,
    preserveSessions: debouncedSurface && !catalogChanged,
    delayMs:
      prev !== undefined &&
      debouncedSurface &&
      !catalogChanged &&
      !revisionChanged &&
      !searchTargetChangedOnly &&
      Boolean(options.titleQuery)
        ? MANAGED_STANDALONE_SEARCH_DEBOUNCE_MS
        : 0,
  };
}

export function syncManagedSessionSummary(
  rows: ManagedAgentSessionSummary[],
  summary: ManagedAgentSessionSummary,
  allowAppend: boolean,
): ManagedAgentSessionSummary[] {
  const previous = rows.find((row) => row.sessionId === summary.sessionId);
  if (!previous) return allowAppend ? [...rows, summary] : rows;
  // The session detail polls far less often than the list, so an older read
  // of the same workspace must not roll the row back to its own counters and
  // PR state. A session that moved keeps the incoming row.
  const sameWorkspace =
    previous.workspace?.workspaceId === summary.workspace?.workspaceId;
  const base =
    !sameWorkspace || isCurrentBackgroundRead(previous, summary)
      ? summary
      : previous;
  const next = withManagedListAttention(base, previous);
  if (valuesEqual(previous, next)) return rows;
  return rows.map((row) => (row === previous ? next : row));
}

export function useSyncManagedDetailSummary({
  summary,
  sessionUnavailable,
  listsComplete,
  sessionId,
  // Not read below: a list poll can drop counters the detail read still holds,
  // so a new `sessions` array must re-apply the summary.
  sessions,
  lifecycle,
  archiveState,
  searching,
  pages,
  setSessions,
  setUnfilteredSessions,
}: {
  summary: ManagedAgentSessionSummary | undefined;
  sessionUnavailable: boolean | undefined;
  listsComplete: boolean;
  sessionId: string | undefined;
  sessions: readonly ManagedAgentSessionSummary[];
  lifecycle: boolean;
  archiveState: 'unarchived' | 'archived';
  searching: boolean;
  pages: ReadonlyMap<string, ManagedSidebarPage>;
  setSessions: Dispatch<SetStateAction<ManagedAgentSessionSummary[]>>;
  setUnfilteredSessions: Dispatch<SetStateAction<ManagedAgentSessionSummary[]>>;
}) {
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  useEffect(() => {
    if (
      !summary ||
      summary.sessionId !== sessionId ||
      (lifecycle &&
        (summary.lifecycleStatus === 'archived') !==
          (archiveState === 'archived'))
    )
      return;
    if (sessionUnavailable) {
      if (listsComplete && !pagesRef.current.has(summary.sessionId)) {
        const withoutStaleRow = (rows: ManagedAgentSessionSummary[]) =>
          rows.some((row) => row.sessionId === summary.sessionId)
            ? rows.filter((row) => row.sessionId !== summary.sessionId)
            : rows;
        setSessions(withoutStaleRow);
        setUnfilteredSessions(withoutStaleRow);
      }
      return;
    }
    setSessions((rows) => syncManagedSessionSummary(rows, summary, !searching));
    setUnfilteredSessions((rows) =>
      syncManagedSessionSummary(rows, summary, true),
    );
  }, [
    summary,
    sessionUnavailable,
    listsComplete,
    sessionId,
    sessions,
    lifecycle,
    archiveState,
    searching,
    setSessions,
    setUnfilteredSessions,
  ]);
}

export interface ManagedSidebarHostReorder {
  readonly canReorder: boolean;
  readonly dragging: boolean;
  /**
   * Rows in render order. Move items are rendered from `getMoveActions`, so a
   * new array is what tells the host to re-render them.
   */
  readonly orderKeys: readonly string[];
  readonly onDragStart: (
    workspaceId: string,
    event: DragEvent<HTMLElement>,
  ) => void;
  readonly onDragEnd: () => void;
  readonly getDropTargetProps: (
    workspaceId: string,
  ) => Pick<
    HTMLAttributes<HTMLElement>,
    'onDragOver' | 'onDragLeave' | 'onDrop'
  >;
  readonly getMoveActions: (workspaceId: string) => {
    moveUp?: () => void;
    moveDown?: () => void;
  };
}

export interface ManagedSidebarHostFilters {
  readonly onWorkspaceRemoved?: (workspaceId: string) => void;
  readonly workspaceTargets?: ReadonlyMap<string, HTMLElement>;
  /** Both sources have rows, so the sidebar labels each one. */
  readonly mixed?: boolean;
  readonly workspaceFilter: string;
  readonly archivedSearchQuery: string;
  readonly archivedWorkspaceFilter: string;
  readonly useActionSheet: boolean;
  readonly workspaceReorder?: ManagedSidebarHostReorder;
}

/** Both sources carry rows, which is what the source labels describe. */
export function managedSidebarMixed(
  workspaces: readonly { kind?: 'live' }[],
  snapshot: { workspaces: readonly unknown[] } | undefined,
): boolean {
  return (
    workspaces.some((workspace) => workspace.kind !== 'live') &&
    Boolean(snapshot?.workspaces.length)
  );
}

export function isManagedWorkspaceFilter(filter: string): boolean {
  return (
    filter.startsWith(MANAGED_WORKSPACE_FILTER_PREFIX) &&
    filter.length > MANAGED_WORKSPACE_FILTER_PREFIX.length
  );
}

export function managedWorkspaceIdFromFilter(
  filter: string,
): string | undefined {
  return isManagedWorkspaceFilter(filter)
    ? filter.slice(MANAGED_WORKSPACE_FILTER_PREFIX.length)
    : undefined;
}

export function toManagedWorkspaceFilterValue(workspaceId: string): string {
  return `${MANAGED_WORKSPACE_FILTER_PREFIX}${workspaceId}`;
}

export function buildManagedWorkspaceLabelMap(
  workspaces: readonly ManagedAgentWorkspace[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const ws of workspaces) {
    map.set(ws.workspaceId, ws.displayName || ws.workspaceId);
  }
  return map;
}

function isSingleCodePoint(value: string): boolean {
  if (value.length === 1) return true;
  if (value.length !== 2) return false;
  const high = value.charCodeAt(0);
  const low = value.charCodeAt(1);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

export function foldManagedSearchCase(value: string): string {
  let hasNonAscii = false;
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 0x80) {
      hasNonAscii = true;
      break;
    }
  }
  if (!hasNonAscii) return value.toLowerCase();

  let folded = '';
  for (const character of value) {
    const firstUnit = character.charCodeAt(0);
    if (firstUnit < 0x80) {
      folded +=
        firstUnit >= 65 && firstUnit <= 90
          ? String.fromCharCode(firstUnit + 32)
          : character;
      continue;
    }
    // The server matches with simple Unicode case folding; JS full lowercase
    // expands U+0130 and leaves final sigma, long s and symbol variants
    // unpaired with their fold equivalents, which would drop server hits.
    // Each mapping keeps one code point, so folded indexes stay aligned with
    // the original snippet for highlighting.
    const lower = character === '\u0130' ? 'i' : character.toLowerCase();
    const upper = character.toUpperCase();
    const upperLower = upper.toLowerCase();
    folded +=
      isSingleCodePoint(lower) &&
      isSingleCodePoint(upper) &&
      isSingleCodePoint(upperLower)
        ? upperLower
        : lower;
  }
  return folded;
}

export function matchesManagedSearchQuery(
  candidate: {
    sessionId: string;
    title: string;
    workspaceId?: string;
    workspaceLabel?: string;
    workspaceSearchText?: string;
    snippet?: string;
  },
  query: string,
): boolean {
  const normalized = foldManagedSearchCase(query.trim());
  if (!normalized) return true;
  if (
    foldManagedSearchCase(
      `${candidate.title} ${candidate.sessionId} ${candidate.workspaceLabel ?? ''} ${candidate.workspaceId ?? ''} ${candidate.workspaceSearchText ?? ''}`,
    ).includes(normalized)
  ) {
    return true;
  }
  if (!candidate.snippet) return false;
  const collapsed = normalized.replace(/\s+/g, ' ');
  return foldManagedSearchCase(candidate.snippet)
    .replace(/\s+/g, ' ')
    .includes(collapsed);
}

export function filterManagedArchivedSessions(
  sessions: readonly ManagedAgentSessionSummary[],
  options: {
    searchQuery?: string;
    workspaceFilter?: string;
    workspaceNames?: ReadonlyMap<string, string>;
    searchMatches?: ReadonlyMap<string, ManagedSessionSearchMatch>;
  },
): ManagedAgentSessionSummary[] {
  const filter = options.workspaceFilter ?? 'all';
  const targetManagedWorkspaceId = managedWorkspaceIdFromFilter(filter);
  // A local workspace filter or standalone filter excludes cloud/managed rows.
  if (filter !== 'all' && targetManagedWorkspaceId === undefined) {
    return [];
  }
  const query = options.searchQuery?.trim() ?? '';
  return sessions.filter((session) => {
    const wsId = session.workspace?.workspaceId;
    if (
      targetManagedWorkspaceId !== undefined &&
      wsId !== targetManagedWorkspaceId
    ) {
      return false;
    }
    if (!query) return true;
    // Server search results in `searchMatches` already matched the active
    // query (including providers that omit `snippet`); only cached rows merged
    // from the unfiltered archive list need local text matching.
    if (options.searchMatches?.has(session.sessionId)) {
      return true;
    }
    const wsLabel = wsId
      ? (options.workspaceNames?.get(wsId) ?? wsId)
      : undefined;
    return matchesManagedSearchQuery(
      {
        sessionId: session.sessionId,
        title: session.title,
        workspaceId: wsId,
        workspaceLabel: wsLabel,
      },
      query,
    );
  });
}

export function collectManagedArchivedWorkspaceOptions(
  sessions: readonly ManagedAgentSessionSummary[],
  workspaceNames?: ReadonlyMap<string, string>,
): ManagedSidebarWorkspaceOption[] {
  const counts = new Map<string, number>();
  for (const session of sessions) {
    const wsId = session.workspace?.workspaceId;
    if (!wsId) continue;
    counts.set(wsId, (counts.get(wsId) ?? 0) + 1);
  }
  return [...counts.entries()].map(([workspaceId, count]) => ({
    workspaceId,
    label: workspaceNames?.get(workspaceId) ?? workspaceId,
    count,
  }));
}

export function filterManagedNavigationSessionsForQuery(
  sessions: readonly ManagedAgentSessionSummary[],
  query: string,
  workspaceNames: ReadonlyMap<string, string>,
): ManagedAgentSessionSummary[] {
  const normalized = query.trim();
  if (!normalized) return [...sessions];
  return sessions.filter((session) => {
    const wsId = session.workspace?.workspaceId;
    return matchesManagedSearchQuery(
      {
        sessionId: session.sessionId,
        title: session.title,
        workspaceId: wsId,
        workspaceLabel: wsId ? workspaceNames.get(wsId) : undefined,
      },
      normalized,
    );
  });
}

export function appendManagedArchivedWorkspaceOptions<
  T extends { value: string; label: string; count?: number },
>(
  options: T[],
  managedWorkspaces: readonly ManagedSidebarWorkspaceOption[] | undefined,
  archivedWorkspaceFilter: string,
): T[] {
  if (
    !managedWorkspaces?.length &&
    !isManagedWorkspaceFilter(archivedWorkspaceFilter)
  ) {
    return options;
  }
  const seen = new Set(options.map((item) => item.value));
  const result = [...options];
  for (const ws of managedWorkspaces ?? []) {
    const value = toManagedWorkspaceFilterValue(ws.workspaceId);
    if (seen.has(value)) continue;
    seen.add(value);
    result.push({ value, label: ws.label, count: ws.count ?? 0 } as T);
  }
  if (
    isManagedWorkspaceFilter(archivedWorkspaceFilter) &&
    !seen.has(archivedWorkspaceFilter)
  ) {
    const id = managedWorkspaceIdFromFilter(archivedWorkspaceFilter)!;
    result.push({
      value: archivedWorkspaceFilter,
      label: id,
      count: 0,
    } as T);
  }
  return result;
}

export function useManagedSidebarBridge({
  sessions,
  unfilteredSessions,
  navigationSummaries,
  listTitleQuery,
  lifecycleEnabled,
  sidebarHostFilters,
  onWorkspacesChange,
  onSidebarSnapshotChange,
  onSelectSession,
  searchLoading,
  searchFailed,
  searchTruncated,
  searchMatches,
  onRetrySearch,
  onSearchScopeChange,
  activeWorkspaceId,
  workspaceOrder,
  activeWorkspaceCwdRelative,
  activeSessionTitle,
  artifactLibraryAvailable,
  sessionTitles,
}: {
  sessions: readonly ManagedAgentSessionSummary[];
  unfilteredSessions: readonly ManagedAgentSessionSummary[];
  navigationSummaries: readonly ManagedAgentSessionSummary[];
  listTitleQuery: string;
  lifecycleEnabled: boolean;
  sidebarHostFilters?: ManagedSidebarHostFilters;
  onWorkspacesChange?: (workspaces: ManagedAgentWorkspace[]) => void;
  onSidebarSnapshotChange?: (snapshot: ManagedSidebarSnapshot) => void;
  onSelectSession: (sessionId: string, workspaceId?: string) => void;
  searchLoading?: boolean;
  searchFailed?: boolean;
  searchTruncated?: boolean;
  searchMatches?: ReadonlyMap<string, ManagedSessionSearchMatch>;
  onRetrySearch?: () => void;
  onSearchScopeChange?: (scope: ManagedNavigationSearchScope) => void;
  activeWorkspaceId?: string;
  workspaceOrder?: ManagedSidebarWorkspaceOrder;
  activeWorkspaceCwdRelative?: string;
  activeSessionTitle?: string;
  artifactLibraryAvailable?: boolean;
  sessionTitles?: ReadonlyArray<{
    readonly sessionId: string;
    readonly title: string;
  }>;
}) {
  const [knownWorkspaces, setKnownWorkspaces] = useState<
    ManagedAgentWorkspace[]
  >([]);
  const [canCreateWorkspace, setCanCreateWorkspace] = useState(false);
  const workspaceLabelMap = useMemo(
    () => buildManagedWorkspaceLabelMap(knownWorkspaces),
    [knownWorkspaces],
  );
  const personalWorkerCatalog = usePersonalWorkerCatalog();
  const workspaceSearchLabels = useMemo(() => {
    if (!personalWorkerCatalog.workspaces.length) return workspaceLabelMap;
    const labels = new Map(workspaceLabelMap);
    const nodes = new Map(
      personalWorkerCatalog.nodes.map((node) => [
        node.nodeId,
        node.displayName,
      ]),
    );
    for (const {
      workspaceId,
      displayName,
      nodeId,
      canonicalRoot,
    } of personalWorkerCatalog.workspaces) {
      const name = workspaceLabelMap.get(workspaceId) ?? displayName;
      labels.set(
        workspaceId,
        `${name} · ${nodes.get(nodeId)?.trim() || nodeId} · ${canonicalRoot}`,
      );
    }
    return labels;
  }, [
    workspaceLabelMap,
    personalWorkerCatalog.nodes,
    personalWorkerCatalog.workspaces,
  ]);
  const handleKnownWorkspacesChange = useCallback(
    (next: ManagedAgentWorkspace[], canCreate = false) => {
      setKnownWorkspaces(next);
      setCanCreateWorkspace(canCreate);
      onWorkspacesChange?.(next);
    },
    [onWorkspacesChange],
  );
  const navigationSessions = useMemo(() => {
    if (!listTitleQuery) return [...navigationSummaries];
    const localMatches = filterManagedNavigationSessionsForQuery(
      unfilteredSessions,
      listTitleQuery,
      workspaceSearchLabels,
    );
    const merged = new Map<string, ManagedAgentSessionSummary>();
    for (const s of sessions) merged.set(s.sessionId, s);
    for (const s of localMatches) {
      if (!merged.has(s.sessionId)) merged.set(s.sessionId, s);
    }
    return [...merged.values()];
  }, [
    listTitleQuery,
    navigationSummaries,
    sessions,
    unfilteredSessions,
    workspaceSearchLabels,
  ]);
  const callbackRef = useRef(onSidebarSnapshotChange);
  callbackRef.current = onSidebarSnapshotChange;
  const selectRef = useRef(onSelectSession);
  selectRef.current = onSelectSession;
  const retrySearchRef = useRef(onRetrySearch);
  retrySearchRef.current = onRetrySearch;
  const hasRetrySearch = onRetrySearch !== undefined;
  const stableRetrySearch = useCallback(() => {
    retrySearchRef.current?.();
  }, []);
  const searchScopeChangeRef = useRef(onSearchScopeChange);
  searchScopeChangeRef.current = onSearchScopeChange;
  const hasSearchScopeChange = onSearchScopeChange !== undefined;
  const stableSearchScopeChange = useCallback(
    (scope: ManagedNavigationSearchScope) => {
      searchScopeChangeRef.current?.(scope);
    },
    [],
  );
  const workerCopy = useWorkerWorkspaceMessages();
  const workspaces = useMemo(() => {
    const hasWorkerContext = hasWorkerWorkspaceContext(
      personalWorkerCatalog,
      knownWorkspaces,
    );
    return knownWorkspaces.map((ws): ManagedSidebarWorkspaceOption => {
      const label = ws.displayName || ws.workspaceId;
      const workerMeta = personalWorkerCatalog.getWorkspaceMeta(ws.workspaceId);
      if (workerMeta) {
        const { host, status } = formatPersonalWorkerBadgeParts(
          workerMeta,
          workerCopy,
        );
        return {
          workspaceId: ws.workspaceId,
          label,
          remoteWorker: true,
          executionLabel: host,
          executionStatus: status,
          title: formatPersonalWorkerTooltip(
            label,
            workerMeta,
            workerCopy,
            ws.defaultCwdRelative,
          ),
        };
      }
      return {
        workspaceId: ws.workspaceId,
        label,
        ...(hasWorkerContext
          ? {
              executionLabel: workerCopy.localBadge,
              title: workerCopy.tooltipLocal(label),
            }
          : {}),
      };
    });
  }, [knownWorkspaces, personalWorkerCatalog, workerCopy]);
  const searchCandidates = useMemo(() => {
    const map = new Map<string, ManagedAgentSessionSummary>();
    for (const s of unfilteredSessions) map.set(s.sessionId, s);
    for (const s of navigationSessions) map.set(s.sessionId, s);
    return [...map.values()]
      .filter((s) => !lifecycleEnabled || s.lifecycleStatus !== 'archived')
      .map((s) => {
        const wsId = s.workspace?.workspaceId;
        const match = listTitleQuery
          ? searchMatches?.get(s.sessionId)
          : undefined;
        const contentSnippet =
          match?.field === 'content' && match.snippet
            ? {
                snippet: match.snippet,
                ...(match.matchStart !== undefined
                  ? { matchStart: match.matchStart }
                  : {}),
                ...(match.matchEnd !== undefined
                  ? { matchEnd: match.matchEnd }
                  : {}),
                ...(match.role !== undefined ? { matchRole: match.role } : {}),
              }
            : {};
        return {
          sessionId: s.sessionId,
          title: s.title,
          workspaceId: wsId,
          workspaceLabel: wsId
            ? (workspaceLabelMap.get(wsId) ?? wsId)
            : undefined,
          workspaceSearchText: wsId
            ? workspaceSearchLabels.get(wsId)
            : undefined,
          updatedAt: s.updatedAt,
          ...contentSnippet,
          onSelect: () => selectRef.current(s.sessionId, wsId),
        };
      });
  }, [
    lifecycleEnabled,
    listTitleQuery,
    navigationSessions,
    searchMatches,
    unfilteredSessions,
    workspaceLabelMap,
    workspaceSearchLabels,
  ]);
  const hasCallback = onSidebarSnapshotChange !== undefined;
  useEffect(() => {
    callbackRef.current?.({
      workspaces,
      canCreateWorkspace,
      ...(workspaceOrder !== undefined ? { workspaceOrder } : {}),
      searchCandidates,
      ...(searchLoading !== undefined ? { searchLoading } : {}),
      ...(searchFailed !== undefined ? { searchFailed } : {}),
      ...(searchTruncated !== undefined ? { searchTruncated } : {}),
      ...(hasRetrySearch ? { onRetrySearch: stableRetrySearch } : {}),
      ...(hasSearchScopeChange
        ? { onSearchScopeChange: stableSearchScopeChange }
        : {}),
      ...(activeWorkspaceId !== undefined ? { activeWorkspaceId } : {}),
      ...(activeWorkspaceCwdRelative !== undefined
        ? { activeWorkspaceCwdRelative }
        : {}),
      ...(activeSessionTitle !== undefined ? { activeSessionTitle } : {}),
      ...(artifactLibraryAvailable !== undefined
        ? { artifactLibraryAvailable }
        : {}),
      ...(sessionTitles !== undefined ? { sessionTitles } : {}),
    });
  }, [
    hasCallback,
    workspaces,
    canCreateWorkspace,
    workspaceOrder,
    searchCandidates,
    searchLoading,
    searchFailed,
    searchTruncated,
    hasRetrySearch,
    stableRetrySearch,
    hasSearchScopeChange,
    stableSearchScopeChange,
    activeWorkspaceId,
    activeWorkspaceCwdRelative,
    activeSessionTitle,
    artifactLibraryAvailable,
    sessionTitles,
  ]);
  const filter = sidebarHostFilters?.workspaceFilter ?? 'all';
  const managedWorkspaceFilterId =
    filter === 'all'
      ? undefined
      : (managedWorkspaceIdFromFilter(filter) ?? '__none__');
  return {
    navigationSessions,
    workspaceLabelMap,
    workspaceSearchLabels,
    handleKnownWorkspacesChange,
    managedWorkspaceFilterId,
  };
}

export function shouldHideManagedWorkspaces(workspaceFilter: string): boolean {
  return (
    workspaceFilter !== 'all' && !isManagedWorkspaceFilter(workspaceFilter)
  );
}

export function shouldResetArchivedWorkspaceFilter(
  effectiveArchiveType: string,
  archivedWorkspaceFilter: string,
): boolean {
  if (
    effectiveArchiveType === 'channels' &&
    archivedWorkspaceFilter === '__standalone__'
  ) {
    return true;
  }
  if (effectiveArchiveType === 'cloud') {
    return (
      archivedWorkspaceFilter !== 'all' &&
      !isManagedWorkspaceFilter(archivedWorkspaceFilter)
    );
  }
  return (
    effectiveArchiveType !== 'all' &&
    isManagedWorkspaceFilter(archivedWorkspaceFilter)
  );
}

/**
 * Coordinates WebShellSidebar's filter/sheet state with ManagedSessionsPage
 * and retains legacy DOM-slot reparenting when no structured snapshot is supplied.
 */
export function useManagedSidebarHostSync({
  searchOpen,
  onDismissSearch,
  filters,
  onManagedHostFiltersChange,
}: {
  searchOpen: boolean;
  onDismissSearch: () => void;
  filters: ManagedSidebarHostFilters;
  onManagedHostFiltersChange?: (filters: ManagedSidebarHostFilters) => void;
}) {
  const [managedSearchSlot, setManagedSearchSlot] =
    useState<HTMLDivElement | null>(null);
  const [managedHomeNode, setManagedHomeNode] = useState<HTMLDivElement | null>(
    null,
  );
  const [managedHostNode, setManagedHostNode] = useState<HTMLDivElement | null>(
    null,
  );
  const [workspaceTargets, setWorkspaceTargets] = useState(
    () => new Map<string, HTMLElement>(),
  );
  const registerWorkspace = useCallback(
    (id: string, node: HTMLElement | null) => {
      setWorkspaceTargets((current) => {
        const next = new Map(current);
        if (node) next.set(id, node);
        else next.delete(id);
        return next;
      });
    },
    [],
  );
  const onFiltersRef = useRef(onManagedHostFiltersChange);
  onFiltersRef.current = onManagedHostFiltersChange;
  const hasFiltersCallback = onManagedHostFiltersChange !== undefined;
  const {
    mixed,
    workspaceFilter,
    archivedSearchQuery,
    archivedWorkspaceFilter,
    useActionSheet,
    workspaceReorder,
    onWorkspaceRemoved,
  } = filters;
  const onWorkspaceRemovedRef = useRef(onWorkspaceRemoved);
  onWorkspaceRemovedRef.current = onWorkspaceRemoved;
  const hasWorkspaceRemoved = onWorkspaceRemoved !== undefined;
  const notifyWorkspaceRemoved = useCallback(
    (id: string) => onWorkspaceRemovedRef.current?.(id),
    [],
  );
  const reorderRef = useRef(workspaceReorder);
  reorderRef.current = workspaceReorder;
  const stableDragStart = useCallback(
    (workspaceId: string, event: DragEvent<HTMLElement>) => {
      reorderRef.current?.onDragStart(workspaceId, event);
    },
    [],
  );
  const stableDragEnd = useCallback(() => {
    reorderRef.current?.onDragEnd();
  }, []);
  const stableGetDropTargetProps = useCallback(
    (workspaceId: string) =>
      reorderRef.current?.getDropTargetProps(workspaceId) ?? {},
    [],
  );
  const stableGetMoveActions = useCallback(
    (workspaceId: string) =>
      reorderRef.current?.getMoveActions(workspaceId) ?? {},
    [],
  );
  const reorderCanReorder = workspaceReorder?.canReorder;
  const reorderDragging = workspaceReorder?.dragging;
  const reorderOrderKeys = workspaceReorder?.orderKeys;
  useEffect(() => {
    onFiltersRef.current?.({
      ...(hasWorkspaceRemoved
        ? { onWorkspaceRemoved: notifyWorkspaceRemoved }
        : {}),
      ...(workspaceTargets.size ? { workspaceTargets } : {}),
      ...(mixed ? { mixed } : {}),
      workspaceFilter,
      archivedSearchQuery,
      archivedWorkspaceFilter,
      useActionSheet,
      ...(reorderCanReorder !== undefined &&
      reorderDragging !== undefined &&
      reorderOrderKeys !== undefined
        ? {
            workspaceReorder: {
              canReorder: reorderCanReorder,
              dragging: reorderDragging,
              orderKeys: reorderOrderKeys,
              onDragStart: stableDragStart,
              onDragEnd: stableDragEnd,
              getDropTargetProps: stableGetDropTargetProps,
              getMoveActions: stableGetMoveActions,
            },
          }
        : {}),
    });
  }, [
    hasFiltersCallback,
    hasWorkspaceRemoved,
    notifyWorkspaceRemoved,
    workspaceTargets,
    mixed,
    workspaceFilter,
    archivedSearchQuery,
    archivedWorkspaceFilter,
    useActionSheet,
    reorderCanReorder,
    reorderDragging,
    reorderOrderKeys,
    stableDragStart,
    stableDragEnd,
    stableGetDropTargetProps,
    stableGetMoveActions,
  ]);

  useLayoutEffect(() => {
    if (!managedHostNode) return;
    if (searchOpen && managedSearchSlot) {
      managedSearchSlot.appendChild(managedHostNode);
      return () => {
        managedHomeNode?.appendChild(managedHostNode);
      };
    }
  }, [searchOpen, managedSearchSlot, managedHomeNode, managedHostNode]);

  const dismissRef = useRef(onDismissSearch);
  dismissRef.current = onDismissSearch;
  useEffect(() => {
    if (!managedHostNode || !searchOpen) return;
    const dismiss = (event: Event) => {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        !target.closest('[data-managed-session-id]')
      )
        return;
      if (
        event instanceof KeyboardEvent &&
        (event.isComposing ||
          event.keyCode === 229 ||
          (event.key !== 'Enter' && event.key !== ' '))
      )
        return;
      dismissRef.current();
    };
    managedHostNode.addEventListener('click', dismiss);
    managedHostNode.addEventListener('keydown', dismiss);
    return () => {
      managedHostNode.removeEventListener('click', dismiss);
      managedHostNode.removeEventListener('keydown', dismiss);
    };
  }, [managedHostNode, searchOpen]);

  return {
    setManagedSearchSlot,
    setManagedHomeNode,
    setManagedHostNode,
    registerWorkspace,
  };
}
