/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CSSProperties,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  Ref,
} from 'react';
import { useI18n } from '../i18n';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { cx } from './cx';
import { getSidebarMaxWidth } from './sidebarWidth';

export interface SidebarShellProps {
  asideRef?: Ref<HTMLElement>;
  railLayout: boolean;
  /**
   * Effective collapsed appearance. Hosts whose rail hides the Home column
   * pass that state here; the shell only paints it.
   */
  collapsed: boolean;
  /** Whether the version/update row reserves space (plain layout only). */
  withVersion: boolean;
  isResizing: boolean;
  mobileOpen?: boolean;
  containerWidth?: number;
  narrow: boolean;
  ultraNarrow: boolean;
  actionSheet: boolean;
  width: number;
  minWidth: number;
  onResizePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  children?: ReactNode;
}

/**
 * Shared sidebar outer frame: the `<aside>` surface with its width CSS
 * variables and responsive data attributes, the drag resize handle, and the
 * touch grip. Everything inside the frame is host content passed as children;
 * mobile open/close stays controlled by the host.
 */
export function SidebarShell({
  asideRef,
  railLayout,
  collapsed,
  withVersion,
  isResizing,
  mobileOpen,
  containerWidth,
  narrow,
  ultraNarrow,
  actionSheet,
  width,
  minWidth,
  onResizePointerDown,
  children,
}: SidebarShellProps) {
  const { t } = useI18n();
  const sidebarStyle = {
    '--web-shell-sidebar-width': `${width}px`,
    ...(containerWidth
      ? { '--web-shell-sidebar-container-width': `${containerWidth}px` }
      : {}),
    '--web-shell-sidebar-min-width': `${minWidth}px`,
    '--web-shell-sidebar-max-width': `${getSidebarMaxWidth()}px`,
  } as CSSProperties;
  return (
    <>
      <aside
        ref={asideRef}
        className={cx(
          styles.sidebar,
          !railLayout && withVersion && styles.withVersion,
          railLayout && styles.railLayout,
          collapsed && styles.collapsed,
          isResizing && styles.resizing,
          mobileOpen && styles.mobileOpen,
        )}
        aria-label={t('sidebar.label')}
        data-compact={
          containerWidth !== undefined && containerWidth <= 760 ? '' : undefined
        }
        data-narrow={narrow ? '' : undefined}
        data-ultra-narrow={ultraNarrow ? '' : undefined}
        // One attribute carries the drawer-OR-coarse union the CSS needs.
        data-action-sheet={actionSheet ? '' : undefined}
        style={sidebarStyle}
      >
        {children}
        <div
          className={styles.resizeHandle}
          role="separator"
          aria-orientation="vertical"
          onPointerDown={onResizePointerDown}
        />
      </aside>
      <div className={styles.touchGrip} onPointerDown={onResizePointerDown} />
    </>
  );
}
