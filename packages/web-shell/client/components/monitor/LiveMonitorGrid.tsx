/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useConnection,
  useWorkspace,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  Columns2Icon,
  FolderClosedIcon,
  GitForkIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context';
import { isDaemonUnavailableError } from '../../daemon/availability';
import {
  SESSION_LIST_PAGE_SIZE,
  SESSION_LIVE_STATE_BATCH_FEATURE,
  SESSION_LIVE_STATE_FEATURE,
  SESSION_ORGANIZATION_FEATURE,
} from '../../constants/sessions';
import { useI18n } from '../../i18n';
import { useOtherWorkspaceSessions } from '../../hooks/useOtherWorkspaceSessions';
import { useScopedSessions } from '../../hooks/useScopedSessions';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useWorkspaceLiveStateCoverage } from '../../session-catalog/session-catalog-hooks';
import { useWorkspaceSessionLiveState } from '../../session-catalog/workspace-session-live-state';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import { mergeSessionsById } from '../../utils/workspace';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { LiveMonitorCardItem } from './LiveMonitorCardItem';
import {
  deriveLiveMonitorCards,
  filterLiveMonitorCards,
  groupLiveMonitorByLineage,
  groupLiveMonitorByWorkspace,
  resolveLineageRootId,
  selectTopSplitSessionIds,
  summarizeLiveMonitorCounts,
  toggleSplitSelection,
  type LiveMonitorCard,
  type LiveMonitorViewMode,
} from './live-monitor-model';

const FALLBACK_POLL_MS = 3_000;
const STANDALONE_POLL_MS = 10_000;

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

export interface LiveMonitorGridProps {
  onOpenSession: (
    sessionId: string,
    workspaceCwd?: string,
    sessionContext?: DaemonProductSessionContext,
  ) => void;
  onOpenSplit?: (sessionIds: string[]) => void;
  workspaceCwd?: string;
  /**
   * When false (the default), assumes the parent shell already manages
   * batched live-state coverage for the active monitor view. Set true only
   * when rendering standalone without a host live-state coordinator.
   */
  manageLiveState?: boolean;
}

