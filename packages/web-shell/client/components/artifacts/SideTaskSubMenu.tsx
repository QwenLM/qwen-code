/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '../ui/dropdown-menu';
import { shouldKeepSideTaskMenuOpen } from './SideTaskHistory';

export function SideTaskSubMenu({
  trigger,
  children,
  className,
  onMouseEnter,
  onMouseLeave,
}: {
  trigger: ReactNode;
  children: ReactNode;
  className?: string;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const cancelHoverOpenRef = useRef(false);
  useLayoutEffect(() => {
    const nodeRoot = triggerRef.current?.getRootNode();
    const eventRoot =
      nodeRoot instanceof Document || nodeRoot instanceof ShadowRoot
        ? nodeRoot
        : document;
    const cancelHoverOpen = () => {
      cancelHoverOpenRef.current = true;
    };
    eventRoot.addEventListener('keydown', cancelHoverOpen, true);
    eventRoot.addEventListener('compositionstart', cancelHoverOpen, true);
    return () => {
      eventRoot.removeEventListener('keydown', cancelHoverOpen, true);
      eventRoot.removeEventListener('compositionstart', cancelHoverOpen, true);
    };
  }, []);
  return (
    <DropdownMenuSub
      open={open}
      onOpenChange={(next) => {
        if (
          next &&
          cancelHoverOpenRef.current &&
          shouldKeepSideTaskMenuOpen()
        ) {
          cancelHoverOpenRef.current = false;
          return;
        }
        cancelHoverOpenRef.current = false;
        setOpen(next);
      }}
    >
      <DropdownMenuSubTrigger
        ref={triggerRef}
        onPointerMove={(event) => {
          if (!event.defaultPrevented && shouldKeepSideTaskMenuOpen()) {
            cancelHoverOpenRef.current = false;
          }
        }}
      >
        {trigger}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        className={className}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
      >
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
