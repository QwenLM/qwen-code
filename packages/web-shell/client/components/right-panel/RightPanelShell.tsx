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
import { Fragment, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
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

export interface RightPanelTabDescriptor {
  id: string;
  title: string;
  /** Omitted for tabs named by their title alone (e.g. another session). */
  icon?: ReactNode;
  iconClassName?: string;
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
  disabled?: boolean;
  busy?: boolean;
  testId?: string;
  chevronStrokeWidth?: number;
  onSelect?: () => void;
  /** Host-rendered replacement for the standard action button. */
  node?: ReactNode;
}

export interface RightPanelShellProps {
  tabs: readonly RightPanelTabDescriptor[];
  activeTabId: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  menuEntries?: readonly RightPanelMenuEntry[];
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
  onClose: () => void;
  children?: ReactNode;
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
  menuEntries = [],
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
  onClose,
  children,
}: RightPanelShellProps) {
  const { t } = useI18n();
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  const showAddMenu = Boolean(activeTab) && menuEntries.length > 0;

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
      <div className={styles.header}>
        {tabs.length > 0 && (
          <div
            className={styles.tabs}
            role="tablist"
            aria-label={t('common.rightPanel')}
          >
            {tabs.map((tab) => (
              <div
                key={tab.id}
                className={[
                  styles.tabItem,
                  tab.id === activeTab?.id ? styles.tabActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.id === activeTab?.id}
                  className={styles.tab}
                  onClick={() => onSelectTab(tab.id)}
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
                  aria-label={t('artifact.closeTab', { title: tab.title })}
                  title={t('artifact.closeTabTitle')}
                >
                  <CloseIcon />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className={styles.headerActions}>
          {headerLeading}
          {showAddMenu && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={`${styles.iconButton} ${styles.addButton}`}
                  aria-label={t('rightPanel.add')}
                  title={t('rightPanel.add')}
                >
                  <PlusIcon className={styles.toolbarIcon} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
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
      <div className={`${styles.body} ${bodyClassName ?? ''}`.trim()}>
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
                    type="button"
                    className={styles.emptyAction}
                    disabled={action.disabled}
                    aria-busy={action.busy || undefined}
                    data-testid={action.testId}
                    onClick={action.onSelect}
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
