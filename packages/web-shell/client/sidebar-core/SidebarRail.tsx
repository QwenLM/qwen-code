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
import { HouseIcon, SettingsIcon, XIcon } from 'lucide-react';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from '../components/ui/popover';
import { shouldShowRailNavigationHint } from '../components/sidebar/mobile-sidebar-layout';
import { useI18n } from '../i18n';
import { WebShellThemeId, type WebShellTheme } from '../themeContext';
import styles from '../components/sidebar/WebShellSidebar.module.css';
import type { SidebarNavEntry } from './contract';
import { useBrandName } from '../brandContext';
import {
  keepPanelOpen,
  SidebarUnifiedFooter,
  type ExpandedSidebarFooter,
  type SidebarUnifiedFooterProps,
} from './SidebarUnifiedFooter';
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

const MORE_TRIGGER_SELECTOR = '[data-web-shell-rail-more-trigger]';
const MORE_PANEL_SELECTOR =
  '[data-web-shell-sidebar-more], [data-web-shell-update-manual], [data-web-shell-local-files-panel], [data-web-shell-desktop-relay-panel]';
const MORE_SELECTOR = `${MORE_TRIGGER_SELECTOR}, ${MORE_PANEL_SELECTOR}`;
const OVERFLOW_PILL_SELECTOR = '[data-web-shell-rail-overflow-pill]';

function composedClosest(
  element: Element | null,
  selector: string,
): Element | null {
  let current = element;
  while (current) {
    const match = current.closest(selector);
    if (match) return match;
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return null;
}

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
  aboveFooter?: ReactNode;
  expandedFooter?: ExpandedSidebarFooter;
  theme?: WebShellTheme;
  disconnected?: boolean;
  footerDisabled?: boolean;
  statusLevel?: SidebarUnifiedFooterProps['statusLevel'];
  /** Custom content for the single collapsed bottom-left menu trigger. */
  railFooterSlot?: ReactNode;
  /** Resource shortcut above Settings in the desktop rail. */
  collapsedHeadroom?: ReactNode;
  settingsActive: boolean;
  home: SidebarRailHome;
  /** Host-rendered compact warnings near the bottom of the rail. */
  healthStrips?: ReactNode;
  overloadInRail: boolean;
  diskInRail: boolean;
  /** Number of compact warnings to reserve space for in the rail. */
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
  collapseControl?: ReactNode;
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
  languageControl,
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
  collapseControl,
}: SidebarRailProps & {
  daemonStatus?: ReactNode;
  versionLabel?: string;
  themeControl?: SidebarFooterThemeControl | null;
  languageControl?: ReactNode;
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
            {languageControl}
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
              {collapseControl}
            </div>
          </nav>
        </DrawerContent>
      </Drawer>
      {moreExtras}
    </>
  );
}

