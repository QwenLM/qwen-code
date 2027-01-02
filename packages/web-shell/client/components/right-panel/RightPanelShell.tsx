/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ChevronRightIcon,
  ExpandIcon,
  PanelRightIcon,
  PlusIcon,
  ShrinkIcon,
} from 'lucide-react';
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { languageDirection, useI18n } from '../../i18n';
import { isFocusUnclaimed } from '../../utils/dom';
import { measureSessionTitleScroll } from '../sidebar/sessionTitleScroll';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { Skeleton } from '../ui/skeleton';
import styles from '../artifacts/ArtifactPanel.module.css';

/**
 * Backend-agnostic right-panel container chrome shared by the Daemon
 * ArtifactPanel and the Managed right panel. Hosts resolve titles, icons,
 * menu entries, empty actions, and tab content; this component never calls
 * daemon hooks so the standalone Managed entry can render it without daemon
 * context.
 */

/**
 * Shared drawer geometry utilities for both Daemon (App.tsx) and Managed
 * (ManagedRightPanel.tsx). Lives on a Tailwind-scanned client source path so
 * the `data-[vaul-drawer-direction=…]` rules are emitted once for both surfaces.
 */
export const RIGHT_PANEL_DRAWER_WIDTH_CLASSES =
  'shadow-2xl data-[vaul-drawer-direction=right]:w-[min(520px,calc(100vw-16px))] data-[vaul-drawer-direction=right]:sm:max-w-[520px] data-[vaul-drawer-direction=left]:w-[min(520px,calc(100vw-16px))] data-[vaul-drawer-direction=left]:sm:max-w-[520px]';
export const RIGHT_PANEL_DRAWER_FULLSCREEN_CLASSES =
  'data-[vaul-drawer-direction=right]:w-full data-[vaul-drawer-direction=right]:sm:max-w-none data-[vaul-drawer-direction=right]:rounded-none data-[vaul-drawer-direction=right]:border-0 data-[vaul-drawer-direction=right]:pt-[env(safe-area-inset-top)] data-[vaul-drawer-direction=right]:pr-[env(safe-area-inset-right)] data-[vaul-drawer-direction=right]:pb-[env(safe-area-inset-bottom)] data-[vaul-drawer-direction=right]:pl-[env(safe-area-inset-left)] data-[vaul-drawer-direction=left]:w-full data-[vaul-drawer-direction=left]:sm:max-w-none data-[vaul-drawer-direction=left]:rounded-none data-[vaul-drawer-direction=left]:border-0 data-[vaul-drawer-direction=left]:pt-[env(safe-area-inset-top)] data-[vaul-drawer-direction=left]:pr-[env(safe-area-inset-right)] data-[vaul-drawer-direction=left]:pb-[env(safe-area-inset-bottom)] data-[vaul-drawer-direction=left]:pl-[env(safe-area-inset-left)]';

export interface RightPanelTabDescriptor {
  id: string;
  title: string;
  /** Omitted for tabs named by their title alone (e.g. another session). */
  icon?: ReactNode;
  iconClassName?: string;
  closeLabel?: string;
}

export interface RightPanelMenuItem {
  key: string;
  icon?: ReactNode;
  label: string;
  disabled?: boolean;
  onSelect?: () => void;
}

export interface RightPanelMenuSeparator {
  key: string;
  separator: true;
}

export type RightPanelMenuEntry = RightPanelMenuItem | RightPanelMenuSeparator;

export interface RightPanelEmptyAction {
  key: string;
  icon?: ReactNode;
  title?: string;
  hint?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  busy?: boolean;
  testId?: string;
  sideTaskEntry?: boolean;
  chevronStrokeWidth?: number;
  buttonRef?: Ref<HTMLButtonElement>;
  onSelect?: (event?: MouseEvent<HTMLButtonElement>) => void;
  /** Host-rendered replacement for the standard action button. */
  node?: ReactNode;
}

