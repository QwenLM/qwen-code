import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ActivityIcon,
  MenuIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
} from 'lucide-react';
import shellStyles from '../../App.module.css';
import { useI18n } from '../../i18n';
import { useTheme } from '../../themeContext';
import { useListboxKeyboard } from '../../hooks/useListboxKeyboard';
import { usePreserveImeEscape } from '../../hooks/usePreserveImeEscape';
import { isImeComposingEscape } from '../overlays/overlay-stack';
import { SidebarShell } from '../../sidebar-core/SidebarShell';
import { SidebarHeader } from '../../sidebar-core/SidebarHeader';
import { SidebarCollapseButton } from '../../sidebar-core/SidebarCollapseButton';
import { SearchDialogShell } from '../../sidebar-core/SearchDialogShell';
import { useSidebarResize } from '../../sidebar-core/useSidebarResize';
import { getSidebarMaxWidth } from '../../sidebar-core/sidebarWidth';
import {
  isNarrowSidebarColumn,
  isUltraNarrowSidebarHost,
} from '../sidebar/mobile-sidebar-layout';
import { useTouchSidebarActions } from '../sidebar/use-touch-sidebar-actions';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { FontSizeQuickSwitcher } from '../../typography/FontSizeQuickSwitcher';
import {
  ModelDefaultsDiscardDialog,
  useModelDraftLeaveGuard,
} from '../messages/settings/ModelDraftGuard';
import {
  ManagedSettingsDraftContext,
  type ManagedSettingsDraft,
} from './managed-settings-draft';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedSessionSearchMatch,
} from './managed-agent-provider';
import { useManagedStatusLauncher } from './status/ManagedStatusLauncher';
import { useManagedDialogFocus } from './use-managed-dialog-focus';
import {
  computeManagedStandaloneSearchItems,
  ManagedStandaloneSearchResults,
  type ManagedStandaloneSearchError,
  type ManagedStandaloneSearchItem,
} from './ManagedStandaloneSearchResults';

export const ManagedGatewayContext = createContext(false);
export const ManagedSettingsContext = createContext<ReactNode>(null);
export const ManagedGatewayDraftContext = createContext<{
  workspaceId?: string;
  guardedWorkspaceRef: RefObject<string | null>;
  selectWorkspace: (workspaceId: string) => void;
  confirmWorkspace: (workspaceId: string) => void;
} | null>(null);
export const ManagedSheetContext = createContext(false);
export const ManagedLocalOpsContext = createContext<
  (() => ReactNode) | undefined
>(undefined);
export const ManagedLocalOpsOpenContext = createContext<
  (() => void) | undefined
>(undefined);
export const ManagedLocalUpdateContext = createContext<
  ((props: { collapsed: boolean }) => ReactNode) | undefined
>(undefined);

