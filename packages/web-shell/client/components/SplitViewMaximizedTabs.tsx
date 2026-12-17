/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, type KeyboardEvent } from 'react';
import { useI18n } from '../i18n';
import type { ChatPaneStatus } from './ChatPane';
import styles from './SplitView.module.css';

export interface SplitViewMaximizedTabItem {
  id: string;
  title: string;
  status: ChatPaneStatus;
  workspaceLabel?: string;
}

export interface SplitViewMaximizedTabsProps {
  items: readonly SplitViewMaximizedTabItem[];
  activeId: string;
  onSelect: (id: string) => void;
}

/**
 * Compact tab strip rendered below the Split View toolbar while a single pane
 * is maximized, letting users switch maximized panes in one click or arrow key
 * without restoring to the tiled layout first.
 */
export function SplitViewMaximizedTabs({
  items,
  activeId,
  onSelect,
}: SplitViewMaximizedTabsProps) {
  const { t } = useI18n();
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  if (items.length < 2) return null;

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    // Modified combos belong to the browser/OS (Ctrl+Home, Alt+Arrow history
    // navigation) and must not be turned into tab traversal.
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
      return;
    const dirAttr = event.currentTarget
      .closest('[dir]')
      ?.getAttribute('dir')
      ?.toLowerCase();
    const isRtl =
      dirAttr === 'rtl' ||
      (dirAttr !== 'ltr' &&
        getComputedStyle(event.currentTarget).direction === 'rtl');
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = isRtl
        ? (index - 1 + items.length) % items.length
        : (index + 1) % items.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = isRtl
        ? (index + 1) % items.length
        : (index - 1 + items.length) % items.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = items.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const target = items[nextIndex];
    if (!target) return;
    // Automatic activation: the roving tab stop is the selected tab, so moving
    // focus without selecting would park DOM focus on a tabIndex={-1} tab and
    // leave the strip with no reachable tab stop.
    onSelect(target.id);
    tabRefs.current.get(target.id)?.focus();
  };

  return (
    <div
      className={styles.maximizedTabStrip}
      role="tablist"
      aria-label={t('splitView.paneTabs')}
      data-testid="split-maximized-tabs"
    >
      {items.map((item, index) => {
        const selected = item.id === activeId;
        const statusLabel =
          item.status === 'error'
            ? t('splitView.paneStatusError')
            : item.status === 'approval'
              ? t('splitView.paneStatusApproval')
              : item.status === 'running'
                ? t('splitView.paneStatusRunning')
                : undefined;
        const dotClass =
          item.status === 'error'
            ? styles.tabStatusError
            : item.status === 'approval'
              ? styles.tabStatusApproval
              : styles.tabStatusRunning;
        const tooltip = item.workspaceLabel
          ? `${item.title} (${item.workspaceLabel})`
          : item.title;

        return (
          <button
            key={item.id}
            ref={(el) => {
              if (el) tabRefs.current.set(item.id, el);
              else tabRefs.current.delete(item.id);
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            className={`${styles.maximizedTab} ${
              selected ? styles.maximizedTabActive : ''
            }`.trim()}
            title={tooltip}
            data-pane-tab-id={item.id}
            onClick={() => onSelect(item.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {statusLabel && (
              <span
                className={`${styles.tabStatusDot} ${dotClass}`}
                data-pane-tab-status={item.status}
                aria-hidden="true"
              />
            )}
            <span className={styles.maximizedTabTitle}>{item.title}</span>
            {statusLabel && <span className="sr-only"> ({statusLabel})</span>}
          </button>
        );
      })}
    </div>
  );
}
