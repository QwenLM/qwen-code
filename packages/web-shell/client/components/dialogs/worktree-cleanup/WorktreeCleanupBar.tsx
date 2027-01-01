/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SparklesIcon } from 'lucide-react';
import { useI18n } from '../../../i18n';
import {
  WORKTREE_GOVERNANCE_FILTERS,
  type WorktreeGovernanceCounts,
  type WorktreeGovernanceFilter,
} from './worktree-cleanup-model';
import styles from './WorktreeCleanup.module.css';

interface WorktreeCleanupBarProps {
  activeFilter: WorktreeGovernanceFilter;
  counts: WorktreeGovernanceCounts;
  scopeSafeCount: number;
  selectedSafeCount: number;
  visibleSafeCount: number;
  forceEligibleCount: number;
  allVisibleSafeSelected: boolean;
  busy: boolean;
  onFilterChange: (filter: WorktreeGovernanceFilter) => void;
  onSelectAllSafe: () => void;
  onClearSelection: () => void;
  onOpenWizard: () => void;
  onOpenForceWizard: () => void;
}

export function WorktreeCleanupBar({
  activeFilter,
  counts,
  scopeSafeCount,
  selectedSafeCount,
  visibleSafeCount,
  forceEligibleCount,
  allVisibleSafeSelected,
  busy,
  onFilterChange,
  onSelectAllSafe,
  onClearSelection,
  onOpenWizard,
  onOpenForceWizard,
}: WorktreeCleanupBarProps) {
  const { t } = useI18n();
  const cleanupTargetCount =
    selectedSafeCount > 0 ? selectedSafeCount : visibleSafeCount;

  return (
    <div className={styles.governanceBar} data-testid="worktree-governance-bar">
      <div
        className={styles.filterChips}
        role="group"
        aria-label={t('worktreeOps.filter.label')}
      >
        {WORKTREE_GOVERNANCE_FILTERS.map((filter) => {
          const active = activeFilter === filter;
          return (
            <button
              key={filter}
              type="button"
              className={`${styles.filterChip} ${active ? styles.filterChipActive : ''}`}
              aria-pressed={active}
              data-testid={`worktree-filter-${filter}`}
              title={
                filter === 'stale7d'
                  ? t('worktreeOps.filter.stale7dHint')
                  : undefined
              }
              onClick={() => onFilterChange(filter)}
            >
              <span>{t(`worktreeOps.filter.${filter}`)}</span>
              <span className={styles.filterCount}>{counts[filter]}</span>
            </button>
          );
        })}
      </div>

      <div className={styles.batchActions}>
        <span className={styles.selectionSummary}>
          {t('worktreeOps.select.summary', {
            selected: selectedSafeCount,
            safe: selectedSafeCount > 0 ? scopeSafeCount : visibleSafeCount,
          })}
        </span>
        <div className={styles.batchActionButtons}>
          {visibleSafeCount > 0 && !allVisibleSafeSelected && (
            <button
              type="button"
              className={styles.textAction}
              disabled={busy}
              onClick={onSelectAllSafe}
            >
              {t('worktreeOps.select.selectAllSafe')}
            </button>
          )}
          {selectedSafeCount > 0 && (
            <button
              type="button"
              className={styles.textAction}
              disabled={busy}
              onClick={onClearSelection}
            >
              {t('worktreeOps.select.clear')}
            </button>
          )}
          <button
            type="button"
            className={styles.safeCleanupButton}
            data-testid="worktree-safe-cleanup-trigger"
            disabled={busy || cleanupTargetCount === 0}
            onClick={onOpenWizard}
          >
            <SparklesIcon size={13} aria-hidden="true" />
            <span>
              {selectedSafeCount > 0
                ? t('worktreeOps.action.removeSelected', {
                    count: selectedSafeCount,
                  })
                : t('worktreeOps.action.safeRemove', {
                    count: visibleSafeCount,
                  })}
            </span>
          </button>
          {forceEligibleCount > 0 && (
            <button
              type="button"
              className={styles.forceCleanupButton}
              data-testid="worktree-force-cleanup-trigger"
              disabled={busy}
              title={t('worktreeOps.action.forceRemoveHint')}
              onClick={onOpenForceWizard}
            >
              {t('worktreeOps.action.forceRemove', {
                count: forceEligibleCount,
              })}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
