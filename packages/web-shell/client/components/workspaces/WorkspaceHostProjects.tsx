import { useContext, useEffect, useMemo } from 'react';
import type {
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { Folder, PinIcon, Server } from 'lucide-react';
import { useDaemonTargetOptional } from '../../config/daemon-target';
import { WorkspaceMenu } from '../sidebar/WorkspaceMenu';
import { useTouchSidebarActions } from '../sidebar/use-touch-sidebar-actions';
import { useWorkspaceRemoval } from './useWorkspaceRemoval';
import { WorkspaceRemovalDialog } from './WorkspaceRemovalDialog';
import {
  getHostClient,
  useFanoutOrigins,
  useHostCapabilities,
} from '../../config/host-fanout';
import {
  WorkspaceHostsEnabled,
  openHostedWorkspace,
  rememberWorkspaceHost,
  useWorkspaceHosts,
  type WorkspaceHost,
} from '../../config/workspace-hosts';
import { useI18n } from '../../i18n';
import { treeRowFocusHandlers } from '../sidebar/SelectableSessionRow';
import { SessionTreeToggleButton } from '../sidebar/SessionTreeControls';
import type { SessionTreeRenderOptions } from '../sidebar/sessionTree';
import { measureSessionTitleScroll } from '../sidebar/sessionTitleScroll';
import { getScheduledTaskRunTitle } from '../sidebar/scheduled-task-session-groups';
import { WorkspaceSection } from '../sidebar/WorkspaceSection';
import {
  resolveSessionSortState,
  type SessionSort,
} from '../sidebar/SessionSortMenu';
import sectionStyles from '../sidebar/WorkspaceSection.module.css';
import sidebarStyles from '../sidebar/WebShellSidebar.module.css';
import { HostLabel } from './HostLabel';
import { SessionTitle } from '../../sidebar-core/SessionRow';
import { useDaemonAvailability } from '../../daemon/availability-context.js';
import type { SettingsLeaveGuard } from '../../hooks/use-settings-leave-guard';

const GROUP_LABEL_CLASS =
  'flex w-full min-w-0 items-center gap-1.5 px-2 pb-1 pt-3 text-start text-[11px] font-medium text-muted-foreground';

function useCurrentHostOrigin(): string {
  const workspace = useWorkspace();
  return new URL(
    workspace.baseUrl || window.location.origin,
    window.location.origin,
  ).origin;
}

/**
 * The canonical fan-out host set (saved hosts, remote connections, the way
 * back to the page origin when focused remote) minus the focused daemon.
 * `useFanoutOrigins` already adjusts for the focused host it knows via
 * DaemonTargetProvider; the filter/add here covers embedded shells that
 * render outside that provider, so the way-back group survives there too.
 */
function useOtherOrigins(origin: string): string[] {
  const origins = useFanoutOrigins();
  return useMemo(() => {
    const others = origins.filter((host) => host !== origin);
    const local = window.location.origin;
    if (origin !== local && !others.includes(local)) others.push(local);
    return others;
  }, [origins, origin]);
}

/**
 * Names the connected host above its live project list. Until another host is
 * saved there is nothing to tell apart, so the plain list stays unlabeled.
 */
export function WorkspaceHostHeading() {
  const enabled = useContext(WorkspaceHostsEnabled);
  return enabled ? <CurrentHostHeading /> : null;
}

function CurrentHostHeading() {
  const { t } = useI18n();
  const origin = useCurrentHostOrigin();
  const others = useOtherOrigins(origin);
  const availability = useDaemonAvailability();
  const statusLabel =
    availability === 'unavailable'
      ? t('workspaceHost.statusOffline')
      : availability === 'auth-required'
        ? t('workspaceHost.statusUnauthorized')
        : t('workspaceHost.focused');
  const statusHint =
    availability === 'unavailable'
      ? t('workspaceHost.offlineHint')
      : availability === 'auth-required'
        ? t('workspaceHost.unauthorizedHint')
        : t('workspaceHost.focusedHint');
  if (others.length === 0) return null;
  return (
    <div className={GROUP_LABEL_CLASS} title={origin}>
      <HostLabel origin={origin} />
      <span
        className={sectionStyles.badge}
        data-testid="host-focused-badge"
        title={statusHint}
      >
        {statusLabel}
      </span>
    </div>
  );
}

export type OpenHostSessionHandler = (
  origin: string,
  sessionId: string,
  workspaceCwd?: string,
) => void;

/**
 * Switch to a host (optionally preselecting a workspace): an in-app focus
 * change when the document's CSP already covers the origin, otherwise the
 * legacy full navigation that re-serves the shell widened for the host.
 */
function useOpenHostedWorkspaceFlow(
  guardLeave?: SettingsLeaveGuard,
): (origin: string, workspaceId?: string) => void {
  const target = useDaemonTargetOptional();
  return (origin, workspaceId) => {
    if (target?.coversOrigin(origin)) {
      const focus = () =>
        target.focusHost(workspaceId ? { origin, workspaceId } : { origin });
      if (guardLeave) guardLeave(focus);
      else focus();
    } else {
      // Cross-origin navigation still triggers beforeunload; a custom confirm
      // here would discard the draft before that native prompt runs.
      openHostedWorkspace(origin, workspaceId);
    }
  };
}

/**
 * Live projects on the other hosts, grouped by host among the focused one's
 * rank (#13727): when `rankOf` is provided, every group carries its own
 * flex order inside the sidebar's host container, so a focused switch keeps
 * all groups in place. Each group polls its own daemon; a host that drops
 * offline or rejects the saved credential keeps its last known projects
 * with a muted status hint.
 */
export function OtherHostProjects({
  onOpenHostSession,
  guardHostSwitch,
  rankOf,
  foldWorking = false,
}: {
  onOpenHostSession?: OpenHostSessionHandler;
  guardHostSwitch?: SettingsLeaveGuard;
  rankOf?: (origin: string) => number;
  foldWorking?: boolean;
}) {
  const enabled = useContext(WorkspaceHostsEnabled);
  return enabled ? (
    <OtherHosts
      onOpenHostSession={onOpenHostSession}
      guardHostSwitch={guardHostSwitch}
      rankOf={rankOf}
      foldWorking={foldWorking}
    />
  ) : null;
}

function OtherHosts({
  onOpenHostSession,
  guardHostSwitch,
  rankOf,
  foldWorking = false,
}: {
  onOpenHostSession?: OpenHostSessionHandler;
  guardHostSwitch?: SettingsLeaveGuard;
  rankOf?: (origin: string) => number;
  foldWorking?: boolean;
}) {
  const origin = useCurrentHostOrigin();
  const origins = useOtherOrigins(origin);
  const saved = useWorkspaceHosts();
  if (origins.length === 0) return null;
  return (
    <div
      data-testid="other-host-projects"
      style={rankOf ? { display: 'contents' } : undefined}
    >
      {origins.map((hostOrigin) => (
        <FanoutHostGroup
          key={hostOrigin}
          origin={hostOrigin}
          saved={
            saved.find((host) => host.origin === hostOrigin)?.workspaces ??
            NO_SAVED_WORKSPACES
          }
          onOpenHostSession={onOpenHostSession}
          guardHostSwitch={guardHostSwitch}
          order={rankOf?.(hostOrigin)}
          foldWorking={foldWorking}
        />
      ))}
    </div>
  );
}

const NO_SAVED_WORKSPACES: WorkspaceHost['workspaces'] = [];

function FanoutHostGroup({
  origin,
  saved,
  onOpenHostSession,
  guardHostSwitch,
  order,
  foldWorking = false,
}: {
  origin: string;
  saved: WorkspaceHost['workspaces'];
  onOpenHostSession?: OpenHostSessionHandler;
  guardHostSwitch?: SettingsLeaveGuard;
  /** Flex paint order inside the ranked host list (#13727). */
  order?: number;
  foldWorking?: boolean;
}) {
  const { t } = useI18n();
  const { workspaces, features, status, generation, refresh } =
    useHostCapabilities(origin);
  // The sidebar's preference is per host, so a group must read its own value
  // and only ask for a non-default ordering when that host advertises it.
  const { requestSort: sortBy } = resolveSessionSortState(origin, features);
  const openHostWorkspace = useOpenHostedWorkspaceFlow(guardHostSwitch);
  // Workspace removal runs over the host's own client: it is catalog
  // management with the user's own per-origin token, distinct from the
  // phase-1 read-only chat/terminal surface the fan-out rows stay under.
  const removal = useWorkspaceRemoval({
    removeWorkspace: (workspaceId, options) =>
      getHostClient(origin).workspaceById(workspaceId).remove(options),
    onRemoved: async () => {
      refresh();
    },
    onError: () => {},
    errorMessage: t('sidebar.removeWorkspaceError'),
  });
  const liveWorkspaces = useMemo(
    () => workspaces?.filter((workspace) => workspace.kind !== 'live'),
    [workspaces],
  );
  // A successful poll refreshes the saved catalog that doubles as the
  // offline snapshot; a failed poll leaves it untouched, so the last known
  // group survives an unreachable page-origin daemon.
  useEffect(() => {
    if (status === 'online' && liveWorkspaces) {
      rememberWorkspaceHost(origin, liveWorkspaces);
    }
  }, [origin, liveWorkspaces, status]);

  const offline = status === 'offline';
  const unauthorized = status === 'unauthorized';
  const live = !offline && !unauthorized;
  const statusHint = offline
    ? t('workspaceHost.statusOffline')
    : unauthorized
      ? t('workspaceHost.statusUnauthorized')
      : undefined;
  const statusDetail = offline
    ? t('workspaceHost.offlineHint')
    : unauthorized
      ? t('workspaceHost.unauthorizedHint')
      : undefined;
  const snapshotWorkspaces = liveWorkspaces ?? saved;

  return (
    <div style={order !== undefined ? { order } : undefined}>
      <button
        type="button"
        className={`${GROUP_LABEL_CLASS} hover:text-foreground`}
        title={statusDetail ?? t('workspaceHost.openHost', { host: origin })}
        onClick={() => openHostWorkspace(origin)}
      >
        <HostLabel origin={origin} />
        {statusHint && (
          <span
            className={sectionStyles.badge}
            data-testid="host-status"
            title={statusDetail}
          >
            {statusHint}
          </span>
        )}
      </button>
      {live && liveWorkspaces
        ? liveWorkspaces.map((workspace) => (
            <LiveHostWorkspace
              key={workspace.id}
              origin={origin}
              workspace={workspace}
              generation={generation}
              sortBy={sortBy}
              foldWorking={foldWorking}
              onOpenHostSession={onOpenHostSession}
              onOpenHostWorkspace={openHostWorkspace}
              onRemoveWorkspace={removal.request}
            />
          ))
        : snapshotWorkspaces.map((workspace) => (
            <SnapshotHostWorkspaceRow
              key={workspace.id}
              origin={origin}
              workspace={workspace}
              disabled={unauthorized}
              disabledHint={statusDetail}
              onOpen={openHostWorkspace}
            />
          ))}
      <WorkspaceRemovalDialog
        removal={removal}
        currentSessionInCandidate={false}
      />
    </div>
  );
}

/**
 * One live workspace of a fan-out host. Sessions come from WorkspaceSection's
 * own catalog queries against the host's client; chat/terminal/name-trust
 * mutations are focused-host-only in this phase, while workspace removal is
 * offered on the row — it runs the daemon REST of that very host.
 */
function LiveHostWorkspace({
  origin,
  workspace,
  generation,
  sortBy,
  foldWorking = false,
  onOpenHostSession,
  onOpenHostWorkspace,
  onRemoveWorkspace,
}: {
  origin: string;
  workspace: DaemonWorkspaceCapability;
  generation: number;
  sortBy?: SessionSort;
  foldWorking?: boolean;
  onOpenHostSession?: OpenHostSessionHandler;
  onOpenHostWorkspace: (origin: string, workspaceId?: string) => void;
  onRemoveWorkspace?: (workspace: DaemonWorkspaceCapability) => void;
}) {
  const { t } = useI18n();
  const { isTouchActions } = useTouchSidebarActions();
  const openSession = (session: DaemonSessionSummary) => {
    if (onOpenHostSession) {
      onOpenHostSession(origin, session.sessionId, workspace.cwd);
    } else {
      // Without an in-app session opener, focus or navigate through the shared
      // host-workspace opener so covered hosts stay in-app.
      onOpenHostWorkspace(origin, workspace.id);
    }
  };
  return (
    <WorkspaceSection
      workspace={workspace}
      remote={origin !== window.location.origin}
      client={getHostClient(origin)}
      reloadToken={generation}
      storageKey={`${origin}\0${workspace.id}`}
      untrustedLabel={t('sidebar.workspaceUntrusted')}
      readOnlyLabel={t('sidebar.workspaceReadOnly')}
      trustToOpenLabel={t('sidebar.workspaceTrustToOpen')}
      noSessionsLabel={t('sidebar.noSessions')}
      loadErrorLabel={t('sidebar.loadFailed')}
      untitledSessionLabel={t('sidebar.untitledSession')}
      sortBy={sortBy}
      foldWorking={foldWorking}
      organizationEnabled={false}
      channelGroupingEnabled={false}
      ungroupedLabel={t('sidebar.groupUngrouped')}
      showSessionDetails={false}
      headerActions={
        onRemoveWorkspace && workspace.removable
          ? () => (
              <WorkspaceMenu
                workspace={workspace}
                actions={{ remove: () => onRemoveWorkspace(workspace) }}
                triggerClassName={sectionStyles.workspaceHeaderAction}
                touchFriendly={isTouchActions}
              />
            )
          : undefined
      }
      renderSession={(session, options) => (
        <FanoutSessionRow
          key={session.sessionId}
          session={session}
          taskLabel={options?.taskLabel}
          tree={options?.taskLabel === undefined ? undefined : options.tree}
          isTouchActions={isTouchActions}
          onOpen={() => openSession(session)}
        />
      )}
    />
  );
}

/**
 * The last known projects of a host whose live list is unavailable: still a
 * way over (offline), or inert until re-authenticated (unauthorized).
 */
function SnapshotHostWorkspaceRow({
  origin,
  workspace,
  disabled,
  disabledHint,
  onOpen,
}: {
  origin: string;
  workspace: WorkspaceHost['workspaces'][number];
  disabled: boolean;
  disabledHint: string | undefined;
  onOpen: (origin: string, workspaceId?: string) => void;
}) {
  const Icon = origin === window.location.origin ? Folder : Server;
  return (
    <div className={sectionStyles.headerRow}>
      <button
        type="button"
        className={sectionStyles.header}
        disabled={disabled}
        title={disabledHint ?? `${origin} — ${workspace.cwd}`}
        onClick={() => onOpen(origin, workspace.id)}
      >
        <span className={sectionStyles.chevron}>
          <Icon
            className={sectionStyles.folderIcon}
            size={14}
            strokeWidth={1.4}
            aria-hidden="true"
          />
        </span>
        <span className={sectionStyles.headerContent}>
          <span className={sectionStyles.name}>
            {workspace.displayName ||
              workspace.cwd.split(/[\\/]/).filter(Boolean).pop() ||
              workspace.cwd}
          </span>
        </span>
      </button>
    </div>
  );
}

/**
 * A session of a fan-out host: opens through the sidebar's host-session
 * callback (which focuses the host in-app when covered) and carries no
 * mutation actions — those stay focused-host-only.
 */
function FanoutSessionRow({
  session,
  taskLabel,
  tree,
  isTouchActions,
  onOpen,
}: {
  session: DaemonSessionSummary;
  taskLabel: string | undefined;
  tree: SessionTreeRenderOptions | undefined;
  isTouchActions: boolean;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const desktopTitle = !isTouchActions;
  const displayName = session.displayName?.trim();
  const label = displayName || t('sidebar.untitledSession');
  // No visible id and no details tooltip on this row: two nameless sessions
  // must still be distinguishable by the one surface that can carry the id.
  const title = displayName
    ? label
    : `${label} · ${session.sessionId.slice(0, 8)}`;
  return (
    <div
      className={[
        sidebarStyles.sessionRow,
        tree?.depth === 1 && sidebarStyles.sessionTreeRow,
        tree &&
          (tree.depth === 1 || tree.childCount > 0) &&
          !isTouchActions &&
          sidebarStyles.compactTreeRow,
      ]
        .filter(Boolean)
        .join(' ')}
      data-session-tree-depth={tree?.depth}
      data-session-tree-last-child={tree?.isLastChild ? 'true' : undefined}
      role="button"
      tabIndex={0}
      title={title}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onOpen();
      }}
      onMouseEnter={(event) => {
        if (!desktopTitle) measureSessionTitleScroll(event.currentTarget);
      }}
      {...treeRowFocusHandlers<HTMLDivElement>(tree)}
    >
      {session.isPinned && (
        <PinIcon
          size={12}
          strokeWidth={2}
          className="shrink-0 text-primary"
          aria-hidden="true"
          data-testid="fanout-pinned-session"
        />
      )}
      <SessionTitle
        {...getScheduledTaskRunTitle(label, taskLabel)}
        desktop={desktopTitle}
      />
      {tree?.childCount ? (
        <SessionTreeToggleButton
          tree={tree}
          className={sidebarStyles.sessionTreeToggle}
          dotClassName={sidebarStyles.sessionTreeCountBadgeDot}
        />
      ) : null}
    </div>
  );
}
