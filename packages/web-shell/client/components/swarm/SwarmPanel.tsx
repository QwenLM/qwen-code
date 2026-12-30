/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  AlertTriangleIcon,
  HexagonIcon,
  RefreshCwIcon,
  SquareIcon,
} from 'lucide-react';
import type { Message } from '../../adapters/types';
import { useI18n } from '../../i18n';
import { isEffectiveSwarmMember } from './swarm-helpers';
import type { SwarmPanelTab } from './swarm-types';
import {
  useSwarmSnapshot,
  type SwarmSnapshotOptions,
} from './useSwarmSnapshot';
import { usePublishSwarmProgress } from './SwarmChatProgress';
import { SwarmOverviewTab } from './SwarmOverviewTab';
import { SwarmBoardTab } from './SwarmBoardTab';
import { SwarmMembersTab } from './SwarmMembersTab';
import { SwarmGraphTab } from './SwarmGraphTab';
import styles from './SwarmPanel.module.css';

export interface SwarmPanelProps extends SwarmSnapshotOptions {
  messages: readonly Message[];
  navigation?: { tab: SwarmPanelTab };
  title?: string;
  workspaceCwd?: string;
  onStopSwarm?: () => Promise<void>;
  onPostBoardMessage?: (text: string) => Promise<void>;
  onSendDirectMessage?: (memberName: string, text: string) => Promise<void>;
  onOpenMemberSession?: (target: {
    sessionId: string;
    workspaceCwd: string;
    label: string;
  }) => void;
}

