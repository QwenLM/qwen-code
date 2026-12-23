/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { markSessionCatalogDeleted } from '../../session-catalog/session-catalog-store';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import { hasLiveManagedWorktree } from './session-delete-worktree-hint';

export interface DeleteChildrenImpact {
  descendants: DaemonSessionSummary[];
  deletable: DaemonSessionSummary[];
  protected: DaemonSessionSummary[];
  hasLiveWorktreeInDeletable: boolean;
  includesCurrentInDeletable: boolean;
  hasArchivedInDeletable: boolean;
  truncated: boolean;
}

export const EMPTY_DELETE_CHILDREN_IMPACT: DeleteChildrenImpact = {
  descendants: [],
  deletable: [],
  protected: [],
  hasLiveWorktreeInDeletable: false,
  includesCurrentInDeletable: false,
  hasArchivedInDeletable: false,
  truncated: false,
};

export type DeleteListPageFetcher = (
  options: DaemonSessionListPageOptions,
  opts: { signal?: AbortSignal },
) => Promise<DaemonSessionListPage>;

function sessionWorkspaceOf(
  session: Pick<DaemonSessionSummary, 'workspaceCwd'>,
  primaryWorkspaceCwd: string | undefined,
): string {
  return session.workspaceCwd ?? primaryWorkspaceCwd ?? '';
}

function sessionLookupKey(
  session: Pick<DaemonSessionSummary, 'sessionId' | 'workspaceCwd'>,
  primaryWorkspaceCwd: string | undefined,
): string {
  return `${sessionWorkspaceOf(session, primaryWorkspaceCwd)}\0${session.sessionId}`;
}

export function collectKnownDeleteDescendants(options: {
  roots: readonly DaemonSessionSummary[];
  knownSessions: readonly DaemonSessionSummary[];
  primaryWorkspaceCwd: string | undefined;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
  canDeleteDescendant: (session: DaemonSessionSummary) => boolean;
  truncated?: boolean;
}): DeleteChildrenImpact {
  const {
    roots,
    knownSessions,
    primaryWorkspaceCwd,
    isCurrentSession,
    canDeleteDescendant,
    truncated = false,
  } = options;
  if (roots.length === 0) {
    return EMPTY_DELETE_CHILDREN_IMPACT;
  }
  if (knownSessions.length === 0) {
    return truncated
      ? { ...EMPTY_DELETE_CHILDREN_IMPACT, truncated: true }
      : EMPTY_DELETE_CHILDREN_IMPACT;
  }

  const uniqueKnown = new Map<string, DaemonSessionSummary>();
  for (const session of knownSessions) {
    const key = sessionLookupKey(session, primaryWorkspaceCwd);
    if (!uniqueKnown.has(key)) {
      uniqueKnown.set(key, session);
    }
  }

  const childrenByParentKey = new Map<string, DaemonSessionSummary[]>();
  for (const session of uniqueKnown.values()) {
    if (!session.parentSessionId) continue;
    const parentKey = `${sessionWorkspaceOf(session, primaryWorkspaceCwd)}\0${session.parentSessionId}`;
    const list = childrenByParentKey.get(parentKey);
    if (list) list.push(session);
    else childrenByParentKey.set(parentKey, [session]);
  }

  const seen = new Set<string>();
  const queue: string[] = [];
  for (const root of roots) {
    const key = sessionLookupKey(root, primaryWorkspaceCwd);
    if (seen.has(key)) continue;
    seen.add(key);
    queue.push(key);
  }

  const descendants: DaemonSessionSummary[] = [];
  for (let i = 0; i < queue.length; i++) {
    const parentKey = queue[i]!;
    for (const child of childrenByParentKey.get(parentKey) ?? []) {
      const childKey = sessionLookupKey(child, primaryWorkspaceCwd);
      if (seen.has(childKey)) continue;
      seen.add(childKey);
      queue.push(childKey);
      descendants.push(child);
    }
  }

  if (descendants.length === 0) {
    return truncated
      ? { ...EMPTY_DELETE_CHILDREN_IMPACT, truncated: true }
      : EMPTY_DELETE_CHILDREN_IMPACT;
  }

  const deletable: DaemonSessionSummary[] = [];
  const protectedDescendants: DaemonSessionSummary[] = [];
  let hasLiveWorktreeInDeletable = false;
  let includesCurrentInDeletable = false;
  let hasArchivedInDeletable = false;

  for (const child of descendants) {
    const isProtected =
      hasLiveWork(child) ||
      child.isWaitingForPermission === true ||
      child.isWaitingForUserQuestion === true ||
      child.activeWorkState === 'unknown' ||
      child.activeWorkState === 'unsupported' ||
      !canDeleteDescendant(child);
    if (!isProtected) {
      deletable.push(child);
      if (hasLiveManagedWorktree(child)) hasLiveWorktreeInDeletable = true;
      if (isCurrentSession(child)) includesCurrentInDeletable = true;
      if (child.isArchived) hasArchivedInDeletable = true;
    } else {
      protectedDescendants.push(child);
    }
  }

  return {
    descendants,
    deletable,
    protected: protectedDescendants,
    hasLiveWorktreeInDeletable,
    includesCurrentInDeletable,
    hasArchivedInDeletable,
    truncated,
  };
}

