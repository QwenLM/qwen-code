/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type HTMLAttributes,
  type RefObject,
} from 'react';

// The drop target reads React state, so the payload only needs to be present.
const DRAG_MIME = 'application/x-qwen-workspace-key';

export interface WorkspaceDragState {
  key: string;
  targetKey?: string;
  after: boolean;
}

export interface UseWorkspaceDragReorderOptions {
  enabled: boolean;
  visibleKeys: readonly string[];
  /** Optional per-row gate so losing one source's capability cancels its drag. */
  canDragKey?: (key: string) => boolean;
  resetKey?: string;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  onDragStartSideEffect?: () => void;
  onReorder: (movedKey: string, targetKey: string, after: boolean) => void;
}

export interface UseWorkspaceDragReorderResult {
  dragState: WorkspaceDragState | null;
  isDragging: boolean;
  startDrag: (key: string, event: DragEvent<HTMLElement>) => void;
  endDrag: () => void;
  getDragHandleProps: (
    key: string,
  ) =>
    | Pick<
        HTMLAttributes<HTMLElement>,
        'draggable' | 'onDragStart' | 'onDragEnd'
      >
    | undefined;
  getDropPosition: (key: string) => 'before' | 'after' | null;
  getDropTargetProps: (
    key: string,
  ) => Pick<
    HTMLAttributes<HTMLElement>,
    'onDragOver' | 'onDragLeave' | 'onDrop'
  >;
}

export function useWorkspaceDragReorder({
  enabled,
  visibleKeys,
  canDragKey,
  resetKey,
  scrollContainerRef,
  onDragStartSideEffect,
  onReorder,
}: UseWorkspaceDragReorderOptions): UseWorkspaceDragReorderResult {
  const [dragState, setDragState] = useState<WorkspaceDragState | null>(null);
  const dragStartRef = useRef<{ key: string; timer: number } | undefined>(
    undefined,
  );
  const dragScrollTopRef = useRef<number | undefined>(undefined);
  const dragStateRef = useRef(dragState);
  dragStateRef.current = dragState;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const canDragKeyRef = useRef(canDragKey);
  canDragKeyRef.current = canDragKey;
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;
  const onDragStartSideEffectRef = useRef(onDragStartSideEffect);
  onDragStartSideEffectRef.current = onDragStartSideEffect;

  const clearDrag = useCallback(() => {
    window.clearTimeout(dragStartRef.current?.timer);
    dragStartRef.current = undefined;
    if (!dragStateRef.current) {
      // Aborted before the 0ms collapse timer fired, so no scroll restore is needed.
      dragScrollTopRef.current = undefined;
    }
    setDragState(null);
  }, []);

  useLayoutEffect(() => {
    window.clearTimeout(dragStartRef.current?.timer);
    dragStartRef.current = undefined;
    dragScrollTopRef.current = undefined;
    setDragState(null);
    return () => window.clearTimeout(dragStartRef.current?.timer);
  }, [resetKey]);

  useLayoutEffect(() => {
    if (dragState) return;
    const scrollTop = dragScrollTopRef.current;
    if (scrollTop === undefined) return;
    dragScrollTopRef.current = undefined;
    const container = scrollContainerRef?.current;
    if (!container) return;
    container.scrollTop = scrollTop;
    const clamped = container.scrollTop;
    if (clamped < scrollTop) {
      // In hybrid mode, portaled managed groups expand on the passive host-sync
      // effect after layout commit, so retry once on the next frame if clamped.
      const frame = window.requestAnimationFrame(() => {
        const el = scrollContainerRef?.current;
        if (
          !dragStateRef.current &&
          !dragStartRef.current &&
          el &&
          el.scrollTop === clamped
        ) {
          el.scrollTop = scrollTop;
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }
    return undefined;
  }, [dragState, resetKey, scrollContainerRef]);

  useEffect(() => {
    const sourceKey = dragState?.key ?? dragStartRef.current?.key;
    if (
      sourceKey &&
      (!enabled ||
        visibleKeys.length < 2 ||
        !visibleKeys.includes(sourceKey) ||
        (canDragKey !== undefined && !canDragKey(sourceKey)))
    ) {
      clearDrag();
    }
  }, [canDragKey, clearDrag, dragState, enabled, visibleKeys]);

  const startDrag = useCallback(
    (key: string, event: DragEvent<HTMLElement>) => {
      if (
        !enabledRef.current ||
        (canDragKeyRef.current !== undefined && !canDragKeyRef.current(key))
      ) {
        return;
      }
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(DRAG_MIME, key);
      dragScrollTopRef.current = scrollContainerRef?.current?.scrollTop;
      onDragStartSideEffectRef.current?.();
      // Moving the source during dragstart cancels native dragging.
      window.clearTimeout(dragStartRef.current?.timer);
      dragStartRef.current = {
        key,
        timer: window.setTimeout(() => {
          dragStartRef.current = undefined;
          setDragState({ key, targetKey: key, after: false });
        }, 0),
      };
    },
    [scrollContainerRef],
  );

  const getDragHandleProps = useCallback(
    (key: string) => {
      if (
        !enabled ||
        visibleKeys.length < 2 ||
        (canDragKey !== undefined && !canDragKey(key))
      ) {
        return undefined;
      }
      return {
        draggable: true as const,
        onDragStart: (event: DragEvent<HTMLElement>) => startDrag(key, event),
        onDragEnd: () => clearDrag(),
      };
    },
    [canDragKey, clearDrag, enabled, startDrag, visibleKeys.length],
  );

  const getDropPosition = useCallback(
    (key: string): 'before' | 'after' | null => {
      if (!dragState || dragState.key === key || dragState.targetKey !== key) {
        return null;
      }
      return dragState.after ? 'after' : 'before';
    },
    [dragState],
  );

  const getDropTargetProps = useCallback(
    (key: string) => ({
      onDragOver: (event: DragEvent<HTMLElement>) => {
        const current = dragStateRef.current;
        if (!current || !enabledRef.current) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const bounds = event.currentTarget.getBoundingClientRect();
        const after = event.clientY > bounds.top + bounds.height / 2;
        if (current.targetKey !== key || current.after !== after) {
          setDragState({ ...current, targetKey: key, after });
        }
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        const current = dragStateRef.current;
        if (!current || current.targetKey !== key) return;
        setDragState({ ...current, targetKey: undefined });
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        const current = dragStateRef.current;
        if (!current || !enabledRef.current) return;
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        const after = event.clientY > bounds.top + bounds.height / 2;
        onReorderRef.current(current.key, key, after);
        clearDrag();
      },
    }),
    [clearDrag],
  );

  return {
    dragState,
    isDragging: dragState !== null,
    startDrag,
    endDrag: clearDrag,
    getDragHandleProps,
    getDropPosition,
    getDropTargetProps,
  };
}
