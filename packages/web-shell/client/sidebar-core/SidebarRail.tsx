/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { EllipsisIcon, HouseIcon, SettingsIcon, XIcon } from 'lucide-react';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from '../components/ui/popover';
import { shouldShowRailNavigationHint } from '../components/sidebar/mobile-sidebar-layout';
import { useI18n } from '../i18n';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import type { SidebarNavEntry } from './contract';
import { useBrandName } from '../brandContext';
import {
  SidebarThemeButton,
  type SidebarFooterThemeControl,
} from './SidebarFooter';
import {
  Drawer,
  DrawerContent,
  DrawerPortal,
  DrawerTitle,
} from '../components/ui/drawer';

export interface SidebarPrimaryNavProps {
  entries: readonly SidebarNavEntry[];
  collapsed: boolean;
  /** Host-rendered content appended after the entries. */
  children?: ReactNode;
}

/** Shared primary navigation list for the plain (non-rail) layout. */
export function SidebarPrimaryNav({
  entries,
  collapsed,
  children,
}: SidebarPrimaryNavProps) {
  return (
    <div className={styles.primaryNav}>
      {entries.map((entry) => (
        <button
          key={entry.key}
          className={styles.pluginButton}
          type="button"
          data-testid={entry.testId}
          data-web-shell-sidebar-custom-item={entry.customId}
          title={entry.label}
          aria-label={entry.label}
          aria-current={entry.customId && entry.active ? 'page' : undefined}
          disabled={entry.disabled}
          onClick={entry.onClick}
        >
          <span className={styles.navIcon}>
            {entry.icon}
            {collapsed && entry.iconOverlay}
          </span>
          {!collapsed && (
            <>
              <span>{entry.displayLabel ?? entry.label}</span>
              {entry.trailingBadge}
            </>
          )}
        </button>
      ))}
      {children}
    </div>
  );
}

export interface SidebarRailHome {
  /** Accessible status suffix, e.g. an approval waiting on the user. */
  statusLabel?: string;
  active: boolean;
  expanded: boolean;
  previewAvailable: boolean;
  /** Host-rendered attention badge inside the Home icon. */
  badge?: ReactNode;
  triggerRef: Ref<HTMLButtonElement>;
  onClick: () => void;
  onPointerEnter: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}

export interface SidebarRailProps {
  entries: readonly SidebarNavEntry[];
  mobileOpen?: boolean;
  settingsActive: boolean;
  home: SidebarRailHome;
  /** Host-rendered compact health strips above the Home entry. */
  healthStrips?: ReactNode;
  overloadInRail: boolean;
  diskInRail: boolean;
  /** Exact health-strip count rendered above Home (0–4); falls back to the two legacy booleans. */
  healthStripCount?: number;
  hasBaseMoreContent: boolean;
  /** Whether the active page belongs to a footer view inside the More menu. */
  moreActive?: boolean;
  moreOpen: boolean;
  onMoreOpenChange: (open: boolean) => void;
  settingsVisible: boolean;
  onSettingsClick: () => void;
  /** Shared footer content shown inside the More popover. */
  moreContent?: ReactNode;
  /** Host controls rendered inside the More popover (portal sources). */
  moreExtras?: ReactNode;
  footerAction?: ReactNode;
  collapseControl?: ReactNode;
}

function keepPanelOpen(event: CustomEvent<{ originalEvent: Event }>) {
  const target = event.detail.originalEvent.composedPath()[0] ?? event.target;
  if (
    target instanceof Element &&
    target.closest(
      '[data-web-shell-local-files-panel], [data-web-shell-desktop-relay-panel], [data-web-shell-update-manual]',
    )
  )
    event.preventDefault();
}

function NavigationItems({ entries }: { entries: readonly SidebarNavEntry[] }) {
  return entries.map((entry) => (
    <button
      key={entry.key}
      className={styles.footerButton}
      type="button"
      data-testid={entry.testId}
      data-web-shell-sidebar-custom-item={entry.customId}
      aria-label={entry.label}
      aria-current={entry.active ? 'page' : undefined}
      disabled={entry.disabled}
      onClick={entry.onClick}
    >
      <span className={styles.navIcon}>{entry.icon}</span>
      <span className={styles.footerButtonLabel}>
        {entry.displayLabel ?? entry.label}
      </span>
      {entry.trailingBadge}
    </button>
  ));
}