const MAX_DESCENDANT_FETCH_CALLS = 20;
const MAX_DESCENDANT_FETCH_DEPTH = 3;

export interface DeleteDescendantsFetchResult {
  sessions: DaemonSessionSummary[];
  truncated: boolean;
}

export async function fetchWorkspaceDeleteDescendants(options: {
  roots: readonly DaemonSessionSummary[];
  primaryWorkspaceCwd: string | undefined;
  resolveListPage: (
    session: DaemonSessionSummary,
  ) => DeleteListPageFetcher | undefined;
  signal: AbortSignal;
}): Promise<DeleteDescendantsFetchResult> {
  const { roots, primaryWorkspaceCwd, resolveListPage, signal } = options;
  if (roots.length === 0 || signal.aborted) {
    return { sessions: [], truncated: false };
  }

  const discovered = new Map<string, DaemonSessionSummary>();
  const visitedParents = new Set<string>();
  const rootKeys = new Set(
    roots.map((root) => sessionLookupKey(root, primaryWorkspaceCwd)),
  );
  const queue: Array<{
    session: DaemonSessionSummary;
    depth: number;
  }> = roots.map((session) => ({ session, depth: 0 }));

  let calls = 0;
  let truncated = false;
  for (let i = 0; i < queue.length; i++) {
    if (signal.aborted) break;
    if (calls >= MAX_DESCENDANT_FETCH_CALLS) {
      truncated = true;
      break;
    }
    const { session, depth } = queue[i]!;
    if (depth >= MAX_DESCENDANT_FETCH_DEPTH) {
      truncated = true;
      continue;
    }
    const parentKey = sessionLookupKey(session, primaryWorkspaceCwd);
    if (visitedParents.has(parentKey)) continue;
    visitedParents.add(parentKey);

    const fetchPage = resolveListPage(session);
    if (!fetchPage) continue;

    calls += 1;
    const [activeRes, archivedRes] = await Promise.allSettled([
      fetchPage(
        {
          parentSessionId: session.sessionId,
          archiveState: 'active',
          pageSize: 100,
        },
        { signal },
      ),
      fetchPage(
        {
          parentSessionId: session.sessionId,
          archiveState: 'archived',
          pageSize: 100,
        },
        { signal },
      ),
    ]);
    if (signal.aborted) break;

    if (activeRes.status === 'rejected' || archivedRes.status === 'rejected') {
      truncated = true;
    }
    const listed: DaemonSessionSummary[] = [];
    if (
      activeRes.status === 'fulfilled' &&
      Array.isArray(activeRes.value?.sessions)
    ) {
      if (activeRes.value.nextCursor || activeRes.value.truncated === true) {
        truncated = true;
      }
      listed.push(...activeRes.value.sessions);
    }
    if (
      archivedRes.status === 'fulfilled' &&
      Array.isArray(archivedRes.value?.sessions)
    ) {
      if (
        archivedRes.value.nextCursor ||
        archivedRes.value.truncated === true
      ) {
        truncated = true;
      }
      for (const item of archivedRes.value.sessions) {
        listed.push(item.isArchived ? item : { ...item, isArchived: true });
      }
    }

    const ownerWorkspaceCwd = session.workspaceCwd ?? primaryWorkspaceCwd;
    for (const item of listed) {
      // Strictly verify parentSessionId so broad mocks or older daemons that
      // ignore the filter cannot pollute the descendant set.
      if (item.parentSessionId !== session.sessionId) continue;
      const normalized =
        item.workspaceCwd || !ownerWorkspaceCwd
          ? item
          : { ...item, workspaceCwd: ownerWorkspaceCwd };
      const key = sessionLookupKey(normalized, primaryWorkspaceCwd);
      if (rootKeys.has(key) || discovered.has(key)) continue;
      discovered.set(key, normalized);
      queue.push({ session: normalized, depth: depth + 1 });
    }
  }

  return { sessions: [...discovered.values()], truncated };
}

