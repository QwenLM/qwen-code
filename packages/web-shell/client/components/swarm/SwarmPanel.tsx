/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangleIcon,
  HexagonIcon,
  RefreshCwIcon,
  SquareIcon,
} from 'lucide-react';
import type { Message } from '../../adapters/types';
import { useI18n } from '../../i18n';
import {
  buildSwarmActivitySignature,
  isEffectiveSwarmMember,
  mergeSwarmSnapshot,
} from './swarm-helpers';
import type {
  SwarmHydratedSnapshot,
  SwarmPanelTab,
  SwarmSnapshotQuery,
  SwarmSnapshotResponse,
  SwarmUpdatedSignal,
} from './swarm-types';
import { SwarmOverviewTab } from './SwarmOverviewTab';
import { SwarmBoardTab } from './SwarmBoardTab';
import { SwarmMembersTab } from './SwarmMembersTab';
import { SwarmGraphTab } from './SwarmGraphTab';
import styles from './SwarmPanel.module.css';

const FALLBACK_POLL_INTERVAL_MS = 4_000;

type StaleReason = 'disconnected' | 'error' | null;

export interface SwarmPanelProps {
  sessionId: string;
  swarmId: string;
  navigation?: { tab: SwarmPanelTab };
  title?: string;
  workspaceCwd?: string;
  connectionStatus: string;
  messages: readonly Message[];
  swarmUpdate?: SwarmUpdatedSignal;
  getSwarm: (
    query?: SwarmSnapshotQuery,
    targetSessionId?: string,
  ) => Promise<SwarmSnapshotResponse>;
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
  const [snapshot, setSnapshot] = useState<SwarmHydratedSnapshot | null>(null);
  const [staleReason, setStaleReason] = useState<StaleReason>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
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
  const [lastSeenHead, setLastSeenHead] = useState(0);

  const instanceKey = `${sessionId}:${swarmId}`;
  const instanceKeyRef = useRef(instanceKey);
  instanceKeyRef.current = instanceKey;
  const snapshotRef = useRef<SwarmHydratedSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const inFlightRef = useRef(false);
  const pendingRefetchRef = useRef(false);
  useEffect(() => {
    if (navigation) setActiveTab(navigation.tab);
  }, [navigation]);

  const isConnected = connectionStatus === 'connected';
  const isConnectedRef = useRef(isConnected);
  isConnectedRef.current = isConnected;

  const activitySignature = useMemo(
    () => buildSwarmActivitySignature(messages),
    [messages],
  );

  // Strictly reset cached state when switching to a different (sessionId, swarmId)
  // so a new swarm never reuses stale data from an older swarm.
  useEffect(() => {
    setSnapshot(null);
    snapshotRef.current = null;
    setStaleReason(isConnectedRef.current ? null : 'disconnected');
    setLoading(isConnectedRef.current);
    setRefreshing(false);
    setSelectedOverviewMember(null);
    setBoardFromFilter('');
    setComposerDraft('');
    setComposerTarget('');
    setComposerSending(false);
    setBoardJumpTargetSeq(null);
    setLastSeenHead(0);
    setStopError(false);
    inFlightRef.current = false;
    pendingRefetchRef.current = false;
  }, [instanceKey]);

  const fetchSwarm = useCallback(
    async (opts?: { forceFull?: boolean }) => {
      if (instanceKeyRef.current !== instanceKey) return;
      if (!isConnectedRef.current) {
        setStaleReason('disconnected');
        setLoading(false);
        return;
      }
      if (inFlightRef.current) {
        pendingRefetchRef.current = true;
        return;
      }
      inFlightRef.current = true;
      pendingRefetchRef.current = false;
      const capturedKey = instanceKey;
      setRefreshing(true);

      const current = snapshotRef.current;
      const query: SwarmSnapshotQuery = {
        swarmId,
        ...(!opts?.forceFull && current
          ? {
              sinceSeq: current.head,
              etag: current.etag,
              rosterKey: current.rosterKey,
            }
          : {}),
      };

      try {
        const response = await getSwarm(query, sessionId);
        if (instanceKeyRef.current !== capturedKey) return;
        const next = mergeSwarmSnapshot(current, response);
        if (!current && next) setLastSeenHead(next.head);
        snapshotRef.current = next;
        setSnapshot(next);
        setStaleReason(null);
      } catch {
        if (instanceKeyRef.current !== capturedKey) return;
        // Keep last loaded snapshot visible; surface Reconnecting health state.
        setStaleReason('error');
      } finally {
        if (instanceKeyRef.current === capturedKey) {
          inFlightRef.current = false;
          setLoading(false);
          setRefreshing(false);
          if (pendingRefetchRef.current && isConnectedRef.current) {
            pendingRefetchRef.current = false;
            void fetchSwarm();
          }
        }
      }
    },
    [getSwarm, sessionId, swarmId, instanceKey],
  );

  // Preserve last snapshot & switch header pill to Reconnecting on disconnect.
  useEffect(() => {
    if (!isConnected) {
      setStaleReason('disconnected');
      setLoading(false);
    }
  }, [isConnected]);

  // Initial load, automatic catch-up on reconnect, and refresh on chat tool activity.
  useEffect(() => {
    if (!isConnected) return;
    void fetchSwarm();
  }, [activitySignature, fetchSwarm, instanceKey, isConnected]);

  // Reactive SSE `swarm_updated` refresh.
  const relevantUpdateTime =
    swarmUpdate && (!swarmUpdate.swarmId || swarmUpdate.swarmId === swarmId)
      ? swarmUpdate.receivedAt
      : 0;
  useEffect(() => {
    if (!isConnected || relevantUpdateTime === 0) return;
    void fetchSwarm();
  }, [fetchSwarm, isConnected, relevantUpdateTime]);

  // Visibility-aware fallback polling: skip ticks while tab is hidden,
  // and immediately catch up when the document becomes visible again.
  useEffect(() => {
    if (!isConnected) return;
    const isVisible = () =>
      typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const onVisibilityChange = () => {
      if (isVisible()) {
        void fetchSwarm();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const timer = window.setInterval(() => {
      if (isVisible()) {
        void fetchSwarm();
      }
    }, FALLBACK_POLL_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [fetchSwarm, isConnected]);

  const effectiveMembersCount = useMemo(
    () =>
      snapshot ? snapshot.members.filter(isEffectiveSwarmMember).length : 0,
    [snapshot],
  );

  const connectionHealth =
    snapshot?.state === 'persisted'
      ? 'history'
      : isConnected && staleReason === null
        ? 'live'
        : 'reconnecting';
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
