import { Fragment, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  CircleDashedIcon,
  FolderClosedIcon,
  FolderPlusIcon,
  Globe2Icon,
  LockIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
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
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import { HostLabel } from './workspaces/HostLabel';

export interface WorkspaceSelectorOption {
  id: string;
  cwd: string;
  label: string;
  primary: boolean;
  trusted: boolean;
  /** Daemon host this workspace lives on; defaults to the page origin. */
  hostOrigin?: string;
}

interface WorkspaceSelectorProps {
  workspaces: WorkspaceSelectorOption[];
  selectedWorkspaceCwd?: string;
  disabled?: boolean;
  busy?: boolean;
  alwaysVisible?: boolean;
  menuItems?: ReactNode;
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

/**
 * Composer focus target inside the owning pane: CodeMirror's
 * contenteditable on desktop, the textarea itself on the mobile composer.
 */
function findComposerFocusTarget(scope: ParentNode): HTMLElement | null {
  const editor = scope.querySelector<HTMLElement>(
    '[data-web-shell-composer-editor]',
  );
  return editor?.querySelector<HTMLElement>('.cm-content') ?? editor;
}

/**
 * Moves focus into the prompt composer after a workspace is picked. While
 * the menu closes, its trapped focus scope keeps claiming focus, and a
 * selection from an active session switches sessions, in which case the
 * owning pane remounts (SplitView keys panes by session and workspace)
 * and nodes captured before the dispatch go stale. Re-query the composer's
 * editor from the captured pane — falling back to the document once it is
 * gone — and retry until the focus lands; `onCloseAutoFocus` suppresses
 * Radix's restore to the trigger, so the composer keeps it once it does.
 */
function scheduleComposerFocus(pane: Element | null): void {
  let attemptsLeft = 3;
  const attempt = (): void => {
    try {
      if (pane && !pane.isConnected) pane = null;
      const target = findComposerFocusTarget(pane ?? document);
      if (target) {
        target.focus({ preventScroll: true });
        if (
          document.activeElement === target ||
          target.contains(document.activeElement)
        ) {
          return;
        }
      }
    } catch {
      // focus() can throw in exotic hosts; keep retrying.
    }
    if (attemptsLeft > 0) {
      attemptsLeft -= 1;
      window.setTimeout(attempt, 150);
    }
  };
  attempt();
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
  const setMenuOpen = (value: boolean) => {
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
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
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
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const suppressTooltipRef = useRef(false);
  const pointerDismissedRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // A radio selection was dispatched for the in-flight close; the composer
  // takes focus, so Radix must not restore it to the trigger.
  const selectedRef = useRef(false);
  const selected = workspaces.find((workspace) =>
    selectedWorkspaceCwd
      ? workspace.cwd === selectedWorkspaceCwd
      : workspace.primary,
  );
  const canCreate = scratchSupported || existingFolderSupported;
  const standaloneSelectable = Boolean(
    standaloneSupported && onSelectStandalone,
  );
  if (
    !alwaysVisible &&
    !menuItems &&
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

  return (
    <TooltipProvider delayDuration={300}>
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(open) => {
          if (open) pointerDismissedRef.current = false;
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
                {selectedStandalone ? (
                  <CircleDashedIcon size={16} strokeWidth={1.2} />
                ) : (
                  <FolderClosedIcon size={16} strokeWidth={1.2} />
                )}
                <span data-slot="select-value">{triggerLabel}</span>
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top">{triggerLabel}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          side={contentSide}
          align="start"
          className="min-w-56"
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
            // After a selection the composer takes focus; escape and
            // outside clicks keep Radix's restore to the trigger.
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
              // focus; the trigger's pane is captured before dispatch so it
              // still identifies the right composer if the selection
              // remounts it.
              const focusComposerAfterSelect = (): void => {
                selectedRef.current = true;
                scheduleComposerFocus(
                  triggerRef.current?.closest('[data-pane-session-id]') ?? null,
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
                  return (
                    <DropdownMenuRadioItem
                      key={workspace.id}
                      value={workspace.id}
                      disabled={!workspace.trusted}
                      title={
                        remoteHost
                          ? `${remoteHost} — ${workspace.cwd}`
                          : workspace.cwd
                      }
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
                        {remoteHost && (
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
                        {workspace.label}
                      </span>
                      {remoteHost && (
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
          {menuItems && (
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
