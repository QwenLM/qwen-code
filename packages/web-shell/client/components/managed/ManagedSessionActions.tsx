import { MoreHorizontalIcon } from 'lucide-react';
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
import { StandaloneContext } from '../../config/standalone';
import { useWebShellNavigation } from '../../navigation';
import { useWebShellPortalRoot } from '../../portalRoot';
import { writeClipboardText } from '../../utils/clipboard';
import { hasManagedAppMarker } from '../../utils/managed-app-marker';
import { requestToast } from '../ToastHost';
import {
  ManagedGatewayContext,
  ManagedSheetContext,
} from './ManagedStandaloneSidebar';
import { buildManagedSessionLink } from './managed-session-storage';
import { useManagedGitMenu } from './use-managed-git-menu';
import { useI18n } from '../../i18n';
import { SessionMenuTrigger } from '../../sidebar-core/SessionActions';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { DialogShell } from '../dialogs/DialogShell';
import type {
  ManagedAgentSessionSummary,
  ManagedLifecycleAction,
} from './managed-agent-provider';
import type { ManagedLifecycleState } from './use-managed-session-lifecycle';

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
  onRefreshPrs?: () => void;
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
  const canManage = Object.entries(session.capabilities).some(
    ([key, value]) => key.startsWith('session') && value === true,
  );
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
    ? () => {
        void writeClipboardText(link).then(
          () =>
            requestToast('success', t('sidebar.sessionLinkCopied'), toastScope),
          () =>
            requestToast(
              'error',
              t('sidebar.sessionLinkCopyFailed'),
              toastScope,
            ),
        );
      }
    : undefined;
  const hasSessionItems = Boolean(
    actions.length ||
      copyLink ||
      onExport ||
      state ||
      onRename ||
      onDiagnostics ||
      onBtw ||
      onRecap ||
      onHooks ||
      onGit ||
      onBindPr ||
      onRefreshPrs,
  );
  if (!hasSessionItems && !onSurfaceDecisions) return null;
  const hasDialogHandoff = Boolean(
    onRename ||
      onDiagnostics ||
      onHooks ||
      onGit ||
      onBindPr ||
      onSurfaceDecisions ||
      actions.some((action) =>
        ['close', 'close_archive', 'delete'].includes(action),
      ),
  );
  const disabled = Boolean(state?.canConfirm || state?.busy);
  const confirm =
    state?.canConfirm && !state.busy && (canManage || state.status !== 'failed')
      ? t(
          state.status === 'failed'
            ? 'managed.lifecycle.retry'
            : 'managed.lifecycle.confirm',
        )
      : undefined;
  if (sheet) {
    const items: SidebarSheetAction[] = [];
    if (copyLink)
      items.push({
        id: 'copyLink',
        icon: null,
        label: t('sidebar.copySessionLink'),
        onSelect: copyLink,
      });
    if (onRename)
      items.push({
        id: 'rename',
        icon: null,
        label: t('sidebar.rename'),
        disabled,
        opensDialog: true,
        onSelect: onRename,
      });
    if (onDiagnostics && diagnosticsLabel)
      items.push({
        id: 'diagnostics',
        icon: null,
        label: diagnosticsLabel,
        opensDialog: true,
        onSelect: () => onDiagnostics(internalTriggerRef.current),
      });
    if (onBtw)
      items.push({
        id: 'btw',
        icon: null,
        label: 'BTW',
        onSelect: onBtw,
      });
    if (onRecap && recapLabel)
      items.push({
        id: 'recap',
        icon: null,
        label: recapLabel,
        onSelect: onRecap,
      });
    if (onHooks)
      items.push({
        id: 'hooks',
        icon: null,
        label: t('workspaceHooks.title'),
        opensDialog: true,
        onSelect: onHooks,
      });
    if (onGit)
      items.push({
        id: 'git',
        icon: null,
        label: t('branchPicker.label'),
        opensDialog: true,
        onSelect: () => onGit(internalTriggerRef.current),
      });
    if (onBindPr)
      items.push({
        id: 'bind-pr',
        icon: null,
        label: t('sessionsOverview.bindPr'),
        opensDialog: true,
        onSelect: () => onBindPr(internalTriggerRef.current),
      });
    if (onRefreshPrs)
      items.push({
        id: 'refresh-prs',
        icon: null,
        label: t('githubPrs.refresh'),
        onSelect: onRefreshPrs,
      });
    if (confirm)
      items.push({
        id: 'confirm',
        icon: null,
        label: confirm,
        onSelect: () => onConfirm(session.sessionId),
      });
    for (const action of actions)
      items.push({
        id: action,
        icon: null,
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
          icon: null,
          label: t(
            format === 'html' ? 'managed.exportHtml' : 'managed.exportMarkdown',
          ),
          disabled: exporting,
          onSelect: () => onExport(session.sessionId, format),
        });
    if (onSurfaceDecisions && surfaceDecisionsLabel)
      items.push({
        id: 'surface-decisions',
        icon: null,
        label: surfaceDecisionsLabel,
        opensDialog: true,
        onSelect: () => onSurfaceDecisions(internalTriggerRef.current),
      });
    return (
      <ManagedTouchActions
        key={session.sessionId}
        triggerRef={assignTriggerRef}
        sidebar={sidebar}
        triggerClassName={triggerClassName}
        session={session}
        items={items}
      >
        {exporting && <p>{t('managed.exporting')}</p>}
        {state && <p>{t(`managed.lifecycle.${state.status}`)}</p>}
      </ManagedTouchActions>
    );
  }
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
        {copyLink && (
          <DropdownMenuItem onSelect={copyLink}>
            {t('sidebar.copySessionLink')}
          </DropdownMenuItem>
        )}
        {onRename && (
          <DropdownMenuItem
            disabled={disabled}
            onSelect={() => {
              menuHandoff.beginHandoff();
              onRename();
            }}
          >
            {t('sidebar.rename')}
          </DropdownMenuItem>
        )}
        {onDiagnostics && diagnosticsLabel && (
          <DropdownMenuItem
            onSelect={() => {
              menuHandoff.beginHandoff();
              onDiagnostics(internalTriggerRef.current);
            }}
          >
            {diagnosticsLabel}
          </DropdownMenuItem>
        )}
        {onBtw && <DropdownMenuItem onSelect={onBtw}>BTW</DropdownMenuItem>}
        {onRecap && recapLabel && (
          <DropdownMenuItem onSelect={onRecap}>{recapLabel}</DropdownMenuItem>
        )}
        {onHooks && (
          <DropdownMenuItem
            onSelect={() => {
              menuHandoff.beginHandoff();
              onHooks();
            }}
          >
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
            {t('sessionsOverview.bindPr')}
          </DropdownMenuItem>
        )}
        {onRefreshPrs && (
          <DropdownMenuItem onSelect={onRefreshPrs}>
            {t('githubPrs.refresh')}
          </DropdownMenuItem>
        )}
        {exporting && (
          <DropdownMenuItem disabled>{t('managed.exporting')}</DropdownMenuItem>
        )}
        {state && (
          <DropdownMenuItem disabled>
            {t(`managed.lifecycle.${state.status}`)}
          </DropdownMenuItem>
        )}
        {confirm && (
          <DropdownMenuItem onSelect={() => onConfirm(session.sessionId)}>
            {confirm}
          </DropdownMenuItem>
        )}
        {actions.map((action) => (
          <DropdownMenuItem
            key={action}
            disabled={disabled}
            onSelect={() => {
              if (['close', 'close_archive', 'delete'].includes(action)) {
                menuHandoff.beginHandoff();
              }
              onAction(session, action);
            }}
          >
            {t(`managed.lifecycle.${action}`)}
          </DropdownMenuItem>
        ))}
        {onExport && (
          <>
            <DropdownMenuItem
              className="flex-col items-start gap-0.5 whitespace-normal"
              disabled={exporting}
              onSelect={() => onExport(session.sessionId, 'html')}
            >
              <span>{t('managed.exportHtml')}</span>
              <span className="text-xs leading-snug text-muted-foreground">
                {t('managed.exportHtmlDescription')}
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="flex-col items-start gap-0.5 whitespace-normal"
              disabled={exporting}
              onSelect={() => onExport(session.sessionId, 'md')}
            >
              <span>{t('managed.exportMarkdown')}</span>
              <span className="text-xs leading-snug text-muted-foreground">
                {t('managed.exportMarkdownDescription')}
              </span>
            </DropdownMenuItem>
          </>
        )}
        {onSurfaceDecisions && surfaceDecisionsLabel && (
          <>
            {hasSessionItems && <DropdownMenuSeparator />}
            <DropdownMenuItem
              data-managed-surface-decisions-trigger
              onSelect={() => {
                menuHandoff.beginHandoff();
                onSurfaceDecisions(internalTriggerRef.current);
              }}
            >
              {surfaceDecisionsLabel}
            </DropdownMenuItem>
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
  items,
  children,
}: {
  triggerRef: React.Ref<HTMLButtonElement>;
  sidebar: boolean;
  triggerClassName?: string;
  session: ManagedAgentSessionSummary;
  items: SidebarSheetAction[];
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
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
        open={Boolean(trigger)}
        onOpenChange={(open) => {
          if (!open) setTrigger(null);
        }}
        targetId={session.sessionId}
        label={session.title || session.sessionId}
        actions={items}
        returnFocusEl={trigger}
        details={children}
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
