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
import { LiveMonitorGrid } from '../monitor/LiveMonitorGrid';
import {
  deriveLiveMonitorCards,
  type LiveMonitorCard,
} from '../monitor/live-monitor-model';

export interface OverviewMonitorCardsProps {
  sessions: readonly DaemonSessionSummary[];
  standaloneSessions: readonly DaemonStandaloneSessionSummary[];
  workspaces?: readonly DaemonWorkspaceCapability[];
  currentSessionId?: string;
  currentIsStandalone: boolean;
  loading: boolean;
  error?: Error | null;
  notReadyCwds: readonly string[];
  searchQuery: string;
  excludedWorkspaceCwds: ReadonlySet<string>;
  compact?: boolean;
  onOpenCard: (card: LiveMonitorCard) => void;
  onStopCard?: (card: LiveMonitorCard) => Promise<void>;
  canStopCard?: (card: LiveMonitorCard) => boolean;
  onOpenSplit?: (sessionIds: string[]) => void;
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
  searchQuery,
  excludedWorkspaceCwds,
  compact,
  onOpenCard,
  onStopCard,
  canStopCard,
  onOpenSplit,
}: OverviewMonitorCardsProps) {
  const { t } = useI18n();
  const workspaceSessions = useMemo(() => {
    let list = sessions.filter(
      (session) => session.sourceType !== 'standalone',
    );
    if (excludedWorkspaceCwds.size > 0) {
      list = list.filter(
        (session) => !excludedWorkspaceCwds.has(session.workspaceCwd),
      );
    }
    return list;
  }, [excludedWorkspaceCwds, sessions]);
  const cards = useMemo(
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

  return (
    <LiveMonitorGrid
      cards={cards}
      loading={loading}
      error={error}
      notReadyCwds={notReadyCwds}
      searchQuery={searchQuery}
      compact={compact}
      onOpenCard={onOpenCard}
      onStopCard={onStopCard}
      canStopCard={canStopCard}
      onOpenSplit={onOpenSplit}
    />
  );
}