export function useDeleteChildrenImpact(options: {
  roots: readonly DaemonSessionSummary[];
  knownSessions: readonly DaemonSessionSummary[];
  primaryWorkspaceCwd: string | undefined;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
  canDeleteDescendant: (session: DaemonSessionSummary) => boolean;
  resolveListPage: (
    session: DaemonSessionSummary,
  ) => DeleteListPageFetcher | undefined;
  probeEnabled: boolean;
}): {
  impact: DeleteChildrenImpact;
  includeChildren: boolean;
  setIncludeChildren: (value: boolean) => void;
} {
  const {
    roots,
    knownSessions,
    primaryWorkspaceCwd,
    isCurrentSession,
    canDeleteDescendant,
    resolveListPage,
    probeEnabled,
  } = options;

  const rootsKey = useMemo(
    () =>
      roots
        .map((root) => sessionLookupKey(root, primaryWorkspaceCwd))
        .sort()
        .join('\n'),
    [primaryWorkspaceCwd, roots],
  );

  // Keyed state guarantees the checkbox is synchronously `false` (unchecked by
  // default) on the first render of every new delete confirmation dialog.
  const [checkedState, setCheckedState] = useState<{
    key: string;
    value: boolean;
  }>({ key: '', value: false });
  useEffect(() => {
    if (roots.length === 0 && checkedState.key !== '') {
      setCheckedState({ key: '', value: false });
    }
  }, [checkedState.key, roots.length]);

  const includeChildren =
    rootsKey.length > 0 && checkedState.key === rootsKey
      ? checkedState.value
      : false;
  const setIncludeChildren = useCallback(
    (value: boolean) => {
      setCheckedState({ key: rootsKey, value });
    },
    [rootsKey],
  );

  const [fetchedState, setFetchedState] = useState<{
    key: string;
    sessions: DaemonSessionSummary[];
    truncated: boolean;
  }>({ key: '', sessions: [], truncated: false });

  useEffect(() => {
    if (!probeEnabled || roots.length === 0) return;
    const controller = new AbortController();
    void fetchWorkspaceDeleteDescendants({
      roots,
      primaryWorkspaceCwd,
      resolveListPage,
      signal: controller.signal,
    }).then((fetched) => {
      if (controller.signal.aborted) return;
      setFetchedState({
        key: rootsKey,
        sessions: fetched.sessions,
        truncated: fetched.truncated,
      });
    });
    return () => {
      controller.abort();
    };
  }, [primaryWorkspaceCwd, probeEnabled, resolveListPage, roots, rootsKey]);

  const impact = useMemo(() => {
    if (roots.length === 0) return EMPTY_DELETE_CHILDREN_IMPACT;
    const freshFetched = fetchedState.key === rootsKey;
    const fetched = freshFetched ? fetchedState.sessions : [];
    const combined =
      fetched.length > 0 ? [...knownSessions, ...fetched] : knownSessions;
    return collectKnownDeleteDescendants({
      roots,
      knownSessions: combined,
      primaryWorkspaceCwd,
      isCurrentSession,
      canDeleteDescendant,
      truncated: freshFetched && fetchedState.truncated,
    });
  }, [
    canDeleteDescendant,
    fetchedState,
    isCurrentSession,
    knownSessions,
    primaryWorkspaceCwd,
    roots,
    rootsKey,
  ]);

  return { impact, includeChildren, setIncludeChildren };
}

