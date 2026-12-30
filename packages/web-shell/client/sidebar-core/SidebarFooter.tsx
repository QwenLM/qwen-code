/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { MoonIcon, SettingsIcon, SunIcon } from 'lucide-react';
import { useBrandName } from '../brandContext';
import { useI18n } from '../i18n';
import { WebShellThemeId, type WebShellTheme } from '../themeContext';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import { cx } from './cx';
import type { SidebarFooterCustomItem } from './contract';

// A host component may render null. Observe its output before offering More
// and keep the same mounted input when the menu opens or an update arrives.
export function useSidebarMoreExtra(content: ReactNode) {
  const mounted = content != null;
  const container = useMemo(() => {
    if (!mounted) return null;
    const div = document.createElement('div');
    div.style.display = 'contents';
    return div;
  }, [mounted]);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    if (!container) return;
    const sync = () => setVisible(container.hasChildNodes());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(container, { childList: true });
    return () => observer.disconnect();
  }, [container]);
  const attach = useCallback(
    (slot: HTMLDivElement | null) => {
      if (!container) return;
      if (slot) slot.appendChild(container);
      else container.remove();
    },
    [container],
  );
  return {
    slot:
      container && visible ? <div className="contents" ref={attach} /> : null,
    // React treats a bare 0 as empty when updating a portal.
    portal: container && createPortal(<>{content}</>, container),
  };
}

export interface SidebarFooterThemeControl {
  theme: WebShellTheme;
  onThemeChange: (theme: WebShellTheme) => void;
}

export function SidebarThemeButton({
  control,
  className,
  showLabel,
}: {
  control: SidebarFooterThemeControl;
  className: string;
  showLabel?: boolean;
}) {
  const { t } = useI18n();
  const dark = control.theme === WebShellThemeId.Dark;
  const label = t(dark ? 'sidebar.themeLight' : 'sidebar.themeDark');
  const Icon = dark ? SunIcon : MoonIcon;
  return (
    <button
      className={className}
      type="button"
      title={label}
      aria-label={label}
      onClick={() =>
        control.onThemeChange(
          dark ? WebShellThemeId.Light : WebShellThemeId.Dark,
        )
      }
    >
      <Icon size={16} strokeWidth={1.2} />
      {showLabel && <span>{label}</span>}
    </button>
  );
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
  /** Host appearance controls paired with the theme toggle (plain footer and rail More menu). */
  appearanceActions?: ReactNode;
  /** Host navigation/status buttons between the theme toggle and custom items. */
  actions?: ReactNode;
  customItems: readonly SidebarFooterCustomItem[];
  pairFileControls?: boolean;
  localFilesSlot?: ReactNode;
  desktopRelaySlot?: ReactNode;
  /** Optional host extension section inside the rail More popover menu. */
  moreExtra?: ReactNode;
  /** Rendered in the plain layout only; the rail places it in its top slot. */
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
  appearanceActions,
  actions,
  customItems,
  pairFileControls,
  localFilesSlot,
  desktopRelaySlot,
  moreExtra,
  collapseControl,
}: SidebarFooterProps) {
  const { t } = useI18n();
  const brandName = useBrandName();
  const renderedCustomItems = customItems.map((item) => (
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
  ));

  if (railLayout) {
    return (
      <div data-web-shell-sidebar-footer className={styles.footer}>
        <div
          className={styles.footerActions}
          data-web-shell-more-section="views"
        >
          {actions}
          {renderedCustomItems}
        </div>
        {(localFilesSlot || desktopRelaySlot) && (
          <div
            className={
              pairFileControls
                ? styles.navigationPair
                : styles.moreBridgeSection
            }
            data-web-shell-more-section="bridge"
          >
            {localFilesSlot}
            {desktopRelaySlot}
          </div>
        )}
        {(themeControl || appearanceActions) && (
          <div
            className={styles.moreAppearanceSection}
            data-web-shell-more-section="appearance"
          >
            {themeControl && (
              <SidebarThemeButton
                control={themeControl}
                className={styles.collapseButton}
                showLabel
              />
            )}
            {appearanceActions}
          </div>
        )}
        {moreExtra && (
          <div
            className={styles.moreExtraSection}
            data-web-shell-more-section="extra"
          >
            {moreExtra}
          </div>
        )}
        <div
          className={styles.footerVersion}
          data-web-shell-more-section="meta"
        >
          {versionLabel && showVersion && (
            <span
              className={styles.version}
              title={`${brandName} ${versionLabel}`}
            >
              {versionLabel}
            </span>
          )}
          {updateSlot}
        </div>
      </div>
    );
  }

  return (
    <div
      data-web-shell-sidebar-footer
      className={cx(styles.footer, footerCompact && styles.footerCompact)}
    >
      <div className={styles.footerVersion}>
        {!collapsed && versionLabel && showVersion && (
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
        {primaryExtra}
        {settingsVisible && (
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
          <SidebarThemeButton
            control={themeControl}
            className={styles.collapseButton}
          />
        )}
        {appearanceActions}
        {actions}
        {renderedCustomItems}
        {pairFileControls ? (
          <div className={styles.navigationPair}>
            {localFilesSlot}
            {desktopRelaySlot}
          </div>
        ) : (
          <>
            {localFilesSlot}
            {desktopRelaySlot}
          </>
        )}
        {collapseControl}
      </div>
    </div>
  );
}
