/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import styles from './SplitViewDivider.module.css';

export interface SplitViewDividerProps {
  leftLabel: string;
  rightLabel: string;
  /** Left pane's share of the adjacent pair, 0–100 integer for aria-valuenow. */
  leftPercent: number;
  /** Return a resize token (or void) to start dragging; return `null` to refuse concurrent drags. */
  onResizeStart: () => number | null | void;
  onResize: (totalDeltaPx: number, resizeToken?: number) => void;
  onResizeEnd: (resizeToken?: number) => void;
  onNudge: (direction: -1 | 1) => void;
  onJumpExtreme: (extreme: 'min' | 'max') => void;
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
  onJumpExtreme,
  onReset,
}: SplitViewDividerProps) {
  const { t } = useI18n();
  const hintId = useId();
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
    dividerRef.current?.focus({ preventScroll: true });
    event.preventDefault();
    cleanupRef.current?.();

    const startResult = onResizeStart();
    if (startResult === null) return;
    const resizeToken =
      typeof startResult === 'number' ? startResult : undefined;

    const element = dividerRef.current;
    const activePointerId = event.pointerId;
    const startX = event.clientX;
    const sign = isRtlElement(element) ? -1 : 1;

    setDragging(true);

    try {
      element?.setPointerCapture?.(activePointerId);
    } catch {
      // jsdom or synthetic pointer events without an active pointer
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (
        activePointerId !== undefined &&
        moveEvent.pointerId !== undefined &&
        moveEvent.pointerId !== activePointerId
      ) {
        return;
      }
      callbacksRef.current.onResize(
        (moveEvent.clientX - startX) * sign,
        resizeToken,
      );
    };

    const detach = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        if (
          activePointerId !== undefined &&
          element?.hasPointerCapture?.(activePointerId)
        ) {
          element.releasePointerCapture(activePointerId);
        }
      } catch {
        // ignore
      }
      cleanupRef.current = null;
      setDragging(false);
      callbacksRef.current.onResizeEnd(resizeToken);
    };

    const onUp = (upEvent: PointerEvent) => {
      if (
        activePointerId !== undefined &&
        upEvent.pointerId !== undefined &&
        upEvent.pointerId !== activePointerId
      ) {
        return;
      }
      detach();
    };

    cleanupRef.current = detach;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const rtl = isRtlElement(dividerRef.current);
      const direction: -1 | 1 =
        event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : rtl ? -1 : 1;
      onNudge(direction);
    } else if (event.key === 'Home') {
      event.preventDefault();
      onJumpExtreme('min');
    } else if (event.key === 'End') {
      event.preventDefault();
      onJumpExtreme('max');
    } else if (event.key === 'Enter') {
      event.preventDefault();
      onReset();
    }
  };

  return (
    <>
      <span id={hintId} className="sr-only">
        {t('splitView.resizeHint')}
      </span>
      <div
        ref={dividerRef}
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-describedby={hintId}
        aria-keyshortcuts="ArrowLeft ArrowRight Home End Enter"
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
    </>
  );
}
