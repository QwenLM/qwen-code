/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  computeAutoFitSpreadsheetColumnWidth,
  MAX_RESIZED_SPREADSHEET_COL_WIDTH,
  MIN_SPREADSHEET_COL_WIDTH,
} from './spreadsheet-column-widths';

const KEYBOARD_RESIZE_STEP_PX = 16;

export interface UseSpreadsheetColumnResizeOptions {
  baseColumnWidths: number[];
  rowCount: number;
  getCellText: (row: number, col: number) => string;
  getHeaderText: (col: number) => string;
  headerChromePx?: number;
}

export function useSpreadsheetColumnResize({
  baseColumnWidths,
  rowCount,
  getCellText,
  getHeaderText,
  headerChromePx,
}: UseSpreadsheetColumnResizeOptions) {
  const [manualWidths, setManualWidths] = useState<Record<number, number>>({});
  const resizeCleanupRef = useRef<(() => void) | undefined>(undefined);

  useEffect(
    () => () => {
      resizeCleanupRef.current?.();
    },
    [],
  );

  const columnWidths = useMemo(
    () => baseColumnWidths.map((width, col) => manualWidths[col] ?? width),
    [baseColumnWidths, manualWidths],
  );

  const totalColumnsWidth = useMemo(
    () => columnWidths.reduce((sum, width) => sum + width, 0),
    [columnWidths],
  );

  const applyWidth = useCallback((col: number, nextWidth: number) => {
    const clamped = Math.min(
      MAX_RESIZED_SPREADSHEET_COL_WIDTH,
      Math.max(MIN_SPREADSHEET_COL_WIDTH, Math.round(nextWidth)),
    );
    setManualWidths((prev) =>
      prev[col] === clamped ? prev : { ...prev, [col]: clamped },
    );
  }, []);

  const handleResizeStart = useCallback(
    (col: number, event: ReactPointerEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      resizeCleanupRef.current?.();
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startWidth = columnWidths[col] ?? MIN_SPREADSHEET_COL_WIDTH;

      const target = event.currentTarget as HTMLElement;
      try {
        target.setPointerCapture(pointerId);
      } catch {
        // Best-effort: capture may fail in embedded frames; id filter still guards.
      }

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        applyWidth(col, startWidth + (moveEvent.clientX - startX));
      };
      const cleanup = (endEvent?: PointerEvent) => {
        if (endEvent && endEvent.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        try {
          if (target.hasPointerCapture?.(pointerId)) {
            target.releasePointerCapture(pointerId);
          }
        } catch {
          // Best-effort release when cancelled outside pointerup.
        }
        if (resizeCleanupRef.current === cleanup) {
          resizeCleanupRef.current = undefined;
        }
      };
      resizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
    },
    [columnWidths, applyWidth],
  );

  const handleResizeAutoFit = useCallback(
    (col: number) => {
      const nextWidth = computeAutoFitSpreadsheetColumnWidth({
        col,
        rowCount,
        getHeaderText,
        getCellText,
        headerChromePx,
      });
      setManualWidths((prev) => ({ ...prev, [col]: nextWidth }));
    },
    [rowCount, getCellText, getHeaderText, headerChromePx],
  );

  const handleResizeKeyDown = useCallback(
    (col: number, event: ReactKeyboardEvent<HTMLElement>) => {
      const current = columnWidths[col] ?? MIN_SPREADSHEET_COL_WIDTH;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        applyWidth(col, current + KEYBOARD_RESIZE_STEP_PX);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        applyWidth(col, current - KEYBOARD_RESIZE_STEP_PX);
      } else if (event.key === 'Home') {
        event.preventDefault();
        applyWidth(col, MIN_SPREADSHEET_COL_WIDTH);
      } else if (event.key === 'End') {
        event.preventDefault();
        handleResizeAutoFit(col);
      }
    },
    [columnWidths, applyWidth, handleResizeAutoFit],
  );

  const resetWidths = useCallback(() => {
    resizeCleanupRef.current?.();
    setManualWidths({});
  }, []);

  return {
    columnWidths,
    totalColumnsWidth,
    handleResizeStart,
    handleResizeAutoFit,
    handleResizeKeyDown,
    resetWidths,
  };
}
