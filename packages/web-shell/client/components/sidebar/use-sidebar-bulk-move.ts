/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  DaemonSessionMoveResult,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { isAbortError } from '../../utils/errorDetail';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import {
  getBulkMoveTargets,
  planSessionMoves,
  type SessionMoveTarget,
} from '../../utils/session-move-targets';
import { requestToast } from '../ToastHost';
import {
  captureNavigationApproval,
  hasUnsavedNavigationGuard,
  isNavigationApprovalCurrent,
  runNavigationWithGuardAsync,
  type NavigationApproval,
} from '../../unsaved-navigation-guard';

export interface SidebarBulkMoveCandidate {
  readonly sessions: readonly DaemonSessionSummary[];
  readonly skippedCount: number;
  readonly targets: readonly SessionMoveTarget[];
}

export interface SidebarMoveFollowState {
  readonly client: {
    moveSession: (
      sessionId: string,
      options: { targetCwd: string; workspaceCwd?: string },
    ) => Promise<DaemonSessionMoveResult>;
  };
  readonly navigation?: {
    readonly revision?: number;
    readonly historyRevision?: number;
    trackSessionMove: (
      sessionId: string,
      sourceWorkspaceId?: string,
    ) => (targetWorkspaceId?: string) => void;
    holdSessionForMove: (
      sessionId: string,
    ) => ((follow: boolean) => boolean) | undefined;
  };
  readonly currentSessionId: string | undefined;
  readonly currentSessionIdentity: string | null;
  readonly lockedWorkspaceCwd?: string;
  readonly handleLoadSession: (
    sessionId: string,
    workspaceCwd?: string,
    extra?: undefined,
    historyMode?: 'replace',
    approvedNavigation?: boolean,
  ) => void;
}

export interface UseSidebarBulkMoveOptions {
  readonly features?: readonly string[];
  readonly workspaces: readonly DaemonWorkspaceCapability[];
  readonly lockedWorkspaceCwd?: string;
  readonly primaryWorkspaceCwd?: string;
  readonly getKnownSessions?: () => readonly DaemonSessionSummary[];
  readonly sessionMoveEnabled: boolean;
  readonly moveActionAllowed: boolean;
  readonly selectionMode: boolean;
  readonly selectedSessions: ReadonlyMap<string, DaemonSessionSummary>;
  readonly selectedSessionsRef: RefObject<
    ReadonlyMap<string, DaemonSessionSummary>
  >;
  readonly setSelectedSessions: Dispatch<
    SetStateAction<Map<string, DaemonSessionSummary>>
  >;
  readonly busySessionIds: ReadonlySet<string>;
  readonly bulkWorking: boolean;
  readonly setBulkWorking: (working: boolean) => void;
  readonly selectionGeneration: MutableRefObject<number>;
  readonly sidebarMountedRef: RefObject<boolean>;
  readonly sidebarRef: RefObject<HTMLElement | null>;
  readonly moveFollowStateRef: RefObject<SidebarMoveFollowState>;
  readonly getIdentityForSession: (session: DaemonSessionSummary) => string;
  readonly getSessionWorkspaceCwd: (
    session: DaemonSessionSummary,
  ) => string | undefined;
  readonly getSessionIdentity: (
    sessionId: string,
    workspaceCwd: string | undefined,
  ) => string;
  readonly getDaemonBaseUrl: () => string;
  readonly getMoveTargets: (
    session: DaemonSessionSummary,
  ) => readonly SessionMoveTarget[];
  readonly bumpWorkspaceReload: () => void;
  readonly refreshWorkspace: (cwd: string) => void;
  readonly exitSelection: () => void;
  readonly t: (key: string, vars?: Record<string, string | number>) => string;
}

