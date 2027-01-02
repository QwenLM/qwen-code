import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../../daemon/availability.js';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionGroupCatalog,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonChannelsSnapshot,
  DaemonChannelTypeCatalog,
  DaemonSessionGroup,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import {
  FolderClosedIcon,
  FolderOpenIcon,
  Globe2Icon,
  InboxIcon,
} from 'lucide-react';
import { Empty, EmptyMedia, EmptyDescription } from '../ui/empty';
import { useI18n } from '../../i18n';
import { formatDateTime } from '../../utils/formatDateTime';
import {
  SESSION_LIST_PAGE_SIZE,
  SIDEBAR_SESSION_EXPAND_STEP,
  SIDEBAR_SESSION_PREVIEW_LIMIT,
} from '../../constants/sessions';
import {
  isSessionSectionExpanded,
  readWorkspaceCollapsedGroupIds,
  toggleSessionSectionId,
  writeWorkspaceCollapsedGroupIds,
} from './collapsedSessionSections';
import {
  hasWorkspaceExpansionPreference,
  readWorkspaceExpanded,
  writeWorkspaceExpanded,
} from './workspaceExpansion';
import { sshWorkspaceLabel, workspaceLabel } from '../../utils/workspace';
import { WorkspaceGroup } from '../../sidebar-core/WorkspaceGroup';
import { WorkspaceSessionsSkeleton } from './WorkspaceSessionsSkeleton';
import { shouldShowWorkspaceSessionsSkeleton } from './sidebar-workspace-priority';
import { sessionSortStamp, type SessionSort } from './SessionSortMenu';
import { orderSessionFamilies } from './session-family-time';
import { useSidebarOrderFreeze } from './use-sidebar-order-freeze';
import { SessionGroupSection } from './SessionGroupSection';
import {
  groupedScheduledTaskWaiting,
  scheduledTaskGroupHeader,
} from './ScheduledTaskGroupHeader';
import { WorkingSessionsFold } from './WorkingSessionsFold';
import { partitionWorkingSessions } from './working-fold';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import {
  mergeSessionContentHits,
  sessionMatchesGitQuery,
} from './sessionSearch';
import { useSessionContentSearch } from './useSessionContentSearch';
import { measureSessionTitleScroll } from './sessionTitleScroll';
import {
  resolveSessionTreePreview,
  type SessionTreeRenderOptions,
} from './sessionTree';
import { useSessionTree } from './useSessionTree';
import {
  buildSessionTreeSection,
  renderSessionTreeRows,
} from './SessionTreeControls';
import {
  partitionScheduledTaskSessions,
  withScheduledTaskRoots,
} from './scheduled-task-session-groups';
import { partitionSessionsByColor } from './sessionColorGroups';
import { groupSessionsByChannelType } from './channelSessionGroups';
import { useWorkspaceOverview } from './useWorkspaceOverview';
import {
  retainComputedTreeSummary,
  seedWorkspaceGitStatus,
} from '../GitBranchIndicator';
import { BranchPickerPopover } from '../BranchPickerPopover';
import { WorkspaceDetailsTooltip } from './WorkspaceDetailsTooltip';
import {
  DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
  summarizeSessions,
  type WorkspaceOverviewItem,
  type WorkspaceOverviewSnapshot,
  type WorkspaceSessionStats,
} from './workspaceOverviewModel';
import {
  useWorkspaceCreations,
  type SidebarCreations,
} from './PendingSessions';
import styles from './WorkspaceSection.module.css';
import sidebarStyles from './WebShellSidebar.module.css';
import { useSessionCatalogQuery } from '../../session-catalog/session-catalog-hooks';
import type { SessionCatalogQuery } from '../../session-catalog/session-catalog-store';
import { useWorkspaceSessionPages } from './use-workspace-session-pages';

function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

// The cwd-qualified daemon route only accepts a workspace id or absolute path.
// A synthetic fallback workspace (daemon reports no workspaces and the
// connection has no cwd) carries a display name in `cwd`, which is neither, so
// qualifying a request with it would only ever 400.
export function isAbsolutePath(cwd: string): boolean {
  return (
    cwd.startsWith('/') || cwd.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(cwd)
  );
}

function getSessionLabel(
  session: DaemonSessionSummary,
  untitledLabel?: string,
): string {
  const displayName = session.displayName?.trim();
  return displayName || untitledLabel || session.sessionId.slice(0, 8);
}

function WorkspaceFolderIcon({
  open,
  remote,
}: {
  open: boolean;
  remote: boolean;
}) {
  const Icon = open ? FolderOpenIcon : FolderClosedIcon;
  return (
    <span className={styles.folderIconWrap}>
      <Icon
        className={styles.folderIcon}
        size={14}
        strokeWidth={1.4}
        aria-hidden="true"
      />
      {remote && (
        <Globe2Icon
          className={styles.folderRemoteBadge}
          data-testid="remote-workspace-folder-icon"
          aria-hidden="true"
        />
      )}
    </span>
  );
}

export interface WorkspaceHeaderActionsContext {
  overview: WorkspaceOverviewSnapshot | undefined;
  /** Current branch from the git poll; null/undefined when not a git repo or not polled. */
  gitBranch: string | null | undefined;
  /** Full polled git status for touch menu summary display. */
  gitStatus?: DaemonWorkspaceGitStatus | null;
}

