/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, type ReactNode } from 'react';
import { ChevronUpIcon, MoreHorizontal } from 'lucide-react';
import { useBrandName } from '../brandContext';
import { useI18n } from '../i18n';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '../components/ui/popover';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import type { WebShellTheme } from '../themeContext';
import { hasSidebarSlotContent } from './footer-slots';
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
  primary?: ReactNode;
  actions?: ReactNode;
  versionLabel?: string;
}

export interface SidebarUnifiedFooterProps {
  above?: ReactNode;
  expanded?: ExpandedSidebarFooter;
  theme: WebShellTheme;
  mobileOpen?: boolean;
  disconnected?: boolean;
  railFooterSlot?: ReactNode;
  statusLevel?: 'normal' | 'elevated' | 'warning' | 'critical';
  showStatusRing?: boolean;
  settings?: ReactNode;
  moreVisible: boolean;
  moreActive?: boolean;
  moreOpen: boolean;
  onMoreOpenChange: (open: boolean) => void;
  moreContent?: ReactNode;
  overflowNav?: ReactNode;
}

export function SidebarUnifiedFooter({
  above,
  expanded,
  theme,
  mobileOpen,
  disconnected,
  railFooterSlot,
  statusLevel = 'normal',
  showStatusRing = true,
  settings,
  moreVisible,
  moreActive,
  moreOpen,
  onMoreOpenChange,
  moreContent,
  overflowNav,
}: SidebarUnifiedFooterProps) {
  const { t, isRtl } = useI18n();
  const brandName = useBrandName();
  const overflowOpener = useRef<HTMLButtonElement | null>(null);
  const { waterline, primary, actions, versionLabel } = expanded ?? {};
  const hasPrimary = hasSidebarSlotContent(primary);
  const hasRailFooterSlot = hasSidebarSlotContent(railFooterSlot);
  const hasAbove = hasSidebarSlotContent(above);
  const hasWaterline = hasSidebarSlotContent(waterline);
  const hasActions = hasSidebarSlotContent(actions);
  const staticDisconnect = disconnected && !moreVisible && !settings;
  const hasRow = Boolean(
    moreVisible ||
      hasPrimary ||
      hasActions ||
      hasRailFooterSlot ||
      staticDisconnect ||
      (expanded && settings),
  );
  if (!hasWaterline && !hasAbove && !hasRow) return null;

  const useEllipsis =
    moreVisible && !expanded && !mobileOpen && !hasRailFooterSlot;
  const gearCarriesDisconnect = !moreVisible && Boolean(settings);
  const showDisconnect = !expanded && disconnected;
  const moreDescription = disconnected ? t('status.disconnected') : undefined;
  const label = expanded ? (
    hasPrimary ? (
      primary
    ) : (
      <>
        {(showStatusRing || disconnected) &&
          !(gearCarriesDisconnect && disconnected) && (
            <span
              className={styles.dockStatusDot}
              data-level={disconnected ? 'critical' : statusLevel}
              aria-hidden="true"
            />
          )}
        <span className={styles.dockPrimaryLabel}>{brandName}</span>
        {versionLabel && (
          <span className={styles.dockVersion}>{versionLabel}</span>
        )}
      </>
    )
  ) : (
    <>
      {useEllipsis ? (
        <MoreHorizontal size={17} strokeWidth={1.8} aria-hidden="true" />
      ) : hasRailFooterSlot ? (
        railFooterSlot
      ) : (
        <SidebarBrandMark theme={theme} className={styles.railBrandMark} />
      )}
      {(useEllipsis ? disconnected : showStatusRing || showDisconnect) &&
        !(gearCarriesDisconnect && disconnected) && (
          <span
            className={styles.railStatusRing}
            data-web-shell-status-ring
            data-level={showDisconnect ? 'critical' : statusLevel}
            aria-hidden="true"
          />
        )}
    </>
  );
  const staticLabel = expanded ? (
    <div
      className={`${styles.unifiedPrimaryTrigger} ${styles.unifiedPrimaryStatic}`}
    >
      {label}
      {staticDisconnect && (
        <span className="sr-only">{t('status.disconnected')}</span>
      )}
    </div>
  ) : hasRailFooterSlot || staticDisconnect ? (
    <div className={`${styles.railBrandButton} ${styles.railBrandStatic}`}>
      {label}
      {staticDisconnect && (
        <span className="sr-only">{t('status.disconnected')}</span>
      )}
    </div>
  ) : null;

  return (
    <div
      className={styles.unifiedFooter}
      data-web-shell-unified-footer={expanded ? '' : undefined}
      hidden={!expanded && !hasRow}
    >
      {hasWaterline && (
        <div className={styles.unifiedFooterWaterline}>{waterline}</div>
      )}
      {hasAbove && (
        <div
          hidden={!expanded}
          className={`${styles.unifiedFooterAbove} ${styles.homeFooter}`}
        >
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
                      : useEllipsis
                        ? `${styles.collapseButton} ${styles.railMoreButton}`
                        : styles.railBrandButton
                  }
                  aria-label={t('sidebar.more')}
                  aria-description={moreDescription}
                  title={expanded ? undefined : t('sidebar.more')}
                  aria-current={moreActive ? 'page' : undefined}
                  data-web-shell-rail-more-trigger
                  data-has-overflow={overflowNav ? 'true' : undefined}
                >
                  {label}
                  {expanded && !hasPrimary && (
                    <ChevronUpIcon
                      size={14}
                      className={styles.dockChevron}
                      aria-hidden="true"
                    />
                  )}
                </button>
              </PopoverTrigger>
              <PopoverContent
                side={expanded ? 'top' : isRtl ? 'left' : 'right'}
                align={expanded ? 'start' : 'end'}
                sideOffset={8}
                className={styles.moreMenu}
                aria-label={t('sidebar.more')}
                data-web-shell-sidebar-more
                onOpenAutoFocus={() => {
                  let active: Element | null = document.activeElement;
                  while (active?.shadowRoot?.activeElement) {
                    active = active.shadowRoot.activeElement;
                  }
                  overflowOpener.current =
                    active?.closest<HTMLButtonElement>(
                      '[data-web-shell-rail-overflow-pill]',
                    ) ?? null;
                }}
                onInteractOutside={(event) => {
                  keepPanelOpen(event);
                  if (!event.defaultPrevented) overflowOpener.current = null;
                }}
                onCloseAutoFocus={(event) => {
                  if (overflowOpener.current?.isConnected) {
                    event.preventDefault();
                    overflowOpener.current.focus();
                  }
                  overflowOpener.current = null;
                }}
              >
                {overflowNav}
                {overflowNav && moreContent && (
                  <div className={styles.moreMenuDivider} role="separator" />
                )}
                {moreContent}
              </PopoverContent>
            </Popover>
          ) : (
            staticLabel
          )}
          {expanded && settings}
          {hasActions && (
            <div className={styles.unifiedFooterActions}>{actions}</div>
          )}
        </div>
      )}
    </div>
  );
}
