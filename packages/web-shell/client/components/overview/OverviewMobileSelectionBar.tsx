/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { RowSelectionState } from '@tanstack/react-table';
import { XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  getSessionIdentity,
  type OverviewDisplayRow,
  type SessionCard,
} from './overview-model';
import styles from './OverviewMobileSelectionBar.module.css';

export function useMobileSelectionMode({
  useMobileList,
  displayRows,
  filteredCards,
  selectedCards,
  selectedIdentityCount,
  setRowSelection,
  clearLocalSelection,
}: {
  readonly useMobileList: boolean;
  readonly displayRows: readonly OverviewDisplayRow[];
  readonly filteredCards: readonly SessionCard[];
  readonly selectedCards: readonly SessionCard[];
  readonly selectedIdentityCount: number;
  readonly setRowSelection: (next: RowSelectionState) => void;
  readonly clearLocalSelection: () => void;
}) {
  const [selectionMode, setSelectionMode] = useState(false);
  const autoEnteredSelectionRef = useRef(false);
  const activeSelectionMode = useMobileList && selectionMode;
  const exitSelectionMode = useCallback(() => {
    autoEnteredSelectionRef.current = false;
    setSelectionMode(false);
    clearLocalSelection();
  }, [clearLocalSelection]);
  useEffect(() => {
    if (!useMobileList && selectionMode) {
      if (autoEnteredSelectionRef.current) {
        autoEnteredSelectionRef.current = false;
        setSelectionMode(false);
        return;
      }
      exitSelectionMode();
    }
  }, [exitSelectionMode, selectionMode, useMobileList]);
  const enterSelectionMode = useCallback(() => {
    autoEnteredSelectionRef.current = false;
    clearLocalSelection();
    setSelectionMode(true);
  }, [clearLocalSelection]);
  const enterSelectionModeWithSelection = useCallback(
    (selection: RowSelectionState) => {
      autoEnteredSelectionRef.current = false;
      setRowSelection(selection);
      setSelectionMode(true);
    },
    [setRowSelection],
  );
  useLayoutEffect(() => {
    if (useMobileList && !selectionMode && selectedIdentityCount > 0) {
      autoEnteredSelectionRef.current = true;
      setSelectionMode(true);
    }
  }, [selectedIdentityCount, selectionMode, useMobileList]);
  const displayIdentities = useMemo(
    () => new Set(displayRows.map((row) => getSessionIdentity(row.card))),
    [displayRows],
  );
  const hiddenSelectedCount = selectedCards.filter(
    (card) => !displayIdentities.has(getSessionIdentity(card)),
  ).length;
  const allFilteredSelected =
    filteredCards.length > 0 && selectedIdentityCount === filteredCards.length;
  const selectAllFiltered = useCallback(() => {
    setRowSelection(
      Object.fromEntries(
        filteredCards.map((card) => [getSessionIdentity(card), true]),
      ),
    );
  }, [filteredCards, setRowSelection]);
  return {
    activeSelectionMode,
    enterSelectionMode,
    enterSelectionModeWithSelection,
    exitSelectionMode,
    hiddenSelectedCount,
    allFilteredSelected,
    selectAllFiltered,
  };
}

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
