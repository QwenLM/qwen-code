/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Columns2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
import type { SessionActionSheetItem } from './SessionActionSheet';
import styles from './SidebarSplitIndicator.module.css';

export interface SidebarSplitMenuState {
  disabled: boolean;
  disabledTitle: string | undefined;
}

/**
 * Shared disabled state and tooltip copy for the sidebar's "Add to Split View"
 * menu item (used by both the desktop DropdownMenu and mobile ActionSheet).
 */
export function getSidebarSplitMenuState(
  sessionId: string,
  isCurrent: boolean,
  splitSessionIds: readonly string[] | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
  pendingPaneCount = 0,
): SidebarSplitMenuState {
  const alreadyOpen = Boolean(splitSessionIds?.includes(sessionId));
  const atCapacity =
    (splitSessionIds?.length ?? 0) + pendingPaneCount >= MAX_SPLIT_PANES &&
    !alreadyOpen;
  const currentDisabled = isCurrent && !splitSessionIds;
  const disabledTitle = atCapacity
    ? t('sidebar.splitAtCapacity', { max: MAX_SPLIT_PANES })
    : alreadyOpen
      ? t('sidebar.splitAlreadyOpen')
      : currentDisabled
        ? t('sidebar.splitCurrentDisabled')
        : undefined;
  return {
    disabled: atCapacity || alreadyOpen || currentDisabled,
    disabledTitle,
  };
}

export interface SidebarSplitActionSheetParams {
  sessionId: string;
  isCurrent: boolean;
  busy: boolean;
  showSplit?: boolean;
  splitSessionIds: readonly string[] | undefined;
  pendingPaneCount?: number;
  onFocusSplitPane?: (sessionId: string) => void;
  onAddSessionToSplitView?: (sessionId: string) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Build touch ActionSheet items for Split View coordination:
 * - Sessions already in Split View expose a touch-friendly "Focus pane N" item
 *   so coarse-pointer users do not rely solely on tapping the compact badge.
 * - Preserves the existing "Add to Split View" item (including disabled state).
 */
export function buildSidebarSplitActionSheetItems({
  sessionId,
  isCurrent,
  busy,
  showSplit,
  splitSessionIds,
  pendingPaneCount,
  onFocusSplitPane,
  onAddSessionToSplitView,
  t,
}: SidebarSplitActionSheetParams): SessionActionSheetItem[] {
  const items: SessionActionSheetItem[] = [];
  const paneIndex = splitSessionIds ? splitSessionIds.indexOf(sessionId) : -1;
  if (paneIndex >= 0 && onFocusSplitPane) {
    items.push({
      key: 'split-focus',
      id: 'split',
      label: t('sidebar.focusSplitPane', { index: paneIndex + 1 }),
      disabled: busy,
      // Finish the sheet's close/focus restore before focusing the target pane.
      opensDialog: true,
      onSelect: () => onFocusSplitPane(sessionId),
    });
  }
  if (showSplit) {
    const splitMenu = getSidebarSplitMenuState(
      sessionId,
      isCurrent,
      splitSessionIds,
      t,
      pendingPaneCount,
    );
    items.push({
      id: 'split',
      label: t('sidebar.addToSplitView'),
      disabled: busy || splitMenu.disabled,
      disabledTitle: splitMenu.disabledTitle,
      onSelect: () => onAddSessionToSplitView?.(sessionId),
    });
  }
  return items;
}

export interface SidebarSplitIndicatorProps {
  sessionId: string;
  sessionLabel?: string;
  splitSessionIds?: readonly string[];
  pendingPaneCount?: number;
  canAddToSplit?: boolean;
  onFocusSplitPane?: (sessionId: string) => void;
  onAddToSplit?: (sessionId: string) => void;
}

/**
 * Compact split-view indicator rendered inside sidebar workspace session rows
 * while Split View is open:
 * - Sessions already open in Split View get a numbered pane badge (1..6);
 *   clicking focuses that pane without leaving Split View.
 * - Sessions not yet in Split View (while capacity remains) get a one-click
 *   add-to-split button without interfering with row click-to-open chat.
 */
export function SidebarSplitIndicator({
  sessionId,
  sessionLabel,
  splitSessionIds,
  pendingPaneCount = 0,
  canAddToSplit = false,
  onFocusSplitPane,
  onAddToSplit,
}: SidebarSplitIndicatorProps) {
  const { t } = useI18n();
  if (!splitSessionIds) return null;

  const paneIndex = splitSessionIds.indexOf(sessionId);
  if (paneIndex >= 0) {
    const displayIndex = paneIndex + 1;
    const label = t('sidebar.splitPaneBadge', { index: displayIndex });
    if (!onFocusSplitPane) {
      return (
        <span
          className={`${styles.badge} ${styles.badgeStatic}`}
          data-testid="sidebar-split-badge"
          data-web-shell-split-pane-index={String(displayIndex)}
          aria-label={label}
          title={label}
        >
          {displayIndex}
        </span>
      );
    }
    return (
      <button
        type="button"
        className={styles.badge}
        data-testid="sidebar-split-badge"
        data-web-shell-split-pane-index={String(displayIndex)}
        aria-label={label}
        title={label}
        onClick={(event) => {
          event.stopPropagation();
          onFocusSplitPane(sessionId);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation();
          }
        }}
      >
        {displayIndex}
      </button>
    );
  }

  if (
    canAddToSplit &&
    onAddToSplit &&
    splitSessionIds.length + pendingPaneCount < MAX_SPLIT_PANES
  ) {
    const addLabel = t('sidebar.addToSplitView');
    const accessibleLabel = sessionLabel
      ? `${addLabel} — ${sessionLabel}`
      : addLabel;
    return (
      <button
        type="button"
        className={styles.quickAdd}
        data-testid="sidebar-split-quick-add"
        aria-label={accessibleLabel}
        title={accessibleLabel}
        onClick={(event) => {
          event.stopPropagation();
          onAddToSplit(sessionId);
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation();
          }
        }}
      >
        <Columns2 size={13} strokeWidth={1.75} aria-hidden="true" />
      </button>
    );
  }

  return null;
}
