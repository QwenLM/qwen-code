import {
  ActivityIcon,
  AlertCircleIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  ClockIcon,
  DownloadIcon,
  FileCodeIcon,
  FileTextIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  InfoIcon,
  LinkIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  WebhookIcon,
  XCircleIcon,
} from 'lucide-react';
import {
  forwardRef,
  useCallback,
  useContext,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type MutableRefObject,
} from 'react';
import {
  SidebarActionMenuContent,
  SidebarActionMenuItems,
  type SidebarActionMenuGroupObject,
} from '../../sidebar-core/SidebarActionMenu';
import {
  SidebarActionSheet,
  type SidebarSheetAction,
} from '../../sidebar-core/SidebarActionSheet';
import {
  buildManagedSessionDeepLink,
  copyManagedSessionLink,
} from './managed-session-details';
import {
  ManagedSheetContext,
  ManagedGatewayContext,
} from './ManagedStandaloneSidebar';
import { StandaloneContext } from '../../config/standalone';
import { useWebShellNavigation } from '../../navigation';
import { useWebShellPortalRoot } from '../../portalRoot';
import { hasManagedAppMarker } from '../../utils/managed-app-marker';
import { useManagedGitMenu } from './use-managed-git-menu';
import { useI18n } from '../../i18n';
import { SessionMenuTrigger } from '../../sidebar-core/SessionActions';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { SessionDetailsContent } from '../sidebar/SessionDetailsTooltip';
import { Button } from '../ui/button';
import { DropdownMenu, DropdownMenuTrigger } from '../ui/dropdown-menu';
import {
  focusFirstShadowMenuItem,
  handleShadowMenuKeyDown,
} from '../ui/shadow-menu';
import { DialogShell } from '../dialogs/DialogShell';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import {
  canRetryManagedLifecycleOperation,
  type ManagedAgentSessionSummary,
  type ManagedLifecycleAction,
} from './managed-agent-provider';
import {
  lifecycleBannerTitle,
  lifecycleCodeText,
} from './ManagedSessionLifecycleStatus';
import {
  buildManagedSessionDetailsModel,
  formatManagedSessionFolder,
  formatManagedSessionStatusLabel,
} from './managed-session-details';
import type { ManagedLifecycleState } from './use-managed-session-lifecycle';

function ManagedLifecycleIcon({ action }: { action: ManagedLifecycleAction }) {
  switch (action) {
    case 'close':
      return <XCircleIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'archive':
    case 'close_archive':
      return <ArchiveIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'unarchive':
      return (
        <ArchiveRestoreIcon className="size-4 shrink-0" aria-hidden="true" />
      );
    case 'delete':
      return <Trash2Icon className="size-4 shrink-0" aria-hidden="true" />;
  }
}