export function resolveDeletedAttachedSessionId(options: {
  attachedCandidateId: string | undefined;
  currentSessionId: string | undefined;
  currentWorkspaceCwd: string | undefined;
  deletedWorkspaceCwd: string | undefined;
  removedIds: readonly string[];
}): string | undefined {
  const {
    attachedCandidateId,
    currentSessionId,
    currentWorkspaceCwd,
    deletedWorkspaceCwd,
    removedIds,
  } = options;
  if (attachedCandidateId && removedIds.includes(attachedCandidateId)) {
    return attachedCandidateId;
  }
  if (!currentSessionId || !removedIds.includes(currentSessionId)) {
    return undefined;
  }
  if (
    deletedWorkspaceCwd &&
    currentWorkspaceCwd &&
    deletedWorkspaceCwd !== currentWorkspaceCwd
  ) {
    return undefined;
  }
  return currentSessionId;
}

const EMPTY_SESSION_LIST: readonly DaemonSessionSummary[] = [];

export function mergeKnownDeleteSessions(options: {
  primarySessions: readonly DaemonSessionSummary[];
  archivedSessions: readonly DaemonSessionSummary[];
  secondaryQueries: readonly { workspaceCwd: string }[];
  secondarySnapshots: readonly {
    page?: { sessions: readonly DaemonSessionSummary[] };
  }[];
  extraPages?: readonly (readonly DaemonSessionSummary[] | undefined)[];
}): DaemonSessionSummary[] {
  const merged: DaemonSessionSummary[] = [
    ...options.primarySessions,
    ...options.archivedSessions,
  ];
  for (let i = 0; i < options.secondarySnapshots.length; i++) {
    const cwd = options.secondaryQueries[i]?.workspaceCwd;
    for (const session of options.secondarySnapshots[i]?.page?.sessions ?? []) {
      merged.push(
        session.workspaceCwd || !cwd
          ? session
          : { ...session, workspaceCwd: cwd },
      );
    }
  }
  for (const page of options.extraPages ?? []) {
    if (page) merged.push(...page);
  }
  return merged;
}

export interface DeleteScopeDescriptor {
  kind: string;
  cwd?: string;
}

export function resolveWorkspaceDeleteListPage(options: {
  session: DaemonSessionSummary;
  scope: DeleteScopeDescriptor;
  client: DaemonClient;
  primaryWorkspaceCwd: string | undefined;
}): DeleteListPageFetcher | undefined {
  const { session, scope, client, primaryWorkspaceCwd } = options;
  if ((scope.kind === 'locked' || scope.kind === 'restricted') && scope.cwd) {
    const scopedClient = client.workspaceByCwd(scope.cwd);
    return typeof scopedClient.listWorkspaceSessionsPage === 'function'
      ? scopedClient.listWorkspaceSessionsPage.bind(scopedClient)
      : undefined;
  }
  if (
    scope.kind === 'primary' &&
    typeof client.listWorkspaceSessionsPage === 'function'
  ) {
    const cwd = session.workspaceCwd ?? scope.cwd ?? primaryWorkspaceCwd;
    return cwd
      ? (opts, reqOpts) => client.listWorkspaceSessionsPage(cwd, opts, reqOpts)
      : undefined;
  }
  return undefined;
}

export function appendLegacyBulkDeleteChildren(options: {
  groups: Map<string, BulkDeleteGroup>;
  selectedSessions: readonly DaemonSessionSummary[];
  deletableDescendants: readonly DaemonSessionSummary[];
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  canBulkDeleteSession: (session: DaemonSessionSummary) => boolean;
  resolveSessionWorkspaceScope: (
    session: DaemonSessionSummary,
  ) => DeleteScopeDescriptor;
}): void {
  const {
    groups,
    selectedSessions,
    deletableDescendants,
    getIdentityForSession,
    canBulkDeleteSession,
    resolveSessionWorkspaceScope,
  } = options;
  const seenIdentities = new Set(
    selectedSessions.map((session) => getIdentityForSession(session)),
  );
  for (const child of deletableDescendants) {
    const identity = getIdentityForSession(child);
    if (seenIdentities.has(identity) || !canBulkDeleteSession(child)) continue;
    seenIdentities.add(identity);
    const scope = resolveSessionWorkspaceScope(child);
    if (
      (scope.kind !== 'primary' &&
        scope.kind !== 'locked' &&
        scope.kind !== 'restricted') ||
      !scope.cwd
    ) {
      continue;
    }
    const typedScope = { kind: scope.kind, cwd: scope.cwd } as const;
    const key = typedScope.kind === 'primary' ? 'primary' : typedScope.cwd;
    const existing = groups.get(key);
    if (existing) existing.entries.push({ identity, session: child });
    else
      groups.set(key, {
        scope: typedScope,
        entries: [{ identity, session: child }],
      });
  }
}