function NavigationGroup({ rows }: { rows: SidebarNavEntry[][] }) {
  const visible = rows.filter((row) => row.length);
  if (!visible.length) return null;
  return (
    <div className={styles.navigationGroup}>
      {visible.map((row) => (
        <div className={styles.navigationPair} key={row[0]!.key}>
          <NavigationItems entries={row} />
        </div>
      ))}
    </div>
  );
}

export function SidebarNavigationSheet({
  daemonStatus,
  versionLabel,
  themeControl,
  promoteLive = false,
  entries,
  home,
  settingsActive,
  settingsVisible,
  onSettingsClick,
  moreOpen,
  onMoreOpenChange,
  hasBaseMoreContent,
  moreContent,
  moreExtras,
  overloadInRail,
  diskInRail,
  healthStripCount,
  healthStrips,
  footerAction,
  collapseControl,
}: SidebarRailProps & {
  daemonStatus?: ReactNode;
  versionLabel?: string;
  themeControl?: SidebarFooterThemeControl | null;
  promoteLive?: boolean;
}) {
  const { t } = useI18n();
  const railStripCount =
    healthStripCount ?? (overloadInRail ? 1 : 0) + (diskInRail ? 1 : 0);
  const brand = useBrandName();
  const remaining = new Map(entries.map((entry) => [entry.key, entry]));
  remaining.set('home', {
    key: 'home',
    label: t('sidebar.home'),
    icon: <HouseIcon size={18} />,
    active: home.active,
    onClick: home.onClick,
  });
  const take = (...keys: string[]) =>
    keys.flatMap((key) => {
      const entry = remaining.get(key);
      remaining.delete(key);
      return entry ? [entry] : [];
    });
  const livePromoted = Boolean(promoteLive && remaining.has('live'));
  const work = livePromoted
    ? [
        take('home', 'sessions'),
        take('live', 'event-inbox'),
        take('goals', 'artifacts'),
      ]
    : [
        take('home', 'sessions'),
        take('event-inbox'),
        take('goals', 'artifacts'),
      ];
  const automation = [take('scheduledTasks', 'prWatches'), take('workflows')];
  const toolPairs: string[][] = [];
  if (remaining.has('channel-events')) {
    toolPairs.push(['channels', 'channel-events']);
    if (livePromoted) {
      toolPairs.push(['plugins', 'agents']);
    } else {
      toolPairs.push(['live', 'plugins'], ['agents']);
    }
  } else if (livePromoted) {
    toolPairs.push(['channels', 'plugins'], ['agents']);
  } else {
    toolPairs.push(['channels', 'live'], ['plugins', 'agents']);
  }
  const tools = toolPairs.map((keys) => take(...keys));
  for (const entry of remaining.values()) work.push([entry]);
  return (
    <>
      <Drawer open={moreOpen} onOpenChange={onMoreOpenChange} modal={false}>
        <DrawerPortal>
          <div
            aria-hidden="true"
            className="fixed inset-0 z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+1)] bg-black/20"
          />
        </DrawerPortal>
        <DrawerContent
          aria-describedby={undefined}
          data-web-shell-sidebar-more
          className="z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)] px-3 pb-[max(1rem,env(safe-area-inset-bottom))]"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (typeof home.triggerRef === 'object')
              home.triggerRef?.current?.focus({ preventScroll: true });
          }}
          onInteractOutside={keepPanelOpen}
        >
          <div className="flex shrink-0 items-center ps-2">
            <DrawerTitle className="me-auto">
              {t('sidebar.navigation')}
            </DrawerTitle>
            {themeControl && (
              <SidebarThemeButton
                className="grid size-11 shrink-0 place-items-center"
                control={themeControl}
              />
            )}
            <button
              type="button"
              className="grid size-11 place-items-center"
              aria-label={t('common.close')}
              onClick={() => onMoreOpenChange(false)}
            >
              <XIcon size={18} />
            </button>
          </div>
          <nav
            className={`${styles.moreMenu} ${styles.navigationSheet}`}
            aria-label={t('sidebar.navigation')}
          >
            {railStripCount > 0 && healthStrips}
            <NavigationGroup rows={work} />
            <NavigationGroup rows={automation} />
            <NavigationGroup rows={tools} />
            <div className={styles.navigationSystem}>
              {hasBaseMoreContent && moreContent}
              <div className={styles.navigationPair}>
                {daemonStatus}
                {settingsVisible && (
                  <button
                    type="button"
                    className={styles.footerButton}
                    aria-label={t('sidebar.settings')}
                    aria-current={settingsActive ? 'page' : undefined}
                    onClick={onSettingsClick}
                  >
                    <span className={styles.navIcon}>
                      <SettingsIcon size={18} />
                    </span>
                    <span className={styles.footerButtonLabel}>
                      {t('sidebar.settings')}
                    </span>
                    {versionLabel && (
                      <span
                        className={styles.version}
                        title={`${brand} ${versionLabel}`}
                      >
                        {versionLabel}
                      </span>
                    )}
                  </button>
                )}
              </div>
              {footerAction}
              {collapseControl}
            </div>
          </nav>
        </DrawerContent>
      </Drawer>
      {moreExtras}
    </>
  );
}