export interface RightPanelShellProps {
  tabs: readonly RightPanelTabDescriptor[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  addButtonRef?: RefObject<HTMLButtonElement | null>;
  handoffFocusRef?: RefObject<HTMLButtonElement | null>;
  onAddMenuCloseAutoFocus?: (event: Event) => void;
  menuEntries?: readonly RightPanelMenuEntry[];
  menuTriggerRef?: RefObject<HTMLButtonElement | null>;
  emptyActions?: readonly RightPanelEmptyAction[];
  headerLeading?: ReactNode;
  /** Rendered only in fullscreen or drawer variant, matching the daemon panel. */
  banner?: ReactNode;
  explain?: ReactNode;
  bodyClassName?: string;
  restoring?: boolean;
  panelWidth?: number;
  variant?: 'docked' | 'drawer';
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  /**
   * Opt in to complete WAI-ARIA tabs semantics (roving tabIndex, Arrow/Home/End
   * navigation, aria-controls, role="tabpanel"). Off by default so the Daemon
   * ArtifactPanel DOM stays byte-identical to main.
   */
  tabpanelAccessibility?: boolean;
  onClose: () => void;
  /** Monotonic token that focuses and reveals the active tab after an open. */
  focusActiveTabRequest?: number;
  /** Optional resize separator rendered at the panel's inline start edge. */
  resizeHandle?: ReactNode;
  children?: ReactNode;
}

export function useRightPanelHandoffFocus(floating: boolean, open: boolean) {
  const focusRef = useRef<HTMLButtonElement>(null);
  const previousFloatingRef = useRef(floating);
  const openRef = useRef(open);
  openRef.current = open;
  const handoffGenerationRef = useRef(0);
  useLayoutEffect(() => {
    if (previousFloatingRef.current === floating) {
      if (!open) handoffGenerationRef.current += 1;
      return;
    }
    previousFloatingRef.current = floating;
    const generation = ++handoffGenerationRef.current;
    if (!open) return;
    const focusIfReady = () => {
      if (generation !== handoffGenerationRef.current || !openRef.current) {
        return;
      }
      const target = focusRef.current;
      if (!target?.isConnected) return;
      if (!isFocusUnclaimed(target.getRootNode())) return;
      target.focus();
    };
    if (focusRef.current) {
      if (isFocusUnclaimed(focusRef.current.getRootNode())) {
        focusRef.current.focus();
      }
      return;
    }
    // Portaled drawers can attach their header ref after the parent layout
    // effect; wait one microtask so the handoff still lands on the new shell.
    void Promise.resolve().then(focusIfReady);
  }, [floating, open]);
  return focusRef;
}

function CloseIcon() {
  return (
    <svg
      className={styles.tabCloseIcon}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m4.5 4.5 7 7M11.5 4.5l-7 7"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function RightPanelShell({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  addButtonRef,
  handoffFocusRef,
  onAddMenuCloseAutoFocus,
  menuEntries = [],
  menuTriggerRef,
  emptyActions = [],
  headerLeading,
  banner,
  explain,
  bodyClassName,
  restoring = false,
  panelWidth,
  variant = 'docked',
  fullscreen = false,
  onToggleFullscreen,
  tabpanelAccessibility = false,
  onClose,
  focusActiveTabRequest,
  resizeHandle,
  children,
}: RightPanelShellProps) {
  const { language, t } = useI18n();
  const idPrefix = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = Math.max(
    0,
    tabs.findIndex((tab) => tab.id === activeTabId),
  );
  const activeTab = tabs[activeIndex];
  const showAddMenu = Boolean(activeTab) && menuEntries.length > 0;
  const focusRequestRef = useRef(focusActiveTabRequest);
  useEffect(() => {
    if (
      focusActiveTabRequest === undefined ||
      focusRequestRef.current === focusActiveTabRequest
    ) {
      return;
    }
    focusRequestRef.current = focusActiveTabRequest;
    const tab = tabRefs.current[activeIndex];
    if (!tab) return;
    tab.focus({ preventScroll: true });
    // Reveal the close button alongside the focused tab.
    tab.parentElement?.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest',
    });
  }, [activeIndex, focusActiveTabRequest]);
  const panelId = tabpanelAccessibility ? `${idPrefix}-panel` : undefined;
  const activeTabDomId =
    tabpanelAccessibility && activeTab
      ? `${idPrefix}-tab-${activeIndex}`
      : undefined;

  const setAddButtonNode = (node: HTMLButtonElement | null) => {
    if (addButtonRef) addButtonRef.current = node;
    if (menuTriggerRef) menuTriggerRef.current = node;
    if (handoffFocusRef) handoffFocusRef.current = node;
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (!tabpanelAccessibility || tabs.length < 2) return;
    const isRtl = languageDirection(language) === 'rtl';
    let nextIndex: number | undefined;
    if (event.key === 'ArrowRight') {
      nextIndex = isRtl
        ? (index - 1 + tabs.length) % tabs.length
        : (index + 1) % tabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = isRtl
        ? (index + 1) % tabs.length
        : (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === undefined || nextIndex === index) return;
    event.preventDefault();
    const target = tabs[nextIndex];
    if (!target) return;
    onSelectTab(target.id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <aside
      className={`${styles.panel} ${variant === 'drawer' ? styles.panelDrawer : ''} ${fullscreen ? styles.panelFullscreen : ''}`}
      style={
        variant === 'docked' && panelWidth && !fullscreen
          ? { flexBasis: panelWidth, width: panelWidth }
          : undefined
      }
      aria-label={t('common.rightPanel')}
    >
      {resizeHandle}
      <div className={styles.header}>
        {tabs.length > 0 && (
          <div
            className={styles.tabs}
            role="tablist"
            aria-label={t('common.rightPanel')}
          >
            {tabs.map((tab, index) => {
              const isActive = tab.id === activeTab?.id;
              return (
                <div
                  key={tab.id}
                  className={[styles.tabItem, isActive ? styles.tabActive : '']
                    .filter(Boolean)
                    .join(' ')}
                >
                  <button
                    ref={(node) => {
                      tabRefs.current[index] = node;
                    }}
                    type="button"
                    role="tab"
                    id={
                      tabpanelAccessibility
                        ? `${idPrefix}-tab-${index}`
                        : undefined
                    }
                    aria-controls={panelId}
                    tabIndex={
                      tabpanelAccessibility ? (isActive ? 0 : -1) : undefined
                    }
                    aria-selected={isActive}
                    className={styles.tab}
                    onClick={() => onSelectTab(tab.id)}
                    onKeyDown={
                      tabpanelAccessibility
                        ? (event) => handleTabKeyDown(event, index)
                        : undefined
                    }
                    onMouseEnter={(event) =>
                      measureSessionTitleScroll(event.currentTarget)
                    }
                    onFocus={(event) =>
                      measureSessionTitleScroll(event.currentTarget)
                    }
                    title={tab.title}
                  >
                    {tab.icon && (
                      <span
                        className={`${styles.tabIcon} ${tab.iconClassName ?? ''}`}
                        aria-hidden="true"
                      >
                        {tab.icon}
                      </span>
                    )}
                    <span
                      className={styles.tabTitle}
                      data-web-shell-session-title
                    >
                      <span className={styles.tabTitleInner}>{tab.title}</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className={styles.tabCloseButton}
                    onClick={() => onCloseTab(tab.id)}
                    aria-label={
                      tab.closeLabel ??
                      t('artifact.closeTab', { title: tab.title })
                    }
                    title={tab.closeLabel ?? t('artifact.closeTabTitle')}
                  >
                    <CloseIcon />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className={styles.headerActions}>
          {headerLeading}
          {showAddMenu && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  ref={setAddButtonNode}
                  type="button"
                  className={`${styles.iconButton} ${styles.addButton}`}
                  aria-label={t('rightPanel.add')}
                  title={t('rightPanel.add')}
                >
                  <PlusIcon className={styles.toolbarIcon} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-64"
                onCloseAutoFocus={onAddMenuCloseAutoFocus}
              >
                {menuEntries.map((entry) =>
                  'separator' in entry ? (
                    <DropdownMenuSeparator key={entry.key} />
                  ) : (
                    <DropdownMenuItem
                      key={entry.key}
                      disabled={entry.disabled}
                      onSelect={entry.onSelect}
                    >
                      {entry.icon}
                      <span className={styles.sideTaskListTitle}>
                        {entry.label}
                      </span>
                    </DropdownMenuItem>
                  ),
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {onToggleFullscreen && (
            <button
              type="button"
              className={`${styles.iconButton} ${styles.fullscreenButton} ${fullscreen ? styles.iconButtonActive : ''}`}
              onClick={onToggleFullscreen}
              aria-label={t(
                fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
              )}
              aria-pressed={fullscreen}
              title={t(
                fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
              )}
            >
              {fullscreen ? (
                <ShrinkIcon className={styles.toolbarIcon} aria-hidden />
              ) : (
                <ExpandIcon className={styles.toolbarIcon} aria-hidden />
              )}
            </button>
          )}
          <button
            ref={showAddMenu ? undefined : handoffFocusRef}
            type="button"
            className={`${styles.iconButton} ${styles.panelToggleButton}`}
            onClick={onClose}
            aria-label={t('chatHeader.toggleRightPanel')}
            aria-pressed="true"
            title={t('chatHeader.toggleRightPanel')}
          >
            <PanelRightIcon
              className={`${styles.panelToggleIcon} rtl:-scale-x-100`}
            />
          </button>
        </div>
      </div>
      {(fullscreen || variant === 'drawer') && banner}
      {explain && (
        <div
          className={styles.explainBlock}
          data-testid="artifact-panel-explanation"
        >
          {explain}
        </div>
      )}
      <div
        id={activeTab ? panelId : undefined}
        role={tabpanelAccessibility && activeTab ? 'tabpanel' : undefined}
        aria-labelledby={activeTab ? activeTabDomId : undefined}
        className={`${styles.body} ${bodyClassName ?? ''}`.trim()}
      >
        {tabs.length === 0 ? (
          restoring ? (
            <div
              className="flex flex-col gap-4 p-5"
              data-testid="right-panel-loading-skeleton"
              role="status"
              aria-label={t('common.loading')}
            >
              <Skeleton className="h-5 w-2/5" />
              <Skeleton className="h-32 w-full" />
              <Skeleton className="h-4 w-4/5" />
              <Skeleton className="h-4 w-3/5" />
            </div>
          ) : (
            <div
              className={styles.emptyActions}
              data-testid="right-panel-empty-actions"
            >
              {emptyActions.map((action) =>
                action.node ? (
                  <Fragment key={action.key}>{action.node}</Fragment>
                ) : (
                  <button
                    key={action.key}
                    ref={action.buttonRef}
                    type="button"
                    className={styles.emptyAction}
                    autoFocus={action.autoFocus}
                    disabled={action.disabled}
                    aria-busy={action.busy}
                    data-testid={action.testId}
                    data-side-task-entry={action.sideTaskEntry || undefined}
                    onClick={(event) => action.onSelect?.(event)}
                  >
                    <span className={styles.emptyActionIcon} aria-hidden="true">
                      {action.icon}
                    </span>
                    <span className={styles.emptyActionTitle}>
                      {action.title}
                    </span>
                    <span className={styles.emptyActionHint}>
                      {action.hint}
                    </span>
                    <ChevronRightIcon
                      className={styles.emptyActionChevron}
                      strokeWidth={action.chevronStrokeWidth ?? 1.6}
                      aria-hidden="true"
                    />
                  </button>
                ),
              )}
            </div>
          )
        ) : (
          children
        )}
      </div>
    </aside>
  );
}