export function useSidebarDeleteChildren(options: {
  deleteCandidate: DaemonSessionSummary | null;
  bulkDeleteSessions: readonly DaemonSessionSummary[] | undefined;
  primarySessions: readonly DaemonSessionSummary[];
  archivedSessions: readonly DaemonSessionSummary[];
  secondaryQueries: readonly { workspaceCwd: string }[];
  secondarySnapshots: readonly {
    page?: { sessions: readonly DaemonSessionSummary[] };
  }[];
  extraPages?: readonly (readonly DaemonSessionSummary[] | undefined)[];
  primaryWorkspaceCwd: string | undefined;
  client: DaemonClient;
  resolveSessionWorkspaceScope: (
    session: DaemonSessionSummary,
  ) => DeleteScopeDescriptor;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
  canDeleteDescendant: (session: DaemonSessionSummary) => boolean;
  canDeleteBulkDescendant?: (session: DaemonSessionSummary) => boolean;
  probeEnabled: boolean;
}) {
  const {
    deleteCandidate,
    bulkDeleteSessions,
    primarySessions,
    archivedSessions,
    secondaryQueries,
    secondarySnapshots,
    extraPages,
    primaryWorkspaceCwd,
    client,
    resolveSessionWorkspaceScope,
    isCurrentSession,
    canDeleteDescendant,
    canDeleteBulkDescendant,
    probeEnabled,
  } = options;
  const resolveListPage = useCallback(
    (session: DaemonSessionSummary) =>
      resolveWorkspaceDeleteListPage({
        session,
        scope: resolveSessionWorkspaceScope(session),
        client,
        primaryWorkspaceCwd,
      }),
    [client, primaryWorkspaceCwd, resolveSessionWorkspaceScope],
  );
  const active = Boolean(deleteCandidate || bulkDeleteSessions?.length);
  const knownSessions = useMemo(
    () =>
      active
        ? mergeKnownDeleteSessions({
            primarySessions,
            archivedSessions,
            secondaryQueries,
            secondarySnapshots,
            extraPages,
          })
        : EMPTY_SESSION_LIST,
    [
      active,
      archivedSessions,
      extraPages,
      primarySessions,
      secondaryQueries,
      secondarySnapshots,
    ],
  );
  const singleRoots = useMemo(
    () => (deleteCandidate ? [deleteCandidate] : EMPTY_SESSION_LIST),
    [deleteCandidate],
  );
  const bulkRoots = bulkDeleteSessions ?? EMPTY_SESSION_LIST;
  const single = useDeleteChildrenImpact({
    roots: singleRoots,
    knownSessions,
    primaryWorkspaceCwd,
    isCurrentSession,
    canDeleteDescendant,
    resolveListPage,
    probeEnabled,
  });
  const bulk = useDeleteChildrenImpact({
    roots: bulkRoots,
    knownSessions,
    primaryWorkspaceCwd,
    isCurrentSession,
    canDeleteDescendant: canDeleteBulkDescendant ?? canDeleteDescendant,
    resolveListPage,
    probeEnabled,
  });
  return { single, bulk };
}

export interface DeleteSessionsBatchResult {
  removed: string[];
  notFound: string[];
  errors: Array<{ sessionId: string; error: string }>;
}

