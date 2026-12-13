/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { MoonIcon, SettingsIcon, SunIcon } from 'lucide-react';
import { useBrandName } from '../brandContext';
import { useI18n } from '../i18n';
import { WebShellThemeId, type WebShellTheme } from '../themeContext';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { cx } from './cx';
import type { SidebarFooterCustomItem } from './contract';

export interface SidebarFooterThemeControl {
  theme: WebShellTheme;
  onThemeChange: (theme: WebShellTheme) => void;
}

export interface SidebarFooterProps {
  railLayout: boolean;
  collapsed: boolean;
  footerCompact: boolean;
  /** Preformatted version label ('' hides the version span). */
  versionLabel: string;
  showVersion: boolean;
  /** Host update affordance: a portal slot in rail layout, a control otherwise. */
  updateSlot?: ReactNode;
  /** Host-rendered content leading the primary footer group (plain layout). */
  primaryExtra?: ReactNode;
  settingsVisible: boolean;
  onSettingsClick: () => void;
  /** Null hides the theme toggle. */
  themeControl: SidebarFooterThemeControl | null;
  /** Host navigation/status buttons between the theme toggle and custom items. */
  actions?: ReactNode;
  customItems: readonly SidebarFooterCustomItem[];
  localFilesSlot?: ReactNode;
  desktopRelaySlot?: ReactNode;
  /** Rendered in the plain layout only; the rail places it in its own footer. */
  collapseControl?: ReactNode;
}

/**
 * Shared sidebar footer: version row, settings entry, theme toggle, and
 * host-custom entries. Backend-specific affordances (update, daemon status,
 * local files, desktop relay, overview pages) arrive as host-rendered slots so
 * the shared view carries no backend dependency.
 */
export function SidebarFooter({
  railLayout,
  collapsed,
  footerCompact,
  versionLabel,
  showVersion,
  updateSlot,
  primaryExtra,
  settingsVisible,
  onSettingsClick,
  themeControl,
  actions,
  customItems,
  localFilesSlot,
  desktopRelaySlot,
  collapseControl,
}: SidebarFooterProps) {
  const { t } = useI18n();
  const brandName = useBrandName();
  return (
    <div
      data-web-shell-sidebar-footer
      className={cx(
        styles.footer,
        !railLayout && footerCompact && styles.footerCompact,
      )}
    >
      <div className={styles.footerVersion}>
        {(railLayout || !collapsed) && versionLabel && showVersion && (
          <span
            className={styles.version}
            title={`${brandName} ${versionLabel}`}
          >
            {versionLabel}
          </span>
        )}
        {updateSlot}
      </div>
      <div className={styles.footerPrimary}>
        {!railLayout && primaryExtra}
        {!railLayout && settingsVisible && (
          <button
            className={styles.footerButton}
            type="button"
            title={t('sidebar.settings')}
            aria-label={t('sidebar.settings')}
            onClick={onSettingsClick}
          >
            <span className={`${styles.navIcon} ${styles.settingsIcon}`}>
              <SettingsIcon size={16} strokeWidth={1.2} />
            </span>
            {!collapsed && !footerCompact && (
              <span className={styles.footerButtonLabel}>
                {t('sidebar.settings')}
              </span>
            )}
          </button>
        )}
      </div>
      <div className={styles.footerActions}>
        {themeControl && (
          <button
            className={styles.collapseButton}
            type="button"
            title={
              themeControl.theme === WebShellThemeId.Dark
                ? t('sidebar.themeLight')
                : t('sidebar.themeDark')
            }
            aria-label={
              themeControl.theme === WebShellThemeId.Dark
                ? t('sidebar.themeLight')
                : t('sidebar.themeDark')
            }
            onClick={() => {
              themeControl.onThemeChange(
                themeControl.theme === WebShellThemeId.Dark
                  ? WebShellThemeId.Light
                  : WebShellThemeId.Dark,
              );
            }}
          >
            {themeControl.theme === WebShellThemeId.Dark ? (
              <SunIcon size={16} strokeWidth={1.2} />
            ) : (
              <MoonIcon size={16} strokeWidth={1.2} />
            )}
            {railLayout && (
              <span>
                {t(
                  themeControl.theme === WebShellThemeId.Dark
                    ? 'sidebar.themeLight'
                    : 'sidebar.themeDark',
                )}
              </span>
            )}
          </button>
        )}
        {actions}
        {customItems.map((item) => (
          <button
            key={item.id}
            className={styles.collapseButton}
            type="button"
            title={item.label}
            aria-label={item.label}
            aria-current={item.active ? 'page' : undefined}
            disabled={item.disabled}
            data-web-shell-sidebar-custom-item={item.id}
            onClick={item.onClick}
          >
            <span className={styles.navIcon}>{item.icon}</span>
            {railLayout && <span>{item.label}</span>}
          </button>
        ))}
        {localFilesSlot}
        {desktopRelaySlot}
        {!railLayout && collapseControl}
      </div>
    </div>
  );
}
