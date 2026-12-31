/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { FolderClosedIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { cx } from '../../sidebar-core/cx';
import {
  SessionActionQueue,
  type SessionActionQueueProps,
} from './SessionActionQueue';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from '../ui/popover';
import { SIDEBAR_NESTED_OVERLAY_SELECTOR } from './sidebar-drawer-overlays';
import styles from './WebShellSidebar.module.css';

function isFocusInsideNestedOverlay(): boolean {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return Boolean(active?.closest(SIDEBAR_NESTED_OVERLAY_SELECTOR));
}

export function SidebarSessionSurface({
  collapsed,
  label,
  status,
  statusLabel,
  width,
  open,
  onOpenChange,
  isCloseBlocked,
  onPendingGroupClose,
  home,
  children: defaultChildren,
  actionQueue,
  content,
  header,
}: {
  collapsed: boolean;
  label: string;
  status?: 'approval' | 'question' | 'completed';
  statusLabel?: string;
  width: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isCloseBlocked: (allowPendingGroupClose?: boolean) => boolean;
  onPendingGroupClose?: () => void;
  home?: {
    anchor: RefObject<HTMLButtonElement | null>;
    hidden: boolean;
    section: 'home' | 'channels' | 'live';
    actionSheet: boolean;
  };
  children: ReactNode;
  actionQueue?: Omit<SessionActionQueueProps, 'children'>;
  content?: ReactNode;
  header?: ReactNode;
}) {
  const { isRtl } = useI18n();
  const children = (
    <>
      {header}
      {content === undefined && actionQueue && (
        <SessionActionQueue {...actionQueue}>{null}</SessionActionQueue>
      )}
      {content !== undefined
        ? content
        : !actionQueue || actionQueue.view.filter === 'all'
          ? defaultChildren
          : null}
    </>
  );
  const closeTimerRef = useRef<number | undefined>(undefined);
  const pointerOpenRef = useRef(false);
  const interactionOpenRef = useRef(false);
  const focusInsideSurfaceRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = home?.anchor ?? triggerRef;
  if (home && open) pointerOpenRef.current = true;
  const changeOpen = useCallback(
    (nextOpen: boolean, allowPendingGroupClose = false) => {
      if (!nextOpen && isCloseBlocked(allowPendingGroupClose)) return;
      if (!nextOpen && allowPendingGroupClose) onPendingGroupClose?.();
      if (nextOpen && !open) focusInsideSurfaceRef.current = false;
      onOpenChange(nextOpen);
    },
    [isCloseBlocked, onOpenChange, onPendingGroupClose, open],
  );
  const cancelClose = useCallback(
    () => window.clearTimeout(closeTimerRef.current),
    [],
  );
  const actionQueueOpenRef = useRef(Boolean(actionQueue?.view.open));
  actionQueueOpenRef.current = Boolean(actionQueue?.view.open);
  const closeAfterDelay = useCallback(() => {
    cancelClose();
    if (!pointerOpenRef.current) return;
    closeTimerRef.current = window.setTimeout(() => {
      // A hover-out must not unmount the surface while it holds keyboard
      // focus (search or rename inputs) or an open portaled overlay (such as
      // the action-queue filter menu): the close would drop focus to body.
      // document.activeElement retargets to the shadow host in shadow-DOM
      // portal mode, so also probe the surface's own tree and shadow roots.
      if (
        actionQueueOpenRef.current ||
        contentRef.current?.contains(document.activeElement) ||
        contentRef.current?.querySelector(':focus') ||
        isFocusInsideNestedOverlay()
      ) {
        return;
      }
      changeOpen(false);
    }, 150);
  }, [cancelClose, changeOpen]);

  useEffect(() => () => window.clearTimeout(closeTimerRef.current), []);

  const isHome = Boolean(home);

  useEffect(() => {
    if (!collapsed || !open) return;
    const handlePointerMove = (event: PointerEvent) => {
      if (!pointerOpenRef.current) return;
      // Shadow-DOM portal mode retargets event.target to the shadow host;
      // composedPath keeps the real node (same approach as App.tsx).
      const target =
        (event.composedPath()[0] as Node | undefined) ?? event.target;
      const insideSurface =
        target instanceof Node &&
        (anchorRef.current?.contains(target) ||
          contentRef.current?.contains(target));
      const insideNestedOverlay =
        target instanceof Element &&
        target.closest(SIDEBAR_NESTED_OVERLAY_SELECTOR);
      if (!insideSurface && !insideNestedOverlay) {
        closeAfterDelay();
      } else {
        cancelClose();
      }
    };
    document.addEventListener('pointermove', handlePointerMove);
    const anchor = isHome ? anchorRef.current : null;
    if (anchor) {
      anchor.addEventListener('pointerleave', closeAfterDelay);
    }
    return () => {
      document.removeEventListener('pointermove', handlePointerMove);
      if (anchor) {
        anchor.removeEventListener('pointerleave', closeAfterDelay);
      }
      window.clearTimeout(closeTimerRef.current);
    };
  }, [anchorRef, cancelClose, closeAfterDelay, collapsed, isHome, open]);

  const surfaceContent = home ? (
    <div
      // Reusing the popover anchor would transition from display: contents.
      key="home-column"
      className={styles.homeColumn}
      hidden={home.hidden && !open}
      data-web-shell-home-column
      data-web-shell-sidebar-section={home.section}
    >
      {children}
    </div>
  ) : (
    children
  );
  if (!collapsed || (home && !open)) {
    return home ? (
      surfaceContent
    ) : (
      <div className={styles.sessionList}>{children}</div>
    );
  }

  return (
    <div className={home ? styles.homePopoverAnchor : styles.sessionList}>
      <Popover open={open} onOpenChange={changeOpen}>
        {home ? (
          home.anchor.current && (
            <PopoverAnchor virtualRef={{ current: home.anchor.current }} />
          )
        ) : (
          <PopoverTrigger asChild>
            <button
              ref={triggerRef}
              className={styles.pluginButton}
              type="button"
              aria-label={statusLabel ? `${label}: ${statusLabel}` : label}
              data-web-shell-collapsed-session-trigger
              onPointerEnter={() => {
                // Only an open initiated by the pointer uses hover semantics;
                // a graze over a keyboard-opened switcher must not suppress
                // focus restoration when it later closes.
                if (!open) pointerOpenRef.current = true;
                cancelClose();
                changeOpen(true);
              }}
              onPointerLeave={closeAfterDelay}
              onPointerDown={() => {
                if (!open) pointerOpenRef.current = true;
              }}
              onClick={(event) => {
                event.preventDefault();
                cancelClose();
                changeOpen(true);
              }}
              onKeyDown={() => {
                pointerOpenRef.current = false;
              }}
            >
              <span className={styles.navIcon}>
                <FolderClosedIcon size={16} strokeWidth={1.2} />
                {status && (
                  <span
                    className={cx(
                      styles.collapsedSessionStatusDot,
                      status === 'approval' &&
                        styles.collapsedSessionStatusApproval,
                      status === 'question' &&
                        styles.collapsedSessionStatusQuestion,
                    )}
                    data-web-shell-collapsed-session-status={status}
                    aria-hidden="true"
                  />
                )}
              </span>
            </button>
          </PopoverTrigger>
        )}
        <PopoverContent
          ref={contentRef}
          side={isRtl ? 'left' : 'right'}
          align="start"
          sideOffset={home ? 16 : 8}
          collisionPadding={8}
          onFocus={() => {
            focusInsideSurfaceRef.current = true;
          }}
          className={
            home
              ? cx(styles.sidebar, styles.railLayout, styles.homePopover)
              : styles.collapsedSessionPopover
          }
          style={
            {
              '--collapsed-session-popover-width': `${width}px`,
              '--web-shell-popover-z-index':
                'max(1, calc(var(--web-shell-dialog-backdrop-z-index, 50) - 10))',
            } as CSSProperties
          }
          aria-label={home ? label : undefined}
          data-action-sheet={home?.actionSheet ? '' : undefined}
          data-web-shell-home-popover={home ? '' : undefined}
          data-web-shell-collapsed-session-switcher={home ? undefined : ''}
          onOpenAutoFocus={(event) => {
            if (pointerOpenRef.current) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            // Suppress Radix's focus restoration only while focus stayed
            // outside a pointer-opened surface; once focus has moved into
            // the content (search, rename), closing must return it to the
            // trigger like a keyboard-opened surface. Radix fires this
            // after the content unmounts, so the flag is tracked while the
            // surface is open instead of probed from document.activeElement.
            if (pointerOpenRef.current && !focusInsideSurfaceRef.current) {
              event.preventDefault();
            }
            pointerOpenRef.current = false;
            interactionOpenRef.current = false;
            focusInsideSurfaceRef.current = false;
          }}
          onEscapeKeyDown={() => {
            interactionOpenRef.current = false;
            if (home && focusInsideSurfaceRef.current) {
              home.anchor.current?.focus();
            }
            changeOpen(false, true);
          }}
          onPointerEnter={cancelClose}
          onPointerLeave={closeAfterDelay}
          onPointerDownCapture={() => {
            interactionOpenRef.current = true;
            cancelClose();
          }}
          onInteractOutside={(event) => {
            const originalEvent = event.detail.originalEvent;
            const originalTarget = originalEvent.composedPath()[0];
            const target = (originalTarget as Node | undefined) ?? event.target;
            if (
              target instanceof Element &&
              target.closest(SIDEBAR_NESTED_OVERLAY_SELECTOR)
            ) {
              event.preventDefault();
            } else if (
              originalEvent.type === 'focusin' &&
              (interactionOpenRef.current ||
                // A hover-opened preview must survive focus moving elsewhere
                // (for example a page focusing its first control); the
                // pointer leaving the surface is what dismisses it.
                (pointerOpenRef.current && !focusInsideSurfaceRef.current))
            ) {
              event.preventDefault();
            } else {
              interactionOpenRef.current = false;
              changeOpen(false, true);
            }
          }}
        >
          {surfaceContent}
        </PopoverContent>
      </Popover>
    </div>
  );
}
