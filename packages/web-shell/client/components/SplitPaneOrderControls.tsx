/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useId } from 'react';
import { ChevronLeft, ChevronRight, GripVertical } from 'lucide-react';
import { useI18n } from '../i18n';
import styles from './SplitPaneOrderControls.module.css';

export interface SplitPaneDragHandleProps {
  title: string;
  canMoveEarlier: boolean;
  canMoveLater: boolean;
  onMove: (direction: -1 | 1) => void;
  onDragStart?: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd?: (event: React.DragEvent<HTMLButtonElement>) => void;
}

export function SplitPaneDragHandle({
  title,
  canMoveEarlier,
  canMoveLater,
  onMove,
  onDragStart,
  onDragEnd,
}: SplitPaneDragHandleProps) {
  const { t } = useI18n();
  const hintId = useId();
  const label = t('splitView.dragPaneToReorder', { title });

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const isRtl =
      typeof window !== 'undefined' &&
      window.getComputedStyle?.(event.currentTarget).direction === 'rtl';
    const direction: -1 | 1 =
      event.key === 'ArrowLeft' ? (isRtl ? 1 : -1) : isRtl ? -1 : 1;
    if (direction === -1 && !canMoveEarlier) return;
    if (direction === 1 && !canMoveLater) return;
    event.preventDefault();
    event.stopPropagation();
    onMove(direction);
  };

  return (
    <>
      <span id={hintId} className="sr-only">
        {t('splitView.reorderHint')}
      </span>
      <button
        type="button"
        draggable
        className={styles.dragHandle}
        data-testid="pane-drag-handle"
        aria-label={label}
        aria-describedby={hintId}
        aria-keyshortcuts="ArrowLeft ArrowRight"
        title={label}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
      >
        <GripVertical size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </>
  );
}

export interface SplitPaneMoveButtonsProps {
  canMoveEarlier: boolean;
  canMoveLater: boolean;
  onMove: (direction: -1 | 1) => void;
}

export function SplitPaneMoveButtons({
  canMoveEarlier,
  canMoveLater,
  onMove,
}: SplitPaneMoveButtonsProps) {
  const { t } = useI18n();
  return (
    <span className={styles.moveGroup}>
      <button
        type="button"
        className={styles.moveButton}
        data-testid="pane-move-earlier"
        disabled={!canMoveEarlier}
        aria-label={t('splitView.movePaneEarlier')}
        title={t('splitView.movePaneEarlier')}
        onClick={() => onMove(-1)}
      >
        <ChevronLeft size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.moveButton}
        data-testid="pane-move-later"
        disabled={!canMoveLater}
        aria-label={t('splitView.movePaneLater')}
        title={t('splitView.movePaneLater')}
        onClick={() => onMove(1)}
      >
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </span>
  );
}
