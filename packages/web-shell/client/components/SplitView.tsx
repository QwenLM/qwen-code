/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from '../utils/random-uuid.js';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Columns2, LayoutGrid } from 'lucide-react';
import {
  DaemonSessionProvider,
  useConnection,
  useSession,
  useWorkspace,
  type DaemonSessionActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  DaemonHttpError,
  isStandaloneSessionNotFoundError,
  type DaemonSessionArtifact,
  type DaemonSessionMonitorTaskStatus,
  type DaemonSessionSummary,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type { WebShellSlashCommandHandler } from '../App';
import type { WebShellModelManagementOptions } from '../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import type { RegisterContextUsageControls } from '../hooks/useContextUsageControls';
import { useI18n } from '../i18n';
import {
  ChatPane,
  type ChatPaneStatus,
  type PaneHeaderActionsRenderer,
} from './ChatPane';
import { SplitViewMaximizedTabs } from './SplitViewMaximizedTabs';
import { SplitViewSessionPicker } from './SplitViewSessionPicker';
import { ErrorBoundary } from './ErrorBoundary';
import { SplitNewSessionControl } from './SplitNewSessionControl';
import { SplitShareControls } from './SplitShareControls';
import { SplitViewDivider } from './SplitViewDivider';
import {
  reorderPaneIds,
  resolveEffectiveLayoutMode,
  resolveGridColumns,
  useSplitLayout,
} from '../hooks/useSplitLayout';
import {
  createInFlightSessionGuard,
  createSessionPageHideState,
  registerCreatedPanePageHideHandoff,
  registerSessionPageHideRelease,
  useSuspendDaemonSessionEventStream,
} from '../daemon/session/session-event-stream.js';
import { MAX_SPLIT_PANES } from '../utils/splitUrl';
import { runSessionCreatedCallback } from '../utils/sessionPreparation';
import type {
  TurnOutputKind,
  TurnOutputOpenRequest,
} from './artifacts/TurnOutputs';
import {
  SCHEDULED_TASK_SESSION_SOURCE_TYPE,
  SESSION_LIST_PAGE_SIZE,
  isSplitViewSessionSource,
  SESSION_ORGANIZATION_FEATURE,
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../constants/sessions';
import { isSessionArchivedHttpError } from '../daemon/session/httpErrors';
import { useOtherWorkspaceSessions } from '../hooks/useOtherWorkspaceSessions';
import { useScopedSessions } from '../hooks/useScopedSessions';
import {
  hasMultipleWorkspaces,
  mergeSessionsById,
  workspaceLabelForCwd,
} from '../utils/workspace';
import { useSplitViewShortcuts } from '../hooks/useSplitViewShortcuts';
import { AssistantTurnSettlementObserver } from '../assistant-turn-settlement';
import type { WebShellAssistantTurnSettledEvent } from '../customization';
import styles from './SplitView.module.css';

const MAX_PANES = MAX_SPLIT_PANES;
const SPLIT_PANE_DRAG_MIME = 'application/x-qwen-split-pane';
const CONTROLLED_PANE_ADOPTION_TIMEOUT_MS = 30_000;
type ControlledPaneAdoptionOutcome = 'accepted' | 'rejected' | 'cancelled';

interface PendingControlledPaneAdoption {
  sessionId: string;
  timeoutId: number;
  hostAccepted: boolean;
  abandon: () => void;
  onAbandon: () => void;
  resolve: (outcome: ControlledPaneAdoptionOutcome) => void;
}

interface PendingPanePreparation {
  cancel: () => void;
  cancelIfInadmissible: () => void;
}

// A deterministic 409 that is not the not-found answer: the daemon knows the
// id but refuses to serve it as a standalone session (a session-id case
// conflict, or a stored/live shape mismatch). The pane is kept on this
// outcome — the id exists somewhere — and the verdict is cached so the round
// stops re-probing it. A conflict the daemon marks `retryable` (a pending
// deletion journal) is transient: it caches nothing, so a later round asks
// again.
function isStandaloneSessionConflictError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) {
    return false;
  }
  const body: unknown = error.body;
  if (typeof body !== 'object' || body === null) return false;
  const record = body as Record<string, unknown>;
  return (
    record['code'] === 'standalone_session_conflict' &&
    record['retryable'] !== true
  );
}

/**
 * Reports, from inside a pane's own provider, the moment the connection
 * reaches a terminal state: the daemon's `session_archived` answer (409) or
 * an authoritative `session_closed`. SplitView acts on it whether or not the
 * catalog page is complete: it is the pane's own authoritative answer.
 */
function TerminalArchivedReporter({
  sessionId,
  onReport,
}: {
  sessionId: string;
  onReport: (sessionId: string, archived: boolean) => void;
}) {
  const { connection } = useSession();
  const terminal =
    (connection.sessionArchived === true ||
      connection.sessionClosed === true) &&
    connection.status === 'disconnected' &&
    connection.sessionId === undefined;
  useEffect(() => {
    if (!terminal) return;
    onReport(sessionId, true);
    return () => onReport(sessionId, false);
  }, [terminal, onReport, sessionId]);
  return null;
}

/**
 * Reports, from inside a pane's ErrorBoundary and DaemonSessionProvider, while
 * that pane holds a live connected stream for `sessionId`. Crashing into the
 * ErrorBoundary, disconnecting, or unmounting the pane immediately clears the
 * report so the outer session resumes its SSE stream and approval notices.
 */
function PaneLiveReporter({
  sessionId,
  onReport,
}: {
  sessionId: string;
  onReport: (sessionId: string, live: boolean) => void;
}) {
  const { connection } = useSession();
  const live =
    connection.status === 'connected' && connection.sessionId === sessionId;
  useEffect(() => {
    if (!live) return;
    onReport(sessionId, true);
    return () => onReport(sessionId, false);
  }, [live, onReport, sessionId]);
  return null;
}