export function LiveMonitorGrid({
  onOpenSession,
  onOpenSplit,
  workspaceCwd,
  manageLiveState = false,
}: LiveMonitorGridProps) {
  const { t } = useI18n();
  const connection = useConnection();
  const workspace = useWorkspace();
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const now = useSharedNow(true);

  const [viewMode, setViewMode] = useState<LiveMonitorViewMode>('active');
  const [includeIdle, setIncludeIdle] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [focusedLineageRootId, setFocusedLineageRootId] = useState<
    string | null
  >(null);
  const [selectedSplitIds, setSelectedSplitIds] = useState<string[]>([]);
  const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const cancellingIdsRef = useRef(new Set<string>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const registeredWorkspaces =
    connection.capabilities?.workspaces ?? workspace.capabilities?.workspaces;
  const organizationEnabled =
    connection.capabilities?.features?.includes(SESSION_ORGANIZATION_FEATURE) ??
    false;
  const liveStateSupported =
    connection.capabilities?.features?.includes(SESSION_LIVE_STATE_FEATURE) ??
    false;
  const liveStateBatchEnabled = Boolean(
    connection.capabilities?.features?.includes(
      SESSION_LIVE_STATE_BATCH_FEATURE,
    ) && typeof workspace.client.getSessionsLiveState === 'function',
  );
  const primaryCwd =
    registeredWorkspaces?.find((entry) => entry.primary)?.cwd ??
    workspace.capabilities?.workspaceCwd ??
    connection.capabilities?.workspaceCwd ??
    connection.workspaceCwd;

  const pollableWorkspaceCwds = useMemo(() => {
    if (!registeredWorkspaces) {
      const fallback = workspaceCwd || primaryCwd;
      return fallback ? [fallback] : [];
    }
    return registeredWorkspaces
      .filter((entry) => {
        const inScope = workspaceCwd
          ? entry.cwd === workspaceCwd
          : entry.primary || entry.trusted;
        return (
          inScope &&
          entry.trusted &&
          entry.kind !== 'live' &&
          isAbsolutePath(entry.cwd)
        );
      })
      .map((entry) => entry.cwd);
  }, [primaryCwd, registeredWorkspaces, workspaceCwd]);

  const ownLiveStateActive =
    manageLiveState && liveStateSupported && pollableWorkspaceCwds.length > 0;
  useWorkspaceSessionLiveState(workspace.client, {
    enabled: ownLiveStateActive,
    batchEnabled: liveStateBatchEnabled,
    pollIntervalMs: workspace.capabilities?.sessionLiveStatePollIntervalMs,
    workspaceCwds: pollableWorkspaceCwds,
    groupWorkspaceCwds: [],
  });

  const liveStateCoverage = useWorkspaceLiveStateCoverage(workspace.client);
  const isWorkspaceCovered = useCallback(
    (cwd: string | undefined) => {
      if (!cwd) return false;
      if (ownLiveStateActive && pollableWorkspaceCwds.includes(cwd)) {
        return true;
      }
      return liveStateCoverage.isEnabled(cwd);
    },
    [liveStateCoverage, ownLiveStateActive, pollableWorkspaceCwds],
  );

  const scopedCwd = workspaceCwd || primaryCwd;
  const { sessions, loading, error, reload } = useScopedSessions(workspaceCwd, {
    autoLoad: true,
    pollIntervalMs: isWorkspaceCovered(scopedCwd)
      ? undefined
      : FALLBACK_POLL_MS,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active',
    ...(organizationEnabled
      ? { view: 'organized' as const, group: 'all' }
      : {}),
  });

  const shouldPollOtherWorkspace = useCallback(
    (cwd: string) => !isWorkspaceCovered(cwd),
    [isWorkspaceCovered],
  );
  const { sessions: otherSessions, reload: reloadOther } =
    useOtherWorkspaceSessions(
      !workspaceCwd,
      FALLBACK_POLL_MS,
      shouldPollOtherWorkspace,
    );

  const standaloneSupported =
    !workspaceCwd &&
    (connection.capabilities?.features?.includes(
      STANDALONE_SESSIONS_CAPABILITY,
    ) ??
      false) &&
    typeof workspace.client.listStandaloneSessionsPage === 'function';
  const [standaloneSessions, setStandaloneSessions] = useState<
    DaemonStandaloneSessionSummary[]
  >([]);
  const standaloneGenerationRef = useRef(0);

  const reloadStandalone = useCallback(async () => {
    if (!standaloneSupported) {
      setStandaloneSessions((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    if (
      !available ||
      (availability && availability.getSnapshot() !== 'available')
    ) {
      return;
    }
    const generation = ++standaloneGenerationRef.current;
    try {
      const collected: DaemonStandaloneSessionSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page += 1) {
        const res = await workspace.client.listStandaloneSessionsPage({
          pageSize: SESSION_LIST_PAGE_SIZE,
          archiveState: 'active',
          ...(cursor ? { cursor } : {}),
        });
        if (standaloneGenerationRef.current !== generation) return;
        collected.push(...res.sessions);
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
      if (standaloneGenerationRef.current === generation) {
        setStandaloneSessions((prev) =>
          prev.length === 0 && collected.length === 0 ? prev : collected,
        );
      }
    } catch (err) {
      if (isDaemonUnavailableError(err)) return;
    }
  }, [availability, available, standaloneSupported, workspace.client]);

  useEffect(() => {
    if (!standaloneSupported || !available) return;
    void reloadStandalone();
    const timer = window.setInterval(
      () => void reloadStandalone(),
      STANDALONE_POLL_MS,
    );
    return () => {
      standaloneGenerationRef.current += 1;
      window.clearInterval(timer);
    };
  }, [available, reloadStandalone, standaloneSupported]);

  const mergedWorkspaceSessions = useMemo(
    () => mergeSessionsById(sessions, otherSessions),
    [otherSessions, sessions],
  );

  const allCards = useMemo(
    () =>
      deriveLiveMonitorCards(mergedWorkspaceSessions, {
        standaloneSessions,
        workspaces: registeredWorkspaces,
        currentSessionId: connection.sessionId,
        currentIsStandalone: connection.sessionContext?.kind === 'standalone',
        standaloneLabel: t('monitor.card.standalone'),
      }),
    [
      connection.sessionContext?.kind,
      connection.sessionId,
      mergedWorkspaceSessions,
      registeredWorkspaces,
      standaloneSessions,
      t,
    ],
  );

  const allCardsById = useMemo(
    () => new Map(allCards.map((card) => [card.sessionId, card] as const)),
    [allCards],
  );

  const summary = useMemo(
    () => summarizeLiveMonitorCounts(allCards),
    [allCards],
  );

  const visibleCards = useMemo(
    () =>
      filterLiveMonitorCards(allCards, {
        viewMode,
        includeIdle,
        searchQuery,
      }),
    [allCards, includeIdle, searchQuery, viewMode],
  );

  const workspaceGroups = useMemo(
    () =>
      viewMode === 'workspace' ? groupLiveMonitorByWorkspace(visibleCards) : [],
    [viewMode, visibleCards],
  );

  const lineageGroups = useMemo(
    () =>
      viewMode === 'lineage'
        ? groupLiveMonitorByLineage(
            visibleCards,
            allCardsById,
            focusedLineageRootId,
          )
        : null,
    [allCardsById, focusedLineageRootId, viewMode, visibleCards],
  );

  // Drop stale split selections if sessions disappear from the active catalog.
  useEffect(() => {
    setSelectedSplitIds((prev) => {
      const next = prev.filter((id) => allCardsById.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [allCardsById]);

  const handleOpenCard = useCallback(
    (card: LiveMonitorCard) => {
      if (card.isStandalone) {
        onOpenSession(card.sessionId, undefined, { kind: 'standalone' });
        return;
      }
      onOpenSession(
        card.sessionId,
        card.workspaceCwd || undefined,
        card.workspaceCwd
          ? { kind: 'workspace', cwd: card.workspaceCwd }
          : undefined,
      );
    },
    [onOpenSession],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.allSettled([reload(), reloadOther(), reloadStandalone()]);
    } finally {
      setRefreshing(false);
    }
  }, [reload, reloadOther, reloadStandalone]);

  const handleStopCard = useCallback(
    async (card: LiveMonitorCard) => {
      if (cancellingIdsRef.current.has(card.sessionId)) return;
      cancellingIdsRef.current.add(card.sessionId);
      setActionError(null);
      setCancellingIds(new Set(cancellingIdsRef.current));
      try {
        await workspace.client.cancel(card.sessionId, undefined, {
          cancelReason: 'user',
        });
        await Promise.allSettled([reload(), reloadOther(), reloadStandalone()]);
      } catch (err) {
        if (!mountedRef.current) return;
        setActionError(
          err instanceof Error && err.message
            ? `${t('monitor.card.stopFailed')} ${err.message}`
            : t('monitor.card.stopFailed'),
        );
      } finally {
        cancellingIdsRef.current.delete(card.sessionId);
        if (mountedRef.current) {
          setCancellingIds(new Set(cancellingIdsRef.current));
        }
      }
    },
    [reload, reloadOther, reloadStandalone, t, workspace.client],
  );

  const handleFocusLineage = useCallback(
    (card: LiveMonitorCard) => {
      const rootId = resolveLineageRootId(card.sessionId, allCardsById);
      setFocusedLineageRootId(rootId);
      setViewMode('lineage');
    },
    [allCardsById],
  );

  const handleToggleSplitSelect = useCallback((sessionId: string) => {
    setSelectedSplitIds((prev) =>
      toggleSplitSelection(prev, sessionId, MAX_SPLIT_PANES),
    );
  }, []);

  const topSplitIds = useMemo(
    () => selectTopSplitSessionIds(visibleCards, MAX_SPLIT_PANES),
    [visibleCards],
  );

  const splitSelectionFull = selectedSplitIds.length >= MAX_SPLIT_PANES;
  const focusedRootLabel = focusedLineageRootId
    ? (allCardsById.get(focusedLineageRootId)?.label ??
      focusedLineageRootId.slice(0, 8))
    : null;

  const viewTabs: ReadonlyArray<{
    id: LiveMonitorViewMode;
    label: string;
    count?: number;
  }> = [
    { id: 'active', label: t('monitor.view.active'), count: summary.active },
    {
      id: 'attention',
      label: t('monitor.view.attention'),
      count: summary.attention,
    },
    { id: 'workspace', label: t('monitor.view.workspace') },
    { id: 'lineage', label: t('monitor.view.lineage') },
  ];

  const renderCard = (card: LiveMonitorCard, showWorkspaceLabel = true) => (
    <LiveMonitorCardItem
      key={card.sessionId}
      card={card}
      now={now}
      selectedForSplit={selectedSplitIds.includes(card.sessionId)}
      splitSelectionDisabled={splitSelectionFull}
      cancelling={cancellingIds.has(card.sessionId)}
      showWorkspaceLabel={showWorkspaceLabel}
      onToggleSplitSelect={onOpenSplit ? handleToggleSplitSelect : undefined}
      onOpen={handleOpenCard}
      onStop={handleStopCard}
      onFocusLineage={handleFocusLineage}
    />
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-testid="live-monitor-grid"
    >
      <div className="shrink-0 space-y-2.5 border-b border-border px-3 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs tabular-nums">
            <Badge variant="secondary" data-testid="monitor-summary-active">
              {t('monitor.summary.active', { count: summary.active })}
            </Badge>
            {summary.attention > 0 && (
              <span
                className="inline-flex h-5 items-center rounded-full bg-[color-mix(in_srgb,var(--warning-color)_16%,transparent)] px-2 text-xs font-medium text-[var(--warning-color)]"
                data-testid="monitor-summary-attention"
              >
                {t('monitor.summary.attention', { count: summary.attention })}
              </span>
            )}
            {summary.error > 0 && (
              <span
                className="inline-flex h-5 items-center rounded-full bg-[color-mix(in_srgb,var(--error-color)_16%,transparent)] px-2 text-xs font-medium text-[var(--error-color)]"
                data-testid="monitor-summary-error"
              >
                {t('monitor.summary.error', { count: summary.error })}
              </span>
            )}
            <Badge variant="outline">
              {t('monitor.summary.running', { count: summary.running })}
            </Badge>
            {summary.background > 0 && (
              <Badge variant="outline">
                {t('monitor.summary.background', { count: summary.background })}
              </Badge>
            )}
          </div>

          <div className="ms-auto flex flex-wrap items-center gap-1.5">
            {viewMode !== 'attention' && (
              <Button
                type="button"
                size="xs"
                variant={includeIdle ? 'secondary' : 'outline'}
                aria-pressed={includeIdle}
                className="min-h-11 px-2.5 sm:min-h-7"
                data-testid="monitor-toggle-idle"
                onClick={() => setIncludeIdle((prev) => !prev)}
              >
                {includeIdle ? t('monitor.hideIdle') : t('monitor.showIdle')}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={refreshing}
              className="min-h-11 px-2.5 sm:min-h-7"
              data-testid="monitor-refresh"
              onClick={() => void handleRefresh()}
            >
              <RefreshCwIcon
                className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{t('monitor.refresh')}</span>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label={t('monitor.title')}
          >
            {viewTabs.map((tab) => {
              const active = viewMode === tab.id;
              return (
                <Button
                  key={tab.id}
                  type="button"
                  size="xs"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className="min-h-11 px-2.5 sm:min-h-7"
                  data-testid={`monitor-view-${tab.id}`}
                  onClick={() => {
                    setViewMode(tab.id);
                    if (tab.id !== 'lineage') {
                      setFocusedLineageRootId(null);
                    }
                  }}
                >
                  <span>{tab.label}</span>
                  {tab.count !== undefined && (
                    <span className="ms-1 rounded-full bg-background/20 px-1.5 text-[10px] tabular-nums">
                      {tab.count}
                    </span>
                  )}
                </Button>
              );
            })}
          </div>

          <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
            <SearchIcon
              className="pointer-events-none absolute top-1/2 start-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={t('monitor.searchPlaceholder')}
              aria-label={t('monitor.searchPlaceholder')}
              data-testid="monitor-search-input"
              className="h-11 ps-8 pe-8 text-sm sm:h-8"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label={t('monitor.searchClear')}
                className="absolute top-1/2 end-0 inline-flex size-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground sm:end-1.5 sm:size-6"
                onClick={() => setSearchQuery('')}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {onOpenSplit && (
            <div className="flex flex-wrap items-center gap-1.5 ms-auto">
              {selectedSplitIds.length > 0 ? (
                <>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('monitor.split.selectedCount', {
                      count: selectedSplitIds.length,
                      max: MAX_SPLIT_PANES,
                    })}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    className="min-h-11 px-2.5 sm:min-h-7"
                    data-testid="monitor-open-selected-split"
                    onClick={() =>
                      onOpenSplit(selectedSplitIds.slice(0, MAX_SPLIT_PANES))
                    }
                  >
                    <Columns2Icon className="size-3.5" aria-hidden="true" />
                    <span>
                      {t('monitor.split.openSelected', {
                        count: selectedSplitIds.length,
                      })}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="min-h-11 px-2 sm:min-h-7"
                    onClick={() => setSelectedSplitIds([])}
                  >
                    {t('monitor.split.clearSelection')}
                  </Button>
                </>
              ) : (
                topSplitIds.length > 0 && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="min-h-11 px-2.5 sm:min-h-7"
                    data-testid="monitor-open-top-split"
                    title={t('monitor.split.limitHint', {
                      max: MAX_SPLIT_PANES,
                    })}
                    onClick={() => onOpenSplit(topSplitIds)}
                  >
                    <Columns2Icon className="size-3.5" aria-hidden="true" />
                    <span>
                      {t('monitor.split.openTop', {
                        count: topSplitIds.length,
                      })}
                    </span>
                  </Button>
                )
              )}
            </div>
          )}
        </div>

        {viewMode === 'lineage' && focusedRootLabel && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs"
            data-testid="monitor-lineage-focus-bar"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <GitForkIcon className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">
                {t('monitor.lineage.focusNotice', { name: focusedRootLabel })}
              </span>
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="min-h-11 sm:min-h-7"
              onClick={() => setFocusedLineageRootId(null)}
            >
              {t('monitor.lineage.clearFocus')}
            </Button>
          </div>
        )}

        {(actionError || error) && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 rounded-lg border border-[color-mix(in_srgb,var(--error-color)_45%,transparent)] bg-[color-mix(in_srgb,var(--error-color)_10%,transparent)] px-3 py-2 text-xs text-[var(--error-color)]"
          >
            <span>
              {actionError ?? error?.message ?? t('monitor.loadError')}
            </span>
            {actionError && (
              <button
                type="button"
                className="inline-flex size-6 items-center justify-center rounded hover:bg-background/30"
                aria-label={t('common.close')}
                onClick={() => setActionError(null)}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-5">
        {loading && allCards.length === 0 ? (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
            {Array.from({ length: 8 }).map((_, index) => (
              <div
                key={index}
                className="h-32 animate-pulse rounded-xl border border-border bg-muted/40"
              />
            ))}
          </div>
        ) : visibleCards.length === 0 &&
          !(
            viewMode === 'lineage' &&
            lineageGroups &&
            lineageGroups.clusters.length > 0
          ) ? (
          <div
            className="mx-auto flex max-w-md flex-col items-center justify-center gap-2 py-14 text-center"
            data-testid="monitor-empty-state"
          >
            <p className="text-sm font-medium text-foreground">
              {searchQuery.trim()
                ? t('monitor.empty.filteredTitle')
                : viewMode === 'attention'
                  ? t('monitor.empty.attentionTitle')
                  : t('monitor.empty.activeTitle')}
            </p>
            <p className="text-xs text-muted-foreground">
              {searchQuery.trim()
                ? t('monitor.empty.filteredBody')
                : viewMode === 'attention'
                  ? t('monitor.empty.attentionBody')
                  : t('monitor.empty.activeBody')}
            </p>
            {!searchQuery.trim() &&
              viewMode !== 'attention' &&
              !includeIdle &&
              summary.idle > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="mt-2 min-h-11 sm:min-h-8"
                  onClick={() => setIncludeIdle(true)}
                >
                  {t('monitor.empty.showIdleAction')}
                </Button>
              )}
          </div>
        ) : viewMode === 'workspace' ? (
          <div className="space-y-4" data-testid="monitor-workspace-groups">
            {workspaceGroups.map((group) => (
              <section
                key={group.key}
                className="space-y-2"
                data-testid="monitor-workspace-group"
                data-workspace-key={group.key}
              >
                <div className="flex items-center justify-between gap-2 border-b border-border/70 pb-1.5">
                  <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
                    <FolderClosedIcon
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span
                      className="truncate"
                      title={group.workspaceCwd || group.label}
                    >
                      {group.label}
                    </span>
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {t('monitor.workspace.groupCount', {
                      total: group.cards.length,
                      attention: group.attentionCount,
                    })}
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                  {group.cards.map((card) => renderCard(card, false))}
                </div>
              </section>
            ))}
          </div>
        ) : viewMode === 'lineage' && lineageGroups ? (
          <div className="space-y-4" data-testid="monitor-lineage-groups">
            {lineageGroups.clusters.map((cluster) => (
              <section
                key={cluster.rootId}
                className="space-y-2.5 rounded-xl border border-border bg-muted/20 p-3"
                data-testid="monitor-lineage-cluster"
                data-lineage-root={cluster.rootId}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <GitForkIcon
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    {cluster.parentCard ? (
                      <button
                        type="button"
                        className="truncate text-sm font-semibold text-foreground hover:underline"
                        onClick={() => handleOpenCard(cluster.parentCard!)}
                      >
                        {cluster.rootLabel}
                      </button>
                    ) : (
                      <span className="truncate text-sm font-semibold text-foreground">
                        {t('monitor.lineage.parentMissing', {
                          id: cluster.rootId.slice(0, 8),
                        })}
                      </span>
                    )}
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('monitor.lineage.clusterSummary', {
                      active: cluster.activeCount,
                      attention: cluster.attentionCount,
                      total: cluster.totalCount,
                    })}
                  </span>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {cluster.parentCard && renderCard(cluster.parentCard)}
                  {cluster.children.map((child) => renderCard(child))}
                </div>
              </section>
            ))}

            {lineageGroups.independent.length > 0 && (
              <section className="space-y-2">
                <h2 className="text-xs font-semibold text-muted-foreground">
                  {t('monitor.lineage.independent')}
                </h2>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                  {lineageGroups.independent.map((card) => renderCard(card))}
                </div>
              </section>
            )}
          </div>
        ) : (
          <div
            className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5"
            data-testid="monitor-card-grid"
          >
            {visibleCards.map((card) => renderCard(card))}
          </div>
        )}
      </div>
    </div>
  );
}
