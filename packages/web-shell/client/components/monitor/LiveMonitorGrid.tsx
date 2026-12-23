/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Columns2Icon,
  FolderClosedIcon,
  GitForkIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { LiveMonitorCardItem } from './LiveMonitorCardItem';
import {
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

const EMPTY_NOT_READY_CWDS: readonly string[] = [];

export interface LiveMonitorGridState {
  viewMode: LiveMonitorViewMode;
  includeIdle: boolean;
  focusedLineageRootId: string | null;
}

export const INITIAL_LIVE_MONITOR_GRID_STATE: LiveMonitorGridState = {
  viewMode: 'active',
  includeIdle: false,
  focusedLineageRootId: null,
};

export interface LiveMonitorGridProps {
  cards: readonly LiveMonitorCard[];
  /** Unfiltered session catalog for lineage, focus, and split-selection checks. */
  catalogCards?: readonly LiveMonitorCard[];
  loading?: boolean;
  error?: Error | null;
  notReadyCwds?: readonly string[];
  erroredCwds?: readonly string[];
  /** Host-owned search query; the overview toolbar owns the only search input. */
  searchQuery?: string;
  onOpenCard: (card: LiveMonitorCard) => void;
  onStopCard?: (card: LiveMonitorCard) => Promise<void>;
  canStopCard?: (card: LiveMonitorCard) => boolean;
  canControlTasks?: (card: LiveMonitorCard) => boolean;
  onOpenSplit?: (sessionIds: string[]) => void;
  compact?: boolean;
  state?: LiveMonitorGridState;
  onStateChange?: (state: LiveMonitorGridState) => void;
  onVisibleCardsChange?: (cards: readonly LiveMonitorCard[]) => void;
}

export function LiveMonitorGrid({
  cards,
  catalogCards,
  loading = false,
  error,
  notReadyCwds = EMPTY_NOT_READY_CWDS,
  erroredCwds = EMPTY_NOT_READY_CWDS,
  searchQuery = '',
  onOpenCard,
  onStopCard,
  canStopCard,
  canControlTasks,
  onOpenSplit,
  compact = false,
  state,
  onStateChange,
  onVisibleCardsChange,
}: LiveMonitorGridProps) {
  const { t } = useI18n();

  const [internalState, setInternalState] = useState<LiveMonitorGridState>(
    INITIAL_LIVE_MONITOR_GRID_STATE,
  );
  const gridState = state ?? internalState;
  const { viewMode, includeIdle, focusedLineageRootId } = gridState;
  const updateGridState = useCallback(
    (patch: Partial<LiveMonitorGridState>) => {
      const next = { ...(state ?? internalState), ...patch };
      if (!state) setInternalState(next);
      onStateChange?.(next);
    },
    [internalState, onStateChange, state],
  );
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

  const catalog = catalogCards ?? cards;
  const catalogEmpty = catalog.length === 0;
  const allCardsById = useMemo(
    () => new Map(catalog.map((card) => [card.sessionId, card] as const)),
    [catalog],
  );

  const summary = useMemo(() => summarizeLiveMonitorCounts(cards), [cards]);

  const visibleCards = useMemo(
    () =>
      filterLiveMonitorCards(cards, {
        viewMode,
        includeIdle,
        searchQuery,
      }),
    [cards, includeIdle, searchQuery, viewMode],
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

  const renderedCards = useMemo(() => {
    if (viewMode === 'workspace') {
      return workspaceGroups.flatMap((group) => group.cards);
    }
    if (viewMode === 'lineage' && lineageGroups) {
      return [
        ...lineageGroups.clusters.flatMap((cluster) => [
          ...(cluster.parentCard ? [cluster.parentCard] : []),
          ...cluster.children,
        ]),
        ...lineageGroups.independent,
      ];
    }
    return visibleCards;
  }, [lineageGroups, viewMode, visibleCards, workspaceGroups]);

  const visibleCardSignature = useMemo(
    () =>
      renderedCards
        .map(
          (card) =>
            `${card.isStandalone ? 'standalone' : 'workspace'}\0${card.workspaceCwd}\0${card.sessionId}`,
        )
        .join('\n'),
    [renderedCards],
  );
  const onVisibleCardsChangeRef = useRef(onVisibleCardsChange);
  onVisibleCardsChangeRef.current = onVisibleCardsChange;
  const reportedVisibleSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (reportedVisibleSignatureRef.current === visibleCardSignature) return;
    reportedVisibleSignatureRef.current = visibleCardSignature;
    onVisibleCardsChangeRef.current?.(renderedCards);
  }, [visibleCardSignature, renderedCards]);

  // Drop stale split selections if sessions disappear from the active catalog.
  useEffect(() => {
    setSelectedSplitIds((prev) => {
      const next = prev.filter((id) => allCardsById.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [allCardsById]);

  useEffect(() => {
    if (focusedLineageRootId && !allCardsById.has(focusedLineageRootId)) {
      updateGridState({ focusedLineageRootId: null });
    }
  }, [allCardsById, focusedLineageRootId, updateGridState]);

  const handleStopCard = useCallback(
    async (card: LiveMonitorCard) => {
      if (!onStopCard) return;
      if (cancellingIdsRef.current.has(card.sessionId)) return;
      cancellingIdsRef.current.add(card.sessionId);
      setActionError(null);
      setCancellingIds(new Set(cancellingIdsRef.current));
      try {
        await onStopCard(card);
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
    [onStopCard, t],
  );

  const handleFocusLineage = useCallback(
    (card: LiveMonitorCard) => {
      const rootId = resolveLineageRootId(card.sessionId, allCardsById);
      updateGridState({ focusedLineageRootId: rootId, viewMode: 'lineage' });
    },
    [allCardsById, updateGridState],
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
  const cardGridClass = compact
    ? 'grid grid-cols-1 gap-2.5 sm:grid-cols-2'
    : 'grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5';

  const showIdleToggle = viewMode !== 'attention' && viewMode !== 'background';
  const filtered = searchQuery.trim() !== '' || viewMode === 'background';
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
    {
      id: 'background',
      label: t('monitor.view.background'),
      count: summary.background,
    },
    { id: 'workspace', label: t('monitor.view.workspace') },
    { id: 'lineage', label: t('monitor.view.lineage') },
  ];

  const renderCard = (card: LiveMonitorCard, showWorkspaceLabel = true) => (
    <LiveMonitorCardItem
      key={card.sessionId}
      card={card}
      canControlTasks={card.hasBackgroundTasks && !!canControlTasks?.(card)}
      selectedForSplit={selectedSplitIds.includes(card.sessionId)}
      splitSelectionDisabled={splitSelectionFull}
      cancelling={cancellingIds.has(card.sessionId)}
      showWorkspaceLabel={showWorkspaceLabel}
      onToggleSplitSelect={onOpenSplit ? handleToggleSplitSelect : undefined}
      onOpen={onOpenCard}
      onStop={
        onStopCard && (!canStopCard || canStopCard(card))
          ? handleStopCard
          : undefined
      }
      onFocusLineage={handleFocusLineage}
    />
  );

  return (
    <div
      className="flex min-w-0 flex-col bg-background text-foreground"
      data-testid="live-monitor-grid"
    >
      <div className="shrink-0 space-y-2 border-b border-border pb-3">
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
          </div>

          <div className="ms-auto flex flex-wrap items-center gap-1.5">
            {showIdleToggle && (
              <Button
                type="button"
                size="xs"
                variant={includeIdle ? 'secondary' : 'outline'}
                aria-pressed={includeIdle}
                className="min-h-11 px-2.5 sm:min-h-7"
                data-testid="monitor-toggle-idle"
                onClick={() => updateGridState({ includeIdle: !includeIdle })}
              >
                {includeIdle ? t('monitor.hideIdle') : t('monitor.showIdle')}
              </Button>
            )}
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
                  onClick={() =>
                    updateGridState({
                      viewMode: tab.id,
                      ...(tab.id !== 'lineage'
                        ? { focusedLineageRootId: null }
                        : {}),
                    })
                  }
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

          {onOpenSplit && (
            <div className="ms-auto flex flex-wrap items-center gap-1.5">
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
              onClick={() => updateGridState({ focusedLineageRootId: null })}
            >
              {t('monitor.lineage.clearFocus')}
            </Button>
          </div>
        )}

        {(actionError || error || erroredCwds.length > 0) && (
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

      <div className="min-w-0 pt-3">
        {loading && catalogEmpty ? (
          <div className={cardGridClass}>
            {Array.from({ length: 8 }).map((_, index) => (
              <div
                key={index}
                className="h-32 animate-pulse rounded-xl border border-border bg-muted/40"
              />
            ))}
          </div>
        ) : visibleCards.length === 0 &&
          !(catalogEmpty && (loading || notReadyCwds.length > 0)) &&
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
              {filtered
                ? t('monitor.empty.filteredTitle')
                : viewMode === 'attention'
                  ? t('monitor.empty.attentionTitle')
                  : t('monitor.empty.activeTitle')}
            </p>
            <p className="text-xs text-muted-foreground">
              {filtered
                ? t('monitor.empty.filteredBody')
                : viewMode === 'attention'
                  ? t('monitor.empty.attentionBody')
                  : t('monitor.empty.activeBody')}
            </p>
            {!filtered &&
              showIdleToggle &&
              !includeIdle &&
              summary.idle > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="mt-2 min-h-11 sm:min-h-8"
                  onClick={() => updateGridState({ includeIdle: true })}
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
                <div className={cardGridClass}>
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
                        onClick={() => onOpenCard(cluster.parentCard!)}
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
                <div className={cardGridClass}>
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
                <div className={cardGridClass}>
                  {lineageGroups.independent.map((card) => renderCard(card))}
                </div>
              </section>
            )}
          </div>
        ) : (
          <div className={cardGridClass} data-testid="monitor-card-grid">
            {visibleCards.map((card) => renderCard(card))}
          </div>
        )}
      </div>
    </div>
  );
}
