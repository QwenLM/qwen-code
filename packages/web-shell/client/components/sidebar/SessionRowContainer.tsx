/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { forwardRef, type ComponentPropsWithoutRef } from 'react';
import { SessionRow } from '../../sidebar-core/SessionRow';
import { useLongPress } from './use-long-press';

interface SessionRowContainerProps
  extends ComponentPropsWithoutRef<typeof SessionRow> {
  longPressEnabled: boolean;
  onLongPress?: (rowEl: HTMLElement) => void;
}

export const SessionRowContainer = forwardRef<
  HTMLDivElement,
  SessionRowContainerProps
>(function SessionRowContainer(
  {
    longPressEnabled,
    onLongPress,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onClickCapture,
    onContextMenu,
    ...rest
  },
  ref,
) {
  const { pressing, handlers } = useLongPress({
    enabled: longPressEnabled && Boolean(onLongPress),
    onLongPress: (rowEl) => onLongPress?.(rowEl),
  });
  return (
    <SessionRow
      ref={ref}
      {...rest}
      data-pressing={pressing ? 'true' : undefined}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        handlers.onPointerDown(event);
      }}
      onPointerMove={(event) => {
        onPointerMove?.(event);
        handlers.onPointerMove(event);
      }}
      onPointerUp={(event) => {
        onPointerUp?.(event);
        handlers.onPointerUp(event);
      }}
      onPointerCancel={(event) => {
        onPointerCancel?.(event);
        handlers.onPointerCancel(event);
      }}
      onClickCapture={(event) => {
        handlers.onClickCapture(event);
        if (!event.defaultPrevented) onClickCapture?.(event);
      }}
      onContextMenu={(event) => {
        handlers.onContextMenu(event);
        if (!event.defaultPrevented) onContextMenu?.(event);
      }}
    />
  );
});