async function followMovedSession(
  starting: SidebarMoveFollowState,
  stateRef: RefObject<SidebarMoveFollowState>,
  stillActive: () => boolean,
  workspaceCwd: string,
  releaseSource: ((follow: boolean) => boolean) | undefined,
  approval: NavigationApproval | undefined,
) {
  const { currentSessionId, currentSessionIdentity, navigation } = starting;
  const canFollow = () => {
    const current = stateRef.current;
    return (
      stillActive() &&
      !current.lockedWorkspaceCwd &&
      (!navigation || current.navigation?.revision === navigation.revision) &&
      current.navigation?.historyRevision === navigation?.historyRevision &&
      (current.currentSessionIdentity === currentSessionIdentity ||
        !current.currentSessionId)
    );
  };
  if (!currentSessionId || !canFollow()) return;

  // A declined follow must leave the deferred close for the caller's finally.
  const follow = () => {
    if (!canFollow() || (releaseSource && !releaseSource(true))) return;
    stateRef.current.handleLoadSession(
      currentSessionId,
      workspaceCwd,
      undefined,
      releaseSource ? 'replace' : undefined,
      true,
    );
  };
  if (approval && isNavigationApprovalCurrent(approval)) return follow();
  try {
    await runNavigationWithGuardAsync(follow);
  } catch (error) {
    if (!isAbortError(error)) throw error;
  }
}

