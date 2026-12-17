/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import type {
  DaemonClient,
  DaemonSessionClient,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import type { DaemonConnectionState } from './types.js';
import { isFreshEmptySessionClient } from './in-flight-dedup.js';
import { selectGoalStateFromRead } from './mappers.js';

const FRESH_EMPTY_PASSIVE_EVENT_TYPES = new Set([
  'connected',
  'heartbeat',
  'ping',
  'replay_complete',
  'session.replay_complete',
  'session_snapshot',
]);

export function isFreshEmptyPassiveEvent(eventType: string): boolean {
  return FRESH_EMPTY_PASSIVE_EVENT_TYPES.has(eventType);
}

export function shouldForwardTurnNavigationEvent(
  eventType: string,
  startedReplayingEvents: boolean,
): boolean {
  return (
    (eventType !== 'replay_complete' &&
      eventType !== 'session.replay_complete') ||
    startedReplayingEvents
  );
}

export interface FreshEmptySessionConnectCheck {
  activeSession: DaemonSessionClient;
  isSameSessionReconnect: boolean;
  resyncSnapshotPending: boolean;
  skipMetadataRefreshThisIteration: boolean;
  replayInjected: boolean;
  reconnectAttempt: number;
}

export interface FreshEmptySessionTracker {
  mark: (target: DaemonSessionClient) => void;
  markIfFresh: (target: DaemonSessionClient) => void;
  clear: (target?: DaemonSessionClient) => void;
  resolveOnConnect: (args: FreshEmptySessionConnectCheck) => boolean;
}

export function useFreshEmptySessionTracker(
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
): FreshEmptySessionTracker {
  const sessionsRef = useRef<WeakSet<DaemonSessionClient>>(new WeakSet());
  return useMemo<FreshEmptySessionTracker>(
    () => ({
      mark(target) {
        sessionsRef.current.add(target);
      },
      markIfFresh(target) {
        if (isFreshEmptySessionClient(target, true)) {
          sessionsRef.current.add(target);
        }
      },
      clear(target) {
        if (target) {
          sessionsRef.current.delete(target);
        }
        setConnection((current) => {
          if (!current.freshEmptySession) return current;
          if (target && current.sessionId !== target.sessionId) return current;
          return { ...current, freshEmptySession: undefined };
        });
      },
      resolveOnConnect({
        activeSession,
        isSameSessionReconnect,
        resyncSnapshotPending,
        skipMetadataRefreshThisIteration,
        replayInjected,
        reconnectAttempt,
      }) {
        const isFresh =
          !isSameSessionReconnect &&
          !resyncSnapshotPending &&
          !skipMetadataRefreshThisIteration &&
          !replayInjected &&
          reconnectAttempt === 0 &&
          sessionsRef.current.has(activeSession) &&
          isFreshEmptySessionClient(activeSession, true);
        if (!isFresh) {
          sessionsRef.current.delete(activeSession);
        }
        return isFresh;
      },
    }),
    [setConnection],
  );
}

const EMPTY_FRESH_GOAL_STATE: NonNullable<DaemonConnectionState['goalState']> =
  {
    v: 2,
    goal: null,
    activity: 'idle',
  };

export function resolveFreshConnectedGoalState(
  isFreshEmptySession: boolean,
  current: Pick<DaemonConnectionState, 'sessionId' | 'goalState'>,
  sessionId: string,
): DaemonConnectionState['goalState'] {
  if (isFreshEmptySession) return EMPTY_FRESH_GOAL_STATE;
  return current.sessionId === sessionId ? current.goalState : undefined;
}

/**
 * Evaluates whether a freshly created session qualifies as fresh-empty,
 * synchronously marks it before any React state updater runs, and returns the
 * connection patch fields to spread into `setConnection`.
 */
export function resolveCreatedSessionFreshPatch(
  nextSession: DaemonSessionClient,
  markFreshEmptySession?: (session: DaemonSessionClient) => void,
): Pick<DaemonConnectionState, 'goalState' | 'freshEmptySession'> {
  const freshEmpty = isFreshEmptySessionClient(nextSession, true);
  if (freshEmpty) {
    markFreshEmptySession?.(nextSession);
  }
  return freshEmpty
    ? { goalState: EMPTY_FRESH_GOAL_STATE, freshEmptySession: true }
    : { goalState: undefined, freshEmptySession: undefined };
}

export interface ResolveInitialWorkspaceMetadataArgs {
  isFreshEmptySession: boolean;
  activeWorkspaceScoped: boolean;
  prefetchGitBranch: boolean;
  skipMetadataRefreshThisIteration: boolean;
  canReuseSessionMetadata: boolean;
  activeSession: DaemonSessionClient;
  activeProductSessionContext: NonNullable<
    DaemonConnectionState['sessionContext']
  >;
  atLoad: Pick<
    DaemonConnectionState,
    'workspaceCwd' | 'providers' | 'gitBranch'
  >;
  client: DaemonClient;
}

export function resolveInitialWorkspaceMetadataPromises({
  isFreshEmptySession,
  activeWorkspaceScoped,
  prefetchGitBranch,
  skipMetadataRefreshThisIteration,
  canReuseSessionMetadata,
  activeSession,
  activeProductSessionContext,
  atLoad,
  client,
}: ResolveInitialWorkspaceMetadataArgs): {
  providersPromise: Promise<DaemonWorkspaceProvidersStatus | undefined>;
  gitPromise: Promise<
    DaemonWorkspaceGitStatus | { branch?: string | null } | undefined
  >;
} {
  const sameWorkspace =
    activeWorkspaceScoped &&
    activeProductSessionContext.kind === 'workspace' &&
    atLoad.workspaceCwd === activeProductSessionContext.cwd;
  const canReuseWorkspaceProviders =
    isFreshEmptySession && sameWorkspace && atLoad.providers !== undefined;
  const canReuseWorkspaceGitBranch =
    isFreshEmptySession &&
    sameWorkspace &&
    prefetchGitBranch &&
    !activeSession.session.worktree &&
    !activeSession.session.branch &&
    atLoad.gitBranch !== undefined;

  const providersPromise =
    canReuseSessionMetadata || !activeWorkspaceScoped
      ? Promise.resolve(undefined)
      : canReuseWorkspaceProviders
        ? Promise.resolve(atLoad.providers)
        : client.workspaceProviders();

  const gitPromise =
    skipMetadataRefreshThisIteration || canReuseWorkspaceGitBranch
      ? Promise.resolve({ branch: atLoad.gitBranch })
      : activeWorkspaceScoped && prefetchGitBranch
        ? activeSession.workspaceCwd
          ? client.workspaceByCwd(activeSession.workspaceCwd).workspaceGit()
          : client.workspaceGit()
        : Promise.resolve(undefined);

  return { providersPromise, gitPromise };
}

export function hydrateInitialSessionGoalState({
  isFreshEmptySession,
  activeSession,
  goalStateAtLoadStart,
  isConfigOwner,
  setConnection,
}: {
  isFreshEmptySession: boolean;
  activeSession: DaemonSessionClient;
  goalStateAtLoadStart: DaemonConnectionState['goalState'];
  isConfigOwner: () => boolean;
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>;
}): void {
  if (isFreshEmptySession) return;
  void activeSession
    .goal()
    .then(
      (response) => response.snapshot,
      () => undefined,
    )
    .then((goalState) => {
      if (!isConfigOwner()) return;
      setConnection((current) => {
        if (current.sessionId !== activeSession.sessionId) {
          return current;
        }
        if (!goalState && goalStateAtLoadStart !== undefined) {
          return current;
        }
        return {
          ...current,
          goalState: goalState
            ? selectGoalStateFromRead(
                current.goalState,
                goalState,
                goalStateAtLoadStart?.goal?.goalId,
              )
            : (current.goalState ?? EMPTY_FRESH_GOAL_STATE),
        };
      });
    });
}
