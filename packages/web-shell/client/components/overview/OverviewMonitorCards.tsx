/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type {
  DaemonSessionSummary,
  DaemonStandaloneSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  LiveMonitorGrid,
  type LiveMonitorGridState,
} from '../monitor/LiveMonitorGrid';
import {
  deriveLiveMonitorCards,
  type LiveMonitorCard,
} from '../monitor/live-monitor-model';
import {
  findSessionCardForMonitorCard,
  indexSessionCardsBySessionId,
  type SessionCard,
} from './overview-model';

export interface OverviewMonitorCardsProps {
  sessions: readonly DaemonSessionSummary[];
  standaloneSessions: readonly DaemonStandaloneSessionSummary[];
  workspaces?: readonly DaemonWorkspaceCapability[];
  currentSessionId?: string;
  currentIsStandalone: boolean;
  loading: boolean;
  error?: Error | null;
  notReadyCwds: readonly string[];
  erroredCwds?: readonly string[];
  searchQuery: string;
  searchedCards: readonly SessionCard[];
  compact?: boolean;
  gridState?: LiveMonitorGridState;
  onGridStateChange?: (state: LiveMonitorGridState) => void;
  onOpenCard: (card: LiveMonitorCard) => void;
  onStopCard?: (card: LiveMonitorCard) => Promise<void>;
  canStopCard?: (card: LiveMonitorCard) => boolean;
  canControlTasks: (card: LiveMonitorCard) => boolean;
  onOpenSplit?: (sessionIds: string[]) => void;
  onVisibleCardsChange?: (cards: readonly LiveMonitorCard[]) => void;
}

export function OverviewMonitorCards({
  sessions,
  standaloneSessions,
  workspaces,
  currentSessionId,
  currentIsStandalone,
  loading,
  error,
  notReadyCwds,
  erroredCwds,
  searchQuery,
  searchedCards,
  compact,
  gridState,
  onGridStateChange,
  onOpenCard,
  onStopCard,
  canStopCard,
  canControlTasks,
  onOpenSplit,
  onVisibleCardsChange,
}: OverviewMonitorCardsProps) {
  const { t } = useI18n();
  const workspaceSessions = useMemo(
    () => sessions.filter((session) => session.sourceType !== 'standalone'),
    [sessions],
  );
  const allCards = useMemo(
    () =>
      deriveLiveMonitorCards(workspaceSessions, {
        standaloneSessions,
        workspaces,
        currentSessionId,
        currentIsStandalone,
        standaloneLabel: t('monitor.card.standalone'),
      }),
    [
      currentIsStandalone,
      currentSessionId,
      standaloneSessions,
      t,
      workspaceSessions,
      workspaces,
    ],
  );
  const cards = useMemo(() => {
    const searchedBySessionId = indexSessionCardsBySessionId(searchedCards);
    return allCards.filter(
      (monitorCard) =>
        findSessionCardForMonitorCard(searchedBySessionId, monitorCard) !==
        undefined,
    );
  }, [allCards, searchedCards]);

  return (
    <LiveMonitorGrid
      cards={cards}
      catalogCards={allCards}
      loading={loading}
      error={error}
      notReadyCwds={notReadyCwds}
      erroredCwds={erroredCwds}
      searchQuery={searchQuery}
      compact={compact}
      state={gridState}
      onStateChange={onGridStateChange}
      onOpenCard={onOpenCard}
      onStopCard={onStopCard}
      canStopCard={canStopCard}
      canControlTasks={canControlTasks}
      onOpenSplit={onOpenSplit}
      onVisibleCardsChange={onVisibleCardsChange}
    />
  );
}
