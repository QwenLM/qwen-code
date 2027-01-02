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
import {
  isRestoringSideTaskSubmenuFocus,
  shouldKeepSideTaskMenuOpen,
} from './SideTaskHistory';

interface MenuGuard {
  refs: number;
  cancel: boolean;
  detach: () => void;
}

const guards = new WeakMap<Document | ShadowRoot, MenuGuard>();

function acquireGuard(root: Document | ShadowRoot): MenuGuard {
  let guard = guards.get(root);
  if (!guard) {
    const cancelHoverOpen = () => {
      if (guard) guard.cancel = true;
    };
    const detach = () => {
      root.removeEventListener('keydown', cancelHoverOpen, true);
      root.removeEventListener('compositionstart', cancelHoverOpen, true);
    };
    guard = { refs: 0, cancel: false, detach };
    root.addEventListener('keydown', cancelHoverOpen, true);
    root.addEventListener('compositionstart', cancelHoverOpen, true);
    guards.set(root, guard);
  }
  guard.refs += 1;
  return guard;
}

function releaseGuard(root: Document | ShadowRoot, guard: MenuGuard): void {
  guard.refs -= 1;
  if (guard.refs > 0) return;
  guard.detach();
  guards.delete(root);
}

export function suppressReopen(
  trusted: boolean | undefined,
  closedAt: number,
  now = Date.now(),
): boolean {
  return trusted === true && now - closedAt < 60;
}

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
  const guardRef = useRef<MenuGuard | null>(null);
  useLayoutEffect(() => {
    const nodeRoot = triggerRef.current?.getRootNode();
    const eventRoot =
      nodeRoot instanceof Document || nodeRoot instanceof ShadowRoot
        ? nodeRoot
        : document;
    const guard = acquireGuard(eventRoot);
    guardRef.current = guard;
    return () => {
      guardRef.current = null;
      releaseGuard(eventRoot, guard);
    };
  }, []);
  return (
    <DropdownMenuSub
      open={open}
      onOpenChange={(next) => {
        const guard = guardRef.current;
        if (next && guard?.cancel && shouldKeepSideTaskMenuOpen()) {
          guard.cancel = false;
          return;
        }
        if (guard) guard.cancel = false;
        setOpen(next);
      }}
    >
      <DropdownMenuSubTrigger
        ref={triggerRef}
        onPointerMove={(event) => {
          if (
            !event.defaultPrevented &&
            shouldKeepSideTaskMenuOpen() &&
            guardRef.current
          ) {
            guardRef.current.cancel = false;
          }
        }}
      >
        {trigger}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        className={className}
        onFocusOutside={(event) => {
          if (
            isRestoringSideTaskSubmenuFocus() &&
            shouldKeepSideTaskMenuOpen()
          ) {
            event.preventDefault();
          }
        }}
        onMouseEnter={onMouseEnter}
        onMouseLeave={onMouseLeave}
      >
        {children}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
