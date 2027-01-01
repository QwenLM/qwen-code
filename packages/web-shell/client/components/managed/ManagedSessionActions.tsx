import {
  ActivityIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  DownloadIcon,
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
  useCallback,
  useContext,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import {
  SidebarActionSheet,
  type SidebarSheetAction,
} from '../../sidebar-core/SidebarActionSheet';
import { buildManagedSessionLink } from './managed-session-storage';
import {
  ManagedSheetContext,
  ManagedGatewayContext,
} from './ManagedStandaloneSidebar';
import { StandaloneContext } from '../../config/standalone';
import { useWebShellNavigation } from '../../navigation';
import { useWebShellPortalRoot } from '../../portalRoot';
import { requestToast } from '../ToastHost';
import { writeClipboardText } from '../../utils/clipboard';
import { hasManagedAppMarker } from '../../utils/managed-app-marker';
import { useManagedGitMenu } from './use-managed-git-menu';
import { useI18n } from '../../i18n';
import { SessionMenuTrigger } from '../../sidebar-core/SessionActions';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { SessionDetailsContent } from '../sidebar/SessionDetailsTooltip';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { DialogShell } from '../dialogs/DialogShell';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import {
  canRetryManagedLifecycleOperation,
  type ManagedAgentSessionSummary,
  type ManagedLifecycleAction,
} from './managed-agent-provider';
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
  onCopyLink,
  onSurfaceDecisions,
  surfaceDecisionsLabel,
}: {
  session: ManagedAgentSessionSummary;
  sidebar?: boolean;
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
  onCopyLink?: (trigger: HTMLButtonElement | null) => void;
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
  const sheet = useContext(ManagedSheetContext);
  const gateway = useContext(ManagedGatewayContext);
  const standalone = useContext(StandaloneContext);
  const basePath = useWebShellNavigation()?.basePath;
  const toastScope = useWebShellPortalRoot();
  const link =
    sidebar &&
    typeof window !== 'undefined' &&
    (gateway || (standalone && basePath !== undefined && hasManagedAppMarker()))
      ? buildManagedSessionLink(window.location, session.sessionId, basePath)
      : undefined;
  const copyLink = link
    ? () =>
        void writeClipboardText(link).then(
          () =>
            requestToast('success', t('sidebar.sessionLinkCopied'), toastScope),
          () =>
            requestToast(
              'error',
              t('sidebar.sessionLinkCopyFailed'),
              toastScope,
            ),
        )
    : undefined;
  const copySessionLink = onCopyLink
    ? () => onCopyLink(internalTriggerRef.current)
    : copyLink;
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
  const hasDialogHandoff = Boolean(
    onRename ||
      onDiagnostics ||
      onHooks ||
      onGit ||
      onBindPr ||
      onDetails ||
      onSurfaceDecisions ||
      actions.some((action) =>
        ['close', 'close_archive', 'delete'].includes(action),
      ),
  );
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
  if (sheet) {
    const items: SidebarSheetAction[] = [];
    if (copySessionLink)
      items.push({
        id: 'copyLink',
        icon: <LinkIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: t('sidebar.copySessionLink'),
        onSelect: () => copySessionLink(),
      });
    if (onRename)
      items.push({
        id: 'rename',
        icon: <PencilIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: t('sidebar.rename'),
        disabled,
        opensDialog: true,
        onSelect: onRename,
      });
    if (onDiagnostics && diagnosticsLabel)
      items.push({
        id: 'diagnostics',
        icon: <ActivityIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: diagnosticsLabel,
        opensDialog: true,
        onSelect: () => onDiagnostics(internalTriggerRef.current),
      });
    if (onBtw)
      items.push({
        id: 'btw',
        icon: (
          <MessageSquareIcon className="size-4 shrink-0" aria-hidden="true" />
        ),
        label: 'BTW',
        onSelect: onBtw,
      });
    if (onRecap && recapLabel)
      items.push({
        id: 'recap',
        icon: <FileTextIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: recapLabel,
        onSelect: onRecap,
      });
    if (onHooks)
      items.push({
        id: 'hooks',
        icon: <WebhookIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: t('workspaceHooks.title'),
        opensDialog: true,
        onSelect: onHooks,
      });
    if (onGit)
      items.push({
        id: 'git',
        icon: <GitBranchIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: t('branchPicker.label'),
        opensDialog: true,
        onSelect: () => onGit(internalTriggerRef.current),
      });
    if (onBindPr)
      items.push({
        id: 'bind-pr',
        icon: (
          <GitPullRequestIcon className="size-4 shrink-0" aria-hidden="true" />
        ),
        label: t('sessionsOverview.bindPr'),
        opensDialog: true,
        onSelect: () => onBindPr(internalTriggerRef.current),
      });
    if (onRefreshPrs)
      items.push({
        id: 'refresh-prs',
        icon: <RotateCwIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: t('githubPrs.refresh'),
        onSelect: () => {
          void onRefreshPrs();
        },
      });
    if (confirm)
      items.push({
        id: 'confirm',
        icon: <RotateCwIcon className="size-4 shrink-0" aria-hidden="true" />,
        label: confirm,
        onSelect: () => onConfirm(session.sessionId),
      });
    for (const action of actions)
      items.push({
        id: action,
        icon: <ManagedLifecycleIcon action={action} />,
        label: t(`managed.lifecycle.${action}`),
        disabled,
        destructive: action === 'delete',
        opensDialog: ['close', 'close_archive', 'delete'].includes(action),
        onSelect: () => onAction(session, action),
      });
    if (onExport)
      for (const format of ['html', 'md'] as const)
        items.push({
          id: format,
          icon: <DownloadIcon className="size-4 shrink-0" aria-hidden="true" />,
          label: t(
            format === 'html' ? 'managed.exportHtml' : 'managed.exportMarkdown',
          ),
          disabled: exporting,
          onSelect: () => onExport(session.sessionId, format),
        });
    if (onSurfaceDecisions && surfaceDecisionsLabel)
      items.push({
        id: 'surface-decisions',
        icon: (
          <ShieldCheckIcon className="size-4 shrink-0" aria-hidden="true" />
        ),
        label: surfaceDecisionsLabel,
        opensDialog: true,
        onSelect: () => onSurfaceDecisions(internalTriggerRef.current),
      });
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
        items={items}
      >
        {exporting && <p>{t('managed.exporting')}</p>}
        {state && <p>{t(`managed.lifecycle.${state.status}`)}</p>}
      </ManagedTouchActions>
    );
  }
  const hasGroup0 = Boolean(copySessionLink);
  const hasGroup1 = Boolean(onRename);
  const hasGroup2 = Boolean(
    (onDiagnostics && diagnosticsLabel) ||
      onBtw ||
      (onRecap && recapLabel) ||
      onHooks ||
      onGit ||
      onBindPr ||
      onRefreshPrs,
  );
  const hasGroup3 = Boolean(onDetails || onExport);
  const hasGroup4 = Boolean(exporting || state || confirm || actions.length);
  const hasGroup5 = Boolean(onSurfaceDecisions && surfaceDecisionsLabel);
  let groupIndex = 0;
  const nextSeparator = () =>
    groupIndex++ > 0 ? <DropdownMenuSeparator /> : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild ref={assignTriggerRef}>
        {sidebar ? (
          <SessionMenuTrigger
            aria-label={`${t('managed.sessionActions')}: ${session.title}`}
            title={t('sidebar.moreActions')}
          />
        ) : triggerClassName ? (
          <button
            type="button"
            className={triggerClassName}
            data-managed-header-actions-trigger
            aria-label={`${t('managed.sessionActions')}: ${session.title}`}
            title={t('sidebar.moreActions')}
          >
            <MoreHorizontalIcon aria-hidden="true" />
          </button>
        ) : (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`${t('managed.sessionActions')}: ${session.title}`}
            title={t('sidebar.moreActions')}
          >
            <MoreHorizontalIcon aria-hidden="true" />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={onExport ? 'w-72 max-w-[calc(100vw-1rem)]' : undefined}
        {...(hasDialogHandoff && menuHandoff.menuProps)}
      >
        {hasGroup0 && (
          <>
            {nextSeparator()}
            <DropdownMenuGroup>
              <DropdownMenuItem onSelect={() => copySessionLink?.()}>
                <LinkIcon className="size-4 shrink-0" aria-hidden="true" />
                {t('sidebar.copySessionLink')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}
        {hasGroup1 && (
          <>
            {nextSeparator()}
            <DropdownMenuGroup>
              <DropdownMenuItem
                disabled={disabled}
                onSelect={() => {
                  menuHandoff.beginHandoff();
                  onRename?.();
                }}
              >
                <PencilIcon className="size-4 shrink-0" aria-hidden="true" />
                {t('sidebar.rename')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}
        {hasGroup2 && (
          <>
            {nextSeparator()}
            <DropdownMenuGroup>
              {onDiagnostics && diagnosticsLabel && (
                <DropdownMenuItem
                  onSelect={() => {
                    menuHandoff.beginHandoff();
                    onDiagnostics(internalTriggerRef.current);
                  }}
                >
                  <ActivityIcon
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  />
                  {diagnosticsLabel}
                </DropdownMenuItem>
              )}
              {onBtw && (
                <DropdownMenuItem onSelect={onBtw}>
                  <MessageSquareIcon
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  />
                  BTW
                </DropdownMenuItem>
              )}
              {onRecap && recapLabel && (
                <DropdownMenuItem onSelect={onRecap}>
                  <FileTextIcon
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  />
                  {recapLabel}
                </DropdownMenuItem>
              )}
              {onHooks && (
                <DropdownMenuItem
                  onSelect={() => {
                    menuHandoff.beginHandoff();
                    onHooks();
                  }}
                >
                  <WebhookIcon className="size-4 shrink-0" aria-hidden="true" />
                  {t('workspaceHooks.title')}
                </DropdownMenuItem>
              )}
              {onGit && (
                <DropdownMenuItem
                  onSelect={() => {
                    menuHandoff.beginHandoff();
                    onGit(internalTriggerRef.current);
                  }}
                >
                  <GitBranchIcon
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  />
                  {t('branchPicker.label')}
                </DropdownMenuItem>
              )}
              {onBindPr && (
                <DropdownMenuItem
                  onSelect={() => {
                    menuHandoff.beginHandoff();
                    onBindPr(internalTriggerRef.current);
                  }}
                >
                  <GitPullRequestIcon
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  />
                  {t('sessionsOverview.bindPr')}
                </DropdownMenuItem>
              )}
              {onRefreshPrs && (
                <DropdownMenuItem
                  onSelect={() => {
                    void onRefreshPrs();
                  }}
                >
                  <RotateCwIcon
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  />
                  {t('githubPrs.refresh')}
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
          </>
        )}
        {hasGroup3 && (
          <>
            {nextSeparator()}
            <DropdownMenuGroup>
              {onDetails && (
                <DropdownMenuItem
                  onSelect={() => {
                    menuHandoff.beginHandoff();
                    onDetails(internalTriggerRef.current);
                  }}
                >
                  <InfoIcon className="size-4 shrink-0" aria-hidden="true" />
                  {t('sidebar.sessionDetails')}
                </DropdownMenuItem>
              )}
              {onExport && (
                <>
                  <DropdownMenuItem
                    className="items-start whitespace-normal"
                    disabled={exporting}
                    onSelect={() => onExport(session.sessionId, 'html')}
                  >
                    <DownloadIcon
                      className="mt-0.5 size-4 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="flex flex-col gap-0.5">
                      <span>{t('managed.exportHtml')}</span>
                      <span className="text-xs leading-snug text-muted-foreground">
                        {t('managed.exportHtmlDescription')}
                      </span>
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="items-start whitespace-normal"
                    disabled={exporting}
                    onSelect={() => onExport(session.sessionId, 'md')}
                  >
                    <DownloadIcon
                      className="mt-0.5 size-4 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="flex flex-col gap-0.5">
                      <span>{t('managed.exportMarkdown')}</span>
                      <span className="text-xs leading-snug text-muted-foreground">
                        {t('managed.exportMarkdownDescription')}
                      </span>
                    </span>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuGroup>
          </>
        )}
        {hasGroup4 && (
          <>
            {nextSeparator()}
            <DropdownMenuGroup>
              {exporting && (
                <DropdownMenuItem disabled>
                  {t('managed.exporting')}
                </DropdownMenuItem>
              )}
              {state && (
                <DropdownMenuItem disabled>
                  {t(`managed.lifecycle.${state.status}`)}
                </DropdownMenuItem>
              )}
              {confirm && (
                <DropdownMenuItem onSelect={() => onConfirm(session.sessionId)}>
                  <RotateCwIcon
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  />
                  {confirm}
                </DropdownMenuItem>
              )}
              {actions.map((action) => (
                <DropdownMenuItem
                  key={action}
                  variant={action === 'delete' ? 'destructive' : 'default'}
                  disabled={disabled}
                  onSelect={() => {
                    if (['close', 'close_archive', 'delete'].includes(action)) {
                      menuHandoff.beginHandoff();
                    }
                    onAction(session, action);
                  }}
                >
                  <ManagedLifecycleIcon action={action} />
                  {t(`managed.lifecycle.${action}`)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
        {hasGroup5 && (
          <>
            {nextSeparator()}
            <DropdownMenuGroup>
              <DropdownMenuItem
                data-managed-surface-decisions-trigger
                onSelect={() => {
                  menuHandoff.beginHandoff();
                  onSurfaceDecisions?.(internalTriggerRef.current);
                }}
              >
                <ShieldCheckIcon
                  className="size-4 shrink-0"
                  aria-hidden="true"
                />
                {surfaceDecisionsLabel}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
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