export function SwarmPanel({
  sessionId,
  swarmId,
  navigation,
  title,
  workspaceCwd,
  connectionStatus,
  messages,
  swarmUpdate,
  getSwarm,
  onStopSwarm,
  onPostBoardMessage,
  onSendDirectMessage,
  onOpenMemberSession,
}: SwarmPanelProps) {
  const { t } = useI18n();
  const id = useId();
  const tabPanelId = `${id}-tabpanel`;
  const [activeTab, setActiveTab] = useState<SwarmPanelTab>(
    navigation?.tab ?? 'overview',
  );
  const [stopError, setStopError] = useState(false);
  const [stopping, setStopping] = useState(false);

  // Client-only UI state preserved across snapshot refreshes
  const [selectedOverviewMember, setSelectedOverviewMember] = useState<
    string | null
  >(null);
  const [boardFromFilter, setBoardFromFilter] = useState('');
  const [composerDraft, setComposerDraft] = useState('');
  const [composerTarget, setComposerTarget] = useState('');
  const [composerSending, setComposerSending] = useState(false);
  const [boardJumpTargetSeq, setBoardJumpTargetSeq] = useState<number | null>(
    null,
  );
  useEffect(() => {
    if (navigation) setActiveTab(navigation.tab);
  }, [navigation]);

  const {
    snapshot,
    connectionHealth,
    isConnected,
    loading,
    refreshing,
    staleReason,
    lastSeenHead,
    setLastSeenHead,
    fetchSwarm,
  } = useSwarmSnapshot({
    sessionId,
    swarmId,
    connectionStatus,
    messages,
    swarmUpdate,
    getSwarm,
  });
  usePublishSwarmProgress(snapshot, connectionHealth);

  // Strictly reset cached state when switching to a different (sessionId, swarmId)
  // so a new swarm never reuses stale data from an older swarm.
  useEffect(() => {
    setSelectedOverviewMember(null);
    setBoardFromFilter('');
    setComposerDraft('');
    setComposerTarget('');
    setComposerSending(false);
    setBoardJumpTargetSeq(null);
    setStopError(false);
  }, [sessionId, swarmId]);

  const effectiveMembersCount = useMemo(
    () =>
      snapshot ? snapshot.members.filter(isEffectiveSwarmMember).length : 0,
    [snapshot],
  );

  const writable =
    snapshot?.state === 'live' && connectionHealth === 'live' && !stopping;

  const handleJumpToPost = useCallback((seq: number) => {
    setActiveTab('board');
    setBoardJumpTargetSeq(seq);
  }, []);

  const handleFilterBoardByMember = useCallback((memberName: string) => {
    setBoardFromFilter(memberName);
    setActiveTab('board');
  }, []);

  const handleStopClick = useCallback(async () => {
    if (!onStopSwarm || !writable) return;
    setStopError(false);
    setStopping(true);
    try {
      await onStopSwarm();
      await fetchSwarm({ forceFull: true });
    } catch {
      setStopError(true);
    } finally {
      setStopping(false);
    }
  }, [fetchSwarm, onStopSwarm, writable]);

  const handleBoardPost = useCallback(
    async (text: string) => {
      if (!onPostBoardMessage) return;
      await onPostBoardMessage(text);
      await fetchSwarm();
    },
    [fetchSwarm, onPostBoardMessage],
  );

  const handleDirectSend = useCallback(
    async (memberName: string, text: string) => {
      if (!onSendDirectMessage) return;
      await onSendDirectMessage(memberName, text);
      await fetchSwarm();
    },
    [fetchSwarm, onSendDirectMessage],
  );

  return (
    <div className={styles.panel} data-testid="swarm-panel">
      <header className={styles.headerCard} data-health={connectionHealth}>
        <div className={styles.headerTop}>
          <div className={styles.headerIdentity}>
            <div className={styles.eyebrowRow}>
              <span className={styles.emblemBadge} aria-hidden="true">
                <HexagonIcon size={12} />
              </span>
              <span className={styles.eyebrow}>{t('swarm.eyebrow')}</span>
            </div>
            <h2 className={styles.swarmTitle} data-testid="swarm-title">
              {snapshot?.swarm.title ?? title ?? swarmId}
            </h2>
          </div>

          <div className={styles.headerActions}>
            <span
              className={styles.connectionPill}
              data-health={connectionHealth}
              data-testid="swarm-connection-pill"
            >
              <span className={styles.connectionDot} aria-hidden="true" />
              {t(`swarm.connection.${connectionHealth}`)}
            </span>
            <button
              type="button"
              className={styles.refreshButton}
              disabled={!isConnected || refreshing}
              onClick={() => void fetchSwarm()}
              aria-label={t('swarm.refresh')}
              title={t('swarm.refresh')}
              data-testid="swarm-refresh-button"
            >
              <RefreshCwIcon
                className={refreshing ? styles.spinning : undefined}
                aria-hidden="true"
              />
            </button>
            {onStopSwarm && snapshot?.state === 'live' && (
              <button
                type="button"
                className={styles.stopButton}
                disabled={!writable}
                onClick={() => void handleStopClick()}
                aria-label={t('swarm.stop')}
                title={t('swarm.stop')}
                data-testid="swarm-stop-button"
              >
                <SquareIcon size={11} aria-hidden="true" />
                <span>{t('swarm.stop')}</span>
              </button>
            )}
          </div>
        </div>

        {stopError && (
          <div role="alert" className={styles.noticeBanner}>
            {t('swarm.stopError')}
          </div>
        )}
        {staleReason && (
          <div
            className={styles.noticeBanner}
            role="status"
            data-testid="swarm-stale-banner"
          >
            <AlertTriangleIcon aria-hidden="true" />
            <span>
              {staleReason === 'disconnected'
                ? t('swarm.staleDisconnected')
                : t('swarm.staleError')}
            </span>
          </div>
        )}
      </header>

      <div className={styles.tabBar} role="tablist">
        <button
          type="button"
          role="tab"
          id={`${id}-tab-overview`}
          aria-selected={activeTab === 'overview'}
          aria-controls={tabPanelId}
          className={styles.tabButton}
          data-testid="swarm-tab-overview"
          onClick={() => setActiveTab('overview')}
        >
          {t('swarm.tabOverview')}
        </button>

        <button
          type="button"
          role="tab"
          id={`${id}-tab-board`}
          aria-selected={activeTab === 'board'}
          aria-controls={tabPanelId}
          className={styles.tabButton}
          data-testid="swarm-tab-board"
          onClick={() => setActiveTab('board')}
        >
          {t('swarm.tabBoard')}
          <span className={styles.tabCount} data-testid="swarm-tab-board-head">
            {snapshot?.head ?? 0}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          id={`${id}-tab-members`}
          aria-selected={activeTab === 'members'}
          aria-controls={tabPanelId}
          className={styles.tabButton}
          data-testid="swarm-tab-members"
          onClick={() => setActiveTab('members')}
        >
          {t('swarm.tabMembers')}
          <span
            className={styles.tabCount}
            data-testid="swarm-tab-members-count"
          >
            {effectiveMembersCount}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          id={`${id}-tab-graph`}
          aria-selected={activeTab === 'graph'}
          aria-controls={tabPanelId}
          className={styles.tabButton}
          data-testid="swarm-tab-graph"
          onClick={() => setActiveTab('graph')}
        >
          {t('swarm.tabGraph')}
        </button>
      </div>

      <div
        key={activeTab}
        id={tabPanelId}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${activeTab}`}
        className={styles.tabBody}
      >
        {loading && !snapshot ? (
          <div className={styles.emptyCard} role="status">
            {t('swarm.loading')}
          </div>
        ) : !snapshot ? (
          <div className={styles.emptyCard} role="status">
            {t('swarm.notFound')}
          </div>
        ) : activeTab === 'overview' ? (
          <SwarmOverviewTab
            snapshot={snapshot}
            selectedMember={selectedOverviewMember}
            onSelectMember={setSelectedOverviewMember}
            onJumpToPost={handleJumpToPost}
          />
        ) : activeTab === 'board' ? (
          <SwarmBoardTab
            composerDraft={composerDraft}
            setComposerDraft={setComposerDraft}
            composerTarget={composerTarget}
            setComposerTarget={setComposerTarget}
            composerSending={composerSending}
            setComposerSending={setComposerSending}
            posts={snapshot.posts}
            members={snapshot.members}
            head={snapshot.head}
            lastSeenHead={lastSeenHead}
            onMarkCaughtUp={setLastSeenHead}
            fromFilter={boardFromFilter}
            onFromFilterChange={setBoardFromFilter}
            jumpTargetSeq={boardJumpTargetSeq}
            onJumpHandled={() => setBoardJumpTargetSeq(null)}
            onPostBoardMessage={
              writable && onPostBoardMessage ? handleBoardPost : undefined
            }
            onSendDirectMessage={
              writable && onSendDirectMessage ? handleDirectSend : undefined
            }
          />
        ) : activeTab === 'members' ? (
          <SwarmMembersTab
            snapshot={snapshot}
            sessionId={sessionId}
            workspaceCwd={workspaceCwd}
            onOpenMemberSession={onOpenMemberSession}
            onFilterBoardByMember={handleFilterBoardByMember}
          />
        ) : (
          <SwarmGraphTab
            snapshot={snapshot}
            sessionId={sessionId}
            workspaceCwd={workspaceCwd}
            onOpenMemberSession={onOpenMemberSession}
            onFilterBoardByMember={handleFilterBoardByMember}
          />
        )}
      </div>
    </div>
  );
}