export async function executeSidebarSingleMove(params: {
  session: DaemonSessionSummary;
  targetCwd: string;
  workspaces: readonly DaemonWorkspaceCapability[];
  moveFollowStateRef: RefObject<SidebarMoveFollowState>;
  sidebarMountedRef: RefObject<boolean>;
  sidebarRef: RefObject<HTMLElement | null>;
  getSessionWorkspaceCwd: (session: DaemonSessionSummary) => string | undefined;
  getSessionIdentity: (
    sessionId: string,
    workspaceCwd: string | undefined,
  ) => string;
  getDaemonBaseUrl: () => string;
  setMoveSubmitting: (submitting: boolean) => void;
  setMoveError: (error: string | undefined) => void;
  setMoveCandidate: (session: DaemonSessionSummary | null) => void;
  bumpWorkspaceReload: () => void;
  refreshWorkspace: (cwd: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): Promise<void> {
  const {
    session,
    targetCwd,
    workspaces,
    moveFollowStateRef,
    sidebarMountedRef,
    sidebarRef,
    getSessionWorkspaceCwd,
    getSessionIdentity,
    getDaemonBaseUrl,
    setMoveSubmitting,
    setMoveError,
    setMoveCandidate,
    bumpWorkspaceReload,
    refreshWorkspace,
    t,
  } = params;
  const sessionId = session.sessionId;
  const sourceCwd = getSessionWorkspaceCwd(session);
  const starting = moveFollowStateRef.current;
  const {
    client,
    navigation,
    currentSessionId: startingId,
    currentSessionIdentity: startingIdentity,
  } = starting;
  const daemon = getDaemonBaseUrl();
  const stillActive = () =>
    sidebarMountedRef.current &&
    moveFollowStateRef.current.client === client &&
    getDaemonBaseUrl() === daemon;
  // The daemon can close an open descendant before reporting which IDs moved.
  const openInSource =
    startingId &&
    startingIdentity === getSessionIdentity(startingId, sourceCwd);
  const releaseSource = openInSource
    ? navigation?.holdSessionForMove(startingId)
    : undefined;
  setMoveSubmitting(true);
  setMoveError(undefined);
  let approval: NavigationApproval | undefined;
  try {
    const move = () =>
      client.moveSession(sessionId, {
        targetCwd,
        ...(sourceCwd ? { workspaceCwd: sourceCwd } : {}),
      });
    const result =
      openInSource && hasUnsavedNavigationGuard()
        ? await runNavigationWithGuardAsync(async () => {
            approval = captureNavigationApproval();
            return move();
          })
        : await move();
    setMoveCandidate(null);
    const current = moveFollowStateRef.current;
    if (current.client !== client || getDaemonBaseUrl() !== daemon) return;
    if (result.preservedWorktreePath) {
      const root = sidebarRef.current?.closest('[data-web-shell-root]');
      requestToast(
        'warning',
        t(
          result.worktreeOutcome === 'migrated'
            ? 'sidebar.moveToWorkspaceMigratedPreservedWorktree'
            : 'sidebar.moveToWorkspacePreservedWorktree',
          { path: result.preservedWorktreePath },
        ),
        root,
      );
    }
    const movedIds = result.movedSessionIds ?? [sessionId];
    const source = workspaces.find((entry) => entry.cwd === sourceCwd);
    const target = workspaces.find(
      (entry) => entry.cwd === result.workspaceCwd,
    );
    if (navigation && source && target) {
      const from = source.primary ? undefined : source.id;
      const to = target.primary ? undefined : target.id;
      for (const id of movedIds) {
        navigation.trackSessionMove(id, from)(to);
      }
    }
    if (openInSource && movedIds.includes(startingId)) {
      await followMovedSession(
        starting,
        moveFollowStateRef,
        stillActive,
        result.workspaceCwd,
        releaseSource,
        approval,
      );
    }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      setMoveCandidate(session);
      return;
    }
    setMoveCandidate(session);
    const body = (err as { body?: { code?: unknown } } | null)?.body;
    setMoveError(
      body?.code === 'session_busy'
        ? t('sidebar.moveRunningDisabled')
        : err instanceof Error && err.message
          ? err.message
          : t('sidebar.moveToWorkspaceFailed'),
    );
  } finally {
    releaseSource?.(false);
    setMoveSubmitting(false);
    bumpWorkspaceReload();
    for (const cwd of [sourceCwd, targetCwd]) {
      if (cwd) refreshWorkspace(cwd);
    }
  }
}

export function useSidebarBulkMove(options: UseSidebarBulkMoveOptions) {
  const {
    features,
    workspaces,
    lockedWorkspaceCwd,
    primaryWorkspaceCwd,
    getKnownSessions,
    sessionMoveEnabled,
    moveActionAllowed,
    selectionMode,
    selectedSessions,
    selectedSessionsRef,
    setSelectedSessions,
    busySessionIds,
    bulkWorking,
    setBulkWorking,
    selectionGeneration,
    sidebarMountedRef,
    sidebarRef,
    moveFollowStateRef,
    getIdentityForSession,
    getSessionWorkspaceCwd,
    getSessionIdentity,
    getDaemonBaseUrl,
    getMoveTargets,
    bumpWorkspaceReload,
    refreshWorkspace,
    exitSelection,
    t,
  } = options;

  const [candidate, setCandidate] = useState<SidebarBulkMoveCandidate | null>(
    null,
  );
  const [error, setError] = useState<string | undefined>();

  const reset = useCallback(() => {
    setCandidate(null);
    setError(undefined);
  }, []);

  useEffect(() => {
    if (!selectionMode) reset();
  }, [reset, selectionMode]);

  const selection = useMemo(() => {
    if (lockedWorkspaceCwd || !sessionMoveEnabled || !moveActionAllowed) {
      return {
        movableSessions: [] as DaemonSessionSummary[],
        targets: [] as SessionMoveTarget[],
      };
    }
    const eligible = [...selectedSessions.values()].filter(
      (session) =>
        !busySessionIds.has(getIdentityForSession(session)) &&
        !hasLiveWork(session) &&
        getMoveTargets(session).length > 0,
    );
    return getBulkMoveTargets(eligible, {
      features,
      workspaces,
      lockedWorkspaceCwd,
      fallbackWorkspaceCwd: primaryWorkspaceCwd,
    });
  }, [
    busySessionIds,
    features,
    getIdentityForSession,
    getMoveTargets,
    lockedWorkspaceCwd,
    moveActionAllowed,
    primaryWorkspaceCwd,
    selectedSessions,
    sessionMoveEnabled,
    workspaces,
  ]);

  const requestBulkMove = useCallback(() => {
    if (
      bulkWorking ||
      selection.movableSessions.length === 0 ||
      selection.targets.length === 0
    ) {
      return;
    }
    const snapshot = selection.movableSessions.map((session) =>
      Object.freeze({ ...session }),
    );
    setError(undefined);
    setCandidate({
      sessions: snapshot,
      skippedCount: Math.max(0, selectedSessions.size - snapshot.length),
      targets: selection.targets,
    });
  }, [bulkWorking, selectedSessions.size, selection]);

  const confirmBulkMove = useCallback(
    async (targetCwd: string) => {
      if (!candidate || bulkWorking) return;
      const generation = selectionGeneration.current;
      const snapshot = candidate;
      setBulkWorking(true);
      setError(undefined);
      const starting = moveFollowStateRef.current;
      const {
        client,
        navigation,
        currentSessionId: startingId,
        currentSessionIdentity: startingIdentity,
      } = starting;
      const daemon = getDaemonBaseUrl();
      const stillActive = () =>
        sidebarMountedRef.current &&
        moveFollowStateRef.current.client === client &&
        getDaemonBaseUrl() === daemon;
      const affectedCwds = new Set<string>([targetCwd]);
      const movedIdentities = new Set<string>();
      const movedSessionIdsBySourceCwd = new Map<string, Set<string>>();
      const preservedWorktrees: Array<{ path: string; outcome?: string }> = [];
      let movedCount = 0;
      const failed = new Set<DaemonSessionSummary>();
      let firstError: string | undefined;
      let cancelled = false;
      const recordMovedGroup = (
        sourceCwd: string | undefined,
        movedIds: readonly string[],
      ) => {
        if (!sourceCwd) return;
        let existing = movedSessionIdsBySourceCwd.get(sourceCwd);
        if (!existing) {
          existing = new Set<string>();
          movedSessionIdsBySourceCwd.set(sourceCwd, existing);
        }
        for (const id of movedIds) existing.add(id);
        for (const selected of snapshot.sessions) {
          if (getSessionWorkspaceCwd(selected) !== sourceCwd) continue;
          if (!movedIds.includes(selected.sessionId)) continue;
          const selectedIdentity = getIdentityForSession(selected);
          if (movedIdentities.has(selectedIdentity)) continue;
          movedIdentities.add(selectedIdentity);
          movedCount += 1;
        }
      };

      try {
        for (const { session, parent } of planSessionMoves(
          snapshot.sessions,
          primaryWorkspaceCwd,
          getKnownSessions?.(),
        )) {
          if (generation !== selectionGeneration.current || !stillActive())
            break;
          const identity = getIdentityForSession(session);
          const sourceCwd = getSessionWorkspaceCwd(session);
          if (sourceCwd === targetCwd) {
            movedIdentities.add(identity);
            continue;
          }
          if (
            sourceCwd &&
            movedSessionIdsBySourceCwd.get(sourceCwd)?.has(session.sessionId)
          ) {
            movedIdentities.add(identity);
            continue;
          }
          if (parent && failed.has(parent)) {
            failed.add(session);
            continue;
          }
          const openInSource =
            startingId &&
            startingIdentity === getSessionIdentity(startingId, sourceCwd);
          const releaseSource = openInSource
            ? navigation?.holdSessionForMove(startingId)
            : undefined;
          let approval: NavigationApproval | undefined;
          try {
            const move = () =>
              client.moveSession(session.sessionId, {
                targetCwd,
                ...(sourceCwd ? { workspaceCwd: sourceCwd } : {}),
              });
            const result =
              openInSource && hasUnsavedNavigationGuard()
                ? await runNavigationWithGuardAsync(async () => {
                    approval = captureNavigationApproval();
                    return move();
                  })
                : await move();
            const movedIds = result.movedSessionIds ?? [session.sessionId];
            recordMovedGroup(sourceCwd, movedIds);
            if (sourceCwd) affectedCwds.add(sourceCwd);
            if (result.preservedWorktreePath) {
              preservedWorktrees.push({
                path: result.preservedWorktreePath,
                outcome: result.worktreeOutcome,
              });
            }
            if (!stillActive()) break;
            const source = workspaces.find((entry) => entry.cwd === sourceCwd);
            const targetEntry = workspaces.find(
              (entry) => entry.cwd === result.workspaceCwd,
            );
            if (navigation && source && targetEntry) {
              const from = source.primary ? undefined : source.id;
              const to = targetEntry.primary ? undefined : targetEntry.id;
              for (const id of movedIds) {
                navigation.trackSessionMove(id, from)(to);
              }
            }
            if (openInSource && movedIds.includes(startingId)) {
              await followMovedSession(
                starting,
                moveFollowStateRef,
                stillActive,
                result.workspaceCwd,
                releaseSource,
                approval,
              );
            }
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') {
              cancelled = true;
              break;
            }
            failed.add(session);
            if (!firstError) {
              const body = (err as { body?: { code?: unknown } } | null)?.body;
              firstError =
                body?.code === 'session_busy'
                  ? t('sidebar.moveRunningDisabled')
                  : err instanceof Error && err.message
                    ? err.message
                    : t('sidebar.moveToWorkspaceFailed');
            }
          } finally {
            releaseSource?.(false);
          }
        }
      } finally {
        setBulkWorking(false);
        if (stillActive()) {
          bumpWorkspaceReload();
          for (const cwd of affectedCwds) {
            refreshWorkspace(cwd);
          }
        } else {
          reset();
        }
      }

      if (generation !== selectionGeneration.current || !stillActive()) return;
      if (preservedWorktrees.length > 0) {
        const root = sidebarRef.current?.closest('[data-web-shell-root]');
        const first = preservedWorktrees[0]!;
        requestToast(
          'warning',
          t(
            first.outcome === 'migrated'
              ? 'sidebar.moveToWorkspaceMigratedPreservedWorktree'
              : 'sidebar.moveToWorkspacePreservedWorktree',
            { path: first.path },
          ),
          root,
        );
      }
      if (cancelled) {
        setSelectedSessions((previous) => {
          const next = new Map(previous);
          for (const identity of movedIdentities) next.delete(identity);
          return next;
        });
        const remainingSessions = snapshot.sessions.filter(
          (session) => !movedIdentities.has(getIdentityForSession(session)),
        );
        setCandidate(
          remainingSessions.length > 0
            ? { ...snapshot, sessions: remainingSessions }
            : null,
        );
        return;
      }
      if (failed.size > 0) {
        setSelectedSessions((previous) => {
          const next = new Map(previous);
          for (const identity of movedIdentities) next.delete(identity);
          return next;
        });
        const remainingSessions = snapshot.sessions.filter(
          (session) => !movedIdentities.has(getIdentityForSession(session)),
        );
        const message =
          movedCount > 0
            ? `${t('sidebar.moveToWorkspaceBulkPartialFailed', {
                moved: movedCount,
                failed: failed.size,
              })}${firstError ? ` ${firstError}` : ''}`
            : (firstError ?? t('sidebar.moveToWorkspaceFailed'));
        setError(message);
        setCandidate(
          remainingSessions.length > 0
            ? { ...snapshot, sessions: remainingSessions }
            : null,
        );
        return;
      }
      reset();
      setSelectedSessions((previous) => {
        const next = new Map(previous);
        for (const identity of movedIdentities) next.delete(identity);
        return next;
      });
      if ((selectedSessionsRef.current?.size ?? 0) <= movedIdentities.size) {
        exitSelection();
      }
    },
    [
      bulkWorking,
      bumpWorkspaceReload,
      candidate,
      exitSelection,
      getDaemonBaseUrl,
      getIdentityForSession,
      getKnownSessions,
      getSessionIdentity,
      getSessionWorkspaceCwd,
      moveFollowStateRef,
      primaryWorkspaceCwd,
      refreshWorkspace,
      reset,
      selectedSessionsRef,
      selectionGeneration,
      setBulkWorking,
      setSelectedSessions,
      sidebarMountedRef,
      sidebarRef,
      t,
      workspaces,
    ],
  );

  return {
    candidate,
    error,
    selection,
    requestBulkMove,
    confirmBulkMove,
    reset,
  };
}
