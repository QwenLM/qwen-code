/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LayersIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { OverviewSidePanelToggle } from './OverviewSideSessionPane';
import { STATUS_FILTERS, type SessionOverviewFilter } from './overview-model';
import panelStyles from '../SessionOverviewPanel.module.css';

export interface OverviewDesktopFilterBarProps {
  statusFilter: SessionOverviewFilter;
  onStatusFilterChange: (filter: SessionOverviewFilter) => void;
  filterCounts: Record<SessionOverviewFilter, number>;
  groupByParent: boolean;
  onGroupByParentChange: () => void;
  isManagedOnly: boolean;
  sidePanelSupported: boolean;
  sidePanelEnabled: boolean;
  onToggleSidePanel: () => void;
}

export function OverviewDesktopFilterBar({
  statusFilter,
  onStatusFilterChange,
  filterCounts,
  groupByParent,
  onGroupByParentChange,
  isManagedOnly,
  sidePanelSupported,
  sidePanelEnabled,
  onToggleSidePanel,
}: OverviewDesktopFilterBarProps) {
  const { t } = useI18n();
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 ${panelStyles.touchControlBar ?? ''}`}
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
            onClick={() => onStatusFilterChange(filter)}
          >
            {t(`sessionsOverview.filter.${filter}`)}
            <span className="text-xs text-muted-foreground tabular-nums">
              {filterCounts[filter]}
            </span>
          </Button>
        ))}
      </div>
      {!isManagedOnly && (
        <div className="flex flex-wrap items-center gap-1.5">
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
          {sidePanelSupported && (
            <OverviewSidePanelToggle
              enabled={sidePanelEnabled}
              onToggle={onToggleSidePanel}
            />
          )}
        </div>
      )}
    </div>
  );
}
