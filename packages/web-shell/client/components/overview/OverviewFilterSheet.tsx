/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useId, useRef, type Dispatch, type SetStateAction } from 'react';
import type { SortingState } from '@tanstack/react-table';
import { FunnelIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import { Label } from '../ui/label';
import { STATUS_FILTERS, type SessionOverviewFilter } from './overview-model';
import type { ModelRow } from './overview-model-switch';
import styles from './OverviewMobileToolbar.module.css';

export interface OverviewWorkspaceFilterOption {
  readonly cwd: string;
  readonly label: string;
}

export interface OverviewMobileModelFilter {
  readonly rows: readonly ModelRow[];
  readonly model: string;
  readonly channel: string;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly onModel: (value: string) => void;
  readonly onChannel: (value: string) => void;
  readonly onRefresh: () => void;
}

export interface OverviewActiveFilterState {
  readonly statusFilter: SessionOverviewFilter;
  readonly excludedWorkspaceCount: number;
  readonly model: string;
  readonly channel: string;
  readonly groupByParent: boolean;
  readonly groupByStack?: boolean;
  readonly stackOnly?: boolean;
  readonly sorting: SortingState;
  readonly workspaceFilterApplicable?: boolean;
  readonly modelFilterApplicable?: boolean;
  readonly localViewControlsApplicable?: boolean;
  readonly triageFilter?: string | null;
}

export function countActiveOverviewFilters({
  statusFilter,
  excludedWorkspaceCount,
  model,
  channel,
  groupByParent,
  groupByStack = false,
  stackOnly = false,
  sorting,
  workspaceFilterApplicable = true,
  modelFilterApplicable = true,
  localViewControlsApplicable = true,
  triageFilter = null,
}: OverviewActiveFilterState): number {
  let count = 0;
  if (statusFilter !== 'all') count += 1;
  if (triageFilter !== null) count += 1;
  if (workspaceFilterApplicable && excludedWorkspaceCount > 0) count += 1;
  if (modelFilterApplicable && model !== '') count += 1;
  if (modelFilterApplicable && channel !== '') count += 1;
  if (localViewControlsApplicable && (groupByParent || groupByStack)) {
    count += 1;
  }
  if (localViewControlsApplicable && stackOnly) count += 1;
  if (localViewControlsApplicable && sorting.length > 0) count += 1;
  return count;
}

export type OverviewSortMode = 'priority' | 'newest' | 'oldest';

export function getOverviewSortMode(
  sorting: SortingState,
): OverviewSortMode | 'custom' {
  if (sorting.length === 0) return 'priority';
  if (sorting.length === 1 && sorting[0]?.id === 'updatedAt') {
    return sorting[0].desc ? 'newest' : 'oldest';
  }
  return 'custom';
}

export function sortingStateForMode(mode: OverviewSortMode): SortingState {
  switch (mode) {
    case 'priority':
      return [];
    case 'newest':
      return [{ id: 'updatedAt', desc: true }];
    case 'oldest':
      return [{ id: 'updatedAt', desc: false }];
  }
}

function collectModelOptions(
  rows: readonly ModelRow[],
  field: 'model' | 'channel',
  currentValue: string,
): string[] {
  const options = new Set([currentValue]);
  for (const row of rows) {
    if (row.current) options.add(row.current[field]);
  }
  options.delete('');
  return [...options].sort();
}

export interface OverviewFilterSheetProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly focusSection?: 'default' | 'status';
  readonly statusFilter: SessionOverviewFilter;
  readonly onStatusFilterChange: (filter: SessionOverviewFilter) => void;
  readonly filterCounts: Record<SessionOverviewFilter, number>;
  readonly filteredCount: number;
  readonly workspaceOptions: readonly OverviewWorkspaceFilterOption[];
  readonly excludedWorkspaceCwds: ReadonlySet<string>;
  readonly onExcludedWorkspaceCwdsChange: Dispatch<SetStateAction<Set<string>>>;
  readonly triageFilter?: string | null;
  readonly onClearTriageFilter?: () => void;
  readonly showSessionSections?: boolean;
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
}

