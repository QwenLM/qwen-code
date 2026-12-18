import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ArrowLeftIcon, ChevronRightIcon, XIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { Button } from '../components/ui/button';
import { Drawer, DrawerContent, DrawerTitle } from '../components/ui/drawer';

export interface SidebarSheetAction {
  key?: string;
  id: string;
  icon: ReactNode;
  label: string;
  disabled?: boolean;
  disabledTitle?: string;
  destructive?: boolean;
  opensDialog?: boolean;
  opensSubpage?: boolean;
  subpageId?: string;
  trailingLabel?: string;
  trailingIcon?: ReactNode;
  onSelect: () => void;
}

export interface SidebarActionSheetSubpage {
  title: string;
  loading?: boolean;
  onLoad?: () => Promise<boolean>;
  render: (closeAndRun: (action: () => void) => void) => ReactNode;
}

interface SidebarActionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetId?: string;
  label: string;
  details?: ReactNode;
  actions: readonly SidebarSheetAction[];
  actionGroups?: readonly (readonly SidebarSheetAction[])[];
  disabledReasonFallback?: string;
  subpage?: SidebarActionSheetSubpage;
  subpages?: Readonly<Record<string, SidebarActionSheetSubpage | undefined>>;
  returnFocusEl?: HTMLElement | null;
}

// Stay above `.mobileDrawer` (z-50) while open, then drop behind modal
// dialogs (z-50) and release pointer events as soon as the closing animation
// begins so handed-off rename/delete dialogs are immediately interactive.
const ACTION_SHEET_Z_CLASS =
  'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)] data-[state=closed]:z-[calc(var(--web-shell-dialog-backdrop-z-index,50)-1)] data-[state=closed]:pointer-events-none';

