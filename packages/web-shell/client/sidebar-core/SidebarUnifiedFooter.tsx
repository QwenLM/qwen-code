/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { ChevronUpIcon } from 'lucide-react';
import { useBrandName } from '../brandContext';
import { useI18n } from '../i18n';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '../components/ui/popover';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import type { WebShellTheme } from '../themeContext';
import { SidebarBrandMark } from './SidebarHeader';

export function keepPanelOpen(event: CustomEvent<{ originalEvent: Event }>) {
  const target = event.detail.originalEvent.composedPath()[0] ?? event.target;
  if (
    target instanceof Element &&
    target.closest(
      '[data-web-shell-local-files-panel], [data-web-shell-desktop-relay-panel], [data-web-shell-update-manual]',
    )
  )
    event.preventDefault();
}

export interface ExpandedSidebarFooter {
  waterline?: ReactNode;
  above?: ReactNode;
  primary?: ReactNode;
  actions?: ReactNode;
  versionLabel?: string;
}

export interface SidebarUnifiedFooterProps {
  expanded?: ExpandedSidebarFooter;
  theme: WebShellTheme;
  railFooterSlot?: ReactNode;
  statusLevel?: 'normal' | 'elevated' | 'warning' | 'critical';
  moreVisible: boolean;
  moreActive?: boolean;
  moreOpen: boolean;
  onMoreOpenChange: (open: boolean) => void;
  moreContent?: ReactNode;
  overflowNav?: ReactNode;
}

export function SidebarUnifiedFooter({
  expanded,
  theme,
  railFooterSlot,
  statusLevel = 'normal',
  moreVisible,
  moreActive,
  moreOpen,
  onMoreOpenChange,
  moreContent,
  overflowNav,
}: SidebarUnifiedFooterProps) {
  const { t, isRtl } = useI18n();
  const brandName = useBrandName();
  const { waterline, above, primary, actions, versionLabel } = expanded ?? {};
  const hasRow = Boolean(moreVisible || primary || actions);
  if (!waterline && !above && !hasRow) return null;

  const label = expanded
    ? (primary ?? (
        <>
          <span
            className={styles.dockStatusDot}
            data-level={statusLevel}
            aria-hidden="true"
          />
          <span className={styles.dockPrimaryLabel}>{brandName}</span>
          {versionLabel && (
            <span className={styles.dockVersion}>{versionLabel}</span>
          )}
          <ChevronUpIcon
            size={14}
            className={styles.dockChevron}
            aria-hidden="true"
          />
        </>
      ))
    : (railFooterSlot ?? (
        <>
          <SidebarBrandMark theme={theme} className={styles.railBrandMark} />
          <span
            className={styles.railStatusRing}
            data-level={statusLevel}
            aria-hidden="true"
          />
        </>
      ));

  return (
    <div
      className={styles.unifiedFooter}
      data-web-shell-unified-footer={expanded ? '' : undefined}
    >
      {waterline && (
        <div className={styles.unifiedFooterWaterline}>{waterline}</div>
      )}
      {above && (
        <div className={`${styles.unifiedFooterAbove} ${styles.homeFooter}`}>
          {above}
        </div>
      )}
      {hasRow && (
        <div className={styles.unifiedFooterRow} data-web-shell-rail-footer>
          {moreVisible ? (
            <Popover open={moreOpen} onOpenChange={onMoreOpenChange}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={
                    expanded
                      ? styles.unifiedPrimaryTrigger
                      : styles.railBrandButton
                  }
                  aria-label={t('sidebar.more')}
                  aria-current={moreActive ? 'page' : undefined}
                  data-web-shell-rail-more-trigger
                  data-has-overflow={overflowNav ? 'true' : undefined}
                >
                  {label}
                </button>
              </PopoverTrigger>
              <PopoverContent
                side={expanded ? 'top' : isRtl ? 'left' : 'right'}
                align={expanded ? 'start' : 'end'}
                sideOffset={8}
                className={styles.moreMenu}
                aria-label={t('sidebar.more')}
                data-web-shell-sidebar-more
                onInteractOutside={keepPanelOpen}
              >
                {overflowNav}
                {overflowNav && moreContent && (
                  <div className={styles.moreMenuDivider} role="separator" />
                )}
                {moreContent}
              </PopoverContent>
            </Popover>
          ) : (
            primary
          )}
          {actions && (
            <div className={styles.unifiedFooterActions}>{actions}</div>
          )}
        </div>
      )}
    </div>
  );
}
