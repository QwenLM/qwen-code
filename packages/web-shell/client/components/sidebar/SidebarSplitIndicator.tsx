/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Columns2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { MAX_SPLIT_PANES } from '../../utils/splitUrl';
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
): SidebarSplitMenuState {
  const alreadyOpen = Boolean(splitSessionIds?.includes(sessionId));
  const atCapacity =
    (splitSessionIds?.length ?? 0) >= MAX_SPLIT_PANES && !alreadyOpen;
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

export interface SidebarSplitIndicatorProps {
  sessionId: string;
  splitSessionIds?: readonly string[];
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
  splitSessionIds,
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
    splitSessionIds.length < MAX_SPLIT_PANES
  ) {
    const addLabel = t('sidebar.addToSplitView');
    return (
      <button
        type="button"
        className={styles.quickAdd}
        data-testid="sidebar-split-quick-add"
        aria-label={addLabel}
        title={addLabel}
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