export function ManagedStandaloneSidebar({
  navigation,
  mobileTriggerRef,
  listScrollRef,
  primaryNavigation,
  children,
  busy,
  onNew,
  onRefresh,
  query,
  onSearch,
  loading,
  open,
  onOpenChange,
  statusContext,
  searchSessions,
  unfilteredSessions,
  settledSearchQuery,
  searchMatches,
  searchTruncated = false,
  contentSearch = false,
  workspaceLabelMap,
  workspaceSearchLabels,
  archiveState,
  onArchiveStateChange,
  searchError,
  onRetrySearch,
  onSelectSession,
}: {
  navigation: ReactNode;
  mobileTriggerRef?: RefObject<HTMLButtonElement | null>;
  listScrollRef?: RefObject<HTMLDivElement | null>;
  primaryNavigation?: ReactNode;
  children: ReactNode;
  busy: boolean;
  onNew: () => void;
  onRefresh: () => void;
  query?: string;
  onSearch?: (value: string | undefined) => void;
  loading: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  statusContext?: {
    provider: ManagedAgentProvider;
    clientId: string;
    onSelectSession?: (sessionId: string) => void;
  };
  searchSessions?: readonly ManagedAgentSessionSummary[];
  unfilteredSessions?: readonly ManagedAgentSessionSummary[];
  settledSearchQuery?: string;
  searchMatches?: ReadonlyMap<string, ManagedSessionSearchMatch>;
  searchTruncated?: boolean;
  contentSearch?: boolean;
  workspaceLabelMap?: ReadonlyMap<string, string>;
  workspaceSearchLabels?: ReadonlyMap<string, string>;
  archiveState?: 'unarchived' | 'archived';
  onArchiveStateChange?: (state: 'unarchived' | 'archived') => void;
  searchError?: ManagedStandaloneSearchError;
  onRetrySearch?: () => void;
  onSelectSession?: (sessionId: string, workspaceId?: string) => void;
}) {
  const { t } = useI18n();
  const theme = useTheme();
  const renderLocalOps = useContext(ManagedLocalOpsContext);
  const statusSlot = useManagedStatusLauncher({
    enabled: Boolean(statusContext?.provider.status) && !renderLocalOps,
    provider: statusContext?.provider,
    clientId: statusContext?.clientId ?? '',
    onSelectSession: statusContext?.onSelectSession,
  });
  const renderLocalUpdate = useContext(ManagedLocalUpdateContext);
  const id = useId();
  const searchListId = useId();
  const sidebarRef = useRef<HTMLElement>(null);
  const searchPanelRef = useRef<HTMLDivElement>(null);
  const fallbackTrigger = useRef<HTMLButtonElement>(null);
  const trigger = mobileTriggerRef ?? fallbackTrigger;
  const localOpsFocus = useManagedDialogFocus();
  const search = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(window.innerWidth);
  const [collapsed, setCollapsed] = useState(false);
  const [localOpsOpen, setLocalOpsOpen] = useState(false);
  const settings = useContext(ManagedSettingsContext);
  const [settingsOpen, setSettingsOpen] = useState(false);
  usePreserveImeEscape(settingsOpen);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsReset, setSettingsReset] = useState(0);
  const setSettingsDraftDirty = useCallback((dirty: boolean) => {
    setSettingsDirty(dirty);
  }, []);
  const setSettingsDraftSaving = useCallback((saving: boolean) => {
    setSettingsSaving(saving);
  }, []);
  const discardSettingsDraft = useCallback(() => {
    setSettingsDirty(false);
    setSettingsReset((value) => value + 1);
  }, []);
  const {
    dialogOpen: settingsDiscardOpen,
    guardNavigation: guardSettingsNavigation,
    cancelDiscard: cancelSettingsDiscard,
    confirmDiscard: confirmSettingsDiscard,
  } = useModelDraftLeaveGuard(
    settingsDirty,
    discardSettingsDraft,
    settingsSaving,
  );
  const settingsDraft = useMemo<ManagedSettingsDraft>(
    () => ({
      dirty: settingsDirty,
      setDirty: setSettingsDraftDirty,
      setSaving: setSettingsDraftSaving,
      resetToken: settingsReset,
      guardNavigation: guardSettingsNavigation,
    }),
    [
      guardSettingsNavigation,
      setSettingsDraftDirty,
      setSettingsDraftSaving,
      settingsDirty,
      settingsReset,
    ],
  );
  const settingsButton = useRef<HTMLButtonElement>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const compact = width <= 760;
  const mobileOpen = compact && open;
  const folded = !compact && collapsed;
  const openLocalOps = useCallback(() => {
    if (mobileOpen) onOpenChange(false);
    setLocalOpsOpen(true);
  }, [mobileOpen, onOpenChange]);
  const searchOpen = query !== undefined && onSearch !== undefined;
  const trimmedQuery = (query ?? '').trim();
  const effectiveSearchLoading =
    loading ||
    (Boolean(trimmedQuery) &&
      settledSearchQuery !== undefined &&
      settledSearchQuery !== trimmedQuery &&
      !searchError);
  const { useActionSheet } = useTouchSidebarActions(mobileOpen);
  const resize = useSidebarResize({
    sidebarRef,
    railLayout: false,
    containerWidth: width,
    collapsed: folded,
    mobileOpen,
    onCollapsedChange: setCollapsed,
  });
  const searchItems = useMemo(
    () =>
      searchOpen
        ? computeManagedStandaloneSearchItems({
            query: query ?? '',
            sessions: searchSessions ?? [],
            unfilteredSessions: unfilteredSessions ?? [],
            settledQuery: settledSearchQuery,
            workspaceLabelMap,
            workspaceSearchLabels,
            archiveState,
            searchMatches,
          })
        : [],
    [
      searchOpen,
      query,
      searchSessions,
      unfilteredSessions,
      settledSearchQuery,
      workspaceLabelMap,
      workspaceSearchLabels,
      archiveState,
      searchMatches,
    ],
  );
  useEffect(() => {
    setSelectedIndex(0);
  }, [searchOpen, query, archiveState]);
  const activeIndex = Math.min(selectedIndex, searchItems.length - 1);
  const activeDescendant =
    activeIndex >= 0 ? `${searchListId}-${activeIndex}` : undefined;
  useEffect(() => {
    if (searchOpen && activeDescendant) {
      document
        .getElementById(activeDescendant)
        ?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [searchOpen, activeDescendant]);
  const handleSelectSearchItem = useCallback(
    (item: ManagedStandaloneSearchItem) => {
      onSearch?.(undefined);
      onSelectSession?.(
        item.session.sessionId,
        item.session.workspace?.workspaceId,
      );
    },
    [onSearch, onSelectSession],
  );
  const { keyboardMode } = useListboxKeyboard({
    itemCount: searchItems.length,
    activeIndex,
    onActiveIndexChange: setSelectedIndex,
    onConfirm: (index) => {
      const item = searchItems[index];
      if (item) handleSelectSearchItem(item);
    },
    enabled: searchOpen,
    scope: searchPanelRef,
  });
  useEffect(() => {
    const resize = () => {
      setWidth(window.innerWidth);
      if (window.innerWidth > 760) onOpenChange(false);
    };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [onOpenChange]);
  useEffect(() => {
    if (!mobileOpen) return;
    const button = trigger.current;
    sidebarRef.current
      ?.querySelector<HTMLButtonElement>('[data-web-shell-sidebar-collapse]')
      ?.focus();
    return () => button?.focus();
  }, [mobileOpen, trigger]);
  const list = (
    <ManagedSheetContext.Provider value={useActionSheet}>
      {navigation}
    </ManagedSheetContext.Provider>
  );
  return (
    <ManagedLocalOpsOpenContext.Provider
      value={renderLocalOps ? openLocalOps : undefined}
    >
      <div className={shellStyles.appShell}>
        <div
          id={id}
          className={
            mobileOpen
              ? shellStyles.mobileDrawerForced
              : shellStyles.mobileDrawer
          }
          onKeyDownCapture={(event) => {
            if (
              mobileOpen &&
              event.key === 'Escape' &&
              !event.defaultPrevented &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229 &&
              event.currentTarget.contains(event.target as Node)
            ) {
              event.preventDefault();
              onOpenChange(false);
            }
          }}
        >
          {mobileOpen && (
            <div
              className={shellStyles.mobileBackdrop}
              onClick={() => onOpenChange(false)}
            />
          )}
          <SidebarShell
            asideRef={sidebarRef}
            railLayout={false}
            withVersion={false}
            collapsed={folded}
            mobileOpen={mobileOpen}
            containerWidth={width}
            isResizing={resize.isResizing}
            width={resize.sidebarWidth}
            minWidth={resize.sidebarMinWidth}
            onResizePointerDown={resize.startResize}
            actionSheet={useActionSheet}
            ultraNarrow={isUltraNarrowSidebarHost(width, false)}
            narrow={isNarrowSidebarColumn({
              containerWidth: width,
              mobileOpen,
              railLayout: false,
              railWidth: 0,
              drawerMinWidth: resize.sidebarMinWidth,
              drawerMaxWidth: getSidebarMaxWidth(),
            })}
          >
            <SidebarHeader
              theme={theme}
              brandingRender={folded ? () => null : undefined}
              showBrandName={!folded}
              actions={
                <>
                  {!folded && (
                    <FontSizeQuickSwitcher
                      compact
                      buttonClassName={sidebarStyles.collapseButton}
                    />
                  )}
                  <SidebarCollapseButton
                    railLayout={false}
                    mobileOpen={mobileOpen}
                    navigationExpanded={!folded}
                    onMobileClose={() => onOpenChange(false)}
                    onCollapsedChange={setCollapsed}
                  />
                </>
              }
            />
            <div
              className={
                folded ? 'hidden' : 'flex min-h-0 flex-1 flex-col gap-2'
              }
            >
              <div className="flex items-center gap-1">
                <Button
                  className="min-w-0 flex-1"
                  variant="ghost"
                  disabled={busy}
                  onClick={onNew}
                >
                  <SquarePenIcon />
                  <span className="truncate">{t('managed.new')}</span>
                </Button>
                {onSearch && (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={
                      contentSearch
                        ? t('sidebar.search')
                        : t('managed.titleSearch')
                    }
                    title={
                      contentSearch
                        ? t('sidebar.search')
                        : t('managed.titleSearch')
                    }
                    ref={search}
                    onClick={() => onSearch('')}
                  >
                    <SearchIcon />
                  </Button>
                )}
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={t('managed.refresh')}
                  title={t('managed.refresh')}
                  onClick={onRefresh}
                >
                  <RefreshCwIcon />
                </Button>
                {renderLocalOps && (
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={t('managedLocalOps.openDialogButton')}
                    title={t('managedLocalOps.openDialogButton')}
                    onClick={openLocalOps}
                  >
                    <ActivityIcon />
                  </Button>
                )}
              </div>
              <div
                ref={listScrollRef}
                className="min-h-0 space-y-2 overflow-y-auto"
              >
                {primaryNavigation}
                {list}
              </div>
              {searchOpen && (
                <SearchDialogShell
                  query={query}
                  onQueryChange={(value) => {
                    setSelectedIndex(0);
                    onSearch(value.slice(0, 512));
                  }}
                  onClose={() => onSearch(undefined)}
                  restoreFocus={search.current}
                  loading={effectiveSearchLoading}
                  showNavigateHints
                  contentRef={searchPanelRef}
                  inputAriaControls={searchListId}
                  inputActiveDescendant={activeDescendant}
                >
                  <ManagedStandaloneSearchResults
                    listId={searchListId}
                    query={query}
                    items={searchItems}
                    activeIndex={activeIndex}
                    keyboardMode={keyboardMode}
                    loading={effectiveSearchLoading}
                    error={searchError}
                    truncated={searchTruncated}
                    archiveState={archiveState}
                    onArchiveStateChange={onArchiveStateChange}
                    onActiveIndexChange={setSelectedIndex}
                    onSelectItem={handleSelectSearchItem}
                    onRetry={onRetrySearch}
                  />
                </SearchDialogShell>
              )}
            </div>
            {!folded && statusSlot?.footer}
            {folded && (
              <div className="mt-auto flex flex-col items-center gap-1 pt-2">
                {statusSlot?.collapsed}
                {renderLocalOps && (
                  <Button
                    size="icon"
                    variant="ghost"
                    className={sidebarStyles.collapseButton}
                    aria-label={t('managedLocalOps.openDialogButton')}
                    title={t('managedLocalOps.openDialogButton')}
                    onClick={openLocalOps}
                  >
                    <ActivityIcon />
                  </Button>
                )}
                <FontSizeQuickSwitcher
                  compact
                  buttonClassName={sidebarStyles.collapseButton}
                />
              </div>
            )}
            {settings && (
              <Button
                ref={settingsButton}
                type="button"
                size={folded ? 'icon' : 'sm'}
                variant="ghost"
                className={
                  folded
                    ? sidebarStyles.collapseButton
                    : 'justify-start max-md:min-h-11'
                }
                aria-label={t('settings.title')}
                aria-haspopup="dialog"
                title={t('settings.title')}
                onClick={() => {
                  if (mobileOpen) onOpenChange(false);
                  setSettingsDraftDirty(false);
                  setSettingsOpen(true);
                }}
              >
                <SettingsIcon />
                {!folded && t('settings.title')}
              </Button>
            )}
            {renderLocalUpdate?.({ collapsed: folded })}
          </SidebarShell>
        </div>
        {settings && (
          <>
            <Dialog
              open={settingsOpen}
              onOpenChange={(open) => {
                if (open) setSettingsOpen(true);
                else guardSettingsNavigation(() => setSettingsOpen(false));
              }}
            >
              <DialogContent
                aria-describedby={undefined}
                className="flex h-[min(88dvh,44rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(62rem,calc(100%-2rem))]"
                onEscapeKeyDown={(event) => {
                  if (event.defaultPrevented) return;
                  if (isImeComposingEscape(event)) return;
                  // Radix handles Escape in capture, before the search box can clear itself.
                  if (
                    event.target instanceof HTMLInputElement &&
                    event.target.role === 'searchbox' &&
                    event.target.value
                  )
                    event.preventDefault();
                }}
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  (trigger.current ?? settingsButton.current)?.focus();
                }}
              >
                <DialogTitle tabIndex={-1} className="px-4 py-3">
                  {t('settings.title')}
                </DialogTitle>
                <ManagedSettingsDraftContext.Provider value={settingsDraft}>
                  {settingsOpen && settings}
                </ManagedSettingsDraftContext.Provider>
              </DialogContent>
            </Dialog>
            <ModelDefaultsDiscardDialog
              open={settingsDiscardOpen}
              onCancel={cancelSettingsDiscard}
              onConfirm={confirmSettingsDiscard}
            />
          </>
        )}
        {renderLocalOps && (
          // The primitive caps width at sm:max-w-sm, so the wider dialog has to
          // override it at the same breakpoint. Keep the primitive's side gutter
          // inside that override: a bare 48rem cap wins over the base
          // max-w-[calc(100%-2rem)] and goes edge-to-edge between 640 and 800px.
          <Dialog open={localOpsOpen} onOpenChange={setLocalOpsOpen}>
            <DialogContent
              {...localOpsFocus}
              className="max-h-[85vh] sm:max-w-[min(48rem,calc(100%-2rem))] overflow-y-auto"
            >
              <DialogHeader>
                <DialogTitle>{t('managedLocalOps.title')}</DialogTitle>
                <DialogDescription>
                  {t('managedLocalOps.dialogDescription')}
                </DialogDescription>
              </DialogHeader>
              {localOpsOpen ? renderLocalOps() : null}
            </DialogContent>
          </Dialog>
        )}
        <div
          className={shellStyles.contextShell}
          ref={(node) => {
            if (node) node.inert = mobileOpen;
          }}
        >
          {compact && (
            <Button
              ref={trigger}
              className="self-start"
              size="icon"
              variant="ghost"
              aria-controls={id}
              aria-expanded={mobileOpen}
              aria-label={t('sidebar.expand')}
              onClick={() => onOpenChange(true)}
            >
              <MenuIcon />
            </Button>
          )}
          {compact && statusSlot?.mobileAlert}
          {children}
        </div>
        {statusSlot?.dialog}
      </div>
    </ManagedLocalOpsOpenContext.Provider>
  );
}