export function SidebarActionSheet({
  open,
  onOpenChange,
  targetId,
  label,
  details,
  actions,
  actionGroups,
  disabledReasonFallback,
  subpage,
  subpages,
  returnFocusEl,
}: SidebarActionSheetProps) {
  const { t } = useI18n();
  const [activeSubpageId, setActiveSubpageId] = useState<string | null>(null);
  const [loadingSubpageId, setLoadingSubpageId] = useState<string | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  const pendingCloseActionRef = useRef<(() => boolean | void) | null>(null);
  const returnFocusOnCloseRef = useRef(true);
  const lastReturnFocusElRef = useRef<HTMLElement | null>(null);
  const loadRequestRef = useRef(0);

  const getSubpage = (id: string): SidebarActionSheetSubpage | undefined =>
    subpages?.[id] ?? (id === 'default' ? subpage : undefined);

  const activeSubpage =
    activeSubpageId !== null ? getSubpage(activeSubpageId) : undefined;

  const finishClose = useCallback(() => {
    const action = pendingCloseActionRef.current;
    const focusTarget = lastReturnFocusElRef.current;
    pendingCloseActionRef.current = null;
    lastReturnFocusElRef.current = null;
    if (action) {
      // A deferred action can be invalidated while the sheet is closing.
      if (action() !== false) return;
    }
    if (returnFocusOnCloseRef.current && focusTarget?.isConnected) {
      focusTarget.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    openRef.current = open;
    if (open) {
      // Finish the previous close before replacing its action's focus anchor.
      if (pendingCloseActionRef.current) finishClose();
      returnFocusOnCloseRef.current = true;
      lastReturnFocusElRef.current = returnFocusEl ?? null;
      return undefined;
    }
    if (pendingCloseActionRef.current || lastReturnFocusElRef.current) {
      const timer = window.setTimeout(finishClose, 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [finishClose, open, returnFocusEl, targetId]);

  useEffect(() => {
    loadRequestRef.current += 1;
    setActiveSubpageId(null);
    setLoadingSubpageId(null);
  }, [open, targetId]);

  useEffect(() => {
    if (activeSubpageId !== null && !activeSubpage) {
      setActiveSubpageId(null);
    }
  }, [activeSubpage, activeSubpageId]);

  // Key on the subpage id, not the per-render `activeSubpage` object: the
  // parent rebuilds the `subpages` record on every render, so an object dep
  // would re-run this one-shot focus and steal focus back to the first item
  // on any unrelated parent update while a subpage is open.
  useEffect(() => {
    if (!open || activeSubpageId === null) return;
    const raf = window.requestAnimationFrame(() => {
      const firstItem = contentRef.current?.querySelector<HTMLElement>(
        '[role="menuitemradio"], [role="menuitem"]',
      );
      firstItem?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeSubpageId, open]);

  const closeAndRun = (action: () => boolean | void) => {
    pendingCloseActionRef.current = action;
    onOpenChange(false);
  };

  const resolveItemSubpageId = (item: SidebarSheetAction): string | undefined =>
    item.subpageId ?? (item.opensSubpage ? 'default' : undefined);

  const handleActionClick = (item: SidebarSheetAction) => {
    if (item.disabled) return;
    const targetSubpageId = resolveItemSubpageId(item);
    const targetSubpage =
      targetSubpageId !== undefined ? getSubpage(targetSubpageId) : undefined;
    if (targetSubpageId !== undefined && targetSubpage) {
      const requestId = ++loadRequestRef.current;
      if (!targetSubpage.onLoad) {
        setLoadingSubpageId(null);
        setActiveSubpageId(targetSubpageId);
        return;
      }
      setLoadingSubpageId(targetSubpageId);
      void targetSubpage
        .onLoad()
        .then((loaded) => {
          if (loadRequestRef.current !== requestId) return;
          setLoadingSubpageId(null);
          if (loaded) setActiveSubpageId(targetSubpageId);
        })
        .catch(() => {
          if (loadRequestRef.current === requestId) setLoadingSubpageId(null);
        });
      return;
    }
    if (item.opensDialog) {
      closeAndRun(item.onSelect);
      return;
    }
    onOpenChange(false);
    item.onSelect();
  };

  const standardActions = actions.filter((item) => !item.destructive);
  const destructiveActions = actions.filter((item) => item.destructive);
  const renderAction = (item: SidebarSheetAction) => {
    const targetSubpageId = resolveItemSubpageId(item);
    const targetSubpage =
      targetSubpageId !== undefined ? getSubpage(targetSubpageId) : undefined;
    const hasSubpage = targetSubpageId !== undefined;
    const isDisabled =
      item.disabled ||
      (targetSubpageId !== undefined &&
        (loadingSubpageId === targetSubpageId ||
          Boolean(targetSubpage?.loading)));
    const reason = isDisabled
      ? (item.disabledTitle ?? disabledReasonFallback)
      : undefined;
    return (
      <button
        key={item.key ?? item.id}
        type="button"
        disabled={isDisabled}
        title={disabledReasonFallback ? reason : item.disabledTitle}
        className={`flex min-h-12 w-full ${reason ? 'items-start' : 'items-center'} gap-3 rounded-lg px-3 py-2 text-left text-sm font-normal transition-colors disabled:pointer-events-none disabled:opacity-50 ${item.destructive ? 'text-destructive active:bg-destructive/10' : 'text-popover-foreground active:bg-accent'}`}
        onClick={() => handleActionClick(item)}
      >
        <span
          className={
            reason ? 'mt-0.5 inline-flex shrink-0' : 'inline-flex shrink-0'
          }
        >
          {item.icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate">{item.label}</span>
          {reason && (
            <span
              className="mt-0.5 block whitespace-normal text-[11px] leading-snug text-popover-foreground/75"
              data-web-shell-action-disabled-reason
              aria-hidden="true"
            >
              {reason}
            </span>
          )}
        </span>
        {item.trailingIcon ? (
          <span
            className={`${reason ? 'mt-0.5 ' : ''}flex max-w-40 shrink-0 items-center gap-1.5 text-xs text-muted-foreground`}
          >
            {item.trailingIcon}
            {item.trailingLabel && (
              <span className="truncate">{item.trailingLabel}</span>
            )}
          </span>
        ) : (
          item.trailingLabel && (
            <span
              className={`${reason ? 'mt-0.5 ' : ''}max-w-40 truncate text-xs text-muted-foreground`}
            >
              {item.trailingLabel}
            </span>
          )
        )}
        {hasSubpage && (
          <ChevronRightIcon
            className={`${reason ? 'mt-0.5 ' : ''}size-4 shrink-0 text-muted-foreground`}
            aria-hidden="true"
          />
        )}
      </button>
    );
  };

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      shouldScaleBackground={false}
    >
      <DrawerContent
        ref={contentRef}
        tabIndex={-1}
        aria-describedby={undefined}
        data-web-shell-session-action-sheet=""
        overlayProps={{ className: ACTION_SHEET_Z_CLASS }}
        // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
        // so native vertical touch scrolling works inside the sheet on iOS/Android.
        style={{ touchAction: 'pan-y' }}
        className={`${ACTION_SHEET_Z_CLASS} max-h-[85dvh] pb-[max(1rem,env(safe-area-inset-bottom))] outline-none sm:mx-auto sm:max-w-md sm:rounded-t-2xl`}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
        onPointerDownOutside={() => {
          returnFocusOnCloseRef.current = false;
        }}
        onInteractOutside={() => {
          returnFocusOnCloseRef.current = false;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // Ignore a previous sheet's delayed unmount event after a reopen.
          if (!openRef.current) finishClose();
        }}
      >
        <div className="flex items-start gap-2 px-3 pt-1 pb-1.5">
          {activeSubpage && (
            <Button
              type="button"
              variant="ghost"
              className="size-11 shrink-0"
              aria-label={t('common.back')}
              onClick={() => setActiveSubpageId(null)}
            >
              <ArrowLeftIcon />
            </Button>
          )}
          <DrawerTitle className="min-w-0 flex-1 self-center break-words text-base font-medium leading-snug">
            {activeSubpage ? activeSubpage.title : label}
          </DrawerTitle>
          <Button
            type="button"
            variant="ghost"
            className="size-11 shrink-0"
            aria-label={t('common.close')}
            onClick={() => onOpenChange(false)}
          >
            <XIcon />
          </Button>
        </div>
        <div
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2 touch-pan-y"
          data-vaul-no-drag
          data-web-shell-session-action-sheet-scroll=""
        >
          {activeSubpage ? (
            activeSubpage.render(closeAndRun)
          ) : (
            <div className="flex flex-col gap-2">
              {details}
              {actionGroups ? (
                actionGroups.map((group, index) => (
                  <Fragment key={group[0]?.key ?? group[0]?.id ?? index}>
                    {index > 0 && (
                      <div className="h-px bg-border" role="separator" />
                    )}
                    <div className="flex flex-col gap-0.5" role="group">
                      {group.map(renderAction)}
                    </div>
                  </Fragment>
                ))
              ) : (
                <>
                  {standardActions.length > 0 && (
                    <div className="flex flex-col gap-0.5" role="group">
                      {standardActions.map(renderAction)}
                    </div>
                  )}
                  {destructiveActions.length > 0 && (
                    <>
                      {standardActions.length > 0 && (
                        <div className="my-1 h-px bg-border" role="separator" />
                      )}
                      <div className="flex flex-col gap-0.5" role="group">
                        {destructiveActions.map(renderAction)}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  );
}
