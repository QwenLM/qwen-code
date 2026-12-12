/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, GripVertical } from 'lucide-react';
import { useI18n } from '../i18n';
import styles from './SplitPaneOrderControls.module.css';

function useRestoreGripFocus(
  getGrip: () => HTMLButtonElement | null | undefined,
): () => void {
  const [focusTick, setFocusTick] = useState(0);
  const nextTickRef = useRef(0);
  const pendingTickRef = useRef(0);
  const getGripRef = useRef(getGrip);
  getGripRef.current = getGrip;

  useLayoutEffect(() => {
    if (focusTick === 0 || pendingTickRef.current !== focusTick) return;
    getGripRef.current()?.focus();
  }, [focusTick]);

  // Passive effects on displaced sibling panes (e.g. CodeMirror mount focus
  // under StrictMode Placement remounts) run after commit layout effects;
  // re-assert grip focus in a microtask once the passive-effect pass finishes,
  // then consume the request so later effect replays on this pane stay inert.
  useEffect(() => {
    if (focusTick === 0 || pendingTickRef.current !== focusTick) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || pendingTickRef.current !== focusTick) return;
      pendingTickRef.current = 0;
      getGripRef.current()?.focus();
    });
    return () => {
      cancelled = true;
    };
  }, [focusTick]);

  return () => {
    const next = nextTickRef.current + 1;
    nextTickRef.current = next;
    pendingTickRef.current = next;
    setFocusTick(next);
  };
}

export interface SplitPaneDragHandleProps {
  title: string;
  canMoveEarlier: boolean;
  canMoveLater: boolean;
  onMove: (direction: -1 | 1) => void;
  keyboardReorderEnabled?: boolean;
  onDragStart?: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd?: (event: React.DragEvent<HTMLButtonElement>) => void;
}

export function SplitPaneDragHandle({
  title,
  canMoveEarlier,
  canMoveLater,
  onMove,
  keyboardReorderEnabled = true,
  onDragStart,
  onDragEnd,
}: SplitPaneDragHandleProps) {
  const { t } = useI18n();
  const hintId = useId();
  const label = t('splitView.dragPaneToReorder', { title });
  const gripRef = useRef<HTMLButtonElement>(null);
  const scheduleGripFocus = useRestoreGripFocus(() => gripRef.current);

  const handleMove = (direction: -1 | 1) => {
    // The parent's reorder can blur the moved DOM node and disable its button
    // at a boundary, so focus the stable grip in the same batched commit.
    scheduleGripFocus();
    onMove(direction);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!keyboardReorderEnabled) return;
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
    handleMove(direction);
  };

  return (
    <>
      <span id={hintId} className="sr-only">
        {keyboardReorderEnabled ? t('splitView.reorderHint') : ''}
      </span>
      <button
        ref={gripRef}
        type="button"
        draggable
        className={styles.dragHandle}
        data-testid="pane-drag-handle"
        aria-label={label}
        aria-describedby={keyboardReorderEnabled ? hintId : undefined}
        aria-keyshortcuts={
          keyboardReorderEnabled ? 'ArrowLeft ArrowRight' : undefined
        }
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
  const moveGroupRef = useRef<HTMLSpanElement>(null);
  const scheduleGripFocus = useRestoreGripFocus(() =>
    moveGroupRef.current
      ?.closest('header')
      ?.querySelector<HTMLButtonElement>('[data-testid="pane-drag-handle"]'),
  );
  const handleMove = (direction: -1 | 1) => {
    scheduleGripFocus();
    onMove(direction);
  };
  return (
    <span ref={moveGroupRef} className={styles.moveGroup}>
      <button
        type="button"
        className={styles.moveButton}
        data-testid="pane-move-earlier"
        disabled={!canMoveEarlier}
        aria-label={t('splitView.movePaneEarlier')}
        title={t('splitView.movePaneEarlier')}
        onClick={() => handleMove(-1)}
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
        onClick={() => handleMove(1)}
      >
        <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </span>
  );
}
