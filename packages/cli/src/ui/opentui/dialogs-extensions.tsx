/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI parity of the ink `/extensions` dialog (audit 01 G-4 / 05 G-12):
 * the Installed / Discover / Sources tab shell with its cycling rules
 * (Tab/Shift+Tab/←/→, Discover's marketplace filter clears in place on Tab,
 * Esc to close, status message coloring) plus the Installed-tab management
 * keys the footer promises — ↑↓ navigate (wrap-around), Space enable/disable,
 * f favorite, Enter details. The detail view reproduces the ink
 * ExtensionActionsView stack: info panel + actions list, scope select, and a
 * y/n uninstall confirm. Discover/Sources degrade honestly (they say so —
 * no fake loading state, no fake footer hints). Rows and mutations are
 * backend work (dialog-data.ts); MCP servers are managed in the /mcp dialog.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { C } from './theme.js';
import { t } from '../../i18n/index.js';
import { toOriginalKey } from './key-map.js';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import { chromeRows, cycleTab, regionListWindow } from './dialogs-core.js';
import {
  DEFAULT_MAX_ITEMS_TO_SHOW,
  DialogSelect,
  dialogAreaWidth,
  useDialogSelect,
  type DialogListItem,
} from './dialogs-shared.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import {
  getCachedStringWidth,
  stripUnsafeCharacters,
  truncateToWidth,
} from '../utils/textUtils.js';
import type { ExtensionModRow } from '../../services/extension-mod-rows.js';
import type { ExtensionUpdateCheckState } from './dialog-data.js';
import { OpenTuiExtensionDiscoverTab } from './ExtensionDiscoverTab.js';
import { OpenTuiExtensionSourcesTab } from './ExtensionSourcesTab.js';
import {
  OpenTuiExtensionPermission,
  useExtensionAcquisition,
  type ExtensionCatalogContext,
} from './ExtensionAcquisition.js';

export const EXTENSIONS_TABS = {
  INSTALLED: 'installed',
  DISCOVER: 'discover',
  SOURCES: 'sources',
} as const;

export type ExtensionsTab =
  (typeof EXTENSIONS_TABS)[keyof typeof EXTENSIONS_TABS];

export const EXTENSIONS_TAB_ORDER: readonly ExtensionsTab[] = [
  EXTENSIONS_TABS.INSTALLED,
  EXTENSIONS_TABS.DISCOVER,
  EXTENSIONS_TABS.SOURCES,
];

/** Parity of tabLabel in extensions/TabBar.tsx. */
export function extensionsTabLabel(tab: ExtensionsTab): string {
  switch (tab) {
    case EXTENSIONS_TABS.DISCOVER:
      return t('Discover');
    case EXTENSIONS_TABS.INSTALLED:
      return t('Installed');
    case EXTENSIONS_TABS.SOURCES:
      return t('Sources');
    default:
      return tab;
  }
}

/**
 * Footer hint for the Installed tab (the original text). Discover/Sources
 * get an honest hint instead: their ink footers promise keys this renderer
 * does not implement, so repeating them would be a lie.
 */
export function extensionsFooterHint(tab: ExtensionsTab): string {
  switch (tab) {
    case EXTENSIONS_TABS.INSTALLED:
      return t(
        '↑↓ navigate · Space enable/disable · f favorite · Enter details · Esc close',
      );
    case EXTENSIONS_TABS.DISCOVER:
    case EXTENSIONS_TABS.SOURCES:
      return t('Tab / ←→ to switch · Esc to close');
    default:
      return '';
  }
}

export interface ExtensionsStatusMessage {
  type: 'info' | 'success' | 'warning' | 'error';
  text: string;
}

/** Parity of the status Text coloring in ExtensionsManagerDialog. */
export function extensionsStatusColor(status: ExtensionsStatusMessage): string {
  switch (status.type) {
    case 'error':
      return C.red;
    case 'warning':
      return C.yellow;
    case 'success':
      return C.green;
    default:
      return C.dim;
  }
}