interface WorkspaceSectionProps {
  workspace: DaemonWorkspaceCapability;
  executionLabel?: string;
  /**
   * localStorage seed for the expansion/collapsed-group preferences,
   * defaulting to the workspace id. Multi-host renderers pass an
   * origin-prefixed id so two daemons hosting the same workspace id
   * never share a preference; single-host callers leave it unset and
   * keep the keys they always had.
   */
  storageKey?: string;
  remote?: boolean;
  renderHeader?: (expanded: boolean) => ReactNode;
  hideHeader?: boolean;
  client: DaemonClient;
  reloadToken: number;
  untrustedLabel: string;
  readOnlyLabel: string;
  trustToOpenLabel: string;
  noSessionsLabel: string;
  loadErrorLabel: string;
  /** Shown instead of an id prefix when a session has no persisted name. */
  untitledSessionLabel?: string;
  organizationEnabled: boolean;
  sessionCatalogRequestsEnabled?: boolean;
  sessionGroupCatalog?: DaemonSessionGroupCatalog;
  sessionLiveStateEnabled?: boolean;
  sortBy?: SessionSort;
  groupByParent?: boolean;
  sourceType?: string;
  channelGroupingEnabled?: boolean;
  ungroupedLabel: string;
  searchQuery?: string;
  expanded?: boolean;
  expansionRequest?: { expanded: boolean };
  temporarilyCollapsed?: boolean;
  sessionDropProps?: Pick<
    HTMLAttributes<HTMLDivElement>,
    'onDragOver' | 'onDragLeave' | 'onDrop'
  >;
  dragHandleProps?: Pick<
    HTMLAttributes<HTMLButtonElement>,
    'draggable' | 'onDragStart' | 'onDragEnd'
  >;
  autoExpandKey?: string;
  forceAutoExpand?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  renderSessions?: boolean;
  /**
   * Render one session row. The sidebar passes its shared `renderSessionRow`
   * so per-workspace sessions match the single-workspace list exactly — same
   * type scale, hover actions (pin, archive, export, more…), and states —
   * instead of a bespoke, feature-poor row. `options.searchSnippet` carries
   * the content-search excerpt for sessions matched on message text.
   */
  renderSession: (
    session: DaemonSessionSummary,
    options?: {
      searchSnippet?: string | undefined;
      tree?: SessionTreeRenderOptions;
      stackPageSessions?: readonly DaemonSessionSummary[];
      /** Title of the scheduled-task group the row is listed under. */
      taskLabel?: string;
    },
  ) => ReactNode;
  creations?: SidebarCreations;
  detailed?: boolean;
  pendingSession?: {
    key: string;
    sessionId?: string;
    sourceId?: string;
    node: ReactNode;
  };
  mapSession?: (session: DaemonSessionSummary) => DaemonSessionSummary;
  showSessionDetails?: boolean;
  /**
   * Hover-revealed actions at the right edge of the folder header. Receives
   * the workspace's overview snapshot — undefined until the first fetch or
   * when the overview is disabled; the last fetched one while its consumers
   * are closed — so a menu can show counts, and the polled git branch
   * so git-only actions can be withheld from non-git workspaces.
   */
  headerActions?: (
    visible: boolean,
    context: WorkspaceHeaderActionsContext,
  ) => ReactNode;
  /**
   * Show a details popover on hover with the full path, git branch, session
   * counts and facet counts (MCP, skills, …). Off by default so embedders
   * that render their own header keep today's layout. Facets are fetched
   * only while the details or header menu is open. Other than hooks, they
   * require trust.
   */
  overviewEnabled?: boolean;
  overviewItems?: readonly WorkspaceOverviewItem[];
  /** Whether the header menu is consuming workspace metadata. */
  overviewMenuOpen?: boolean;
  /**
   * A header action reads the polled git branch (the worktree entry), so the
   * poll runs while the menu is open. Off when no consumer
   * of `gitBranch` is wired.
   */
  gitBranchWanted?: boolean;
  /**
   * Session counts for the hover popover. The primary workspace's sessions
   * are listed by the sidebar itself, so it passes them in; other workspaces
   * count their own catalog page. `null` means the parent owns the counts
   * but has no page yet (a source switch in flight): show none rather than
   * the previous source's numbers.
   */
  sessionStats?: WorkspaceSessionStats | null;
  onRenameGroup?: (group: DaemonSessionGroup, workspaceCwd: string) => void;
  onDeleteGroup?: (group: DaemonSessionGroup, workspaceCwd: string) => void;
  renameGroupLabel?: string;
  deleteGroupLabel?: string;
  groupActionsDisabled?: boolean;
  excludePinned?: boolean;
  limitSessions?: boolean;
  /** Currently open session in this workspace; auto-expands its parent when it is a child. */
  activeSessionId?: string;
  /** Reports whether a child session has an unread completed turn for collapsed parent rollups. */
  isSessionUnread?: (session: DaemonSessionSummary) => boolean;
  /**
   * The session currently being renamed in the sidebar, when this section owns
   * it. A catalog refresh can reorder rows while the editor is open; revealing
   * only the list that would truncate the edited row keeps it mounted. The
   * sidebar leaves this undefined when the Pinned section hosts the editor.
   */
  editingSessionId?: string;
  /**
   * Workspace cwd owning the active rename editor. When present, this section
   * only matches `editingSessionId` for its own workspace.
   */
  editingSessionWorkspaceCwd?: string;
  /**
   * Whether the sidebar-level Pinned section renders this session. Pinned
   * rows have one owner: a pinned content-search ghost is kept in this
   * list only when the Pinned section does not carry it.
   */
  isPinnedSectionMember?: (session: DaemonSessionSummary) => boolean;
  /**
   * Open the workspace folder in the daemon host's file manager. Wired only
   * when the daemon advertises `workspace_local_open` and the client is on
   * the same machine; the hover popover's path row shows the button then.
   */
  onOpenPathLocally?: (cwd: string) => Promise<void>;
  /**
   * Open a terminal at the workspace path on the daemon host. Wired only
   * when the daemon advertises `workspace_local_terminal` and the client is
   * on the same machine.
   */
  onOpenTerminalLocally?: (cwd: string) => Promise<void>;
  /**
   * Open the working-tree Changes dialog for this workspace. When wired, the
   * hover popover's branch row becomes the trigger for that workspace's Git
   * picker; without it the row stays a plain-text summary.
   */
  onOpenGitDiff?: (workspaceCwd: string) => void;
  /** Commit entry for the same picker; the row still opens without it. */
  onOpenCommit?: (workspaceCwd: string) => void;
  /** Pull requests entry for the same picker; omitted when unsupported. */
  onOpenGitPrs?: (workspaceCwd: string) => void;
  /** Worktrees entry for the same picker; omitted when unsupported. */
  onOpenGitWorktrees?: (workspaceCwd: string) => void;
  /** Opens the management view for a clicked overview facet in this workspace. */
  onOpenOverviewItem?: (
    item: WorkspaceOverviewItem,
    workspaceCwd: string,
  ) => void;
  /** Facets that render as interactive rows in the hover details popover. */
  manageableOverviewItems?: ReadonlySet<WorkspaceOverviewItem>;
  /** Touch/mobile drawer mode: renders touch-friendly group header menus. */
  isTouchActions?: boolean;
  /** Propagates open state of touch group header menus to sidebar overlay guards. */
  onGroupMenuOpenChange?: (open: boolean) => void;
  /**
   * Selection-mode toggle for selecting or clearing every currently visible
   * selectable session rendered under this workspace.
   */
  selectionToggle?: WorkspaceSelectionToggle;
  /** Fold autonomously running sessions without attention needs into a collapsible Working section. */
  foldWorking?: boolean;
}

export interface WorkspaceSelectionToggle {
  /** Override visible sessions when the parent renders the workspace body. */
  sessionsOverride?: readonly DaemonSessionSummary[];
  isSelectable: (session: DaemonSessionSummary) => boolean;
  isSelected: (session: DaemonSessionSummary) => boolean;
  onToggleAll: (sessions: DaemonSessionSummary[], select: boolean) => void;
  disabled?: boolean;
  selectAllLabel: string;
  deselectAllLabel: string;
  selectAllAriaLabel: string;
  deselectAllAriaLabel: string;
}