export function OverviewFilterSheet({
  open,
  onOpenChange,
  focusSection = 'default',
  statusFilter,
  onStatusFilterChange,
  filterCounts,
  filteredCount,
  workspaceOptions,
  excludedWorkspaceCwds,
  onExcludedWorkspaceCwdsChange,
  triageFilter = null,
  onClearTriageFilter,
  showSessionSections = true,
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
}: OverviewFilterSheetProps) {
  const { t } = useI18n();
  const idPrefix = useId();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const statusSectionRef = useRef<HTMLElement | null>(null);

  const showWorkspaceSection = !isManagedOnly && workspaceOptions.length > 1;
  const showModelSection =
    showSessionSections && !isManagedOnly && Boolean(modelFilter);
  const showLocalViewSections = showSessionSections && !isManagedOnly;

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
    workspaceFilterApplicable: showWorkspaceSection,
    modelFilterApplicable: showModelSection,
    localViewControlsApplicable: showLocalViewSections,
  });

  const handleReset = () => {
    if (showSessionSections) {
      if (statusFilter !== 'all') onStatusFilterChange('all');
      if (triageFilter) onClearTriageFilter?.();
    }
    if (showWorkspaceSection && excludedWorkspaceCwds.size > 0) {
      onExcludedWorkspaceCwdsChange(new Set());
    }
    if (showLocalViewSections) {
      if (modelFilter && modelFilter.model !== '') modelFilter.onModel('');
      if (modelFilter && modelFilter.channel !== '') modelFilter.onChannel('');
      if (groupByParent) onGroupByParentChange(false);
      if (groupByStack) onGroupByStackChange?.(false);
      if (stackOnly) onStackOnlyChange?.(false);
      if (sorting.length > 0) onSortingChange([]);
    }
  };

  const sortMode = getOverviewSortMode(sorting);
  const modelOptions = modelFilter
    ? collectModelOptions(modelFilter.rows, 'model', modelFilter.model)
    : [];
  const channelOptions = modelFilter
    ? collectModelOptions(modelFilter.rows, 'channel', modelFilter.channel)
    : [];

  const groupingOptions = [
    {
      value: 'flat',
      label: t('sessionsOverview.mobile.groupFlat'),
      active: !groupByParent && !groupByStack,
      onSelect: () => {
        if (groupByParent) onGroupByParentChange(false);
        if (groupByStack) onGroupByStackChange?.(false);
      },
    },
    {
      value: 'parent',
      label: t('sessionsOverview.mobile.groupParent'),
      active: groupByParent,
      onSelect: () => onGroupByParentChange(true),
    },
    ...(onGroupByStackChange
      ? [
          {
            value: 'stack',
            label: t('sessionsOverview.groupByStack'),
            active: groupByStack,
            onSelect: () => onGroupByStackChange(true),
          },
        ]
      : []),
  ];

  const sortingOptions: ReadonlyArray<{
    readonly value: OverviewSortMode;
    readonly label: string;
  }> = [
    { value: 'priority', label: t('sessionsOverview.mobile.sortPriority') },
    { value: 'newest', label: t('sessionsOverview.mobile.sortNewest') },
    { value: 'oldest', label: t('sessionsOverview.mobile.sortOldest') },
  ];

  const allWorkspacesChecked =
    workspaceOptions.every(
      (option) => !excludedWorkspaceCwds.has(option.cwd),
    ) ||
    (workspaceOptions.some(
      (option) => !excludedWorkspaceCwds.has(option.cwd),
    ) &&
      'indeterminate');

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      shouldScaleBackground={false}
    >
      <DrawerContent
        ref={contentRef}
        tabIndex={-1}
        aria-describedby={undefined}
        data-web-shell-overview-filter-sheet
        // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
        // so native vertical touch scrolling works inside the sheet on iOS/Android.
        style={{ touchAction: 'pan-y' }}
        className={`max-h-[85dvh]! ${styles.sheetContent}`}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (bodyRef.current) bodyRef.current.scrollTop = 0;
          if (focusSection === 'status' && statusSectionRef.current) {
            statusSectionRef.current.focus({ preventScroll: true });
          } else {
            contentRef.current?.focus({ preventScroll: true });
          }
        }}
      >
        <div className={styles.sheetHandle} aria-hidden="true" />
        <div className={styles.sheetHeader}>
          <DrawerTitle className={styles.sheetTitle}>
            {t('sessionsOverview.mobile.filters')}
          </DrawerTitle>
          <Button
            type="button"
            variant="ghost"
            className={styles.sheetHeaderAction}
            disabled={activeFilterCount === 0}
            data-web-shell-overview-filter-reset
            onClick={handleReset}
          >
            {t('sessionsOverview.mobile.resetFilters')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className={styles.sheetHeaderAction}
            aria-label={t('common.close')}
            onClick={() => onOpenChange(false)}
          >
            <XIcon aria-hidden="true" />
          </Button>
        </div>

        <div
          ref={bodyRef}
          className={styles.sheetBody}
          data-vaul-no-drag
          data-web-shell-overview-filter-sheet-body
        >
          {showSessionSections && (
            <section
              ref={statusSectionRef}
              tabIndex={-1}
              className={styles.sheetSection}
              aria-label={t('sessionsOverview.mobile.sectionStatus')}
              data-web-shell-overview-sheet-section="status"
            >
              <h3 className={styles.sheetSectionTitle}>
                {t('sessionsOverview.mobile.sectionStatus')}
              </h3>
              <div
                className={styles.statusGrid}
                role="group"
                aria-label={t('sessionsOverview.statusFilter')}
              >
                {STATUS_FILTERS.map((filter) => (
                  <Button
                    key={filter}
                    type="button"
                    variant={statusFilter === filter ? 'secondary' : 'outline'}
                    className={styles.statusOptionButton}
                    aria-pressed={statusFilter === filter}
                    data-web-shell-overview-sheet-status={filter}
                    onClick={() => onStatusFilterChange(filter)}
                  >
                    <span className={styles.statusOptionLabel}>
                      {t(`sessionsOverview.filter.${filter}`)}
                    </span>
                    <span className={styles.quickFilterCount}>
                      {filterCounts[filter]}
                    </span>
                  </Button>
                ))}
              </div>
            </section>
          )}

          {showWorkspaceSection && (
            <section
              className={styles.sheetSection}
              aria-label={t('sessionsOverview.workspaceFilter')}
              data-web-shell-overview-sheet-section="workspace"
            >
              <h3 className={styles.sheetSectionTitle}>
                {t('sessionsOverview.workspaceFilter')}
              </h3>
              <div className={styles.workspaceList}>
                <Label
                  htmlFor={`${idPrefix}-workspace-all`}
                  className={styles.workspaceRow}
                >
                  <Checkbox
                    id={`${idPrefix}-workspace-all`}
                    checked={allWorkspacesChecked}
                    onCheckedChange={(checked) =>
                      onExcludedWorkspaceCwdsChange(
                        checked === true
                          ? new Set()
                          : new Set(workspaceOptions.map(({ cwd }) => cwd)),
                      )
                    }
                  />
                  <span className={styles.workspaceLabel}>
                    {t('sessionsOverview.allWorkspaces')}
                  </span>
                </Label>
                {workspaceOptions.map((option, index) => {
                  const id = `${idPrefix}-workspace-${index}`;
                  return (
                    <Label
                      key={option.cwd}
                      htmlFor={id}
                      className={styles.workspaceRow}
                    >
                      <Checkbox
                        id={id}
                        checked={!excludedWorkspaceCwds.has(option.cwd)}
                        onCheckedChange={(checked) => {
                          onExcludedWorkspaceCwdsChange((current) => {
                            const next = new Set(current);
                            if (checked === true) next.delete(option.cwd);
                            else next.add(option.cwd);
                            return next;
                          });
                        }}
                      />
                      <span className={styles.workspaceLabel}>
                        {option.label}
                      </span>
                    </Label>
                  );
                })}
              </div>
            </section>
          )}

          {showModelSection && modelFilter && (
            <section
              className={styles.sheetSection}
              aria-label={t('sessionsOverview.mobile.sectionModel')}
              data-web-shell-overview-sheet-section="model"
            >
              <h3 className={styles.sheetSectionTitle}>
                {t('sessionsOverview.mobile.sectionModel')}
              </h3>
              <div className={styles.modelControlsStack}>
                <select
                  className={styles.sheetSelect}
                  aria-label={t('sessionsOverview.model.all')}
                  data-web-shell-overview-sheet-model
                  value={modelFilter.model}
                  onChange={(event) => modelFilter.onModel(event.target.value)}
                >
                  <option value="">{t('sessionsOverview.model.all')}</option>
                  {modelOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
                <select
                  className={styles.sheetSelect}
                  aria-label={t('sessionsOverview.model.channels')}
                  data-web-shell-overview-sheet-channel
                  value={modelFilter.channel}
                  onChange={(event) =>
                    modelFilter.onChannel(event.target.value)
                  }
                >
                  <option value="">
                    {t('sessionsOverview.model.channels')}
                  </option>
                  {channelOptions.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="outline"
                  className={styles.sheetActionButton}
                  disabled={modelFilter.disabled || modelFilter.loading}
                  data-web-shell-overview-sheet-refresh-models
                  onClick={modelFilter.onRefresh}
                >
                  {t(
                    modelFilter.loading
                      ? 'sessionsOverview.model.loading'
                      : 'sessionsOverview.model.refresh',
                  )}
                </Button>
              </div>
            </section>
          )}

          {showLocalViewSections && (
            <section
              className={styles.sheetSection}
              aria-label={t('sessionsOverview.mobile.sectionGrouping')}
              data-web-shell-overview-sheet-section="grouping"
            >
              <h3 className={styles.sheetSectionTitle}>
                {t('sessionsOverview.mobile.sectionGrouping')}
              </h3>
              <div
                className={styles.segmentedGroup}
                role="group"
                aria-label={t('sessionsOverview.mobile.sectionGrouping')}
              >
                {groupingOptions.map((option) => (
                  <Button
                    key={option.value}
                    type="button"
                    variant={option.active ? 'secondary' : 'ghost'}
                    className={styles.segmentedButton}
                    aria-pressed={option.active}
                    data-web-shell-overview-sheet-group={option.value}
                    onClick={option.onSelect}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
              {onStackOnlyChange && (
                <Button
                  type="button"
                  variant={stackOnly ? 'secondary' : 'outline'}
                  className="mt-2 w-full"
                  aria-pressed={stackOnly}
                  title={t('sessionsOverview.stackOnlyHint')}
                  data-web-shell-overview-sheet-stack-only
                  onClick={() => onStackOnlyChange(!stackOnly)}
                >
                  <FunnelIcon data-icon="inline-start" />
                  {t('sessionsOverview.stackOnly')}
                </Button>
              )}
            </section>
          )}

          {showLocalViewSections && (
            <section
              className={styles.sheetSection}
              aria-label={t('sessionsOverview.mobile.sectionSorting')}
              data-web-shell-overview-sheet-section="sorting"
            >
              <h3 className={styles.sheetSectionTitle}>
                {t('sessionsOverview.mobile.sectionSorting')}
              </h3>
              <div
                className={styles.segmentedGroup}
                role="group"
                aria-label={t('sessionsOverview.mobile.sectionSorting')}
              >
                {sortingOptions.map((option) => {
                  const active = sortMode === option.value;
                  return (
                    <Button
                      key={option.value}
                      type="button"
                      variant={active ? 'secondary' : 'ghost'}
                      className={styles.segmentedButton}
                      aria-pressed={active}
                      data-web-shell-overview-sheet-sort={option.value}
                      onClick={() =>
                        onSortingChange(sortingStateForMode(option.value))
                      }
                    >
                      {option.label}
                    </Button>
                  );
                })}
              </div>
            </section>
          )}

          {showLocalViewSections &&
            pageSize !== undefined &&
            pageSizes &&
            pageSizes.length > 0 &&
            onPageSizeChange && (
              <section
                className={styles.sheetSection}
                aria-label={t('sessionsOverview.mobile.sectionPageSize')}
                data-web-shell-overview-sheet-section="pageSize"
              >
                <h3 className={styles.sheetSectionTitle}>
                  {t('sessionsOverview.mobile.sectionPageSize')}
                </h3>
                <div
                  className={styles.segmentedGroup}
                  role="group"
                  aria-label={t('sessionsOverview.mobile.sectionPageSize')}
                >
                  {pageSizes.map((size) => {
                    const active = pageSize === size;
                    return (
                      <Button
                        key={size}
                        type="button"
                        variant={active ? 'secondary' : 'ghost'}
                        className={styles.segmentedButton}
                        aria-pressed={active}
                        data-web-shell-overview-sheet-page-size={size}
                        onClick={() => onPageSizeChange(size)}
                      >
                        {size}
                      </Button>
                    );
                  })}
                </div>
              </section>
            )}
        </div>

        <div className={styles.sheetFooter}>
          <Button
            type="button"
            className={styles.sheetApplyButton}
            data-web-shell-overview-filter-apply
            onClick={() => onOpenChange(false)}
          >
            {showSessionSections
              ? t('sessionsOverview.mobile.showSessions', {
                  count: filteredCount,
                })
              : t('common.done')}
          </Button>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
