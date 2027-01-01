import {
  useContext,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { ManagedSheetContext } from './ManagedStandaloneSidebar';
import { useI18n } from '../../i18n';
import { isCoarsePointerDevice } from '../../hooks/useIsTouchComposer';
import { formatDateTime } from '../../utils/formatDateTime';
import { SessionDetailsTooltip } from '../sidebar/SessionDetailsTooltip';
import { SessionStatusIcon } from '../sidebar/SessionStatusIcon';
import { SessionRow, SessionTitle } from '../../sidebar-core/SessionRow';
import { SessionActionsSlot } from '../../sidebar-core/SessionActions';
import { PrConsoleOpenerContext, SessionPrBadge } from '../SessionPrBadge';
import styles from '../sidebar/WebShellSidebar.module.css';
import { ManagedWorktreeStatus } from './ManagedSessionWorktrees';
import {
  isManagedSessionRunning,
  managedSessionDisplayLifecycleState,
  type ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { isExternalOpenUrl } from '../../utils/externalOpen';

export function ManagedSessionNavigationRow({
  session,
  active,
  workspaceLabel,
  onSelect,
  actions,
}: {
  session: ManagedAgentSessionSummary;
  active: boolean;
  workspaceLabel?: string;
  onSelect: () => void;
  actions?: ReactNode;
}) {
  const { t } = useI18n();
  const touch = useContext(ManagedSheetContext);
  // Embedded navigation can stay inline on phones without an action sheet.
  const desktopTitle = !touch && !isCoarsePointerDevice();
  const [touchDetailsOpen, setTouchDetailsOpen] = useState(false);
  const displayLifecycleState = managedSessionDisplayLifecycleState(session);
  const statusLabel = t(
    displayLifecycleState
      ? `managed.sessionState.${displayLifecycleState}`
      : `managed.phase.${session.phase}`,
  );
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
  const folder = session.workspace
    ? `${workspaceLabel || session.workspace.workspaceId}${session.workspace.cwdRelative === '.' ? '' : ` / ${session.workspace.cwdRelative}`}`
    : t('sidebar.noWorkspace');
  const content = (
    <SessionDetailsTooltip
      // Mirror the row's own dot predicate verbatim so the hover popover
      // agrees with the row for every phase (including admitted/cancelling,
      // which the row also paints green); the phase label below carries the
      // precise state, so the dot only repeats the row's live cue.
      session={{
        sessionId: session.sessionId,
        workspaceCwd: folder,
        hasActivePrompt: running,
        prs: session.prs,
      }}
      sidebarRow
      readOnly
      side={touch ? 'bottom' : 'right'}
      {...(touch
        ? { open: touchDetailsOpen, onOpenChange: setTouchDetailsOpen }
        : {})}
      label={label}
      time={formatDateTime(
        new Date(session.updatedAt || session.createdAt).toISOString(),
      )}
      completedUnread={false}
      statusLabel={statusLabel}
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
          running && (
            <SessionStatusIcon
              kind="running"
              label={t('sidebar.running')}
              rowHooks
              hasActivePrompt
            />
          )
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