export async function runCascadeSingleSessionDelete(options: {
  sessionId: string;
  scopeCwd: string | undefined;
  targetClient: Pick<DaemonClient, 'deleteSessionsData'>;
  rootClient: DaemonClient | undefined;
  hasDeleteIncludeChildren: boolean;
  hasDeleteIdleGuard: boolean;
  deletableDescendants: readonly DaemonSessionSummary[];
  batchSize: number;
  invalidateDeleted?: (sessionIds: readonly string[]) => void;
}): Promise<DeleteSessionsBatchResult> {
  const {
    sessionId,
    scopeCwd,
    targetClient,
    rootClient,
    hasDeleteIncludeChildren,
    hasDeleteIdleGuard,
    deletableDescendants,
    batchSize,
    invalidateDeleted,
  } = options;

  let merged: DeleteSessionsBatchResult;
  if (hasDeleteIncludeChildren) {
    merged = await targetClient.deleteSessionsData([sessionId], {
      includeChildren: true,
    });
  } else {
    const parentResult = await targetClient.deleteSessionsData([sessionId]);
    merged = {
      removed: [...parentResult.removed],
      notFound: [...parentResult.notFound],
      errors: [...parentResult.errors],
    };
    const parentFailed = parentResult.errors.some(
      (entry) => entry.sessionId === sessionId,
    );
    if (!parentFailed) {
      const childIds = deletableDescendants
        .map((child) => child.sessionId)
        .filter((id) => id !== sessionId);
      for (let offset = 0; offset < childIds.length; offset += batchSize) {
        const slice = childIds.slice(offset, offset + batchSize);
        const childResult = hasDeleteIdleGuard
          ? await targetClient.deleteSessionsData(slice, { requireIdle: true })
          : await targetClient.deleteSessionsData(slice);
        merged.removed.push(...childResult.removed);
        merged.notFound.push(...childResult.notFound);
        merged.errors.push(...childResult.errors);
      }
    }
  }

  const cleared = [...new Set([...merged.removed, ...merged.notFound])];
  if (cleared.length > 0) {
    invalidateDeleted?.(cleared);
    if (rootClient) markSessionCatalogDeleted(rootClient, cleared, scopeCwd);
  }
  return merged;
}

