/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Children,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import {
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import { useI18n } from '../../i18n';
import {
  readWorkingSectionExpanded,
  writeWorkingSectionExpanded,
} from './collapsedSessionSections';
import { SessionList } from './SessionList';
import styles from './WebShellSidebar.module.css';

export function useWorkingSectionExpanded(
  scopeId: string,
  enabled = true,
): {
  expanded: boolean;
  toggle: () => void;
} {
  const [expanded, setExpanded] = useState(() =>
    enabled ? readWorkingSectionExpanded(scopeId) : false,
  );
  useEffect(() => {
    if (!enabled) return;
    setExpanded(readWorkingSectionExpanded(scopeId));
  }, [enabled, scopeId]);
  const toggle = useCallback(() => {
    setExpanded((current) => {
      const next = !current;
      writeWorkingSectionExpanded(scopeId, next);
      return next;
    });
  }, [scopeId]);
  return { expanded, toggle };
}

export interface WorkingSessionsFoldProps {
  scopeId: string;
  count: number;
  itemCount?: number;
  /** Force the fold open (e.g. while a search filter is active) without writing to storage. */
  forceExpanded?: boolean;
  /** Optional controlled expansion state. When omitted, persisted internally by `scopeId`. */
  expanded?: boolean;
  onToggle?: () => void;
  /** Optional controlled preview slice count for callers tracking rendered rows. */
  visibleCount?: number;
  onVisibleCountChange?: (visibleCount: number) => void;
  focusedRootIndex?: number;
  limitSessions?: boolean;
  renderChildren?: (visibleCount: number) => ReactNode;
  children?: ReactNode;
}

export function WorkingSessionsFold({
  scopeId,
  count,
  itemCount,
  forceExpanded = false,
  expanded: controlledExpanded,
  onToggle: controlledOnToggle,
  visibleCount: controlledVisibleCount,
  onVisibleCountChange,
  focusedRootIndex = -1,
  limitSessions = true,
  renderChildren,
  children,
}: WorkingSessionsFoldProps) {
  const { t } = useI18n();
  const internal = useWorkingSectionExpanded(
    scopeId,
    controlledExpanded === undefined,
  );
  const baseExpanded = controlledExpanded ?? internal.expanded;
  const effectiveExpanded = baseExpanded || forceExpanded;
  const [internalVisibleCount, setInternalVisibleCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const visibleCount = controlledVisibleCount ?? internalVisibleCount;

  useEffect(() => {
    if (!effectiveExpanded) {
      if (controlledVisibleCount === undefined) {
        setInternalVisibleCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
      } else if (controlledVisibleCount !== SIDEBAR_SESSION_PREVIEW_LIMIT) {
        onVisibleCountChange?.(SIDEBAR_SESSION_PREVIEW_LIMIT);
      }
    }
  }, [controlledVisibleCount, effectiveExpanded, onVisibleCountChange]);

  if (count <= 0) return null;

  const items = Children.toArray(children);
  const total = itemCount ?? items.length;
  const effectiveVisibleCount = Math.max(
    visibleCount,
    focusedRootIndex >= 0 ? focusedRootIndex + 1 : 0,
  );
  const previewLimited =
    limitSessions && !forceExpanded && total > effectiveVisibleCount;
  const label = t('sidebar.workingSection');
  const handleToggle = () => {
    if (forceExpanded) return;
    if (controlledOnToggle) controlledOnToggle();
    else internal.toggle();
  };
  const handleShowMore = () => {
    const next = effectiveVisibleCount + SIDEBAR_SESSION_EXPAND_STEP;
    if (controlledVisibleCount === undefined) {
      setInternalVisibleCount(next);
    }
    onVisibleCountChange?.(next);
  };

  return (
    <section
      className={styles.sessionGroupSection}
      aria-label={label}
      data-web-shell-working-fold=""
      data-expanded={effectiveExpanded ? 'true' : 'false'}
    >
      <div className={styles.sessionGroupHeaderRow}>
        <button
          type="button"
          className={`${styles.sessionGroupHeader} ${styles.workingFoldHeader}`}
          data-focus-key="working-fold"
          aria-expanded={effectiveExpanded}
          disabled={forceExpanded}
          onClick={handleToggle}
        >
          <span
            className={`${styles.sessionGroupDot} ${styles.workingFoldDot}`}
            aria-hidden="true"
          />
          <span className={styles.sessionGroupTitle}>{label}</span>
          <span className={styles.sessionGroupCount}>· {count}</span>
          <span className={styles.sessionGroupChevron} aria-hidden="true">
            {effectiveExpanded ? (
              <ChevronDownIcon />
            ) : (
              <ChevronRightIcon className="rtl:-scale-x-100" />
            )}
          </span>
        </button>
      </div>
      {effectiveExpanded && (
        <SessionList className={styles.sessionGroupList}>
          {renderChildren
            ? renderChildren(previewLimited ? effectiveVisibleCount : total)
            : previewLimited
              ? items.slice(0, effectiveVisibleCount)
              : items}
          {previewLimited && (
            <button
              type="button"
              className={styles.showAllSessions}
              data-focus-key="working-show-more"
              onClick={handleShowMore}
            >
              {t('sidebar.showMoreSessions', {
                count: Math.min(
                  SIDEBAR_SESSION_EXPAND_STEP,
                  total - effectiveVisibleCount,
                ),
              })}
            </button>
          )}
        </SessionList>
      )}
    </section>
  );
}
