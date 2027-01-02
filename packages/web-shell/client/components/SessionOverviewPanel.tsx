/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildDaemonResourceHeadroom,
  type DaemonResourceSnapshots,
} from './sidebar/daemon-resource-headroom';
import type { DaemonResourceInspectTarget } from './sidebar/DaemonResourcePills';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  useActions,
  useConnection,
  useStatusReport,
  useWorkspace,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  type DaemonSessionGroupPresetColor,
  type DaemonSessionSummary,
  type DaemonSessionClient,
  type SessionMetadataResult,
} from '@qwen-code/sdk/daemon';
import {
  ArchiveIcon,
  ArrowUpDownIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownRightIcon,
  FolderSymlinkIcon,
  GitPullRequestIcon,
  InfoIcon,
  PowerOffIcon,
  DownloadIcon,
  PencilIcon,
  SquareIcon,
  Trash2Icon,
} from 'lucide-react';
import {
  markSessionCatalogArchived,
  markSessionCatalogDeleted,
  markStandaloneSessionCatalogDeleted,
} from '../session-catalog/session-catalog-store';
import {
  type CellContext,
  type ColumnDef,
  type PaginationState,
  type RowSelectionState,
  type SortingState,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from '@tanstack/react-table';
import { useI18n } from '../i18n';
import { formatWorktreeRestoreFailure } from '../daemon/session/worktree-restore-error.js';
import { useWebShellPortalRoot } from '../portalRoot';
import { useWebShellNavigation } from '../navigation';
import { McpAppGeneratedUiOwnerContext } from '../mcpAppHostContext';
import { SessionPrBadge } from './SessionPrBadge';
import { formatRelativeTime } from '../utils/formatRelativeTime';
import { buildSplitUrl, MAX_SPLIT_PANES } from '../utils/splitUrl';
import { workspaceLabel, workspaceLabelForCwd } from '../utils/workspace';
import { MoveSessionDialog } from './dialogs/MoveSessionDialog';
import { useOverviewSessionMove } from './overview/use-overview-session-move';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import { useOtherWorkspaceSessions } from '../hooks/useOtherWorkspaceSessions';
import { useScopedSessions } from '../hooks/useScopedSessions';
import { useWorkspaceSessionLiveState } from '../session-catalog/workspace-session-live-state';
import {
  useSessionCatalogController,
  useWorkspaceLiveStateCoverage,
} from '../session-catalog/session-catalog-hooks';
import { hasLiveWork } from '../session-catalog/session-live-work';
import { getDaemonToken } from '../config/daemon';
import {
  SESSION_ARCHIVE_BATCH_SIZE,
  SESSION_LIST_PAGE_SIZE,
  SESSION_LIVE_STATE_BATCH_FEATURE,
  SESSION_LIVE_STATE_FEATURE,
  SESSION_ORGANIZATION_FEATURE,
} from '../constants/sessions';
import { ErrorBoundary } from './ErrorBoundary';
import {
  BindSessionPrDialog,
  SESSION_PR_UNBIND_FEATURE,
  useSessionPrBindController,
} from './dialogs/BindSessionPrDialog';
import { SessionDetailsTooltip } from './sidebar/SessionDetailsTooltip';
import { resolveParentNavigationWorkspaceFacts } from './sidebar/SessionTreeControls';
import { createSessionPrWorkspaceBindings } from './sidebar/session-pr-actions';
import { isAbsolutePath } from './sidebar/WorkspaceSection';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import {
  DataTable,
  DataTablePagination,
  type DataTableColumnMeta,
} from './ui/data-table';
import { TooltipProvider } from './ui/tooltip';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';
import {
  executeSessionControlBatch,
  formatControlBatchError,
  type OverviewControlMutation,
  type OverviewControlTarget,
} from './overview/overview-actions';
import {
  buildOverviewDisplayRows,
  countOverviewFilters,
  deriveSessionCards,
  findSessionCardForMonitorCard,
  getSessionIdentity,
  indexSessionCardsBySessionId,
  isCancellableCard,
  isCurrentSession,
  isLiveVoiceCard,
  isStackBlockingCard,
  matchesOverviewFilters,
  openSessionContext,
  readOverviewGroupingPreference,
  writeOverviewGroupingPreference,
  type OverviewDisplayRow,
  type OverviewGrouping,
  type SessionCard,
  type SessionCardStatus,
  type SessionIdentity,
  type SessionOverviewFilter,
} from './overview/overview-model';
import type { LiveMonitorCard } from './monitor/live-monitor-model';
import {
  OverviewGroupBadges,
  OverviewMobileProgressStrip,
  OverviewRowStatusCue,
  OverviewStatusCell,
} from './overview/OverviewProgressBadges';
import { OverviewStackBadge } from './overview/OverviewStackBadge';
import {
  canSendOverviewStackRetargetToWorkspace,
  canUseWorkspaceMutation,
  isPrimaryWorkspace,
  isRegisteredTrustedWorkspace,
} from './overview/retarget-eligibility';
import { OverviewRetargetProvider } from './overview/OverviewRetarget';
import {
  overviewViewport,
  OverviewWithSideSession,
} from './overview/OverviewSplitShell';
import {
  OVERVIEW_COMPACT_COLUMN_VISIBILITY,
  OVERVIEW_FULL_COLUMN_VISIBILITY,
} from './overview/overview-side-session-model';
import type { OverviewSideSessionHost } from './overview/overview-side-session-types';
import { useOverviewSideSession } from './overview/use-overview-side-session';
import { OverviewMonitorCards } from './overview/OverviewMonitorCards';
import { RunningTasksOverview } from './overview/RunningTasksOverview';
import {
  INITIAL_LIVE_MONITOR_GRID_STATE,
  type LiveMonitorGridState,
} from './monitor/LiveMonitorGrid';
import { OverviewViewSwitch } from './overview/OverviewViewSwitch';
import {
  readOverviewViewMode,
  writeOverviewViewMode,
  type SessionOverviewViewMode,
} from './overview/overview-view-mode';
import { useOverviewMonitorActions } from './overview/use-overview-monitor-actions';
import {
  useOverviewManagedFleet,
  type SessionOverviewManagedProps,
} from './managed/use-managed-fleet';
import {
  ManagedFleetPendingQueue,
  ManagedFleetProviderTabs,
  ManagedFleetSection,
  ManagedFleetSectionHeader,
} from './managed/ManagedFleetSection';
import { OverviewModelControls } from './overview/OverviewModelControls';
import { OverviewDesktopFilterBar } from './overview/OverviewDesktopFilterBar';
import {
  OverviewPrSubFilterBar,
  useOverviewPrSubFilter,
} from './overview/OverviewPrSubFilterBar';
import { OverviewDesktopToolbar } from './overview/OverviewDesktopToolbar';
import { OverviewEmptyMessage } from './overview/OverviewEmptyMessage';
import { OverviewStaleNotice } from './overview/OverviewStaleNotice';
import { OverviewMobileBatchBar } from './overview/OverviewMobileBatchBar';
import { OverviewMobileList } from './overview/OverviewMobileList';
import { OverviewMobileLoadMore } from './overview/OverviewMobileLoadMore';
import {
  OverviewMobileSelectionBar,
  useMobileSelectionMode,
} from './overview/OverviewMobileSelectionBar';
import {
  OVERVIEW_PAGE_SIZES,
  readOverviewPageSize,
  useMobileLoadMore,
  writeOverviewPageSize,
} from './overview/use-mobile-load-more';
import {
  deriveOverviewTriage,
  matchesOverviewTriage,
  sortCardsForTriage,
} from './overview/overview-triage';
import type { OverviewTriageFilter as TriageFilter } from './overview/overview-triage';
import { OverviewTriageSummary } from './overview/OverviewTriageSummary';
import {
  OVERVIEW_NARROW_MEDIA_QUERY,
  OverviewMobileToolbar,
} from './overview/OverviewMobileToolbar';
import { useOverviewModels } from './overview/use-overview-models';
import { useOverviewResumeRefresh } from './overview/use-overview-resume-refresh';
import { useStandaloneOverviewSessions } from './overview/use-standalone-overview-sessions';
import { OverviewSidePanelToggle } from './overview/OverviewSideSessionPane';
import {
  SubSessionsOverview,
  type SubSessionOpenOptions,
  type SubSessionOpenTarget,
  type SubSessionsOverviewProps,
} from './overview/SubSessionsOverview';
import { SessionSupervisor } from './overview/SessionSupervisor';
import styles from './SessionOverviewPanel.module.css';

const overviewViews = [
  'sessions',
  'subSessions',
  'supervisor',
  'runningTasks',
] as const;

export { deriveSessionCards, type SessionCard, type SessionCardStatus };

// The daemon's live-state channel (2s, coordinated through the shared session
// catalog) is the primary refresh path when advertised; the full-list catalog
// poll is only the fallback for workspaces without live-state coverage. Full
// status fans out expensive diagnostics, so request it only when an uncovered
// non-live workspace remains, pause while hidden, and never overlap requests.
const LIST_POLL_MS = 3000;
const STANDALONE_IDLE_POLL_MS = 15000;
const STATUS_POLL_MS = 10000;
function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

function colorDotClass(
  color: DaemonSessionGroupPresetColor,
): string | undefined {
  switch (color) {
    case 'red':
      return styles.colorRed;
    case 'orange':
      return styles.colorOrange;
    case 'yellow':
      return styles.colorYellow;
    case 'green':
      return styles.colorGreen;
    case 'blue':
      return styles.colorBlue;
    case 'purple':
      return styles.colorPurple;
    default:
      return undefined;
  }
}

interface SessionOverviewPanelProps {
  onOpenSession: (
    sessionId: string,
    workspaceCwd?: string,
    sessionContext?: DaemonProductSessionContext,
    restoredSession?: DaemonSessionClient,
    options?: { historyMode?: 'replace'; onRestoreAccepted?: () => void },
  ) => void | Promise<void>;
  parentScope?: SubSessionsOverviewProps['parentScope'];
  catalogSummaries?: SubSessionsOverviewProps['catalogSummaries'];
  onSendStackRetarget?: (id: string, prompt: string) => Promise<void>;
  onOpenSessionInPanel?: (
    target: SubSessionOpenTarget,
    options?: SubSessionOpenOptions,
  ) => void;
  onOpenSplit?: (sessionIds: string[]) => void;
  onCurrentSessionRemoved?: (
    session: SessionIdentity,
  ) => Promise<boolean | void> | boolean | void;
  onSessionsDeleted?: (sessionIds: readonly string[]) => void;
  includeOtherWorkspaces?: boolean;
  workspaceCwd?: string;
  manageLiveState?: boolean;
  /**
   * Keeps the mounted panel's background polling idle while a host keeps it
   * alive but hidden (for example behind another tab of the same panel).
   */
  pollingPaused?: boolean;
  onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
  hostLiveStateWorkspaceCwds?: readonly string[];
  sideSessionHost?: OverviewSideSessionHost;
  managedFleet?: SessionOverviewManagedProps;
  resourceHealth?: DaemonResourceSnapshots;
  onInspectDaemonResource?: (target: DaemonResourceInspectTarget) => void;
}

type TitleCellContext = CellContext<OverviewDisplayRow, unknown>;
type RenderTitle = (context: TitleCellContext) => ReactNode;

// TanStack renders the cell function as a React component. Keep its identity
// stable so a catalog refresh doesn't remount the focused stack popover.
function OverviewTitleCell(context: TitleCellContext) {
  const { renderTitle } = context.column.columnDef.meta as {
    renderTitle: RenderTitle;
  };
  return renderTitle(context);
}

function titleColumn({
  header,
  renderTitle,
  meta,
}: {
  header: string;
  renderTitle: RenderTitle;
  meta: DataTableColumnMeta<OverviewDisplayRow>;
}): ColumnDef<OverviewDisplayRow> {
  return {
    id: 'title',
    header,
    cell: OverviewTitleCell,
    meta: { ...meta, renderTitle },
  };
}

function SessionOverviewPanelInner({
  parentScope,
  catalogSummaries,
  onSendStackRetarget,
  onOpenSession,
  onOpenSessionInPanel,
  onOpenSplit,
  onCurrentSessionRemoved,
  onSessionsDeleted,
  includeOtherWorkspaces,
  workspaceCwd,
  manageLiveState,
  pollingPaused = false,
  onLiveStateWorkspaceCwdsChange,
  hostLiveStateWorkspaceCwds,
  sideSessionHost,
  managedFleet,
  resourceHealth,
  onInspectDaemonResource,
}: SessionOverviewPanelProps & {
  includeOtherWorkspaces: boolean;
  manageLiveState: boolean;
}) {
  const { t, language } = useI18n();
  const isNarrowOverview = useIsLargeScreen(OVERVIEW_NARROW_MEDIA_QUERY);
  const resourceHeadroom = useMemo(
    () =>
      resourceHealth ? buildDaemonResourceHeadroom(resourceHealth) : undefined,
    [resourceHealth],
  );
  const generatedUiOwner = useContext(McpAppGeneratedUiOwnerContext);
  const navigation = useWebShellNavigation();
  const connection = useConnection();
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const workspace = useWorkspace();
  const sessionCatalogController = useSessionCatalogController(
    workspace.client,
  );
  const actions = useActions();
  const currentSessionId = connection.sessionId;
  // The open session's product context (workspace/standalone/live); absent
  // for legacy opens. A standalone context carries no product workspace cwd,
  // so a standalone current session must match its rows by the context
  // kind, not a cwd.
  const currentContextKind = connection.sessionContext?.kind;
  const organizationEnabled =
    connection.capabilities?.features?.includes(SESSION_ORGANIZATION_FEATURE) ??
    false;
  const sessionMetadataEnabled =
    connection.capabilities?.features?.includes('workspace_session_metadata') ??
    false;
  const sessionArchiveEnabled =
    connection.capabilities?.features?.includes('session_archive') ?? false;
  const sessionMoveEnabled = Boolean(
    connection.capabilities?.features?.includes('session_move_v1') &&
      typeof workspace.client.moveSession === 'function',
  );
  const sessionPrCapabilityFeatures =
    connection.capabilities?.features ?? workspace.capabilities?.features;
  const sessionPrUnbindEnabled =
    sessionPrCapabilityFeatures?.includes(SESSION_PR_UNBIND_FEATURE) ?? false;
  const workspaceQualifiedRestCoreEnabled =
    connection.capabilities?.features?.includes(
      'workspace_qualified_rest_core',
    ) ?? false;
  const canExportSessions =
    connection.capabilities?.features?.includes('session_export') ?? false;
  const canExportWorkspaceSessions =
    connection.capabilities?.features?.includes('workspace_session_export') ??
    false;
  const restoreWorktreeEnabled =
    connection.capabilities?.features?.includes(
      'session_worktree_restore_v1',
    ) ?? false;
  const registeredWorkspaces =
    connection.capabilities?.workspaces ?? workspace.capabilities?.workspaces;
  // Prefer the explicitly registered primary. `workspaceCwd` is the legacy
  // single-workspace fallback when the daemon does not advertise a catalog.
  const { workspaceCatalogAdvertised, primaryWorkspaceCwd: primaryCwd } =
    resolveParentNavigationWorkspaceFacts({
      workspaces: registeredWorkspaces,
      workspaceCapabilities: workspace.capabilities,
      connectionCapabilities: connection.capabilities,
      connectionWorkspaceCwd:
        connection.capabilities?.workspaceCwd ?? connection.workspaceCwd,
    });
  const currentWorkspaceCwd =
    connection.workspaceCwd || workspaceCwd || primaryCwd;
  const currentSessionIdentity =
    currentSessionId && currentContextKind !== 'standalone'
      ? getSessionIdentity({
          sessionId: currentSessionId,
          workspaceCwd: currentWorkspaceCwd || '',
        })
      : null;

  // Live-state is the shared refresh path: it patches the catalog store's
  // sessions with hasActivePrompt / isWaitingForPermission /
  // isWaitingForUserQuestion and coordinates full-catalog reconciles only when
  // something actually changed. Evaluate eligibility and coverage per
  // workspace so a `kind: 'live'` runtime or untrusted workspace never forces
  // trusted ordinary workspaces back to 3s full-list and 10s full-status polls.
  const visibleWorkspaces = useMemo(() => {
    if (!workspaceCatalogAdvertised) return undefined;
    return workspaceCwd
      ? (registeredWorkspaces ?? []).filter(
          (entry) => entry.cwd === workspaceCwd,
        )
      : (registeredWorkspaces ?? []).filter(
          (entry) => entry.primary || entry.trusted,
        );
  }, [registeredWorkspaces, workspaceCatalogAdvertised, workspaceCwd]);
  const taskWorkspaces = useMemo(
    () =>
      includeOtherWorkspaces || workspaceCwd
        ? visibleWorkspaces
        : visibleWorkspaces?.filter((w) => w.cwd === connection.workspaceCwd),
    [
      includeOtherWorkspaces,
      workspaceCwd,
      visibleWorkspaces,
      connection.workspaceCwd,
    ],
  );
  const pollableLiveStateWorkspaceCwds = useMemo(() => {
    if (!visibleWorkspaces) {
      const legacyCwd = workspaceCwd || primaryCwd;
      return legacyCwd ? [legacyCwd] : [];
    }
    return visibleWorkspaces
      .filter(
        (entry) =>
          entry.trusted && entry.kind !== 'live' && isAbsolutePath(entry.cwd),
      )
      .map((entry) => entry.cwd);
  }, [visibleWorkspaces, primaryCwd, workspaceCwd]);
  const pollableLiveStateWorkspaceCwdSet = useMemo(
    () => new Set(pollableLiveStateWorkspaceCwds),
    [pollableLiveStateWorkspaceCwds],
  );
  // Report in layout phase so a host that computes its own coverage can refine
  // it. The host must declare coverage on the panel's first commit: a report
  // alone only schedules the host's re-render, and `useDaemonResource` arms its
  // fetch from a passive effect that a later re-render cannot cancel.
  useLayoutEffect(() => {
    onLiveStateWorkspaceCwdsChange?.(pollableLiveStateWorkspaceCwds);
  }, [onLiveStateWorkspaceCwdsChange, pollableLiveStateWorkspaceCwds]);
  useLayoutEffect(
    () => () => onLiveStateWorkspaceCwdsChange?.([]),
    [onLiveStateWorkspaceCwdsChange],
  );
  const liveStateSupported =
    connection.capabilities?.features?.includes(SESSION_LIVE_STATE_FEATURE) ??
    false;
  const liveStateBatchEnabled = Boolean(
    connection.capabilities?.features?.includes(
      SESSION_LIVE_STATE_BATCH_FEATURE,
    ) && typeof workspace.client.getSessionsLiveState === 'function',
  );
  const ownLiveStateActive =
    manageLiveState &&
    !pollingPaused &&
    liveStateSupported &&
    pollableLiveStateWorkspaceCwds.length > 0;
  useWorkspaceSessionLiveState(workspace.client, {
    enabled: ownLiveStateActive,
    batchEnabled: liveStateBatchEnabled,
    maxBatchWorkspaces:
      workspace.capabilities?.limits?.maxSessionLiveStateBatchWorkspaces,
    pollIntervalMs: workspace.capabilities?.sessionLiveStatePollIntervalMs,
    workspaceCwds: pollableLiveStateWorkspaceCwds,
    groupWorkspaceCwds: [],
  });
  const liveStateCoverage = useWorkspaceLiveStateCoverage(workspace.client);
  const hostLiveStateWorkspaceCwdSet = useMemo(
    () => new Set(hostLiveStateWorkspaceCwds ?? []),
    [hostLiveStateWorkspaceCwds],
  );
  const isWorkspaceCoveredByLiveState = useCallback(
    (cwd: string | undefined): boolean => {
      if (!cwd) return false;
      if (ownLiveStateActive && pollableLiveStateWorkspaceCwdSet.has(cwd)) {
        return true;
      }
      if (hostLiveStateWorkspaceCwdSet.has(cwd)) {
        return true;
      }
      return liveStateCoverage.isEnabled(cwd);
    },
    [
      hostLiveStateWorkspaceCwdSet,
      liveStateCoverage,
      ownLiveStateActive,
      pollableLiveStateWorkspaceCwdSet,
    ],
  );
  const scopedWorkspaceCwd = workspaceCwd || primaryCwd;
  const scopedCoveredByLiveState =
    isWorkspaceCoveredByLiveState(scopedWorkspaceCwd);

  const portalRoot = useWebShellPortalRoot();
  const restoreMobileBatchMoreFocus = useCallback(
    (event: Event) => {
      const selector = '[data-web-shell-overview-mobile-batch-more]';
      const target =
        portalRoot?.querySelector<HTMLElement>(selector) ??
        document.querySelector<HTMLElement>(selector);
      if (!target) return;
      event.preventDefault();
      target.focus({ preventScroll: true });
    },
    [portalRoot],
  );
  const {
    sessions,
    loading,
    error,
    reload,
    stale,
    nextCursor,
    truncated,
    liveMergeFailed,
  } = useScopedSessions(workspaceCwd, {
    autoLoad: !pollingPaused,
    pollIntervalMs:
      scopedCoveredByLiveState || pollingPaused ? undefined : LIST_POLL_MS,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active',
    ...(organizationEnabled
      ? { view: 'organized' as const, group: 'all' }
      : {}),
  });
  const [actionFailure, setActionFailure] = useState<
    string | { restoreCwd: string; previousError?: Error } | null
  >(null);
  const [restoreRetrying, setRestoreRetrying] = useState<{
    restoreCwd: string;
    previousError?: Error;
  } | null>(null);
  const restoreRetry = typeof actionFailure === 'string' ? null : actionFailure;
  const reportedCwds = useMemo(
    () =>
      [restoreRetry, restoreRetrying].flatMap((retry) =>
        retry ? [retry.restoreCwd] : [],
      ),
    [restoreRetry, restoreRetrying],
  );
  const actionError =
    typeof actionFailure === 'string'
      ? actionFailure
      : actionFailure && t('worktreeRestore.openFailed');
  const shouldPollOtherWorkspace = useCallback(
    (cwd: string) => !isWorkspaceCoveredByLiveState(cwd),
    [isWorkspaceCoveredByLiveState],
  );
  // Fold in the live sessions of the daemon's other workspaces (empty on a
  // single-workspace daemon), so the overview is mission control for every
  // workspace, not just the primary one.
  const {
    sessions: otherSessions,
    loading: otherLoading,
    notReadyCwds: otherNotReadyCwds,
    erroredCwds: otherErroredCwds = [],
    stale: otherWorkspaceStale,
    reload: reloadOther,
  } = useOtherWorkspaceSessions(
    includeOtherWorkspaces && !workspaceCwd && !pollingPaused,
    LIST_POLL_MS,
    shouldPollOtherWorkspace,
    undefined,
    reportedCwds,
  );
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const { standaloneSessions, standaloneStale, reloadStandalone } =
    useStandaloneOverviewSessions({
      workspaceCwd,
      features: connection.capabilities?.features,
      available: available && !pollingPaused,
      availability,
      client: workspace.client,
      activePollMs: LIST_POLL_MS,
      idlePollMs: STANDALONE_IDLE_POLL_MS,
    });
  const mergedSessions = useMemo(() => {
    // Deduplicate on the row identity (workspaceCwd + sessionId): a session
    // can surface in more than one of the lists, and duplicate row ids would
    // break the table.
    const seen = new Set<string>();
    const merged: DaemonSessionSummary[] = [];
    for (const session of [
      ...sessions,
      ...otherSessions,
      ...standaloneSessions,
    ]) {
      const identity = getSessionIdentity(session);
      if (seen.has(identity)) continue;
      seen.add(identity);
      merged.push(session);
    }
    return merged;
  }, [sessions, otherSessions, standaloneSessions]);
  const sessionByIdentity = useMemo(
    () =>
      new Map(
        mergedSessions.map((session) => [getSessionIdentity(session), session]),
      ),
    [mergedSessions],
  );
  const multiWorkspace =
    !workspaceCwd &&
    includeOtherWorkspaces &&
    (registeredWorkspaces?.length ?? 0) > 1;
  // `daemon/status?detail=full` excludes internal live-conversation runtimes
  // (`item.internal !== true`), so only uncovered non-live workspaces benefit
  // from full-status polling.
  const needsFullStatusReport = useMemo(() => {
    if (!visibleWorkspaces) return !scopedCoveredByLiveState;
    return visibleWorkspaces.some(
      (entry) =>
        entry.kind !== 'live' && !isWorkspaceCoveredByLiveState(entry.cwd),
    );
  }, [
    isWorkspaceCoveredByLiveState,
    scopedCoveredByLiveState,
    visibleWorkspaces,
  ]);
  const status = useStatusReport({
    autoLoad: needsFullStatusReport && !pollingPaused,
    detail: 'full',
  });
  const statusReload = status.reload;
  const statusReport = status.report;

  const statusInFlight = useRef(false);
  useEffect(() => {
    if (!available || !needsFullStatusReport || pollingPaused) return;
    const timer = window.setInterval(() => {
      if (document.hidden || statusInFlight.current) return;
      statusInFlight.current = true;
      void statusReload().finally(() => {
        statusInFlight.current = false;
      });
    }, STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [available, needsFullStatusReport, pollingPaused, statusReload]);

  const fallbackStatusSessions = useMemo(() => {
    if (!needsFullStatusReport) return [];
    const reportSessions = statusReport?.full?.sessions ?? [];
    if (reportSessions.length === 0) return reportSessions;
    return reportSessions.filter(
      (entry) =>
        !isWorkspaceCoveredByLiveState(entry.workspaceCwd || primaryCwd),
    );
  }, [
    isWorkspaceCoveredByLiveState,
    needsFullStatusReport,
    primaryCwd,
    statusReport,
  ]);

  const cards = useMemo(
    () =>
      deriveSessionCards(
        mergedSessions,
        currentSessionId,
        fallbackStatusSessions,
        currentWorkspaceCwd,
        currentContextKind,
      ),
    [
      mergedSessions,
      currentSessionId,
      currentWorkspaceCwd,
      currentContextKind,
      fallbackStatusSessions,
    ],
  );
  const cardsBySessionId = useMemo(
    () => indexSessionCardsBySessionId(cards),
    [cards],
  );
  const cardsById = useMemo(
    () => new Map(cards.map((card) => [card.sessionId, card])),
    [cards],
  );
  const sideSession = useOverviewSideSession({
    host: sideSessionHost,
    cards,
    lockedWorkspaceCwd: workspaceCwd,
  });
  const {
    clearIfRemoved: clearRemovedSideSession,
    closeSideSession,
    tryOpenInSidePane,
  } = sideSession;
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const refreshing = restoreRetrying !== null || refreshingAll;
  const [searchQuery, setSearchQuery] = useState('');
  const [taskType, setTaskType] = useState('');
  const [viewMode, setViewMode] = useState<SessionOverviewViewMode>(() =>
    readOverviewViewMode(),
  );
  const changeViewMode = useCallback((next: SessionOverviewViewMode) => {
    setViewMode(next);
    writeOverviewViewMode(next);
  }, []);
  const [visibleMonitorCards, setVisibleMonitorCards] = useState<
    readonly LiveMonitorCard[] | null
  >(null);
  const [monitorGridState, setMonitorGridState] =
    useState<LiveMonitorGridState>(INITIAL_LIVE_MONITOR_GRID_STATE);
  const handleVisibleMonitorCardsChange = useCallback(
    (next: readonly LiveMonitorCard[]) => setVisibleMonitorCards(next),
    [],
  );
  const [statusFilter, setStatusFilter] =
    useState<SessionOverviewFilter>('all');
  const [triageFilter, setTriageFilter] = useState<TriageFilter | null>(null);
  const [sorting, setSorting] = useState<SortingState>([]);
  const [overviewViewState, setOverviewViewState] =
    useState<(typeof overviewViews)[number]>('sessions');
  const [pendingTabFocus, setPendingTabFocus] = useState<
    (typeof overviewViews)[number] | null
  >(null);
  const [overviewRefreshVersion, setOverviewRefreshVersion] = useState(0);
  const [grouping, setGrouping] = useState<OverviewGrouping>(() =>
    readOverviewGroupingPreference(),
  );
  const groupByParent = grouping === 'parent';
  const groupByStack = grouping === 'stack';
  const [stackOnly, setStackOnly] = useState(false);
  const [expandedParentIds, setExpandedParentIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [excludedWorkspaceCwds, setExcludedWorkspaceCwds] = useState<
    Set<string>
  >(() => new Set());
  const [workspaceFilterOpen, setWorkspaceFilterOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState<{
    identity: string;
    click: boolean;
  } | null>(null);
  // One replacement owner for every details entry point of this panel, so
  // the focus rescue only fires within the overview.
  const sessionDetailsOwner = useId();
  // Stable column renderers keep the hover anchor mounted as details change.
  const detailsOpenRef = useRef(detailsOpen);
  detailsOpenRef.current = detailsOpen;
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [restoringIds, setRestoringIds] = useState<Set<string>>(
    () => new Set(),
  );
  // The catalog publishes its error before the restore promise rejects.
  const visibleError =
    restoringIds.size > 0 ||
    [restoreRetry, restoreRetrying].some(
      (retry) =>
        retry &&
        retry.restoreCwd === scopedWorkspaceCwd &&
        error !== retry.previousError,
    )
      ? undefined
      : error;
  const [archiveTarget, setArchiveTarget] = useState<SessionCard[] | null>(
    null,
  );
  const [deleteTarget, setDeleteTarget] = useState<SessionCard[] | null>(null);
  const [controlTarget, setControlTarget] = useState<{
    mutation: OverviewControlMutation;
    cards: SessionCard[];
  } | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [footerSticky, setFooterSticky] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // Inline rename state — mirrors the sidebar's double-click/rename flow.
  const [editingCard, setEditingCard] = useState<SessionCard | null>(null);
  const [editingName, setEditingName] = useState('');
  const focusSortAfterRenameRef = useRef(false);
  const editingIdentity = editingCard
    ? getSessionIdentity(editingCard)
    : undefined;
  const isCurrentCard = useCallback(
    (card: SessionCard) => {
      const current = connectionRef.current;
      return isCurrentSession(
        card,
        current.sessionId,
        current.workspaceCwd || workspaceCwd || primaryCwd,
        current.sessionContext?.kind,
      );
    },
    [primaryCwd, workspaceCwd],
  );

  // Workspace filter options (the primary plus trusted secondaries); hidden
  // when the panel is locked to a single workspace or the daemon has only one.
  const workspaceOptions = useMemo(() => {
    if (workspaceCwd || !multiWorkspace) return [];
    const workspaces = registeredWorkspaces ?? [];
    const listed = workspaces.filter((entry) => entry.primary || entry.trusted);
    // The live entry is the daemon's internal Conversations runtime that
    // standalone rows carry as their cwd; it is not a project, so its facet
    // reads the same "No workspace" the rows do.
    return listed.map((entry) => ({
      cwd: entry.cwd,
      label:
        entry.kind === 'live'
          ? t('sidebar.noWorkspace')
          : workspaceLabel(entry),
    }));
  }, [multiWorkspace, registeredWorkspaces, t, workspaceCwd]);

  // Exclusions are only manageable through the filter popover. When the
  // option set shrinks — most sharply when the host locks the panel to one
  // workspace and the popover disappears — drop any exclusion the user can
  // no longer see or change, so a stale one can't hide every remaining row.
  useEffect(() => {
    if (excludedWorkspaceCwds.size === 0) return;
    // The funnel popover only renders with two or more options; with one or
    // none left, any exclusion is one the user can no longer see or change.
    if (workspaceOptions.length <= 1) {
      setExcludedWorkspaceCwds((prev) =>
        prev.size === 0 ? prev : new Set<string>(),
      );
      return;
    }
    const optionCwds = new Set(workspaceOptions.map((option) => option.cwd));
    setExcludedWorkspaceCwds((prev) => {
      const next = new Set([...prev].filter((cwd) => optionCwds.has(cwd)));
      return next.size === prev.size ? prev : next;
    });
  }, [excludedWorkspaceCwds, workspaceOptions]);

  const features =
    connection.capabilities?.features ?? workspace.capabilities?.features;
  const modelEnabled =
    !parentScope &&
    features?.includes('session_context') === true &&
    typeof workspace.client.sessionContext === 'function';
  const {
    byIdentity: modelRows,
    filtered: modelCards,
    controls: modelControls,
  } = useOverviewModels(cards, workspace.client, modelEnabled && available);
  const { model, channel } = modelControls;
  const searchedCards = useMemo(() => {
    // Model and channel filters are edited by the list-only controls; in
    // cards view those controls are hidden, so the filter must not linger.
    let list = viewMode === 'cards' ? cards : modelCards;
    if (excludedWorkspaceCwds.size > 0) {
      list = list.filter(
        (card) => !excludedWorkspaceCwds.has(card.workspaceCwd),
      );
    }
    const query = searchQuery.trim().toLowerCase();
    if (query) {
      list = list.filter(
        (card) =>
          card.label.toLowerCase().includes(query) ||
          card.sessionId.toLowerCase().includes(query) ||
          card.gitBranch?.toLowerCase().includes(query) ||
          card.prs?.some((pr) => `#${pr.number}`.includes(query)),
      );
    }
    return list;
  }, [cards, excludedWorkspaceCwds, modelCards, searchQuery, viewMode]);
  const stackScopedCards = useMemo(
    () =>
      viewMode !== 'cards' && stackOnly
        ? searchedCards.filter((card) => Boolean(card.stack))
        : searchedCards,
    [searchedCards, stackOnly, viewMode],
  );
  const clearLocalSelection = useCallback(() => setRowSelection({}), []);
  const localFilterCounts = useMemo(
    () => countOverviewFilters(stackScopedCards),
    [stackScopedCards],
  );
  const managed = useOverviewManagedFleet({
    managedFleet,
    registeredWorkspaces,
    localCards: cards,
    localFilterCounts,
    searchQuery,
    daemonAvailable: available,
    workspaceClient: workspace.client,
    onClearLocalSelection: clearLocalSelection,
  });
  const {
    enabled: managedEnabled,
    reload: reloadManaged,
    filterCounts,
    managedCount,
  } = managed;
  const managedOnly = managed.providerFilter === 'managed';
  const effectiveViewMode: SessionOverviewViewMode = managedOnly
    ? 'list'
    : viewMode;
  // The managed-only tab hides the local queue, so a side pane pinned to a
  // local row would keep navigating rows the user cannot see.
  useEffect(() => {
    if (managed.providerFilter === 'managed') closeSideSession();
  }, [managed.providerFilter, closeSideSession]);
  const overviewView =
    managed.providerFilter === 'managed' ? 'sessions' : overviewViewState;
  const localSessionsView =
    overviewView === 'sessions' && managed.providerFilter !== 'managed';
  useEffect(() => {
    if (managed.providerFilter === 'managed') setOverviewViewState('sessions');
  }, [managed.providerFilter]);
  useEffect(() => {
    if (!pendingTabFocus) return;
    document
      .getElementById(`sessions-overview-tab-${pendingTabFocus}`)
      ?.focus();
    setPendingTabFocus(null);
  }, [pendingTabFocus, overviewView]);
  const activeCardsView =
    effectiveViewMode === 'cards' && overviewView === 'sessions';
  // Status filter pills only render in the Sessions list view; while cards
  // or Sub-sessions are active ignore any stale filter instead of silently
  // trimming the Managed fleet sections.
  const effectiveStatusFilter = activeCardsView ? 'all' : statusFilter;
  const triage = useMemo(
    () => deriveOverviewTriage(stackScopedCards),
    [stackScopedCards],
  );
  const prSub = useOverviewPrSubFilter(
    stackScopedCards,
    statusFilter,
    triageFilter,
  );
  const filteredCards = useMemo(() => {
    let list = stackScopedCards.filter((card) =>
      matchesOverviewFilters(card, statusFilter, prSub.value),
    );
    if (triageFilter === null) return list;
    list = list.filter((card) => matchesOverviewTriage(card, triageFilter));
    if (sorting.length === 0) list = sortCardsForTriage(list, triageFilter);
    return list;
  }, [stackScopedCards, statusFilter, prSub.value, triageFilter, sorting]);
  const stackCardsById = useMemo(
    () =>
      groupByStack
        ? new Map(filteredCards.map((card) => [card.sessionId, card]))
        : cardsById,
    [cardsById, filteredCards, groupByStack],
  );
  const handleGroupByParentChange = useCallback((enabled: boolean) => {
    setGrouping((prev) => {
      const next: OverviewGrouping = enabled
        ? 'parent'
        : prev === 'parent'
          ? 'flat'
          : prev;
      if (next === prev) return prev;
      writeOverviewGroupingPreference(next);
      return next;
    });
  }, []);
  const handleGroupByStackChange = useCallback((enabled: boolean) => {
    setGrouping((prev) => {
      const next: OverviewGrouping = enabled
        ? 'stack'
        : prev === 'stack'
          ? 'flat'
          : prev;
      if (next === prev) return prev;
      writeOverviewGroupingPreference(next);
      return next;
    });
  }, []);
  const handleStackOnlyChange = useCallback((enabled: boolean) => {
    setStackOnly(enabled);
  }, []);
  const handleStatusFilterChange = (next: SessionOverviewFilter) => {
    setStatusFilter(next);
    prSub.reset();
    setTriageFilter(null);
  };
  const handleTriageFilterChange = (next: TriageFilter | null) => {
    setTriageFilter(next);
    if (next !== null) {
      setStatusFilter('all');
      prSub.reset();
    }
  };
  useLayoutEffect(() => {
    if (!isNarrowOverview || !localSessionsView) {
      setTriageFilter((current) => (current === null ? current : null));
    }
  }, [isNarrowOverview, localSessionsView]);
  const toggleGroupByParent = useCallback(() => {
    setGrouping((prev) => {
      const next = prev === 'parent' ? 'flat' : 'parent';
      writeOverviewGroupingPreference(next);
      return next;
    });
  }, []);
  const toggleGroupByStack = useCallback(() => {
    setGrouping((prev) => {
      const next = prev === 'stack' ? 'flat' : 'stack';
      writeOverviewGroupingPreference(next);
      return next;
    });
  }, []);
  const toggleGroupExpanded = useCallback((identity: string) => {
    setExpandedParentIds((prev) => {
      const next = new Set(prev);
      if (next.has(identity)) {
        next.delete(identity);
      } else {
        next.add(identity);
      }
      return next;
    });
  }, []);
  const sessionDetailsProps = useCallback(
    (card: SessionCard, click = false) => {
      const identity = getSessionIdentity(card);
      const isStandaloneCard = Boolean(openSessionContext(card));
      const prBindings = createSessionPrWorkspaceBindings({
        sessionId: card.sessionId,
        sessionWorkspaceCwd: card.workspaceCwd,
        workspaces: registeredWorkspaces,
        primaryWorkspaceCwd: primaryCwd,
        features: sessionPrCapabilityFeatures,
        standalone: isStandaloneCard,
        client: workspace.client,
        refreshWorkspace: async (cwd) => {
          sessionCatalogController.refreshWorkspace(cwd);
          const targetReload =
            cwd === (workspaceCwd || primaryCwd) ? reload : reloadOther;
          await Promise.resolve(targetReload()).catch(() => undefined);
        },
      });
      return {
        openOnClick: click,
        ownerToken: sessionDetailsOwner,
        open:
          detailsOpenRef.current?.identity === identity &&
          detailsOpenRef.current.click === click,
        onOpenChange: (open: boolean) =>
          setDetailsOpen((current) =>
            open
              ? { identity, click }
              : current?.identity === identity && current.click === click
                ? null
                : current,
          ),
        session: {
          ...sessionByIdentity.get(getSessionIdentity(card)),
          sessionId: card.sessionId,
          workspaceCwd: card.workspaceCwd,
          hasActivePrompt: card.hasActivePrompt,
          hasRunningBackgroundTasks: card.hasRunningBackgroundTasks,
          hasTurnError: card.status === 'error',
          isWaitingForPermission: card.status === 'needsApproval',
          isWaitingForUserQuestion: card.status === 'askUserQuestion',
          ...(card.retryStatus ? { retryStatus: card.retryStatus } : {}),
        },
        // A standalone row's cwd is the daemon's internal Conversations root,
        // a routing detail that must not be shown as a project — the sidebar
        // labels the same session "No workspace".
        workspaceLabel: isStandaloneCard ? t('sidebar.noWorkspace') : undefined,
        readOnly:
          isStandaloneCard ||
          Boolean(
            registeredWorkspaces?.some(
              (entry) => entry.cwd === card.workspaceCwd && !entry.trusted,
            ),
          ),
        onRefreshPr: prBindings.onRefreshPr,
        prActions: prBindings.prActions,
        label: card.label,
        time: card.updatedAt ? formatRelativeTime(card.updatedAt, t) : '',
        completedUnread: false,
      };
    },
    [
      primaryCwd,
      registeredWorkspaces,
      reload,
      reloadOther,
      sessionByIdentity,
      sessionCatalogController,
      sessionDetailsOwner,
      sessionPrCapabilityFeatures,
      t,
      workspace.client,
      workspaceCwd,
    ],
  );

  const isPrimaryCard = useCallback(
    (card: SessionCard) =>
      isPrimaryWorkspace(
        registeredWorkspaces,
        workspaceCatalogAdvertised,
        primaryCwd,
        card.workspaceCwd,
      ),
    [primaryCwd, registeredWorkspaces, workspaceCatalogAdvertised],
  );
  const isRegisteredTrustedCard = useCallback(
    (card: SessionCard) =>
      isRegisteredTrustedWorkspace(registeredWorkspaces, card.workspaceCwd),
    [registeredWorkspaces],
  );
  const canUseSessionMutation = useCallback(
    (card: SessionCard) =>
      canUseWorkspaceMutation({
        registeredWorkspaces,
        workspaceCatalogAdvertised,
        primaryCwd,
        workspaceQualifiedRestCoreEnabled,
        workspaceCwd: card.workspaceCwd,
      }),
    [
      primaryCwd,
      registeredWorkspaces,
      workspaceCatalogAdvertised,
      workspaceQualifiedRestCoreEnabled,
    ],
  );
  const isLockedTrustedCard = useCallback(
    (card: SessionCard) =>
      currentWorkspaceCwd === card.workspaceCwd &&
      isRegisteredTrustedCard(card),
    [currentWorkspaceCwd, isRegisteredTrustedCard],
  );
  // The card's grade drives its sort and displayed status, so it stays as it
  // is; the two destructive actions read the shared predicate as well, because
  // a background-only session grades idle here and closing it kills that work.
  // An unresolved session falls back to the grade alone rather than blocking.
  const cardHasLiveWork = useCallback(
    (card: SessionCard) => {
      const session = sessionByIdentity.get(getSessionIdentity(card));
      return session ? hasLiveWork(session) : false;
    },
    [sessionByIdentity],
  );
  const liveCountBySessionId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const card of cards) {
      if (!card.isLive) continue;
      counts.set(card.sessionId, (counts.get(card.sessionId) ?? 0) + 1);
    }
    return counts;
  }, [cards]);
  const isAmbiguousLiveCard = useCallback(
    (card: SessionCard) => (liveCountBySessionId.get(card.sessionId) ?? 0) > 1,
    [liveCountBySessionId],
  );
  const canControlOwnerWorkspace = useCallback(
    (card: SessionCard) =>
      Boolean(openSessionContext(card)) ||
      isPrimaryCard(card) ||
      isRegisteredTrustedCard(card),
    [isPrimaryCard, isRegisteredTrustedCard],
  );
  const canArchiveCard = useCallback(
    (card: SessionCard) =>
      sessionArchiveEnabled &&
      !isLiveVoiceCard(card) &&
      (card.status === 'idle' || card.status === 'error') &&
      !cardHasLiveWork(card) &&
      canUseSessionMutation(card),
    [canUseSessionMutation, cardHasLiveWork, sessionArchiveEnabled],
  );
  const canDeleteCard = useCallback(
    (card: SessionCard) =>
      !isLiveVoiceCard(card) &&
      (card.status === 'idle' || card.status === 'error') &&
      !cardHasLiveWork(card) &&
      canUseSessionMutation(card),
    [canUseSessionMutation, cardHasLiveWork],
  );
  const canCancelCard = useCallback(
    (card: SessionCard) => {
      const hasExecutor =
        typeof workspace.client?.cancel === 'function' ||
        (isCurrentCard(card) && typeof actions.cancel === 'function');
      return (
        hasExecutor &&
        isCancellableCard(card) &&
        !isLiveVoiceCard(card) &&
        !isAmbiguousLiveCard(card) &&
        canControlOwnerWorkspace(card)
      );
    },
    [
      actions.cancel,
      canControlOwnerWorkspace,
      isAmbiguousLiveCard,
      isCurrentCard,
      workspace.client,
    ],
  );
  const canReleaseCard = useCallback(
    (card: SessionCard) => {
      const hasExecutor =
        typeof actions.releaseSession === 'function' ||
        typeof workspace.client?.closeSession === 'function';
      return (
        hasExecutor &&
        card.isLive &&
        !isCurrentCard(card) &&
        !isLiveVoiceCard(card) &&
        (card.status === 'idle' || card.status === 'error') &&
        !cardHasLiveWork(card) &&
        !isAmbiguousLiveCard(card) &&
        canControlOwnerWorkspace(card)
      );
    },
    [
      actions.releaseSession,
      canControlOwnerWorkspace,
      cardHasLiveWork,
      isAmbiguousLiveCard,
      isCurrentCard,
      workspace.client,
    ],
  );
  const canRenameCard = useCallback(
    (card: SessionCard) =>
      (isCurrentCard(card) &&
        (isPrimaryCard(card) || isLockedTrustedCard(card))) ||
      (sessionMetadataEnabled && canUseSessionMutation(card)),
    [
      canUseSessionMutation,
      isLockedTrustedCard,
      isPrimaryCard,
      isCurrentCard,
      sessionMetadataEnabled,
    ],
  );
  const canExportCard = useCallback(
    (card: SessionCard) =>
      isPrimaryCard(card)
        ? canExportSessions
        : isRegisteredTrustedCard(card) && canExportWorkspaceSessions,
    [
      canExportSessions,
      canExportWorkspaceSessions,
      isPrimaryCard,
      isRegisteredTrustedCard,
    ],
  );

  // Open the selected sessions as a split view in a NEW browser tab: one tab
  // showing all of them side by side (not one tab per session). Passing no
  // window features makes browsers open a tab rather than a popup window.
  const openInNewTab = useCallback((sessionIds: string[]) => {
    if (sessionIds.length === 0) return;
    // Carry the (already-stripped-from-the-URL) daemon token so the new tab
    // can authenticate on token-auth deployments.
    const url = buildSplitUrl(
      sessionIds,
      window.location.href,
      getDaemonToken(),
    );
    const win = window.open(url, '_blank');
    if (win) {
      // The split tab carries a daemon token in its URL fragment; sever the
      // opener link so it can't script the shell that spawned it during an
      // authenticated session (reverse tabnabbing). Mirrors the bug-report
      // path.
      win.opener = null;
      win.focus();
    }
    setPopupBlocked(!win);
  }, []);

  const reloadData = useCallback(
    (options?: { interactive?: boolean; restoreCwd?: string }) => {
      const { interactive, restoreCwd } = options ?? {};
      const restoringScoped =
        restoreCwd !== undefined && restoreCwd === scopedWorkspaceCwd;
      const scoped = reload({
        interactive:
          restoreCwd !== undefined
            ? restoringScoped && interactive
            : interactive,
        failOnError: restoringScoped,
      });
      const other = reloadOther(options);
      const all = Promise.allSettled([
        scoped,
        other,
        needsFullStatusReport ? statusReload() : undefined,
        reloadStandalone(),
      ]);
      // An unrelated live-state poll can stay pending until its next successful sync.
      if (restoreCwd) return restoringScoped ? scoped : other;
      return all;
    },
    [
      needsFullStatusReport,
      reload,
      reloadOther,
      reloadStandalone,
      scopedWorkspaceCwd,
      statusReload,
    ],
  );
  const startRefresh = useCallback(
    (interactive: boolean) => {
      if (refreshing) return false;
      setOverviewRefreshVersion((version) => version + 1);
      if (restoreRetry && interactive) {
        setRestoreRetrying(restoreRetry);
        const finish = () =>
          setRestoreRetrying((current) =>
            current === restoreRetry ? null : current,
          );
        void reloadData({
          interactive,
          restoreCwd: restoreRetry.restoreCwd,
        }).then(() => {
          // Another action may have replaced the alert while retrying.
          setActionFailure((current) =>
            current === restoreRetry ? null : current,
          );
          finish();
        }, finish);
        return true;
      }
      const managedRefresh = managedEnabled ? reloadManaged() : undefined;
      // A background refresh can wait through backoff. Keep manual retry available.
      if (interactive) {
        setActionFailure(null);
        setRefreshingAll(true);
      }
      void Promise.all([reloadData({ interactive }), managedRefresh]).finally(
        () => {
          if (interactive) setRefreshingAll(false);
        },
      );
      return true;
    },
    [managedEnabled, refreshing, reloadData, reloadManaged, restoreRetry],
  );

  const refresh = useCallback(() => startRefresh(true), [startRefresh]);
  useOverviewResumeRefresh({
    enabled: available && !pollingPaused,
    onResume: () => startRefresh(false),
  });

  // Route each batch through its owning client: workspace-qualified routes
  // per secondary workspace, the standalone client routes for no-workspace
  // sessions (their workspaceCwd is the daemon's internal Conversations
  // root, so a workspace-qualified call would land but skip the standalone
  // lifecycle — working dir, deletion journal, live-runtime guard).
  const mutateCards = useCallback(
    async (cards: SessionCard[], mutation: 'archive' | 'delete') => {
      const canMutate = mutation === 'archive' ? canArchiveCard : canDeleteCard;
      if (!cards.every(canMutate)) {
        throw new Error(t('sessionsOverview.actionUnavailable'));
      }
      const byCwd = new Map<string, SessionCard[]>();
      const standaloneCards: SessionCard[] = [];
      for (const card of cards) {
        if (openSessionContext(card)) {
          standaloneCards.push(card);
          continue;
        }
        const key =
          !card.workspaceCwd || card.workspaceCwd === primaryCwd
            ? ''
            : card.workspaceCwd;
        byCwd.set(key, [...(byCwd.get(key) ?? []), card]);
      }
      const succeededIdentities = new Set<string>();
      const deleteFailures: string[] = [];
      let firstError: Error | undefined;
      for (const [cwd, group] of byCwd) {
        const ids = group.map((card) => card.sessionId);
        const ownerCwd = cwd || primaryCwd;
        try {
          const client = cwd
            ? workspace.client.workspaceByCwd(cwd)
            : workspace.client;
          const cardsById = new Map(
            group.map((card) => [card.sessionId, card]),
          );
          if (mutation === 'archive') {
            for (
              let offset = 0;
              offset < ids.length;
              offset += SESSION_ARCHIVE_BATCH_SIZE
            ) {
              const result = await client.archiveSessionsData(
                ids.slice(offset, offset + SESSION_ARCHIVE_BATCH_SIZE),
              );
              const archivedIds = [
                ...result.archived,
                ...result.alreadyArchived,
                ...result.notFound,
              ];
              if (ownerCwd && archivedIds.length > 0) {
                markSessionCatalogArchived(
                  workspace.client,
                  archivedIds,
                  ownerCwd,
                );
              }
              for (const id of archivedIds) {
                const card = cardsById.get(id);
                if (card) succeededIdentities.add(getSessionIdentity(card));
              }
              firstError ??= result.errors[0]
                ? new Error(result.errors[0].error)
                : undefined;
            }
          } else {
            for (
              let offset = 0;
              offset < ids.length;
              offset += SESSION_ARCHIVE_BATCH_SIZE
            ) {
              const invalidateDeleted =
                generatedUiOwner?.captureSessionDeletion(ownerCwd);
              const result = await client.deleteSessionsData(
                ids.slice(offset, offset + SESSION_ARCHIVE_BATCH_SIZE),
              );
              const removedIds = [...result.removed, ...result.notFound];
              invalidateDeleted?.(removedIds);
              if (ownerCwd && removedIds.length > 0) {
                markSessionCatalogDeleted(
                  workspace.client,
                  removedIds,
                  ownerCwd,
                );
              }
              for (const id of removedIds) {
                const card = cardsById.get(id);
                if (card) succeededIdentities.add(getSessionIdentity(card));
              }
              deleteFailures.push(...result.errors.map(({ error }) => error));
            }
          }
        } catch (error) {
          const requestError =
            error instanceof Error ? error : new Error(String(error));
          if (mutation === 'delete') {
            deleteFailures.push(requestError.message);
          } else {
            firstError ??= requestError;
          }
        } finally {
          if (ownerCwd) {
            sessionCatalogController.refreshWorkspace(ownerCwd);
          }
        }
      }
      // The standalone batch routes reject more than 100 ids per request,
      // the same cap the workspace archive batches above honour.
      for (
        let offset = 0;
        offset < standaloneCards.length;
        offset += SESSION_ARCHIVE_BATCH_SIZE
      ) {
        const batch = standaloneCards.slice(
          offset,
          offset + SESSION_ARCHIVE_BATCH_SIZE,
        );
        const ids = batch.map((card) => card.sessionId);
        try {
          if (mutation === 'archive') {
            const selectedSessionId = connectionRef.current.sessionId;
            const selectedClientId = connectionRef.current.clientId;
            // Standalone archives require no active prompt or attached client.
            if (
              selectedSessionId &&
              selectedClientId &&
              batch.some((card) => card.sessionId === selectedSessionId)
            ) {
              await workspace.client.detachSession(
                selectedSessionId,
                selectedClientId,
              );
            }
            const result =
              await workspace.client.archiveStandaloneSessions(ids);
            const archivedIds = [
              ...result.archived,
              ...result.alreadyArchived,
              ...result.notFound,
            ];
            if (archivedIds.length > 0) {
              markSessionCatalogArchived(workspace.client, archivedIds);
            }
            for (const id of archivedIds) {
              const card = batch.find((entry) => entry.sessionId === id);
              if (card) succeededIdentities.add(getSessionIdentity(card));
            }
            firstError ??= result.errors[0]
              ? new Error(result.errors[0].message)
              : undefined;
          } else {
            const result = await workspace.client.deleteStandaloneSessions(ids);
            const removedIds = [...result.removed, ...result.notFound];
            if (removedIds.length > 0) {
              markStandaloneSessionCatalogDeleted(workspace.client, removedIds);
            }
            for (const id of removedIds) {
              const card = batch.find((entry) => entry.sessionId === id);
              if (card) succeededIdentities.add(getSessionIdentity(card));
            }
            for (const id of result.fileCleanupPending) {
              console.warn(
                '[web-shell] standalone session file cleanup pending:',
                id,
              );
            }
            deleteFailures.push(...result.errors.map(({ message }) => message));
          }
        } catch (error) {
          const requestError =
            error instanceof Error ? error : new Error(String(error));
          if (mutation === 'delete') {
            deleteFailures.push(requestError.message);
          } else {
            firstError ??= requestError;
          }
        }
      }
      return {
        succeededIdentities,
        error: deleteFailures.length
          ? new Error(deleteFailures.join('; '))
          : firstError,
      };
    },
    [
      canArchiveCard,
      canDeleteCard,
      generatedUiOwner,
      primaryCwd,
      sessionCatalogController,
      t,
      workspace.client,
    ],
  );

  const runBusy = useCallback(
    async (card: SessionCard, operation: () => Promise<void>) => {
      const identity = getSessionIdentity(card);
      setBusyIds((prev) => new Set(prev).add(identity));
      try {
        await operation();
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(identity);
          return next;
        });
      }
    },
    [],
  );

  const restoreWorktree = useCallback(
    (card: SessionCard) => {
      if (
        !restoreWorktreeEnabled ||
        card.worktree?.worktreeRemoved === undefined ||
        card.worktree.canRestore !== true
      ) {
        return;
      }
      const identity = getSessionIdentity(card);
      const busy = busyIds.has(identity) || restoringIds.has(identity);
      if (busy || batchBusy) return;
      setActionFailure(null);
      setRestoringIds((prev) => new Set(prev).add(identity));
      void runBusy(card, async () => {
        let restoredSession: DaemonSessionClient | undefined;
        let handedOff = false;
        try {
          const restored = await actions.restoreWorktreeSession(
            card.sessionId,
            {
              workspaceCwd: card.workspaceCwd,
            },
          );
          restoredSession = restored;
          if (!mountedRef.current) return;
          try {
            await reloadData({
              restoreCwd: card.workspaceCwd,
              interactive: true,
            });
          } catch {
            setActionFailure({
              restoreCwd: card.workspaceCwd,
              previousError: error,
            });
            return;
          }
          if (!mountedRef.current) return;
          await onOpenSession(
            card.sessionId,
            card.workspaceCwd,
            openSessionContext(card),
            restored,
            {
              onRestoreAccepted: () => {
                handedOff = true;
              },
            },
          );
        } catch (error) {
          if (restoredSession) {
            setActionFailure(t('worktreeRestore.openFailed'));
          } else {
            setActionFailure(formatWorktreeRestoreFailure(t, error));
          }
        } finally {
          if (restoredSession && !handedOff) {
            await restoredSession.detach().catch((error: unknown) => {
              console.warn(
                '[web-shell] worktree restore detach failed:',
                error,
              );
            });
          }
        }
      }).finally(() => {
        setRestoringIds((prev) => {
          const next = new Set(prev);
          next.delete(identity);
          return next;
        });
      });
    },
    [
      actions,
      batchBusy,
      busyIds,
      error,
      onOpenSession,
      reloadData,
      restoreWorktreeEnabled,
      restoringIds,
      runBusy,
      t,
    ],
  );

  const openSessionFullScreen = useCallback(
    (card: SessionCard) => {
      closeSideSession();
      onOpenSession(
        card.sessionId,
        card.workspaceCwd,
        openSessionContext(card),
      );
    },
    [closeSideSession, onOpenSession],
  );

  const openSession = useCallback(
    (card: SessionCard) => {
      if (card.worktree?.worktreeRemoved === undefined) {
        const hostScrollTop =
          overviewViewport(panelRef.current)?.scrollTop ?? 0;
        if (tryOpenInSidePane(card, hostScrollTop)) {
          return;
        }
        onOpenSession(
          card.sessionId,
          card.workspaceCwd,
          openSessionContext(card),
        );
        return;
      }
      if (!restoreWorktreeEnabled || card.worktree.canRestore !== true) {
        setActionFailure(t('sessionsOverview.restoreWorktreeUnavailable'));
        return;
      }
      restoreWorktree(card);
    },
    [
      onOpenSession,
      restoreWorktree,
      restoreWorktreeEnabled,
      t,
      tryOpenInSidePane,
    ],
  );

  const { openMonitorCard, canStopMonitorCard, stopMonitorCard } =
    useOverviewMonitorActions({
      cards,
      cardsBySessionId,
      openSession,
      onOpenSession,
      canCancelCard,
      isCurrentCard,
      cancelCurrentSession: actions.cancel,
      client: workspace.client,
      clientId: connectionRef.current.clientId,
      refreshWorkspace: sessionCatalogController.refreshWorkspace,
      fallbackWorkspaceCwd: primaryCwd,
      reloadData,
      actionUnavailableMessage: t('sessionsOverview.actionUnavailable'),
    });

  const startRename = useCallback((card: SessionCard) => {
    setActionFailure(null);
    setDetailsOpen(null);
    setEditingCard(card);
    setEditingName(card.label);
  }, []);

  const cancelRename = useCallback(() => {
    setEditingCard(null);
    setEditingName('');
  }, []);

  const saveRename = useCallback(() => {
    const card = editingCard;
    const nextName = editingName.trim();
    if (!card || !nextName) {
      cancelRename();
      return;
    }
    if (batchBusy) return;
    if (!canRenameCard(card)) {
      cancelRename();
      setActionFailure(t('sessionsOverview.actionUnavailable'));
      return;
    }
    if (nextName === card.label) {
      cancelRename();
      return;
    }
    cancelRename();
    void runBusy(card, async () => {
      const ownerCwd = card.workspaceCwd || primaryCwd;
      // Standalone rows live in the daemon's internal Conversations runtime;
      // the workspace-qualified metadata routes cannot see them, so they take
      // the standalone client route the sidebar uses.
      const standalone = openSessionContext(card) !== undefined;
      try {
        // Standalone rows rename through the standalone route even when they
        // are the open session — the same route App's /rename takes for a
        // standalone context. The current workspace session renames through
        // its own session actions (the daemon only allows it there); other
        // sessions update metadata on the owning workspace client — mirroring
        // the sidebar.
        let result: SessionMetadataResult | undefined = undefined;
        if (standalone) {
          await workspace.client.renameStandaloneSession(
            card.sessionId,
            nextName,
          );
        } else if (isCurrentCard(card)) {
          result = await actions.renameSession(nextName);
        } else if (card.workspaceCwd) {
          result = await workspace.client
            .workspaceByCwd(card.workspaceCwd)
            .updateSessionMetadata(card.sessionId, { displayName: nextName });
        } else {
          result = await workspace.client.updateSessionMetadata(
            card.sessionId,
            {
              displayName: nextName,
            },
          );
        }
        if (ownerCwd && !standalone) {
          sessionCatalogController.renamed(
            ownerCwd,
            card.sessionId,
            result?.displayName || nextName,
          );
          sessionCatalogController.refreshWorkspace(ownerCwd);
        }
        await reloadData();
      } catch (err) {
        if (ownerCwd && !standalone) {
          sessionCatalogController.refreshWorkspace(ownerCwd);
        }
        setActionFailure(
          err instanceof Error
            ? `${t('sidebar.renameFailed')}: ${err.message}`
            : t('sidebar.renameFailed'),
        );
      }
    });
  }, [
    actions,
    batchBusy,
    canRenameCard,
    cancelRename,
    editingCard,
    editingName,
    isCurrentCard,
    primaryCwd,
    reloadData,
    runBusy,
    sessionCatalogController,
    t,
    workspace.client,
  ]);

  const getCardWorkspaceCwd = useCallback(
    (card: SessionCard) => card.workspaceCwd,
    [],
  );
  const onBindPrSuccessRefresh = useCallback(
    async (workspaceCwd?: string) => {
      const ownerCwd = workspaceCwd || primaryCwd;
      if (ownerCwd) sessionCatalogController.refreshWorkspace(ownerCwd);
      await reloadData();
    },
    [primaryCwd, reloadData, sessionCatalogController],
  );
  const onBindPrErrorRefresh = useCallback(
    (workspaceCwd?: string) => {
      const ownerCwd = workspaceCwd || primaryCwd;
      if (ownerCwd) sessionCatalogController.refreshWorkspace(ownerCwd);
    },
    [primaryCwd, sessionCatalogController],
  );
  const wrapBindPrMutation = useCallback(
    (card: SessionCard, run: () => Promise<void>) => {
      void runBusy(card, run);
    },
    [runBusy],
  );
  const bindPrController = useSessionPrBindController<SessionCard>({
    isCurrentSession: isCurrentCard,
    getWorkspaceCwd: getCardWorkspaceCwd,
    client: workspace.client,
    actions,
    canMutate: !batchBusy,
    wrapMutation: wrapBindPrMutation,
    onSuccessRefresh: onBindPrSuccessRefresh,
    onErrorRefresh: onBindPrErrorRefresh,
    onSupersededError: setActionFailure,
    t,
  });
  const openBindPr = bindPrController.open;
  const startBindPr = useCallback(
    (card: SessionCard) => {
      setActionFailure(null);
      openBindPr(card);
    },
    [openBindPr],
  );

  const editingNameRef = useRef(editingName);
  const saveRenameRef = useRef(saveRename);
  editingNameRef.current = editingName;
  saveRenameRef.current = saveRename;

  // Export the conversation as a downloadable HTML file, mirroring the
  // sidebar's export flow (blob + anchor download).
  const handleExport = useCallback(
    (card: SessionCard) => {
      if (batchBusy) return;
      setActionFailure(null);
      if (!canExportCard(card)) {
        setActionFailure(t('sessionsOverview.actionUnavailable'));
        return;
      }
      void runBusy(card, async () => {
        try {
          const result = openSessionContext(card)
            ? await workspace.client.exportStandaloneSession(card.sessionId, {
                format: 'html',
              })
            : !card.workspaceCwd || card.workspaceCwd === primaryCwd
              ? await workspace.actions.exportSession(card.sessionId, 'html')
              : await workspace.client
                  .workspaceByCwd(card.workspaceCwd)
                  .exportSession(card.sessionId, { format: 'html' });
          const blob = new Blob([result.content], {
            type: result.mimeType || 'text/html',
          });
          const url = URL.createObjectURL(blob);
          try {
            const link = document.createElement('a');
            link.href = url;
            link.download = result.filename;
            document.body.appendChild(link);
            link.click();
            link.remove();
          } finally {
            URL.revokeObjectURL(url);
          }
        } catch (err) {
          setActionFailure(
            err instanceof Error
              ? `${t('sidebar.exportFailed')}: ${err.message}`
              : t('sidebar.exportFailed'),
          );
        }
      });
    },
    [
      batchBusy,
      canExportCard,
      primaryCwd,
      runBusy,
      t,
      workspace.actions,
      workspace.client,
    ],
  );

  const handleBatchArchive = useCallback(
    (cards: SessionCard[]) => {
      if (cards.length === 0 || batchBusy) return;
      setActionFailure(null);
      setBatchBusy(true);
      void (async () => {
        try {
          const result = await mutateCards(cards, 'archive');
          clearRemovedSideSession(result.succeededIdentities);
          const current = cards.find(
            (card) =>
              isCurrentCard(card) &&
              result.succeededIdentities.has(getSessionIdentity(card)),
          );
          if (current) {
            const cleared = await onCurrentSessionRemoved?.(current);
            if (cleared === false) {
              setActionFailure(t('sidebar.newSessionFailed'));
              return;
            }
          }
          if (result.error) throw result.error;
        } catch (err) {
          setActionFailure(
            err instanceof Error
              ? `${t('sessionsOverview.archiveFailed')}: ${err.message}`
              : t('sessionsOverview.archiveFailed'),
          );
        } finally {
          await reloadData();
          setBatchBusy(false);
        }
      })();
    },
    [
      batchBusy,
      isCurrentCard,
      mutateCards,
      onCurrentSessionRemoved,
      clearRemovedSideSession,
      reloadData,
      t,
    ],
  );

  const confirmArchive = useCallback(() => {
    const cards = archiveTarget;
    if (!cards || cards.length === 0) return;
    setArchiveTarget(null);
    handleBatchArchive(cards);
  }, [archiveTarget, handleBatchArchive]);

  const confirmDelete = useCallback(() => {
    const cards = deleteTarget;
    if (!cards || cards.length === 0 || batchBusy) return;
    setDeleteTarget(null);
    setActionFailure(null);
    setBatchBusy(true);
    void (async () => {
      try {
        const result = await mutateCards(cards, 'delete');
        clearRemovedSideSession(result.succeededIdentities);
        const deletedIds = cards
          .filter((card) =>
            result.succeededIdentities.has(getSessionIdentity(card)),
          )
          .map((card) => card.sessionId);
        if (deletedIds.length > 0) {
          onSessionsDeleted?.(deletedIds);
        }
        const current = cards.find(
          (card) =>
            isCurrentCard(card) &&
            result.succeededIdentities.has(getSessionIdentity(card)),
        );
        if (current) {
          const cleared = await onCurrentSessionRemoved?.(current);
          if (cleared === false) {
            setActionFailure(t('sidebar.newSessionFailed'));
            return;
          }
        }
        if (result.error) throw result.error;
      } catch (err) {
        setActionFailure(
          err instanceof Error
            ? `${t('sessionsOverview.deleteFailed')}: ${err.message}`
            : t('sessionsOverview.deleteFailed'),
        );
      } finally {
        await reloadData();
        setBatchBusy(false);
      }
    })();
  }, [
    batchBusy,
    deleteTarget,
    isCurrentCard,
    mutateCards,
    clearRemovedSideSession,
    onCurrentSessionRemoved,
    onSessionsDeleted,
    reloadData,
    t,
  ]);

  const confirmControl = useCallback(() => {
    const target = controlTarget;
    if (!target || target.cards.length === 0 || batchBusy) return;
    setControlTarget(null);
    setActionFailure(null);
    setBatchBusy(true);
    const controlTargets: OverviewControlTarget[] = target.cards.map((card) => {
      const isStandalone = Boolean(openSessionContext(card));
      return {
        card,
        isCurrent: isCurrentCard(card),
        isStandalone,
        ownerCwd: isStandalone ? undefined : card.workspaceCwd || primaryCwd,
      };
    });
    void (async () => {
      try {
        const result = await executeSessionControlBatch(
          controlTargets,
          target.mutation,
          {
            currentClientId: connectionRef.current.clientId,
            cancelCurrentSession:
              typeof actions.cancel === 'function'
                ? () => actions.cancel()
                : undefined,
            cancelSession:
              typeof workspace.client?.cancel === 'function'
                ? (sessionId, clientId) =>
                    workspace.client.cancel(sessionId, clientId, {
                      cancelReason: 'user',
                    })
                : undefined,
            releaseSession:
              typeof actions.releaseSession === 'function'
                ? (sessionId) => actions.releaseSession(sessionId)
                : typeof workspace.client?.closeSession === 'function'
                  ? (sessionId) => workspace.client.closeSession(sessionId)
                  : undefined,
            onRefreshWorkspace: (cwd) =>
              sessionCatalogController.refreshWorkspace(cwd),
            onRefreshStandalone: () => {
              void reloadStandalone().catch(() => undefined);
            },
          },
        );
        if (!mountedRef.current) return;
        if (result.succeededIdentities.size > 0) {
          setRowSelection((prev) => {
            const next = Object.fromEntries(
              Object.entries(prev).filter(
                ([identity]) => !result.succeededIdentities.has(identity),
              ),
            );
            return Object.keys(next).length === Object.keys(prev).length
              ? prev
              : next;
          });
        }
        const formattedError = formatControlBatchError(result, t);
        if (formattedError) {
          setActionFailure(formattedError);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const prefix = t(
          target.mutation === 'cancel'
            ? 'sessionsOverview.stopFailed'
            : 'sessionsOverview.releaseFailed',
        );
        setActionFailure(
          err instanceof Error ? `${prefix}: ${err.message}` : prefix,
        );
      } finally {
        if (mountedRef.current) {
          await reloadData();
          if (mountedRef.current) {
            setBatchBusy(false);
          }
        }
      }
    })();
  }, [
    actions,
    batchBusy,
    controlTarget,
    isCurrentCard,
    primaryCwd,
    reloadData,
    reloadStandalone,
    sessionCatalogController,
    t,
    workspace.client,
  ]);

  // ── Data table state ──────────────────────────────────────────────────
  const [pagination, setPagination] = useState<PaginationState>(() => ({
    pageIndex: 0,
    pageSize: readOverviewPageSize(),
  }));
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});

  const moveRestoreFocusRef = useRef<HTMLElement | null>(null);
  const {
    moveTarget,
    moveSubmitting,
    moveError,
    canMoveCard,
    isMoveCardRunning,
    requestMoveCards,
    submitMove,
    closeMoveDialog,
  } = useOverviewSessionMove({
    client: workspace.client,
    mountedRef,
    sessionMoveEnabled,
    features: connection.capabilities?.features,
    registeredWorkspaces,
    lockedWorkspaceCwd: workspaceCwd,
    primaryCwd,
    batchBusy,
    sessionByIdentity,
    cardHasLiveWork,
    currentSessionId,
    currentSessionIdentity,
    moveSession:
      typeof workspace.client.moveSession === 'function'
        ? workspace.client.moveSession.bind(workspace.client)
        : undefined,
    refreshWorkspace: sessionCatalogController.refreshWorkspace,
    reloadData,
    setRowSelection,
    setActionError: setActionFailure,
    onOpenSession,
    navigation,
    panelRef,
    moveRestoreFocusRef,
    t,
  });
  const requestMoveCardsWithRestore = useCallback(
    (
      cards: Parameters<typeof requestMoveCards>[0],
      restoreTarget: HTMLElement | null,
    ) => {
      moveRestoreFocusRef.current = restoreTarget;
      requestMoveCards(cards);
    },
    [requestMoveCards],
  );

  const sortByTime = useMemo<'asc' | 'desc' | undefined>(() => {
    const timeSort = sorting.find((entry) => entry.id === 'updatedAt');
    if (!timeSort) return undefined;
    return timeSort.desc ? 'desc' : 'asc';
  }, [sorting]);

  const displayRows = useMemo(
    () =>
      buildOverviewDisplayRows(filteredCards, {
        groupByParent,
        groupByStack,
        expandedParentIds,
        sortByTime,
      }),
    [expandedParentIds, filteredCards, groupByParent, groupByStack, sortByTime],
  );

  const sideDisplayRows = useMemo(() => {
    if (!activeCardsView) return displayRows;
    const visible =
      visibleMonitorCards === null
        ? searchedCards
        : visibleMonitorCards.flatMap((monitorCard) => {
            const card = findSessionCardForMonitorCard(
              cardsBySessionId,
              monitorCard,
            );
            return card ? [card] : [];
          });
    return buildOverviewDisplayRows(visible, {
      groupByParent: false,
      expandedParentIds: new Set<string>(),
      sortByTime: undefined,
    });
  }, [
    activeCardsView,
    cardsBySessionId,
    displayRows,
    searchedCards,
    visibleMonitorCards,
  ]);

  useEffect(() => {
    if (!activeCardsView) setVisibleMonitorCards(null);
  }, [activeCardsView]);

  // User-driven filters reset the view; live status/catalog updates keep the
  // current page and any selections whose session ids still exist.
  useEffect(() => {
    setPagination((prev) =>
      prev.pageIndex === 0 ? prev : { ...prev, pageIndex: 0 },
    );
    setDetailsOpen(null);
  }, [
    excludedWorkspaceCwds,
    grouping,
    stackOnly,
    searchQuery,
    statusFilter,
    triageFilter,
    model,
    channel,
  ]);
  // Grouping is a view toggle, not a filter: it must not discard the batch.
  // Sessions genuinely removed by a filter are dropped by the prune below.
  useEffect(() => {
    setRowSelection({});
  }, [
    excludedWorkspaceCwds,
    searchQuery,
    statusFilter,
    stackOnly,
    triageFilter,
    model,
    channel,
  ]);
  // Prune against the filtered sessions, not the rendered rows: collapsing a
  // parent group hides child rows without removing the sessions, and a pure
  // view toggle must not destroy their selection.
  useEffect(() => {
    const validIds = new Set(filteredCards.map(getSessionIdentity));
    setRowSelection((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([identity]) => validIds.has(identity)),
      );
      return Object.keys(next).length === Object.keys(prev).length
        ? prev
        : next;
    });
  }, [filteredCards]);
  useEffect(() => {
    setPagination((prev) => {
      const lastPageIndex = Math.max(
        0,
        Math.ceil(displayRows.length / prev.pageSize) - 1,
      );
      return prev.pageIndex <= lastPageIndex
        ? prev
        : { ...prev, pageIndex: lastPageIndex };
    });
  }, [displayRows.length]);

  const selectedIdentityCount = useMemo(
    () =>
      filteredCards.reduce(
        (count, card) =>
          count + (rowSelection[getSessionIdentity(card)] ? 1 : 0),
        0,
      ),
    [filteredCards, rowSelection],
  );

  const columns = useMemo<ColumnDef<OverviewDisplayRow>[]>(
    () => [
      {
        id: 'select',
        // Same universe as the batch: rendered rows alone would leave a
        // collapsed group's selection armed with no way to clear it.
        header: () => (
          <Checkbox
            checked={
              (filteredCards.length > 0 &&
                selectedIdentityCount === filteredCards.length) ||
              (selectedIdentityCount > 0 && 'indeterminate')
            }
            onCheckedChange={(value) =>
              setRowSelection(
                value
                  ? Object.fromEntries(
                      filteredCards.map((card) => [
                        getSessionIdentity(card),
                        true,
                      ]),
                    )
                  : {},
              )
            }
            aria-label={t('sessionsOverview.selectAll')}
          />
        ),
        cell: ({ row }) => (
          <Checkbox
            checked={row.getIsSelected()}
            onCheckedChange={(value) => row.toggleSelected(!!value)}
            aria-label={t('sessionsOverview.selectSession', {
              name: row.original.card.label,
            })}
          />
        ),
        meta: {
          fixed: 'left',
          width: 40,
          fixedWidth: true,
          stopRowClick: true,
        } satisfies DataTableColumnMeta,
      },
      titleColumn({
        header: t('sessionsOverview.titleColumn'),
        renderTitle: ({ row }) => {
          const {
            card,
            depth,
            isGroupParent,
            groupKind,
            isExpanded,
            childAggregate,
            isOrphanChild,
          } = row.original;
          const identity = getSessionIdentity(card);
          return (
            <div
              className={cx(
                'min-w-0 py-0',
                depth === 1 && styles.childDepth1,
                depth >= 2 && styles.childDepth2,
              )}
              data-web-shell-overview-child-row={depth > 0 ? 'true' : undefined}
            >
              <div className="flex min-h-7 min-w-0 items-center gap-2">
                {isGroupParent && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className={cx(
                      'shrink-0 text-muted-foreground hover:text-foreground',
                      styles.groupExpandButton,
                    )}
                    aria-expanded={isExpanded}
                    aria-label={t(
                      groupKind === 'stack'
                        ? isExpanded
                          ? 'sessionsOverview.collapseStackGroup'
                          : 'sessionsOverview.expandStackGroup'
                        : isExpanded
                          ? 'sessionsOverview.collapseGroup'
                          : 'sessionsOverview.expandGroup',
                      { name: card.label },
                    )}
                    data-web-shell-overview-group-expand
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleGroupExpanded(identity);
                    }}
                  >
                    {isExpanded ? (
                      <ChevronDownIcon
                        className="size-3.5"
                        aria-hidden="true"
                      />
                    ) : (
                      <ChevronRightIcon
                        className="size-3.5"
                        aria-hidden="true"
                      />
                    )}
                  </Button>
                )}
                {depth > 0 && (
                  <CornerDownRightIcon
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                )}
                {card.color && (
                  <span
                    className={cx(styles.colorDot, colorDotClass(card.color))}
                    aria-hidden="true"
                  />
                )}
                {editingIdentity === identity ? (
                  <form
                    className="min-w-0 flex-1"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                    onSubmit={(event) => {
                      event.preventDefault();
                      saveRenameRef.current();
                    }}
                  >
                    <Input
                      autoFocus
                      value={editingNameRef.current}
                      onChange={(event) => setEditingName(event.target.value)}
                      onBlur={cancelRename}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          cancelRename();
                        }
                      }}
                      aria-label={`${t('sidebar.rename')}: ${card.label}`}
                      maxLength={256}
                      className="h-7 w-full text-xs"
                    />
                  </form>
                ) : (
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 px-1 font-semibold text-current">
                    <OverviewRowStatusCue card={card} t={t} />
                    <SessionDetailsTooltip {...sessionDetailsProps(card)}>
                      <button
                        type="button"
                        className="inline-block w-fit min-w-0 max-w-full cursor-pointer truncate border-0 bg-transparent p-0 text-start text-sm leading-5 text-current"
                        data-web-shell-session-title
                        aria-current={
                          sideSession.activeIdentity === identity
                            ? 'true'
                            : undefined
                        }
                        onClick={(event) => {
                          event.stopPropagation();
                          if (
                            event.detail > 0 &&
                            window.getSelection()?.isCollapsed === false
                          )
                            return;
                          openSession(card);
                        }}
                      >
                        {card.label}
                      </button>
                    </SessionDetailsTooltip>
                    {card.isCurrent && (
                      <Badge
                        variant="secondary"
                        className={cx(
                          'shrink-0 text-[11px]',
                          styles.currentBadge,
                        )}
                      >
                        {t('sessionsOverview.current')}
                      </Badge>
                    )}
                    {card.stack && (
                      <OverviewStackBadge
                        stack={card.stack}
                        groupMembers={
                          groupKind === 'stack'
                            ? row.original.groupMembers
                            : undefined
                        }
                        currentSessionId={card.sessionId}
                        cardsById={stackCardsById}
                        onOpenCard={openSession}
                        t={t}
                      />
                    )}
                    {card.stackImpact &&
                      card.stackImpact.blockedUpstreamCount > 0 && (
                        <Badge
                          variant="outline"
                          className="shrink-0 text-[10px] font-normal text-muted-foreground"
                          data-web-shell-overview-waiting-upstream={
                            card.stackImpact.blockedUpstreamCount
                          }
                        >
                          {t('sessionsOverview.waitingUpstream')}
                        </Badge>
                      )}
                    {card.stackImpact &&
                      card.stackImpact.downstreamCount > 0 &&
                      isStackBlockingCard(card) &&
                      !(isGroupParent && groupKind === 'stack') && (
                        <Badge
                          variant="outline"
                          className="shrink-0 text-[10px] font-normal text-muted-foreground"
                          data-web-shell-overview-downstream-impact={
                            card.stackImpact.downstreamCount
                          }
                        >
                          {t('sessionsOverview.downstreamImpactCount', {
                            count: card.stackImpact.downstreamCount,
                          })}
                        </Badge>
                      )}
                    {isOrphanChild && (
                      <Badge
                        variant="outline"
                        className="shrink-0 text-[10px] font-normal text-muted-foreground"
                        data-web-shell-overview-orphan-child
                      >
                        {t('sessionsOverview.subsessionBadge')}
                      </Badge>
                    )}
                    {childAggregate && (
                      <OverviewGroupBadges
                        aggregate={childAggregate}
                        groupKind={groupKind}
                        t={t}
                      />
                    )}
                  </div>
                )}
              </div>
              <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  className="max-w-[40%] truncate"
                  data-web-shell-session-workspace
                  title={
                    openSessionContext(card)
                      ? t('sidebar.noWorkspace')
                      : card.workspaceCwd
                  }
                >
                  {openSessionContext(card)
                    ? t('sidebar.noWorkspace')
                    : workspaceLabelForCwd(
                        card.workspaceCwd,
                        registeredWorkspaces,
                      )}
                </span>
                {card.gitBranch && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span
                      className="min-w-0 truncate"
                      data-web-shell-session-git
                      title={card.gitBranch}
                    >
                      {card.gitBranch}
                    </span>
                  </>
                )}
                {card.worktree?.worktreeRemoved && (
                  <span
                    className="inline-flex shrink-0 items-center"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="shrink-0"
                      data-web-shell-session-restore-worktree
                      title={
                        card.worktree.canRestore === true
                          ? t('sessionsOverview.restoreWorktree')
                          : t('sessionsOverview.restoreWorktreeUnavailable')
                      }
                      aria-label={
                        card.worktree.canRestore === true
                          ? t('sessionsOverview.restoreWorktree')
                          : t('sessionsOverview.restoreWorktreeUnavailable')
                      }
                      aria-busy={restoringIds.has(identity) || undefined}
                      disabled={
                        batchBusy ||
                        busyIds.has(identity) ||
                        restoringIds.has(identity) ||
                        !restoreWorktreeEnabled ||
                        card.worktree.canRestore !== true
                      }
                      onClick={() => restoreWorktree(card)}
                    >
                      {restoringIds.has(identity)
                        ? t('sessionsOverview.restoringWorktree')
                        : t('sessionsOverview.restoreWorktree')}
                    </Button>
                  </span>
                )}
                <SessionPrBadge
                  prs={card.prs ?? []}
                  sessionId={card.sessionId}
                  workspaceCwd={
                    openSessionContext(card) ? undefined : card.workspaceCwd
                  }
                />
              </div>
              {modelEnabled && row.original.groupMembers && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  aria-label={`${t('sessionsOverview.selectGroup')}: ${card.label}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    const members = row.original.groupMembers ?? [];
                    setRowSelection((prev) => ({
                      ...prev,
                      ...Object.fromEntries(
                        members.map((member) => [
                          getSessionIdentity(member),
                          true,
                        ]),
                      ),
                    }));
                  }}
                >
                  {t('sessionsOverview.selectGroup')}
                </Button>
              )}
              {modelEnabled && (
                <div className="truncate text-xs text-muted-foreground md:hidden">
                  {modelRows.get(identity)?.current?.model ?? '—'}
                </div>
              )}
              <OverviewMobileProgressStrip
                card={card}
                childAggregate={childAggregate}
                groupKind={groupKind}
                t={t}
              />
            </div>
          );
        },
        meta: {
          fixed: 'left',
          // Compact mode hides the right edge column, so this shadow spacer
          // would sit at the table's end and add 30px of scroll width; 220px
          // also keeps the compact minimum width under the narrowest split
          // shell's 290px table container.
          fixedEdge: !sideSession.sideBySideActive,
          width: sideSession.sideBySideActive ? 220 : 260,
          fluidWeight: 80,
          truncate: (row) => editingIdentity !== getSessionIdentity(row.card),
        },
      }),
      {
        id: 'status',
        header: t('sessionsOverview.statusColumn'),
        cell: ({ row }) => (
          <OverviewStatusCell card={row.original.card} t={t} />
        ),
        meta: { width: 144, fluidWeight: 0 } satisfies DataTableColumnMeta,
      },
      ...(modelEnabled
        ? [
            {
              id: 'model',
              header: t('sessionsOverview.modelColumn'),
              cell: ({ row }) => {
                const current = modelRows.get(
                  getSessionIdentity(row.original.card),
                )?.current;
                return current ? (
                  <div title={`${current.model} · ${current.channel}`}>
                    <div className="truncate">{current.model}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {current.channel}
                    </div>
                  </div>
                ) : (
                  '—'
                );
              },
              meta: {
                width: 180,
                fluidWeight: 0,
              } satisfies DataTableColumnMeta,
            } satisfies ColumnDef<OverviewDisplayRow>,
          ]
        : []),
      {
        id: 'updatedAt',
        accessorFn: (row) => row.card.updatedAt ?? '',
        header: ({ column }) => (
          <Button
            ref={(button) => {
              // Ending rename recreates the header; focus its new button.
              if (button && focusSortAfterRenameRef.current) {
                focusSortAfterRenameRef.current = false;
                button.focus();
              }
            }}
            type="button"
            variant="ghost"
            size="xs"
            className="px-0 text-sm"
            onClick={() => {
              if (editingIdentity) {
                focusSortAfterRenameRef.current = true;
                cancelRename();
              }
              column.toggleSorting();
            }}
          >
            {t('sessionsOverview.time')}
            <ArrowUpDownIcon className="size-3" />
          </Button>
        ),
        cell: ({ row }) => (
          <span className="block max-w-full truncate text-xs text-current">
            {row.original.card.updatedAt
              ? formatRelativeTime(row.original.card.updatedAt, t)
              : ''}
          </span>
        ),
        meta: {
          width: 96,
          fluidWeight: 5,
        } satisfies DataTableColumnMeta,
      },
      {
        id: 'actions',
        header: t('sessionsOverview.actions'),
        cell: ({ row }) => {
          const card = row.original.card;
          const busy = busyIds.has(getSessionIdentity(card));
          const canArchive = canArchiveCard(card);
          const canDelete = canDeleteCard(card);
          const canRename = canRenameCard(card);
          const canExport = canExportCard(card);
          const showStopControl =
            isCancellableCard(card) && !isLiveVoiceCard(card);
          const showReleaseControl =
            !showStopControl &&
            card.isLive &&
            !isCurrentCard(card) &&
            !isLiveVoiceCard(card);
          const canCancel = canCancelCard(card);
          const canRelease = canReleaseCard(card);
          const controlUnavailableTitle = isAmbiguousLiveCard(card)
            ? t('sessionsOverview.ambiguousSessionUnavailable')
            : t('sessionsOverview.actionUnavailable');
          const hasLiveControl = showStopControl || showReleaseControl;
          const iconBtnSizeClass = hasLiveControl ? 'h-6 w-[22px]' : undefined;
          return (
            <div
              className={cx(
                'flex items-center justify-center [&_button]:cursor-pointer',
                hasLiveControl ? 'gap-px' : 'gap-1',
              )}
            >
              <SessionDetailsTooltip {...sessionDetailsProps(card, true)}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cx(
                    'shrink-0 text-muted-foreground hover:text-foreground',
                    iconBtnSizeClass,
                  )}
                  disabled={Boolean(editingIdentity)}
                  aria-label={t('sessionsOverview.details', {
                    name: card.label,
                  })}
                  data-web-shell-session-details
                >
                  <InfoIcon className="size-4" />
                </Button>
              </SessionDetailsTooltip>
              {showStopControl && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cx(
                    'shrink-0 text-destructive hover:text-destructive',
                    iconBtnSizeClass,
                  )}
                  disabled={batchBusy || busy || !canCancel}
                  onClick={() =>
                    setControlTarget({ mutation: 'cancel', cards: [card] })
                  }
                  aria-label={t('sessionsOverview.stopTurn')}
                  title={
                    canCancel
                      ? t('sessionsOverview.stopTurnHint')
                      : controlUnavailableTitle
                  }
                  data-web-shell-session-stop
                >
                  <SquareIcon className="size-3.5" />
                </Button>
              )}
              {showReleaseControl && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cx(
                    'shrink-0 text-muted-foreground hover:text-foreground',
                    iconBtnSizeClass,
                  )}
                  disabled={batchBusy || busy || !canRelease}
                  onClick={() =>
                    setControlTarget({ mutation: 'release', cards: [card] })
                  }
                  aria-label={t('sessionsOverview.releaseSession')}
                  title={
                    canRelease
                      ? t('sessionsOverview.releaseSessionHint')
                      : controlUnavailableTitle
                  }
                  data-web-shell-session-release
                >
                  <PowerOffIcon className="size-3.5" />
                </Button>
              )}
              {(isCurrentCard(card) || sessionMetadataEnabled) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cx(
                    'shrink-0 text-muted-foreground hover:text-foreground',
                    iconBtnSizeClass,
                  )}
                  disabled={batchBusy || busy || !canRename}
                  onClick={() => startRename(card)}
                  aria-label={t('sidebar.rename')}
                  title={
                    canRename
                      ? t('sidebar.rename')
                      : t('sessionsOverview.actionUnavailable')
                  }
                >
                  <PencilIcon className="size-4" />
                </Button>
              )}
              {(isCurrentCard(card) || sessionMetadataEnabled) &&
                !openSessionContext(card) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className={cx(
                      'shrink-0 text-muted-foreground hover:text-foreground',
                      iconBtnSizeClass,
                    )}
                    disabled={batchBusy || busy || !canRename}
                    onClick={() => startBindPr(card)}
                    aria-label={t('sessionsOverview.bindPr')}
                    title={
                      canRename
                        ? t('sessionsOverview.bindPr')
                        : t('sessionsOverview.actionUnavailable')
                    }
                  >
                    <GitPullRequestIcon className="size-4" />
                  </Button>
                )}
              {(canExportSessions || canExportWorkspaceSessions) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cx(
                    'shrink-0 text-muted-foreground hover:text-foreground',
                    iconBtnSizeClass,
                  )}
                  disabled={batchBusy || busy || !canExport}
                  onClick={() => handleExport(card)}
                  aria-label={t('sidebar.export')}
                  title={
                    canExport
                      ? t('sidebar.export')
                      : t('sessionsOverview.actionUnavailable')
                  }
                >
                  <DownloadIcon className="size-4" />
                </Button>
              )}
              {canMoveCard(card) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className={cx(
                    'shrink-0 text-muted-foreground hover:text-foreground',
                    iconBtnSizeClass,
                  )}
                  disabled={
                    batchBusy ||
                    busy ||
                    moveSubmitting ||
                    isMoveCardRunning(card)
                  }
                  onClick={(event) =>
                    requestMoveCardsWithRestore([card], event.currentTarget)
                  }
                  aria-label={t('sidebar.moveToWorkspace')}
                  title={
                    isMoveCardRunning(card)
                      ? t('sidebar.moveRunningDisabled')
                      : t('sidebar.moveToWorkspace')
                  }
                  data-web-shell-overview-row-move=""
                >
                  <FolderSymlinkIcon className="size-4" />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={cx(
                  'shrink-0 text-muted-foreground hover:text-foreground',
                  iconBtnSizeClass,
                )}
                disabled={batchBusy || busy || !canArchive}
                onClick={() => setArchiveTarget([card])}
                aria-label={t('sidebar.archive')}
                title={
                  canArchive
                    ? t('sidebar.archive')
                    : t('sessionsOverview.actionUnavailable')
                }
              >
                <ArchiveIcon className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={cx(
                  'shrink-0 text-destructive hover:text-destructive',
                  iconBtnSizeClass,
                )}
                disabled={batchBusy || busy || !canDelete}
                onClick={() => setDeleteTarget([card])}
                aria-label={t('sidebar.delete')}
                title={
                  canDelete
                    ? t('sidebar.delete')
                    : t('sessionsOverview.actionUnavailable')
                }
              >
                <Trash2Icon className="size-4" />
              </Button>
            </div>
          );
        },
        meta: {
          fixed: 'right',
          fixedEdge: true,
          width: 220,
          fixedWidth: true,
          headerClassName: 'text-center',
          stopRowClick: true,
        } satisfies DataTableColumnMeta,
      },
    ],
    [
      batchBusy,
      busyIds,
      stackCardsById,
      canArchiveCard,
      canCancelCard,
      canDeleteCard,
      canExportCard,
      canMoveCard,
      isMoveCardRunning,
      moveSubmitting,
      requestMoveCardsWithRestore,
      canExportSessions,
      canExportWorkspaceSessions,
      canReleaseCard,
      canRenameCard,
      cancelRename,
      editingIdentity,
      filteredCards,
      modelEnabled,
      modelRows,
      handleExport,
      isAmbiguousLiveCard,
      isCurrentCard,
      openSession,
      registeredWorkspaces,
      restoreWorktree,
      restoreWorktreeEnabled,
      restoringIds,
      selectedIdentityCount,
      sessionMetadataEnabled,
      sessionDetailsProps,
      sideSession.activeIdentity,
      sideSession.sideBySideActive,
      startBindPr,
      startRename,
      t,
      toggleGroupExpanded,
    ],
  );

  const columnVisibility = sideSession.sideBySideActive
    ? OVERVIEW_COMPACT_COLUMN_VISIBILITY
    : OVERVIEW_FULL_COLUMN_VISIBILITY;

  const useMobileList = isNarrowOverview && !sideSession.sideBySideActive;
  const mobileLoadMore = useMobileLoadMore({
    enabled: useMobileList && managed.providerFilter !== 'managed',
    displayRows,
    pageSize: pagination.pageSize,
    activeIdentity: sideSession.sideOpen ? sideSession.activeIdentity : null,
    excludedWorkspaceCwds,
    groupByParent,
    groupByStack,
    stackOnly,
    searchQuery,
    statusFilter,
    triageFilter,
    model,
    channel,
  });
  const handleMobilePageSizeChange = useCallback((nextSize: number) => {
    writeOverviewPageSize(nextSize);
    setPagination({ pageIndex: 0, pageSize: nextSize });
  }, []);

  const table = useReactTable({
    data: displayRows,
    columns,
    state: { sorting, pagination, rowSelection, columnVisibility },
    onSortingChange: setSorting,
    onPaginationChange: setPagination,
    onRowSelectionChange: setRowSelection,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getRowId: (row) => getSessionIdentity(row.card),
    manualSorting: true,
    autoResetPageIndex: false,
  });
  const visibleRows = useMobileList
    ? table
        .getPrePaginationRowModel()
        .rows.slice(0, mobileLoadMore.visibleCount)
    : table.getRowModel().rows;
  const clampPending =
    !useMobileList &&
    pagination.pageIndex > Math.max(0, table.getPageCount() - 1);
  useEffect(() => {
    // A shrinking catalog can leave the page empty until the clamp commits.
    if (clampPending) return;
    if (
      editingIdentity &&
      !visibleRows.some((row) => row.id === editingIdentity)
    ) {
      cancelRename();
    }
    setDetailsOpen((current) =>
      current && !visibleRows.some((row) => row.id === current.identity)
        ? null
        : current,
    );
  }, [visibleRows, clampPending, editingIdentity, cancelRename]);
  const visibleSelectedCards = table
    .getSortedRowModel()
    .rows.filter((row) => row.getIsSelected())
    .map((row) => row.original.card);
  const visibleSelectedIds = new Set(
    visibleSelectedCards.map(getSessionIdentity),
  );
  // Selection is a set of sessions, not of rendered rows: a collapsed group's
  // selected children stay actionable, matching how paging already behaves.
  const selectedCards = [
    ...visibleSelectedCards,
    ...filteredCards.filter((card) => {
      const identity = getSessionIdentity(card);
      return rowSelection[identity] && !visibleSelectedIds.has(identity);
    }),
  ];
  const selectedCount = selectedCards.length;
  const canOpenSelection =
    selectedCount > 0 &&
    selectedCount <= MAX_SPLIT_PANES &&
    selectedCards.every((selected) =>
      cards.every(
        (card) =>
          card.sessionId !== selected.sessionId ||
          card.workspaceCwd === selected.workspaceCwd,
      ),
    ) &&
    // Standalone rows open through the standalone route only: the split/tab
    // paths sanitize them away, so an enabled button would no-op silently.
    selectedCards.every((selected) => !openSessionContext(selected));
  const canArchiveSelection =
    selectedCount > 0 && selectedCards.every(canArchiveCard);
  const canDeleteSelection =
    selectedCount > 0 && selectedCards.every(canDeleteCard);
  const cancellableSelectedCards = selectedCards.filter(canCancelCard);
  const releasableSelectedCards = selectedCards.filter(canReleaseCard);
  const movableSelectedCards = selectedCards.filter(
    (card) => !isMoveCardRunning(card) && canMoveCard(card),
  );
  const splitIds = selectedCards.map((card) => card.sessionId);
  const mobileSelectionAllowed =
    useMobileList &&
    overviewView === 'sessions' &&
    managed.providerFilter !== 'managed';
  const mobileSelection = useMobileSelectionMode({
    useMobileList: mobileSelectionAllowed,
    displayRows,
    filteredCards,
    selectedCards,
    selectedIdentityCount,
    setRowSelection,
    clearLocalSelection,
  });
  useEffect(() => {
    const panel = panelRef.current;
    const viewport = panel?.parentElement;
    const tableViewport = panel?.querySelector<HTMLElement>(
      '[data-slot="data-table-viewport"]',
    );
    if (
      !panel ||
      !viewport ||
      !tableViewport ||
      typeof ResizeObserver === 'undefined'
    ) {
      if (useMobileList) setFooterSticky(false);
      return;
    }
    const update = () => {
      const naturalHeight =
        panel.scrollHeight -
        tableViewport.clientHeight +
        tableViewport.scrollHeight;
      const viewportStyle = getComputedStyle(viewport);
      const viewportContentHeight =
        viewport.clientHeight -
        (Number.parseFloat(viewportStyle.paddingTop) || 0) -
        (Number.parseFloat(viewportStyle.paddingBottom) || 0);
      // Sticky decorations add 13px to the measured height
      // (pt-3 +12, border-t +1). Keep a small hysteresis around the
      // normalized threshold to avoid oscillation.
      setFooterSticky(
        (prev) => naturalHeight > viewportContentHeight + (prev ? 12 : 1),
      );
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    observer.observe(viewport);
    observer.observe(tableViewport);
    const table = tableViewport.querySelector('[data-slot="table"]');
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, [
    managed.providerFilter,
    displayRows.length,
    pagination.pageSize,
    effectiveViewMode,
    sideSession.sideBySideActive,
    sideSession.sideOpen,
    useMobileList,
  ]);

  const emptyListContent = (
    <OverviewEmptyMessage
      loading={loading}
      error={visibleError}
      cardCount={cards.length}
      searchQuery={searchQuery}
      statusFilter={statusFilter}
      stackOnly={stackOnly}
      excludedWorkspaceCount={excludedWorkspaceCwds.size}
    />
  );

  const workspaceFilterLabel =
    excludedWorkspaceCwds.size === 0
      ? t('sessionsOverview.workspaceAll')
      : t('sessionsOverview.workspacesSelected', {
          count: workspaceOptions.filter(
            (option) => !excludedWorkspaceCwds.has(option.cwd),
          ).length,
          total: workspaceOptions.length,
        });

  const viewSwitch =
    overviewView === 'sessions' ? (
      <OverviewViewSwitch
        value={effectiveViewMode}
        onChange={changeViewMode}
        disabled={managedOnly}
        disabledHint={
          managedOnly ? t('sessionsOverview.viewCardsManagedHint') : undefined
        }
      />
    ) : undefined;

  const toolbar = (
    <OverviewDesktopToolbar
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      showWorkspaceFilter={managed.providerFilter !== 'managed'}
      workspaceOptions={workspaceOptions}
      workspaceFilterOpen={workspaceFilterOpen}
      onWorkspaceFilterOpenChange={setWorkspaceFilterOpen}
      workspaceFilterLabel={workspaceFilterLabel}
      excludedWorkspaceCwds={excludedWorkspaceCwds}
      onExcludedWorkspaceCwdsChange={setExcludedWorkspaceCwds}
      resourceHeadroom={resourceHeadroom}
      language={language}
      onInspectDaemonResource={onInspectDaemonResource}
      refreshing={refreshing}
      onRefresh={refresh}
      viewSwitch={viewSwitch}
    />
  );

  const modelControlsDisabled =
    batchBusy ||
    !available ||
    !features?.includes('session_set_model') ||
    typeof workspace.client.setSessionModel !== 'function';
  const modelRowValues = useMemo(() => [...modelRows.values()], [modelRows]);
  const modelSwitchControls =
    modelEnabled || (!managedOnly && selectedCards.length > 0) ? (
      <OverviewModelControls
        {...modelControls}
        rows={modelRowValues}
        selected={selectedCards.map((card) => {
          const row = modelRows.get(getSessionIdentity(card)) ?? {
            card,
            status: 'ready' as const,
            routes: [],
          };
          if (isAmbiguousLiveCard(card) || !canControlOwnerWorkspace(card)) {
            return { card, status: 'unsupported' as const, routes: [] };
          }
          return cardHasLiveWork(card) && row.status === 'ready'
            ? { ...row, status: 'busy' as const }
            : row;
        })}
        disabled={modelControlsDisabled}
        modelsEnabled={modelEnabled}
        prBatchDisabled={batchBusy || !available}
        switchOnly={isNarrowOverview}
        isManagedOnly={managedOnly}
        isRestrictedCard={(c) =>
          isAmbiguousLiveCard(c) || !canControlOwnerWorkspace(c)
        }
      />
    ) : null;

  const handleOverviewTabKeyDown = (event: {
    key: string;
    preventDefault: () => void;
    currentTarget: HTMLButtonElement;
  }): void => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const count = overviewViews.length;
    const delta = event.key === 'ArrowLeft' ? -1 : 1;
    const next =
      overviewViews[
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? count - 1
            : (overviewViews.indexOf(overviewView) + delta + count) % count
      ]!;
    setOverviewViewState(next);
    setPendingTabFocus(next);
  };

  const canControlTasks = (
    owner: SessionIdentity & { isStandalone: boolean },
  ) => {
    const card = findSessionCardForMonitorCard(cardsBySessionId, owner);
    return (
      !!card?.isLive &&
      !isLiveVoiceCard(card) &&
      !isAmbiguousLiveCard(card) &&
      canControlOwnerWorkspace(card)
    );
  };

  const parentCatalogLoading = loading || otherLoading;
  const parentCatalogError =
    visibleError?.message ??
    (otherErroredCwds.length > 0 ? otherErroredCwds.join(', ') : undefined);
  const parentCatalogHasError = Boolean(
    restoreRetry || error || otherWorkspaceStale || otherErroredCwds.length > 0,
  );
  const scopedCatalogIncomplete =
    loading ||
    Boolean(error) ||
    stale ||
    Boolean(nextCursor) ||
    truncated ||
    liveMergeFailed;
  const parentCatalogUnsettledWorkspaces = [
    ...(scopedCatalogIncomplete && scopedWorkspaceCwd
      ? [scopedWorkspaceCwd]
      : []),
    ...otherNotReadyCwds,
    ...otherErroredCwds,
  ];
  const subSessionsOverview = (
    <SubSessionsOverview
      parentScope={parentScope}
      cards={cards}
      excludedWorkspaceCwds={excludedWorkspaceCwds}
      workspaceOptions={workspaceOptions}
      searchQuery={searchQuery}
      workspaceCwd={workspaceCwd}
      catalogSummaries={catalogSummaries}
      catalogLoading={parentScope ? parentCatalogLoading : loading}
      catalogError={parentScope ? parentCatalogError : visibleError?.message}
      catalogUnsettledWorkspaces={
        parentScope ? parentCatalogUnsettledWorkspaces : undefined
      }
      canCancelCard={canCancelCard}
      isCurrentCard={isCurrentCard}
      onOpenLocalSession={openSession}
      onOpenInPanel={onOpenSessionInPanel}
      onRestoreWorktree={restoreWorktreeEnabled ? restoreWorktree : undefined}
      restoringIds={restoringIds}
      onRefreshCatalog={() => reloadData()}
      onRefreshWorkspace={(cwd) =>
        sessionCatalogController.refreshWorkspace(cwd)
      }
      refreshVersion={overviewRefreshVersion}
    />
  );
  if (parentScope) {
    return (
      <>
        <Input
          type="search"
          aria-label={t('sessionsOverview.searchPlaceholder')}
          placeholder={t('sessionsOverview.searchPlaceholder')}
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
        />
        {(actionError || parentCatalogError) && (
          <div className={styles.notice} role="alert">
            <span>
              {actionError ??
                `${t('sessionsOverview.loadFailed')}: ${parentCatalogError}`}
            </span>
            {parentCatalogHasError && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={refreshing}
                onClick={refresh}
              >
                {t('common.retry')}
              </Button>
            )}
          </div>
        )}
        <div
          className="min-h-0 flex-1 overflow-auto"
          data-web-shell-parent-overview-scroll
        >
          {subSessionsOverview}
        </div>
      </>
    );
  }
  const overviewContent = (
    <div
      ref={panelRef}
      tabIndex={-1}
      className={cx(
        styles.panel,
        sideSession.sideBySideActive && styles.compactQueue,
      )}
      data-web-shell-session-panel
      data-web-shell-overview-compact={
        sideSession.sideBySideActive ? 'true' : undefined
      }
      onMouseDownCapture={(event) => {
        const target = event.target as HTMLElement;
        if (
          editingCard &&
          event.button === 0 &&
          target.closest('[data-web-shell-session-table-viewport] tr') &&
          !target.closest('input')
        ) {
          event.preventDefault();
        }
      }}
    >
      {/* Search, workspace filter, and manual refresh. */}
      {isNarrowOverview ? (
        mobileSelection.activeSelectionMode ? (
          <OverviewMobileSelectionBar
            selectedCount={selectedCount}
            hiddenSelectedCount={mobileSelection.hiddenSelectedCount}
            selectableCount={filteredCards.length}
            allSelected={mobileSelection.allFilteredSelected}
            onCancel={mobileSelection.exitSelectionMode}
            onSelectAll={mobileSelection.selectAllFiltered}
            onClearAll={clearLocalSelection}
          />
        ) : (
          <OverviewMobileToolbar
            searchQuery={searchQuery}
            onSearchQueryChange={setSearchQuery}
            statusFilter={statusFilter}
            onStatusFilterChange={handleStatusFilterChange}
            filterCounts={filterCounts}
            workspaceOptions={workspaceOptions}
            excludedWorkspaceCwds={excludedWorkspaceCwds}
            onExcludedWorkspaceCwdsChange={setExcludedWorkspaceCwds}
            groupByParent={groupByParent}
            onGroupByParentChange={handleGroupByParentChange}
            groupByStack={groupByStack}
            onGroupByStackChange={handleGroupByStackChange}
            stackOnly={stackOnly}
            onStackOnlyChange={handleStackOnlyChange}
            sorting={sorting}
            onSortingChange={setSorting}
            pageSize={pagination.pageSize}
            pageSizes={OVERVIEW_PAGE_SIZES}
            onPageSizeChange={handleMobilePageSizeChange}
            isManagedOnly={managed.providerFilter === 'managed'}
            showQuickFilters={overviewView === 'sessions' && !activeCardsView}
            refreshing={refreshing}
            onRefresh={refresh}
            onEnterSelectionMode={
              mobileSelectionAllowed && !activeCardsView
                ? mobileSelection.enterSelectionMode
                : undefined
            }
            viewSwitch={viewSwitch}
            managedOnlyHint={
              managedOnly
                ? t('sessionsOverview.viewCardsManagedHint')
                : undefined
            }
            resultCount={
              activeCardsView
                ? searchedCards.length +
                  (managed.providerFilter === 'all' ? managedCount : 0)
                : localSessionsView && triageFilter !== null
                  ? filteredCards.length +
                    (managed.providerFilter === 'all' ? managedCount : 0)
                  : undefined
            }
            triageFilter={
              localSessionsView && !activeCardsView ? triageFilter : null
            }
            onClearTriageFilter={
              localSessionsView && !activeCardsView
                ? () => handleTriageFilterChange(null)
                : undefined
            }
            showSessionSections={
              overviewView === 'sessions' && !activeCardsView
            }
            resourceHeadroom={resourceHeadroom}
            language={language}
            onInspectDaemonResource={onInspectDaemonResource}
            modelFilter={
              modelEnabled
                ? {
                    rows: modelRowValues,
                    model,
                    channel,
                    loading: modelControls.loading,
                    disabled: modelControlsDisabled,
                    onModel: modelControls.onModel,
                    onChannel: modelControls.onChannel,
                    onRefresh: modelControls.onRefresh,
                  }
                : undefined
            }
          />
        )
      ) : (
        toolbar
      )}
      {managed.enabled && (
        <ManagedFleetProviderTabs
          value={managed.providerFilter}
          onChange={managed.setProviderFilter}
          localCount={searchedCards.length}
          managedCount={managed.managedCount}
          managedAttentionCount={managed.managedAttentionCount}
        />
      )}
      {managed.providerFilter !== 'managed' && (
        <div
          className={cx(
            'flex flex-wrap items-center justify-between gap-2',
            styles.touchControlBar,
          )}
        >
          <div
            className="flex flex-wrap items-center gap-1"
            role="tablist"
            aria-label={t('sessionsOverview.view.switchLabel')}
            data-web-shell-overview-view-switch
          >
            {overviewViews.map((view) => (
              <Button
                key={view}
                id={`sessions-overview-tab-${view}`}
                type="button"
                role="tab"
                size="sm"
                variant={overviewView === view ? 'secondary' : 'ghost'}
                aria-selected={overviewView === view}
                aria-controls="sessions-overview-panel"
                tabIndex={overviewView === view ? 0 : -1}
                data-web-shell-overview-view={view}
                onKeyDown={handleOverviewTabKeyDown}
                onClick={() => {
                  setOverviewViewState(view);
                  setPendingTabFocus(view);
                }}
              >
                {t(`sessionsOverview.view.${view}`)}
              </Button>
            ))}
          </div>
          {!isNarrowOverview && sideSession.supported && (
            <OverviewSidePanelToggle
              compact
              enabled={sideSession.sidePanelEnabled}
              onToggle={sideSession.toggleSidePanelEnabled}
            />
          )}
        </div>
      )}
      {!isNarrowOverview &&
        overviewView === 'sessions' &&
        effectiveViewMode === 'list' && (
          <OverviewDesktopFilterBar
            statusFilter={statusFilter}
            onStatusFilterChange={handleStatusFilterChange}
            filterCounts={filterCounts}
            prSub={prSub}
            groupByParent={groupByParent}
            onGroupByParentChange={toggleGroupByParent}
            groupByStack={groupByStack}
            onGroupByStackChange={toggleGroupByStack}
            stackOnly={stackOnly}
            onStackOnlyChange={() => setStackOnly((prev) => !prev)}
            isManagedOnly={managed.providerFilter === 'managed'}
            managedOnlyHint={
              managedOnly
                ? t('sessionsOverview.viewCardsManagedHint')
                : undefined
            }
          />
        )}
      <OverviewPrSubFilterBar
        visible={
          isNarrowOverview &&
          localSessionsView &&
          effectiveViewMode === 'list' &&
          (statusFilter === 'prAttention' || prSub.value !== 'all')
        }
        state={prSub}
      />

      {popupBlocked && (
        <div className={styles.notice} role="alert">
          {t('sessionsOverview.popupBlocked')}
        </div>
      )}
      {actionError && (
        <div className={styles.notice} role="alert">
          {actionError}
        </div>
      )}
      {visibleError &&
        cards.length > 0 &&
        managed.providerFilter !== 'managed' &&
        !activeCardsView && (
          <div className={styles.notice} role="alert">
            {t('sessionsOverview.loadFailed')}: {visibleError.message}
          </div>
        )}
      {(stale || otherWorkspaceStale || standaloneStale) &&
        cards.length > 0 &&
        !loading &&
        !refreshing &&
        !error &&
        managed.providerFilter !== 'managed' && <OverviewStaleNotice />}
      <div
        id="sessions-overview-panel"
        role="tabpanel"
        aria-labelledby={
          managed.providerFilter !== 'managed'
            ? `sessions-overview-tab-${overviewView}`
            : undefined
        }
        className={styles.viewPanel}
      >
        {overviewView === 'runningTasks' && (
          <RunningTasksOverview
            key={JSON.stringify([liveStateBatchEnabled, taskWorkspaces])}
            client={workspace.client}
            workspaces={liveStateBatchEnabled ? taskWorkspaces : undefined}
            maxBatchWorkspaces={
              workspace.capabilities?.limits?.maxSessionLiveStateBatchWorkspaces
            }
            search={searchQuery}
            excluded={excludedWorkspaceCwds}
            type={taskType}
            setType={setTaskType}
            refreshVersion={overviewRefreshVersion}
            canStop={(row) => canControlTasks({ ...row, isStandalone: false })}
            onOpen={(row) => {
              const card = findSessionCardForMonitorCard(cardsBySessionId, {
                ...row,
                isStandalone: false,
              });
              if (card) openSession(card);
              else
                onOpenSession(row.sessionId, row.workspaceCwd, {
                  kind: 'workspace',
                  cwd: row.workspaceCwd,
                });
            }}
          />
        )}
        {overviewView === 'supervisor' && (
          <SessionSupervisor
            key={JSON.stringify([
              workspaceCwd,
              searchQuery,
              model,
              channel,
              ...excludedWorkspaceCwds,
            ])}
            workspaces={visibleWorkspaces ?? []}
            cards={searchedCards}
            unavailable={!available || !!error}
            onOpen={openSession}
          />
        )}
        {overviewView === 'subSessions' && subSessionsOverview}
        {overviewView === 'sessions' &&
          managed.enabled &&
          managed.providerFilter !== 'local' && (
            <ManagedFleetPendingQueue
              items={managed.fleet.snapshot.pendingQueue}
              searchQuery={searchQuery}
              statusFilter={effectiveStatusFilter}
              onOpenSession={managed.onOpenSession}
            />
          )}
        {overviewView === 'sessions' &&
          managed.providerFilter !== 'managed' && (
            <>
              {managed.enabled && managed.providerFilter === 'all' && (
                <ManagedFleetSectionHeader
                  provider="local"
                  count={
                    activeCardsView
                      ? searchedCards.length
                      : filteredCards.length
                  }
                />
              )}
              {activeCardsView ? (
                <OverviewMonitorCards
                  sessions={mergedSessions}
                  standaloneSessions={standaloneSessions}
                  workspaces={visibleWorkspaces ?? registeredWorkspaces}
                  currentSessionId={connection.sessionId}
                  currentIsStandalone={currentContextKind === 'standalone'}
                  loading={loading || otherLoading}
                  error={visibleError}
                  notReadyCwds={otherNotReadyCwds}
                  erroredCwds={otherErroredCwds}
                  searchQuery={searchQuery}
                  searchedCards={searchedCards}
                  compact={sideSession.sideBySideActive}
                  gridState={monitorGridState}
                  onGridStateChange={setMonitorGridState}
                  onOpenCard={openMonitorCard}
                  onStopCard={stopMonitorCard}
                  canStopCard={canStopMonitorCard}
                  canControlTasks={canControlTasks}
                  onOpenSplit={onOpenSplit}
                  onVisibleCardsChange={handleVisibleMonitorCardsChange}
                />
              ) : (
                <>
                  {!useMobileList && modelSwitchControls}
                  {isNarrowOverview &&
                    (triage.total > 0 || triageFilter !== null) && (
                      <OverviewTriageSummary
                        summary={triage}
                        activeFilter={triageFilter}
                        onFilterChange={handleTriageFilterChange}
                      />
                    )}
                  <TooltipProvider delayDuration={300}>
                    {useMobileList ? (
                      <OverviewMobileList
                        table={table}
                        visibleLimit={mobileLoadMore.visibleCount}
                        footer={
                          <OverviewMobileLoadMore
                            visibleCount={mobileLoadMore.visibleCount}
                            totalCount={displayRows.length}
                            remainingCount={mobileLoadMore.remainingCount}
                            onLoadMore={mobileLoadMore.loadMore}
                          />
                        }
                        emptyContent={emptyListContent}
                        activeIdentity={sideSession.activeIdentity}
                        cardsById={stackCardsById}
                        registeredWorkspaces={registeredWorkspaces}
                        modelEnabled={modelEnabled}
                        modelRows={modelRows}
                        editingIdentity={editingIdentity}
                        editingName={editingName}
                        onEditingNameChange={setEditingName}
                        onSaveRename={() => saveRenameRef.current()}
                        onCancelRename={cancelRename}
                        busyIds={busyIds}
                        restoringIds={restoringIds}
                        batchBusy={batchBusy}
                        selectionMode={mobileSelection.activeSelectionMode}
                        restoreWorktreeEnabled={restoreWorktreeEnabled}
                        sessionMetadataEnabled={sessionMetadataEnabled}
                        exportEnabled={
                          canExportSessions || canExportWorkspaceSessions
                        }
                        isCurrentCard={isCurrentCard}
                        isAmbiguousLiveCard={isAmbiguousLiveCard}
                        canArchiveCard={canArchiveCard}
                        canDeleteCard={canDeleteCard}
                        canCancelCard={canCancelCard}
                        canReleaseCard={canReleaseCard}
                        canRenameCard={canRenameCard}
                        canExportCard={canExportCard}
                        canMoveCard={canMoveCard}
                        isMoveCardRunning={isMoveCardRunning}
                        onOpenSession={openSession}
                        onToggleGroupExpanded={toggleGroupExpanded}
                        onEnterGroupSelection={
                          mobileSelection.enterSelectionModeWithSelection
                        }
                        onRestoreWorktree={restoreWorktree}
                        onStartRename={startRename}
                        onStartBindPr={startBindPr}
                        onExport={handleExport}
                        onRequestMove={(card, restoreFocusTarget) =>
                          requestMoveCardsWithRestore(
                            [card],
                            restoreFocusTarget ?? null,
                          )
                        }
                        onRequestControl={(mutation, card) =>
                          setControlTarget({ mutation, cards: [card] })
                        }
                        onRequestArchive={(card) => setArchiveTarget([card])}
                        onRequestDelete={(card) => setDeleteTarget([card])}
                        getSessionDetailsProps={sessionDetailsProps}
                      />
                    ) : (
                      <DataTable
                        table={table}
                        emptyContent={emptyListContent}
                        className={styles.tableViewport}
                        rowClassName={(row) =>
                          cx(
                            'cursor-pointer',
                            sideSession.activeIdentity === row.id &&
                              styles.activeRow,
                          )
                        }
                        onRowClick={(row) => {
                          if (
                            editingCard ||
                            window.getSelection()?.isCollapsed === false
                          )
                            return;
                          openSession(row.original.card);
                        }}
                        data-web-shell-session-table-viewport
                      />
                    )}
                  </TooltipProvider>

                  {displayRows.length > 0 && !useMobileList && (
                    <div
                      className={cx(
                        'flex flex-wrap items-center gap-2',
                        styles.touchControlBar,
                        footerSticky &&
                          'sticky bottom-0 z-30 border-t bg-background pt-3 shadow-[0_16px_0_var(--background)]',
                      )}
                      data-web-shell-session-footer
                    >
                      <span className="text-xs text-muted-foreground">
                        {t(
                          selectedCount > 0
                            ? 'sessionsOverview.selectedRows'
                            : 'sessionsOverview.sessionCount',
                          {
                            count: selectedCount,
                            // Denominator is the selection's universe, not the rendered
                            // rows: a collapsed group would otherwise print "2 of 1".
                            total:
                              selectedCount > 0
                                ? filteredCards.length
                                : displayRows.length,
                          },
                        )}
                      </span>
                      {selectedCount > 0 && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={
                              cancellableSelectedCards.length === 0 || batchBusy
                            }
                            onClick={() =>
                              setControlTarget({
                                mutation: 'cancel',
                                cards: cancellableSelectedCards,
                              })
                            }
                            title={
                              cancellableSelectedCards.length > 0
                                ? t('sessionsOverview.bulkStopHint', {
                                    count: cancellableSelectedCards.length,
                                  })
                                : t('sessionsOverview.actionUnavailable')
                            }
                            data-web-shell-overview-bulk-stop
                          >
                            {cancellableSelectedCards.length > 0 &&
                            cancellableSelectedCards.length < selectedCount
                              ? t('sessionsOverview.bulkStopCount', {
                                  count: cancellableSelectedCards.length,
                                })
                              : t('sessionsOverview.bulkStop')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={
                              releasableSelectedCards.length === 0 || batchBusy
                            }
                            onClick={() =>
                              setControlTarget({
                                mutation: 'release',
                                cards: releasableSelectedCards,
                              })
                            }
                            title={
                              releasableSelectedCards.length > 0
                                ? t('sessionsOverview.bulkReleaseHint', {
                                    count: releasableSelectedCards.length,
                                  })
                                : t('sessionsOverview.actionUnavailable')
                            }
                            data-web-shell-overview-bulk-release
                          >
                            {releasableSelectedCards.length > 0 &&
                            releasableSelectedCards.length < selectedCount
                              ? t('sessionsOverview.bulkReleaseCount', {
                                  count: releasableSelectedCards.length,
                                })
                              : t('sessionsOverview.bulkRelease')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={!canArchiveSelection || batchBusy}
                            onClick={() => setArchiveTarget(selectedCards)}
                            title={t('sessionsOverview.bulkArchiveHint', {
                              count: selectedCount,
                            })}
                          >
                            {t('sessionsOverview.bulkArchive')}
                          </Button>
                          {sessionMoveEnabled && !workspaceCwd && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={
                                movableSelectedCards.length === 0 ||
                                batchBusy ||
                                moveSubmitting
                              }
                              onClick={(event) =>
                                requestMoveCardsWithRestore(
                                  selectedCards,
                                  event.currentTarget,
                                )
                              }
                              title={
                                movableSelectedCards.length > 0
                                  ? t('sessionsOverview.bulkMoveHint', {
                                      count: movableSelectedCards.length,
                                    })
                                  : t('sessionsOverview.actionUnavailable')
                              }
                              data-web-shell-overview-bulk-move=""
                            >
                              {t('sidebar.bulkMove')}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={!canDeleteSelection || batchBusy}
                            onClick={() => setDeleteTarget(selectedCards)}
                            title={t('sessionsOverview.bulkDeleteHint', {
                              count: selectedCount,
                            })}
                          >
                            {t('sessionsOverview.bulkDelete')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={!canOpenSelection}
                            onClick={() => openInNewTab(splitIds)}
                            title={
                              selectedCount > MAX_SPLIT_PANES
                                ? t('sessionsOverview.splitLimit', {
                                    max: MAX_SPLIT_PANES,
                                  })
                                : t('sessionsOverview.openInTabHint')
                            }
                          >
                            {t('sessionsOverview.openInTab')}
                          </Button>
                          {onOpenSplit && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={!canOpenSelection}
                              onClick={() => onOpenSplit(splitIds)}
                              title={
                                selectedCount > MAX_SPLIT_PANES
                                  ? t('sessionsOverview.splitLimit', {
                                      max: MAX_SPLIT_PANES,
                                    })
                                  : t('sessionsOverview.openInSplitHint')
                              }
                            >
                              {t('sessionsOverview.openInSplit')}
                            </Button>
                          )}
                        </div>
                      )}
                      <DataTablePagination
                        table={table}
                        pageSizes={OVERVIEW_PAGE_SIZES}
                        labels={{
                          rowsPerPage: t('sessionsOverview.rowsPerPage'),
                          previous: t('sessionsOverview.previousPage'),
                          next: t('sessionsOverview.nextPage'),
                          page: (page, total) =>
                            t('sessionsOverview.pageInfo', { page, total }),
                        }}
                        onPageSizeChange={writeOverviewPageSize}
                      />
                    </div>
                  )}
                  {mobileSelection.activeSelectionMode && (
                    <OverviewMobileBatchBar
                      selectedCount={selectedCount}
                      batchBusy={batchBusy || moveSubmitting}
                      cancellableCount={cancellableSelectedCards.length}
                      releasableCount={releasableSelectedCards.length}
                      movableCount={movableSelectedCards.length}
                      canArchive={canArchiveSelection}
                      canDelete={canDeleteSelection}
                      canOpen={canOpenSelection}
                      modelControls={modelSwitchControls}
                      onStop={() =>
                        setControlTarget({
                          mutation: 'cancel',
                          cards: cancellableSelectedCards,
                        })
                      }
                      onRelease={() =>
                        setControlTarget({
                          mutation: 'release',
                          cards: releasableSelectedCards,
                        })
                      }
                      onMove={
                        sessionMoveEnabled && !workspaceCwd
                          ? () => {
                              const restoreTarget =
                                portalRoot?.querySelector<HTMLElement>(
                                  '[data-web-shell-overview-mobile-batch-more]',
                                ) ??
                                document.querySelector<HTMLElement>(
                                  '[data-web-shell-overview-mobile-batch-more]',
                                );
                              requestMoveCardsWithRestore(
                                selectedCards,
                                restoreTarget ?? null,
                              );
                            }
                          : undefined
                      }
                      onArchive={() => setArchiveTarget(selectedCards)}
                      onDelete={() => setDeleteTarget(selectedCards)}
                      onOpenTab={() => openInNewTab(splitIds)}
                      onOpenSplit={
                        onOpenSplit ? () => onOpenSplit(splitIds) : undefined
                      }
                    />
                  )}
                </>
              )}
            </>
          )}

        {overviewView === 'sessions' &&
          managed.enabled &&
          managed.providerFilter !== 'local' && (
            <ManagedFleetSection
              fleet={managed.fleet}
              statusFilter={effectiveStatusFilter}
              searchQuery={searchQuery}
              showSectionHeader={managed.providerFilter === 'all'}
              onOpenSession={managed.onOpenSession}
            />
          )}
      </div>

      <AlertDialog
        open={archiveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={restoreMobileBatchMoreFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {archiveTarget && archiveTarget.length > 1
                ? t('sessionsOverview.confirmArchiveBulkTitle', {
                    count: archiveTarget.length,
                  })
                : t('sessionsOverview.confirmArchiveTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {archiveTarget && archiveTarget.length > 1
                ? t('sessionsOverview.confirmArchiveBulk', {
                    count: archiveTarget.length,
                  })
                : t('sessionsOverview.confirmArchive', {
                    name: archiveTarget?.[0]?.label ?? '',
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              className="disabled:pointer-events-auto disabled:cursor-not-allowed"
              disabled={batchBusy}
              onClick={confirmArchive}
            >
              {t('sidebar.archive')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={restoreMobileBatchMoreFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteTarget && deleteTarget.length > 1
                ? t('sessionsOverview.confirmDeleteBulkTitle', {
                    count: deleteTarget.length,
                  })
                : t('sessionsOverview.confirmDeleteTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget && deleteTarget.length > 1
                ? t('sessionsOverview.confirmDeleteBulk', {
                    count: deleteTarget.length,
                  })
                : t('sessionsOverview.confirmDelete', {
                    name: deleteTarget?.[0]?.label ?? '',
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className="disabled:pointer-events-auto disabled:cursor-not-allowed"
              disabled={batchBusy}
              onClick={confirmDelete}
            >
              {t('sidebar.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={controlTarget !== null}
        onOpenChange={(open) => {
          if (!open) setControlTarget(null);
        }}
      >
        <AlertDialogContent onCloseAutoFocus={restoreMobileBatchMoreFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {controlTarget?.mutation === 'cancel'
                ? controlTarget.cards.length > 1
                  ? t('sessionsOverview.confirmStopBulkTitle', {
                      count: controlTarget.cards.length,
                    })
                  : t('sessionsOverview.confirmStopTitle')
                : controlTarget && controlTarget.cards.length > 1
                  ? t('sessionsOverview.confirmReleaseBulkTitle', {
                      count: controlTarget.cards.length,
                    })
                  : t('sessionsOverview.confirmReleaseTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {controlTarget?.mutation === 'cancel'
                ? controlTarget.cards.length > 1
                  ? t('sessionsOverview.confirmStopBulk', {
                      count: controlTarget.cards.length,
                    })
                  : t('sessionsOverview.confirmStop', {
                      name: controlTarget.cards[0]?.label ?? '',
                    })
                : controlTarget && controlTarget.cards.length > 1
                  ? t('sessionsOverview.confirmReleaseBulk', {
                      count: controlTarget.cards.length,
                    })
                  : t('sessionsOverview.confirmRelease', {
                      name: controlTarget?.cards[0]?.label ?? '',
                    })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant={
                controlTarget?.mutation === 'cancel' ? 'destructive' : 'default'
              }
              className="disabled:pointer-events-auto disabled:cursor-not-allowed"
              disabled={batchBusy}
              onClick={confirmControl}
            >
              {controlTarget?.mutation === 'cancel'
                ? t('sessionsOverview.stopTurn')
                : t('sessionsOverview.releaseSession')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {bindPrController.candidate && (
        <BindSessionPrDialog
          workspaceCwd={bindPrController.candidate.workspaceCwd ?? ''}
          busy={
            bindPrController.submitting ||
            busyIds.has(getSessionIdentity(bindPrController.candidate))
          }
          error={bindPrController.error}
          boundPrs={bindPrController.candidate.prs}
          unbindingPrNumber={bindPrController.unbindingPrNumber}
          onSubmit={bindPrController.submitBind}
          onUnbind={
            sessionPrUnbindEnabled ? bindPrController.submitUnbind : undefined
          }
          onClose={bindPrController.close}
        />
      )}
      {moveTarget && (
        <MoveSessionDialog
          targets={moveTarget.targets}
          busy={moveSubmitting}
          error={moveError}
          sessionCount={moveTarget.cards.length}
          skippedCount={moveTarget.skippedCount}
          hasWorktreeSession={moveTarget.cards.some((card) => {
            const worktree =
              sessionByIdentity.get(getSessionIdentity(card))?.worktree ??
              card.worktree;
            return (
              worktree !== undefined && worktree.worktreeRemoved === undefined
            );
          })}
          modalRestoreFocusRef={moveRestoreFocusRef}
          onSubmit={(targetCwd) => void submitMove(targetCwd)}
          onClose={closeMoveDialog}
        />
      )}
    </div>
  );

  return (
    <OverviewRetargetProvider
      callerId={connection.sessionId}
      workspaceCwd={connection.workspaceCwd}
      sessions={mergedSessions}
      send={
        canSendOverviewStackRetargetToWorkspace({
          connectionWorkspaceCwd: connection.workspaceCwd,
          overviewWorkspaceCwd: workspaceCwd,
          registeredWorkspaces,
          workspaceCatalogAdvertised,
          primaryCwd,
          workspaceQualifiedRestCoreEnabled,
        })
          ? onSendStackRetarget
          : undefined
      }
    >
      <OverviewWithSideSession
        preserveList={overviewView === 'supervisor'}
        sideSession={sideSession}
        host={sideSessionHost}
        displayRows={overviewView === 'supervisor' ? [] : sideDisplayRows}
        cardsById={cardsById}
        sessionByIdentity={sessionByIdentity}
        registeredWorkspaces={registeredWorkspaces}
        scopeByWorkspace={multiWorkspace || Boolean(workspaceCwd)}
        panelRef={panelRef}
        onOpenFullScreen={openSessionFullScreen}
        onOpenInNewTab={openInNewTab}
      >
        {overviewContent}
      </OverviewWithSideSession>
    </OverviewRetargetProvider>
  );
}

/**
 * A malformed daemon payload must not white-screen the shell; contain any
 * render throw to the panel, mirroring DaemonStatusDialog.
 */
export function SessionOverviewPanel({
  includeOtherWorkspaces = true,
  manageLiveState = true,
  ...rest
}: SessionOverviewPanelProps) {
  const { t } = useI18n();
  return (
    <ErrorBoundary
      label="session-overview"
      fallback={(fallbackError) => (
        <div className={styles.panel}>
          <div className={styles.empty}>
            {t('sessionsOverview.loadFailed')}: {fallbackError.message}
          </div>
        </div>
      )}
    >
      <SessionOverviewPanelInner
        {...rest}
        includeOtherWorkspaces={includeOtherWorkspaces}
        manageLiveState={manageLiveState}
      />
    </ErrorBoundary>
  );
}
