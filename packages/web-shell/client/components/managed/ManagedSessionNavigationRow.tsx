import {
  useContext,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { ManagedSheetContext } from './ManagedStandaloneSidebar';
import { useI18n } from '../../i18n';
import { isCoarsePointerDevice } from '../../hooks/useIsTouchComposer';
import { SessionDetailsTooltip } from '../sidebar/SessionDetailsTooltip';
import { SessionStatusIcon } from '../sidebar/SessionStatusIcon';
import { SessionRow, SessionTitle } from '../../sidebar-core/SessionRow';
import { SessionActionsSlot } from '../../sidebar-core/SessionActions';
import { PrConsoleOpenerContext, SessionPrBadge } from '../SessionPrBadge';
import styles from '../sidebar/WebShellSidebar.module.css';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import {
  isManagedSessionRunning,
  type ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  buildManagedSessionDetailsModel,
  formatManagedSessionFolder,
  formatManagedSessionStatusLabel,
} from './managed-session-details';
import { isExternalOpenUrl } from '../../utils/externalOpen';

export function ManagedSessionNavigationRow({
  session,
  active,
  workspaceLabel,
  completedUnread = false,
  onRefreshPrs,
  onSelect,
  actions,
}: {
  session: ManagedAgentSessionSummary;
  active: boolean;
  workspaceLabel?: string;
  completedUnread?: boolean;
  onRefreshPrs?: () => Promise<void> | void;
  onSelect: () => void;
  actions?: ReactNode;
}) {
  const { t } = useI18n();
  const touch = useContext(ManagedSheetContext);
  // Embedded navigation can stay inline on phones without an action sheet.
  const desktopTitle = !touch && !isCoarsePointerDevice();
  const [touchDetailsOpen, setTouchDetailsOpen] = useState(false);
  const statusLabel = formatManagedSessionStatusLabel(session, t);
  const running = isManagedSessionRunning(session.phase);
  const label = session.title || session.sessionId;
  const hasPrBadge =
    session.prs?.some((pr) => isExternalOpenUrl(pr.url)) ?? false;
  const attention = [
    !active &&
      session.pendingApproval === true &&
      t('sidebar.waitingForApproval'),
    !active && session.pendingQuestion === true && t('sidebar.userInputNeeded'),
  ]
    .filter(Boolean)
    .join(' · ');
  const title = (
    <SessionTitle
      label={label}
      desktop={desktopTitle}
      snippet={touch ? statusLabel : undefined}
    />
  );
  const folder = formatManagedSessionFolder(session, workspaceLabel, t);
  const detailsModel = buildManagedSessionDetailsModel({
    session,
    label,
    folder,
    completedUnread,
    statusLabel,
    onRefreshPrs,
  });
  const content = (
    <SessionDetailsTooltip
      session={detailsModel.session}
      sidebarRow
      disablePrActions
      side={touch ? 'bottom' : 'right'}
      {...(touch
        ? { open: touchDetailsOpen, onOpenChange: setTouchDetailsOpen }
        : {})}
      label={detailsModel.label}
      time={detailsModel.time}
      completedUnread={detailsModel.completedUnread}
      statusLabel={detailsModel.statusLabel}
      childSessionCount={detailsModel.childSessionCount}
      onRefreshPr={detailsModel.onRefreshPr}
      details={
        session.worktree && (
          <ManagedWorktreeStatus worktree={session.worktree} />
        )
      }
    >
      <SessionRow
        active={active}
        scrollTitle={!desktopTitle}
        running={running}
        className={attention ? styles.sessionRowTwoLine : undefined}
        data-managed-session-id={session.sessionId}
        status={
          running ? (
            <SessionStatusIcon
              kind="running"
              label={t('sidebar.running')}
              rowHooks
              hasActivePrompt
            />
          ) : completedUnread ? (
            <SessionStatusIcon
              kind="unread"
              label={t('sidebar.completedUnread')}
              rowHooks
            />
          ) : null
        }
        onClick={onSelect}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect();
          }
        }}
      >
        {attention ? (
          <span className="flex min-w-0 flex-1 flex-col">
            {title}
            <span className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
              {attention}
            </span>
          </span>
        ) : (
          title
        )}
        {hasPrBadge && session.prs && (
          <SessionPrBadge
            prs={session.prs}
            sessionId={session.sessionId}
            {...(touch
              ? {
                  // The badge dismisses all hover previews before activating.
                  // Toggle from the state the user saw before that dismissal.
                  onActivate: () => setTouchDetailsOpen(!touchDetailsOpen),
                }
              : {})}
          />
        )}
        <div
          className={
            hasPrBadge && actions
              ? `${styles.sessionMetaSlot} ${styles.sessionMetaSlotReserved}`
              : styles.sessionMetaSlot
          }
          style={
            {
              '--session-actions-width': actions ? '26px' : '0px',
            } as CSSProperties
          }
        >
          {actions && <SessionActionsSlot>{actions}</SessionActionsSlot>}
        </div>
      </SessionRow>
    </SessionDetailsTooltip>
  );
  // `folder` is display text, not a local path: keep read-only PR links on
  // GitHub instead of routing them through the local console opener.
  return (
    <PrConsoleOpenerContext.Provider value={undefined}>
      {content}
    </PrConsoleOpenerContext.Provider>
  );
}

/**
 * Fixed-width completion marker for compact rows that do not use `SessionRow`.
 * The slot is always reserved so a title never shifts when the dot appears.
 */
export function ManagedSessionUnreadSlot({ unread }: { unread: boolean }) {
  return (
    <span
      className="inline-flex w-4 shrink-0 justify-center"
      aria-hidden="true"
    >
      {unread && <SessionStatusIcon kind="unread" decorative rowHooks />}
    </span>
  );
}