const RAIL_ITEM_HEIGHT = 40;
const RAIL_ITEM_GAP = 6;
const RAIL_ITEM_STEP = RAIL_ITEM_HEIGHT + RAIL_ITEM_GAP;
const RAIL_SECTION_GAP = 16;

/**
 * Shared navigation rail: Home entry, overflow-aware primary navigation,
 * keyboard/pointer navigation hints, and the rail footer with the More
 * popover. Entries and all backend-specific affordances are host-supplied;
 * the More open state is controlled so the host can close it on navigation.
 */
export function SidebarRail({
  entries,
  mobileOpen,
  settingsActive,
  home,
  healthStrips,
  overloadInRail,
  diskInRail,
  healthStripCount,
  hasBaseMoreContent,
  moreActive = false,
  moreOpen,
  onMoreOpenChange,
  settingsVisible,
  onSettingsClick,
  moreContent,
  moreExtras,
  footerAction,
  collapseControl,
}: SidebarRailProps) {
  const { t, isRtl } = useI18n();
  const railStripCount =
    healthStripCount ?? (overloadInRail ? 1 : 0) + (diskInRail ? 1 : 0);
  const railNavRef = useRef<HTMLElement>(null);
  const [railHeight, setRailHeight] = useState(0);
  useLayoutEffect(() => {
    const element = railNavRef.current;
    if (!element) return;
    const updateHeight = () => {
      const computed =
        typeof window !== 'undefined' &&
        typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(element)
          : null;
      const parsedPaddingY =
        (Number.parseFloat(computed?.paddingTop ?? '') || 0) +
        (Number.parseFloat(computed?.paddingBottom ?? '') || 0);
      const paddingY = parsedPaddingY > 0 ? parsedPaddingY : 20;
      const next = Math.max(0, Math.round(element.clientHeight - paddingY));
      setRailHeight((current) => (current === next ? current : next));
    };
    updateHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(element);
    return () => observer.disconnect();
  }, [mobileOpen]);
  const [navigationHint, setNavigationHint] =
    useState<HTMLButtonElement | null>(null);
  const railHintDisabled = Boolean(mobileOpen);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- must re-check every render: the hinted button can unmount while deps stay unchanged
  useEffect(() => {
    if (navigationHint === null) return;
    if (railHintDisabled || !navigationHint.isConnected) {
      setNavigationHint(null);
    }
  });

  const hasFooterAction =
    footerAction != null && typeof footerAction !== 'boolean';
  const railBaseFooterSlots =
    (settingsVisible ? 1 : 0) +
    (hasBaseMoreContent ? 1 : 0) +
    (hasFooterAction ? 1 : 0) +
    (collapseControl ? 1 : 0);
  const railBaseFooterHeight =
    railBaseFooterSlots > 0
      ? railBaseFooterSlots * RAIL_ITEM_HEIGHT +
        (railBaseFooterSlots - 1) * RAIL_ITEM_GAP
      : 0;
  const railNavAvailableWithoutExtraMore =
    railHeight -
    RAIL_ITEM_HEIGHT -
    railStripCount * 38 -
    (railBaseFooterHeight > 0 ? railBaseFooterHeight + RAIL_SECTION_GAP : 0) -
    RAIL_ITEM_GAP;
  const railNavTotalHeight =
    entries.length > 0 ? entries.length * RAIL_ITEM_STEP - RAIL_ITEM_GAP : 0;
  const railNavOverflows =
    railHeight > 0 &&
    entries.length > 0 &&
    railNavTotalHeight > railNavAvailableWithoutExtraMore;
  const railNavVisibleCount = !railNavOverflows
    ? entries.length
    : (() => {
        const extraMoreHeight = hasBaseMoreContent
          ? 0
          : railBaseFooterSlots > 0
            ? RAIL_ITEM_STEP
            : RAIL_ITEM_HEIGHT + RAIL_SECTION_GAP;
        const availWithMore =
          railNavAvailableWithoutExtraMore - extraMoreHeight;
        return Math.max(
          0,
          Math.floor((availWithMore + RAIL_ITEM_GAP) / RAIL_ITEM_STEP),
        );
      })();
  const visibleRailNavEntries = entries.slice(0, railNavVisibleCount);
  const overflowRailNavEntries = entries.slice(railNavVisibleCount);
  const hasActiveOverflowNav = overflowRailNavEntries.some(
    (entry) => entry.active,
  );
  const railMoreButtonVisible =
    hasBaseMoreContent || overflowRailNavEntries.length > 0;
  const railFooterVisible = railBaseFooterSlots > 0 || railMoreButtonVisible;
  useEffect(() => {
    if (!railMoreButtonVisible) onMoreOpenChange(false);
  }, [railMoreButtonVisible, onMoreOpenChange]);

  return (
    <Popover
      open={!railHintDisabled && navigationHint !== null}
      onOpenChange={(open) => {
        if (!open) setNavigationHint(null);
      }}
    >
      {!railHintDisabled && navigationHint && (
        <PopoverAnchor virtualRef={{ current: navigationHint }} />
      )}
      <nav
        ref={railNavRef}
        onPointerOver={(event) => {
          const button = (event.target as Element).closest('button');
          const suppressed =
            moreOpen ||
            Boolean(button?.hasAttribute('data-web-shell-overload-strip')) ||
            Boolean(button?.hasAttribute('data-web-shell-disk-strip')) ||
            Boolean(button?.hasAttribute('data-web-shell-host-memory-strip')) ||
            Boolean(
              button?.hasAttribute('data-web-shell-resource-headroom-strip'),
            ) ||
            Boolean(
              home.previewAvailable &&
                button?.hasAttribute('data-web-shell-home-trigger'),
            ) ||
            !event.currentTarget.contains(button);
          setNavigationHint(
            shouldShowRailNavigationHint({
              mobileOpen: Boolean(mobileOpen),
              trigger: 'pointer',
              pointerType: event.pointerType,
              button,
              suppressed,
            })
              ? button
              : null,
          );
        }}
        onPointerOut={(event) => {
          const button = (event.target as Element).closest('button');
          if (
            !(event.relatedTarget instanceof Node) ||
            !button?.contains(event.relatedTarget)
          ) {
            setNavigationHint(null);
          }
        }}
        onFocusCapture={(event) => {
          const button = event.target.closest('button');
          const suppressed =
            moreOpen ||
            Boolean(
              home.previewAvailable &&
                button?.hasAttribute('data-web-shell-home-trigger'),
            ) ||
            !event.currentTarget.contains(button);
          setNavigationHint(
            shouldShowRailNavigationHint({
              mobileOpen: Boolean(mobileOpen),
              trigger: 'focus',
              button,
              suppressed,
            })
              ? button
              : null,
          );
        }}
        onBlurCapture={() => setNavigationHint(null)}
        onClickCapture={() => setNavigationHint(null)}
        className={styles.rail}
        aria-label={t('sidebar.navigation')}
        data-web-shell-navigation-rail
      >
        <div className={styles.railPrimary}>
          {railStripCount > 0 && healthStrips}
          <button
            type="button"
            className={styles.pluginButton}
            aria-label={
              home.statusLabel
                ? `${t('sidebar.home')}: ${home.statusLabel}`
                : t('sidebar.home')
            }
            aria-current={home.active ? 'page' : undefined}
            aria-expanded={home.expanded}
            aria-haspopup={home.previewAvailable ? 'dialog' : undefined}
            onClick={home.onClick}
            data-web-shell-home-trigger
            ref={home.triggerRef}
            onPointerEnter={home.onPointerEnter}
          >
            <span className={styles.navIcon}>
              <HouseIcon size={16} strokeWidth={1.2} />
              {home.badge}
            </span>
          </button>
          {visibleRailNavEntries.length > 0 && (
            <div className={styles.primaryNav}>
              {visibleRailNavEntries.map((entry) => (
                <button
                  key={entry.key}
                  className={styles.pluginButton}
                  type="button"
                  data-testid={entry.testId}
                  data-web-shell-sidebar-custom-item={entry.customId}
                  aria-label={entry.label}
                  aria-current={entry.active ? 'page' : undefined}
                  disabled={entry.disabled}
                  onClick={entry.onClick}
                >
                  <span className={styles.navIcon}>
                    {entry.icon}
                    {entry.iconOverlay}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        {railFooterVisible && (
          <div className={styles.footer} data-web-shell-rail-footer>
            {settingsVisible && (
              <button
                className={styles.collapseButton}
                type="button"
                data-web-shell-rail-settings
                aria-label={t('sidebar.settings')}
                aria-current={settingsActive ? 'page' : undefined}
                onClick={onSettingsClick}
              >
                <span className={`${styles.navIcon} ${styles.settingsIcon}`}>
                  <SettingsIcon size={16} strokeWidth={1.2} />
                </span>
              </button>
            )}
            {railMoreButtonVisible && (
              <Popover open={moreOpen} onOpenChange={onMoreOpenChange}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className={styles.collapseButton}
                    aria-label={t('sidebar.more')}
                    aria-current={
                      hasActiveOverflowNav || moreActive ? 'page' : undefined
                    }
                    data-web-shell-rail-more-trigger
                    data-has-overflow={
                      overflowRailNavEntries.length > 0 ? 'true' : undefined
                    }
                  >
                    <EllipsisIcon size={16} strokeWidth={1.2} />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  side={isRtl ? 'left' : 'right'}
                  align="end"
                  sideOffset={8}
                  className={styles.moreMenu}
                  aria-label={t('sidebar.more')}
                  data-web-shell-sidebar-more
                  onInteractOutside={keepPanelOpen}
                >
                  {overflowRailNavEntries.length > 0 && (
                    <div
                      className={styles.moreOverflowNav}
                      data-web-shell-rail-overflow-nav
                    >
                      <NavigationItems entries={overflowRailNavEntries} />
                    </div>
                  )}
                  {overflowRailNavEntries.length > 0 && hasBaseMoreContent && (
                    <div className={styles.moreMenuDivider} role="separator" />
                  )}
                  {hasBaseMoreContent && moreContent}
                </PopoverContent>
                {moreExtras}
              </Popover>
            )}
            {hasFooterAction && (
              <div
                data-web-shell-rail-action
                className="grid size-[40px] shrink-0 place-items-center"
              >
                {footerAction}
              </div>
            )}
            {collapseControl}
          </div>
        )}
      </nav>
      <PopoverContent
        role="tooltip"
        side={isRtl ? 'left' : 'right'}
        sideOffset={8}
        className="pointer-events-none w-auto bg-black px-3 py-1.5 text-xs text-white duration-0 data-open:animate-none data-closed:animate-none"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        {navigationHint?.getAttribute('aria-label')}
      </PopoverContent>
    </Popover>
  );
}
