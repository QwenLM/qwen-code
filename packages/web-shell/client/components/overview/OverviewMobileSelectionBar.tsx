/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import styles from './OverviewMobileSelectionBar.module.css';

export interface OverviewMobileSelectionBarProps {
  readonly selectedCount: number;
  readonly hiddenSelectedCount: number;
  readonly selectableCount: number;
  readonly allSelected: boolean;
  readonly onCancel: () => void;
  readonly onSelectAll: () => void;
  readonly onClearAll: () => void;
}

export function OverviewMobileSelectionBar({
  selectedCount,
  hiddenSelectedCount,
  selectableCount,
  allSelected,
  onCancel,
  onSelectAll,
  onClearAll,
}: OverviewMobileSelectionBarProps) {
  const { t } = useI18n();
  return (
    <div
      className={styles.selectionBar}
      role="toolbar"
      aria-label={t('sessionsOverview.mobile.selectionBar')}
      data-web-shell-overview-mobile-selection-bar
    >
      <Button
        type="button"
        variant="ghost"
        className={styles.cancelButton}
        aria-label={t('sessionsOverview.mobile.cancelSelection')}
        title={t('sessionsOverview.mobile.cancelSelection')}
        data-web-shell-overview-mobile-selection-cancel
        onClick={onCancel}
      >
        <XIcon size={18} aria-hidden="true" />
      </Button>
      <div className={styles.info}>
        <span
          className={styles.countText}
          data-web-shell-overview-mobile-selection-count
        >
          {t('sessionsOverview.mobile.selectedCount', {
            count: selectedCount,
          })}
        </span>
        {selectedCount > 0 && hiddenSelectedCount > 0 && (
          <span
            className={styles.hiddenText}
            data-web-shell-overview-mobile-selection-hidden
            data-web-shell-overview-mobile-selection-hidden-count={
              hiddenSelectedCount
            }
          >
            {t('sessionsOverview.mobile.selectedHiddenCollapsed', {
              count: hiddenSelectedCount,
            })}
          </span>
        )}
      </div>
      <Button
        type="button"
        variant="outline"
        className={styles.selectAllButton}
        aria-pressed={allSelected}
        disabled={selectableCount === 0}
        data-web-shell-overview-mobile-select-all
        onClick={allSelected ? onClearAll : onSelectAll}
      >
        {allSelected
          ? t('sessionsOverview.mobile.clearSelection')
          : t('sessionsOverview.mobile.selectAll')}
      </Button>
    </div>
  );
}
