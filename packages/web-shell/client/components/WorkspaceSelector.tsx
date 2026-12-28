import {
  Fragment,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  CheckIcon,
  CircleDashedIcon,
  FolderClosedIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  Globe2Icon,
  LockIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import {
  isCoarsePointerDevice,
  MODEL_SHEET_QUERY,
} from '../hooks/useIsTouchComposer';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import { usePreserveImeEscape } from '../hooks/usePreserveImeEscape';
import { cn } from '../lib/utils';
import { getShadowAwareActiveElement } from '../utils/dom';
import { WorkspaceExecutionPill } from './managed/compute-nodes/PersonalWorkerWorkspaceBadge';
import { Button } from './ui/button';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from './ui/drawer';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Input } from './ui/input';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import { HostLabel } from './workspaces/HostLabel';
import styles from './WorkspaceSelector.module.css';

export interface WorkspaceSelectorOption {
  id: string;
  cwd: string;
  label: string;
  primary: boolean;
  trusted: boolean;
  /** Daemon host this workspace lives on; defaults to the page origin. */
  hostOrigin?: string;
  /** Optional execution-location pill (e.g. remote worker node name or "This machine"). */
  executionBadge?: string;
  /** Marks a remote Personal Worker workspace with a remote folder badge icon. */
  remoteWorker?: boolean;
  /** Optional rich hover tooltip overriding raw cwd (e.g. remote node + canonical path). */
  tooltip?: string;
}

export type WorkspaceSelectorMenuItem =
  | { kind: 'separator'; key: string }
  | {
      kind?: 'item';
      key: string;
      label: ReactNode;
      searchText?: string;
      title?: string;
      disabled?: boolean;
      onSelect: () => void;
    };

export type WorkspaceSelectorMenuItems =
  | ReactNode
  | readonly WorkspaceSelectorMenuItem[];

function isWorkspaceSelectorMenuItem(
  value: unknown,
): value is WorkspaceSelectorMenuItem {
  if (
    typeof value !== 'object' ||
    value === null ||
    isValidElement(value) ||
    !('key' in value) ||
    typeof (value as { key?: unknown }).key !== 'string'
  ) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate['kind'] === 'separator') return true;
  return (
    (candidate['kind'] === undefined || candidate['kind'] === 'item') &&
    typeof candidate['onSelect'] === 'function' &&
    'label' in candidate
  );
}

export function isWorkspaceSelectorMenuItemList(
  value: WorkspaceSelectorMenuItems | undefined,
): value is readonly WorkspaceSelectorMenuItem[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => isWorkspaceSelectorMenuItem(entry))
  );
}

interface WorkspaceSelectorProps {
  workspaces: WorkspaceSelectorOption[];
  selectedWorkspaceCwd?: string;
  disabled?: boolean;
  busy?: boolean;
  alwaysVisible?: boolean;
  menuItems?: WorkspaceSelectorMenuItems;
  scratchSupported: boolean;
  existingFolderSupported: boolean;
  /** Offer a projectless (standalone) target alongside the workspaces. */
  standaloneSupported?: boolean;
  selectedStandalone?: boolean;
  className?: string;
  onSelectWorkspace: (cwd: string | undefined) => void;
  /**
   * Host-aware selection for multi-daemon pages. When provided it fires
   * INSTEAD of `onSelectWorkspace`, with the option's host (page origin when
   * unset); `undefined` cwd keeps marking the host's primary workspace.
   */
  onSelectHostedWorkspace?: (
    hostOrigin: string,
    cwd: string | undefined,
  ) => void;
  onSelectStandalone?: () => void;
  onCreateScratch: () => void;
  onOpenExistingFolder: () => void;
  /** Touch activation can otherwise release over a newly opened option. */
  contentSide?: 'top' | 'bottom';
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  newWorkspaceOpen?: boolean;
  onNewWorkspaceOpenChange?: (open: boolean) => void;
}

/** Radio-group value that stands for the projectless target. */
const STANDALONE_OPTION_ID = '__standalone__';
const WORKSPACE_SHEET_SEARCH_THRESHOLD = 5;

function getExtraItemSearchText(
  item: Extract<WorkspaceSelectorMenuItem, { onSelect: () => void }>,
): string {
  if (item.searchText) return item.searchText;
  const parts: string[] = [];
  if (typeof item.label === 'string') parts.push(item.label);
  if (item.title) parts.push(item.title);
  return parts.join('\n');
}

/**
 * Composer focus target inside the owning composer shell: CodeMirror's
 * contenteditable on desktop, the textarea itself on the mobile composer.
 */
function findComposerFocusTarget(scope: ParentNode): HTMLElement | null {
  const editor = scope.querySelector<HTMLElement>(
    '[data-web-shell-composer-editor]',
  );
  return editor?.querySelector<HTMLElement>('.cm-content') ?? editor;
}

