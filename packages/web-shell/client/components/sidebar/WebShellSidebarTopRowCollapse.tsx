/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SidebarCollapseButton } from '../../sidebar-core/SidebarCollapseButton';
import styles from './WebShellSidebar.module.css';

export interface WebShellSidebarTopRowCollapseProps {
  /** Host opted into a top-row collapse toggle. */
  showTopCollapseToggle: boolean;
  railLayout: boolean;
  collapsed: boolean;
  mobileOpen?: boolean;
  homePreviewOpen: boolean;
  /** Whether the footer already carries its own collapse item. */
  hasFooterCollapseItem: boolean;
  onMobileClose?: () => void;
  onCollapsedChange: (collapsed: boolean) => void;
}

function isTopRowCollapseShown({
  showTopCollapseToggle,
  railLayout,
  collapsed,
  mobileOpen,
  homePreviewOpen,
}: WebShellSidebarTopRowCollapseProps): boolean {
  return (
    showTopCollapseToggle &&
    (railLayout || !collapsed || mobileOpen || homePreviewOpen)
  );
}

function topRowCollapseButton({
  railLayout,
  collapsed,
  mobileOpen,
  onMobileClose,
  onCollapsedChange,
}: WebShellSidebarTopRowCollapseProps) {
  return (
    <SidebarCollapseButton
      topRow
      railLayout={railLayout}
      mobileOpen={mobileOpen}
      navigationExpanded={!collapsed}
      onMobileClose={onMobileClose}
      onCollapsedChange={onCollapsedChange}
    />
  );
}

/**
 * Top-row toggle rendered next to the brand header actions, or in its own row
 * for hosts that hide branding and therefore have no header actions to sit in.
 */
export function WebShellSidebarTopRowCollapse({
  standaloneRow = false,
  ...props
}: WebShellSidebarTopRowCollapseProps & { standaloneRow?: boolean }) {
  if (!isTopRowCollapseShown(props)) return null;
  const button = topRowCollapseButton(props);
  if (!standaloneRow) return button;
  return (
    <div className={styles.topRow}>
      <div className={styles.topRowActions}>{button}</div>
    </div>
  );
}

/**
 * The top-row toggle stops rendering once the sidebar collapses, so a host
 * whose footer omits `collapse` would be stranded collapsed without this
 * footer affordance.
 */
export function isFooterCollapseShown({
  hasFooterCollapseItem,
  showTopCollapseToggle,
  collapsed,
  mobileOpen,
}: WebShellSidebarTopRowCollapseProps): boolean {
  return (
    hasFooterCollapseItem || (showTopCollapseToggle && collapsed && !mobileOpen)
  );
}
