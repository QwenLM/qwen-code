/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CloudUploadIcon,
  FolderInputIcon,
  CopyIcon,
  EllipsisVerticalIcon,
  ExternalLinkIcon,
  FolderClosedIcon,
  FolderGit2Icon,
  FolderOpenIcon,
  GitBranchIcon,
  GitForkIcon,
  GitPullRequestIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SquarePenIcon,
  TerminalIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { workspaceLabel } from '../../utils/workspace';
import { Button } from '../ui/button';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer';
import type {
  WorkspaceMenuActions,
  WorkspaceMenuSummary,
} from './WorkspaceMenu';
import { visibleManagementEntries } from './workspace-menu-management';
import {
  formatOverviewValue,
  type WorkspaceOverviewSnapshot,
} from './workspaceOverviewModel';

const SHEET_Z_CLASS =
  'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+2)] data-[state=closed]:z-[calc(var(--web-shell-dialog-backdrop-z-index,50)-1)] data-[state=closed]:pointer-events-none';

const ITEM_BUTTON_CLASS =
  'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0';

const DESTRUCTIVE_BUTTON_CLASS =
  'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-start text-sm text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0';

export interface WorkspaceMenuSheetProps {
  workspace: DaemonWorkspaceCapability;
  actions: WorkspaceMenuActions;
  overview?: WorkspaceOverviewSnapshot;
  summary?: WorkspaceMenuSummary;
  disabled?: boolean;
  triggerClassName?: string;
  contentStyle?: CSSProperties;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: ComponentProps<typeof DrawerContent>['onCloseAutoFocus'];
}