/**
 * Moves focus into the prompt composer after a workspace is picked.
 *
 * The lookup is scoped to the element that owns both the trigger and its
 * composer: the composer shell (`data-web-shell-composer`, the
 * ChatEditor root) around the trigger. The selector renders inside that
 * same shell, so a remount of the shell unmounts the selector and its
 * cleanup stops the watch — the watch can never outlive its shell, and a
 * document-wide lookup is deliberately off the table (a first-match
 * against a page with a hidden managed-home composer, or a second Web
 * Shell, would focus the wrong instance, or a hidden one).
 *
 * The focus is taken in 150 ms steps instead of once: while the menu
 * closes, its trapped focus scope still claims focus and can reclaim it
 * even after a landed attempt, so each step re-resolves the target from
 * the still-connected shell and re-asserts it. A step that finds the
 * shell disconnected stops instead: if the selection remounts the owning
 * pane (SplitView keys panes by session and workspace), the shell
 * detaches, the watch stops with it, and refocusing the replacement
 * composer belongs to the mount site, not to this watch.
 *
 * The watch stops when the user takes over: a `focusin` into their own
 * field (registered for the watch only, so the closing menu's own focus
 * movement never counts), or — once a step has actually landed — a blur
 * of the claimed composer to nowhere: a click on an unfocusable area
 * drops the caret to <body>, which fires no focusin at all, and the next
 * step would pull it back. The active-element check resolves from the
 * target's own root so shells mounted in a shadow root see the real
 * focus (document.activeElement retargets to the shadow host).
 *
 * Returns the stop handle: the watch cannot see its own owner, so the
 * caller must call it when the selector unmounts or the menu re-opens.
 */
function scheduleComposerFocus(trigger: HTMLElement | null): () => void {
  const shell = trigger?.closest('[data-web-shell-composer]') ?? null;
  let attemptsLeft = 3;
  let timer: number | undefined;
  let currentTarget: HTMLElement | null = null;
  let settled = false;
  let done = false;
  const stop = (): void => {
    if (done) return;
    done = true;
    if (timer !== undefined) window.clearTimeout(timer);
    document.removeEventListener('focusin', onUserFocus);
    document.removeEventListener('focusout', onUserBlur);
  };
  const onUserFocus = (event: Event): void => {
    // composedPath resolves inside shadow roots; event.target retargets
    // to the shadow host. The menu trigger, body, and the composer we
    // are claiming are ours, not the user's. Focus inside the open menu
    // is the trap's own (our focus() re-triggers it on the way) — not a
    // user move either.
    const el = event.composedPath()[0] as Element | null;
    if (!el || el === document.body || el === trigger) return;
    if (el.closest('[role="menu"], [data-radix-popper-content-wrapper]')) {
      return;
    }
    if (currentTarget && (el === currentTarget || currentTarget.contains(el)))
      return;
    stop();
  };
  const onUserBlur = (event: FocusEvent): void => {
    // Armed only after a landing: the close sequence blurs to <body>
    // while the menu tears down, and that is not the user taking over.
    // The claimed element must still be connected: a remount detaches it
    // before the next step can stop the watch, and its implicit blur is
    // the remount, not a user blur.
    if (!settled || !currentTarget || !currentTarget.isConnected) return;
    const from = event.composedPath()[0] as Element | null;
    if (!from || (from !== currentTarget && !currentTarget.contains(from)))
      return;
    const related = event.relatedTarget;
    if (related && related !== document.body) return;
    stop();
  };
  document.addEventListener('focusin', onUserFocus);
  document.addEventListener('focusout', onUserBlur);
  const attempt = (): void => {
    timer = undefined;
    if (done) return;
    // A remount of the shell unmounts the selector with it and runs the
    // unmount cleanup; a step that finds the shell disconnected stops
    // instead of falling back to a document-wide lookup (the selector can
    // only ever see its own shell, which is the one that remounts).
    if (!shell?.isConnected) {
      stop();
      return;
    }
    const target = findComposerFocusTarget(shell);
    if (target) {
      currentTarget = target;
      try {
        target.focus({ preventScroll: true });
        const landed = getShadowAwareActiveElement(target);
        if (landed === target || target.contains(landed)) {
          settled = true;
        }
      } catch {
        // focus() can throw in exotic hosts; keep retrying.
      }
    }
    // One retry policy for both paths (target missing, target landed or
    // not): the pane can still be mounting its editor when the selection
    // lands, and the closing trap can reclaim focus after a landing, so
    // the user-takeover handlers are the only thing that stops the watch
    // before the budget is spent.
    if (attemptsLeft > 0) {
      attemptsLeft -= 1;
      timer = window.setTimeout(attempt, 150);
    } else {
      stop();
    }
  };
  attempt();
  return stop;
}

/**
 * Composer workspace menu. Capability-gated creation actions and disabled
 * untrusted entries keep presentation aligned with daemon authorization.
 */
