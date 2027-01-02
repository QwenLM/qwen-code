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
  topRow?: boolean;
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
  topRow = false,
  onMobileClose,
  onCollapsedChange,
}: SidebarCollapseButtonProps) {
  const { t } = useI18n();
  const label =
    mobileOpen || navigationExpanded
      ? t('sidebar.collapse')
      : t('sidebar.expand');
  const iconStroke = topRow ? 1.5 : 1.2;
  return (
    <button
      className={
        topRow
          ? `size-8 shrink-0 cursor-pointer rounded-lg p-[7px] hover:bg-accent ${styles.activityToggle}`
          : styles.collapseButton
      }
      data-web-shell-sidebar-collapse={topRow ? undefined : ''}
      data-web-shell-sidebar-top-collapse={topRow ? '' : undefined}
      type="button"
      title={topRow || !railLayout ? label : undefined}
      aria-label={label}
      onClick={() =>
        mobileOpen ? onMobileClose?.() : onCollapsedChange(navigationExpanded)
      }
    >
      {!navigationExpanded && !mobileOpen ? (
        <PanelLeftOpenIcon
          size={16}
          strokeWidth={iconStroke}
          className="rtl:-scale-x-100"
        />
      ) : (
        <PanelLeftCloseIcon
          size={16}
          strokeWidth={iconStroke}
          className="rtl:-scale-x-100"
        />
      )}
    </button>
  );
}