export function executeSidebarSingleDelete(options: {
  candidate: DaemonSessionSummary;
  sessionIdentity: string;
  scope:
    | { kind: 'primary'; cwd: string }
    | { kind: 'locked' | 'restricted'; cwd: string };
  primaryWorkspaceCwd: string | undefined;
  client: DaemonClient;
  deleteSession: (id: string) => Promise<unknown>;
  deleteArchivedSession: (id: string) => Promise<unknown>;
  includeChildren: boolean;
  hasDeleteIncludeChildren: boolean;
  hasDeleteIdleGuard: boolean;
  deletableDescendants: readonly DaemonSessionSummary[];
  batchSize: number;
  attachedSessionId: string | undefined;
  currentSessionId: string | undefined;
  currentWorkspaceCwd: string | undefined;
  generatedUiOwner?: {
    captureSessionDeletion: (
      cwd: string | undefined,
    ) => ((ids: readonly string[]) => void) | undefined;
  };
  removeArchivedExtraSession: (identity: string) => void;
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  onSessionsDeleted?: (
    sessionIds: string[],
    meta?: { attachedSessionId?: string },
  ) => void;
  bumpWorkspaceReload: () => void;
  refreshWorkspace: (cwd: string) => void;
  reloadArchived: () => Promise<unknown>;
  onError: (err: unknown, fallback: string) => void;
  deleteFailedLabel: string;
  childrenSkippedNotice: (count: number) => string;
  setSessionBusy: (
    sessionId: string,
    busy: boolean,
    workspaceCwd?: string,
  ) => void;
}): void {
  const {
    candidate,
    sessionIdentity,
    scope,
    primaryWorkspaceCwd,
    client,
    deleteSession,
    deleteArchivedSession,
    includeChildren,
    hasDeleteIncludeChildren,
    hasDeleteIdleGuard,
    deletableDescendants,
    batchSize,
    attachedSessionId,
    currentSessionId,
    currentWorkspaceCwd,
    generatedUiOwner,
    removeArchivedExtraSession,
    getIdentityForSession,
    onSessionsDeleted,
    bumpWorkspaceReload,
    refreshWorkspace,
    reloadArchived,
    onError,
    deleteFailedLabel,
    childrenSkippedNotice,
    setSessionBusy,
  } = options;
  const sessionId = candidate.sessionId;
  const isArchived = Boolean(candidate.isArchived);
  const scopeCwd = candidate.workspaceCwd ?? scope.cwd ?? primaryWorkspaceCwd;
  setSessionBusy(sessionId, true, candidate.workspaceCwd);

  if (!includeChildren) {
    const removeSession =
      scope.kind === 'locked' || scope.kind === 'restricted'
        ? async (id: string) => {
            const invalidateDeleted = generatedUiOwner?.captureSessionDeletion(
              scope.cwd,
            );
            const result = await client
              .workspaceByCwd(scope.cwd)
              .deleteSessionsData([id]);
            invalidateDeleted?.([...result.removed, ...result.notFound]);
            const itemError = result.errors.find(
              (entry) => entry.sessionId === id,
            );
            if (itemError) throw new Error(itemError.error);
          }
        : isArchived
          ? deleteArchivedSession
          : deleteSession;
    void removeSession(sessionId)
      .then(() => {
        markSessionCatalogDeleted(client, [sessionId], scopeCwd);
        if (isArchived) removeArchivedExtraSession(sessionIdentity);
        onSessionsDeleted?.([sessionId], { attachedSessionId });
        bumpWorkspaceReload();
      })
      .catch((err: unknown) => onError(err, deleteFailedLabel))
      .finally(() => {
        if (scope.kind !== 'primary' && scopeCwd) {
          refreshWorkspace(scopeCwd);
        }
        setSessionBusy(sessionId, false, candidate.workspaceCwd);
      });
    return;
  }

  const targetClient =
    scope.kind === 'locked' || scope.kind === 'restricted'
      ? client.workspaceByCwd(scope.cwd)
      : client;
  const invalidateDeleted = generatedUiOwner?.captureSessionDeletion(scopeCwd);
  void runCascadeSingleSessionDelete({
    sessionId,
    scopeCwd,
    targetClient,
    rootClient: client,
    hasDeleteIncludeChildren,
    hasDeleteIdleGuard,
    deletableDescendants,
    batchSize,
    invalidateDeleted,
  })
    .then((result) => {
      const clearedIds = [...new Set([...result.removed, ...result.notFound])];
      if (clearedIds.length > 0) {
        if (isArchived && clearedIds.includes(sessionId)) {
          removeArchivedExtraSession(sessionIdentity);
        }
        for (const child of deletableDescendants) {
          if (child.isArchived && clearedIds.includes(child.sessionId)) {
            removeArchivedExtraSession(getIdentityForSession(child));
          }
        }
        const effectiveAttachedId = resolveDeletedAttachedSessionId({
          attachedCandidateId: attachedSessionId,
          currentSessionId,
          currentWorkspaceCwd,
          deletedWorkspaceCwd: scopeCwd,
          removedIds: clearedIds,
        });
        onSessionsDeleted?.(
          result.removed.length > 0 ? result.removed : clearedIds,
          { attachedSessionId: effectiveAttachedId },
        );
        bumpWorkspaceReload();
        if (scope.kind === 'primary' && (isArchived || includeChildren)) {
          void Promise.resolve()
            .then(() => reloadArchived())
            .catch(() => undefined);
        }
      }
      const parentError = result.errors.find(
        (entry) => entry.sessionId === sessionId,
      );
      const childErrors = result.errors.filter(
        (entry) => entry.sessionId !== sessionId,
      );
      if (parentError) {
        onError(new Error(parentError.error), deleteFailedLabel);
      } else if (childErrors.length > 0) {
        onError(
          new Error(childrenSkippedNotice(childErrors.length)),
          deleteFailedLabel,
        );
      }
    })
    .catch((err: unknown) => onError(err, deleteFailedLabel))
    .finally(() => {
      if (scopeCwd) refreshWorkspace(scopeCwd);
      setSessionBusy(sessionId, false, candidate.workspaceCwd);
    });
}

export interface BulkDeleteGroup {
  scope: { kind: 'primary' | 'locked' | 'restricted'; cwd: string };
  entries: Array<{ identity: string; session: DaemonSessionSummary }>;
}

