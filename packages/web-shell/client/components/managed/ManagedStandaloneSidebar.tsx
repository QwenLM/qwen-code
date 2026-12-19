import {
  createContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  MenuIcon,
  RefreshCwIcon,
  SearchIcon,
  SquarePenIcon,
} from 'lucide-react';
import shellStyles from '../../App.module.css';
import { useI18n } from '../../i18n';
import { useTheme } from '../../themeContext';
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
import { FontSizeQuickSwitcher } from '../../typography/FontSizeQuickSwitcher';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { useManagedStatusLauncher } from './status/ManagedStatusLauncher';

export const ManagedGatewayContext = createContext(false);
export const ManagedSheetContext = createContext(false);

export function ManagedStandaloneSidebar({
  navigation,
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
}: {
  navigation: ReactNode;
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
}) {
  const statusSlot = useManagedStatusLauncher({
    enabled: Boolean(statusContext?.provider.status),
    provider: statusContext?.provider,
    clientId: statusContext?.clientId ?? '',
    onSelectSession: statusContext?.onSelectSession,
  });
  const { t } = useI18n();
  const theme = useTheme();
  const id = useId();
  const sidebarRef = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(window.innerWidth);
  const [collapsed, setCollapsed] = useState(false);
  const compact = width <= 760;
  const mobileOpen = compact && open;
  const folded = !compact && collapsed;
  const { useActionSheet } = useTouchSidebarActions(mobileOpen);
  const resize = useSidebarResize({
    sidebarRef,
    railLayout: false,
    containerWidth: width,
    collapsed: folded,
    mobileOpen,
    onCollapsedChange: setCollapsed,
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
  }, [mobileOpen]);
  const list = (
    <ManagedSheetContext.Provider value={useActionSheet}>
      {navigation}
    </ManagedSheetContext.Provider>
  );
  return (
    <div className={shellStyles.appShell}>
      <div
        id={id}
        className={
          mobileOpen ? shellStyles.mobileDrawerForced : shellStyles.mobileDrawer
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
            className={folded ? 'hidden' : 'flex min-h-0 flex-1 flex-col gap-2'}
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
                  aria-label={t('managed.titleSearch')}
                  title={t('managed.titleSearch')}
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
            </div>
            {query !== undefined && onSearch ? (
              <SearchDialogShell
                query={query}
                onQueryChange={(value) => onSearch(value.slice(0, 512))}
                onClose={() => onSearch(undefined)}
                restoreFocus={search.current}
                loading={loading}
                statusRegion={
                  <p className="px-4 text-xs text-muted-foreground">
                    {t('managed.titleSearch')}
                  </p>
                }
              >
                {list}
              </SearchDialogShell>
            ) : (
              list
            )}
          </div>
          {!folded && statusSlot?.footer}
          {folded && (
            <div className="mt-auto flex flex-col items-center gap-1 pt-2">
              {statusSlot?.collapsed}
              <FontSizeQuickSwitcher
                compact
                buttonClassName={sidebarStyles.collapseButton}
              />
            </div>
          )}
        </SidebarShell>
      </div>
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
  );
}