export interface ExtensionRow {
  key: string;
  label: string;
  meta?: string;
  enabled?: boolean;
  favorite?: boolean;
  scope?: 'user' | 'project';
  version?: string;
  source?: string;
  origin?: string;
  components?: string;
  modRows?: readonly ExtensionModRow[];
}

/** Detail-view actions (parity of PluginDetailAction). */
export type ExtensionDetailAction =
  | 'toggle'
  | 'favorite'
  | 'change-scope'
  | 'mark-update'
  | 'update'
  | 'uninstall';

type InstalledView = 'list' | 'detail' | 'scope-select' | 'uninstall-confirm';

export interface OpenTuiExtensionsDialogProps {
  catalog?: ExtensionCatalogContext;
  onClose: () => void;
  initialTab?: ExtensionsTab;
  status?: ExtensionsStatusMessage | null;
  /** True while a tab owns a sub-view (locks tab cycling). */
  tabLocked?: boolean;
  /** Optional tab-provided footer hint wins over the generic hint. */
  tabFooter?: string | null;
  /** Marketplace filter for the Discover tab (set via Sources "Browse"). */
  discoverFilter?: string | null;
  onDiscoverFilterChange?: (filter: string | null) => void;
  rowsByTab?: Partial<Record<ExtensionsTab, readonly ExtensionRow[]>>;
  /** Space / f on the highlighted Installed row. */
  onRowAction?: (row: ExtensionRow, action: 'toggle' | 'favorite') => void;
  /**
   * Detail-view actions. `mark-update` resolves to the check state so the
   * detail view can offer "Update Now" right away (ink checkedUpdateState).
   */
  onDetailAction?: (
    row: ExtensionRow,
    action: ExtensionDetailAction,
    arg?: 'user' | 'project',
  ) =>
    | Promise<ExtensionUpdateCheckState | void>
    | ExtensionUpdateCheckState
    | void;
  /** True while a mutation is in flight (mashing Space is ignored). */
  busy?: boolean;
  /** The popup region's row budget; the Installed list windows from it. */
  availableTerminalHeight?: number;
}