export async function executeSidebarBulkDeleteBatches(options: {
  groups: Iterable<BulkDeleteGroup>;
  rootClient: DaemonClient;
  includeChildren: boolean;
  hasDeleteIncludeChildren: boolean;
  batchSize: number;
  isStale: () => boolean;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
  getCurrentAttachment: () => {
    sessionId: string | undefined;
    workspaceCwd: string | undefined;
  };
  generatedUiOwner?: {
    captureSessionDeletion: (
      cwd: string | undefined,
    ) => ((ids: readonly string[]) => void) | undefined;
  };
  onSessionsDeleted?: (
    sessionIds: string[],
    meta?: { attachedSessionId?: string },
  ) => void;
  bumpWorkspaceReload: () => void;
  refreshWorkspace: (cwd: string) => void;
  reloadArchived?: () => Promise<unknown>;
  onError: (err: unknown, fallback: string) => void;
  deleteFailedLabel: string;
  childrenSkippedNotice: (count: number) => string;
  setSessionBusy: (
    sessionId: string,
    busy: boolean,
    workspaceCwd?: string,
  ) => void;
}): Promise<Set<string>> {
  const {
    groups,
    rootClient,
    includeChildren,
    hasDeleteIncludeChildren,
    batchSize,
    isStale,
    isCurrentSession,
    getCurrentAttachment,
    generatedUiOwner,
    onSessionsDeleted,
    bumpWorkspaceReload,
    refreshWorkspace,
    reloadArchived,
    onError,
    deleteFailedLabel,
    childrenSkippedNotice,
    setSessionBusy,
  } = options;
  const succeededIdentities = new Set<string>();
  const deleteOptions =
    includeChildren && hasDeleteIncludeChildren
      ? { requireIdle: true, includeChildren: true }
      : { requireIdle: true };

  for (const { scope, entries } of groups) {
    if (isStale()) break;
    const client =
      scope.kind === 'primary'
        ? rootClient
        : rootClient.workspaceByCwd(scope.cwd);
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      if (isStale()) break;
      const batch = entries.slice(offset, offset + batchSize);
      const batchIds = batch.map((entry) => entry.session.sessionId);
      const batchIdSet = new Set(batchIds);
      const attachedSessionId = batch.find((entry) =>
        isCurrentSession(entry.session),
      )?.session.sessionId;
      const currentBeforeDelete = getCurrentAttachment();
      for (const entry of batch) {
        setSessionBusy(
          entry.session.sessionId,
          true,
          entry.session.workspaceCwd,
        );
      }
      try {
        const invalidateDeleted = generatedUiOwner?.captureSessionDeletion(
          scope.cwd,
        );
        const result = await client.deleteSessionsData(batchIds, deleteOptions);
        const completedList = [
          ...new Set([...result.removed, ...result.notFound]),
        ];
        invalidateDeleted?.(completedList);
        if (completedList.length > 0) {
          markSessionCatalogDeleted(rootClient, completedList, scope.cwd);
        }
        if (result.errors.length > 0) {
          const seedError = result.errors.find((entry) =>
            batchIdSet.has(entry.sessionId),
          );
          if (!includeChildren || seedError) {
            onError(
              new Error((seedError ?? result.errors[0]!).error),
              deleteFailedLabel,
            );
          } else {
            onError(
              new Error(childrenSkippedNotice(result.errors.length)),
              deleteFailedLabel,
            );
          }
        }
        const completedIds = new Set(completedList);
        const deletedIds: string[] = [];
        for (const entry of batch) {
          const id = entry.session.sessionId;
          if (!completedIds.has(id)) continue;
          deletedIds.push(id);
          succeededIdentities.add(entry.identity);
        }
        for (const id of completedList) {
          if (!batchIdSet.has(id)) deletedIds.push(id);
        }
        if (deletedIds.length > 0) {
          const effectiveAttachedId = resolveDeletedAttachedSessionId({
            attachedCandidateId:
              attachedSessionId && completedIds.has(attachedSessionId)
                ? attachedSessionId
                : undefined,
            currentSessionId: currentBeforeDelete.sessionId,
            currentWorkspaceCwd: currentBeforeDelete.workspaceCwd,
            deletedWorkspaceCwd: scope.cwd,
            removedIds: deletedIds,
          });
          onSessionsDeleted?.(deletedIds, {
            attachedSessionId: effectiveAttachedId,
          });
          if (includeChildren && scope.kind === 'primary') {
            void Promise.resolve()
              .then(() => reloadArchived?.())
              .catch(() => undefined);
          }
        }
      } catch (err) {
        onError(err, deleteFailedLabel);
      } finally {
        bumpWorkspaceReload();
        refreshWorkspace(scope.cwd);
        for (const entry of batch) {
          setSessionBusy(
            entry.session.sessionId,
            false,
            entry.session.workspaceCwd,
          );
        }
      }
    }
  }
  return succeededIdentities;
}