export function WorkspaceSelector({
  workspaces,
  selectedWorkspaceCwd,
  disabled,
  busy,
  alwaysVisible = false,
  menuItems,
  scratchSupported,
  existingFolderSupported,
  standaloneSupported,
  selectedStandalone,
  className,
  onSelectWorkspace,
  onSelectHostedWorkspace,
  onSelectStandalone,
  onCreateScratch,
  onOpenExistingFolder,
  contentSide = 'top',
  open: openProp,
  onOpenChange,
  newWorkspaceOpen: newWorkspaceOpenProp,
  onNewWorkspaceOpenChange,
}: WorkspaceSelectorProps) {
  const { t } = useI18n();
  const [internalMenuOpen, setInternalMenuOpen] = useState(false);
  const menuOpen = openProp ?? internalMenuOpen;
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const suppressTooltipRef = useRef(false);
  const pointerDismissedRef = useRef(false);
  const switchingToSiblingRef = useRef(false);
  const setMenuOpen = (value: boolean) => {
    if (value) {
      pointerDismissedRef.current = false;
      switchingToSiblingRef.current = false;
    }
    menuOpenRef.current = value;
    suppressTooltipRef.current = true;
    setTooltipOpen(false);
    setInternalMenuOpen(value);
    onOpenChange?.(value);
  };
  const [internalNewWorkspaceOpen, setInternalNewWorkspaceOpen] =
    useState(false);
  const newWorkspaceOpen = newWorkspaceOpenProp ?? internalNewWorkspaceOpen;
  const setNewWorkspaceOpen = (value: boolean) => {
    setInternalNewWorkspaceOpen(value);
    onNewWorkspaceOpenChange?.(value);
  };
  const [searchQuery, setSearchQuery] = useState('');
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const sheetBodyRef = useRef<HTMLDivElement | null>(null);
  const sheetListRef = useRef<HTMLDivElement | null>(null);
  const pressWasTouchRef = useRef(false);
  const subMountSettledRef = useRef(false);
  useEffect(() => {
    let active = true;
    subMountSettledRef.current = false;
    queueMicrotask(() => {
      if (active) subMountSettledRef.current = true;
    });
    return () => {
      active = false;
      subMountSettledRef.current = false;
    };
  }, []);
  // A radio selection was dispatched for the in-flight close; the composer
  // takes focus, so Radix must not restore it to the trigger.
  const selectedRef = useRef(false);
  // Stop handle of the focus watch started by the last selection.
  const focusStopRef = useRef<(() => void) | null>(null);
  // The watch's timers and document listeners outlive this component
  // unless cancelled: a pending step would otherwise re-focus a composer
  // after the selector is gone.
  useEffect(
    () => () => {
      focusStopRef.current?.();
    },
    [],
  );

  const structuredMenuItems = isWorkspaceSelectorMenuItemList(menuItems)
    ? menuItems
    : null;
  const hasOpaqueMenuItems = Boolean(menuItems) && structuredMenuItems === null;
  const hasStructuredItems = Boolean(
    structuredMenuItems && structuredMenuItems.length > 0,
  );
  const hasExtraMenuItems = hasStructuredItems || hasOpaqueMenuItems;
  const wantsMobileSheet = useIsLargeScreen(MODEL_SHEET_QUERY);
  const mobileSheet = wantsMobileSheet && !hasOpaqueMenuItems;
  const canCreate = scratchSupported || existingFolderSupported;
  const standaloneSelectable = Boolean(
    standaloneSupported && onSelectStandalone,
  );
  const selectableTotal =
    workspaces.length +
    (standaloneSelectable ? 1 : 0) +
    (structuredMenuItems?.filter((entry) => entry.kind !== 'separator')
      .length ?? 0);
  const showSearch = selectableTotal >= WORKSPACE_SHEET_SEARCH_THRESHOLD;

  useEffect(() => {
    if (!menuOpen) {
      setSearchQuery('');
      switchingToSiblingRef.current = false;
    }
  }, [menuOpen]);

  useEffect(() => {
    if (!mobileSheet || !menuOpen) return;
    queueMicrotask(() => {
      const body = sheetBodyRef.current;
      if (!body) return;
      const active = getShadowAwareActiveElement(body);
      if (!active || !body.contains(active)) body.focus();
    });
  }, [mobileSheet, menuOpen]);

  // Cancelling a CJK candidate in the search field with Escape must not
  // dismiss the sheet and discard the typed filter.
  usePreserveImeEscape(mobileSheet && menuOpen && showSearch);

  const selected = workspaces.find((workspace) =>
    selectedWorkspaceCwd
      ? workspace.cwd === selectedWorkspaceCwd
      : workspace.primary,
  );
  if (
    !alwaysVisible &&
    !hasExtraMenuItems &&
    workspaces.length <= 1 &&
    !canCreate &&
    !standaloneSelectable
  ) {
    return null;
  }
  // Group by host in first-appearance order; a single-host list keeps the
  // historic flat rendering (no group headers).
  const pageOrigin =
    typeof window === 'undefined' ? '' : window.location.origin;
  const groups: { hostOrigin: string; items: WorkspaceSelectorOption[] }[] = [];
  for (const workspace of workspaces) {
    const hostOrigin = workspace.hostOrigin ?? pageOrigin;
    const group = groups.find((entry) => entry.hostOrigin === hostOrigin);
    if (group) {
      group.items.push(workspace);
    } else {
      groups.push({ hostOrigin, items: [workspace] });
    }
  }
  const groupedByHost = groups.length > 1;
  const triggerLabel = selectedStandalone
    ? t('sidebar.noWorkspace')
    : (selected?.label ?? t('sidebar.workspaceSelectLabel'));
  const selectedRemoteWorker =
    !selectedStandalone && Boolean(selected?.remoteWorker);
  const selectedExecutionBadge = !selectedStandalone
    ? selected?.executionBadge
    : undefined;
  const triggerTooltip = !selectedStandalone
    ? (selected?.tooltip ?? triggerLabel)
    : triggerLabel;

  const renderTriggerIcon = () => {
    if (selectedStandalone) {
      return <CircleDashedIcon size={16} strokeWidth={1.2} />;
    }
    if (selectedRemoteWorker) {
      return (
        <span
          className="relative inline-flex size-4 shrink-0 items-center justify-center"
          data-testid="remote-workspace-folder-icon"
        >
          <FolderClosedIcon size={16} strokeWidth={1.2} aria-hidden="true" />
          <Globe2Icon
            className="absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full bg-background text-[var(--agent-blue-500)]"
            strokeWidth={2}
            aria-hidden="true"
          />
        </span>
      );
    }
    return <FolderClosedIcon size={16} strokeWidth={1.2} />;
  };

  const renderExecutionBadge = (
    badge: string,
    isRemote: boolean,
    testId?: string,
    isTrigger = false,
  ) => (
    <WorkspaceExecutionPill
      remote={isRemote}
      data-slot={isTrigger ? 'execution-badge' : undefined}
      data-testid={testId}
    >
      {badge}
    </WorkspaceExecutionPill>
  );

  const handleSelectOptionId = (id: string) => {
    if (standaloneSelectable && id === STANDALONE_OPTION_ID) {
      onSelectStandalone?.();
      return;
    }
    const next = workspaces.find((workspace) => workspace.id === id);
    if (!next?.trusted) return;
    const cwd = next.primary ? undefined : next.cwd;
    if (onSelectHostedWorkspace) {
      onSelectHostedWorkspace(next.hostOrigin ?? pageOrigin, cwd);
    } else {
      onSelectWorkspace(cwd);
    }
  };

  // Keep a focused touch composer from blurring before click fires.
  const triggerTouchDownGuard = {
    onTouchStart: () => {
      pressWasTouchRef.current = true;
    },
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      pressWasTouchRef.current =
        event.pointerType === 'touch' || event.pointerType === 'pen';
    },
    onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (pressWasTouchRef.current) event.preventDefault();
    },
  };

  if (mobileSheet) {
    // The field unmounts below the threshold, so a query left over from a
    // larger catalog must stop filtering — otherwise the sheet shows a subset
    // with no control to clear it.
    const normalizedQuery = showSearch
      ? searchQuery.trim().toLocaleLowerCase()
      : '';
    const matchesQuery = (text: string) =>
      !normalizedQuery || text.toLocaleLowerCase().includes(normalizedQuery);
    const filteredGroups = groups
      .map((group) => ({
        hostOrigin: group.hostOrigin,
        items: group.items.filter((workspace) => {
          const remoteHost =
            workspace.hostOrigin && workspace.hostOrigin !== pageOrigin
              ? workspace.hostOrigin
              : '';
          return matchesQuery(
            `${workspace.label}\n${workspace.cwd}\n${remoteHost}\n${workspace.executionBadge ?? ''}\n${workspace.tooltip ?? ''}`,
          );
        }),
      }))
      .filter((group) => group.items.length > 0);
    const showStandaloneRow =
      standaloneSelectable && matchesQuery(t('sidebar.noWorkspace'));
    const filteredExtraItems = (structuredMenuItems ?? []).filter((entry) => {
      if (entry.kind === 'separator') return !normalizedQuery;
      return matchesQuery(getExtraItemSearchText(entry));
    });
    const touchSearchField = isCoarsePointerDevice();
    const hasVisibleOptions =
      filteredGroups.length > 0 ||
      showStandaloneRow ||
      filteredExtraItems.some((entry) => entry.kind !== 'separator');
    const selectedId = selectedStandalone ? STANDALONE_OPTION_ID : selected?.id;

    return (
      <TooltipProvider delayDuration={300}>
        <Drawer
          modal={false}
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) setNewWorkspaceOpen(false);
          }}
          shouldScaleBackground={false}
        >
          <Tooltip
            open={tooltipOpen}
            onOpenChange={(open) => {
              if (open && (menuOpen || suppressTooltipRef.current)) {
                return;
              }
              setTooltipOpen(open);
            }}
          >
            <TooltipTrigger asChild>
              <DrawerTrigger
                ref={triggerRef}
                asChild
                disabled={disabled || busy}
              >
                <button
                  type="button"
                  className={className}
                  data-web-shell-context-picker-trigger
                  aria-label={t('sidebar.workspaceSelectLabel')}
                  disabled={disabled || busy}
                  {...triggerTouchDownGuard}
                  onPointerEnter={() => {
                    if (!menuOpenRef.current) {
                      suppressTooltipRef.current = false;
                    }
                  }}
                  onPointerLeave={() => {
                    setTooltipOpen(false);
                  }}
                  onBlur={() => {
                    if (!menuOpenRef.current) {
                      suppressTooltipRef.current = false;
                      setTooltipOpen(false);
                    }
                  }}
                >
                  {renderTriggerIcon()}
                  <span data-slot="select-value">{triggerLabel}</span>
                  {selectedExecutionBadge &&
                    renderExecutionBadge(
                      selectedExecutionBadge,
                      selectedRemoteWorker,
                      'workspace-selector-trigger-badge',
                      true,
                    )}
                </button>
              </DrawerTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">{triggerTooltip}</TooltipContent>
          </Tooltip>
          <DrawerContent
            aria-describedby={undefined}
            data-web-shell-workspace-sheet
            // Override vaul's runtime-injected unlayered `[data-vaul-drawer]{touch-action:none}`
            // so native vertical touch scrolling works inside the sheet on iOS/Android.
            style={{ touchAction: 'pan-y' }}
            className="max-h-[min(85dvh,calc(100dvh-var(--web-shell-visual-viewport-inset-bottom,0px)-16px))]! pb-[max(1rem,env(safe-area-inset-bottom))] shadow-lg"
            onClick={(event) => event.stopPropagation()}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onPointerDownOutside={(event) => {
              const target =
                (event.detail?.originalEvent?.composedPath?.()[0] ??
                  event.target) as EventTarget | null;
              const targetElement =
                target instanceof Element
                  ? target
                  : target instanceof Node
                    ? target.parentElement
                    : null;
              if (
                target instanceof Node &&
                triggerRef.current?.contains(target)
              ) {
                // Prevent Shadow DOM retargeting from dismissing on pointerdown
                // and immediately reopening on click when toggling via trigger.
                switchingToSiblingRef.current = false;
                event.preventDefault();
                return;
              }
              pointerDismissedRef.current = true;
              if (
                openProp !== undefined &&
                targetElement?.closest(
                  '[data-web-shell-context-picker-trigger]:not(:disabled)',
                )
              ) {
                // Keep the current sheet open through pointerup so the
                // sibling trigger's click switches activeContextMenu
                // atomically without collapsing the below-composer row mid-tap.
                switchingToSiblingRef.current = true;
                event.preventDefault();
              } else {
                switchingToSiblingRef.current = false;
              }
            }}
            onFocusOutside={(event) => {
              const target =
                (event.detail?.originalEvent?.composedPath?.()[0] ??
                  event.target) as EventTarget | null;
              if (
                target instanceof Node &&
                triggerRef.current?.contains(target)
              ) {
                switchingToSiblingRef.current = false;
                event.preventDefault();
                return;
              }
              if (!switchingToSiblingRef.current) return;
              switchingToSiblingRef.current = false;
              const targetElement =
                target instanceof Element
                  ? target
                  : target instanceof Node
                    ? target.parentElement
                    : null;
              if (
                targetElement?.closest(
                  '[data-web-shell-context-picker-trigger]:not(:disabled)',
                )
              ) {
                event.preventDefault();
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const launchedSurface = pointerDismissedRef.current;
              pointerDismissedRef.current = false;
              if (launchedSurface) return;
              const active = getShadowAwareActiveElement(triggerRef.current);
              const root = triggerRef.current?.getRootNode();
              if (
                active &&
                active !== (root instanceof Document ? root.body : null) &&
                active !== triggerRef.current
              ) {
                return;
              }
              if (
                triggerRef.current?.isConnected &&
                !triggerRef.current.disabled
              )
                triggerRef.current.focus();
            }}
          >
            <DrawerTitle className="sr-only">
              {t('sidebar.workspaceSelectLabel')}
            </DrawerTitle>
            <div
              ref={sheetBodyRef}
              tabIndex={-1}
              className={styles.sheetBody}
              data-vaul-no-drag
              // Announcing a menu obliges the arrow/Home/End model; handle it
              // on the focusable sheet body as well as the list so pressing
              // ArrowDown immediately after opening enters the menu, while
              // leaving caret navigation intact inside the search input.
              onKeyDown={(event) => {
                if (
                  event.target instanceof HTMLInputElement ||
                  !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
                ) {
                  return;
                }
                const list = sheetListRef.current;
                if (!list) return;
                const items = Array.from(
                  list.querySelectorAll<HTMLButtonElement>(
                    '[role="menuitemradio"]:not([disabled]), [role="menuitem"]:not([disabled])',
                  ),
                );
                if (items.length === 0) return;
                const active = getShadowAwareActiveElement(list);
                const current = items.indexOf(active as HTMLButtonElement);
                const last = items.length - 1;
                const next =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? last
                      : current < 0
                        ? event.key === 'ArrowDown'
                          ? 0
                          : last
                        : event.key === 'ArrowDown'
                          ? (current + 1) % items.length
                          : (current - 1 + items.length) % items.length;
                event.preventDefault();
                items[next]?.focus();
              }}
            >
              <div className={styles.sheetHeader}>
                <span className={styles.sheetTitle}>
                  {t('sidebar.workspaceSelectLabel')}
                </span>
              </div>
              {showSearch && (
                <Input
                  type="search"
                  value={searchQuery}
                  aria-label={t('common.search')}
                  placeholder={t('common.search')}
                  autoComplete="off"
                  data-testid="workspace-sheet-search"
                  className={
                    touchSearchField
                      ? 'h-11 min-h-11 text-base md:text-base'
                      : undefined
                  }
                  autoCapitalize={touchSearchField ? 'off' : undefined}
                  autoCorrect={touchSearchField ? 'off' : undefined}
                  spellCheck={touchSearchField ? false : undefined}
                  enterKeyHint={touchSearchField ? 'search' : undefined}
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
              )}
              <div
                ref={sheetListRef}
                role="menu"
                aria-label={t('sidebar.workspaceSelectLabel')}
                className={styles.sheetList}
              >
                {filteredGroups.map((group, groupIndex) => (
                  <Fragment key={group.hostOrigin}>
                    {groupedByHost && (
                      <>
                        {groupIndex > 0 && (
                          <div
                            role="separator"
                            className={styles.sheetSeparator}
                          />
                        )}
                        <div
                          className={cn(
                            styles.sheetGroupLabel,
                            'flex items-center gap-1.5',
                          )}
                          title={group.hostOrigin}
                        >
                          <HostLabel origin={group.hostOrigin} />
                        </div>
                      </>
                    )}
                    {group.items.map((workspace) => {
                      const remoteHost =
                        workspace.hostOrigin &&
                        workspace.hostOrigin !== pageOrigin
                          ? workspace.hostOrigin
                          : undefined;
                      const isRemote = Boolean(
                        remoteHost || workspace.remoteWorker,
                      );
                      const isSelected = selectedId === workspace.id;
                      const pathMeta = workspace.tooltip ?? workspace.cwd;
                      const showPathMeta =
                        Boolean(pathMeta) &&
                        !workspace.label.endsWith(pathMeta) &&
                        workspace.cwd !== workspace.id;
                      return (
                        <button
                          key={workspace.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isSelected}
                          disabled={!workspace.trusted}
                          data-workspace-execution={
                            workspace.remoteWorker
                              ? 'remote-worker'
                              : workspace.executionBadge
                                ? 'local'
                                : undefined
                          }
                          title={
                            workspace.tooltip ??
                            (remoteHost
                              ? `${remoteHost} — ${workspace.cwd}`
                              : workspace.cwd)
                          }
                          className={cn(
                            styles.sheetItem,
                            isSelected && styles.sheetItemSelected,
                          )}
                          onClick={() => {
                            if (!workspace.trusted) return;
                            setMenuOpen(false);
                            handleSelectOptionId(workspace.id);
                          }}
                        >
                          {isRemote ? (
                            <span
                              className="relative inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground"
                              data-testid="remote-workspace-folder-icon"
                            >
                              <FolderClosedIcon
                                className="size-4"
                                strokeWidth={1.4}
                                aria-hidden="true"
                              />
                              <Globe2Icon
                                className="absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full bg-popover text-[var(--agent-blue-500)]"
                                strokeWidth={2}
                                aria-hidden="true"
                              />
                            </span>
                          ) : (
                            <FolderClosedIcon
                              className="size-4 shrink-0 text-muted-foreground"
                              strokeWidth={1.4}
                              aria-hidden="true"
                            />
                          )}
                          <span className={styles.sheetItemContent}>
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className={styles.sheetItemLabel}>
                                {workspace.label}
                              </span>
                              {workspace.executionBadge &&
                                renderExecutionBadge(
                                  workspace.executionBadge,
                                  Boolean(workspace.remoteWorker),
                                )}
                            </span>
                            {!workspace.trusted ? (
                              <span
                                className={cn(
                                  styles.sheetItemMeta,
                                  'inline-flex items-center gap-1',
                                )}
                              >
                                <LockIcon
                                  className="size-3"
                                  aria-hidden="true"
                                />
                                {t('sidebar.workspaceUntrusted')}
                              </span>
                            ) : remoteHost ? (
                              <span className={styles.sheetItemMeta}>
                                {new URL(remoteHost).host}
                                {showPathMeta ? ` · ${pathMeta}` : ''}
                              </span>
                            ) : showPathMeta ? (
                              <span className={styles.sheetItemMeta}>
                                {pathMeta}
                              </span>
                            ) : null}
                          </span>
                          {isSelected && (
                            <CheckIcon
                              className={styles.sheetItemCheck}
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      );
                    })}
                  </Fragment>
                ))}
                {showStandaloneRow && (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={selectedId === STANDALONE_OPTION_ID}
                    className={cn(
                      styles.sheetItem,
                      selectedId === STANDALONE_OPTION_ID &&
                        styles.sheetItemSelected,
                    )}
                    onClick={() => {
                      setMenuOpen(false);
                      handleSelectOptionId(STANDALONE_OPTION_ID);
                    }}
                  >
                    <CircleDashedIcon
                      className="size-4 shrink-0 text-muted-foreground"
                      strokeWidth={1.4}
                      aria-hidden="true"
                    />
                    <span className={styles.sheetItemContent}>
                      <span className={styles.sheetItemLabel}>
                        {t('sidebar.noWorkspace')}
                      </span>
                    </span>
                    {selectedId === STANDALONE_OPTION_ID && (
                      <CheckIcon
                        className={styles.sheetItemCheck}
                        aria-hidden="true"
                      />
                    )}
                  </button>
                )}
                {filteredExtraItems.length > 0 && (
                  <>
                    {(filteredGroups.length > 0 || showStandaloneRow) && (
                      <div className={styles.sheetSeparator} />
                    )}
                    {filteredExtraItems.map((entry) =>
                      entry.kind === 'separator' ? (
                        <div
                          key={entry.key}
                          className={styles.sheetSeparator}
                        />
                      ) : (
                        <button
                          key={entry.key}
                          type="button"
                          role="menuitem"
                          disabled={entry.disabled}
                          title={entry.title}
                          className={styles.sheetItem}
                          onClick={() => {
                            if (entry.disabled) return;
                            // Host extra rows commonly launch dialogs (CWD,
                            // managed binding); prevent the deferred sheet
                            // unmount from yanking focus back to the trigger.
                            pointerDismissedRef.current = true;
                            setMenuOpen(false);
                            entry.onSelect();
                          }}
                        >
                          <span className="flex min-w-0 flex-1 items-center gap-2">
                            {entry.label}
                          </span>
                        </button>
                      ),
                    )}
                  </>
                )}
                {!hasVisibleOptions && normalizedQuery && (
                  <div className={styles.sheetEmpty} role="status">
                    {t('common.noResults')}
                  </div>
                )}
                {canCreate && (
                  <>
                    <div className={styles.sheetSeparator} />
                    <div className={styles.sheetGroupLabel}>
                      {t('sidebar.newWorkspace')}
                    </div>
                    {scratchSupported && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busy}
                        data-testid="workspace-sheet-new-scratch"
                        className={styles.sheetItem}
                        onClick={() => {
                          // This row opens another surface; the deferred sheet
                          // unmount must not yank focus back to the trigger.
                          pointerDismissedRef.current = true;
                          setMenuOpen(false);
                          onCreateScratch();
                        }}
                      >
                        <FolderPlusIcon
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className={styles.sheetItemLabel}>
                          {t('sidebar.startFromScratch')}
                        </span>
                      </button>
                    )}
                    {existingFolderSupported && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busy}
                        data-testid="workspace-sheet-new-existing"
                        className={styles.sheetItem}
                        onClick={() => {
                          pointerDismissedRef.current = true;
                          setMenuOpen(false);
                          onOpenExistingFolder();
                        }}
                      >
                        <FolderOpenIcon
                          className="size-4 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className={styles.sheetItemLabel}>
                          {t('sidebar.useExistingFolder')}
                        </span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
            <div className={styles.sheetFooter}>
              <Button
                className="w-full"
                data-web-shell-workspace-sheet-done
                onClick={() => setMenuOpen(false)}
              >
                {t('common.done')}
              </Button>
            </div>
          </DrawerContent>
        </Drawer>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          if (open) {
            pointerDismissedRef.current = false;
            // A reopened menu takes the user's focus back; the pending
            // step would pull it out again behind the open menu.
            focusStopRef.current?.();
          }
          menuOpenRef.current = open;
          setMenuOpen(open);
          if (!open) setNewWorkspaceOpen(false);
          suppressTooltipRef.current = true;
          setTooltipOpen(false);
        }}
      >
        <Tooltip
          open={tooltipOpen}
          onOpenChange={(open) => {
            if (open && (menuOpen || suppressTooltipRef.current)) {
              return;
            }
            setTooltipOpen(open);
          }}
        >
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild disabled={disabled || busy}>
              <button
                ref={triggerRef}
                type="button"
                className={className}
                aria-label={t('sidebar.workspaceSelectLabel')}
                {...triggerTouchDownGuard}
                onPointerEnter={() => {
                  if (!menuOpenRef.current) {
                    suppressTooltipRef.current = false;
                  }
                }}
                onPointerLeave={() => {
                  setTooltipOpen(false);
                }}
                onBlur={() => {
                  if (!menuOpenRef.current) {
                    suppressTooltipRef.current = false;
                    setTooltipOpen(false);
                  }
                }}
              >
                {renderTriggerIcon()}
                <span data-slot="select-value">{triggerLabel}</span>
                {selectedExecutionBadge &&
                  renderExecutionBadge(
                    selectedExecutionBadge,
                    selectedRemoteWorker,
                    'workspace-selector-trigger-badge',
                    true,
                  )}
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top">{triggerTooltip}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          side={contentSide}
          align="start"
          className={
            workspaces.some((workspace) => workspace.executionBadge)
              ? 'w-auto min-w-64 max-w-80'
              : 'min-w-56'
          }
          onPointerDownCapture={() => {
            pointerDismissedRef.current = true;
          }}
          onKeyDownCapture={() => {
            pointerDismissedRef.current = false;
          }}
          onPointerDownOutside={() => {
            pointerDismissedRef.current = true;
          }}
          onCloseAutoFocus={(event) => {
            // Suppress Radix's restore to the trigger after a selection
            // (the composer takes focus) and after a pointer dismissal
            // (the existing behaviour); only escape — or a coarse-pointer
            // keyboard selection — keeps the restore.
            if (pointerDismissedRef.current || selectedRef.current) {
              event.preventDefault();
            }
            pointerDismissedRef.current = false;
            selectedRef.current = false;
          }}
        >
          <DropdownMenuRadioGroup
            value={selectedStandalone ? STANDALONE_OPTION_ID : selected?.id}
            onValueChange={(id) => {
              // Every accepted selection ends with the prompt composer in
              // focus. The selection's setState is batched, so at arm time
              // the selector is still mounted and the shell still
              // connected: the watch is armed BEFORE any remount commits,
              // its first step focuses the composer the remount is about
              // to detach, and the remount's own cleanup (the selector
              // unmounting with its shell) is what stops it. Focus of the
              // replacement composer belongs to the mount site.
              const focusComposerAfterSelect = (): void => {
                // Programmatic focus on a coarse pointer claims the active
                // element without opening the keyboard, and later taps may
                // then raise no keyboard at all (#5958) — the same gate the
                // toolbar controls use. Gate BEFORE arming `selectedRef`:
                // a keyboard selection on a coarse device must keep
                // Radix's restore to the trigger.
                if (isCoarsePointerDevice()) return;
                selectedRef.current = true;
                focusStopRef.current = scheduleComposerFocus(
                  triggerRef.current,
                );
              };
              if (standaloneSelectable && id === STANDALONE_OPTION_ID) {
                onSelectStandalone?.();
                focusComposerAfterSelect();
                return;
              }
              const next = workspaces.find((workspace) => workspace.id === id);
              if (!next?.trusted) return;
              const cwd = next.primary ? undefined : next.cwd;
              if (onSelectHostedWorkspace) {
                onSelectHostedWorkspace(next.hostOrigin ?? pageOrigin, cwd);
              } else {
                onSelectWorkspace(cwd);
              }
              focusComposerAfterSelect();
            }}
          >
            {groups.map((group) => (
              <Fragment key={group.hostOrigin}>
                {groupedByHost && (
                  <DropdownMenuLabel
                    className="flex items-center gap-1.5 text-[11px]"
                    title={group.hostOrigin}
                  >
                    <HostLabel origin={group.hostOrigin} />
                  </DropdownMenuLabel>
                )}
                {group.items.map((workspace) => {
                  const remoteHost =
                    workspace.hostOrigin && workspace.hostOrigin !== pageOrigin
                      ? workspace.hostOrigin
                      : undefined;
                  const isRemote = Boolean(
                    remoteHost || workspace.remoteWorker,
                  );
                  return (
                    <DropdownMenuRadioItem
                      key={workspace.id}
                      value={workspace.id}
                      disabled={!workspace.trusted}
                      data-workspace-execution={
                        workspace.remoteWorker
                          ? 'remote-worker'
                          : workspace.executionBadge
                            ? 'local'
                            : undefined
                      }
                      title={
                        workspace.tooltip ??
                        (remoteHost
                          ? `${remoteHost} — ${workspace.cwd}`
                          : workspace.cwd)
                      }
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
                        {isRemote && (
                          <span
                            className="relative inline-flex size-3.5 shrink-0 items-center justify-center"
                            data-testid="remote-workspace-folder-icon"
                          >
                            <FolderClosedIcon
                              className="size-3.5"
                              strokeWidth={1.4}
                              aria-hidden="true"
                            />
                            <Globe2Icon
                              className="absolute -end-0.5 -bottom-0.5 size-2 rounded-full bg-popover text-[var(--agent-blue-500)]"
                              strokeWidth={2}
                              aria-hidden="true"
                            />
                          </span>
                        )}
                        <span className="min-w-0 truncate">
                          {workspace.label}
                        </span>
                      </span>
                      {workspace.executionBadge &&
                        renderExecutionBadge(
                          workspace.executionBadge,
                          Boolean(workspace.remoteWorker),
                        )}
                      {remoteHost && !workspace.executionBadge && (
                        <span className="max-w-[45%] truncate text-xs text-muted-foreground">
                          {new URL(remoteHost).host}
                        </span>
                      )}
                      {!workspace.trusted && (
                        <span className="flex items-center gap-1 text-xs text-muted-foreground">
                          <LockIcon />
                          {t('sidebar.workspaceUntrusted')}
                        </span>
                      )}
                    </DropdownMenuRadioItem>
                  );
                })}
              </Fragment>
            ))}
            {standaloneSelectable && (
              <DropdownMenuRadioItem value={STANDALONE_OPTION_ID}>
                <span className="min-w-0 flex-1 truncate">
                  {t('sidebar.noWorkspace')}
                </span>
              </DropdownMenuRadioItem>
            )}
          </DropdownMenuRadioGroup>
          {canCreate && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuSub
                open={newWorkspaceOpen}
                onOpenChange={(next) => {
                  // Radix MenuSub fires onOpenChange(false) from its passive
                  // cleanup on both responsive unmount and StrictMode's
                  // synchronous mount check; ignore teardown while preserving
                  // all interactive closes once mounted.
                  if (
                    !next &&
                    (!triggerRef.current?.isConnected ||
                      !subMountSettledRef.current)
                  ) {
                    return;
                  }
                  setNewWorkspaceOpen(next);
                }}
              >
                <DropdownMenuSubTrigger disabled={busy}>
                  <FolderPlusIcon />
                  {t('sidebar.newWorkspace')}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent
                  onFocusOutside={(event) => {
                    // Remounting the open root menu auto-focuses its container;
                    // ignore that focus so the open submenu stays open across
                    // responsive tier switches while still closing on other
                    // items or outside interactions.
                    if (
                      event.target instanceof Element &&
                      event.target.getAttribute('data-slot') ===
                        'dropdown-menu-content'
                    ) {
                      event.preventDefault();
                    }
                  }}
                  onPointerDownCapture={() => {
                    pointerDismissedRef.current = true;
                  }}
                  onKeyDownCapture={() => {
                    pointerDismissedRef.current = false;
                  }}
                >
                  {scratchSupported && (
                    <DropdownMenuItem onSelect={onCreateScratch}>
                      {t('sidebar.startFromScratch')}
                    </DropdownMenuItem>
                  )}
                  {existingFolderSupported && (
                    <DropdownMenuItem onSelect={onOpenExistingFolder}>
                      {t('sidebar.useExistingFolder')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          )}
          {structuredMenuItems
            ? structuredMenuItems.length > 0 && (
                <>
                  <DropdownMenuSeparator />
                  {structuredMenuItems.map((entry) =>
                    entry.kind === 'separator' ? (
                      <DropdownMenuSeparator key={entry.key} />
                    ) : (
                      <DropdownMenuItem
                        key={entry.key}
                        disabled={entry.disabled}
                        title={entry.title}
                        onSelect={entry.onSelect}
                      >
                        {entry.label}
                      </DropdownMenuItem>
                    ),
                  )}
                </>
              )
            : menuItems && (
                <>
                  <DropdownMenuSeparator />
                  {menuItems}
                </>
              )}
        </DropdownMenuContent>
      </DropdownMenu>
    </TooltipProvider>
  );
}