export function OpenTuiExtensionsDialog(props: OpenTuiExtensionsDialogProps) {
  const {
    onClose,
    initialTab,
    status,
    tabLocked: tabLockedProp = false,
    tabFooter: tabFooterProp,
    discoverFilter: discoverFilterProp,
    onDiscoverFilterChange,
    rowsByTab,
    onRowAction,
    onDetailAction,
    busy = false,
    availableTerminalHeight,
    catalog,
  } = props;
  const acquisition = useExtensionAcquisition(catalog);
  const [catalogLocked, setCatalogLocked] = useState(false);
  const catalogLockRef = useRef(false);
  const lockCatalog = useCallback((locked: boolean) => {
    catalogLockRef.current = locked;
    setCatalogLocked(locked);
  }, []);
  const [catalogFooter, setCatalogFooter] = useState<string | null>(null);
  const [catalogReload, setCatalogReload] = useState(0);
  const onCatalogChanged = catalog?.onChanged;
  const onCatalogStatus = catalog?.onStatus;
  const catalogChanged = useCallback(() => {
    onCatalogChanged?.();
    setCatalogReload((n) => n + 1);
  }, [onCatalogChanged]);
  const tabLocked = tabLockedProp || catalogLocked || acquisition.pending;
  const tabFooter = catalogFooter ?? tabFooterProp;

  const [activeTab, setActiveTab] = useState<ExtensionsTab>(
    initialTab ?? EXTENSIONS_TABS.INSTALLED,
  );
  const [discoverFilter, setDiscoverFilter] = useState<string | null>(
    discoverFilterProp ?? null,
  );
  const [view, setView] = useState<InstalledView>('list');
  // Selected row tracked by key: rows are re-read after every mutation, so
  // keying keeps the cursor (and any open detail view) on the SAME item even
  // when it moves or changes state.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [checkedUpdateState, setCheckedUpdateState] = useState<
    ExtensionUpdateCheckState | undefined
  >(undefined);

  const clearDiscoverFilter = useCallback(() => {
    setDiscoverFilter(null);
    onDiscoverFilterChange?.(null);
  }, [onDiscoverFilterChange]);

  const cycle = useCallback(
    (direction: 1 | -1) => {
      onCatalogStatus?.(null);
      setCatalogFooter(null);
      setDiscoverFilter(null);
      setActiveTab((current) =>
        cycleTab(EXTENSIONS_TAB_ORDER, current, direction),
      );
    },
    [onCatalogStatus],
  );

  const rows: readonly ExtensionRow[] = useMemo(
    () => rowsByTab?.[EXTENSIONS_TABS.INSTALLED] ?? [],
    [rowsByTab],
  );
  const currentRow = useMemo(
    () =>
      selectedKey
        ? (rows.find((row) => row.key === selectedKey) ?? null)
        : null,
    [rows, selectedKey],
  );

  // A reload that removed the item whose detail is open falls back to the
  // list (ink parity) — otherwise the view stays locked with no target.
  useEffect(() => {
    if (view !== 'list' && !currentRow) {
      setView('list');
      setSelectedKey(null);
    }
  }, [view, currentRow]);

  const listItems: Array<DialogListItem<string> & { row: ExtensionRow }> =
    useMemo(
      () =>
        rows.map((row) => ({
          key: row.key,
          value: row.key,
          row,
        })),
      [rows],
    );

  // The single border (2), the tab bar (1), the content margin (1) and the
  // margins over the status line and the footer hint are the rows no run can
  // wrap into; the status text and the footer hint are charged the rows they
  // wrap into at the frame's content width (border and padding take a column
  // each side), and the list windows from what is left.
  const hint =
    tabFooter ??
    (tabLocked || view !== 'list'
      ? t('Enter to select · Esc to go back')
      : extensionsFooterHint(activeTab));
  const { width, height } = useTerminalDimensions();
  const extensionsContentWidth = Math.max(1, dialogAreaWidth(width) - 4);
  const catalogBodyHeight = Math.max(
    0,
    (clampDialogHeight(availableTerminalHeight ?? height) ?? height) -
      (status
        ? 1 +
          chromeRows({
            fixed: 0,
            runs: [{ text: status.text, width: extensionsContentWidth }],
          })
        : 0),
  );
  const listWindow = regionListWindow(
    clampDialogHeight(availableTerminalHeight),
    {
      fixed: 5 + (status ? 1 : 0),
      runs: [
        ...(status
          ? [{ text: status.text, width: extensionsContentWidth }]
          : []),
        { text: hint, width: extensionsContentWidth },
      ],
    },
    listItems.length,
    DEFAULT_MAX_ITEMS_TO_SHOW,
  );
  const listSelect = useDialogSelect({
    items: listItems,
    numbers: false,
    focused:
      activeTab === EXTENSIONS_TABS.INSTALLED &&
      view === 'list' &&
      !acquisition.pending,
    maxItemsToShow: listWindow.maxItemsToShow,
    onSelect: (key) => {
      setSelectedKey(key);
      setCheckedUpdateState(undefined);
      setView('detail');
    },
  });

  const detailActions = useMemo(() => {
    if (!currentRow) return [];
    const enabled = currentRow.enabled !== false;
    const items: Array<
      DialogListItem<ExtensionDetailAction> & { label: string }
    > = [
      {
        key: 'toggle',
        value: 'toggle',
        label: enabled ? t('Disable') : t('Enable'),
      },
      {
        key: 'favorite',
        value: 'favorite',
        label: currentRow.favorite
          ? t('Remove from Favorites')
          : t('Add to Favorites'),
      },
      {
        key: 'change-scope',
        value: 'change-scope',
        label: t('Change scope'),
      },
      {
        key: 'mark-update',
        value: 'mark-update',
        label: t('Mark for Update'),
      },
    ];
    if (checkedUpdateState === 'update-available') {
      items.push({
        key: 'update',
        value: 'update',
        label: t('Update Now'),
      });
    }
    items.push({
      key: 'uninstall',
      value: 'uninstall',
      label: t('Uninstall'),
    });
    return items;
  }, [currentRow, checkedUpdateState]);

  const detailSelect = useDialogSelect({
    items: detailActions,
    // Re-sync the cursor when re-entering detail: the action list shrinks
    // (checked-update state resets) so the stale activeIndex can be out of
    // range — Enter would read items[5] = undefined.
    resyncKey: view,
    numbers: false,
    focused: view === 'detail' && !acquisition.pending,
    onSelect: (action) => {
      if (!currentRow) return;
      if (action === 'change-scope') {
        setView('scope-select');
        return;
      }
      if (action === 'uninstall') {
        setView('uninstall-confirm');
        return;
      }
      if (action === 'mark-update' || action === 'update') {
        void Promise.resolve(onDetailAction?.(currentRow, action))
          .then((state) => {
            if (state) setCheckedUpdateState(state);
          })
          .catch(() => {});
        return;
      }
      void Promise.resolve(onDetailAction?.(currentRow, action)).catch(
        () => {},
      );
    },
  });

  const scopeItems = useMemo<
    Array<DialogListItem<'user' | 'project'> & { label: string }>
  >(
    () => [
      {
        key: 'user',
        value: 'user' as const,
        label: t('Global (User Scope)'),
      },
      {
        key: 'project',
        value: 'project' as const,
        label: t('Project (Workspace)'),
      },
    ],
    [],
  );

  const scopeSelect = useDialogSelect({
    items: scopeItems,
    numbers: false,
    // Default the cursor to the current scope so the user sees what is in
    // effect (ink scopeItems initialIndex parity).
    initialIndex: currentRow?.scope === 'project' ? 1 : 0,
    // ink remounts the radio select on every scope-view entry; resync on
    // entry re-applies the live-scope initialIndex (the mount-time lazy
    // initializer runs before any row is selected).
    resyncKey: view,
    focused: view === 'scope-select' && !acquisition.pending,
    onSelect: (scope) => {
      if (currentRow)
        void Promise.resolve(
          onDetailAction?.(currentRow, 'change-scope', scope),
        ).catch(() => {});
      setView('detail');
    },
  });

  useKeyboard((key) => {
    if (acquisition.pending) return;
    const original = toOriginalKey(key);
    const name = original.name;

    if (view !== 'list') {
      // Locked sub-view: Esc walks back one level; Tab/←→ stay inert.
      if (name === 'escape') {
        setView((current) => (current === 'detail' ? 'list' : 'detail'));
        return;
      }
      if (view === 'uninstall-confirm') {
        // y/Enter confirms (ink UninstallConfirmStep), n backs out.
        if (original.sequence === 'y' || name === 'return') {
          if (currentRow)
            void Promise.resolve(
              onDetailAction?.(currentRow, 'uninstall'),
            ).catch(() => {});
          setView('list');
        } else if (original.sequence === 'n') {
          setView('detail');
        }
      }
      return;
    }

    if (tabLocked || catalogLockRef.current) return;
    if (name === 'tab') {
      // On Discover with an active marketplace filter, Tab clears the
      // filter in place instead of leaving the tab — the "(Tab to clear)"
      // promise from the original.
      if (activeTab === EXTENSIONS_TABS.DISCOVER && discoverFilter) {
        clearDiscoverFilter();
      } else {
        cycle(original.shift ? -1 : 1);
      }
    } else if (name === 'right') {
      cycle(1);
    } else if (name === 'left') {
      cycle(-1);
    } else if (name === 'escape') {
      onClose();
    } else if (activeTab === EXTENSIONS_TABS.INSTALLED && !busy) {
      if (listWindow.maxItemsToShow < 1) return;
      const row = listItems[listSelect.activeIndexRef.current]?.row;
      if (!row) return;
      if (name === 'space' || original.sequence === ' ') {
        onRowAction?.(row, 'toggle');
      } else if (
        original.sequence === 'f' &&
        !original.ctrl &&
        !original.meta
      ) {
        onRowAction?.(row, 'favorite');
      }
    }
  });

  const renderInstalledContent = () => {
    if (view === 'detail' && currentRow) {
      const enabled = currentRow.enabled !== false;
      return (
        <box flexDirection="column">
          <box flexDirection="column">
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Name:')}</text>
              </box>
              <text fg={C.text}>{currentRow.label}</text>
            </box>
            {currentRow.version !== undefined && (
              <box flexDirection="row">
                <box width={10} flexShrink={0}>
                  <text fg={C.text}>{t('Version:')}</text>
                </box>
                <text fg={C.text}>{currentRow.version}</text>
              </box>
            )}
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Scope:')}</text>
              </box>
              <text fg={C.text}>
                {currentRow.scope === 'project' ? t('Project') : t('User')}
              </text>
            </box>
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Status:')}</text>
              </box>
              <text fg={enabled ? C.green : C.dim}>
                {enabled ? t('active') : t('disabled')}
              </text>
              {currentRow.favorite ? <text fg={C.yellow}> ★</text> : null}
            </box>
            {currentRow.source && (
              <box flexDirection="row">
                <box width={10} flexShrink={0}>
                  <text fg={C.text}>{t('Source:')}</text>
                </box>
                <text fg={C.text}>{currentRow.source}</text>
              </box>
            )}
            {currentRow.origin && (
              <box flexDirection="row">
                <box width={10} flexShrink={0}>
                  <text fg={C.text}>{t('Origin:')}</text>
                </box>
                <text fg={C.text}>{currentRow.origin}</text>
              </box>
            )}
            <box flexDirection="row">
              <box width={10} flexShrink={0}>
                <text fg={C.text}>{t('Components:')}</text>
              </box>
              <text fg={C.text}>{currentRow.components ?? t('None')}</text>
            </box>
            {enabled &&
              currentRow.modRows?.map(({ label, text, isProblem }) => (
                <box key={label} flexDirection="row">
                  <box width={10} flexShrink={0}>
                    <text fg={C.text}>{label}</text>
                  </box>
                  <text fg={isProblem ? C.yellow : C.text}>{text}</text>
                </box>
              ))}
          </box>
          <box marginTop={1} flexDirection="column">
            <text fg={C.dim}>{t('Actions')}</text>
            <DialogSelect
              items={detailActions}
              activeIndex={detailSelect.activeIndex}
              scrollOffset={detailSelect.scrollOffset}
              showNumbers={false}
              showScrollArrows
              focused={view === 'detail'}
              onHover={detailSelect.highlightIndex}
              onWheel={(direction) =>
                detailSelect.highlightIndex(
                  Math.max(
                    0,
                    Math.min(
                      detailActions.length - 1,
                      detailSelect.activeIndexRef.current +
                        (direction === 'down' ? 1 : -1),
                    ),
                  ),
                )
              }
              onSelectIndex={detailSelect.selectIndex}
              renderLabel={(item, context) => (
                <text fg={context.titleColor}>{item.label}</text>
              )}
            />
          </box>
        </box>
      );
    }

    if (view === 'scope-select' && currentRow) {
      return (
        <box flexDirection="column">
          <text fg={C.text}>
            {t('Change scope for "{{name}}":', { name: currentRow.label })}
          </text>
          <DialogSelect
            items={scopeItems}
            activeIndex={scopeSelect.activeIndex}
            scrollOffset={scopeSelect.scrollOffset}
            showNumbers={false}
            focused={view === 'scope-select'}
            onHover={scopeSelect.highlightIndex}
            onWheel={(direction) =>
              scopeSelect.highlightIndex(
                Math.max(
                  0,
                  Math.min(
                    scopeItems.length - 1,
                    scopeSelect.activeIndexRef.current +
                      (direction === 'down' ? 1 : -1),
                  ),
                ),
              )
            }
            onSelectIndex={scopeSelect.selectIndex}
            renderLabel={(item, context) => (
              <text fg={context.titleColor}>{item.label}</text>
            )}
          />
        </box>
      );
    }

    if (view === 'uninstall-confirm' && currentRow) {
      return (
        <box flexDirection="column">
          <text fg={C.red}>
            {t('Are you sure you want to uninstall extension "{{name}}"?', {
              name: currentRow.label,
            })}
          </text>
          <text fg={C.red}>
            {t('Note: Uninstall permanently removes this extension.')}
          </text>
          <text fg={C.dim}>{t('y to confirm · n/Esc to go back')}</text>
        </box>
      );
    }

    if (rows.length === 0) {
      return <text fg={C.dim}>{t('No extensions installed.')}</text>;
    }

    return (
      <DialogSelect
        items={listItems}
        activeIndex={listSelect.activeIndex}
        scrollOffset={listSelect.scrollOffset}
        maxItemsToShow={listWindow.maxItemsToShow}
        showNumbers={false}
        showScrollArrows={listWindow.showScrollArrows}
        focused={activeTab === EXTENSIONS_TABS.INSTALLED && view === 'list'}
        onHover={listSelect.highlightIndex}
        onWheel={(direction) =>
          listSelect.highlightIndex(
            Math.max(
              0,
              Math.min(
                listItems.length - 1,
                listSelect.activeIndexRef.current +
                  (direction === 'down' ? 1 : -1),
              ),
            ),
          )
        }
        onSelectIndex={listSelect.selectIndex}
        renderLabel={(item, context) => {
          const row = item.row;
          const enabled = row.enabled !== false;
          const color = context.isSelected ? C.green : enabled ? C.text : C.dim;
          // The row is charged one physical row, so its runs clip to the
          // columns it owns: the content width less DialogSelect's indicator
          // box (2), less the scope/status run that shares the row. An
          // unclipped npm-style name wraps the row into two and the window
          // paints rows the region clips off the tail.
          const scopeRun = row.scope === 'project' ? ` (${t('project')})` : '';
          const statusRun = enabled
            ? ` (${t('active')})`
            : ` (${t('disabled')})`;
          const labelWidth = Math.max(
            1,
            extensionsContentWidth -
              2 -
              getCachedStringWidth(scopeRun) -
              getCachedStringWidth(statusRun),
          );
          const starRun = row.favorite && labelWidth > 2 ? ' ★' : '';
          const nameRun = truncateToWidth(
            row.label,
            Math.max(1, labelWidth - getCachedStringWidth(starRun)),
          );
          return (
            <box flexDirection="row">
              <box flexGrow={1}>
                <text fg={color}>{nameRun}</text>
                {starRun ? <text fg={C.yellow}>{starRun}</text> : null}
              </box>
              <text fg={context.isSelected ? C.green : C.dim}>
                {scopeRun}
                {statusRun}
              </text>
            </box>
          );
        }}
      />
    );
  };

  return (
    <>
      {acquisition.permission ? (
        <OpenTuiExtensionPermission
          permission={acquisition.permission}
          width={extensionsContentWidth}
          availableTerminalHeight={availableTerminalHeight ?? height}
        />
      ) : null}
      <box
        visible={!acquisition.permission}
        flexDirection="column"
        borderStyle="rounded"
        borderColor={C.borderDefault}
        paddingX={1}
      >
        <box flexDirection="row">
          {EXTENSIONS_TAB_ORDER.map((tab) => {
            const isActive = tab === activeTab;
            const activeTabBg =
              C.text === '' ? undefined : C.bg ? '#ECEAF8' : '#252236';
            return (
              <box
                key={tab}
                marginRight={2}
                backgroundColor={isActive ? activeTabBg : undefined}
                onMouseUp={() => {
                  if (!tabLocked && view === 'list') setActiveTab(tab);
                }}
              >
                {isActive ? (
                  <box flexDirection="row">
                    <text fg={C.accent}>{'▏'}</text>
                    <text fg={C.text} attributes={1}>
                      {` ${extensionsTabLabel(tab)} `}
                    </text>
                  </box>
                ) : (
                  <text fg={C.dim}>{` ${extensionsTabLabel(tab)} `}</text>
                )}
              </box>
            );
          })}
          <text fg={tabLocked || view !== 'list' ? C.borderDefault : C.dim}>
            {
              // The chrome charges the tab bar one row, so the hint gets the
              // columns the tabs leave rather than wrapping onto a second.
              truncateToWidth(
                t('(Tab / ←→ to switch)'),
                Math.max(
                  0,
                  extensionsContentWidth -
                    EXTENSIONS_TAB_ORDER.reduce(
                      (total, tab) =>
                        total +
                        getCachedStringWidth(` ${extensionsTabLabel(tab)} `) +
                        2,
                      0,
                    ),
                ),
              )
            }
          </text>
        </box>

        <box marginTop={1} flexDirection="column">
          {activeTab === EXTENSIONS_TABS.DISCOVER &&
          discoverFilter &&
          !catalog ? (
            <text fg={C.dim}>
              {t('Marketplace: {{name}}', { name: discoverFilter })}{' '}
              {t('(Tab to clear)')}
            </text>
          ) : null}
          {catalog && activeTab === EXTENSIONS_TABS.DISCOVER ? (
            <OpenTuiExtensionDiscoverTab
              manager={catalog.manager}
              cwd={catalog.cwd}
              isCurrent={catalog.isCurrent}
              isActive={!acquisition.permission}
              availableTerminalHeight={catalogBodyHeight}
              reloadSignal={catalogReload}
              marketplaceFilter={discoverFilter}
              onLockChange={lockCatalog}
              onStatus={catalog.onStatus}
              onInstalled={catalogChanged}
              onFooter={setCatalogFooter}
              install={(source, scope) =>
                acquisition.install(source, scope, true)
              }
            />
          ) : catalog && activeTab === EXTENSIONS_TABS.SOURCES ? (
            <OpenTuiExtensionSourcesTab
              manager={catalog.manager}
              cwd={catalog.cwd}
              isCurrent={catalog.isCurrent}
              isActive={!acquisition.permission}
              availableTerminalHeight={catalogBodyHeight}
              reloadSignal={catalogReload}
              onLockChange={lockCatalog}
              onStatus={catalog.onStatus}
              onChanged={catalogChanged}
              onFooter={setCatalogFooter}
              install={(source, scope) =>
                acquisition.install(source, scope, false)
              }
              onBrowse={(name) => {
                catalog.onStatus(null);
                lockCatalog(false);
                setCatalogFooter(null);
                setDiscoverFilter(stripUnsafeCharacters(name));
                setActiveTab(EXTENSIONS_TABS.DISCOVER);
              }}
            />
          ) : activeTab === EXTENSIONS_TABS.DISCOVER ? (
            <box flexDirection="column">
              <text fg={C.dim}>
                {t('Discover is not yet available in the OpenTUI renderer.')}
              </text>
              <text fg={C.dim}>
                {t('Manage installed extensions on the Installed tab.')}
              </text>
            </box>
          ) : activeTab === EXTENSIONS_TABS.SOURCES ? (
            <text fg={C.dim}>
              {t(
                'Marketplace sources are not yet available in the OpenTUI renderer.',
              )}
            </text>
          ) : (
            renderInstalledContent()
          )}
        </box>

        {status && (
          <box marginTop={1}>
            <text fg={extensionsStatusColor(status)}>{status.text}</text>
          </box>
        )}

        <box marginTop={1}>
          <text fg={C.dim}>{hint}</text>
        </box>
      </box>
    </>
  );
}
