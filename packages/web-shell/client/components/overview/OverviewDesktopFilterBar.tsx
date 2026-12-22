/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import {
  FunnelIcon,
  GitPullRequestIcon,
  LayersIcon,
  ListTreeIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  STATUS_FILTERS,
  type OverviewPrSubFilter,
  type SessionOverviewFilter,
} from './overview-model';
import {
  OverviewPrSubFilterBar,
  type OverviewPrSubFilterState,
} from './OverviewPrSubFilterBar';
import panelStyles from '../SessionOverviewPanel.module.css';

export interface OverviewDesktopFilterBarProps {
  statusFilter: SessionOverviewFilter;
  onStatusFilterChange: (filter: SessionOverviewFilter) => void;
  filterCounts: Record<SessionOverviewFilter, number>;
  prSub?: OverviewPrSubFilterState;
  prSubFilter?: OverviewPrSubFilter;
  onPrSubFilterChange?: (filter: OverviewPrSubFilter) => void;
  prSubFilterCounts?: Record<OverviewPrSubFilter, number>;
  hasPrSessions?: boolean;
  groupByParent: boolean;
  onGroupByParentChange: () => void;
  groupByStack: boolean;
  onGroupByStackChange: () => void;
  stackOnly: boolean;
  onStackOnlyChange: () => void;
  isManagedOnly: boolean;
  managedOnlyHint?: string;
}

export function OverviewDesktopFilterBar({
  statusFilter,
  onStatusFilterChange,
  filterCounts,
  prSub,
  prSubFilter,
  onPrSubFilterChange,
  prSubFilterCounts,
  hasPrSessions,
  groupByParent,
  onGroupByParentChange,
  groupByStack,
  onGroupByStackChange,
  stackOnly,
  onStackOnlyChange,
  isManagedOnly,
  managedOnlyHint,
}: OverviewDesktopFilterBarProps) {
  const { t } = useI18n();
  const [prSubExpanded, setPrSubExpanded] = useState(false);
  const resolvedPrSubFilter = prSub?.value ?? prSubFilter ?? 'all';
  const resolvedOnPrSubChange = prSub?.setValue ?? onPrSubFilterChange;
  const resolvedPrSubCounts = prSub?.counts ?? prSubFilterCounts;
  const resolvedHasPrSessions = prSub?.hasPrSessions ?? hasPrSessions ?? false;
  const canShowPrSubFilter = Boolean(
    !isManagedOnly && resolvedOnPrSubChange && resolvedPrSubCounts,
  );
  const showPrSubToggle =
    canShowPrSubFilter &&
    statusFilter !== 'prAttention' &&
    resolvedHasPrSessions;
  const showPrSubBar =
    canShowPrSubFilter &&
    (statusFilter === 'prAttention' ||
      (resolvedHasPrSessions &&
        (prSubExpanded || resolvedPrSubFilter !== 'all')));
  return (
    <div className="flex flex-col gap-1.5">
      <div
        className={`flex flex-wrap items-center justify-between gap-2 ${panelStyles.touchControlBar ?? ''}`}
        data-web-shell-overview-status-row
      >
        <div
          className="flex flex-wrap items-center gap-1"
          role="group"
          aria-label={t('sessionsOverview.statusFilter')}
        >
          {STATUS_FILTERS.map((filter) => (
            <Button
              key={filter}
              type="button"
              size="sm"
              variant={statusFilter === filter ? 'secondary' : 'ghost'}
              aria-pressed={statusFilter === filter}
              data-web-shell-overview-filter={filter}
              onClick={() => {
                setPrSubExpanded(false);
                onStatusFilterChange(filter);
              }}
            >
              {t(`sessionsOverview.filter.${filter}`)}
              <span className="text-xs text-muted-foreground tabular-nums">
                {filterCounts[filter]}
              </span>
            </Button>
          ))}
        </div>
        {(!isManagedOnly || managedOnlyHint) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {managedOnlyHint && (
              <span
                className="text-xs text-muted-foreground"
                data-testid="overview-view-managed-hint"
              >
                {managedOnlyHint}
              </span>
            )}
            {!isManagedOnly && (
              <>
                {showPrSubToggle && (
                  <Button
                    type="button"
                    size="sm"
                    variant={
                      prSubExpanded || resolvedPrSubFilter !== 'all'
                        ? 'secondary'
                        : 'outline'
                    }
                    aria-pressed={
                      prSubExpanded || resolvedPrSubFilter !== 'all'
                    }
                    data-web-shell-overview-pr-subfilter-toggle
                    onClick={() => {
                      const next = !(
                        prSubExpanded || resolvedPrSubFilter !== 'all'
                      );
                      setPrSubExpanded(next);
                      if (!next && resolvedPrSubFilter !== 'all') {
                        resolvedOnPrSubChange?.('all');
                      }
                    }}
                  >
                    <GitPullRequestIcon data-icon="inline-start" />
                    {t('sessionsOverview.prSubFilter.toggle')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={groupByParent ? 'secondary' : 'outline'}
                  aria-pressed={groupByParent}
                  title={t('sessionsOverview.groupByParentHint')}
                  data-web-shell-overview-group-toggle
                  onClick={onGroupByParentChange}
                >
                  <LayersIcon data-icon="inline-start" />
                  {t('sessionsOverview.groupByParent')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={groupByStack ? 'secondary' : 'outline'}
                  aria-pressed={groupByStack}
                  title={t('sessionsOverview.groupByStackHint')}
                  data-web-shell-overview-stack-group-toggle
                  onClick={onGroupByStackChange}
                >
                  <ListTreeIcon data-icon="inline-start" />
                  {t('sessionsOverview.groupByStack')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={stackOnly ? 'secondary' : 'outline'}
                  aria-pressed={stackOnly}
                  title={t('sessionsOverview.stackOnlyHint')}
                  data-web-shell-overview-stack-only-toggle
                  onClick={onStackOnlyChange}
                >
                  <FunnelIcon data-icon="inline-start" />
                  {t('sessionsOverview.stackOnly')}
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {showPrSubBar && resolvedPrSubCounts && resolvedOnPrSubChange && (
        <OverviewPrSubFilterBar
          value={resolvedPrSubFilter}
          onChange={resolvedOnPrSubChange}
          counts={resolvedPrSubCounts}
        />
      )}
    </div>
  );
}
