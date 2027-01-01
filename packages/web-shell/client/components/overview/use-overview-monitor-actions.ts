/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo } from 'react';
import type { DaemonProductSessionContext } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  findSessionCardForMonitorCard,
  indexSessionCardsBySessionId,
  type SessionCard,
  type SessionCardIndex,
} from './overview-model';
import type { LiveMonitorCard } from '../monitor/live-monitor-model';

const EMPTY_SESSION_CARD_INDEX: SessionCardIndex = new Map();

type MonitorCancelClient = {
  cancel?: (
    sessionId: string,
    clientId?: string,
    options?: { cancelReason?: 'user' | 'interrupted' },
  ) => Promise<void>;
};

export interface OverviewMonitorActionsOptions {
  cards: readonly SessionCard[];
  cardsBySessionId?: SessionCardIndex;
  openSession: (card: SessionCard) => void;
  onOpenSession: (
    sessionId: string,
    workspaceCwd?: string,
    sessionContext?: DaemonProductSessionContext,
  ) => void;
  canCancelCard: (card: SessionCard) => boolean;
  isCurrentCard: (card: SessionCard) => boolean;
  cancelCurrentSession?: () => Promise<void>;
  client?: MonitorCancelClient;
  clientId?: string;
  refreshWorkspace?: (workspaceCwd: string) => void;
  fallbackWorkspaceCwd?: string;
  reloadData: () => Promise<unknown>;
  actionUnavailableMessage: string;
}

export function useOverviewMonitorActions({
  cards,
  cardsBySessionId,
  openSession,
  onOpenSession,
  canCancelCard,
  isCurrentCard,
  cancelCurrentSession,
  client,
  clientId,
  refreshWorkspace,
  fallbackWorkspaceCwd,
  reloadData,
  actionUnavailableMessage,
}: OverviewMonitorActionsOptions) {
  const fallbackIndex = useMemo(
    () => (cardsBySessionId ? undefined : indexSessionCardsBySessionId(cards)),
    [cards, cardsBySessionId],
  );
  const cardIndex =
    cardsBySessionId ?? fallbackIndex ?? EMPTY_SESSION_CARD_INDEX;
  const findSessionCard = useCallback(
    (monitorCard: LiveMonitorCard): SessionCard | undefined =>
      findSessionCardForMonitorCard(cardIndex, monitorCard),
    [cardIndex],
  );

  const openMonitorCard = useCallback(
    (monitorCard: LiveMonitorCard) => {
      const card = findSessionCard(monitorCard);
      if (card) {
        openSession(card);
        return;
      }
      onOpenSession(
        monitorCard.sessionId,
        monitorCard.isStandalone
          ? undefined
          : monitorCard.workspaceCwd || undefined,
        monitorCard.isStandalone ? { kind: 'standalone' } : undefined,
      );
    },
    [findSessionCard, onOpenSession, openSession],
  );

  const canStopMonitorCard = useCallback(
    (monitorCard: LiveMonitorCard) => {
      const card = findSessionCard(monitorCard);
      return card ? canCancelCard(card) : false;
    },
    [canCancelCard, findSessionCard],
  );

  const stopMonitorCard = useCallback(
    async (monitorCard: LiveMonitorCard) => {
      const card = findSessionCard(monitorCard);
      if (!card || !canCancelCard(card)) {
        throw new Error(actionUnavailableMessage);
      }
      const current = isCurrentCard(card);
      if (current && typeof cancelCurrentSession === 'function') {
        await cancelCurrentSession();
      } else if (client && typeof client.cancel === 'function') {
        await client.cancel(card.sessionId, current ? clientId : undefined, {
          cancelReason: 'user',
        });
      } else {
        throw new Error(actionUnavailableMessage);
      }
      if (!monitorCard.isStandalone) {
        const workspaceCwd = card.workspaceCwd || fallbackWorkspaceCwd;
        if (workspaceCwd) refreshWorkspace?.(workspaceCwd);
      }
      await reloadData();
    },
    [
      actionUnavailableMessage,
      canCancelCard,
      cancelCurrentSession,
      client,
      clientId,
      fallbackWorkspaceCwd,
      findSessionCard,
      isCurrentCard,
      refreshWorkspace,
      reloadData,
    ],
  );

  return { openMonitorCard, canStopMonitorCard, stopMonitorCard };
}
