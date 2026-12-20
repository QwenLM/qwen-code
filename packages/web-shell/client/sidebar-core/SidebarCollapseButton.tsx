/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PanelLeftCloseIcon, PanelLeftOpenIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import styles from '../components/sidebar/WebShellSidebar.module.css';

export interface SidebarCollapseButtonProps {
  railLayout: boolean;
  mobileOpen?: boolean;
  navigationExpanded: boolean;
  onMobileClose?: () => void;
  onCollapsedChange: (collapsed: boolean) => void;
}

/**
 * Shared collapse/expand control. In the mobile drawer it closes the drawer
 * (controlled by the host); docked, it toggles the persisted collapse state.
 */
export function SidebarCollapseButton({
  railLayout,
  mobileOpen,
  navigationExpanded,
  onMobileClose,
  onCollapsedChange,
}: SidebarCollapseButtonProps) {
  const { t } = useI18n();
  return (
    <button
      className={styles.collapseButton}
      data-web-shell-sidebar-collapse
      type="button"
      title={
        railLayout
          ? undefined
          : mobileOpen || navigationExpanded
            ? t('sidebar.collapse')
            : t('sidebar.expand')
      }
      aria-label={
        mobileOpen || navigationExpanded
          ? t('sidebar.collapse')
          : t('sidebar.expand')
      }
      onClick={() =>
        mobileOpen ? onMobileClose?.() : onCollapsedChange(navigationExpanded)
      }
    >
      {!navigationExpanded && !mobileOpen ? (
        <PanelLeftOpenIcon
          size={16}
          strokeWidth={1.2}
          className="rtl:-scale-x-100"
        />
      ) : (
        <PanelLeftCloseIcon
          size={16}
          strokeWidth={1.2}
          className="rtl:-scale-x-100"
        />
      )}
    </button>
  );
}
