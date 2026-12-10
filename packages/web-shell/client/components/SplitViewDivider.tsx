/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import styles from './SplitViewDivider.module.css';

export interface SplitViewDividerProps {
  leftLabel: string;
  rightLabel: string;
  /** Left pane's share of the adjacent pair, 0–100 integer for aria-valuenow. */
  leftPercent: number;
  onResizeStart: () => void;
  onResize: (totalDeltaPx: number) => void;
  onResizeEnd: () => void;
  onNudge: (direction: -1 | 1) => void;
  onReset: () => void;
}

function isRtlElement(element: HTMLElement | null): boolean {
  if (element && typeof window !== 'undefined' && window.getComputedStyle) {
    const dir = window.getComputedStyle(element).direction;
    if (dir === 'rtl' || dir === 'ltr') return dir === 'rtl';
  }
  return (
    typeof document !== 'undefined' && document.documentElement.dir === 'rtl'
  );
}

export function SplitViewDivider({
  leftLabel,
  rightLabel,
  leftPercent,
  onResizeStart,
  onResize,
  onResizeEnd,
  onNudge,
  onReset,
}: SplitViewDividerProps) {
  const { t } = useI18n();
  const [dragging, setDragging] = useState(false);
  const dividerRef = useRef<HTMLDivElement | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const callbacksRef = useRef({ onResize, onResizeEnd });
  callbacksRef.current = { onResize, onResizeEnd };

  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    },
    [],
  );

  const label = t('splitView.resizePanes', {
    left: leftLabel,
    right: rightLabel,
  });

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    cleanupRef.current?.();

    const element = dividerRef.current;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const sign = isRtlElement(element) ? -1 : 1;

    setDragging(true);
    onResizeStart();

    try {
      element?.setPointerCapture?.(pointerId);
    } catch {
      // jsdom or synthetic pointer events without an active pointer
    }

    const onMove = (moveEvent: PointerEvent) => {
      callbacksRef.current.onResize((moveEvent.clientX - startX) * sign);
    };

    const finish = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      try {
        if (element?.hasPointerCapture?.(pointerId)) {
          element.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore
      }
      cleanupRef.current = null;
      setDragging(false);
      callbacksRef.current.onResizeEnd();
    };

    cleanupRef.current = finish;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const rtl = isRtlElement(dividerRef.current);
      const direction: -1 | 1 =
        event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : rtl ? -1 : 1;
      onNudge(direction);
    } else if (event.key === 'Home' || event.key === 'Enter') {
      event.preventDefault();
      onReset();
    }
  };

  return (
    <div
      ref={dividerRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.max(0, Math.min(100, Math.round(leftPercent)))}
      title={label}
      tabIndex={0}
      className={styles.divider}
      data-testid="split-view-divider"
      data-dragging={dragging ? '' : undefined}
      onPointerDown={handlePointerDown}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
    />
  );
}