export interface SplitViewProps {
  showResponseTokensPerSecond?: boolean;
  /** Sessions to show in the split view. */
  sessionIds?: string[];
  /** Respect the host's session-details action allowlist. */
  showSessionDetails?: boolean;
  /**
   * Report the live pane set (after every add / remove) up to the parent so it
   * survives this view unmounting. Switching away from the split and back must
   * restore exactly the panes the user had, not reseed from a stale selection.
   * Must be referentially stable (e.g. a `useState` setter) — a fresh callback
   * each render would re-fire the reporting effect and loop.
   */
  onPanesChange?: (sessionIds: string[]) => void;
  /** Whether an externally controlled host can accept newly created panes. */
  canAcceptNewPanes?: boolean;
  /** Revoke one created pane's intent without discarding other pending ids. */
  onPaneCreationAbandoned?: (sessionId: string) => void;
  /** Complete the host lifecycle before admitting a newly created pane. */
  onSessionCreated?: (sessionId: string) => Promise<void> | void;
  /** Count requested panes, including external ids awaiting classification. */
  pendingPaneCount?: number;
  /** Current intent even when the host has not applied or acknowledged it yet. */
  pendingIntentIdsRef?: {
    readonly current: readonly string[] | undefined;
    readonly subscribe?: (listener: () => void) => () => void;
  };
  /** Externally acknowledged ids, rather than just unacknowledged proposals. */
  externallyAcceptedPaneIds?: readonly string[];
  /** Report the resolved owners of mounted panes without changing poll wiring. */
  onPaneWorkspacesChange?: (
    cwds: readonly string[],
    paneWorkspaceCwdById: ReadonlyMap<string, string>,
  ) => void;
  onAssistantTurnSettled?: (event: WebShellAssistantTurnSettledEvent) => void;
  /**
   * Report panes surfacing approvals, including hidden panes. Keep stable while
   * consumer inputs are unchanged; a new callback receives the current list.
   */
  onPendingPanesChange?: (sessionIds: string[]) => void;
  /** Leave the split view (back to the single-session chat). */
  onExit: () => void;
  onError?: (error: unknown, fallback: string) => void;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  onSlashCommand?: WebShellSlashCommandHandler;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onOpenGoals?: () => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onOpenMonitor?: (
    task: DaemonSessionMonitorTaskStatus,
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  registerContextUsageControls?: RegisterContextUsageControls;
  onBeforeContextCompress?: (sessionId: string) => void;
  onOpenContextUsage?: (
    sessionId: string,
    sessionActions: DaemonSessionActions,
  ) => void;
  onPaneArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  messageTurnOutputs?: readonly TurnOutputKind[];
  /**
   * Extra actions rendered in each pane header, before the built-in close
   * button. See `ChatPaneProps.renderHeaderActions`.
   */
  renderPaneHeaderActions?: PaneHeaderActionsRenderer;
  /** Global controls rendered once in the Split View toolbar (not per pane). */
  toolbarActions?: ReactNode;
  /** Leave Split View and focus a specific pane's session in single-chat view. */
  onOpenSessionInChat?: (sessionId: string, workspaceCwd?: string) => void;
  /** Include active sessions from every trusted registered workspace. */
  includeOtherWorkspaces?: boolean;
  /** Limit session discovery and pane attachment to this workspace. */
  workspaceCwd?: string;
  /** Restart each pane's SSE event stream after an accepted prompt. */
  restartSseOnPrompt?: boolean;
  /** Persisted transcript records requested per page by each pane. */
  historyPageSize?: number;
  voiceUserRevision?: number;
  voiceWorkspaceRevisions?: Readonly<Record<string, number>>;
  /** Merged daemon workspaces used by voice and trusted session creation. */
  workspaces?: readonly DaemonWorkspaceCapability[];
  /** Embedded-host signal: direct daemon pane creation is unsupported. */
  sessionAdapter?: import('../daemon/session/session-adapter.js').SessionAdapter;
  sessionWorkflowEnabled?: boolean;
  planControlVisible?: boolean;
  /** Disable in-split new session creation while the daemon is overloaded. */
  overloadPaused?: boolean;
  /** Imperative request (e.g. sidebar split badge click) to focus a pane. */
  focusPaneRequest?: { sessionId: string; nonce: number } | null;
}

/**
 * Shows 2+ independent interactive chats side by side in one window. Each pane
 * is its own `DaemonSessionProvider` (own session, SSE, transcript, approvals),
 * all sharing the one `DaemonWorkspaceProvider` above the app. Browser focus
 * naturally scopes the keyboard to the pane the user clicks into, so panes never
 * fight over which session an approval or Enter belongs to.
 */
export function SplitView({
  sessionIds,
  showSessionDetails = true,
  onPanesChange,
  canAcceptNewPanes = true,
  onPaneCreationAbandoned,
  onSessionCreated,
  pendingPaneCount,
  pendingIntentIdsRef,
  externallyAcceptedPaneIds,
  onPaneWorkspacesChange,
  onAssistantTurnSettled,
  onPendingPanesChange,
  onExit,
  onError,
  onImageIngestionNotice,
  onSlashCommand,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  onOpenGoals,
  onRightPanelOpen,
  onOpenMonitor,
  onPaneArtifactsChange,
  registerContextUsageControls,
  onBeforeContextCompress,
  onOpenContextUsage,
  messageTurnOutputs,
  renderPaneHeaderActions,
  toolbarActions,
  onOpenSessionInChat,
  includeOtherWorkspaces = true,
  workspaceCwd: workspaceCwdProp,
  restartSseOnPrompt,
  historyPageSize = WEB_SHELL_HISTORY_PAGE_SIZE,
  voiceUserRevision = 0,
  voiceWorkspaceRevisions = {},
  workspaces,
  sessionAdapter,
  sessionWorkflowEnabled = false,
  showResponseTokensPerSecond = false,
  planControlVisible = false,
  overloadPaused = false,
  focusPaneRequest = null,
}: SplitViewProps) {
  const workspaceCwd = workspaceCwdProp || undefined;
  const { t } = useI18n();
  const connection = useConnection();
  const hasSessionAdapter =
    sessionAdapter !== undefined || connection.hasSessionAdapter === true;
  const currentSessionId = connection.sessionId;
  // The provider clears `connection.sessionId` when the current session parks
  // on a terminal answer (archived, deleted). The seed pane must keep its
  // prune exemption and its workspace through that park, so it is keyed on
  // the last defined id.
  const seedSessionIdRef = useRef(currentSessionId);
  if (currentSessionId !== undefined) {
    seedSessionIdRef.current = currentSessionId;
  }
  const seedSessionId = seedSessionIdRef.current;
  const organizationEnabled =
    connection.capabilities?.features?.includes(SESSION_ORGANIZATION_FEATURE) ??
    false;
  const workspace = useWorkspace();
  // The picker reads two source-scoped pages, never one unfiltered page: the
  // daemon clamps every list to 100 rows, so an unfiltered request lets newer
  // `channel` rows fill the only page the picker reads and hide the ordinary
  // sessions the sidebar still lists.
  const catalogOptions = {
    autoLoad: true,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active' as const,
    ...(organizationEnabled
      ? { view: 'organized' as const, group: 'all' }
      : {}),
  };
  const {
    sessions,
    reload,
    // Defined only once the active list has loaded at least once — the
    // readiness signal for pruning panes whose session left the catalog.
    data: activeSessionPage,
    // Page-completeness markers: a bounded page (more results than were
    // fetched) or a merge that failed partway means "not in this page" is not
    // "gone", so the prune guard waits for all three to be clean before
    // trusting an absence.
    nextCursor: activeSessionNextCursor,
    liveMergeFailed: activeSessionLiveMergeFailed,
    truncated: activeSessionTruncated,
    // A page retained after a failed refresh is not a fresh answer: absence
    // from it proves nothing, so the prune guard waits for it too.
    error: activeSessionError,
    stale: activeSessionStale,
  } = useScopedSessions(workspaceCwd, catalogOptions);
  // Scheduled-task bound sessions live outside the default catalog above, so
  // they get their own page rather than widening that one.
  const {
    sessions: taskSessions,
    data: taskSessionPage,
    nextCursor: taskSessionNextCursor,
    liveMergeFailed: taskSessionLiveMergeFailed,
    truncated: taskSessionTruncated,
    error: taskSessionError,
    stale: taskSessionStale,
    reload: reloadTasks,
  } = useScopedSessions(workspaceCwd, {
    ...catalogOptions,
    sourceType: SCHEDULED_TASK_SESSION_SOURCE_TYPE,
  });
  // Live sessions from the daemon's other workspaces, so the picker can offer —
  // and a pane can attach to — sessions that aren't in the primary workspace.
  // Empty (a no-op) on a single-workspace daemon.
  const {
    sessions: otherSessions,
    loading: otherSessionsLoading,
    // The workspaces the fan-out actually queries. A pane whose workspace is
    // not among them is outside the catalog's coverage — its absence from the
    // merged list proves nothing.
    queriedCwds: otherQueriedCwds,
    // The queried workspaces where absence can't be proven right now (errored,
    // never landed, or an incomplete page): a pane whose workspace is here
    // must not be pruned on catalog absence.
    notReadyCwds: otherNotReadyCwds,
    reload: reloadOther,
  } = useOtherWorkspaceSessions(includeOtherWorkspaces && !workspaceCwd);
  // Same two-page split for the fan-out, so another workspace's bound task
  // sessions reach the picker without widening its default page.
  const {
    sessions: otherTaskSessions,
    loading: otherTaskSessionsLoading,
    notReadyCwds: otherTaskNotReadyCwds,
    reload: reloadOtherTasks,
  } = useOtherWorkspaceSessions(
    includeOtherWorkspaces && !workspaceCwd,
    undefined,
    undefined,
    SCHEDULED_TASK_SESSION_SOURCE_TYPE,
  );
  const allSessions = useMemo(
    () =>
      mergeSessionsById(
        mergeSessionsById(sessions, otherSessions),
        mergeSessionsById(taskSessions, otherTaskSessions),
      ),
    [sessions, otherSessions, taskSessions, otherTaskSessions],
  );
  const knownSessionIds = useMemo(
    () => new Set(allSessions.map((session) => session.sessionId)),
    [allSessions],
  );
  const knownSessionIdsRef = useRef(knownSessionIds);
  knownSessionIdsRef.current = knownSessionIds;
  // The scheduled-task page is a second source of truth for the prune guard: a
  // bound task pane missing from a task page that never landed, errored, or
  // came back incomplete is not gone, so neither guard may infer from it.
  const taskPageProvesAbsence =
    taskSessionPage !== undefined &&
    taskSessionError === undefined &&
    !taskSessionStale &&
    !taskSessionTruncated &&
    taskSessionNextCursor === undefined &&
    !taskSessionLiveMergeFailed;
  // The workspaces where the catalog can *prove* a session is gone: the
  // primary workspace when its page landed fresh and complete, plus each
  // fan-out workspace whose page is ready. Everything else — a workspace the
  // daemon no longer advertises, a page that never landed, or one that landed
  // incomplete — is not proof of anything, so a pane living there is a
  // candidate for the probe, never for direct pruning.
  const provenCwds = useMemo(() => {
    const set = new Set<string>();
    const primaryCwd = workspaceCwd ?? workspace.workspaceCwd;
    const primaryReady =
      activeSessionPage !== undefined &&
      activeSessionError === undefined &&
      !activeSessionStale &&
      !activeSessionTruncated &&
      activeSessionNextCursor === undefined &&
      !activeSessionLiveMergeFailed &&
      taskPageProvesAbsence;
    if (primaryCwd !== undefined && primaryReady) set.add(primaryCwd);
    for (const cwd of otherQueriedCwds) {
      if (
        otherNotReadyCwds.includes(cwd) ||
        otherTaskNotReadyCwds.includes(cwd)
      ) {
        continue;
      }
      set.add(cwd);
    }
    return set;
  }, [
    workspaceCwd,
    workspace.workspaceCwd,
    activeSessionPage,
    activeSessionError,
    activeSessionStale,
    activeSessionTruncated,
    activeSessionNextCursor,
    activeSessionLiveMergeFailed,
    taskPageProvesAbsence,
    otherQueriedCwds,
    otherNotReadyCwds,
    otherTaskNotReadyCwds,
  ]);
  // Sessions a pane's own provider has already answered terminal: parked on
  // the daemon's 409 session_archived. Authoritative per pane, so it prunes
  // whether or not the catalog page is complete.
  const [terminalArchivedIds, setTerminalArchivedIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const reportTerminalArchived = useCallback(
    (sessionId: string, archived: boolean) => {
      setTerminalArchivedIds((current) => {
        if (current.has(sessionId) === archived) return current;
        const next = new Set(current);
        if (archived) next.add(sessionId);
        else next.delete(sessionId);
        return next;
      });
    },
    [],
  );
  const multiWorkspace =
    !workspaceCwd &&
    includeOtherWorkspaces &&
    hasMultipleWorkspaces(connection.capabilities);
  const scopePanesByWorkspace = Boolean(workspaceCwd) || multiWorkspace;
  const sessionIdsControlled = sessionIds !== undefined;
  const normalizedSessionIds = useMemo(
    () =>
      Array.from(new Set((sessionIds ?? []).filter(Boolean))).slice(
        0,
        MAX_PANES,
      ),
    [sessionIds],
  );

  const [statePaneIds, setStatePaneIds] = useState<string[]>(() => {
    if (normalizedSessionIds.length > 0) return normalizedSessionIds;
    return currentSessionId ? [currentSessionId] : [];
  });
  // In controlled mode the prop is the authoritative pane set. Deriving from
  // it directly (a state mirror synced by an effect could lag a commit) keeps
  // the derived state and the async prune continuation on the same set.
  const paneIds = sessionIdsControlled ? normalizedSessionIds : statePaneIds;
  // A late in-flight operation must not keep reading a replaced registry.
  const pendingIntentRegistryRef = useRef(pendingIntentIdsRef);
  pendingIntentRegistryRef.current = pendingIntentIdsRef;
  const paneAdmissionCount =
    pendingIntentRegistryRef.current?.current?.length ??
    pendingPaneCount ??
    paneIds.length;
  const paneAdmissionCountRef = useRef(paneAdmissionCount);
  paneAdmissionCountRef.current = paneAdmissionCount;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [, setIntentRevision] = useState(0);
  const [activePaneId, setActivePaneId] = useState(paneIds[0]);
  const [pendingPaneIds, setPendingPaneIds] = useState<Set<string>>(new Set());
  const [paneFocusId, setPaneFocusId] = useState<string | null>(null);
  const panesRef = useRef<HTMLDivElement>(null);
  const [paneRowElement, setPaneRowElement] = useState<HTMLDivElement | null>(
    null,
  );
  const bindPanesRef = useCallback((node: HTMLDivElement | null) => {
    panesRef.current = node;
    setPaneRowElement(node);
  }, []);
  const previousPaneIdsRef = useRef(paneIds);
  const activeId = paneIds.includes(activePaneId ?? '')
    ? activePaneId
    : paneIds[
        Math.min(
          Math.max(previousPaneIdsRef.current.indexOf(activePaneId ?? ''), 0),
          paneIds.length - 1,
        )
      ];
  useLayoutEffect(() => {
    if (previousPaneIdsRef.current === paneIds) return;
    previousPaneIdsRef.current = paneIds;
    if (activeId === activePaneId) return;
    setActivePaneId(activeId);
    if (document.activeElement === document.body) {
      setPaneFocusId(activeId ?? null);
    }
  }, [paneIds, activeId, activePaneId]);
  // Keep report identity stable across parent renders: consumers may store it
  // in state, which would otherwise retrigger the reporting effect below.
  const pendingIds = useMemo(
    () => paneIds.filter((id) => pendingPaneIds.has(id)),
    [paneIds, pendingPaneIds],
  );
  useEffect(() => {
    onPendingPanesChange?.(pendingIds);
  }, [pendingIds, onPendingPanesChange]);
  useEffect(() => () => onPendingPanesChange?.([]), [onPendingPanesChange]);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const pendingButtonRef = useRef<HTMLButtonElement | null>(null);
  const setPendingButtonRef = useCallback(
    (button: HTMLButtonElement | null) => {
      if (!button && pendingButtonRef.current === document.activeElement) {
        backButtonRef.current?.focus();
      }
      pendingButtonRef.current = button;
    },
    [],
  );
  const handleApprovalChange = useCallback(
    (sessionId: string, pending: boolean) => {
      setPendingPaneIds((current) => {
        if (current.has(sessionId) === pending) return current;
        const next = new Set(current);
        if (pending) next.add(sessionId);
        else next.delete(sessionId);
        return next;
      });
    },
    [],
  );
  const [paneStatusById, setPaneStatusById] = useState<
    Record<string, ChatPaneStatus>
  >({});
  const handlePaneStatusChange = useCallback(
    (sessionId: string, status: ChatPaneStatus) => {
      setPaneStatusById((current) => {
        if (current[sessionId] === status) return current;
        return { ...current, [sessionId]: status };
      });
    },
    [],
  );
  const [livePaneIds, setLivePaneIds] = useState<Set<string>>(() => new Set());
  const reportPaneLive = useCallback((sessionId: string, live: boolean) => {
    setLivePaneIds((current) => {
      if (current.has(sessionId) === live) return current;
      const next = new Set(current);
      if (live) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  }, []);
  // Suspend the outer session's duplicate SSE stream only while a healthy,
  // connected split pane owns the same session AND the outer session has fully
  // settled. Pausing a still-connecting/catching-up outer stream would strand it
  // in that transient state forever, which keeps the sidebar's session-transition
  // gate latched and stalls unrelated loaders. Pane crash, disconnect, close, or
  // SplitView unmount resumes the outer stream via Last-Event-ID.
  useSuspendDaemonSessionEventStream(
    currentSessionId !== undefined &&
      paneIds.includes(currentSessionId) &&
      livePaneIds.has(currentSessionId) &&
      connection.status === 'connected' &&
      !connection.loadingTranscript &&
      !connection.catchingUp,
  );
  // Which pane, if any, is maximized to fill the whole split. Purely visual and
  // ephemeral (not deep-linked via `?split=`, like the dialog fullscreen toggle
  // it mirrors): the other panes stay mounted and streaming, just hidden.
  const [maximizedPaneId, setMaximizedPaneId] = useState<string | null>(null);
  // A per-tab/per-mount nonce: two browser tabs opening the same split must not
  // register the same daemon client id, or suppressOwnUserEcho would treat one
  // tab's prompt as the other's own echo and drop it from the transcript.
  const [instanceId] = useState(() => randomUUID());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const cancelUnmountedNativeCreationRef = useRef<() => void>(() => undefined);
  const [nativeCreationPageHide] = useState(() => ({
    sessionRef: { current: undefined },
    teardownRef: {
      current: createSessionPageHideState(workspace.baseUrl, workspace.token),
    },
    eventStreamRef: { current: undefined },
    reconnectAbortRef: { current: undefined },
    pendingSessionLoadRef: { current: undefined },
    adapterOwnedSessions: new WeakSet<object>(),
    onTerminalPageHide: () => cancelUnmountedNativeCreationRef.current(),
  }));
  const nativeCreationHandoffsRef = useRef(
    new Map<
      string,
      {
        sessionId: string;
        endpoint: { baseUrl: string | undefined; token: string | undefined };
        handoff: () => boolean;
        cancel: () => void;
      }
    >(),
  );
  useEffect(
    () => registerSessionPageHideRelease(nativeCreationPageHide),
    [nativeCreationPageHide],
  );
  const getContainerWidth = useCallback(() => {
    const row = panesRef.current;
    if (!row) return 0;
    const style = getComputedStyle(row);
    const padding =
      (Number.parseFloat(style.paddingInlineStart) || 0) +
      (Number.parseFloat(style.paddingInlineEnd) || 0);
    return Math.max(0, row.clientWidth - padding);
  }, []);
  const [renderedPaneWidths, setRenderedPaneWidths] =
    useState<readonly number[]>();
  const {
    layoutMode,
    setLayoutMode,
    weights,
    beginResize,
    resizeFromStart,
    endResize,
    nudgeDivider,
    jumpDividerExtreme,
    resetWeights,
  } = useSplitLayout(
    paneIds,
    getContainerWidth,
    renderedPaneWidths,
    maximizedPaneId !== null,
  );
  const [creatingPane, setCreatingPane] = useState(false);
  const creatingPaneRef = useRef(false);
  const pendingPanePreparationRef = useRef<PendingPanePreparation | null>(null);
  const cancelPendingPanePreparation = useCallback(() => {
    pendingPanePreparationRef.current?.cancel();
  }, []);
  const createSeqRef = useRef(0);
  const paneInteractionEpochRef = useRef(0);
  const pendingPaneFocusEpochsRef = useRef(new Map<string, number>());
  const pendingControlledPaneAdoptionRef =
    useRef<PendingControlledPaneAdoption | null>(null);
  const [pendingControlledPaneId, setPendingControlledPaneId] = useState<
    string | null
  >(null);
  const settleControlledPane = useCallback(
    (accepted: boolean, silentCancel = false) => {
      const pending = pendingControlledPaneAdoptionRef.current;
      if (!pending) return;
      window.clearTimeout(pending.timeoutId);
      pendingControlledPaneAdoptionRef.current = null;
      setPendingControlledPaneId(null);
      if (accepted) {
        pending.resolve('accepted');
        return;
      }
      pending.abandon();
      try {
        pending.onAbandon();
      } catch {
        // A failed rollback notification cannot escape a timeout, effect, or
        // unmount cleanup and replace the original creation error handling.
      } finally {
        pending.resolve(silentCancel ? 'cancelled' : 'rejected');
      }
    },
    [],
  );
  useEffect(() => {
    let endpointChanged = false;
    for (const pending of Array.from(
      nativeCreationHandoffsRef.current.values(),
    )) {
      if (pending.endpoint.baseUrl !== workspace.baseUrl) {
        endpointChanged = true;
        pending.cancel();
      } else {
        pending.endpoint.token = workspace.token;
      }
    }
    if (endpointChanged) {
      pendingPanePreparationRef.current?.cancelIfInadmissible();
      settleControlledPane(false, true);
    }
  }, [workspace.baseUrl, workspace.token, settleControlledPane]);
  cancelUnmountedNativeCreationRef.current = () => {
    for (const pending of Array.from(
      nativeCreationHandoffsRef.current.values(),
    )) {
      pending.cancel();
    }
    cancelPendingPanePreparation();
    settleControlledPane(false, true);
  };
  const acknowledgeControlledPane = useCallback(() => {
    const pending = pendingControlledPaneAdoptionRef.current;
    if (!pending || pending.hostAccepted) return;
    pending.hostAccepted = true;
    window.clearTimeout(pending.timeoutId);
  }, []);
  useEffect(
    () => () => {
      for (const pending of Array.from(
        nativeCreationHandoffsRef.current.values(),
      )) {
        pending.cancel();
      }
      cancelPendingPanePreparation();
      settleControlledPane(false);
    },
    [cancelPendingPanePreparation, settleControlledPane],
  );
  useEffect(() => {
    let active = true;
    const unsubscribe = pendingIntentIdsRef?.subscribe?.(() => {
      pendingPanePreparationRef.current?.cancelIfInadmissible();
      // An imperative mutation is not necessarily followed by a host render.
      // Advancing only the revision preserves the original intent as the source.
      queueMicrotask(() => {
        if (active) setIntentRevision((revision) => revision + 1);
      });
    });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [pendingIntentIdsRef]);
  // Newly created pane metadata: preserve the create-time clientId (so the
  // newly mounted provider reuses the same attachment without a cold restart),
  // workspaceCwd (for frame-1 multi-workspace key stability), and temporary
  // catalog-absence prune exemption until list refresh observes the session.
  const createdPaneClientIdsRef = useRef<Map<string, string>>(new Map());
  const createdPaneWorkspacesRef = useRef<Map<string, string>>(new Map());
  const pendingCreatedPaneIdsRef = useRef<Set<string>>(new Set());
  const [draggingPaneId, setDraggingPaneId] = useState<string | null>(null);
  const [dropTargetPaneId, setDropTargetPaneId] = useState<string | null>(null);
  const draggingPaneIdRef = useRef<string | null>(null);

  const paneIdsRef = useRef(paneIds);
  paneIdsRef.current = paneIds;

  useEffect(() => {
    if (!pendingControlledPaneId) return;
    if (paneIds.includes(pendingControlledPaneId)) {
      settleControlledPane(true);
    } else if (externallyAcceptedPaneIds?.includes(pendingControlledPaneId)) {
      // Host inclusion only stops abandonment. The classified provider must
      // mount before this creation's attachment can change ownership.
      acknowledgeControlledPane();
    } else if (pendingControlledPaneAdoptionRef.current?.hostAccepted) {
      settleControlledPane(false);
    }
  }, [
    paneIds,
    pendingControlledPaneId,
    externallyAcceptedPaneIds,
    acknowledgeControlledPane,
    settleControlledPane,
  ]);
  // Ownership transfers only when DaemonSessionProvider registers the actual
  // attachment. A pane id alone does not prove that its async load completed.

  const prevCleanupPaneIdsRef = useRef<Set<string>>(new Set(paneIds));
  useEffect(() => {
    const active = new Set(paneIds);
    for (const pending of Array.from(
      nativeCreationHandoffsRef.current.values(),
    )) {
      if (
        prevCleanupPaneIdsRef.current.has(pending.sessionId) &&
        !active.has(pending.sessionId)
      ) {
        pending.cancel();
      }
    }
    for (const id of prevCleanupPaneIdsRef.current) {
      if (!active.has(id)) {
        createdPaneClientIdsRef.current.delete(id);
        createdPaneWorkspacesRef.current.delete(id);
        pendingCreatedPaneIdsRef.current.delete(id);
        pendingPaneFocusEpochsRef.current.delete(id);
      }
    }
    if (
      draggingPaneIdRef.current &&
      (!active.has(draggingPaneIdRef.current) || active.size < 2)
    ) {
      draggingPaneIdRef.current = null;
      setDraggingPaneId(null);
      setDropTargetPaneId(null);
    }
    prevCleanupPaneIdsRef.current = active;
  }, [paneIds]);

  useEffect(() => {
    for (const id of Array.from(pendingCreatedPaneIdsRef.current)) {
      if (knownSessionIds.has(id)) {
        pendingCreatedPaneIdsRef.current.delete(id);
      }
    }
  }, [knownSessionIds]);

  const lastFocusNonceRef = useRef<number | null>(
    focusPaneRequest?.nonce ?? null,
  );
  useEffect(() => {
    if (!focusPaneRequest) return;
    if (lastFocusNonceRef.current === focusPaneRequest.nonce) return;
    lastFocusNonceRef.current = focusPaneRequest.nonce;
    if (!paneIdsRef.current.includes(focusPaneRequest.sessionId)) return;
    paneInteractionEpochRef.current += 1;
    setActivePaneId(focusPaneRequest.sessionId);
    setMaximizedPaneId((current) =>
      current !== null ? focusPaneRequest.sessionId : null,
    );
    setPaneFocusId(focusPaneRequest.sessionId);
  }, [focusPaneRequest]);
  // Parent-appended panes (controlled mode): reveal and focus the new one.
  // paneIds derives from the prop, so by the time this runs the render-time
  // ref above is already current — track the previous commit here instead.
  const prevControlledIdsRef = useRef(normalizedSessionIds);
  useEffect(() => {
    if (!sessionIdsControlled) return;
    const prev = prevControlledIdsRef.current;
    const addedSessionId =
      normalizedSessionIds.find(
        (id) => !prev.includes(id) && pendingPaneFocusEpochsRef.current.has(id),
      ) ?? normalizedSessionIds.find((id) => !prev.includes(id));
    prevControlledIdsRef.current = normalizedSessionIds;
    if (addedSessionId) {
      const creationEpoch =
        pendingPaneFocusEpochsRef.current.get(addedSessionId);
      pendingPaneFocusEpochsRef.current.delete(addedSessionId);
      if (
        creationEpoch === undefined ||
        creationEpoch === paneInteractionEpochRef.current
      ) {
        setMaximizedPaneId(null);
        setActivePaneId(addedSessionId);
        setPaneFocusId(addedSessionId);
      }
    }
    for (const pendingId of pendingPaneFocusEpochsRef.current.keys()) {
      if (normalizedSessionIds.includes(pendingId)) {
        pendingPaneFocusEpochsRef.current.delete(pendingId);
      }
    }
  }, [normalizedSessionIds, sessionIdsControlled]);

  // Probe verdicts per session id, recorded for the lifetime of the pane set.
  // Only definitive outcomes are recorded: a successful probe of a live
  // standalone session, a not-found or archived answer (nothing a pane can
  // load), and a non-retryable conflict 409 (the daemon knows the id but
  // refuses to serve it standalone — keep the pane and stop re-probing). A
  // transient failure, including a retryable conflict, records nothing, so
  // the next round re-probes. A pane's own terminal answer is checked before
  // this cache, so a cached verdict never outvotes it. Without the cache,
  // every catalog commit (the 5s live-state poll, every invalidation) would
  // re-ask the daemon a question whose answer cannot change.
  const probeVerdictsRef = useRef(
    new Map<string, 'alive' | 'absent' | 'conflict'>(),
  );
  // One in-flight probe per id: a catalog commit landing mid-probe joins the
  // running request instead of firing a duplicate.
  const probeInFlightRef = useRef(new Map<string, Promise<void>>());

  // Refresh the list the moment the picker opens so it includes sessions
  // created since the split was first entered.
  useEffect(() => {
    if (pickerOpen) {
      void reload().catch(() => undefined);
      void reloadOther().catch(() => undefined);
      void reloadTasks().catch(() => undefined);
      void reloadOtherTasks().catch(() => undefined);
    }
  }, [pickerOpen, reload, reloadOther, reloadTasks, reloadOtherTasks]);

  // Last-seen summary per session id (refreshed on every render). A pane the
  // prune guard keeps can temporarily leave the merged catalog — e.g. its
  // workspace flips untrusted and the fan-out stops querying it, dropping its
  // snapshot — and its entries must stay resolvable or the pane renders with
  // an empty title and remounts under the primary workspace. Kept as the full
  // summary so the pane's session-details target survives too.
  const lastKnownById = useRef(new Map<string, DaemonSessionSummary>());
  for (const session of allSessions) {
    lastKnownById.current.set(session.sessionId, session);
  }

  const titleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allSessions) {
      map.set(
        session.sessionId,
        session.displayName?.trim() || session.sessionId.slice(0, 8),
      );
    }
    for (const id of paneIds) {
      if (!map.has(id)) {
        const known = lastKnownById.current.get(id);
        if (known) {
          map.set(id, known.displayName?.trim() || known.sessionId.slice(0, 8));
        }
      }
    }
    return map;
  }, [allSessions, paneIds]);

  const sessionById = useMemo(() => {
    const map = new Map(
      allSessions.map((session) => [session.sessionId, session]),
    );
    for (const id of paneIds) {
      if (!map.has(id)) {
        const known = lastKnownById.current.get(id);
        if (known) map.set(id, known);
      }
    }
    return map;
  }, [allSessions, paneIds]);

  // The workspace each session lives in, so a pane attaches under its owning
  // workspace (a non-primary session 409s if loaded with the primary cwd). The
  // seed pane is the current session, whose workspace the connection already
  // knows before the lists finish loading — cover it so it attaches correctly
  // on first paint.
  const workspaceCwdById = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of allSessions) {
      map.set(session.sessionId, session.workspaceCwd);
    }
    for (const id of paneIds) {
      if (!map.has(id)) {
        const known = lastKnownById.current.get(id);
        if (known) map.set(id, known.workspaceCwd);
      }
      if (!map.has(id)) {
        const createdCwd = createdPaneWorkspacesRef.current.get(id);
        if (createdCwd) map.set(id, createdCwd);
      }
    }
    if (seedSessionId && connection.workspaceCwd && !map.has(seedSessionId)) {
      map.set(seedSessionId, connection.workspaceCwd);
    }
    return map;
  }, [allSessions, seedSessionId, connection.workspaceCwd, paneIds]);

  useEffect(() => {
    if (!onPaneWorkspacesChange) return;
    const cwds = new Set<string>();
    const mountedPaneWorkspaces = new Map<string, string>();
    for (const id of paneIds) {
      const paneCwd = workspaceCwdById.get(id);
      const cwd = paneCwd ?? workspaceCwd;
      if (paneCwd) mountedPaneWorkspaces.set(id, paneCwd);
      if (cwd) cwds.add(cwd);
    }
    onPaneWorkspacesChange([...cwds], mountedPaneWorkspaces);
  }, [onPaneWorkspacesChange, paneIds, workspaceCwd, workspaceCwdById]);
  useEffect(
    () => () => onPaneWorkspacesChange?.([], new Map()),
    [onPaneWorkspacesChange],
  );

  const addPane = useCallback(
    (sessionId: string) => {
      const currentPaneIds = paneIdsRef.current;
      if (
        readOnlyPaneListRef.current ||
        currentPaneIds.includes(sessionId) ||
        (pendingIntentRegistryRef.current?.current?.length ??
          paneAdmissionCountRef.current) >= MAX_PANES
      ) {
        setPickerOpen(false);
        return;
      }
      const next = [...currentPaneIds, sessionId];
      // Reveal the freshly added pane rather than leaving it hidden behind a
      // still-maximized one, including off the right edge of an overflowing row.
      setMaximizedPaneId(null);
      setActivePaneId(sessionId);
      setPaneFocusId(sessionId);
      if (sessionIdsControlled) {
        onPanesChange?.(next);
      } else {
        setStatePaneIds(next);
      }
      setPickerOpen(false);
    },
    [onPanesChange, sessionIdsControlled, pendingIntentRegistryRef],
  );

  // Closing the last pane is a natural "I'm done" gesture — return to the
  // overview instead of stranding the user on an empty split. Guarded so an
  // initial empty seed (no current session) doesn't bounce straight back out.
  const hadPanesRef = useRef(false);
  useEffect(() => {
    if (paneIds.length > 0) {
      hadPanesRef.current = true;
    } else if (
      hadPanesRef.current &&
      paneAdmissionCountRef.current === 0 &&
      !pendingControlledPaneId &&
      !creatingPane
    ) {
      onExit();
    }
  }, [
    paneIds,
    onExit,
    paneAdmissionCount,
    pendingControlledPaneId,
    creatingPane,
  ]);

  // Mirror the live pane set up to the parent so it outlives this component
  // unmounting when the user switches views. On re-entry the parent reseeds
  // `sessionIds` from it, restoring the exact panes instead of clearing.
  useEffect(() => {
    if (!sessionIdsControlled) onPanesChange?.(paneIds);
  }, [paneIds, onPanesChange, sessionIdsControlled]);

  const removePane = useCallback(
    (sessionId: string) => {
      const currentPaneIds = paneIdsRef.current;
      if (!currentPaneIds.includes(sessionId)) return;
      for (const pending of Array.from(
        nativeCreationHandoffsRef.current.values(),
      )) {
        if (pending.sessionId === sessionId) pending.cancel();
      }
      const next = currentPaneIds.filter((id) => id !== sessionId);
      if (sessionIdsControlled) {
        onPanesChange?.(next);
      } else {
        setStatePaneIds(next);
      }
    },
    [onPanesChange, sessionIdsControlled],
  );

  const reorderPane = useCallback(
    (fromIndex: number, toIndex: number) => {
      const currentPaneIds = paneIdsRef.current;
      const next = reorderPaneIds(currentPaneIds, fromIndex, toIndex);
      if (next === currentPaneIds) return;
      paneInteractionEpochRef.current += 1;
      if (sessionIdsControlled) {
        onPanesChange?.(next);
      } else {
        setStatePaneIds(next);
      }
    },
    [onPanesChange, sessionIdsControlled],
  );

  // Only the merged list includes dynamically registered or locked workspaces
  // missing from a stale capabilities snapshot. Older callers fall back to the
  // snapshot; a known catalog never permits an unknown locked cwd.
  const advertisedWorkspaces =
    workspaces ?? connection.capabilities?.workspaces;
  const trustedWorkspaces = useMemo(() => {
    if (workspaceCwd || !includeOtherWorkspaces) return [];
    return (advertisedWorkspaces ?? []).filter(
      (ws) => ws.kind !== 'live' && ws.trusted,
    );
  }, [workspaceCwd, includeOtherWorkspaces, advertisedWorkspaces]);
  const canCreateInTrustedWorkspace = useMemo(() => {
    if (hasSessionAdapter) return false;
    if (!advertisedWorkspaces) {
      return Boolean(workspaceCwd ?? workspace.workspaceCwd);
    }
    if (workspaceCwd) {
      const entry = advertisedWorkspaces.find((ws) => ws.cwd === workspaceCwd);
      // A locked cwd absent from the daemon's advertised list cannot be
      // established as trusted; never silently create in an unknown workspace.
      return Boolean(entry && entry.kind !== 'live' && entry.trusted);
    }
    if (!includeOtherWorkspaces) {
      const targetCwd = workspace.workspaceCwd;
      const entry = advertisedWorkspaces.find((ws) => ws.cwd === targetCwd);
      return Boolean(entry && entry.kind !== 'live' && entry.trusted);
    }
    return trustedWorkspaces.length > 0;
  }, [
    advertisedWorkspaces,
    includeOtherWorkspaces,
    trustedWorkspaces.length,
    workspaceCwd,
    workspace.workspaceCwd,
    hasSessionAdapter,
  ]);
  const createEligibilityRef = useRef({
    hasSessionAdapter,
    canCreateInTrustedWorkspace,
    overloadPaused,
    workspaceCwd,
    advertisedWorkspaces,
    baseUrl: workspace.baseUrl,
    client: workspace.client,
  });
  createEligibilityRef.current = {
    hasSessionAdapter,
    canCreateInTrustedWorkspace,
    overloadPaused,
    workspaceCwd,
    advertisedWorkspaces,
    baseUrl: workspace.baseUrl,
    client: workspace.client,
  };
  useEffect(() => {
    pendingPanePreparationRef.current?.cancelIfInadmissible();
  }, [
    canCreateInTrustedWorkspace,
    overloadPaused,
    paneAdmissionCount,
    workspaceCwd,
    advertisedWorkspaces,
  ]);

  const readOnlyPaneList =
    !canAcceptNewPanes || (sessionIdsControlled && !onPanesChange);
  const readOnlyPaneListRef = useRef(readOnlyPaneList);
  readOnlyPaneListRef.current = readOnlyPaneList;
  useEffect(() => {
    if (readOnlyPaneList || paneAdmissionCount >= MAX_PANES) {
      setPickerOpen(false);
    }
    if (!readOnlyPaneList) return;
    for (const pending of Array.from(
      nativeCreationHandoffsRef.current.values(),
    )) {
      if (!paneIdsRef.current.includes(pending.sessionId)) {
        pending.cancel();
      }
    }
    cancelPendingPanePreparation();
    settleControlledPane(false, true);
  }, [
    readOnlyPaneList,
    paneAdmissionCount,
    cancelPendingPanePreparation,
    settleControlledPane,
  ]);

  const createNewPaneSession = useCallback(
    (requestedWorkspaceCwd?: string) => {
      if (
        hasSessionAdapter ||
        readOnlyPaneList ||
        creatingPaneRef.current ||
        overloadPaused ||
        !canCreateInTrustedWorkspace
      ) {
        return false;
      }
      if (
        (pendingIntentRegistryRef.current?.current?.length ??
          paneAdmissionCountRef.current) >= MAX_PANES
      ) {
        return false;
      }
      const creationEpoch = paneInteractionEpochRef.current;
      const creationClient = workspace.client;
      const creationEndpoint = {
        baseUrl: workspace.baseUrl,
        token: workspace.token,
      };
      const targetCwd =
        workspaceCwd ?? requestedWorkspaceCwd ?? workspace.workspaceCwd;
      const targetWorkspace = advertisedWorkspaces?.find(
        (candidate) => candidate.cwd === targetCwd,
      );
      const targetCwdTrusted = Boolean(
        targetCwd &&
          (!advertisedWorkspaces ||
            (targetWorkspace?.kind !== 'live' &&
              targetWorkspace?.trusted === true)),
      );
      if (!targetCwd || !targetCwdTrusted) {
        return false;
      }
      const paneClientId = `split-pane:${instanceId}:new:${++createSeqRef.current}`;

      creatingPaneRef.current = true;
      setCreatingPane(true);
      return creationClient
        .createOrAttachSession(
          {
            sessionScope: 'thread',
            workspaceCwd: targetCwd,
          },
          paneClientId,
        )
        .then(
          async (created) => {
            const attachedClientId = created.clientId ?? paneClientId;
            const pageHideSession = {
              sessionId: created.sessionId,
              clientId: attachedClientId,
              detach: (opts?: { keepalive?: boolean }) => {
                const eligibility = createEligibilityRef.current;
                const detachClient =
                  eligibility.baseUrl === creationEndpoint.baseUrl
                    ? eligibility.client
                    : creationClient;
                return opts
                  ? detachClient.detachSession(
                      created.sessionId,
                      attachedClientId,
                      opts,
                    )
                  : detachClient.detachSession(
                      created.sessionId,
                      attachedClientId,
                    );
              },
            };
            nativeCreationPageHide.adapterOwnedSessions.add(pageHideSession);
            const pageHideGuard = createInFlightSessionGuard(
              nativeCreationPageHide.teardownRef.current,
              nativeCreationPageHide.adapterOwnedSessions,
              creationEndpoint,
            );
            pageHideGuard.set(pageHideSession);
            const handoff = () => {
              const pending =
                nativeCreationHandoffsRef.current.get(paneClientId);
              if (pending?.handoff !== handoff) return false;
              nativeCreationHandoffsRef.current.delete(paneClientId);
              return pageHideGuard.take(pageHideSession);
            };
            const unregisterHandoff = registerCreatedPanePageHideHandoff({
              clientId: attachedClientId,
              sessionId: created.sessionId,
              baseUrl: creationEndpoint.baseUrl,
              handoff,
            });
            let detached = false;
            let ownsMetadata = false;
            const detachCreated = () => {
              if (detached) return;
              detached = true;
              unregisterHandoff();
              if (handoff()) {
                const detach = nativeCreationPageHide.teardownRef.current
                  .pageHidden
                  ? pageHideSession.detach({ keepalive: true })
                  : pageHideSession.detach();
                void detach.catch(() => undefined);
              }
              if (!ownsMetadata) return;
              createdPaneClientIdsRef.current.delete(created.sessionId);
              createdPaneWorkspacesRef.current.delete(created.sessionId);
              pendingCreatedPaneIdsRef.current.delete(created.sessionId);
              pendingPaneFocusEpochsRef.current.delete(created.sessionId);
            };
            nativeCreationHandoffsRef.current.set(paneClientId, {
              sessionId: created.sessionId,
              endpoint: creationEndpoint,
              handoff,
              cancel: detachCreated,
            });
            const newPaneIsStillAdmissible = () => {
              const currentPaneIds = paneIdsRef.current;
              const eligibility = createEligibilityRef.current;
              const targetWorkspace = eligibility.advertisedWorkspaces?.find(
                (candidate) => candidate.cwd === targetCwd,
              );
              const targetIsTrusted =
                !eligibility.advertisedWorkspaces ||
                (targetWorkspace?.kind !== 'live' &&
                  targetWorkspace?.trusted === true);
              // Use the same live admission source as the initial gate; this id
              // has not been proposed yet when no live intent ref is available.
              const otherPendingCount =
                pendingIntentRegistryRef.current?.current?.filter(
                  (id) => id !== created.sessionId,
                ).length ?? paneAdmissionCountRef.current;
              return (
                mountedRef.current &&
                !nativeCreationPageHide.teardownRef.current.pageHidden &&
                !readOnlyPaneListRef.current &&
                !eligibility.hasSessionAdapter &&
                eligibility.canCreateInTrustedWorkspace &&
                !eligibility.overloadPaused &&
                eligibility.baseUrl === creationEndpoint.baseUrl &&
                eligibility.workspaceCwd === workspaceCwd &&
                targetIsTrusted &&
                otherPendingCount < MAX_PANES &&
                !currentPaneIds.includes(created.sessionId) &&
                // No own intent has been published yet: a same id here is an
                // earlier proposal whose ownership must remain independent.
                !pendingIntentRegistryRef.current?.current?.includes(
                  created.sessionId,
                )
              );
            };
            if (!newPaneIsStillAdmissible()) {
              detachCreated();
              return false;
            }
            const abortController = new AbortController();
            const preparation: PendingPanePreparation = {
              cancel: () => {
                if (pendingPanePreparationRef.current === preparation) {
                  pendingPanePreparationRef.current = null;
                }
                abortController.abort();
                detachCreated();
              },
              cancelIfInadmissible: () => {
                if (!newPaneIsStillAdmissible()) preparation.cancel();
              },
            };
            pendingPanePreparationRef.current = preparation;
            try {
              await runSessionCreatedCallback(
                () => onSessionCreated?.(created.sessionId),
                abortController.signal,
              );
            } catch (error) {
              detachCreated();
              if (mountedRef.current) {
                onError?.(error, t('splitView.newSessionFailed'));
              }
              return false;
            } finally {
              if (pendingPanePreparationRef.current === preparation) {
                pendingPanePreparationRef.current = null;
              }
            }
            // The host callback is asynchronous and must not strand a pane if
            // it removed this action or another proposal used the capacity.
            if (abortController.signal.aborted || !newPaneIsStillAdmissible()) {
              detachCreated();
              return false;
            }
            const currentPaneIds = paneIdsRef.current;
            const resolvedCwd = created.workspaceCwd ?? targetCwd;
            createdPaneClientIdsRef.current.set(
              created.sessionId,
              attachedClientId,
            );
            if (resolvedCwd) {
              createdPaneWorkspacesRef.current.set(
                created.sessionId,
                resolvedCwd,
              );
            }
            pendingCreatedPaneIdsRef.current.add(created.sessionId);
            pendingPaneFocusEpochsRef.current.set(
              created.sessionId,
              creationEpoch,
            );
            ownsMetadata = true;
            const next = [...currentPaneIds, created.sessionId];
            if (sessionIdsControlled) {
              const adoption = new Promise<ControlledPaneAdoptionOutcome>(
                (resolve) => {
                  const timeoutId = window.setTimeout(
                    () => settleControlledPane(false),
                    CONTROLLED_PANE_ADOPTION_TIMEOUT_MS,
                  );
                  pendingControlledPaneAdoptionRef.current = {
                    sessionId: created.sessionId,
                    timeoutId,
                    hostAccepted: false,
                    abandon: detachCreated,
                    onAbandon: () =>
                      onPaneCreationAbandoned?.(created.sessionId),
                    resolve,
                  };
                  setPendingControlledPaneId(created.sessionId);
                },
              );
              try {
                onPanesChange?.(next);
              } catch (error) {
                settleControlledPane(false);
                detachCreated();
                if (mountedRef.current) {
                  onError?.(error, t('splitView.newSessionFailed'));
                }
                return false;
              }
              const outcome = await adoption;
              if (outcome !== 'accepted') {
                detachCreated();
                if (mountedRef.current && outcome === 'rejected') {
                  onError?.(
                    new Error(t('splitView.newSessionNotAdopted')),
                    t('splitView.newSessionFailed'),
                  );
                }
                return false;
              }
            } else {
              setStatePaneIds(next);
              pendingPaneFocusEpochsRef.current.delete(created.sessionId);
              if (
                mountedRef.current &&
                creationEpoch === paneInteractionEpochRef.current
              ) {
                setMaximizedPaneId(null);
                setActivePaneId(created.sessionId);
                setPaneFocusId(created.sessionId);
              }
            }
            setPickerOpen(false);
            void reload().catch(() => undefined);
            if (resolvedCwd && resolvedCwd !== workspace.workspaceCwd) {
              void reloadOther().catch(() => undefined);
            }
            return true;
          },
          (error: unknown) => {
            if (mountedRef.current) {
              onError?.(error, t('splitView.newSessionFailed'));
            }
            return false;
          },
        )
        .finally(() => {
          creatingPaneRef.current = false;
          if (mountedRef.current) setCreatingPane(false);
        });
    },
    [
      advertisedWorkspaces,
      canCreateInTrustedWorkspace,
      hasSessionAdapter,
      readOnlyPaneList,
      settleControlledPane,
      instanceId,
      nativeCreationPageHide,
      workspace.baseUrl,
      workspace.token,
      onError,
      onPanesChange,
      onPaneCreationAbandoned,
      onSessionCreated,
      overloadPaused,
      pendingIntentRegistryRef,
      reload,
      reloadOther,
      sessionIdsControlled,
      t,
      workspace.client,
      workspace.workspaceCwd,
      workspaceCwd,
    ],
  );

  const handlePaneDragStart = useCallback(
    (sessionId: string, event: React.DragEvent<HTMLButtonElement>) => {
      draggingPaneIdRef.current = sessionId;
      setDraggingPaneId(sessionId);
      setDropTargetPaneId(null);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        // Use a private MIME type instead of text/plain so dropping a pane over
        // an editor (e.g. CodeMirror) never inserts the raw session id as text.
        event.dataTransfer.setData(SPLIT_PANE_DRAG_MIME, sessionId);
      }
    },
    [],
  );

  const handlePaneDragOver = useCallback(
    (sessionId: string, event: React.DragEvent<HTMLDivElement>) => {
      const sourceId = draggingPaneIdRef.current;
      const isPaneDrag =
        Boolean(sourceId) ||
        Array.from(event.dataTransfer?.types ?? []).includes(
          SPLIT_PANE_DRAG_MIME,
        );
      if (!isPaneDrag) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'move';
      }
      if (sourceId && sourceId !== sessionId) {
        setDropTargetPaneId(sessionId);
      }
    },
    [],
  );

  const handlePaneDragLeave = useCallback(
    (sessionId: string, event: React.DragEvent<HTMLDivElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
        return;
      }
      setDropTargetPaneId((current) =>
        current === sessionId ? null : current,
      );
    },
    [],
  );

  const handlePaneDrop = useCallback(
    (targetSessionId: string, event: React.DragEvent<HTMLDivElement>) => {
      const sourceId =
        draggingPaneIdRef.current ??
        event.dataTransfer?.getData(SPLIT_PANE_DRAG_MIME) ??
        null;
      draggingPaneIdRef.current = null;
      setDraggingPaneId(null);
      setDropTargetPaneId(null);
      if (!sourceId) return;
      // Always consume pane drops — including drops back onto the source pane —
      // so the browser never hands the drag payload to a descendant editor.
      event.preventDefault();
      if (sourceId === targetSessionId) return;
      const current = paneIdsRef.current;
      const fromIndex = current.indexOf(sourceId);
      const toIndex = current.indexOf(targetSessionId);
      if (fromIndex >= 0 && toIndex >= 0) {
        reorderPane(fromIndex, toIndex);
      }
    },
    [reorderPane],
  );

  const handlePaneDragEnd = useCallback(() => {
    draggingPaneIdRef.current = null;
    setDraggingPaneId(null);
    setDropTargetPaneId(null);
  }, []);

  // Reconcile the live pane set with the settled active catalog: a pane whose
  // session has left it (archived or deleted) has nothing left to load — the
  // provider parks on a terminal error with an empty transcript, and the
  // parent re-seeds the stale id from the persisted pane set on every entry
  // into the split view.
  //
  // Pruning is only safe when the catalog can *prove* a session is gone. An
  // absence from a bounded page (the daemon clamps the page size, so a busy
  // workspace can have more sessions than were fetched), a merge that failed
  // partway, an errored or stale-retained page, or a fan-out workspace whose
  // page never landed is not proof of removal — a session may simply be
  // missing from what we saw. A pane whose workspace the daemon no longer
  // advertises is outside the catalog's coverage entirely: it is a candidate
  // for the standalone probe, never for direct pruning. The seed pane (the
  // current session) is never pruned. Standalone panes (deep-linked) never
  // appear in a workspace list: probe them and keep them on any non-not-found
  // outcome — a transient probe failure must not close a live pane. A pane
  // whose own provider parked on the terminal `session_archived` answer is
  // pruned on that answer alone, whatever the page state.
  useEffect(() => {
    const terminalIds = paneIds.filter(
      (id) => id !== seedSessionId && terminalArchivedIds.has(id),
    );
    if (
      activeSessionPage === undefined ||
      otherSessionsLoading ||
      otherTaskSessionsLoading
    ) {
      if (terminalIds.length === 0) return;
      const next = paneIds.filter((id) => !terminalIds.includes(id));
      if (sessionIdsControlled) onPanesChange?.(next);
      else setStatePaneIds(next);
      return;
    }
    const listInferenceOff =
      activeSessionTruncated ||
      activeSessionNextCursor !== undefined ||
      activeSessionLiveMergeFailed ||
      activeSessionError !== undefined ||
      activeSessionStale ||
      !taskPageProvesAbsence;
    const staleIds = listInferenceOff
      ? []
      : paneIds.filter((id) => {
          if (
            id === seedSessionId ||
            terminalArchivedIds.has(id) ||
            pendingCreatedPaneIdsRef.current.has(id)
          ) {
            return false;
          }
          if (knownSessionIds.has(id)) return false;
          const cwd = workspaceCwdById.get(id);
          // A pane of unknown workspace (cold mount, deep link) is settled
          // only while every fan-out workspace can prove absence: the probe's
          // not-found means "not a standalone session", which a live
          // workspace session answers too.
          if (cwd === undefined) {
            return (
              otherNotReadyCwds.length === 0 &&
              otherTaskNotReadyCwds.length === 0
            );
          }
          return provenCwds.has(cwd);
        });
    if (staleIds.length === 0) {
      if (terminalIds.length === 0) return;
      const next = paneIds.filter((id) => !terminalIds.includes(id));
      if (sessionIdsControlled) onPanesChange?.(next);
      else setStatePaneIds(next);
      return;
    }
    let cancelled = false;
    const standaloneSessionsEnabled =
      connection.capabilities?.features?.includes(
        STANDALONE_SESSIONS_CAPABILITY,
      ) === true;
    void (async () => {
      const toPrune: string[] = [];
      await Promise.all(
        staleIds.map(async (id) => {
          const verdict = probeVerdictsRef.current.get(id);
          if (verdict === 'alive' || verdict === 'conflict') {
            return; // a kept pane — stop re-probing
          }
          if (verdict === 'absent') {
            toPrune.push(id);
            return;
          }
          if (!standaloneSessionsEnabled) {
            toPrune.push(id);
            return;
          }
          const inFlight = probeInFlightRef.current.get(id);
          if (inFlight) {
            await inFlight;
          } else {
            const probe = (async () => {
              try {
                const lookup = await workspace.client.getStandaloneSession(id);
                // An archived standalone session still answers 200 with its
                // summary: readable, but nothing a pane can load.
                probeVerdictsRef.current.set(
                  id,
                  'isArchived' in lookup && lookup.isArchived === true
                    ? 'absent'
                    : 'alive',
                );
              } catch (error) {
                if (
                  isStandaloneSessionNotFoundError(error) ||
                  isSessionArchivedHttpError(error)
                ) {
                  probeVerdictsRef.current.set(id, 'absent');
                } else if (isStandaloneSessionConflictError(error)) {
                  probeVerdictsRef.current.set(id, 'conflict');
                }
                // transient: records nothing, next round re-probes
              } finally {
                probeInFlightRef.current.delete(id);
              }
            })();
            probeInFlightRef.current.set(id, probe);
            await probe;
          }
          const settled = probeVerdictsRef.current.get(id);
          if (settled === 'absent') toPrune.push(id);
        }),
      );
      if (cancelled) return;
      // The probes may have taken a moment: re-check against the freshest
      // pane set and catalog before removing, so a re-unarchived session
      // survives the round trip. paneIdsRef tracks the prop-derived set in
      // controlled mode too, so a stale mirror can't resurrect a pane the
      // parent just closed.
      const currentPaneIds = paneIdsRef.current;
      const next = currentPaneIds.filter(
        (id) =>
          !terminalIds.includes(id) &&
          (!toPrune.includes(id) || knownSessionIdsRef.current.has(id)),
      );
      if (next.length === currentPaneIds.length) return;
      if (sessionIdsControlled) onPanesChange?.(next);
      else setStatePaneIds(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    activeSessionPage,
    activeSessionTruncated,
    activeSessionNextCursor,
    activeSessionLiveMergeFailed,
    activeSessionError,
    activeSessionStale,
    taskPageProvesAbsence,
    otherSessionsLoading,
    otherTaskSessionsLoading,
    provenCwds,
    paneIds,
    knownSessionIds,
    workspaceCwdById,
    seedSessionId,
    terminalArchivedIds,
    otherNotReadyCwds,
    otherTaskNotReadyCwds,
    connection.capabilities,
    workspace.client,
    sessionIdsControlled,
    onPanesChange,
  ]);

  const toggleMaximize = useCallback((sessionId: string) => {
    paneInteractionEpochRef.current += 1;
    setActivePaneId(sessionId);
    setMaximizedPaneId((current) => (current === sessionId ? null : sessionId));
  }, []);

  const selectMaximizedPane = useCallback((sessionId: string) => {
    paneInteractionEpochRef.current += 1;
    setActivePaneId(sessionId);
    setMaximizedPaneId(sessionId);
    // Deliberately no pane focus hand-off: the tab strip is a tablist, so focus
    // must stay on the tab the user is on for arrow traversal to continue.
  }, []);

  const restoreMaximize = useCallback(() => {
    // The tab strip unmounts with the focused tab inside it, so hand focus back
    // to the pane that was maximized instead of letting it fall to <body>.
    paneInteractionEpochRef.current += 1;
    if (maximizedPaneId) setPaneFocusId(maximizedPaneId);
    setMaximizedPaneId(null);
  }, [maximizedPaneId]);

  const goToPendingPane = useCallback(() => {
    const activeIndex = paneIds.indexOf(activeId ?? '');
    const nextId =
      pendingIds.find((id) => paneIds.indexOf(id) > activeIndex) ??
      pendingIds[0];
    if (!nextId) return;
    paneInteractionEpochRef.current += 1;
    setActivePaneId(nextId);
    if (maximizedPaneId) setMaximizedPaneId(nextId);
    setPaneFocusId(nextId);
  }, [activeId, maximizedPaneId, paneIds, pendingIds]);

  const cyclePane = useCallback(
    (direction: 1 | -1) => {
      if (paneIds.length < 2) return;
      const currentIndex = paneIds.indexOf(activeId ?? '');
      const baseIndex = currentIndex >= 0 ? currentIndex : 0;
      const nextIndex =
        (baseIndex + direction + paneIds.length) % paneIds.length;
      const nextId = paneIds[nextIndex];
      if (!nextId) return;
      paneInteractionEpochRef.current += 1;
      setActivePaneId(nextId);
      if (maximizedPaneId) setMaximizedPaneId(nextId);
      setPaneFocusId(nextId);
    },
    [activeId, maximizedPaneId, paneIds],
  );

  useLayoutEffect(() => {
    if (!paneFocusId) return;
    const pane = Array.from(panesRef.current?.children ?? []).find(
      (element) => element.getAttribute('data-pane-session-id') === paneFocusId,
    );
    if (!pane) return;
    pane.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // Approval panels submit on Escape, Enter, and digits. Navigation must
    // stop outside those keyboard scopes until the user deliberately enters.
    if (pane instanceof HTMLElement) pane.focus({ preventScroll: true });
    setPaneFocusId(null);
  }, [paneFocusId, paneIds]);

  // Maximize only makes sense against another pane, so drop it whenever it no
  // longer can hold: the maximized pane left the set (closed here, or removed by
  // a controlled-mode sync), or the split shrank to a lone pane. Without the
  // length guard a surviving maximized pane would keep a stale `maximizedPaneId`
  // that silently re-hides the next pane a controlled parent adds back.
  useEffect(() => {
    if (
      maximizedPaneId &&
      (paneIds.length < 2 || !paneIds.includes(maximizedPaneId))
    ) {
      setMaximizedPaneId(null);
    }
  }, [paneIds, maximizedPaneId]);

  // Prune status entries for closed panes so re-adding a session starts fresh.
  useEffect(() => {
    const live = new Set(paneIds);
    setPaneStatusById((current) => {
      const keys = Object.keys(current);
      if (keys.every((id) => live.has(id))) return current;
      const next: Record<string, ChatPaneStatus> = {};
      for (const id of keys) {
        if (live.has(id)) next[id] = current[id];
      }
      return next;
    });
  }, [paneIds]);

  useSplitViewShortcuts({
    pickerOpen,
    paneCount: paneIds.length,
    pendingCount: pendingIds.length,
    maximizedPaneId,
    onRestoreMaximize: restoreMaximize,
    onGoToPendingPane: goToPendingPane,
    onCyclePane: cyclePane,
  });

  const available = useMemo(
    () =>
      allSessions.filter(
        (session) =>
          !paneIds.includes(session.sessionId) &&
          !session.scheduledTaskPending &&
          (isSplitViewSessionSource(session.sourceType) ||
            session.sourceType === 'qwen-live'),
      ),
    [allSessions, paneIds],
  );
  const pickerTitleFor = useCallback(
    (session: DaemonSessionSummary) =>
      titleById.get(session.sessionId) ?? session.sessionId.slice(0, 8),
    [titleById],
  );
  const pickerWorkspaceLabelFor = useCallback(
    (cwd?: string) =>
      cwd
        ? workspaceLabelForCwd(cwd, connection.capabilities?.workspaces)
        : undefined,
    [connection.capabilities?.workspaces],
  );
  const maximizedTabItems = useMemo(() => {
    if (!maximizedPaneId || paneIds.length < 2) return [];
    return paneIds.map((id) => {
      const summary = sessionById.get(id);
      const reported = paneStatusById[id];
      const status: ChatPaneStatus =
        reported !== undefined
          ? reported
          : pendingPaneIds.has(id)
            ? 'approval'
            : summary?.hasActivePrompt
              ? 'running'
              : 'idle';
      const paneCwd = workspaceCwdById.get(id);
      return {
        id,
        title: titleById.get(id) ?? id.slice(0, 8),
        status,
        workspaceLabel:
          multiWorkspace && paneCwd
            ? workspaceLabelForCwd(paneCwd, connection.capabilities?.workspaces)
            : undefined,
      };
    });
  }, [
    connection.capabilities?.workspaces,
    maximizedPaneId,
    multiWorkspace,
    paneIds,
    paneStatusById,
    pendingPaneIds,
    sessionById,
    titleById,
    workspaceCwdById,
  ]);
  // The cached catalog may lag behind sessions created elsewhere, so the button
  // must stay clickable whenever another pane fits. The picker reloads on open
  // and reports an empty list itself.
  const canAdd = paneAdmissionCount < MAX_PANES;
  const handlePickerOpenChange = useCallback(
    (open: boolean) => {
      if (open && (readOnlyPaneList || !canAdd)) {
        setPickerOpen(false);
        return;
      }
      setPickerOpen(open);
    },
    [canAdd, readOnlyPaneList],
  );
  // Only offer per-pane maximize once there's another pane to maximize against —
  // a lone pane already fills the split.
  const canMaximize = paneIds.length > 1;
  const effectiveLayout = resolveEffectiveLayoutMode(
    layoutMode,
    paneIds.length,
    maximizedPaneId !== null,
  );
  const gridColumns = resolveGridColumns(paneIds.length);
  const showLayoutToggle = paneIds.length >= 3 && maximizedPaneId === null;
  const showColumnDividers =
    effectiveLayout === 'columns' && paneIds.length > 1;
  const measureColumns =
    effectiveLayout === 'columns' &&
    paneIds.length > 1 &&
    maximizedPaneId === null;
  useLayoutEffect(() => {
    if (!measureColumns) {
      setRenderedPaneWidths(undefined);
      return;
    }
    const row = paneRowElement;
    if (!row) return;
    let observedPanes = new Set<HTMLElement>();
    const updateWidths = () => {
      const panes = Array.from(
        row.querySelectorAll<HTMLElement>('[data-pane-session-id]'),
      );
      const next = panes.map((pane) => pane.getBoundingClientRect().width);
      setRenderedPaneWidths((current) =>
        current?.length === next.length &&
        current.every((width, index) => Math.abs(width - next[index]!) < 0.01)
          ? current
          : next,
      );
      const nextPanes = new Set(panes);
      for (const previous of observedPanes) {
        if (!nextPanes.has(previous)) observer.unobserve(previous);
      }
      nextPanes.forEach((pane) => observer.observe(pane));
      observedPanes = nextPanes;
    };
    const observer = new ResizeObserver(updateWidths);
    const mutationObserver = new MutationObserver(updateWidths);
    observer.observe(row);
    mutationObserver.observe(row, { childList: true });
    updateWidths();
    return () => {
      observer.disconnect();
      mutationObserver.disconnect();
    };
  }, [measureColumns, paneIds, paneRowElement]);

  return (
    <div
      className={styles.split}
      data-testid="split-view"
      onPointerDownCapture={() => {
        paneInteractionEpochRef.current += 1;
      }}
      onFocusCapture={() => {
        paneInteractionEpochRef.current += 1;
      }}
    >
      <header className={styles.toolbar}>
        <button
          type="button"
          className={styles.backButton}
          ref={backButtonRef}
          onClick={onExit}
          aria-label={t('common.back')}
          title={t('common.back')}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              d="M15 18l-6-6 6-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <span className={styles.title}>{t('splitView.title')}</span>
        <span className={styles.count}>
          {t('splitView.count', { count: paneIds.length })}
        </span>
        <span
          className="sr-only"
          role="status"
          data-testid="split-view-pending-status"
        >
          {pendingIds.length > 0
            ? t('splitView.pendingCount', { count: pendingIds.length })
            : ''}
        </span>
        {pendingIds.length > 0 && (
          <button
            type="button"
            className={styles.pendingButton}
            onClick={goToPendingPane}
            ref={setPendingButtonRef}
            title={t('splitView.nextPending')}
            aria-keyshortcuts="Alt+Shift+P"
            aria-label={`${t('splitView.pendingCount', {
              count: pendingIds.length,
            })} — ${t('splitView.nextPending')}`}
          >
            {t('splitView.pendingCount', { count: pendingIds.length })}
          </button>
        )}
        <div
          className={styles.toolbarActions}
          data-testid="split-toolbar-actions"
        >
          {showLayoutToggle && (
            <div
              className={styles.layoutToggle}
              role="group"
              aria-label={t('splitView.layoutGroup')}
            >
              <button
                type="button"
                className={`${styles.layoutButton} ${
                  layoutMode === 'columns' ? styles.layoutButtonActive : ''
                }`.trim()}
                data-testid="split-layout-columns"
                aria-pressed={layoutMode === 'columns'}
                title={t('splitView.layoutColumns')}
                onClick={() => setLayoutMode('columns')}
              >
                <Columns2 size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{t('splitView.layoutColumns')}</span>
              </button>
              <button
                type="button"
                className={`${styles.layoutButton} ${
                  layoutMode === 'grid' ? styles.layoutButtonActive : ''
                }`.trim()}
                data-testid="split-layout-grid"
                aria-pressed={layoutMode === 'grid'}
                title={t('splitView.layoutGrid')}
                onClick={() => setLayoutMode('grid')}
              >
                <LayoutGrid size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>{t('splitView.layoutGrid')}</span>
              </button>
            </div>
          )}
          <SplitNewSessionControl
            workspaces={trustedWorkspaces}
            disabled={
              !canAdd ||
              creatingPane ||
              overloadPaused ||
              readOnlyPaneList ||
              !canCreateInTrustedWorkspace
            }
            creating={creatingPane}
            disabledTitle={
              hasSessionAdapter
                ? t('splitView.newSessionUnsupportedHost')
                : readOnlyPaneList
                  ? t('splitView.newSessionControlledReadonly')
                  : !canAdd
                    ? t('sidebar.splitAtCapacity', { max: MAX_PANES })
                    : overloadPaused
                      ? t('splitView.newSessionOverloadPaused')
                      : !canCreateInTrustedWorkspace
                        ? t('splitView.newSessionUntrustedWorkspace')
                        : undefined
            }
            onCreateSession={createNewPaneSession}
          />
          <SplitShareControls paneIds={paneIds} onError={onError} />
          <SplitViewSessionPicker
            open={pickerOpen}
            onOpenChange={handlePickerOpenChange}
            disabled={!canAdd || readOnlyPaneList}
            sessions={available}
            showWorkspaceTag={multiWorkspace}
            workspaceLabelFor={pickerWorkspaceLabelFor}
            titleFor={pickerTitleFor}
            onSelectSession={addPane}
          />
          {toolbarActions}
        </div>
      </header>

      {maximizedPaneId && maximizedTabItems.length > 1 && (
        <SplitViewMaximizedTabs
          items={maximizedTabItems}
          activeId={maximizedPaneId}
          onSelect={selectMaximizedPane}
        />
      )}

      <div
        className={styles.panes}
        ref={bindPanesRef}
        data-layout={effectiveLayout}
        data-grid-columns={
          effectiveLayout === 'grid' ? String(gridColumns) : undefined
        }
        style={
          effectiveLayout === 'grid'
            ? ({ '--split-grid-cols': gridColumns } as CSSProperties)
            : undefined
        }
      >
        {paneIds.length === 0 ? (
          <div className={styles.empty}>{t('splitView.empty')}</div>
        ) : (
          paneIds.map((sessionId, index) => {
            const paneWorkspaceCwd = workspaceCwdById.get(sessionId);
            const isMaximized = maximizedPaneId === sessionId;
            // When one pane is maximized, the rest stay mounted (their sessions
            // keep streaming) but are hidden via CSS — a purely visual solo.
            const isHidden = maximizedPaneId !== null && !isMaximized;
            // Key panes by their resolved owner, falling back to the inherited
            // workspace cwd so a late primary catalog (or a capability refresh
            // that enables multi-workspace scoping) does not remount a pane
            // whose owner never changed. Only a discovered different owner
            // flips the key and triggers the corrective remount.
            const paneKey = `${sessionId}:${paneWorkspaceCwd ?? workspaceCwd ?? workspace.workspaceCwd ?? ''}`;
            const paneTitle = titleById.get(sessionId) ?? sessionId.slice(0, 8);
            const paneWeight = weights[sessionId] ?? 1;
            const nextSessionId = paneIds[index + 1];
            const nextTitle = nextSessionId
              ? (titleById.get(nextSessionId) ?? nextSessionId.slice(0, 8))
              : '';
            const nextWeight = nextSessionId
              ? (weights[nextSessionId] ?? 1)
              : 1;
            const pairSum = paneWeight + nextWeight;
            const leftPercent = pairSum > 0 ? (paneWeight / pairSum) * 100 : 50;
            return (
              <Fragment key={paneKey}>
                <div
                  className={styles.paneSlot}
                  style={
                    effectiveLayout === 'columns'
                      ? { flexGrow: paneWeight }
                      : undefined
                  }
                  data-pane-session-id={sessionId}
                  data-pane-hidden={isHidden ? '' : undefined}
                  data-pane-dragging={
                    draggingPaneId === sessionId ? '' : undefined
                  }
                  data-pane-drop-target={
                    dropTargetPaneId === sessionId &&
                    draggingPaneId !== sessionId
                      ? ''
                      : undefined
                  }
                  role="group"
                  aria-label={paneTitle}
                  tabIndex={-1}
                  onDragOver={(event) => handlePaneDragOver(sessionId, event)}
                  onDragLeave={(event) => handlePaneDragLeave(sessionId, event)}
                  onDrop={(event) => handlePaneDrop(sessionId, event)}
                  onPointerDownCapture={(event) => {
                    if (event.currentTarget.contains(event.target as Node)) {
                      setActivePaneId(sessionId);
                      setPaneFocusId((pending) =>
                        pending && pending !== sessionId ? null : pending,
                      );
                    }
                  }}
                  onFocusCapture={(event) => {
                    if (event.currentTarget.contains(event.target as Node)) {
                      setActivePaneId(sessionId);
                      setPaneFocusId((pending) =>
                        pending && pending !== sessionId ? null : pending,
                      );
                    }
                  }}
                >
                  {/* Contain a render crash to its own pane — a malformed block in
                    one session must not white-screen the whole split. */}
                  <ErrorBoundary
                    label={`split-pane:${sessionId}`}
                    resetKeys={[sessionId]}
                    fallback={(error) => (
                      <div className={styles.paneError} role="alert">
                        <div className={styles.paneErrorTitle}>{paneTitle}</div>
                        <div className={styles.paneErrorMessage}>
                          {t('splitView.paneError')}: {error.message}
                        </div>
                        <button
                          type="button"
                          className={styles.paneErrorClose}
                          onClick={() => removePane(sessionId)}
                        >
                          {t('splitView.closePane')}
                        </button>
                      </div>
                    )}
                  >
                    <DaemonSessionProvider
                      sessionId={sessionId}
                      // Attach under the pane's resolved owner, including a newly
                      // registered workspace missing from the connection snapshot.
                      // Same-workspace panes keep the legacy undefined fallback.
                      workspaceCwd={
                        scopePanesByWorkspace ||
                        paneWorkspaceCwd !== workspace.workspaceCwd
                          ? (paneWorkspaceCwd ?? workspaceCwd)
                          : undefined
                      }
                      // Distinct from the main view's client (and from any other
                      // tab's panes) for the same session, so the attachments don't
                      // collide on one client identity.
                      // Reuse create-time id for sessions spawned
                      // directly from this SplitView.
                      clientId={
                        createdPaneClientIdsRef.current.get(sessionId) ??
                        `split-pane:${instanceId}:${sessionId}`
                      }
                      historyPageSize={historyPageSize}
                      subagentTranscriptMode="summary"
                      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
                      suppressOwnUserEcho
                      restartEventStreamOnPrompt={restartSseOnPrompt}
                    >
                      <TerminalArchivedReporter
                        sessionId={sessionId}
                        onReport={reportTerminalArchived}
                      />
                      <PaneLiveReporter
                        sessionId={sessionId}
                        onReport={reportPaneLive}
                      />
                      {onAssistantTurnSettled ? (
                        <AssistantTurnSettlementObserver
                          onAssistantTurnSettled={onAssistantTurnSettled}
                        />
                      ) : null}
                      <ChatPane
                        sessionId={sessionId}
                        showResponseTokensPerSecond={
                          showResponseTokensPerSecond
                        }
                        title={titleById.get(sessionId)}
                        sessionSummary={sessionById.get(sessionId)}
                        showSessionDetails={showSessionDetails}
                        isActive={activeId === sessionId}
                        onApprovalChange={handleApprovalChange}
                        onStatusChange={handlePaneStatusChange}
                        onOpenInChat={
                          onOpenSessionInChat
                            ? () =>
                                onOpenSessionInChat(
                                  sessionId,
                                  paneWorkspaceCwd ??
                                    sessionById.get(sessionId)?.workspaceCwd,
                                )
                            : undefined
                        }
                        workspaceCwd={paneWorkspaceCwd}
                        reportCatalogTurnCompletion={
                          sessionId !== currentSessionId ||
                          paneWorkspaceCwd !== connection.workspaceCwd
                        }
                        renderHeaderActions={renderPaneHeaderActions}
                        hidden={isHidden}
                        voiceUserRevision={voiceUserRevision}
                        voiceWorkspaceRevisions={voiceWorkspaceRevisions}
                        voiceWorkspaces={workspaces}
                        onClose={() => removePane(sessionId)}
                        onToggleMaximize={
                          canMaximize
                            ? () => toggleMaximize(sessionId)
                            : undefined
                        }
                        isMaximized={isMaximized}
                        paneOrderIndex={index}
                        paneOrderCount={paneIds.length}
                        keyboardReorderEnabled={effectiveLayout !== 'grid'}
                        onMovePane={
                          canMaximize
                            ? (direction) =>
                                reorderPane(index, index + direction)
                            : undefined
                        }
                        onPaneDragStart={
                          canMaximize
                            ? (event) => handlePaneDragStart(sessionId, event)
                            : undefined
                        }
                        onPaneDragEnd={
                          canMaximize ? handlePaneDragEnd : undefined
                        }
                        onError={onError}
                        onImageIngestionNotice={onImageIngestionNotice}
                        onSlashCommand={onSlashCommand}
                        modelManagement={modelManagement}
                        unavailableModels={unavailableModels}
                        mountUnavailableModelTooltip={
                          mountUnavailableModelTooltip
                        }
                        onOpenGoals={onOpenGoals}
                        onRightPanelOpen={onRightPanelOpen}
                        onOpenMonitor={onOpenMonitor}
                        onPaneArtifactsChange={onPaneArtifactsChange}
                        registerContextUsageControls={
                          registerContextUsageControls
                        }
                        onBeforeContextCompress={onBeforeContextCompress}
                        onOpenContextUsage={onOpenContextUsage}
                        messageTurnOutputs={messageTurnOutputs}
                        sessionWorkflowEnabled={sessionWorkflowEnabled}
                        planControlVisible={planControlVisible}
                      />
                    </DaemonSessionProvider>
                  </ErrorBoundary>
                </div>
                {showColumnDividers && nextSessionId && (
                  <SplitViewDivider
                    leftLabel={paneTitle}
                    rightLabel={nextTitle}
                    leftPercent={leftPercent}
                    onResizeStart={beginResize}
                    onResize={(totalDeltaPx, resizeToken) =>
                      resizeFromStart(
                        index,
                        totalDeltaPx,
                        getContainerWidth(),
                        resizeToken,
                      )
                    }
                    onResizeEnd={endResize}
                    onNudge={(direction) =>
                      nudgeDivider(index, direction, getContainerWidth())
                    }
                    onJumpExtreme={(extreme) =>
                      jumpDividerExtreme(index, extreme, getContainerWidth())
                    }
                    onReset={resetWeights}
                  />
                )}
              </Fragment>
            );
          })
        )}
      </div>
    </div>
  );
}
