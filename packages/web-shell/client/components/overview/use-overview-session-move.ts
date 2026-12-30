/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { RowSelectionState } from '@tanstack/react-table';
import type {
  DaemonSessionClient,
  DaemonSessionMoveResult,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { DaemonProductSessionContext } from '@qwen-code/web-shell/daemon-react-sdk';
import { getDaemonBaseUrl } from '../../config/daemon';
import {
  getBulkMoveTargets,
  getMoveTargetsForSession,
  planSessionMoves,
  type SessionMoveTarget,
} from '../../utils/session-move-targets';
import { requestToast } from '../ToastHost';
import {
  getSessionIdentity,
  openSessionContext,
  type SessionCard,
} from './overview-model';

export interface OverviewMoveTargetState {
  readonly cards: SessionCard[];
  readonly skippedCount: number;
  readonly targets: SessionMoveTarget[];
}

export interface UseOverviewSessionMoveOptions {
  readonly client?: object;
  readonly mountedRef?: RefObject<boolean>;
  readonly sessionMoveEnabled: boolean;
  readonly features?: readonly string[];
  readonly registeredWorkspaces?: readonly DaemonWorkspaceCapability[];
  readonly lockedWorkspaceCwd?: string;
  readonly primaryCwd?: string;
  readonly batchBusy: boolean;
  readonly sessionByIdentity: ReadonlyMap<string, DaemonSessionSummary>;
  readonly cardHasLiveWork: (card: SessionCard) => boolean;
  readonly currentSessionId?: string;
  readonly currentSessionIdentity?: string | null;
  readonly moveSession?: (
    sessionId: string,
    options: { targetCwd: string; workspaceCwd?: string },
  ) => Promise<DaemonSessionMoveResult>;
  readonly refreshWorkspace: (cwd: string) => void;
  readonly reloadData: () => Promise<unknown>;
  readonly setRowSelection: Dispatch<SetStateAction<RowSelectionState>>;
  readonly setActionError: (error: string | null) => void;
  readonly navigation?: {
    readonly revision?: number;
    readonly historyRevision?: number;
    holdSessionForMove?: (
      sessionId: string,
    ) => ((follow: boolean) => boolean) | undefined;
    trackSessionMove: (
      sessionId: string,
      sourceWorkspaceId?: string,
    ) => (targetWorkspaceId?: string) => void;
  };
  readonly onOpenSession: (
    sessionId: string,
    workspaceCwd?: string,
    sessionContext?: DaemonProductSessionContext,
    restoredSession?: DaemonSessionClient,
    options?: { historyMode?: 'replace' },
  ) => void;
  readonly panelRef: RefObject<HTMLElement | null>;
  readonly moveRestoreFocusRef?: { current: HTMLElement | null };
  readonly t: (key: string, vars?: Record<string, string | number>) => string;
}

export function useOverviewSessionMove(options: UseOverviewSessionMoveOptions) {
  const {
    primaryCwd,
    batchBusy,
    moveSession,
    refreshWorkspace,
    reloadData,
    setRowSelection,
    setActionError,
    navigation,
    registeredWorkspaces,
    onOpenSession,
    panelRef,
    t,
  } = options;

  const [moveTarget, setMoveTarget] = useState<OverviewMoveTargetState | null>(
    null,
  );
  const [moveSubmitting, setMoveSubmitting] = useState(false);
  const [moveError, setMoveError] = useState<string | undefined>();
  const latestRef = useRef(options);
  latestRef.current = options;
  const moveStateRef = useRef({ moveSubmitting, batchBusy: options.batchBusy });
  moveStateRef.current = { moveSubmitting, batchBusy: options.batchBusy };
  const inFlightRef = useRef(false);
  const pendingFollowRef = useRef<{
    sessionId: string;
    identity: string;
    cwd: string;
    navigationRevision?: number;
    historyRevision?: number;
    replaceHistory: boolean;
    client?: object;
    moveSession?: UseOverviewSessionMoveOptions['moveSession'];
  } | null>(null);

  const isMoveCardRunning = useCallback((card: SessionCard) => {
    const latest = latestRef.current;
    return (
      latest.cardHasLiveWork(card) ||
      (card.status !== 'idle' && card.status !== 'error')
    );
  }, []);

  const toMovableSession = useCallback((card: SessionCard) => {
    const latest = latestRef.current;
    const session = latest.sessionByIdentity.get(getSessionIdentity(card));
    return {
      sessionId: card.sessionId,
      workspaceCwd: card.workspaceCwd || latest.primaryCwd,
      isArchived: session?.isArchived,
      worktree: session?.worktree ?? card.worktree,
      sourceType:
        session?.sourceType ??
        (openSessionContext(card) ? 'standalone' : undefined),
    };
  }, []);

  const getMoveTargetsForCard = useCallback(
    (card: SessionCard) => {
      const latest = latestRef.current;
      if (!latest.sessionMoveEnabled || latest.lockedWorkspaceCwd) return [];
      return getMoveTargetsForSession(toMovableSession(card), {
        features: latest.features,
        workspaces: latest.registeredWorkspaces,
        lockedWorkspaceCwd: latest.lockedWorkspaceCwd,
        fallbackWorkspaceCwd: latest.primaryCwd,
      });
    },
    [toMovableSession],
  );

  const canMoveCard = useCallback(
    (card: SessionCard) => getMoveTargetsForCard(card).length > 0,
    [getMoveTargetsForCard],
  );

  const requestMoveCards = useCallback(
    (cardsToMove: SessionCard[]) => {
      const latest = latestRef.current;
      if (
        moveStateRef.current.moveSubmitting ||
        latest.batchBusy ||
        !latest.sessionMoveEnabled ||
        !latest.moveSession ||
        latest.lockedWorkspaceCwd
      ) {
        return;
      }
      const eligible = cardsToMove.filter(
        (card) => !isMoveCardRunning(card) && canMoveCard(card),
      );
      if (eligible.length === 0) return;
      const bulkTargets = getBulkMoveTargets(eligible.map(toMovableSession), {
        features: latest.features,
        workspaces: latest.registeredWorkspaces,
        lockedWorkspaceCwd: latest.lockedWorkspaceCwd,
        fallbackWorkspaceCwd: latest.primaryCwd,
      });
      if (bulkTargets.targets.length === 0) return;
      setMoveError(undefined);
      setMoveTarget({
        cards: eligible,
        skippedCount: Math.max(0, cardsToMove.length - eligible.length),
        targets: bulkTargets.targets,
      });
    },
    [canMoveCard, isMoveCardRunning, toMovableSession],
  );

  const submitMove = useCallback(
    async (targetCwd: string) => {
      if (
        inFlightRef.current ||
        !moveTarget ||
        moveSubmitting ||
        batchBusy ||
        !moveSession
      ) {
        return;
      }
      const target = moveTarget;
      const client = latestRef.current.client;
      const daemon = getDaemonBaseUrl();
      const stillActive = () =>
        latestRef.current.mountedRef?.current !== false &&
        latestRef.current.client === client &&
        getDaemonBaseUrl() === daemon;
      const startingId = latestRef.current.currentSessionId;
      const startingIdentity = latestRef.current.currentSessionIdentity;
      const openInSource = Boolean(startingId && startingIdentity);
      const releaseSource = openInSource
        ? navigation?.holdSessionForMove?.(startingId!)
        : undefined;
      const historyRevision = navigation?.historyRevision;
      const navigationRevision = navigation?.revision;
      inFlightRef.current = true;
      setMoveSubmitting(true);
      setMoveError(undefined);
      setActionError(null);
      try {
        const affectedCwds = new Set<string>([targetCwd]);
        const movedIdentities = new Set<string>();
        const movedSessionIdsBySourceCwd = new Map<string, Set<string>>();
        const preservedWorktrees: Array<{ path: string; outcome?: string }> =
          [];
        let movedCount = 0;
        const failed = new Set<SessionCard>();
        let firstError: string | undefined;
        let movedCurrentCwd: string | undefined;
        const recordMovedGroup = (
          sourceCwd: string | undefined,
          movedIds: readonly string[],
          workspaceCwd: string,
        ) => {
          if (!sourceCwd) return;
          let existing = movedSessionIdsBySourceCwd.get(sourceCwd);
          if (!existing) {
            existing = new Set<string>();
            movedSessionIdsBySourceCwd.set(sourceCwd, existing);
          }
          for (const id of movedIds) existing.add(id);
          if (navigation && registeredWorkspaces) {
            const source = registeredWorkspaces.find(
              (entry) => entry.cwd === sourceCwd,
            );
            const destination = registeredWorkspaces.find(
              (entry) => entry.cwd === workspaceCwd,
            );
            if (source && destination) {
              const from = source.primary ? undefined : source.id;
              const to = destination.primary ? undefined : destination.id;
              for (const id of movedIds) {
                navigation.trackSessionMove(id, from)(to);
              }
            }
          }
          if (
            startingId &&
            startingIdentity &&
            movedIds.includes(startingId) &&
            getSessionIdentity({
              sessionId: startingId,
              workspaceCwd: sourceCwd,
            }) === startingIdentity
          ) {
            movedCurrentCwd = workspaceCwd;
          }
          for (const selected of target.cards) {
            if ((selected.workspaceCwd || primaryCwd) !== sourceCwd) continue;
            if (!movedIds.includes(selected.sessionId)) continue;
            const selectedIdentity = getSessionIdentity(selected);
            if (!movedIdentities.has(selectedIdentity)) {
              movedIdentities.add(selectedIdentity);
              movedCount += 1;
            }
          }
        };

        try {
          for (const { session: card, parent } of planSessionMoves(
            target.cards,
            primaryCwd,
            latestRef.current.sessionByIdentity.values(),
          )) {
            if (!stillActive()) return;
            const identity = getSessionIdentity(card);
            const sourceCwd = card.workspaceCwd || primaryCwd;
            if (sourceCwd === targetCwd) {
              movedIdentities.add(identity);
              continue;
            }
            if (
              sourceCwd &&
              movedSessionIdsBySourceCwd.get(sourceCwd)?.has(card.sessionId)
            ) {
              movedIdentities.add(identity);
              continue;
            }
            if (parent && failed.has(parent)) {
              failed.add(card);
              continue;
            }
            try {
              const result = await moveSession(card.sessionId, {
                targetCwd,
                ...(sourceCwd ? { workspaceCwd: sourceCwd } : {}),
              });
              if (!stillActive()) return;
              const movedIds = result.movedSessionIds ?? [card.sessionId];
              recordMovedGroup(sourceCwd, movedIds, result.workspaceCwd);
              if (sourceCwd) affectedCwds.add(sourceCwd);
              if (result.preservedWorktreePath) {
                preservedWorktrees.push({
                  path: result.preservedWorktreePath,
                  outcome: result.worktreeOutcome,
                });
              }
            } catch (err) {
              failed.add(card);
              if (!firstError) {
                const body = (err as { body?: { code?: unknown } } | null)
                  ?.body;
                firstError =
                  body?.code === 'session_busy'
                    ? t('sidebar.moveRunningDisabled')
                    : err instanceof Error && err.message
                      ? err.message
                      : t('sidebar.moveToWorkspaceFailed');
              }
            }
          }
        } finally {
          if (stillActive()) {
            for (const cwd of affectedCwds) {
              refreshWorkspace(cwd);
            }
            await reloadData();
          }
        }
        if (!stillActive()) return;

        if (movedIdentities.size > 0) {
          setRowSelection((previous) => {
            const next = { ...previous };
            for (const identity of movedIdentities) delete next[identity];
            return next;
          });
        }
        if (preservedWorktrees.length > 0) {
          const root = panelRef.current?.closest('[data-web-shell-root]');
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
        if (failed.size > 0) {
          if (movedCurrentCwd && startingId && startingIdentity) {
            pendingFollowRef.current = {
              sessionId: startingId,
              identity: startingIdentity,
              cwd: movedCurrentCwd,
              navigationRevision,
              historyRevision,
              replaceHistory: Boolean(releaseSource),
              client: latestRef.current.client,
              moveSession: latestRef.current.moveSession,
            };
          }
          const remainingCards = target.cards.filter(
            (card) => !movedIdentities.has(getSessionIdentity(card)),
          );
          const message =
            movedCount > 0
              ? `${t('sidebar.moveToWorkspaceBulkPartialFailed', {
                  moved: movedCount,
                  failed: failed.size,
                })}${firstError ? ` ${firstError}` : ''}`
              : (firstError ?? t('sidebar.moveToWorkspaceFailed'));
          setMoveError(message);
          setMoveTarget(
            remainingCards.length > 0
              ? { ...target, cards: remainingCards }
              : null,
          );
          return;
        }
        const restoreRef = latestRef.current.moveRestoreFocusRef;
        const restoreTarget = restoreRef?.current;
        if (
          restoreRef &&
          restoreTarget &&
          (restoreTarget.matches(
            '[data-web-shell-overview-mobile-batch-more]',
          ) ||
            !restoreTarget.isConnected ||
            restoreTarget.hasAttribute('disabled'))
        ) {
          const root = panelRef.current ?? document;
          const fallback =
            root.querySelector<HTMLElement>(
              '[data-web-shell-overview-mobile-selection-cancel]',
            ) ??
            root.querySelector<HTMLElement>(
              '[data-web-shell-overview-mobile-select-toggle]',
            ) ??
            root.querySelector<HTMLElement>(
              '[data-web-shell-overview-row-actions]',
            ) ??
            panelRef.current;
          if (fallback) restoreRef.current = fallback;
        }
        setMoveTarget(null);
        setMoveError(undefined);
        const savedFollowRaw = pendingFollowRef.current;
        pendingFollowRef.current = null;
        const savedFollow =
          savedFollowRaw &&
          (savedFollowRaw.client !== undefined
            ? savedFollowRaw.client === latestRef.current.client
            : savedFollowRaw.moveSession === latestRef.current.moveSession)
            ? savedFollowRaw
            : null;
        const followId = savedFollow?.sessionId ?? startingId;
        const followIdentity = savedFollow?.identity ?? startingIdentity;
        const followCwd = savedFollow?.cwd ?? movedCurrentCwd;
        const followNavigationRevision = savedFollow
          ? savedFollow.navigationRevision
          : navigationRevision;
        const followHistoryRevision = savedFollow
          ? savedFollow.historyRevision
          : historyRevision;
        const followReplace = savedFollow
          ? savedFollow.replaceHistory
          : Boolean(releaseSource);
        const current = latestRef.current;
        if (
          followCwd &&
          (savedFollow || openInSource) &&
          followId &&
          followIdentity &&
          !current.lockedWorkspaceCwd &&
          (!navigation ||
            current.navigation?.revision === followNavigationRevision) &&
          current.navigation?.historyRevision === followHistoryRevision &&
          (current.currentSessionIdentity === followIdentity ||
            !current.currentSessionId) &&
          (!releaseSource || releaseSource(true))
        ) {
          if (followReplace) {
            onOpenSession(followId, followCwd, undefined, undefined, {
              historyMode: 'replace',
            });
          } else {
            onOpenSession(followId, followCwd);
          }
        }
      } finally {
        releaseSource?.(false);
        if (!stillActive()) {
          pendingFollowRef.current = null;
          setMoveTarget(null);
        }
        inFlightRef.current = false;
        setMoveSubmitting(false);
      }
    },
    [
      batchBusy,
      moveSession,
      moveSubmitting,
      moveTarget,
      navigation,
      onOpenSession,
      panelRef,
      primaryCwd,
      refreshWorkspace,
      registeredWorkspaces,
      reloadData,
      setActionError,
      setRowSelection,
      t,
    ],
  );

  const closeMoveDialog = useCallback(() => {
    if (!moveSubmitting) {
      pendingFollowRef.current = null;
      setMoveTarget(null);
      setMoveError(undefined);
    }
  }, [moveSubmitting]);

  return {
    moveTarget,
    moveSubmitting,
    moveError,
    canMoveCard,
    isMoveCardRunning,
    requestMoveCards,
    submitMove,
    closeMoveDialog,
  };
}
