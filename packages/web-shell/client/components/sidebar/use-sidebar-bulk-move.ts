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
import { hasLiveWork } from '../../session-catalog/session-live-work';
import {
  getBulkMoveTargets,
  type SessionMoveTarget,
} from '../../utils/session-move-targets';
import { requestToast } from '../ToastHost';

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
    readonly historyRevision?: number;
    trackSessionMove: (
      sessionId: string,
      sourceWorkspaceId?: string,
    ) => (targetWorkspaceId?: string) => void;
    holdSessionForMove: (
      sessionId: string,
    ) => ((commit: boolean) => boolean) | undefined;
  };
  readonly currentSessionIdentity: string | null;
  readonly lockedWorkspaceCwd?: string;
  readonly handleLoadSession: (
    sessionId: string,
    workspaceCwd?: string,
    extra?: undefined,
    historyMode?: 'replace',
  ) => void;
}

export interface UseSidebarBulkMoveOptions {
  readonly features?: readonly string[];
  readonly workspaces: readonly DaemonWorkspaceCapability[];
  readonly lockedWorkspaceCwd?: string;
  readonly primaryWorkspaceCwd?: string;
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
  readonly getMoveTargets: (
    session: DaemonSessionSummary,
  ) => readonly SessionMoveTarget[];
  readonly bumpWorkspaceReload: () => void;
  readonly refreshWorkspace: (cwd: string) => void;
  readonly exitSelection: () => void;
  readonly t: (key: string, vars?: Record<string, string | number>) => string;
}

export async function executeSidebarSingleMove(params: {
  session: DaemonSessionSummary;
  targetCwd: string;
  workspaces: readonly DaemonWorkspaceCapability[];
  moveFollowStateRef: RefObject<SidebarMoveFollowState>;
  sidebarMountedRef: RefObject<boolean>;
  sidebarRef: RefObject<HTMLElement | null>;
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  getSessionWorkspaceCwd: (session: DaemonSessionSummary) => string | undefined;
  setMoveSubmitting: (submitting: boolean) => void;
  setMoveError: (error: string | undefined) => void;
  clearMoveCandidate: () => void;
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
    getIdentityForSession,
    getSessionWorkspaceCwd,
    setMoveSubmitting,
    setMoveError,
    clearMoveCandidate,
    bumpWorkspaceReload,
    refreshWorkspace,
    t,
  } = params;
  const sessionId = session.sessionId;
  const sourceCwd = getSessionWorkspaceCwd(session);
  const {
    client,
    navigation,
    currentSessionIdentity: startingIdentity,
  } = moveFollowStateRef.current;
  const sourceIdentity = getIdentityForSession(session);
  const wasCurrent = startingIdentity === sourceIdentity;
  const source = workspaces.find((entry) => entry.cwd === sourceCwd);
  const recordMove = source
    ? navigation?.trackSessionMove(
        sessionId,
        source.primary ? undefined : source.id,
      )
    : undefined;
  const releaseSource = wasCurrent
    ? navigation?.holdSessionForMove(sessionId)
    : undefined;
  setMoveSubmitting(true);
  setMoveError(undefined);
  try {
    const result = await client.moveSession(sessionId, {
      targetCwd,
      ...(sourceCwd ? { workspaceCwd: sourceCwd } : {}),
    });
    clearMoveCandidate();
    if (result.preservedWorktreePath) {
      const root = sidebarRef.current?.closest('[data-web-shell-root]');
      requestToast(
        'warning',
        t('sidebar.moveToWorkspacePreservedWorktree', {
          path: result.preservedWorktreePath,
        }),
        root,
      );
    }
    const current = moveFollowStateRef.current;
    if (recordMove && current.client === client) {
      const target = workspaces.find(
        (entry) => entry.cwd === result.workspaceCwd,
      );
      if (target) recordMove(target.primary ? undefined : target.id);
    }
    if (
      wasCurrent &&
      sidebarMountedRef.current &&
      !current.lockedWorkspaceCwd &&
      current.client === client &&
      current.navigation?.historyRevision === navigation?.historyRevision &&
      (current.currentSessionIdentity === sourceIdentity ||
        current.currentSessionIdentity === null) &&
      (releaseSource === undefined || releaseSource(true))
    ) {
      current.handleLoadSession(
        sessionId,
        result.workspaceCwd,
        undefined,
        releaseSource ? 'replace' : undefined,
      );
    }
  } catch (err) {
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
      const {
        client,
        navigation,
        currentSessionIdentity: startingIdentity,
      } = moveFollowStateRef.current;
      const affectedCwds = new Set<string>([targetCwd]);
      const movedIdentities = new Set<string>();
      const preservedPaths: string[] = [];
      let movedCount = 0;
      let failedCount = 0;
      let firstError: string | undefined;

      try {
        for (const session of snapshot.sessions) {
          if (generation !== selectionGeneration.current) break;
          const identity = getIdentityForSession(session);
          const sourceCwd = getSessionWorkspaceCwd(session);
          if (sourceCwd === targetCwd) {
            movedIdentities.add(identity);
            continue;
          }
          const wasCurrent = startingIdentity === identity;
          const source = workspaces.find((entry) => entry.cwd === sourceCwd);
          const recordMove = source
            ? navigation?.trackSessionMove(
                session.sessionId,
                source.primary ? undefined : source.id,
              )
            : undefined;
          const releaseSource = wasCurrent
            ? navigation?.holdSessionForMove(session.sessionId)
            : undefined;
          try {
            const result = await client.moveSession(session.sessionId, {
              targetCwd,
              ...(sourceCwd ? { workspaceCwd: sourceCwd } : {}),
            });
            movedCount += 1;
            movedIdentities.add(identity);
            if (sourceCwd) affectedCwds.add(sourceCwd);
            if (result.preservedWorktreePath) {
              preservedPaths.push(result.preservedWorktreePath);
            }
            const current = moveFollowStateRef.current;
            if (recordMove && current.client === client) {
              const targetEntry = workspaces.find(
                (entry) => entry.cwd === result.workspaceCwd,
              );
              if (targetEntry) {
                recordMove(targetEntry.primary ? undefined : targetEntry.id);
              }
            }
            if (
              wasCurrent &&
              sidebarMountedRef.current &&
              !current.lockedWorkspaceCwd &&
              current.client === client &&
              current.navigation?.historyRevision ===
                navigation?.historyRevision &&
              (current.currentSessionIdentity === identity ||
                current.currentSessionIdentity === null) &&
              (releaseSource === undefined || releaseSource(true))
            ) {
              current.handleLoadSession(
                session.sessionId,
                result.workspaceCwd,
                undefined,
                releaseSource ? 'replace' : undefined,
              );
            }
          } catch (err) {
            failedCount += 1;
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
        bumpWorkspaceReload();
        for (const cwd of affectedCwds) {
          refreshWorkspace(cwd);
        }
      }

      if (generation !== selectionGeneration.current) return;
      if (preservedPaths.length > 0) {
        const root = sidebarRef.current?.closest('[data-web-shell-root]');
        requestToast(
          'warning',
          t('sidebar.moveToWorkspacePreservedWorktree', {
            path: preservedPaths[0]!,
          }),
          root,
        );
      }
      if (failedCount > 0) {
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
                failed: failedCount,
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
      getIdentityForSession,
      getSessionWorkspaceCwd,
      moveFollowStateRef,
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
