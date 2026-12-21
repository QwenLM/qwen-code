/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { SortingState } from '@tanstack/react-table';
import {
  ActivityIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  FunnelIcon,
  ListChecksIcon,
  RefreshCwIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import { getDaemonResourceCopy } from '../dialogs/daemon-resource-copy';
import type {
  DaemonResourceHeadroom,
  ResourceHeadroomLevel,
} from '../sidebar/daemon-resource-headroom';
import type { DaemonResourceInspectTarget } from '../sidebar/DaemonResourcePills';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import type { SessionOverviewFilter } from './overview-model';
import {
  countActiveOverviewFilters,
  OverviewFilterSheet,
  type OverviewMobileModelFilter,
  type OverviewWorkspaceFilterOption,
} from './OverviewFilterSheet';
import styles from './OverviewMobileToolbar.module.css';

export const OVERVIEW_NARROW_MEDIA_QUERY = '(max-width: 767px)';

export const PRIMARY_MOBILE_STATUS_FILTERS: readonly SessionOverviewFilter[] = [
  'all',
  'attention',
  'running',
];

const RESOURCE_LEVEL_RANK: Record<ResourceHeadroomLevel, number> = {
  normal: 0,
  elevated: 1,
  warning: 2,
  critical: 3,
};

function pickResourceInspectTarget(
  headroom: DaemonResourceHeadroom,
): DaemonResourceInspectTarget {
  const loadRank = headroom.load
    ? RESOURCE_LEVEL_RANK[headroom.load.level]
    : -1;
  const overviewRank = Math.max(
    headroom.memory ? RESOURCE_LEVEL_RANK[headroom.memory.level] : -1,
    headroom.disk ? RESOURCE_LEVEL_RANK[headroom.disk.level] : -1,
  );
  return loadRank > overviewRank ? 'metrics' : 'overview';
}

function resourceToneClass(level: ResourceHeadroomLevel): string | undefined {
  switch (level) {
    case 'elevated':
      return styles.resourceElevated;
    case 'warning':
      return styles.resourceWarning;
    case 'critical':
      return styles.resourceCritical;
    default:
      return undefined;
  }
}

function buildResourceSummaryLabel(
  headroom: DaemonResourceHeadroom,
  language: WebShellLanguage,
): string {
  const copy = getDaemonResourceCopy(language);
  const details: string[] = [];
  if (headroom.load) details.push(copy.loadTooltip(headroom.load));
  if (headroom.memory) details.push(copy.memoryTooltip(headroom.memory));
  if (headroom.disk) details.push(copy.diskTooltip(headroom.disk));
  return details.length > 0
    ? `${copy.groupLabel}: ${details.join(' · ')}`
    : copy.groupLabel;
}

export interface OverviewMobileToolbarProps {
  readonly searchQuery: string;
  readonly onSearchQueryChange: (value: string) => void;
  readonly statusFilter: SessionOverviewFilter;
  readonly onStatusFilterChange: (filter: SessionOverviewFilter) => void;
  readonly filterCounts: Record<SessionOverviewFilter, number>;
  readonly resultCount?: number;
  readonly triageFilter?: string | null;
  readonly onClearTriageFilter?: () => void;
  readonly showSessionSections?: boolean;
  readonly workspaceOptions: readonly OverviewWorkspaceFilterOption[];
  readonly excludedWorkspaceCwds: ReadonlySet<string>;
  readonly onExcludedWorkspaceCwdsChange: Dispatch<SetStateAction<Set<string>>>;
  readonly modelFilter?: OverviewMobileModelFilter;
  readonly groupByParent: boolean;
  readonly onGroupByParentChange: (enabled: boolean) => void;
  readonly groupByStack?: boolean;
  readonly onGroupByStackChange?: (enabled: boolean) => void;
  readonly stackOnly?: boolean;
  readonly onStackOnlyChange?: (enabled: boolean) => void;
  readonly sorting: SortingState;
  readonly onSortingChange: (next: SortingState) => void;
  readonly pageSize?: number;
  readonly pageSizes?: readonly number[];
  readonly onPageSizeChange?: (pageSize: number) => void;
  readonly isManagedOnly: boolean;
  readonly showQuickFilters?: boolean;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly onEnterSelectionMode?: () => void;
  readonly resourceHeadroom?: DaemonResourceHeadroom;
  readonly language: WebShellLanguage;
  readonly onInspectDaemonResource?: (
    target: DaemonResourceInspectTarget,
  ) => void;
  readonly viewSwitch?: ReactNode;
  readonly managedOnlyHint?: string;
}

export { countActiveOverviewFilters } from './OverviewFilterSheet';

export function OverviewMobileToolbar({
  searchQuery,
  onSearchQueryChange,
  statusFilter,
  onStatusFilterChange,
  filterCounts,
  resultCount,
  triageFilter = null,
  onClearTriageFilter,
  showSessionSections = true,
  workspaceOptions,
  excludedWorkspaceCwds,
  onExcludedWorkspaceCwdsChange,
  modelFilter,
  groupByParent,
  onGroupByParentChange,
  groupByStack = false,
  onGroupByStackChange,
  stackOnly = false,
  onStackOnlyChange,
  sorting,
  onSortingChange,
  pageSize,
  pageSizes,
  onPageSizeChange,
  isManagedOnly,
  showQuickFilters = true,
  refreshing,
  onRefresh,
  onEnterSelectionMode,
  resourceHeadroom,
  language,
  onInspectDaemonResource,
  viewSwitch,
  managedOnlyHint,
}: OverviewMobileToolbarProps) {
  const { t } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [focusSection, setFocusSection] = useState<'default' | 'status'>(
    'default',
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const activeFilterCount = countActiveOverviewFilters({
    statusFilter: showSessionSections ? statusFilter : 'all',
    triageFilter: showSessionSections ? triageFilter : null,
    excludedWorkspaceCount: excludedWorkspaceCwds.size,
    model: modelFilter?.model ?? '',
    channel: modelFilter?.channel ?? '',
    groupByParent,
    groupByStack,
    stackOnly,
    sorting,
    workspaceFilterApplicable: !isManagedOnly && workspaceOptions.length > 1,
    modelFilterApplicable:
      showSessionSections && !isManagedOnly && Boolean(modelFilter),
    localViewControlsApplicable: showSessionSections && !isManagedOnly,
  });

  const isSecondaryStatusActive =
    !PRIMARY_MOBILE_STATUS_FILTERS.includes(statusFilter);
  const filteredCount = resultCount ?? filterCounts[statusFilter];

  const openSheet = (section: 'default' | 'status') => {
    setFocusSection(section);
    setSheetOpen(true);
  };

  const resourceLabel =
    resourceHeadroom?.hasAny && onInspectDaemonResource
      ? buildResourceSummaryLabel(resourceHeadroom, language)
      : undefined;

  return (
    <div className={styles.toolbar} data-web-shell-overview-mobile-toolbar>
      <div className={styles.topRow}>
        <div className={styles.searchWrap}>
          <SearchIcon className={styles.searchIcon} aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            inputMode="search"
            enterKeyHint="search"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            placeholder={t('sessionsOverview.searchPlaceholder')}
            aria-label={t('sessionsOverview.searchPlaceholder')}
            data-web-shell-overview-mobile-search
            className={
              searchQuery.length > 0
                ? `${styles.searchInput} ${styles.searchInputWithClear}`
                : styles.searchInput
            }
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              className={styles.searchClearButton}
              aria-label={t('sessionsOverview.mobile.clearSearch')}
              data-web-shell-overview-mobile-search-clear
              onClick={() => {
                onSearchQueryChange('');
                searchInputRef.current?.focus();
              }}
            >
              <XIcon size={16} aria-hidden="true" />
            </button>
          )}
        </div>

        {viewSwitch}

        {resourceHeadroom?.hasAny &&
          onInspectDaemonResource &&
          resourceLabel && (
            <Button
              type="button"
              variant="outline"
              className={[
                styles.iconActionButton,
                resourceToneClass(resourceHeadroom.highestLevel),
              ]
                .filter(Boolean)
                .join(' ')}
              aria-label={resourceLabel}
              title={resourceLabel}
              data-web-shell-overview-mobile-resource
              data-daemon-resource-level={resourceHeadroom.highestLevel}
              onClick={() =>
                onInspectDaemonResource(
                  pickResourceInspectTarget(resourceHeadroom),
                )
              }
            >
              {resourceHeadroom.hasAttention ? (
                <AlertTriangleIcon size={16} aria-hidden="true" />
              ) : (
                <ActivityIcon size={16} aria-hidden="true" />
              )}
            </Button>
          )}

        <Button
          type="button"
          variant={activeFilterCount > 0 ? 'secondary' : 'outline'}
          className={[
            styles.iconActionButton,
            activeFilterCount > 0 ? styles.filterButtonActive : undefined,
          ]
            .filter(Boolean)
            .join(' ')}
          aria-label={
            activeFilterCount > 0
              ? t('sessionsOverview.mobile.filtersWithCount', {
                  count: activeFilterCount,
                })
              : t('sessionsOverview.mobile.filters')
          }
          title={t('sessionsOverview.mobile.filters')}
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          data-web-shell-overview-mobile-filter-trigger
          onClick={() => openSheet('default')}
        >
          <FunnelIcon size={16} aria-hidden="true" />
          {activeFilterCount > 0 && (
            <span
              className={styles.filterBadge}
              data-web-shell-overview-mobile-filter-count={activeFilterCount}
            >
              {activeFilterCount}
            </span>
          )}
        </Button>

        <Button
          type="button"
          variant="outline"
          className={styles.iconActionButton}
          disabled={refreshing}
          aria-label={t('sessionsOverview.refresh')}
          title={t('sessionsOverview.refresh')}
          data-web-shell-overview-mobile-refresh
          onClick={onRefresh}
        >
          {refreshing ? (
            <Spinner />
          ) : (
            <RefreshCwIcon size={16} aria-hidden="true" />
          )}
        </Button>

        {onEnterSelectionMode && (
          <Button
            type="button"
            variant="outline"
            className={styles.iconActionButton}
            aria-label={t('sessionsOverview.mobile.selectMode')}
            title={t('sessionsOverview.mobile.selectMode')}
            data-web-shell-overview-mobile-select-toggle
            onClick={onEnterSelectionMode}
          >
            <ListChecksIcon size={16} aria-hidden="true" />
          </Button>
        )}
      </div>

      {managedOnlyHint && (
        <div
          className={styles.managedHint}
          data-testid="overview-view-managed-hint"
        >
          {managedOnlyHint}
        </div>
      )}

      {showQuickFilters && (
        <div
          className={styles.quickFilterRow}
          role="group"
          aria-label={t('sessionsOverview.statusFilter')}
          data-web-shell-overview-mobile-quick-filters
        >
          {PRIMARY_MOBILE_STATUS_FILTERS.map((filter) => (
            <Button
              key={filter}
              type="button"
              variant={statusFilter === filter ? 'secondary' : 'ghost'}
              className={styles.quickFilterButton}
              aria-pressed={statusFilter === filter}
              data-web-shell-overview-filter={filter}
              onClick={() => onStatusFilterChange(filter)}
            >
              {t(`sessionsOverview.filter.${filter}`)}
              <span className={styles.quickFilterCount}>
                {filterCounts[filter]}
              </span>
            </Button>
          ))}

          <Button
            type="button"
            variant={isSecondaryStatusActive ? 'secondary' : 'outline'}
            className={styles.quickFilterButton}
            aria-pressed={isSecondaryStatusActive}
            aria-haspopup="dialog"
            aria-expanded={sheetOpen}
            data-web-shell-overview-filter={
              isSecondaryStatusActive ? statusFilter : undefined
            }
            data-web-shell-overview-mobile-more-status={
              isSecondaryStatusActive ? statusFilter : 'idle'
            }
            onClick={() => openSheet('status')}
          >
            {isSecondaryStatusActive ? (
              <>
                {t(`sessionsOverview.filter.${statusFilter}`)}
                <span className={styles.quickFilterCount}>
                  {filterCounts[statusFilter]}
                </span>
              </>
            ) : (
              t('sessionsOverview.mobile.moreStatuses')
            )}
            <ChevronDownIcon size={14} aria-hidden="true" />
          </Button>
        </div>
      )}

      <OverviewFilterSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        focusSection={focusSection}
        statusFilter={statusFilter}
        onStatusFilterChange={onStatusFilterChange}
        filterCounts={filterCounts}
        filteredCount={filteredCount}
        triageFilter={triageFilter}
        onClearTriageFilter={onClearTriageFilter}
        showSessionSections={showSessionSections}
        workspaceOptions={workspaceOptions}
        excludedWorkspaceCwds={excludedWorkspaceCwds}
        onExcludedWorkspaceCwdsChange={onExcludedWorkspaceCwdsChange}
        modelFilter={modelFilter}
        groupByParent={groupByParent}
        onGroupByParentChange={onGroupByParentChange}
        groupByStack={groupByStack}
        onGroupByStackChange={onGroupByStackChange}
        stackOnly={stackOnly}
        onStackOnlyChange={onStackOnlyChange}
        sorting={sorting}
        onSortingChange={onSortingChange}
        pageSize={pageSize}
        pageSizes={pageSizes}
        onPageSizeChange={onPageSizeChange}
        isManagedOnly={isManagedOnly}
      />
    </div>
  );
}