function ManagedLifecycleMenuStatus({
  state,
}: {
  state: ManagedLifecycleState;
}) {
  const { t } = useI18n();
  const isFailed = state.status === 'failed';
  const title = lifecycleBannerTitle(state, t);
  const details: string[] = [];
  if (
    state.status === 'recovery_blocked' &&
    (state.kind === 'close' || state.kind === 'delete')
  ) {
    details.push(t('managed.lifecycle.recovery_blocked'));
  }
  if (
    state.action === 'close_archive' &&
    state.kind === 'archive' &&
    ['failed', 'unconfirmed'].includes(state.status)
  ) {
    details.push(t('managed.lifecycle.archiveIncomplete'));
  }
  if (state.code) {
    details.push(lifecycleCodeText(state.code, t));
  }
  return (
    <div
      role={isFailed ? 'alert' : 'status'}
      data-managed-lifecycle-menu-status={state.status}
      className={`mx-0.5 flex items-start gap-2 rounded-md px-2 py-1.5 text-xs leading-snug text-foreground ${
        isFailed ? 'bg-destructive/10' : 'bg-muted/60'
      }`}
    >
      {isFailed ? (
        <AlertCircleIcon
          className="mt-0.5 size-3.5 shrink-0 text-destructive"
          aria-hidden="true"
        />
      ) : (
        <ClockIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 whitespace-normal break-words">
        <span className="block font-medium">{title}</span>
        {details.length > 0 && (
          <span className="mt-0.5 block">{details.join(' ')}</span>
        )}
      </span>
    </div>
  );
}

const ManagedActionsTrigger = forwardRef<
  HTMLButtonElement,
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
    sidebar: boolean;
    triggerClassName?: string;
  }
>(function ManagedActionsTrigger({ sidebar, triggerClassName, ...props }, ref) {
  if (sidebar) {
    return <SessionMenuTrigger ref={ref} {...props} />;
  }
  if (triggerClassName) {
    return (
      <button
        ref={ref}
        type="button"
        {...props}
        className={triggerClassName}
        data-managed-header-actions-trigger=""
      >
        <MoreHorizontalIcon aria-hidden="true" />
      </button>
    );
  }
  return (
    <Button ref={ref} type="button" size="icon-sm" variant="ghost" {...props}>
      <MoreHorizontalIcon aria-hidden="true" />
    </Button>
  );
});

export function managedSessionActions(
  session: ManagedAgentSessionSummary,
): ManagedLifecycleAction[] {
  const caps = session.capabilities;
  switch (session.lifecycleStatus) {
    case 'active':
      return [
        ...(caps.sessionClose ? ['close' as const] : []),
        ...(caps.sessionClose ? ['close_archive' as const] : []),
        ...(caps.sessionDelete ? ['delete' as const] : []),
      ];
    case 'closed':
      return [
        ...(caps.sessionArchive ? ['archive' as const] : []),
        ...(caps.sessionDelete ? ['delete' as const] : []),
      ];
    case 'archived':
      return [
        ...(caps.sessionUnarchive ? ['unarchive' as const] : []),
        ...(caps.sessionDelete ? ['delete' as const] : []),
      ];
    default:
      return [];
  }
}

export function ManagedSessionActions({
  session,
  sidebar = false,
  preferActionSheet = false,
  triggerClassName,
  triggerRef: externalTriggerRef,
  lifecycle,
  exporting,
  state,
  workspaceLabels,
  completedUnread = false,
  onAction,
  onExport,
  onConfirm,
  onRename,
  onDiagnostics,
  diagnosticsLabel,
  onBtw,
  onRecap,
  recapLabel,
  onHooks,
  onGit,
  onBindPr,
  onRefreshPrs,
  onRefreshPrsAsync,
  onDetails,
  onSurfaceDecisions,
  surfaceDecisionsLabel,
}: {
  session: ManagedAgentSessionSummary;
  sidebar?: boolean;
  preferActionSheet?: boolean;
  triggerClassName?: string;
  triggerRef?: MutableRefObject<HTMLButtonElement | null>;
  lifecycle: boolean;
  exporting?: boolean;
  state?: ManagedLifecycleState;
  workspaceLabels?: ReadonlyMap<string, string>;
  completedUnread?: boolean;
  onAction: (
    session: ManagedAgentSessionSummary,
    action: ManagedLifecycleAction,
  ) => void;
  onExport?: (sessionId: string, format: 'html' | 'md') => void;
  onConfirm: (sessionId: string) => void;
  onRename?: () => void;
  onDiagnostics?: (trigger: HTMLButtonElement | null) => void;
  diagnosticsLabel?: string;
  onBtw?: () => void;
  onRecap?: () => void;
  recapLabel?: string;
  onHooks?: () => void;
  onGit?: (trigger: HTMLButtonElement | null) => void;
  onBindPr?: (trigger: HTMLButtonElement | null) => void;
  onRefreshPrs?: () => Promise<void> | void;
  onRefreshPrsAsync?: () => Promise<void>;
  onDetails?: (trigger: HTMLButtonElement | null) => void;
  onSurfaceDecisions?: (trigger: HTMLButtonElement | null) => void;
  surfaceDecisionsLabel?: string;
}) {
  const internalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const assignTriggerRef = useCallback(
    (node: HTMLButtonElement | null) => {
      internalTriggerRef.current = node;
      if (externalTriggerRef) externalTriggerRef.current = node;
    },
    [externalTriggerRef],
  );
  const menuHandoff = useManagedGitMenu();
  const { t } = useI18n();
  const actions = lifecycle ? managedSessionActions(session) : [];
  const sheet = useContext(ManagedSheetContext) || preferActionSheet;
  const gateway = useContext(ManagedGatewayContext);
  const standalone = useContext(StandaloneContext);
  const basePath = useWebShellNavigation()?.basePath;
  const toastScope = useWebShellPortalRoot();
  const copySessionLink =
    sidebar &&
    typeof window !== 'undefined' &&
    (gateway ||
      (standalone && basePath !== undefined && hasManagedAppMarker())) &&
    buildManagedSessionDeepLink(session.sessionId, undefined, basePath)
      ? () => {
          void copyManagedSessionLink(
            session.sessionId,
            t,
            toastScope,
            basePath,
          );
        }
      : undefined;
  const hasSessionItems = Boolean(
    actions.length ||
      onExport ||
      state ||
      onRename ||
      onDiagnostics ||
      onBtw ||
      onRecap ||
      onHooks ||
      onGit ||
      onBindPr ||
      onRefreshPrs ||
      onDetails ||
      copySessionLink,
  );
  if (!hasSessionItems && !onSurfaceDecisions) return null;
  const disabled = Boolean(state?.canConfirm || state?.busy);
  const confirm =
    state?.canConfirm &&
    !state.busy &&
    (state.status !== 'failed' ||
      canRetryManagedLifecycleOperation(session, state))
      ? t(
          state.status === 'failed'
            ? 'managed.lifecycle.retry'
            : 'managed.lifecycle.confirm',
        )
      : undefined;
  const runWithHandoff = (run: () => void, opensDialog: boolean) => () => {
    if (!sheet && opensDialog) menuHandoff.beginHandoff();
    run();
  };

  const shareItems: SidebarSheetAction[] = [];
  if (copySessionLink) {
    shareItems.push({
      id: 'copyLink',
      icon: <LinkIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: t('sidebar.copySessionLink'),
      onSelect: () => copySessionLink(),
    });
  }

  const sessionItems: SidebarSheetAction[] = [];
  if (onRename) {
    sessionItems.push({
      id: 'rename',
      icon: <PencilIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: t('sidebar.rename'),
      disabled,
      opensDialog: true,
      onSelect: runWithHandoff(onRename, true),
    });
  }
  if (onDiagnostics && diagnosticsLabel) {
    sessionItems.push({
      id: 'diagnostics',
      icon: <ActivityIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: diagnosticsLabel,
      opensDialog: true,
      onSelect: runWithHandoff(
        () => onDiagnostics(internalTriggerRef.current),
        true,
      ),
    });
  }
  if (onBtw) {
    sessionItems.push({
      id: 'btw',
      icon: (
        <MessageSquareIcon className="size-4 shrink-0" aria-hidden="true" />
      ),
      label: 'BTW',
      onSelect: onBtw,
    });
  }
  if (onRecap && recapLabel) {
    sessionItems.push({
      id: 'recap',
      icon: <FileTextIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: recapLabel,
      onSelect: onRecap,
    });
  }

  const workspaceItems: SidebarSheetAction[] = [];
  if (onHooks) {
    workspaceItems.push({
      id: 'hooks',
      icon: <WebhookIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: t('workspaceHooks.title'),
      opensDialog: true,
      onSelect: runWithHandoff(onHooks, true),
    });
  }
  if (onGit) {
    workspaceItems.push({
      id: 'git',
      icon: <GitBranchIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: t('branchPicker.label'),
      opensDialog: true,
      onSelect: runWithHandoff(() => onGit(internalTriggerRef.current), true),
    });
  }
  if (onBindPr) {
    workspaceItems.push({
      id: 'bind-pr',
      icon: (
        <GitPullRequestIcon className="size-4 shrink-0" aria-hidden="true" />
      ),
      label: t('sessionsOverview.bindPr'),
      opensDialog: true,
      onSelect: runWithHandoff(
        () => onBindPr(internalTriggerRef.current),
        true,
      ),
    });
  }
  if (onRefreshPrs) {
    workspaceItems.push({
      id: 'refresh-prs',
      icon: <RotateCwIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: t('githubPrs.refresh'),
      onSelect: () => {
        void onRefreshPrs();
      },
    });
  }

  const detailsItems: SidebarSheetAction[] = [];
  if (onDetails) {
    detailsItems.push({
      id: 'details',
      icon: <InfoIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: t('sidebar.sessionDetails'),
      opensDialog: true,
      onSelect: runWithHandoff(
        () => onDetails(internalTriggerRef.current),
        true,
      ),
    });
  }

  const exportItems: SidebarSheetAction[] = [];
  if (onExport) {
    exportItems.push({
      id: 'export',
      icon: <DownloadIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: t('sidebar.export'),
      disabled: exporting,
      disabledTitle: exporting ? t('managed.exporting') : undefined,
      subActionGroups: [
        [
          {
            id: 'html',
            icon: (
              <FileCodeIcon className="size-4 shrink-0" aria-hidden="true" />
            ),
            label: t('managed.exportHtml'),
            description: t('managed.exportHtmlDescription'),
            disabled: exporting,
            disabledTitle: exporting ? t('managed.exporting') : undefined,
            onSelect: () => onExport(session.sessionId, 'html'),
          },
          {
            id: 'md',
            icon: (
              <FileTextIcon className="size-4 shrink-0" aria-hidden="true" />
            ),
            label: t('managed.exportMarkdown'),
            description: t('managed.exportMarkdownDescription'),
            disabled: exporting,
            disabledTitle: exporting ? t('managed.exporting') : undefined,
            onSelect: () => onExport(session.sessionId, 'md'),
          },
        ],
      ],
      onSelect: () => undefined,
    });
  }

  const lifecycleItems: SidebarSheetAction[] = [];
  if (confirm) {
    lifecycleItems.push({
      id: 'confirm',
      icon: <RotateCwIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: confirm,
      onSelect: () => onConfirm(session.sessionId),
    });
  }
  for (const action of actions) {
    const opensDialog = ['close', 'close_archive', 'delete'].includes(action);
    lifecycleItems.push({
      id: action,
      icon: <ManagedLifecycleIcon action={action} />,
      label: t(`managed.lifecycle.${action}`),
      disabled,
      destructive: action === 'delete',
      opensDialog,
      onSelect: runWithHandoff(() => onAction(session, action), opensDialog),
    });
  }

  const capabilityItems: SidebarSheetAction[] = [];
  if (onSurfaceDecisions && surfaceDecisionsLabel) {
    capabilityItems.push({
      id: 'surface-decisions',
      icon: <ShieldCheckIcon className="size-4 shrink-0" aria-hidden="true" />,
      label: surfaceDecisionsLabel,
      opensDialog: true,
      dataAttributes: { 'data-managed-surface-decisions-trigger': '' },
      onSelect: runWithHandoff(
        () => onSurfaceDecisions(internalTriggerRef.current),
        true,
      ),
    });
  }

  const lifecycleStatusHeader = state ? (
    <ManagedLifecycleMenuStatus state={state} />
  ) : undefined;

  const menuGroups: SidebarActionMenuGroupObject[] = [
    { key: 'share', items: shareItems },
    { key: 'session', items: sessionItems },
    { key: 'workspace', items: workspaceItems },
    { key: 'details', items: detailsItems },
    { key: 'export', items: exportItems },
    { key: 'lifecycle', header: lifecycleStatusHeader, items: lifecycleItems },
    { key: 'capabilities', items: capabilityItems },
  ];

  const sheetStatus =
    exporting || lifecycleStatusHeader ? (
      <>
        {exporting && (
          <p
            className="px-1 text-xs text-muted-foreground"
            data-managed-exporting-status=""
          >
            {t('managed.exporting')}
          </p>
        )}
        {lifecycleStatusHeader}
      </>
    ) : undefined;

  if (sheet) {
    // The sheet already embeds the session details panel, so the desktop
    // details row would be a duplicate entry there.
    const sheetGroups = menuGroups
      .filter((group) => group.key !== 'details')
      .map((group) => group.items)
      .filter((group) => group.length > 0);
    const statusLabel = formatManagedSessionStatusLabel(session, t);
    const resolvedFolder = formatManagedSessionFolder(
      session,
      session.workspace?.workspaceId
        ? workspaceLabels?.get(session.workspace.workspaceId)
        : undefined,
      t,
    );
    return (
      <ManagedTouchActions
        key={session.sessionId}
        triggerRef={assignTriggerRef}
        sidebar={sidebar}
        triggerClassName={triggerClassName}
        session={session}
        folder={resolvedFolder}
        statusLabel={statusLabel}
        completedUnread={completedUnread}
        onRefreshPrs={onRefreshPrsAsync ?? onRefreshPrs}
        items={sheetGroups.flat()}
        actionGroups={sheetGroups}
      >
        {sheetStatus}
      </ManagedTouchActions>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild ref={assignTriggerRef}>
        <ManagedActionsTrigger
          sidebar={sidebar}
          triggerClassName={triggerClassName}
          aria-label={`${t('managed.sessionActions')}: ${session.title}`}
          title={t('sidebar.moreActions')}
        />
      </DropdownMenuTrigger>
      <SidebarActionMenuContent
        {...menuHandoff.menuProps}
        // Keep the menu under the dialog layer it can open from a row.
        style={{
          zIndex: 'calc(var(--web-shell-dialog-backdrop-z-index, 50) - 1)',
        }}
      >
        <SidebarActionMenuItems
          actionGroups={menuGroups}
          disabledReasonFallback={t('sidebar.actionBusy')}
          subContentStyle={{
            zIndex: 'calc(var(--web-shell-dialog-backdrop-z-index, 50) - 1)',
          }}
          subContentProps={{
            onFocus: focusFirstShadowMenuItem,
            onKeyDownCapture: handleShadowMenuKeyDown,
          }}
        />
      </SidebarActionMenuContent>
    </DropdownMenu>
  );
}

function ManagedTouchActions({
  triggerRef,
  sidebar,
  triggerClassName,
  session,
  folder,
  statusLabel,
  completedUnread,
  onRefreshPrs,
  items,
  actionGroups,
  children,
}: {
  triggerRef: React.Ref<HTMLButtonElement>;
  sidebar: boolean;
  triggerClassName?: string;
  session: ManagedAgentSessionSummary;
  folder?: string;
  statusLabel?: string;
  completedUnread: boolean;
  onRefreshPrs?: () => Promise<void> | void;
  items: SidebarSheetAction[];
  actionGroups: readonly (readonly SidebarSheetAction[])[];
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const label = session.title || session.sessionId;
  const open = Boolean(trigger);
  const detailsModel = buildManagedSessionDetailsModel({
    session,
    label,
    folder,
    completedUnread,
    statusLabel,
    onRefreshPrs,
  });
  return (
    <>
      {sidebar ? (
        <SessionMenuTrigger
          ref={triggerRef}
          aria-label={`${t('managed.sessionActions')}: ${session.title}`}
          title={t('sidebar.moreActions')}
          aria-haspopup="dialog"
          onClick={(event) => setTrigger(event.currentTarget)}
        />
      ) : triggerClassName ? (
        <button
          ref={triggerRef}
          type="button"
          className={triggerClassName}
          data-managed-header-actions-trigger
          aria-label={`${t('managed.sessionActions')}: ${session.title}`}
          title={t('sidebar.moreActions')}
          aria-haspopup="dialog"
          onClick={(event) => setTrigger(event.currentTarget)}
        >
          <MoreHorizontalIcon aria-hidden="true" />
        </button>
      ) : (
        <Button
          ref={triggerRef}
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={`${t('managed.sessionActions')}: ${session.title}`}
          title={t('sidebar.moreActions')}
          aria-haspopup="dialog"
          onClick={(event) => setTrigger(event.currentTarget)}
        >
          <MoreHorizontalIcon aria-hidden="true" />
        </Button>
      )}
      <SidebarActionSheet
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setTrigger(null);
        }}
        targetId={session.sessionId}
        label={label}
        actions={items}
        actionGroups={actionGroups}
        returnFocusEl={trigger}
        details={
          sidebar ? (
            <PrConsoleOpenerContext.Provider value={undefined}>
              <SessionDetailsContent
                session={detailsModel.session}
                label={detailsModel.label}
                time={detailsModel.time}
                completedUnread={detailsModel.completedUnread}
                statusLabel={detailsModel.statusLabel}
                childSessionCount={detailsModel.childSessionCount}
                disablePrActions
                onRefreshPr={detailsModel.onRefreshPr}
                details={
                  session.worktree ? (
                    <ManagedWorktreeStatus worktree={session.worktree} />
                  ) : undefined
                }
                variant="sheet"
                resetSignal={open}
                onActionTriggered={() => setTrigger(null)}
              />
              {children}
            </PrConsoleOpenerContext.Provider>
          ) : (
            children
          )
        }
      />
    </>
  );
}

export function ManagedLifecycleConfirmation({
  session,
  action,
  onConfirm,
  onClose,
}: {
  session: ManagedAgentSessionSummary;
  action: ManagedLifecycleAction;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <DialogShell
      title={t(`managed.lifecycle.${action}`)}
      size="sm"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <p className="break-words font-medium">{session.title}</p>
        <p>
          {t(
            action === 'delete'
              ? 'managed.lifecycle.deleteDescription'
              : 'managed.lifecycle.closeDescription',
          )}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant={action === 'delete' ? 'destructive' : 'default'}
            onClick={onConfirm}
          >
            {t(`managed.lifecycle.${action}`)}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