export function WorkspaceSection({
  workspace,
  executionLabel,
  storageKey,
  remote = false,
  renderHeader,
  hideHeader = false,
  client,
  reloadToken,
  untrustedLabel,
  readOnlyLabel,
  trustToOpenLabel,
  noSessionsLabel,
  loadErrorLabel,
  untitledSessionLabel,
  organizationEnabled,
  sessionCatalogRequestsEnabled = true,
  sessionGroupCatalog,
  sessionLiveStateEnabled = false,
  sortBy,
  groupByParent = false,
  sourceType,
  channelGroupingEnabled = false,
  ungroupedLabel,
  searchQuery = '',
  expanded: controlledExpanded,
  expansionRequest,
  temporarilyCollapsed = false,
  sessionDropProps,
  dragHandleProps,
  autoExpandKey,
  forceAutoExpand = false,
  onExpandedChange,
  renderSessions = true,
  renderSession,
  creations,
  detailed,
  pendingSession,
  mapSession,
  showSessionDetails = true,
  headerActions,
  overviewEnabled = false,
  overviewMenuOpen = false,
  overviewItems = DEFAULT_WORKSPACE_OVERVIEW_ITEMS,
  gitBranchWanted = false,
  sessionStats,
  onRenameGroup,
  onDeleteGroup,
  renameGroupLabel,
  deleteGroupLabel,
  groupActionsDisabled,
  excludePinned = false,
  limitSessions = true,
  activeSessionId,
  isSessionUnread,
  editingSessionId,
  editingSessionWorkspaceCwd,
  isPinnedSectionMember,
  onOpenPathLocally,
  onOpenTerminalLocally,
  onOpenGitDiff,
  onOpenCommit,
  onOpenGitPrs,
  onOpenGitWorktrees,
  onOpenOverviewItem,
  manageableOverviewItems,
  isTouchActions = false,
  onGroupMenuOpenChange,
  selectionToggle,
  foldWorking = false,
}: WorkspaceSectionProps) {
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const [groups, setGroups] = useState<DaemonSessionGroup[]>([]);
  const [channelCatalog, setChannelCatalog] = useState<{
    catalog: DaemonChannelTypeCatalog;
    snapshot: DaemonChannelsSnapshot;
  }>();
  const storageId = storageKey ?? workspace.id;
  const [internalExpanded, setInternalExpanded] = useState(() =>
    readWorkspaceExpanded(storageId),
  );
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Set<string>>(() =>
    readWorkspaceCollapsedGroupIds(storageId),
  );
  const [actionsVisible, setActionsVisible] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [visibleSessionCount, setVisibleSessionCount] = useState(
    SIDEBAR_SESSION_PREVIEW_LIMIT,
  );
  const [groupVisibleCounts, setGroupVisibleCounts] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());
  const setGroupVisibleCount = useCallback(
    (groupId: string, nextCount: number) => {
      setGroupVisibleCounts((current) => {
        const prev = current.get(groupId) ?? SIDEBAR_SESSION_PREVIEW_LIMIT;
        if (prev === nextCount) return current;
        const next = new Map(current);
        if (nextCount === SIDEBAR_SESSION_PREVIEW_LIMIT) next.delete(groupId);
        else next.set(groupId, nextCount);
        return next;
      });
    },
    [],
  );
  const [gitStatus, setGitStatus] = useState<DaemonWorkspaceGitStatus>();
  const fulfilledPendingSessions = useRef(new Set<string>());
  const channelCatalogLoadRequestId = useRef(0);
  const channelCatalogFailed = useRef(false);
  const sessionPollFailed = useRef(false);
  const { t } = useI18n();
  const expanded = controlledExpanded ?? internalExpanded;
  const headerExpanded = expanded && !temporarilyCollapsed;
  const readOnly = !workspace.primary && !workspace.trusted;
  const disabled = workspace.primary && !workspace.trusted;
  const headerSticky = headerExpanded && !hideHeader && !disabled;
  const searchActive = searchQuery.trim().length > 0;

  // Uncontrolled workspace rows restore the user's last choice.
  useEffect(() => {
    if (controlledExpanded === undefined) {
      setInternalExpanded(readWorkspaceExpanded(storageId));
    }
  }, [controlledExpanded, storageId]);

  useEffect(() => {
    if (!expansionRequest || controlledExpanded !== undefined) return;
    setInternalExpanded(expansionRequest.expanded);
    setVisibleSessionCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    setGroupVisibleCounts((current) =>
      current.size === 0 ? current : new Map(),
    );
    writeWorkspaceExpanded(storageId, expansionRequest.expanded);
  }, [expansionRequest, controlledExpanded, storageId]);

  useEffect(() => {
    // The five-row preview is scoped per source; reset the expanded count
    // when the section collapses or the source changes.
    setVisibleSessionCount(SIDEBAR_SESSION_PREVIEW_LIMIT);
    setGroupVisibleCounts((current) =>
      current.size === 0 ? current : new Map(),
    );
  }, [expanded, sourceType]);

  // The render site keys this component by workspace id, so an id change
  // always remounts and the lazy useState initializer re-reads storage.
  useEffect(() => {
    writeWorkspaceCollapsedGroupIds(storageId, collapsedGroupIds);
  }, [collapsedGroupIds, storageId]);

  useEffect(() => {
    if (
      controlledExpanded === undefined &&
      autoExpandKey &&
      (forceAutoExpand || !hasWorkspaceExpansionPreference(storageId))
    ) {
      setInternalExpanded(true);
    }
  }, [autoExpandKey, controlledExpanded, forceAutoExpand, storageId]);

  const sessionsEnabled = renderSessions && !disabled;
  const sessionsVisible = expanded || Boolean(searchQuery.trim());
  const sessionsQuery = useMemo<SessionCatalogQuery>(
    () => ({
      routeKind: 'qualified',
      workspaceCwd: workspace.cwd,
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active',
        ...(groupByParent ? { groupByParent: true } : {}),
        ...(sortBy !== undefined ? { sortBy } : {}),
        ...(sourceType ? { sourceType } : {}),
        ...(organizationEnabled
          ? { view: 'organized' as const, group: 'all' }
          : {}),
      },
    }),
    [organizationEnabled, sortBy, sourceType, workspace.cwd, groupByParent],
  );
  const sessionsResult = useSessionCatalogQuery(client, sessionsQuery, {
    autoLoad: sessionCatalogRequestsEnabled && !sessionLiveStateEnabled,
    enabled: sessionsEnabled && sessionsVisible,
    ...(sessionCatalogRequestsEnabled &&
    sessionsVisible &&
    !readOnly &&
    !sessionLiveStateEnabled
      ? { pollIntervalMs: 10_000 }
      : {}),
  });
  const {
    page: sessionsPage,
    reload: reloadSessions,
    stale: sessionsStale,
    loading: sessionsLoading,
  } = sessionsResult;
  const sessionsActive = sessionsEnabled && sessionsVisible;
  const pagedWorkspaceSessions = useWorkspaceSessionPages({
    client,
    query: sessionsQuery,
    firstPageSessions: sessionsResult.sessions,
    firstPageNextCursor: sessionsResult.nextCursor,
    firstPageLoading: sessionsLoading || sessionsStale,
    enabled: sessionsActive,
    scopeKey: `${workspace.cwd}\0${groupByParent}\0${sortBy ?? ''}\0${sourceType ?? ''}\0${organizationEnabled ? 'org' : 'raw'}`,
    reloadToken,
    flat: readOnly,
    hidePinned: excludePinned,
    groupedReveal: {
      getSections: () => [
        ...(channelGroupEntries ?? []).map((entry) => ({
          id: entry.group.id,
          sessions: entry.group.sessions,
        })),
        ...(groupedColorEntries ?? []).map((entry) => ({
          id: entry.id,
          sessions: entry.sessions,
        })),
        ...(groupedSectionEntries ?? []).map((entry) => ({
          id: `group:${entry.group.id}`,
          sessions: entry.sessions,
        })),
        ...(groupedSessions?.scheduledSections ?? []).map((section) => ({
          id: section.id,
          sessions: section.sessions,
        })),
        ...(groupedSessions && ungroupedPreview
          ? [{ id: 'ungrouped', sessions: groupedSessions.ungrouped }]
          : []),
      ],
      setVisibleCounts: setGroupVisibleCounts,
    },
  });
  const previousSessionsActiveRef = useRef(sessionsActive);
  const previousReadOnlyRef = useRef(readOnly);
  useEffect(() => {
    const wasActive = previousSessionsActiveRef.current;
    const wasReadOnly = previousReadOnlyRef.current;
    previousSessionsActiveRef.current = sessionsActive;
    previousReadOnlyRef.current = readOnly;
    if (
      available &&
      sessionCatalogRequestsEnabled &&
      !sessionLiveStateEnabled &&
      sessionsActive &&
      (!wasActive || wasReadOnly !== readOnly) &&
      sessionsPage &&
      !sessionsStale
    ) {
      void reloadSessions().catch(() => undefined);
    }
  }, [
    available,
    readOnly,
    reloadSessions,
    sessionCatalogRequestsEnabled,
    sessionLiveStateEnabled,
    sessionsActive,
    sessionsPage,
    sessionsStale,
  ]);
  const { sessions, pending, local } = useWorkspaceCreations(
    sessionsEnabled ? creations : undefined,
    workspace.cwd,
    sourceType,
    pagedWorkspaceSessions.sessions,
    detailed,
    isTouchActions,
  );
  const loadError =
    Boolean(sessionsResult.error) || (!available && !sessionsPage);

  useEffect(() => {
    if (!sessionsResult.error) {
      sessionPollFailed.current = false;
      return;
    }
    if (
      !available ||
      isDaemonUnavailableError(sessionsResult.error) ||
      sessionPollFailed.current
    )
      return;
    sessionPollFailed.current = true;
    console.warn(
      `[WorkspaceSection] session poll failed for ${workspace.cwd}:`,
      sessionsResult.error,
    );
  }, [available, sessionsResult.error, workspace.cwd]);

  useEffect(() => {
    if (
      !renderSessions ||
      disabled ||
      !organizationEnabled ||
      channelGroupingEnabled
    ) {
      setGroups([]);
      return;
    }
    if (!available || !sessionCatalogRequestsEnabled) return;
    if (sessionLiveStateEnabled) {
      // Live-state owns group freshness here; while its catalog is pending
      // there is no valid group data, so clear rather than render stale.
      setGroups(sessionGroupCatalog?.groups ?? []);
      return;
    }
    let cancelled = false;
    void client
      .workspaceByCwd(workspace.cwd)
      .listSessionGroups()
      .then((catalog) => {
        if (!cancelled) setGroups(catalog.groups);
      })
      .catch((err: unknown) => {
        if (
          isDaemonUnavailableError(err) ||
          (availability && availability.getSnapshot() !== 'available')
        )
          return;
        console.warn('[WorkspaceSection] group catalog load failed:', err);
      });
    return () => {
      cancelled = true;
    };
  }, [
    availability,
    available,
    channelGroupingEnabled,
    client,
    disabled,
    organizationEnabled,
    reloadToken,
    renderSessions,
    sessionCatalogRequestsEnabled,
    sessionGroupCatalog,
    sessionLiveStateEnabled,
    workspace.cwd,
  ]);

  const loadChannelCatalog = useCallback(async () => {
    if (
      !available ||
      disabled ||
      readOnly ||
      !channelGroupingEnabled ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    const requestId = ++channelCatalogLoadRequestId.current;
    try {
      const workspaceClient = client.workspaceByCwd(workspace.cwd);
      const [catalog, snapshot] = await Promise.all([
        workspaceClient.workspaceChannelTypes(),
        workspaceClient.workspaceChannels(),
      ]);
      if (requestId === channelCatalogLoadRequestId.current) {
        channelCatalogFailed.current = false;
        setChannelCatalog({ catalog, snapshot });
      }
    } catch (err) {
      // Keep the last known catalog across a transient failure; the next
      // poll tick retries.
      if (
        isDaemonUnavailableError(err) ||
        (availability && availability.getSnapshot() !== 'available') ||
        channelCatalogFailed.current
      )
        return;
      channelCatalogFailed.current = true;
      console.warn('[WorkspaceSection] channel catalog load failed:', err);
    }
  }, [
    availability,
    available,
    channelGroupingEnabled,
    client,
    disabled,
    readOnly,
    workspace.cwd,
  ]);

  useEffect(() => {
    if (!renderSessions || disabled || readOnly || !channelGroupingEnabled) {
      channelCatalogLoadRequestId.current += 1;
      setChannelCatalog(undefined);
      return;
    }
    if (!available || (!expanded && !searchActive)) return;
    void loadChannelCatalog();
    // The catalog rides its own tick so instances added or removed while a
    // section is expanded reach the grouping logic without a collapse cycle.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void loadChannelCatalog();
    }, 10_000);
    return () => clearInterval(timer);
  }, [
    available,
    channelGroupingEnabled,
    disabled,
    expanded,
    loadChannelCatalog,
    readOnly,
    reloadToken,
    renderSessions,
    searchActive,
  ]);

  // Undefined when `cwd` is not a real path (synthetic fallback workspace), so
  // the poll — which qualifies the route with the cwd — is skipped entirely.
  const gitPollCwd = isAbsolutePath(workspace.cwd) ? workspace.cwd : undefined;
  const gitStatusEnabled =
    (overviewEnabled && detailsOpen) || (gitBranchWanted && overviewMenuOpen);

  // Log a poll failure only on the success→failure transition, not on every
  // 60s/focus tick, so an unreachable workspace doesn't spam a long-lived tab.
  const gitPollFailed = useRef(false);
  const gitPollGeneration = useRef(0);
  // In-flight reads are discarded only when the poll target changes. A
  // consumer closing keeps the read alive so its snapshot is retained for the
  // next open instead of being thrown away mid-flight.
  const gitPollTargetRef = useRef<
    | {
        client: DaemonClient;
        cwd: string | undefined;
        trusted: boolean;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    gitPollTargetRef.current = {
      client,
      cwd: gitPollCwd,
      trusted: workspace.trusted,
    };
  }, [client, gitPollCwd, workspace.trusted]);
  const loadGitStatus = useCallback(async () => {
    if (
      !available ||
      !gitStatusEnabled ||
      !workspace.trusted ||
      !gitPollCwd ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    const generation = ++gitPollGeneration.current;
    const target = { client, cwd: gitPollCwd, trusted: workspace.trusted };
    const isCurrent = () => {
      const latest = gitPollTargetRef.current;
      return (
        generation === gitPollGeneration.current &&
        latest?.client === target.client &&
        latest?.cwd === target.cwd &&
        latest?.trusted === target.trusted
      );
    };
    try {
      // The hover summary has no SSE fill-in path, so always request fresh counts.
      const status = await client
        .workspaceByCwd(gitPollCwd)
        .workspaceGit({ wait: true });
      if (!isCurrent()) return;
      gitPollFailed.current = false;
      setGitStatus((current) => retainComputedTreeSummary(current, status));
    } catch (err) {
      if (
        !isCurrent() ||
        isDaemonUnavailableError(err) ||
        (availability && availability.getSnapshot() !== 'available')
      )
        return;
      // Keep the last known status on a transient failure so a brief network
      // or daemon blip doesn't blank the summary for a whole poll interval; log
      // only on the success→failure transition.
      if (!gitPollFailed.current) {
        console.warn('[WorkspaceSection] git status poll failed:', err);
        gitPollFailed.current = true;
      }
    }
  }, [
    availability,
    available,
    client,
    gitPollCwd,
    gitStatusEnabled,
    workspace.trusted,
  ]);

  // Poll only while the hover summary or a Git-dependent menu is visible.
  useEffect(() => {
    if (!workspace.trusted || !gitPollCwd) {
      setGitStatus(undefined);
      return;
    }
    if (
      !available ||
      !gitStatusEnabled ||
      (availability && availability.getSnapshot() !== 'available')
    )
      return;
    const cancelSeed = seedWorkspaceGitStatus(client, gitPollCwd, setGitStatus);
    void loadGitStatus();
    const onFocus = () => void loadGitStatus();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadGitStatus();
    }, 60_000);
    return () => {
      cancelSeed();
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [
    availability,
    available,
    client,
    gitPollCwd,
    gitStatusEnabled,
    loadGitStatus,
    reloadToken,
    workspace.trusted,
  ]);

  // The hover details popover under the default header and the header
  // actions (the menu's live counts) are the snapshot's consumers; a custom
  // header without wired actions fetches nothing.
  const overviewConsumed =
    overviewEnabled &&
    !disabled &&
    ((!renderHeader && detailsOpen) ||
      (Boolean(headerActions) && overviewMenuOpen));
  const readableOverviewItems = workspace.trusted
    ? overviewItems
    : overviewItems.filter((item) => item === 'hooks');
  const { overview } = useWorkspaceOverview(client, gitPollCwd, {
    enabled: overviewConsumed,
    items: readableOverviewItems,
    reloadToken,
  });
  // Keep the last snapshot while consumers are closed so reopening can show
  // counts before the fresh read completes.
  const [retainedOverview, setRetainedOverview] =
    useState<WorkspaceOverviewSnapshot>();
  useEffect(() => {
    if (overview) setRetainedOverview(overview);
  }, [overview]);
  const snapshot = overview ?? retainedOverview;
  const visibleOverview =
    !workspace.trusted && snapshot
      ? snapshot.hooks
        ? { hooks: snapshot.hooks, fetchedAt: snapshot.fetchedAt }
        : undefined
      : snapshot;
  const liveStats = useMemo<WorkspaceSessionStats | undefined>(() => {
    if (!overviewEnabled) return undefined;
    if (sessionStats) return sessionStats;
    if (!sessionsEnabled || sessionsPage === undefined) return undefined;
    return summarizeSessions(
      sessions,
      // Either more pages follow, or the daemon capped its scan and marked
      // the page a lower bound.
      Boolean(pagedWorkspaceSessions.nextCursor) ||
        sessionsResult.truncated === true,
    );
  }, [
    overviewEnabled,
    sessionStats,
    sessions,
    sessionsEnabled,
    sessionsPage,
    pagedWorkspaceSessions.nextCursor,
    sessionsResult.truncated,
  ]);
  // Collapsing a row disables its catalog query, so keep the last counts the
  // row computed: the hover popover keeps telling how busy the workspace is
  // without paying for a subscription it no longer lists. While the query is
  // active
  // a missing page is a fetch in progress (a source switch swapped the query
  // key), and stale counts above an empty list would mislead — show none.
  // The retained value is tagged with the source it was computed for: a
  // global source switch while the row is collapsed must not keep showing
  // the previous source's numbers.
  const [retained, setRetained] = useState<{
    stats: WorkspaceSessionStats;
    sourceType: string | undefined;
  }>();
  useEffect(() => {
    if (liveStats) setRetained({ stats: liveStats, sourceType });
  }, [liveStats, sourceType]);
  const retainedStats =
    retained && retained.sourceType === sourceType ? retained.stats : undefined;
  const stats =
    overviewEnabled && sessionStats !== null
      ? (liveStats ?? (sessionsActive ? undefined : retainedStats))
      : undefined;

  // Order-insensitive membership key: poll-driven catalog updates change
  // it only when the session-id set actually changes, so externally
  // deleted/archived sessions invalidate content-search hits the same way
  // local-handler token bumps do (without re-firing on every poll tick).
  const sessionMembershipKey = useMemo(
    () =>
      sessions
        .map((session) => session.sessionId)
        .sort()
        .join('|'),
    [sessions],
  );
  const pendingSessionMatched = Boolean(
    pendingSession &&
      sessions.some(
        (session) =>
          (pendingSession.sessionId !== undefined &&
            session.sessionId === pendingSession.sessionId) ||
          (pendingSession.sourceId !== undefined &&
            session.sourceId === pendingSession.sourceId),
      ),
  );
  useEffect(() => {
    if (!pendingSession) fulfilledPendingSessions.current.clear();
    else if (pendingSessionMatched)
      fulfilledPendingSessions.current.add(pendingSession.key);
  }, [pendingSession, pendingSessionMatched]);
  const contentSearchHits = useSessionContentSearch(
    sessionsEnabled ? client : undefined,
    workspace.cwd,
    searchQuery,
    `${reloadToken}:${sessionMembershipKey}`,
  );
  const scopedSessions = useMemo(
    () =>
      sessions
        .filter((session) => !session.scheduledTaskPending)
        .map((session) => mapSession?.(session) ?? session),
    [mapSession, sessions],
  );
  const rawSearchedSessions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return orderSessionFamilies(scopedSessions, sortBy);
    const localMatches = scopedSessions.filter((session) => {
      const label = (session.displayName || '').toLowerCase();
      return (
        label.includes(query) ||
        session.sessionId.toLowerCase().includes(query) ||
        sessionMatchesGitQuery(session, query)
      );
    });
    // Merge daemon transcript-content hits into the local fast-path
    // matches (shared with WebShellSidebar's copy — see sessionSearch).
    return orderSessionFamilies(
      mergeSessionContentHits(
        scopedSessions,
        localMatches,
        contentSearchHits,
        sourceType,
        mapSession,
      ),
      sortBy,
      true,
    );
  }, [
    contentSearchHits,
    mapSession,
    scopedSessions,
    searchQuery,
    sourceType,
    sortBy,
  ]);
  const { orderedSessions: searchedSessions, anchorRef: sessionListRef } =
    useSidebarOrderFreeze(rawSearchedSessions, {
      resetKey: `${workspace.cwd}\0${sourceType ?? ''}\0${sortBy ?? ''}\0${reloadToken}`,
      disabled: searchActive || sortBy === 'createdAt' || !renderSessions,
    });
  const stackPageSessions = useMemo(() => {
    const ids = new Set(scopedSessions.map((session) => session.sessionId));
    const extras = searchedSessions.filter(
      (session) => !ids.has(session.sessionId),
    );
    return extras.length === 0
      ? scopedSessions
      : [...scopedSessions, ...extras];
  }, [scopedSessions, searchedSessions]);
  const renderSessionWithSnippet = (
    session: DaemonSessionSummary,
    tree?: SessionTreeRenderOptions,
    taskLabel?: string,
  ) =>
    renderSession(session, {
      stackPageSessions,
      // Explicit options override renderSessionRow's guarded default, so
      // gate the lookup on an active query the same way.
      searchSnippet: searchQuery.trim()
        ? contentSearchHits.get(session.sessionId)?.snippet
        : undefined,
      ...(tree ? { tree } : {}),
      ...(taskLabel ? { taskLabel } : {}),
    });
  const visibleSessions = useMemo(() => {
    if (!excludePinned) return searchedSessions;
    // A pinned content-search hit the loaded catalog doesn't carry must
    // stay visible: loaded pinned rows render via their Pinned section /
    // group buckets, but that path never sees ghost hits (R2-2). Unless
    // the Pinned section DOES carry it — pinned rows have one owner (R4-1).
    const catalogIds = new Set(sessions.map((session) => session.sessionId));
    return searchedSessions.filter(
      (session) =>
        !session.isPinned ||
        (contentSearchHits.has(session.sessionId) &&
          !catalogIds.has(session.sessionId) &&
          !isPinnedSectionMember?.(session)),
    );
  }, [
    contentSearchHits,
    excludePinned,
    isPinnedSectionMember,
    searchedSessions,
    sessions,
  ]);
  // Same rule the sidebar applies to its own catalog: an open rename keeps
  // its row mounted when a refresh reorders other sessions ahead of it. The
  // shared index test is measured in whichever sequence the caller slices:
  // group sections pass the raw catalog against the fixed preview bound (their
  // expansion count lives inside SessionGroupSection), while the flat list
  // passes rendered tree rows against its live visible count below.
  const editingSessionIdForWorkspace =
    editingSessionId !== undefined &&
    (editingSessionWorkspaceCwd === undefined ||
      editingSessionWorkspaceCwd === workspace.cwd)
      ? editingSessionId
      : undefined;

  const sessionTree = useSessionTree(
    storageId,
    searchedSessions,
    searchActive,
    {
      activeSessionId,
      editingSessionId: editingSessionIdForWorkspace,
      isTouchActions,
      isSessionUnread,
      stackPageSessions,
    },
  );
  const buildSessionTreeRows = (
    treeSessions: readonly DaemonSessionSummary[],
    {
      runsAsRoots = false,
      taskLabel,
      continuationByRun,
    }: {
      runsAsRoots?: boolean;
      taskLabel?: string;
      continuationByRun?: ReadonlyMap<string, number>;
    } = {},
  ) =>
    buildSessionTreeSection(
      runsAsRoots
        ? withScheduledTaskRoots(sessionTree, continuationByRun)
        : sessionTree,
      treeSessions,
      (row, tree) => renderSessionWithSnippet(row.session, tree, taskLabel),
    );
  const renderReadOnlySessionRow = (session: DaemonSessionSummary) => {
    const label = getSessionLabel(session, untitledSessionLabel);
    // The body text stays the label; the id lives in the accessible name so
    // two untitled rows are not announced identically.
    const accessibleLabel = session.displayName?.trim()
      ? `${label}. ${trustToOpenLabel}`
      : `${label} (${session.sessionId.slice(0, 8)}). ${trustToOpenLabel}`;
    const stamp = sessionSortStamp(session, sortBy);
    const row = (
      <div
        key={session.sessionId}
        className={styles.sessionItemReadOnly}
        role="note"
        aria-label={accessibleLabel}
        onMouseEnter={(event) => measureSessionTitleScroll(event.currentTarget)}
      >
        <span className={styles.sessionName} data-web-shell-session-title>
          <span className={styles.sessionNameInner}>{label}</span>
        </span>
      </div>
    );
    return showSessionDetails ? (
      <SessionDetailsTooltip
        key={session.sessionId}
        session={session}
        label={label}
        time={stamp ? formatDateTime(stamp) : ''}
        completedUnread={false}
        readOnly
      >
        {row}
      </SessionDetailsTooltip>
    ) : (
      row
    );
  };
  const isEditingSessionRow = useMemo(
    () =>
      editingSessionIdForWorkspace
        ? (session: DaemonSessionSummary) =>
            session.sessionId === editingSessionIdForWorkspace
        : undefined,
    [editingSessionIdForWorkspace],
  );
  const isGroupExpanded = (
    id: string,
    sessions: readonly DaemonSessionSummary[],
  ): boolean =>
    isSessionSectionExpanded(collapsedGroupIds, id) ||
    Boolean(
      isEditingSessionRow &&
        sessions.some((session) => isEditingSessionRow(session)),
    );
  const workingFoldActive =
    Boolean(foldWorking) && !readOnly && !selectionToggle;
  const workingPartitionOptions = useMemo(
    () => ({
      enabled: workingFoldActive,
      isCurrentSession: activeSessionId
        ? (session: DaemonSessionSummary) =>
            session.sessionId === activeSessionId
        : undefined,
      isSessionUnread,
      isPinnedSession: isPinnedSectionMember,
      isEditingSession: isEditingSessionRow,
    }),
    [
      activeSessionId,
      isEditingSessionRow,
      isPinnedSectionMember,
      isSessionUnread,
      workingFoldActive,
    ],
  );
  const searchedPartition = useMemo(
    () => partitionWorkingSessions(searchedSessions, workingPartitionOptions),
    [searchedSessions, workingPartitionOptions],
  );
  const visibleSessionIds = useMemo(
    () => new Set(visibleSessions.map((session) => session.sessionId)),
    [visibleSessions],
  );
  const visibleActiveSessions = useMemo(
    () =>
      searchedPartition.active.filter((session) =>
        visibleSessionIds.has(session.sessionId),
      ),
    [searchedPartition.active, visibleSessionIds],
  );
  // Untrusted secondary workspaces render their own read-only rows, which have
  // no hover actions and no chevron, so they keep the flat list.
  const directTreeRows = readOnly
    ? visibleActiveSessions.map((session) => ({
        session,
        depth: 0 as const,
        childCount: 0,
        expanded: false,
        isLastChild: false,
        childStatus: null,
      }))
    : sessionTree.buildRows(visibleActiveSessions);
  const directPreview = resolveSessionTreePreview({
    rows: directTreeRows,
    baseRootLimit: visibleSessionCount,
    activeSessionId,
    focusedSessionId: sessionTree.focusedSessionId ?? undefined,
    menuAnchorSessionId: sessionTree.menuAnchorSessionId ?? undefined,
    canLimit: limitSessions && !searchActive,
    isEditingSession: isEditingSessionRow,
  });
  const directRootCount = directPreview.rootCount;
  const directSessions = directPreview.displayedRows;

  const groupedSessions = useMemo(() => {
    // The grouped branch has no trust gate of its own; untrusted secondary
    // workspaces keep the flat branch's read-only "trust to open" rows.
    if (channelGroupingEnabled || readOnly) return null;
    const { colorSections, remainingSessions } = partitionSessionsByColor(
      searchedPartition.active,
      organizationEnabled,
    );
    const assigned = new Set<string>();
    colorSections.forEach((section) => {
      section.sessions.forEach((session) => assigned.add(session.sessionId));
    });
    const sections = organizationEnabled
      ? groups.map((group) => {
          // Group sections derive from the search-filtered list, not the
          // pinned-filtered one: pinned members are lifted into the Pinned
          // section, but dropping them here rendered a group whose members are
          // all pinned as `· 0`, indistinguishable from lost memberships
          // (#10391).
          const items = remainingSessions.filter(
            (session) => session.groupId === group.id,
          );
          items.forEach((session) => assigned.add(session.sessionId));
          return { group, sessions: items };
        })
      : [];
    const { scheduledSections } = partitionScheduledTaskSessions(
      remainingSessions.filter((session) => !assigned.has(session.sessionId)),
      [...colorSections, ...sections],
    );
    for (const section of [
      ...colorSections,
      ...sections,
      ...scheduledSections,
    ]) {
      for (const session of section.sessions) assigned.add(session.sessionId);
    }
    if (
      colorSections.length === 0 &&
      sections.length === 0 &&
      scheduledSections.length === 0
    ) {
      return null;
    }
    return {
      colorSections,
      sections,
      scheduledSections,
      hideUngroupedHeader: colorSections.length === 0 && sections.length === 0,
      // Pinned sessions without a group stay Pinned-section-only; they never
      // spill into Ungrouped.
      ungrouped: visibleActiveSessions.filter(
        (session) => !assigned.has(session.sessionId),
      ),
    };
  }, [
    channelGroupingEnabled,
    groups,
    organizationEnabled,
    readOnly,
    searchedPartition.active,
    visibleActiveSessions,
  ]);

  const ungroupedTree = groupedSessions
    ? buildSessionTreeRows(groupedSessions.ungrouped)
    : undefined;

  const channelSessionGroups = useMemo(
    () =>
      channelGroupingEnabled && channelCatalog
        ? groupSessionsByChannelType(
            visibleActiveSessions,
            channelCatalog.catalog,
            channelCatalog.snapshot.instances,
            t('sidebar.channelType.other'),
          )
        : null,
    [channelCatalog, channelGroupingEnabled, t, visibleActiveSessions],
  );
  const rendersSessionBody =
    renderSessions && (expanded || searchActive) && !loadError;

  const workingTree =
    rendersSessionBody && searchedPartition.working.length > 0
      ? buildSessionTreeRows(searchedPartition.working)
      : null;

  const resolveGroupTreePreview = (
    groupKey: string,
    rows: ReturnType<typeof sessionTree.buildRows>,
  ) =>
    resolveSessionTreePreview({
      rows,
      baseRootLimit:
        groupVisibleCounts.get(groupKey) ?? SIDEBAR_SESSION_PREVIEW_LIMIT,
      activeSessionId,
      focusedSessionId: sessionTree.focusedSessionId ?? undefined,
      menuAnchorSessionId: sessionTree.menuAnchorSessionId ?? undefined,
      canLimit: limitSessions && !searchActive,
      isEditingSession: isEditingSessionRow,
    });

  const channelGroupEntries =
    rendersSessionBody && channelSessionGroups
      ? channelSessionGroups.map((group) => {
          const tree = buildSessionTreeRows(group.sessions);
          const preview = resolveGroupTreePreview(group.id, tree.rows);
          return {
            group,
            tree,
            preview,
            groupLimited:
              limitSessions && !searchActive && !preview.editingBeyondBound,
          };
        })
      : null;

  const buildOrganizedGroup = (
    key: string,
    sessions: readonly DaemonSessionSummary[],
  ) => {
    const { hint, continuationByRun } = groupedScheduledTaskWaiting(
      sessions,
      t,
    );
    const tree = buildSessionTreeRows(sessions, {
      runsAsRoots: true,
      continuationByRun,
    });
    const preview = resolveGroupTreePreview(key, tree.rows);
    return {
      sessions,
      tree,
      hint,
      preview,
      groupLimited:
        limitSessions && !searchActive && !preview.editingBeyondBound,
    };
  };

  const groupedColorEntries =
    rendersSessionBody && groupedSessions && !channelGroupingEnabled
      ? groupedSessions.colorSections.map(({ id, color, sessions }) => ({
          id,
          color,
          ...buildOrganizedGroup(id, sessions),
        }))
      : null;

  const groupedSectionEntries =
    rendersSessionBody && groupedSessions && !channelGroupingEnabled
      ? groupedSessions.sections.map(({ group, sessions }) => ({
          group,
          ...buildOrganizedGroup(`group:${group.id}`, sessions),
        }))
      : null;

  const groupedScheduledEntries =
    rendersSessionBody && groupedSessions
      ? groupedSessions.scheduledSections.map((section) => {
          const tree = buildSessionTreeRows(section.sessions, {
            runsAsRoots: true,
            taskLabel: section.label,
          });
          const preview = resolveGroupTreePreview(section.id, tree.rows);
          return {
            ...section,
            tree,
            preview,
            // A search keeps its matches in view even in a folded task.
            expanded:
              searchActive || isGroupExpanded(section.id, section.sessions),
            groupLimited:
              limitSessions && !searchActive && !preview.editingBeyondBound,
          };
        })
      : null;

  const ungroupedPreview = ungroupedTree
    ? resolveGroupTreePreview('ungrouped', ungroupedTree.rows)
    : undefined;

  const visibleSelectionCandidates = (() => {
    if (!selectionToggle || disabled || readOnly) return [];
    let raw: readonly DaemonSessionSummary[];
    if (selectionToggle.sessionsOverride !== undefined) {
      raw = selectionToggle.sessionsOverride;
    } else if (
      !renderSessions ||
      (!expanded && !searchActive) ||
      temporarilyCollapsed ||
      loadError
    ) {
      raw = [];
    } else if (channelGroupEntries) {
      const collected: DaemonSessionSummary[] = [];
      for (const { group, preview } of channelGroupEntries) {
        if (!isGroupExpanded(group.id, group.sessions)) continue;
        for (const row of preview.displayedRows) collected.push(row.session);
      }
      raw = collected;
    } else if (groupedSessions && groupedSectionEntries) {
      const collected: DaemonSessionSummary[] = [];
      for (const { id, sessions, preview } of groupedColorEntries ?? []) {
        if (!isGroupExpanded(id, sessions)) continue;
        for (const row of preview.displayedRows) collected.push(row.session);
      }
      for (const { group, sessions, preview } of groupedSectionEntries) {
        if (!isGroupExpanded(group.id, sessions)) continue;
        for (const row of preview.displayedRows) collected.push(row.session);
      }
      if (
        ungroupedPreview &&
        (groupedSessions.hideUngroupedHeader ||
          isGroupExpanded('ungrouped', groupedSessions.ungrouped))
      ) {
        for (const row of ungroupedPreview.displayedRows) {
          collected.push(row.session);
        }
      }
      for (const { expanded, preview } of groupedScheduledEntries ?? []) {
        if (!expanded) continue;
        for (const row of preview.displayedRows) collected.push(row.session);
      }
      raw = collected;
    } else {
      raw = directSessions.map((row) => row.session);
    }

    const deduped: DaemonSessionSummary[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (seen.has(item.sessionId)) continue;
      seen.add(item.sessionId);
      const scoped =
        item.workspaceCwd === workspace.cwd
          ? item
          : { ...item, workspaceCwd: workspace.cwd };
      // Pinned sessions stay protected from workspace-wide Select all even when
      // a named group renders its pinned members inline (#10391).
      if (scoped.isPinned) continue;
      deduped.push(scoped);
    }
    return deduped;
  })();

  const selectableVisibleSessions = selectionToggle
    ? visibleSelectionCandidates.filter((session) =>
        selectionToggle.isSelectable(session),
      )
    : [];
  const selectedVisibleSessions = selectionToggle
    ? visibleSelectionCandidates.filter((session) =>
        selectionToggle.isSelected(session),
      )
    : [];
  const hasVisibleSelectionAction =
    selectableVisibleSessions.length > 0 || selectedVisibleSessions.length > 0;
  const allVisibleSelected =
    selectableVisibleSessions.length > 0
      ? selectableVisibleSessions.every((session) =>
          selectionToggle!.isSelected(session),
        )
      : selectedVisibleSessions.length > 0;

  const applyExpanded = (nextExpanded: boolean) => {
    if (disabled) return;
    setInternalExpanded(nextExpanded);
    if (controlledExpanded === undefined) {
      writeWorkspaceExpanded(storageId, nextExpanded);
    }
    onExpandedChange?.(nextExpanded);
  };
  const toggleExpanded = () => applyExpanded(!expanded);

  const renderDefaultHeader = (open: boolean) => (
    <>
      <span className={cx(styles.chevron, open && styles.chevronOpen)}>
        <WorkspaceFolderIcon open={open} remote={remote || !!workspace.ssh} />
      </span>
      <span className={styles.headerContent}>
        <span
          className={styles.name}
          title={
            workspace.ssh ? sshWorkspaceLabel(workspace.ssh) : workspace.cwd
          }
        >
          {workspaceLabel(workspace)}
        </span>
        {executionLabel && (
          <span className={styles.badge}>{executionLabel}</span>
        )}
      </span>
      {!workspace.trusted && (
        <span className={styles.badge}>{untrustedLabel}</span>
      )}
      {readOnly && <span className={styles.badge}>{readOnlyLabel}</span>}
    </>
  );

  const headerActionsNode = selectionToggle ? (
    hasVisibleSelectionAction ? (
      <button
        className={styles.selectionToggle}
        type="button"
        disabled={selectionToggle.disabled}
        aria-label={
          allVisibleSelected
            ? selectionToggle.deselectAllAriaLabel
            : selectionToggle.selectAllAriaLabel
        }
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          selectionToggle.onToggleAll(
            allVisibleSelected
              ? selectedVisibleSessions
              : selectableVisibleSessions,
            !allVisibleSelected,
          );
        }}
      >
        {allVisibleSelected
          ? selectionToggle.deselectAllLabel
          : selectionToggle.selectAllLabel}
      </button>
    ) : null
  ) : (
    headerActions?.(actionsVisible, {
      overview: visibleOverview,
      gitBranch: gitStatus?.branch,
      gitStatus,
    })
  );

  const wrapHeader =
    hideHeader || !overviewEnabled || renderHeader || disabled
      ? undefined
      : (headerRow: ReactElement) => (
          <WorkspaceDetailsTooltip
            label={workspaceLabel(workspace)}
            cwd={workspace.ssh ? sshWorkspaceLabel(workspace.ssh) : gitPollCwd}
            branch={gitStatus?.branch}
            gitStatus={gitStatus}
            sessions={stats}
            overview={visibleOverview}
            items={overviewItems}
            gitActions={
              // Untrusted workspaces have no git runtime, and a synthetic
              // fallback has no real cwd to scope the picker's routes with.
              onOpenGitDiff && workspace.trusted && gitPollCwd && !workspace.ssh
                ? {
                    BranchPickerPopover,
                    workspaceCwd: workspace.cwd,
                    onOpenDiff: () => onOpenGitDiff(workspace.cwd),
                    onOpenCommit: onOpenCommit
                      ? () => onOpenCommit(workspace.cwd)
                      : undefined,
                    onOpenPrs: onOpenGitPrs
                      ? () => onOpenGitPrs(workspace.cwd)
                      : undefined,
                    onOpenWorktrees: onOpenGitWorktrees
                      ? () => onOpenGitWorktrees(workspace.cwd)
                      : undefined,
                    onStatusRefreshed: (status) =>
                      setGitStatus((current) =>
                        retainComputedTreeSummary(current, status),
                      ),
                    onBranchChanged: () => void loadGitStatus(),
                  }
                : undefined
            }
            onOpenChange={setDetailsOpen}
            onOpenPathLocally={
              onOpenPathLocally &&
              gitPollCwd &&
              workspace.trusted &&
              !workspace.ssh
                ? () => onOpenPathLocally(workspace.cwd)
                : undefined
            }
            onOpenTerminalLocally={
              onOpenTerminalLocally &&
              gitPollCwd &&
              workspace.trusted &&
              !workspace.ssh
                ? () => onOpenTerminalLocally(workspace.cwd)
                : undefined
            }
            onOpenOverviewItem={
              onOpenOverviewItem &&
              gitPollCwd &&
              !workspace.ssh &&
              (workspace.trusted || manageableOverviewItems?.has('hooks'))
                ? (item) => onOpenOverviewItem(item, workspace.cwd)
                : undefined
            }
            manageableItems={manageableOverviewItems}
          >
            {headerRow}
          </WorkspaceDetailsTooltip>
        );

  // Group sections keep pinned members even when the pinned-filtered list
  // is empty, so the empty label only shows when the grouped view has
  // nothing to render either.
  const emptyCondition =
    visibleSessions.length === 0 &&
    !(
      groupedSessions &&
      (groupedSessions.colorSections.some(
        (section) => section.sessions.length > 0,
      ) ||
        groupedSessions.sections.some(
          (section) => section.sessions.length > 0,
        ) ||
        groupedSessions.scheduledSections.some(
          (section) => section.sessions.length > 0,
        ))
    );
  // A source switch or initial live-state catalog sync leaves sessionsPage
  // undefined until the first page settles; render an accessible skeleton
  // instead of a blank void or a flashed empty notice.
  const showsSkeleton =
    !loadError &&
    emptyCondition &&
    !pendingSession &&
    shouldShowWorkspaceSessionsSkeleton({
      hasPage: sessionsPage !== undefined,
      error: Boolean(loadError),
      loading: sessionsLoading,
      liveStateEnabled: sessionLiveStateEnabled,
      liveStateAvailable: available,
      catalogRequestsEnabled: sessionCatalogRequestsEnabled,
    });
  const canShowLoadMoreServerPage =
    !searchActive &&
    !loadError &&
    !showsSkeleton &&
    pagedWorkspaceSessions.hasMore;
  // A source switch swaps the query key; until the new source's page
  // settles there is no data yet, so the "no sessions" notice would flash
  // for a whole fetch round-trip.
  const showsEmpty =
    !loadError &&
    emptyCondition &&
    !canShowLoadMoreServerPage &&
    !pending &&
    !pendingSession &&
    !showsSkeleton &&
    !(sessionsLoading && sessionsPage === undefined);
  const showsDirectList =
    !loadError &&
    !emptyCondition &&
    !channelGroupEntries &&
    !(groupedSessions && groupedSectionEntries);
  const handleLoadMoreServerPage = useCallback(() => {
    const previousRootCount = directRootCount;
    const previousVisibleCount = directPreview.visibleCount;
    void pagedWorkspaceSessions.loadMore().then((result) => {
      if (showsDirectList && result.addedTopLevel > 0) {
        setVisibleSessionCount((count) =>
          Math.max(
            count,
            Math.max(previousRootCount, previousVisibleCount) +
              result.addedTopLevel,
          ),
        );
      }
    });
  }, [
    directPreview.visibleCount,
    directRootCount,
    pagedWorkspaceSessions,
    showsDirectList,
  ]);
  return (
    <WorkspaceGroup
      storageKey={storageId}
      expanded={expanded}
      onExpandedChange={applyExpanded}
      searchActive={searchActive}
      headerOpen={headerExpanded}
      disabled={disabled}
      hideHeader={hideHeader}
      renderHeader={renderHeader ?? renderDefaultHeader}
      headerActions={headerActionsNode}
      headerRowProps={{
        ...sessionDropProps,
        className: [
          isTouchActions && styles.headerRowTouch,
          renderSessions && headerSticky && styles.stickyHeader,
        ]
          .filter(Boolean)
          .join(' '),
        'data-web-shell-workspace-header-sticky':
          renderSessions && headerSticky ? '' : undefined,
        onClick: (event) => {
          if (event.target === event.currentTarget) toggleExpanded();
        },
        onMouseEnter: () => setActionsVisible(true),
        onMouseLeave: () => setActionsVisible(false),
        onFocus: () => setActionsVisible(true),
        onBlur: (event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            setActionsVisible(false);
          }
        },
      }}
      sectionProps={{
        'data-web-shell-workspace-section': '',
        className: [!renderSessions && headerSticky && styles.stickyHeader]
          .filter(Boolean)
          .join(' '),
        'data-web-shell-workspace-header-sticky':
          !renderSessions && headerSticky ? '' : undefined,
      }}
      dragHandleProps={dragHandleProps}
      wrapHeader={wrapHeader}
      renderBody={renderSessions}
      bodyHidden={temporarilyCollapsed}
      listRef={sessionListRef}
      listScope={
        searchActive || temporarilyCollapsed ? null : `${sourceType}:${sortBy}`
      }
      isEmpty={showsEmpty}
      emptyLabel={noSessionsLabel}
      emptyNode={
        hideHeader ? (
          <Empty className="gap-2 py-8">
            <EmptyMedia className="mb-0 text-muted-foreground/40">
              <InboxIcon size={40} strokeWidth={1} aria-hidden="true" />
            </EmptyMedia>
            <EmptyDescription className="text-xs">
              {noSessionsLabel}
            </EmptyDescription>
          </Empty>
        ) : undefined
      }
      showMore={
        showsDirectList &&
        directPreview.previewLimited &&
        !pagedWorkspaceSessions.loadMoreError
          ? {
              label: t('sidebar.showMoreSessions', {
                count: Math.min(
                  SIDEBAR_SESSION_EXPAND_STEP,
                  directRootCount - directPreview.visibleCount,
                ),
              }),
              onClick: () =>
                setVisibleSessionCount(
                  (count) =>
                    Math.max(count, directPreview.visibleCount) +
                    SIDEBAR_SESSION_EXPAND_STEP,
                ),
              className: sidebarStyles.showAllSessions,
            }
          : canShowLoadMoreServerPage
            ? {
                label: pagedWorkspaceSessions.loadingMore
                  ? t('sidebar.loadingMoreSessions')
                  : t('sidebar.loadMoreSessions'),
                onClick: handleLoadMoreServerPage,
                disabled: pagedWorkspaceSessions.loadingMore,
                className: sidebarStyles.showAllSessions,
              }
            : undefined
      }
      footer={
        !loadError &&
        !emptyCondition &&
        workingTree &&
        searchedPartition.workingRootCount > 0 ? (
          <WorkingSessionsFold
            scopeId={`ws:${storageId}`}
            count={searchedPartition.workingRootCount}
            itemCount={workingTree.rootCount}
            focusedRootIndex={workingTree.focusedRootIndex}
            forceExpanded={searchActive}
            limitSessions={limitSessions}
            renderChildren={(limit) => workingTree.renderNodes(limit)}
          />
        ) : undefined
      }
    >
      {pending}
      {pendingSession &&
      !pendingSessionMatched &&
      !fulfilledPendingSessions.current.has(pendingSession.key)
        ? pendingSession.node
        : null}
      {loadError ? (
        <>
          {visibleSessions
            .filter((row) => local.some((s) => s.sessionId === row.sessionId))
            .map((row) => renderSessionWithSnippet(row))}
          <div className={styles.error} role="status">
            {loadErrorLabel}
          </div>
        </>
      ) : emptyCondition ? (
        showsSkeleton ? (
          <WorkspaceSessionsSkeleton />
        ) : null
      ) : channelGroupEntries ? (
        <>
          {channelGroupEntries.map(({ group, tree, preview, groupLimited }) => (
            <SessionGroupSection
              id={group.id}
              key={group.id}
              label={group.label}
              count={tree.rootCount}
              itemCount={tree.rootCount}
              renderChildren={(limit) => tree.renderNodes(limit)}
              limitSessions={groupLimited}
              visibleCount={preview.visibleCount}
              onVisibleCountChange={(next) =>
                setGroupVisibleCount(group.id, next)
              }
              expanded={isGroupExpanded(group.id, group.sessions)}
              onToggle={() => {
                setCollapsedGroupIds((current) => {
                  const next = new Set(current);
                  if (next.has(group.id)) next.delete(group.id);
                  else next.add(group.id);
                  return next;
                });
              }}
            />
          ))}
        </>
      ) : groupedSessions && groupedSectionEntries ? (
        <>
          {(groupedColorEntries ?? []).map(
            ({ id, color, sessions, tree, hint, preview, groupLimited }) => (
              <SessionGroupSection
                id={id}
                key={`${id}:${sourceType ?? ''}`}
                label={t(`sidebar.groupColor.${color}`)}
                count={tree.rootCount}
                itemCount={tree.rootCount}
                renderChildren={(limit) => tree.renderNodes(limit)}
                limitSessions={groupLimited}
                visibleCount={preview.visibleCount}
                onVisibleCountChange={(next) => setGroupVisibleCount(id, next)}
                color={color}
                expanded={isGroupExpanded(id, sessions)}
                hint={hint}
                onToggle={() => {
                  setCollapsedGroupIds((current) => {
                    const next = new Set(current);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                    return next;
                  });
                }}
              />
            ),
          )}
          {groupedSectionEntries.map(
            ({ group, sessions, tree, hint, preview, groupLimited }) => {
              const groupKey = `group:${group.id}`;
              return (
                <SessionGroupSection
                  id={groupKey}
                  key={`${group.id}:${sourceType ?? ''}`}
                  label={group.name}
                  count={tree.rootCount}
                  itemCount={tree.rootCount}
                  renderChildren={(limit) => tree.renderNodes(limit)}
                  limitSessions={groupLimited}
                  visibleCount={preview.visibleCount}
                  onVisibleCountChange={(next) =>
                    setGroupVisibleCount(groupKey, next)
                  }
                  color={group.color}
                  expanded={isGroupExpanded(group.id, sessions)}
                  hint={hint}
                  onToggle={() => {
                    setCollapsedGroupIds((current) => {
                      const next = new Set(current);
                      if (next.has(group.id)) next.delete(group.id);
                      else next.add(group.id);
                      return next;
                    });
                  }}
                  onRename={
                    onRenameGroup
                      ? () => onRenameGroup(group, workspace.cwd)
                      : undefined
                  }
                  onDelete={
                    onDeleteGroup
                      ? () => onDeleteGroup(group, workspace.cwd)
                      : undefined
                  }
                  renameLabel={renameGroupLabel}
                  deleteLabel={deleteGroupLabel}
                  actionsDisabled={groupActionsDisabled}
                  isTouchActions={isTouchActions}
                  onMenuOpenChange={onGroupMenuOpenChange}
                />
              );
            },
          )}
          {groupedSessions.ungrouped.length > 0 &&
            ungroupedTree &&
            ungroupedPreview && (
              <SessionGroupSection
                key={`ungrouped:${sourceType ?? ''}`}
                id="ungrouped"
                label={ungroupedLabel}
                count={ungroupedTree.rootCount}
                itemCount={ungroupedTree.rootCount}
                renderChildren={(limit) => ungroupedTree.renderNodes(limit)}
                limitSessions={
                  limitSessions &&
                  !searchActive &&
                  !ungroupedPreview.editingBeyondBound
                }
                visibleCount={ungroupedPreview.visibleCount}
                onVisibleCountChange={(next) =>
                  setGroupVisibleCount('ungrouped', next)
                }
                hideHeader={groupedSessions.hideUngroupedHeader}
                expanded={
                  groupedSessions.hideUngroupedHeader ||
                  isGroupExpanded('ungrouped', groupedSessions.ungrouped)
                }
                onToggle={() => {
                  setCollapsedGroupIds((current) => {
                    const next = new Set(current);
                    if (next.has('ungrouped')) next.delete('ungrouped');
                    else next.add('ungrouped');
                    return next;
                  });
                }}
              />
            )}
          {(groupedScheduledEntries ?? []).map(
            ({
              id,
              label,
              sessions,
              tree,
              preview,
              expanded,
              groupLimited,
            }) => (
              <SessionGroupSection
                id={id}
                key={`${id}:${sourceType ?? ''}`}
                label={label}
                count={tree.rootCount}
                itemCount={tree.rootCount}
                renderChildren={(limit) => tree.renderNodes(limit)}
                limitSessions={groupLimited}
                visibleCount={preview.visibleCount}
                onVisibleCountChange={(next) => setGroupVisibleCount(id, next)}
                {...scheduledTaskGroupHeader(sessions)}
                expanded={expanded}
                onToggle={() => {
                  if (searchActive) return;
                  setCollapsedGroupIds((current) =>
                    toggleSessionSectionId(current, id),
                  );
                }}
              />
            ),
          )}
        </>
      ) : (
        renderSessionTreeRows(sessionTree, directSessions, (row, tree) =>
          readOnly
            ? renderReadOnlySessionRow(row.session)
            : renderSessionWithSnippet(row.session, tree),
        )
      )}
      {canShowLoadMoreServerPage && pagedWorkspaceSessions.loadMoreError && (
        <div className={styles.error} role="status">
          {t('sidebar.loadMoreFailed')}
        </div>
      )}
    </WorkspaceGroup>
  );
}
