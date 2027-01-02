import {
  Fragment,
  useCallback,
  useEffect,
  useId,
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
  description?: string;
  disabled?: boolean;
  disabledTitle?: string;
  destructive?: boolean;
  opensDialog?: boolean;
  opensSubpage?: boolean;
  subpageId?: string;
  hasSubmenu?: boolean;
  subActionGroups?: readonly (readonly SidebarSheetAction[])[];
  trailingLabel?: string;
  trailingIcon?: ReactNode;
  dataAttributes?: Readonly<
    Record<`data-${string}`, string | boolean | undefined>
  >;
  onSelect: () => void;
  onSelectAnchor?: (anchor: HTMLElement) => void;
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
  details?: ReactNode | ((dismissForHandoff: () => void) => ReactNode);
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
  const pendingCloseActionRef = useRef<(() => void) | null>(null);
  const returnFocusOnCloseRef = useRef(true);
  const lastReturnFocusElRef = useRef<HTMLElement | null>(null);
  const loadRequestRef = useRef(0);
  const descriptionBaseId = useId();
  const subpageOwnerIdRef = useRef<string | undefined>(undefined);

  const allActions = actionGroups ? actionGroups.flat() : actions;

  const resolveItemSubpageId = (item: SidebarSheetAction): string | undefined =>
    item.subpageId ??
    (item.opensSubpage
      ? 'default'
      : item.subActionGroups?.some((group) => group.length > 0)
        ? item.id
        : undefined);

  const getCustomSubpage = (
    id: string,
  ): SidebarActionSheetSubpage | undefined =>
    subpages?.[id] ?? (id === 'default' ? subpage : undefined);

  const findInlineSubpageOwner = (id: string): SidebarSheetAction | undefined =>
    allActions.find(
      (item) =>
        resolveItemSubpageId(item) === id &&
        item.subActionGroups?.some((group) => group.length > 0),
    );

  const hasSubpageForId = (id: string): boolean =>
    Boolean(getCustomSubpage(id) ?? findInlineSubpageOwner(id));

  const activeCustomSubpage =
    activeSubpageId !== null ? getCustomSubpage(activeSubpageId) : undefined;
  const activeInlineSubpageOwner =
    activeSubpageId !== null && !activeCustomSubpage
      ? findInlineSubpageOwner(activeSubpageId)
      : undefined;
  const activeSubpageTitle =
    activeCustomSubpage?.title ?? activeInlineSubpageOwner?.label;

  const finishClose = useCallback(() => {
    const action = pendingCloseActionRef.current;
    const focusTarget = lastReturnFocusElRef.current;
    pendingCloseActionRef.current = null;
    lastReturnFocusElRef.current = null;
    if (action) {
      action();
      return;
    }
    if (returnFocusOnCloseRef.current && focusTarget?.isConnected) {
      focusTarget.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    if (open) {
      returnFocusOnCloseRef.current = true;
      lastReturnFocusElRef.current = returnFocusEl ?? null;
      return undefined;
    }
    if (pendingCloseActionRef.current || lastReturnFocusElRef.current) {
      const timer = window.setTimeout(finishClose, 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [finishClose, open, returnFocusEl]);

  useEffect(() => {
    loadRequestRef.current += 1;
    setActiveSubpageId(null);
    setLoadingSubpageId(null);
  }, [open, targetId]);

  useEffect(() => {
    if (
      activeSubpageId !== null &&
      !activeCustomSubpage &&
      !activeInlineSubpageOwner
    ) {
      setActiveSubpageId(null);
    }
  }, [activeCustomSubpage, activeInlineSubpageOwner, activeSubpageId]);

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

  const closeAndRun = (action: () => void) => {
    pendingCloseActionRef.current = action;
    onOpenChange(false);
  };

  const dismissForHandoff = () => {
    returnFocusOnCloseRef.current = false;
    onOpenChange(false);
  };

  const handleActionClick = (item: SidebarSheetAction, inSubpage = false) => {
    if (item.disabled) return;
    const targetSubpageId = inSubpage ? undefined : resolveItemSubpageId(item);
    if (targetSubpageId !== undefined && hasSubpageForId(targetSubpageId)) {
      subpageOwnerIdRef.current = item.id;
      const targetSubpage = getCustomSubpage(targetSubpageId);
      const requestId = ++loadRequestRef.current;
      if (!targetSubpage?.onLoad) {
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
      closeAndRun(() => item.onSelect());
      return;
    }
    onOpenChange(false);
    item.onSelect();
  };

  const standardActions = actions.filter((item) => !item.destructive);
  const destructiveActions = actions.filter((item) => item.destructive);
  const renderAction = (item: SidebarSheetAction, inSubpage = false) => {
    const targetSubpageId = inSubpage ? undefined : resolveItemSubpageId(item);
    const targetSubpage =
      targetSubpageId !== undefined
        ? getCustomSubpage(targetSubpageId)
        : undefined;
    const hasSubpage = targetSubpageId !== undefined;
    const isDisabled =
      item.disabled ||
      (targetSubpageId !== undefined &&
        (loadingSubpageId === targetSubpageId ||
          Boolean(targetSubpage?.loading)));
    const reason = isDisabled
      ? (item.disabledTitle ?? disabledReasonFallback)
      : undefined;
    const description = !reason ? item.description : undefined;
    const alignTop = Boolean(reason || description);
    const descriptionId =
      description !== undefined
        ? `${descriptionBaseId}-${item.key ?? item.id}`
        : undefined;
    return (
      <button
        key={item.key ?? item.id}
        type="button"
        role={inSubpage ? 'menuitem' : undefined}
        disabled={isDisabled}
        title={disabledReasonFallback ? reason : item.disabledTitle}
        aria-label={description ? item.label : undefined}
        aria-describedby={descriptionId}
        {...item.dataAttributes}
        data-web-shell-action-id={item.id}
        className={`flex min-h-12 w-full ${alignTop ? 'items-start' : 'items-center'} gap-3 rounded-lg px-3 py-2 text-left text-sm font-normal transition-colors disabled:pointer-events-none disabled:opacity-50 ${item.destructive ? 'text-destructive active:bg-destructive/10' : 'text-popover-foreground active:bg-accent'}`}
        onClick={() => handleActionClick(item, inSubpage)}
      >
        {item.icon !== null && item.icon !== undefined && (
          <span
            className={
              alignTop ? 'mt-0.5 inline-flex shrink-0' : 'inline-flex shrink-0'
            }
          >
            {item.icon}
          </span>
        )}
        <span className="min-w-0 flex-1">
          <span
            className={
              inSubpage
                ? 'block whitespace-normal leading-snug'
                : 'block truncate'
            }
          >
            {item.label}
          </span>
          {reason && (
            <span
              className="mt-0.5 block whitespace-normal text-[11px] leading-snug text-popover-foreground/75"
              data-web-shell-action-disabled-reason
              aria-hidden="true"
            >
              {reason}
            </span>
          )}
          {description && (
            <span
              id={descriptionId}
              className="mt-0.5 block whitespace-normal text-xs leading-snug text-muted-foreground"
            >
              {description}
            </span>
          )}
        </span>
        {item.trailingIcon ? (
          <span
            className={`${alignTop ? 'mt-0.5 ' : ''}flex max-w-40 shrink-0 items-center gap-1.5 text-xs text-muted-foreground`}
          >
            {item.trailingIcon}
            {item.trailingLabel && (
              <span className="truncate">{item.trailingLabel}</span>
            )}
          </span>
        ) : (
          item.trailingLabel && (
            <span
              className={`${alignTop ? 'mt-0.5 ' : ''}max-w-40 truncate text-xs text-muted-foreground`}
            >
              {item.trailingLabel}
            </span>
          )
        )}
        {hasSubpage && !isDisabled && (
          <ChevronRightIcon
            className={`${alignTop ? 'mt-0.5 ' : ''}size-4 shrink-0 text-muted-foreground`}
            aria-hidden="true"
          />
        )}
      </button>
    );
  };

  const inlineSubpageGroups = activeInlineSubpageOwner?.subActionGroups?.filter(
    (group) => group.length > 0,
  );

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
          finishClose();
        }}
      >
        <div className="flex items-start gap-2 px-3 pt-1 pb-1.5">
          {activeSubpageTitle !== undefined && (
            <Button
              type="button"
              variant="ghost"
              className="size-11 shrink-0"
              aria-label={t('common.back')}
              onClick={() => {
                const ownerId =
                  activeInlineSubpageOwner?.id ?? subpageOwnerIdRef.current;
                setActiveSubpageId(null);
                window.requestAnimationFrame(() => {
                  const candidates = Array.from(
                    contentRef.current?.querySelectorAll<HTMLElement>(
                      '[data-web-shell-action-id], [role="menuitem"], button',
                    ) ?? [],
                  );
                  const target = ownerId
                    ? candidates.find(
                        (el) => el.dataset.webShellActionId === ownerId,
                      )
                    : candidates.find((el) => el.dataset.webShellActionId);
                  target?.focus();
                });
              }}
            >
              <ArrowLeftIcon />
            </Button>
          )}
          <DrawerTitle className="line-clamp-2 min-w-0 flex-1 self-center break-words text-base font-medium leading-snug">
            {activeSubpageTitle ?? label}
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
          {activeCustomSubpage ? (
            activeCustomSubpage.render(closeAndRun)
          ) : activeInlineSubpageOwner && inlineSubpageGroups ? (
            <>
              {typeof details === 'function'
                ? details(dismissForHandoff)
                : details}
              <div
                className="flex flex-col gap-0.5"
                role="menu"
                aria-label={activeInlineSubpageOwner.label}
              >
                {inlineSubpageGroups.map((group, index) => (
                  <Fragment key={group[0]?.key ?? group[0]?.id ?? index}>
                    {index > 0 && (
                      <div className="my-1 h-px bg-border" role="separator" />
                    )}
                    {group.map((subItem) => renderAction(subItem, true))}
                  </Fragment>
                ))}
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-2">
              {typeof details === 'function'
                ? details(dismissForHandoff)
                : details}
              {actionGroups ? (
                actionGroups.map((group, index) => (
                  <Fragment key={group[0]?.key ?? group[0]?.id ?? index}>
                    {index > 0 && (
                      <div className="h-px bg-border" role="separator" />
                    )}
                    <div className="flex flex-col gap-0.5" role="group">
                      {group.map((item) => renderAction(item))}
                    </div>
                  </Fragment>
                ))
              ) : (
                <>
                  {standardActions.length > 0 && (
                    <div className="flex flex-col gap-0.5" role="group">
                      {standardActions.map((item) => renderAction(item))}
                    </div>
                  )}
                  {destructiveActions.length > 0 && (
                    <>
                      {standardActions.length > 0 && (
                        <div className="my-1 h-px bg-border" role="separator" />
                      )}
                      <div className="flex flex-col gap-0.5" role="group">
                        {destructiveActions.map((item) => renderAction(item))}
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