export function SidebarRail({
  entries,
  mobileOpen,
  aboveFooter,
  expandedFooter,
  theme = WebShellThemeId.Dark,
  disconnected,
  footerDisabled,
  statusLevel = 'normal',
  railFooterSlot,
  collapsedHeadroom,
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
  collapseControl,
}: SidebarRailProps) {
  const { t, isRtl } = useI18n();
  const railStripCount =
    healthStripCount ?? (overloadInRail ? 1 : 0) + (diskInRail ? 1 : 0);
  const primaryRef = useRef<HTMLDivElement>(null);
  const hasRailControls =
    Boolean(collapsedHeadroom) || (!expandedFooter && settingsVisible);
  const hasHealthStrips = railStripCount > 0 && Boolean(healthStrips);
  const [railNavVisibleCount, setRailNavVisibleCount] = useState(
    entries.length,
  );
  const hasOverflow = railNavVisibleCount < entries.length;
  useLayoutEffect(() => {
    const primary = primaryRef.current;
    if (!primary) return;
    const rail = primary.parentElement!;
    const readings = hasRailControls ? primary.nextElementSibling : null;
    const homeButton = primary.querySelector<HTMLElement>(
      '[data-web-shell-home-trigger]',
    )!;
    const pill = primary.querySelector<HTMLElement>(
      '[data-web-shell-rail-overflow-pill]',
    );
    const updateCount = () => {
      const gap = Number.parseFloat(getComputedStyle(primary).rowGap);
      const rowGap = Number.isFinite(gap) ? gap : 6;
      const rowHeight = homeButton.offsetHeight || 40;
      const step = rowHeight + rowGap;
      const strip = hasHealthStrips
        ? primary.querySelector<HTMLElement>(`.${styles.overloadStrip}`)
        : null;
      // Pinned readings can push the rail past its viewport. Only count the
      // space that remains before the rail needs to scroll.
      const overflow = readings ? rail.scrollHeight - rail.clientHeight : 0;
      const available =
        primary.clientHeight -
        overflow -
        rowHeight -
        railStripCount * ((strip?.offsetHeight || 32) + rowGap);
      if (!primary.clientHeight || entries.length * step <= available) {
        setRailNavVisibleCount(entries.length);
        return;
      }
      const roomWithPill = available - (pill?.offsetHeight || 22) - rowGap;
      setRailNavVisibleCount(Math.max(0, Math.floor(roomWithPill / step)));
    };
    updateCount();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateCount);
    for (const element of [primary, homeButton, pill, readings, rail]) {
      if (element) observer.observe(element, { box: 'border-box' });
    }
    return () => observer.disconnect();
  }, [
    entries.length,
    hasOverflow,
    hasHealthStrips,
    hasRailControls,
    railStripCount,
  ]);
  const [navigationHint, setNavigationHint] =
    useState<HTMLButtonElement | null>(null);
  const [hintLabel, setHintLabel] = useState<string | null>(null);
  const railHintDisabled = Boolean(mobileOpen);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a poll can relabel or remove the same button during commit
  useLayoutEffect(() => {
    if (navigationHint === null) return;
    if (railHintDisabled || !navigationHint.isConnected) {
      setNavigationHint(null);
      return;
    }
    setHintLabel(navigationHint.getAttribute('aria-label'));
  });

  const visibleRailNavEntries = entries.slice(0, railNavVisibleCount);
  const overflowRailNavEntries = entries.slice(railNavVisibleCount);
  const hasActiveOverflowNav = overflowRailNavEntries.some(
    (entry) => entry.active,
  );
  const finalMoreVisible =
    hasBaseMoreContent || overflowRailNavEntries.length > 0;
  const showGearDisconnect =
    disconnected && !finalMoreVisible && settingsVisible;
  const settings = settingsVisible && (
    <button
      type="button"
      className={`${styles.collapseButton} ${styles.railSettingsButton}`}
      data-web-shell-settings-shortcut
      title={expandedFooter ? t('sidebar.settings') : undefined}
      aria-label={t('sidebar.settings')}
      aria-description={
        showGearDisconnect ? t('status.disconnected') : undefined
      }
      aria-current={settingsActive ? 'page' : undefined}
      onClick={onSettingsClick}
    >
      <SettingsIcon size={17} strokeWidth={1.8} aria-hidden="true" />
      {showGearDisconnect && (
        <span
          className={styles.railStatusRing}
          data-web-shell-status-ring
          data-level="critical"
          aria-hidden="true"
        />
      )}
    </button>
  );
  const focusInMoreRef = useRef(false);
  const focusOnOverflowRef = useRef(false);
  const suppressFocusRestoreRef = useRef(false);
  const lastFocusTargetRef = useRef<Element | null>(null);
  const moreOpenRef = useRef(moreOpen);
  moreOpenRef.current = moreOpen;
  useEffect(() => {
    const findTarget = (event: Event, selector: string): Element | null => {
      const path =
        typeof event.composedPath === 'function'
          ? event.composedPath()
          : [event.target];
      for (const node of path) {
        if (node instanceof Element && node.matches(selector)) return node;
      }
      const target = event.target;
      return target instanceof Element ? target.closest(selector) : null;
    };
    const currentRailRoot = () =>
      primaryRef.current?.closest('[data-web-shell-navigation-rail]')
        ?.parentElement ?? primaryRef.current?.parentElement;
    const handleFocusIn = (event: FocusEvent) => {
      const path =
        typeof event.composedPath === 'function'
          ? event.composedPath()
          : [event.target];
      lastFocusTargetRef.current =
        path.find((node): node is Element => node instanceof Element) ??
        (event.target instanceof Element ? event.target : null);
      const railRoot = currentRailRoot();
      const trigger = findTarget(event, MORE_TRIGGER_SELECTOR);
      const panel = findTarget(event, MORE_PANEL_SELECTOR);
      const overflow = findTarget(event, OVERFLOW_PILL_SELECTOR);
      focusOnOverflowRef.current = Boolean(
        overflow && (!railRoot || railRoot.contains(overflow)),
      );
      focusInMoreRef.current = Boolean(
        (trigger && (!railRoot || railRoot.contains(trigger))) ||
          (panel && moreOpenRef.current),
      );
      if (focusOnOverflowRef.current || focusInMoreRef.current) {
        suppressFocusRestoreRef.current = false;
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (findTarget(event, `${MORE_SELECTOR}, ${OVERFLOW_PILL_SELECTOR}`)) {
        suppressFocusRestoreRef.current = false;
      } else {
        focusInMoreRef.current = false;
        focusOnOverflowRef.current = false;
        suppressFocusRestoreRef.current = true;
      }
    };
    const handleBlur = () => {
      focusInMoreRef.current = false;
      focusOnOverflowRef.current = false;
      suppressFocusRestoreRef.current = true;
    };
    const roots = new Set<EventTarget>([document]);
    const railRootNode = primaryRef.current?.getRootNode();
    if (railRootNode instanceof ShadowRoot) roots.add(railRootNode);
    const portalShadowRoot = document.querySelector(
      '[data-web-shell-shadow-host="portals"]',
    )?.shadowRoot;
    if (portalShadowRoot) roots.add(portalShadowRoot);
    const focusListener = handleFocusIn as EventListener;
    const pointerListener = handlePointerDown as EventListener;
    for (const root of roots) {
      root.addEventListener('focusin', focusListener);
      root.addEventListener('pointerdown', pointerListener, true);
    }
    window.addEventListener('blur', handleBlur);
    return () => {
      for (const root of roots) {
        root.removeEventListener('focusin', focusListener);
        root.removeEventListener('pointerdown', pointerListener, true);
      }
      window.removeEventListener('blur', handleBlur);
    };
  }, [moreOpen]);
  useLayoutEffect(() => {
    let active: Element | null = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    const railRoot =
      primaryRef.current?.closest('[data-web-shell-navigation-rail]')
        ?.parentElement ?? primaryRef.current?.parentElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (Boolean(active.shadowRoot && !active.shadowRoot.activeElement) &&
        lastFocusTargetRef.current !== active);
    if (!focusLost && active) {
      if (suppressFocusRestoreRef.current) return;
      const trigger = composedClosest(active, MORE_TRIGGER_SELECTOR);
      const panel = composedClosest(active, MORE_PANEL_SELECTOR);
      const overflow = composedClosest(active, OVERFLOW_PILL_SELECTOR);
      focusOnOverflowRef.current = Boolean(
        overflow && (!railRoot || railRoot.contains(overflow)),
      );
      focusInMoreRef.current = Boolean(
        (trigger && (!railRoot || railRoot.contains(trigger))) ||
          (panel && moreOpenRef.current),
      );
      return;
    }
    if (!focusLost || (!focusInMoreRef.current && !focusOnOverflowRef.current))
      return;
    focusInMoreRef.current = false;
    focusOnOverflowRef.current = false;
    const fallback =
      (finalMoreVisible
        ? railRoot?.querySelector<HTMLElement>(MORE_TRIGGER_SELECTOR)
        : null) ??
      railRoot?.querySelector<HTMLElement>(
        '[data-web-shell-settings-shortcut]',
      ) ??
      primaryRef.current?.querySelector<HTMLElement>(
        '[data-web-shell-home-trigger]',
      ) ??
      railRoot?.querySelector<HTMLElement>(OVERFLOW_PILL_SELECTOR);
    fallback?.focus({ preventScroll: true });
  });
  useEffect(() => {
    if (!finalMoreVisible) onMoreOpenChange(false);
  }, [finalMoreVisible, onMoreOpenChange]);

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
        onPointerOver={(event) => {
          const button = (event.target as Element).closest('button');
          const resourcePopoverOpen = Boolean(
            event.currentTarget.querySelector(
              '[data-web-shell-resource-trigger][aria-expanded="true"]',
            ),
          );
          const suppressed =
            moreOpen ||
            resourcePopoverOpen ||
            Boolean(button?.hasAttribute('data-daemon-resource-pill')) ||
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
          const resourcePopoverOpen = Boolean(
            event.currentTarget.querySelector(
              '[data-web-shell-resource-trigger][aria-expanded="true"]',
            ),
          );
          const suppressed =
            moreOpen ||
            resourcePopoverOpen ||
            Boolean(button?.hasAttribute('data-daemon-resource-pill')) ||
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
        {collapseControl && (
          <div className={styles.railTopSlot} data-web-shell-rail-top-slot>
            {collapseControl}
          </div>
        )}
        <div
          ref={primaryRef}
          className={styles.railPrimary}
          data-web-shell-rail-primary
        >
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
          {overflowRailNavEntries.length > 0 && (
            <button
              type="button"
              className={styles.railOverflowPill}
              data-web-shell-rail-overflow-pill
              aria-label={`${t('sidebar.more')} (+${overflowRailNavEntries.length})`}
              aria-expanded={moreOpen}
              aria-current={hasActiveOverflowNav ? 'page' : undefined}
              onClick={() => onMoreOpenChange(!moreOpen)}
            >
              +{overflowRailNavEntries.length}
            </button>
          )}
          {railStripCount > 0 && healthStrips}
        </div>
        {hasRailControls && (
          <div
            className={styles.railCollapsedHeadroom}
            data-web-shell-rail-headroom={collapsedHeadroom ? '' : undefined}
          >
            {collapsedHeadroom}
            {!expandedFooter && settings}
          </div>
        )}
      </nav>
      <SidebarUnifiedFooter
        above={aboveFooter}
        expanded={expandedFooter}
        theme={theme}
        mobileOpen={mobileOpen}
        disconnected={disconnected && (!footerDisabled || finalMoreVisible)}
        railFooterSlot={railFooterSlot}
        statusLevel={statusLevel}
        showStatusRing={!(collapsedHeadroom && statusLevel !== 'normal')}
        moreVisible={finalMoreVisible}
        moreActive={hasActiveOverflowNav || moreActive}
        settings={settings}
        moreOpen={moreOpen}
        onMoreOpenChange={onMoreOpenChange}
        moreContent={hasBaseMoreContent && moreContent}
        overflowNav={
          overflowRailNavEntries.length > 0 && (
            <div
              className={styles.moreOverflowNav}
              data-web-shell-rail-overflow-nav
            >
              <NavigationItems entries={overflowRailNavEntries} />
            </div>
          )
        }
      />
      {moreExtras}
      <PopoverContent
        role="tooltip"
        side={isRtl ? 'left' : 'right'}
        sideOffset={8}
        className="pointer-events-none w-auto bg-black px-3 py-1.5 text-xs text-white duration-0 data-open:animate-none data-closed:animate-none"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onFocusOutside={(event) => {
          // Radix sees Tab between virtual anchors as leaving the previous hint.
          const path = event.detail.originalEvent.composedPath();
          const rail = primaryRef.current?.parentElement;
          if ((rail && path.includes(rail)) || path[0] === navigationHint) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        {hintLabel}
      </PopoverContent>
    </Popover>
  );
}