export function WorkspaceMenuSheet({
  workspace,
  actions,
  overview,
  summary,
  disabled = false,
  triggerClassName,
  contentStyle,
  onOpenChange,
  onCloseAutoFocus,
}: WorkspaceMenuSheetProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const actionInvokedRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(
    () => () => {
      if (openRef.current) onOpenChangeRef.current?.(false);
    },
    [],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) actionInvokedRef.current = false;
    openRef.current = nextOpen;
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  const runAction = (action: () => void, opensDialog = false) => {
    // Only dialog-opening actions hand focus to a follow-up surface; other
    // actions (copy path, move, reload) must return focus to the trigger.
    actionInvokedRef.current = opensDialog;
    handleOpenChange(false);
    action();
  };

  const sections: ReactNode[][] = [];

  if (actions.trust) {
    const trust = actions.trust;
    sections.push([
      <button
        key="trust"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        disabled={actions.trustPending}
        onClick={() => runAction(trust)}
      >
        <ShieldCheckIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {actions.trustPending
            ? t('sidebar.trustingWorkspace')
            : t('sidebar.trustWorkspace')}
        </span>
      </button>,
    ]);
  }

  const primary: ReactNode[] = [];
  if (actions.newSession) {
    const newSession = actions.newSession;
    primary.push(
      <button
        key="new"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(newSession)}
      >
        <SquarePenIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t('sidebar.newTask')}</span>
      </button>,
    );
  }
  if (actions.newWorktreeSession) {
    const newWorktreeSession = actions.newWorktreeSession;
    primary.push(
      <button
        key="worktree"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(newWorktreeSession)}
      >
        <GitForkIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.newWorktreeTask')}
        </span>
      </button>,
    );
  }
  if (actions.rename) {
    const rename = actions.rename;
    primary.push(
      <button
        key="rename"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(rename, true)}
      >
        <PencilIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.renameWorkspace')}
        </span>
      </button>,
    );
  }
  if (actions.copyPath) {
    const copyPath = actions.copyPath;
    primary.push(
      <button
        key="copy"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(copyPath)}
      >
        <CopyIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.copyWorkspacePath')}
        </span>
      </button>,
    );
  }
  if (actions.openFolder) {
    const openFolder = actions.openFolder;
    primary.push(
      <button
        key="open-folder"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(openFolder)}
      >
        <FolderOpenIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.openWorkspaceFolder')}
        </span>
      </button>,
    );
  }
  if (actions.openTerminal) {
    const openTerminal = actions.openTerminal;
    primary.push(
      <button
        key="open-terminal"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(openTerminal)}
      >
        <TerminalIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.openWorkspaceTerminal')}
        </span>
      </button>,
    );
  }
  if (actions.importSessions) {
    const importSessions = actions.importSessions;
    primary.push(
      <button
        key="import-sessions"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(importSessions, true)}
      >
        <FolderInputIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t('portable.import')}</span>
      </button>,
    );
  }
  if (actions.openInManaged) {
    const openInManaged = actions.openInManaged;
    const managedState = actions.openInManagedState ?? 'import';
    primary.push(
      <button
        key="open-in-managed"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        disabled={managedState === 'importing'}
        data-testid="workspace-menu-managed-import"
        data-managed-import-state={managedState}
        onClick={() => runAction(openInManaged)}
      >
        {managedState === 'open' ? (
          <ExternalLinkIcon aria-hidden="true" />
        ) : (
          <CloudUploadIcon aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1 truncate">
          {managedState === 'open'
            ? t('managedImport.menu.open')
            : managedState === 'importing'
              ? t('managedImport.menu.importing')
              : t('managedImport.menu.import')}
        </span>
      </button>,
    );
  }
  if (actions.openPullRequests) {
    const openPullRequests = actions.openPullRequests;
    primary.push(
      <button
        key="pull-requests"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        data-web-shell-workspace-menu-prs
        onClick={() => runAction(openPullRequests)}
      >
        <GitPullRequestIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t('githubPrs.title')}</span>
      </button>,
    );
  }
  if (actions.openWorktrees) {
    const openWorktrees = actions.openWorktrees;
    primary.push(
      <button
        key="worktrees"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        data-web-shell-workspace-menu-worktrees
        onClick={() => runAction(openWorktrees)}
      >
        <FolderGit2Icon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('branchPicker.action.worktrees')}
        </span>
      </button>,
    );
  }
  if (actions.createGroup) {
    const createGroup = actions.createGroup;
    primary.push(
      <button
        key="create-group"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(createGroup, true)}
      >
        <PlusIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.groupCreate')}
        </span>
      </button>,
    );
  }
  if (actions.moveUp) {
    const moveUp = actions.moveUp;
    primary.push(
      <button
        key="move-up"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(moveUp)}
      >
        <ArrowUpIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.moveWorkspaceUp')}
        </span>
      </button>,
    );
  }
  if (actions.moveDown) {
    const moveDown = actions.moveDown;
    primary.push(
      <button
        key="move-down"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(moveDown)}
      >
        <ArrowDownIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.moveWorkspaceDown')}
        </span>
      </button>,
    );
  }
  if (primary.length > 0) sections.push(primary);

  const openManagement = actions.openManagement;
  const managementEntries = visibleManagementEntries({
    openManagement,
    managementTargets: actions.managementTargets,
  });
  if (openManagement && managementEntries.length > 0) {
    sections.push([
      <div
        key="manage-label"
        className="px-3 pt-1 pb-0.5 text-xs font-medium text-muted-foreground"
      >
        {t('sidebar.manageWorkspace')}
      </div>,
      ...managementEntries.map(({ target, Icon }) => {
        const count =
          target === 'settings'
            ? undefined
            : formatOverviewValue(overview, target);
        return (
          <button
            key={target}
            type="button"
            role="menuitem"
            className={ITEM_BUTTON_CLASS}
            onClick={() => runAction(() => openManagement(target), true)}
          >
            <Icon aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              {t(
                `sidebar.overview.${target === 'settings' ? 'settings' : target}`,
              )}
            </span>
            {count !== undefined && (
              <span className="ms-auto ps-3 text-xs tabular-nums text-muted-foreground">
                {count}
              </span>
            )}
          </button>
        );
      }),
    ]);
  }

  if (actions.reload) {
    const reload = actions.reload;
    sections.push([
      <button
        key="reload"
        type="button"
        role="menuitem"
        className={ITEM_BUTTON_CLASS}
        onClick={() => runAction(reload)}
      >
        <RefreshCwIcon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.reloadWorkspace')}
        </span>
      </button>,
    ]);
  }

  if (actions.remove) {
    const remove = actions.remove;
    sections.push([
      <button
        key="remove"
        type="button"
        role="menuitem"
        className={DESTRUCTIVE_BUTTON_CLASS}
        aria-label={`${t('sidebar.removeWorkspace')}: ${workspace.cwd}`}
        onClick={() => runAction(remove, true)}
      >
        <Trash2Icon aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">
          {t('sidebar.removeWorkspace')}
        </span>
      </button>,
    ]);
  } else if (actions.removeDisabledReason) {
    sections.push([
      <button
        key="remove"
        type="button"
        role="menuitem"
        className={`${DESTRUCTIVE_BUTTON_CLASS} items-start`}
        disabled
        title={actions.removeDisabledReason}
        aria-label={`${t('sidebar.removeWorkspace')}: ${workspace.cwd} (${actions.removeDisabledReason})`}
      >
        <Trash2Icon aria-hidden="true" className="mt-0.5" />
        <span className="flex min-w-0 flex-1 flex-col text-start">
          <span>{t('sidebar.removeWorkspace')}</span>
          <span className="text-[11px] font-normal text-muted-foreground">
            {actions.removeDisabledReason}
          </span>
        </span>
      </button>,
    ]);
  }

  return (
    <>
      <button
        ref={triggerRef}
        className={triggerClassName}
        type="button"
        aria-label={t('sidebar.workspaceActions')}
        title={t('sidebar.workspaceActions')}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => handleOpenChange(true)}
      >
        <EllipsisVerticalIcon size={16} strokeWidth={1.2} />
      </button>
      <Drawer
        open={open}
        onOpenChange={handleOpenChange}
        shouldScaleBackground={false}
      >
        <DrawerContent
          ref={contentRef}
          tabIndex={-1}
          aria-describedby={undefined}
          data-web-shell-session-action-sheet=""
          data-web-shell-workspace-menu-sheet=""
          overlayProps={{ className: SHEET_Z_CLASS }}
          style={{
            ...contentStyle,
            // Keep the caller's elevated z only while open; on close let
            // SHEET_Z_CLASS drop the exiting sheet behind handed-off dialogs.
            zIndex: open ? contentStyle?.zIndex : undefined,
            touchAction: 'pan-y',
          }}
          className={`${SHEET_Z_CLASS} max-h-[85dvh] pb-[max(1rem,env(safe-area-inset-bottom))] outline-none sm:mx-auto sm:max-w-md sm:rounded-t-2xl`}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            contentRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented || actionInvokedRef.current) {
              event.preventDefault();
              return;
            }
            event.preventDefault();
            const trigger = triggerRef.current;
            if (!trigger?.isConnected) return;
            // The trigger sits inside WorkspaceDetailsTooltip's focus-open
            // anchor; mark programmatic sheet focus restoration so the details
            // popover does not reopen 300 ms after dismissing the sheet.
            trigger.dataset.webShellSuppressTooltipFocus = '1';
            try {
              trigger.focus({ preventScroll: true });
            } finally {
              delete trigger.dataset.webShellSuppressTooltipFocus;
            }
          }}
        >
          <div className="flex items-start gap-2 px-3 pt-1 pb-2">
            <DrawerTitle className="min-w-0 flex-1 self-center truncate text-base font-medium leading-snug">
              {workspaceLabel(workspace)}
            </DrawerTitle>
            <Button
              type="button"
              variant="ghost"
              className="size-11 shrink-0"
              aria-label={t('common.close')}
              onClick={() => handleOpenChange(false)}
            >
              <XIcon />
            </Button>
          </div>
          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2 touch-pan-y"
            data-vaul-no-drag=""
            data-web-shell-workspace-menu-sheet-scroll=""
          >
            <div className="flex flex-col gap-2">
              {summary && (
                <div
                  className="flex flex-col gap-1 rounded-lg border border-border/60 bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground"
                  data-web-shell-workspace-menu-summary=""
                >
                  <div className="flex items-center gap-1.5">
                    <FolderClosedIcon
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 truncate" title={summary.path}>
                      {summary.path}
                    </span>
                  </div>
                  {summary.branch && (
                    <div className="flex items-center gap-1.5">
                      <GitBranchIcon
                        className="size-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 truncate" title={summary.branch}>
                        {summary.branch}
                      </span>
                    </div>
                  )}
                  {summary.gitSummary && (
                    <div
                      className="truncate ps-5 text-xs text-muted-foreground"
                      title={summary.gitSummary}
                      data-web-shell-workspace-menu-git-summary=""
                    >
                      {summary.gitSummary}
                    </div>
                  )}
                </div>
              )}
              <div className="flex flex-col gap-1" role="menu">
                {sections.map((section, index) => (
                  <div
                    key={index}
                    className={
                      index > 0
                        ? 'flex flex-col gap-0.5 border-t border-border/60 pt-1.5'
                        : 'flex flex-col gap-0.5'
                    }
                    role="group"
                  >
                    {section}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}
