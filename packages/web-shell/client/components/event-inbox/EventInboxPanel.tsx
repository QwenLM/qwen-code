/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
} from 'react';
import {
  AlarmClockIcon,
  ArchiveIcon,
  BotIcon,
  ArrowLeftIcon,
  CheckCheckIcon,
  CheckIcon,
  GitBranchIcon,
  InboxIcon,
  PowerOffIcon,
  RefreshCwIcon,
  SearchIcon,
  SquareIcon,
  Undo2Icon,
} from 'lucide-react';
import {
  useConnection,
  useStatusReport,
  useWorkspace,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonSessionClient,
  type DaemonSessionSummary,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';
import { useSuspendDaemonSessionEventStream } from '../../daemon/session/session-event-stream.js';
import { useI18n } from '../../i18n';
import { useWebShellPortalRoot } from '../../portalRoot';
import {
  SESSION_LIST_PAGE_SIZE,
  SESSION_ORGANIZATION_FEATURE,
} from '../../constants/sessions';
import { useOtherWorkspaceSessions } from '../../hooks/useOtherWorkspaceSessions';
import { useScopedSessions } from '../../hooks/useScopedSessions';
import {
  useSessionCatalogController,
  useWorkspaceLiveStateCoverage,
} from '../../session-catalog/session-catalog-hooks';
import {
  hasOpenOverlayOverPanel,
  isEditableOrModalFocus,
} from './inbox-keyboard-guards';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { workspaceLabelForCwd } from '../../utils/workspace';
import { SessionPrBadge } from '../SessionPrBadge';
import { SessionProgress } from '../SessionProgress';
import { isAbsolutePath } from '../sidebar/WorkspaceSection';
import {
  deriveSessionCards,
  getSessionIdentity,
  type SessionIdentity,
} from '../overview/overview-model';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Spinner } from '../ui/spinner';
import { useInboxBatch } from './useInboxBatch';
import { InboxBindingFilter, matchesInboxBinding } from './InboxBindingFilter';
import { InboxLocalActions, useInboxLocalActions } from './InboxLocalActions';
import {
  clampInboxSplitRatio,
  countEventInboxFilters,
  countEventInboxTabs,
  DEFAULT_INBOX_SPLIT_RATIO,
  EVENT_INBOX_FILTERS,
  INBOX_WIDE_BREAKPOINT_PX,
  matchesEventInboxFilter,
  matchesSearchQuery,
  matchesWorkspaceScope,
  readInboxSplitRatio,
  reconcileEventInbox,
  resolveInboxNavigation,
  resolveNextEventExcludingEntity,
  selectTabItems,
  writeInboxSplitRatio,
} from './event-inbox-model';
import {
  formatEventDetailChip,
  formatEventHeadline,
} from './event-inbox-presentation';
import {
  formatSnoozeRemaining,
  formatSnoozeTargetTime,
  getNextSnoozeWakeAt,
  MAX_SNOOZE_TIMER_DELAY_MS,
} from './event-inbox-snooze';
import { InboxSnoozeMenu } from './InboxSnoozeMenu';
import { InboxUndoToast, type InboxUndoToastEntry } from './InboxUndoToast';
import {
  EventInboxSidePane,
  type SidePaneLiveSessionReport,
} from './EventInboxSidePane';
import type {
  EventInboxFilter,
  EventInboxItem,
  EventInboxSideSessionHost,
  EventInboxTab,
} from './event-inbox-types';
import { InboxAgent, useInboxAgent } from './InboxAgent';
import {
  EventInboxMergedList,
  useMergedCleanupBatchArchive,
} from './InboxMergedCleanupGroup';
import { InboxRecovery } from './InboxRecovery';
import { InboxViews, type Bucket } from './InboxScheduler';
import {
  resolveInboxDecisionScope,
  useEventInboxAttention,
} from './event-inbox-attention';
import { useInboxDecisionSnapshot } from './use-inbox-decision-snapshot';
import { useAutofixPrOptional } from '../autofixPr/AutofixPrContext';
import { summarizeAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  InboxParent,
  InboxPrCounts,
  indexInboxRelations,
} from './InboxRelations';
import styles from './EventInboxPanel.module.css';

const LIST_POLL_MS = 3_000;
const STANDALONE_POLL_MS = 15_000;
const STANDALONE_PAGE_SIZE = 50;
const STATUS_SUMMARY_POLL_MS = 30_000;
const ALL_WORKSPACES_FILTER = '__all__';
const STANDALONE_WORKSPACE_FILTER = '__standalone__';

export interface EventInboxPanelProps {
  onClose?: () => void;
  onOpenSession: (
    sessionId: string,
    workspaceCwd?: string,
    sessionContext?: DaemonProductSessionContext,
    restoredSession?: DaemonSessionClient,
  ) => void;
  onCurrentSessionRemoved?: (
    session: SessionIdentity,
  ) => Promise<boolean | void> | boolean | void;
  onOpenDaemonStatus?: () => void;
  includeOtherWorkspaces: boolean;
  workspaceCwd?: string;
  onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
  hostLiveStateWorkspaceCwds?: readonly string[];
  sideSessionHost?: EventInboxSideSessionHost;
  initialFocusRef?: Ref<HTMLHeadingElement>;
}

export function EventInboxPanel({
  onClose,
  onOpenSession,
  onCurrentSessionRemoved,
  onOpenDaemonStatus,
  includeOtherWorkspaces,
  workspaceCwd,
  onLiveStateWorkspaceCwdsChange,
  hostLiveStateWorkspaceCwds,
  sideSessionHost,
  initialFocusRef,
}: EventInboxPanelProps) {
  const { t, language } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const connection = useConnection();
  const workspace = useWorkspace();
  const watches = useAutofixPrOptional();
  const scope = resolveInboxDecisionScope(
    connection.capabilities?.workspaces ?? workspace.capabilities?.workspaces,
  );
  const agent = useInboxAgent(workspace.client, scope);
  const decisions = useInboxDecisionSnapshot(workspace.client, scope);
  const refreshDecisions = decisions.refresh;
  const revalidateDecisions = decisions.revalidate;
  const [agentOpen, setAgentOpen] = useState<Bucket | false>();
  const [autoOpened, setAutoOpened] = useState(false);
  const showingAgent = Boolean(agent && agentOpen);
  const hasAgent = Boolean(agent);
  useEffect(() => {
    setAgentOpen(undefined);
    setAutoOpened(false);
  }, [workspace.client, scope]);
  useEffect(() => {
    if (!hasAgent || !decisions.available || agentOpen !== undefined) return;
    setAutoOpened(true);
    setAgentOpen('decisions');
  }, [hasAgent, decisions.available, agentOpen]);
  useEffect(() => {
    if (!autoOpened || agentOpen !== 'decisions' || decisions.reason !== 'off')
      return;
    setAutoOpened(false);
    setAgentOpen(false);
  }, [agentOpen, autoOpened, decisions.reason]);
  const sessionCatalogController = useSessionCatalogController(
    workspace.client,
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.getBoundingClientRect().width;
      if (width > 0) setContainerWidth(width);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const nextWidth = entries[0]?.contentRect.width ?? 0;
      if (nextWidth > 0) setContainerWidth(nextWidth);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isNarrow = containerWidth < INBOX_WIDE_BREAKPOINT_PX;
  const [splitRatio, setSplitRatio] = useState<number>(() =>
    readInboxSplitRatio(),
  );
  const [draggingSplit, setDraggingSplit] = useState(false);

  const registeredWorkspaces =
    connection.capabilities?.workspaces ?? workspace.capabilities?.workspaces;
  const workspaceCatalogAdvertised =
    connection.capabilities?.workspaces !== undefined ||
    workspace.capabilities?.workspaces !== undefined;
  const primaryCwd =
    registeredWorkspaces?.find((entry) => entry.primary)?.cwd ??
    workspace.capabilities?.workspaceCwd ??
    connection.capabilities?.workspaceCwd ??
    connection.workspaceCwd;
  const organizationEnabled =
    connection.capabilities?.features?.includes(SESSION_ORGANIZATION_FEATURE) ??
    false;
  const [standaloneReady, setStandaloneReady] = useState(false);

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

  const trustedWorkspaceCwds = useMemo(() => {
    const set = new Set<string>();
    if (!visibleWorkspaces) {
      if (workspaceCwd) set.add(workspaceCwd);
      if (primaryCwd) set.add(primaryCwd);
      return set;
    }
    for (const entry of visibleWorkspaces) {
      if (entry.trusted) set.add(entry.cwd);
    }
    return set;
  }, [primaryCwd, visibleWorkspaces, workspaceCwd]);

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
  }, [primaryCwd, visibleWorkspaces, workspaceCwd]);

  useLayoutEffect(() => {
    onLiveStateWorkspaceCwdsChange?.(pollableLiveStateWorkspaceCwds);
  }, [onLiveStateWorkspaceCwdsChange, pollableLiveStateWorkspaceCwds]);
  useLayoutEffect(
    () => () => onLiveStateWorkspaceCwdsChange?.([]),
    [onLiveStateWorkspaceCwdsChange],
  );

  const liveStateCoverage = useWorkspaceLiveStateCoverage(workspace.client);
  const hostLiveStateWorkspaceCwdSet = useMemo(
    () => new Set(hostLiveStateWorkspaceCwds ?? []),
    [hostLiveStateWorkspaceCwds],
  );
  const isWorkspaceCoveredByLiveState = useCallback(
    (cwd: string | undefined): boolean => {
      if (!cwd) return false;
      if (hostLiveStateWorkspaceCwdSet.has(cwd)) return true;
      return liveStateCoverage.isEnabled(cwd);
    },
    [hostLiveStateWorkspaceCwdSet, liveStateCoverage],
  );

  const scopedWorkspaceCwd = workspaceCwd || primaryCwd;
  const scopedCoveredByLiveState =
    isWorkspaceCoveredByLiveState(scopedWorkspaceCwd);

  const {
    sessions,
    loading,
    reload,
    error: catalogError,
    stale,
  } = useScopedSessions(workspaceCwd, {
    autoLoad: true,
    pollIntervalMs: scopedCoveredByLiveState ? undefined : LIST_POLL_MS,
    pageSize: SESSION_LIST_PAGE_SIZE,
    archiveState: 'active',
    ...(organizationEnabled
      ? { view: 'organized' as const, group: 'all' }
      : {}),
  });

  const shouldPollOtherWorkspace = useCallback(
    (cwd: string) => !isWorkspaceCoveredByLiveState(cwd),
    [isWorkspaceCoveredByLiveState],
  );
  const {
    sessions: otherSessions,
    reload: reloadOther,
    notReadyCwds,
  } = useOtherWorkspaceSessions(
    includeOtherWorkspaces && !workspaceCwd,
    LIST_POLL_MS,
    shouldPollOtherWorkspace,
  );

  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const standaloneSupported =
    !workspaceCwd &&
    connection.capabilities?.features?.includes(
      STANDALONE_SESSIONS_CAPABILITY,
    ) === true;
  const [standaloneSessions, setStandaloneSessions] = useState<
    DaemonStandaloneSessionSummary[]
  >([]);
  const standaloneGenRef = useRef(0);
  const standaloneWalkGenRef = useRef<number | null>(null);

  const reloadStandalone = useCallback(async () => {
    if (!standaloneSupported) {
      setStandaloneSessions((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    if (
      !available ||
      (availability && availability.getSnapshot() !== 'available')
    ) {
      return;
    }
    const generation = standaloneGenRef.current;
    if (standaloneWalkGenRef.current === generation) return;
    standaloneWalkGenRef.current = generation;
    const collected: DaemonStandaloneSessionSummary[] = [];
    let cursor: string | undefined;
    try {
      do {
        const page = await workspace.client.listStandaloneSessionsPage({
          archiveState: 'active',
          pageSize: STANDALONE_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        });
        if (standaloneGenRef.current !== generation) return;
        collected.push(...page.sessions);
        cursor = page.nextCursor;
      } while (cursor);
      if (standaloneGenRef.current === generation) {
        setStandaloneReady(true);
        setStandaloneSessions((prev) =>
          collected.length === 0 && prev.length === 0 ? prev : collected,
        );
      }
    } catch {
      if (standaloneGenRef.current === generation) setStandaloneReady(false);
    } finally {
      if (standaloneWalkGenRef.current === generation) {
        standaloneWalkGenRef.current = null;
      }
    }
  }, [available, availability, standaloneSupported, workspace.client]);

  useEffect(() => {
    setStandaloneReady(false);
    standaloneGenRef.current += 1;
    standaloneWalkGenRef.current = null;
    if (!standaloneSupported) {
      setStandaloneSessions([]);
      return;
    }
    void reloadStandalone();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void reloadStandalone();
    }, STANDALONE_POLL_MS);
    return () => {
      standaloneGenRef.current += 1;
      window.clearInterval(timer);
    };
  }, [reloadStandalone, standaloneSupported]);

  const {
    report: statusReport,
    loading: statusLoading,
    reload: reloadStatus,
  } = useStatusReport({
    autoLoad: true,
    detail: 'summary',
    incrementalMetrics: true,
  });
  const statusLoadingRef = useRef(statusLoading);
  statusLoadingRef.current = statusLoading;

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden' || statusLoadingRef.current) {
        return;
      }
      void reloadStatus();
    }, STATUS_SUMMARY_POLL_MS);
    return () => window.clearInterval(timer);
  }, [reloadStatus]);

  const sessionsByIdentity = useMemo(() => {
    const byIdentity = new Map<string, DaemonSessionSummary>();
    for (const session of sessions) {
      const cwd = session.workspaceCwd || scopedWorkspaceCwd || '';
      byIdentity.set(
        getSessionIdentity({ sessionId: session.sessionId, workspaceCwd: cwd }),
        {
          ...session,
          workspaceCwd: cwd,
        },
      );
    }
    for (const session of otherSessions) {
      const key = getSessionIdentity(session);
      if (!byIdentity.has(key)) byIdentity.set(key, session);
    }
    for (const standalone of standaloneSessions) {
      const summary: DaemonSessionSummary = {
        ...standalone,
        workspaceCwd: '',
        sourceType: 'standalone',
      };
      byIdentity.set(getSessionIdentity(summary), summary);
    }
    return byIdentity;
  }, [otherSessions, scopedWorkspaceCwd, sessions, standaloneSessions]);

  const cards = useMemo(
    () =>
      deriveSessionCards(
        [...sessionsByIdentity.values()],
        connection.sessionId,
        [],
        connection.workspaceCwd || scopedWorkspaceCwd,
        connection.sessionContext?.kind,
      ),
    [
      sessionsByIdentity,
      connection.sessionContext?.kind,
      connection.sessionId,
      connection.workspaceCwd,
      scopedWorkspaceCwd,
    ],
  );

  const relations = useMemo(
    () => indexInboxRelations(cards, trustedWorkspaceCwds),
    [cards, trustedWorkspaceCwds],
  );
  const duplicateLiveSessionIds = useMemo(() => {
    const liveCounts = new Map<string, number>();
    for (const card of cards) {
      if (!card.isLive) continue;
      liveCounts.set(card.sessionId, (liveCounts.get(card.sessionId) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [id, count] of liveCounts) {
      if (count > 1) duplicates.add(id);
    }
    return duplicates;
  }, [cards]);

  const local = useInboxLocalActions();
  const {
    ackMap,
    snoozeMap,
    engineState,
    setEngineState,
    mark,
    rollbackAck,
    snooze,
    unsnooze,
    rollbackSnooze,
    rollbackUnsnooze,
    pruneExpiredSnoozes,
  } = local;
  const [binding, setBinding] = useState('all');
  const mountedRef = useRef(true);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const daemonIssues = useMemo(
    () => statusReport?.issues ?? [],
    [statusReport?.issues],
  );

  const statusReportLoaded = statusReport !== undefined;

  useEffect(() => {
    setEngineState((prev) =>
      reconcileEventInbox(prev, {
        cards,
        daemonIssues,
        ackMap,
        snoozeMap,
        now: Date.now(),
        cardsLoaded: !loading,
        issuesLoaded: statusReportLoaded,
      }),
    );
  }, [
    ackMap,
    snoozeMap,
    cards,
    daemonIssues,
    loading,
    statusReportLoaded,
    setEngineState,
  ]);

  const [activeTab, setActiveTab] = useState<EventInboxTab>('inbox');
  const [snoozeClockNow, setSnoozeClockNow] = useState(() => Date.now());
  const nextSnoozeWakeAt = useMemo(
    () => getNextSnoozeWakeAt(snoozeMap, snoozeClockNow),
    [snoozeMap, snoozeClockNow],
  );

  useEffect(() => {
    if (nextSnoozeWakeAt === null) return;
    const wakeCheck = () => {
      const now = Date.now();
      pruneExpiredSnoozes(now);
      setSnoozeClockNow(now);
    };
    const remaining = nextSnoozeWakeAt - Date.now();
    const delay =
      remaining <= 0
        ? 0
        : Math.min(Math.max(remaining, 10), MAX_SNOOZE_TIMER_DELAY_MS);
    const timer = window.setTimeout(wakeCheck, delay);
    const onVisibility = () => {
      if (
        document.visibilityState === 'visible' &&
        Date.now() >= nextSnoozeWakeAt
      ) {
        wakeCheck();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [nextSnoozeWakeAt, snoozeClockNow, pruneExpiredSnoozes]);

  const [filter, setFilter] = useState<EventInboxFilter>('all');
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(
    ALL_WORKSPACES_FILTER,
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedEventId, setSelectedEventId] = useState<string | undefined>(
    undefined,
  );
  const selectedEventIdRef = useRef<string | undefined>(selectedEventId);
  selectedEventIdRef.current = selectedEventId;
  // Keep a snapshot of the selected event so auto-resolution never yanks an
  // active ChatPane away while the user is reading or typing in it.
  const [selectedSnapshot, setSelectedSnapshot] = useState<
    EventInboxItem | undefined
  >(undefined);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sideLiveSession, setSideLiveSession] =
    useState<SidePaneLiveSessionReport | null>(null);
  const [undoToast, setUndoToast] = useState<InboxUndoToastEntry | null>(null);
  const undoSeqRef = useRef(0);
  const dismissUndoToast = useCallback((id?: number) => {
    setUndoToast((current) =>
      current && (id === undefined || current.id === id) ? null : current,
    );
  }, []);
  const showUndoToast = useCallback((message: string, onUndo: () => void) => {
    const id = ++undoSeqRef.current;
    setUndoToast({ id, message, onUndo });
  }, []);

  // Suspend the outer main-chat SSE only while the side pane is actively
  // connected to the exact same session and product context.
  const shouldSuspendOuterSse = Boolean(
    sideLiveSession &&
      connection.status === 'connected' &&
      connection.sessionId === sideLiveSession.sessionId &&
      (sideLiveSession.isStandalone
        ? connection.sessionContext?.kind === 'standalone'
        : connection.sessionContext?.kind !== 'standalone' &&
          (!sideLiveSession.workspaceCwd ||
            !connection.workspaceCwd ||
            connection.workspaceCwd === sideLiveSession.workspaceCwd)),
  );
  useSuspendDaemonSessionEventStream(shouldSuspendOuterSse);

  const tabCounts = useMemo(
    () => countEventInboxTabs(engineState),
    [engineState],
  );
  const tabItems = useMemo(
    () => selectTabItems(engineState, activeTab),
    [activeTab, engineState],
  );

  useEffect(() => {
    if (activeTab !== 'snoozed' || tabCounts.snoozed === 0) return;
    setSnoozeClockNow(Date.now());
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      pruneExpiredSnoozes(now);
      setSnoozeClockNow(now);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [activeTab, tabCounts.snoozed, pruneExpiredSnoozes]);

  const workspaceOptions = useMemo(() => {
    const cwds = new Set<string>();
    let hasStandalone = false;
    for (const card of cards) {
      if (card.sourceType === 'standalone') {
        hasStandalone = true;
      } else if (card.workspaceCwd) {
        cwds.add(card.workspaceCwd);
      }
    }
    return {
      cwds: [...cwds],
      hasStandalone,
    };
  }, [cards]);

  useEffect(() => {
    if (loading || workspaceFilter === ALL_WORKSPACES_FILTER) return;
    if (workspaceFilter === STANDALONE_WORKSPACE_FILTER) {
      if (!workspaceOptions.hasStandalone) {
        setWorkspaceFilter(ALL_WORKSPACES_FILTER);
      }
      return;
    }
    if (!workspaceOptions.cwds.includes(workspaceFilter)) {
      setWorkspaceFilter(ALL_WORKSPACES_FILTER);
    }
  }, [loading, workspaceFilter, workspaceOptions]);

  const workspaceLabelOf = useCallback(
    (cwd: string) => workspaceLabelForCwd(cwd, registeredWorkspaces),
    [registeredWorkspaces],
  );

  const scopedTabItems = useMemo(
    () =>
      tabItems.filter(
        (item) =>
          matchesWorkspaceScope(item, workspaceFilter) &&
          matchesSearchQuery(item, searchQuery, workspaceLabelOf) &&
          matchesInboxBinding(item, binding),
      ),
    [binding, searchQuery, tabItems, workspaceFilter, workspaceLabelOf],
  );

  const filterCounts = useMemo(
    () => countEventInboxFilters(scopedTabItems),
    [scopedTabItems],
  );

  const visibleItems = useMemo(
    () =>
      scopedTabItems.filter((item) => matchesEventInboxFilter(item, filter)),
    [filter, scopedTabItems],
  );

  const activeById = useMemo(
    () => new Map(engineState.activeItems.map((item) => [item.id, item])),
    [engineState.activeItems],
  );

  const snoozedById = useMemo(
    () =>
      new Map(engineState.snoozedItems.map((entry) => [entry.item.id, entry])),
    [engineState.snoozedItems],
  );

  const resolvedById = useMemo(() => {
    const map = new Map<string, EventInboxItem>();
    for (const entry of engineState.resolvedItems) {
      if (!map.has(entry.item.id)) map.set(entry.item.id, entry.item);
    }
    return map;
  }, [engineState.resolvedItems]);

  const selectedItem = useMemo(() => {
    if (!selectedEventId) return undefined;
    return (
      activeById.get(selectedEventId) ??
      snoozedById.get(selectedEventId)?.item ??
      resolvedById.get(selectedEventId) ??
      (selectedSnapshot?.id === selectedEventId ? selectedSnapshot : undefined)
    );
  }, [
    activeById,
    resolvedById,
    selectedEventId,
    selectedSnapshot,
    snoozedById,
  ]);

  const selectedSnoozedEntry = selectedEventId
    ? snoozedById.get(selectedEventId)
    : undefined;

  const selectedIsResolved = Boolean(
    selectedEventId &&
      !activeById.has(selectedEventId) &&
      !selectedSnoozedEntry,
  );

  useEffect(() => {
    if (selectedItem) {
      setSelectedSnapshot(selectedItem);
    }
  }, [selectedItem]);

  const selectedCard = selectedItem?.card;
  const prOwner =
    selectedCard &&
    !selectedIsResolved &&
    available &&
    !duplicateLiveSessionIds.has(selectedCard.sessionId) &&
    trustedWorkspaceCwds.has(selectedCard.workspaceCwd) &&
    (selectedCard.workspaceCwd === scopedWorkspaceCwd
      ? !catalogError && !stale
      : !notReadyCwds.includes(selectedCard.workspaceCwd))
      ? sessionsByIdentity.get(getSessionIdentity(selectedCard))
      : undefined;
  const prProps = {
    prOwner,
    onPrChange: sessionCatalogController.refreshWorkspace,
  };

  const navigation = useMemo(
    () => resolveInboxNavigation(visibleItems, selectedEventId),
    [selectedEventId, visibleItems],
  );

  const selectEventById = useCallback(
    (eventId: string | undefined) => {
      setActionError(null);
      setSelectedEventId(eventId);
      if (!eventId) {
        setSelectedSnapshot(undefined);
        return;
      }
      const found =
        activeById.get(eventId) ??
        snoozedById.get(eventId)?.item ??
        resolvedById.get(eventId) ??
        visibleItems.find((entry) => entry.id === eventId);
      if (found) setSelectedSnapshot(found);
    },
    [activeById, resolvedById, snoozedById, visibleItems],
  );

  const resolveNextSelection = useCallback(
    (removedIds: ReadonlySet<string>, advanceSelected: boolean) => {
      if (
        !advanceSelected ||
        !selectedEventId ||
        !removedIds.has(selectedEventId)
      ) {
        return { advanced: false, nextSelectionId: selectedEventId };
      }
      const remaining = visibleItems.filter((item) => !removedIds.has(item.id));
      const currentIndex = visibleItems.findIndex(
        (item) => item.id === selectedEventId,
      );
      const candidate =
        remaining[Math.min(Math.max(0, currentIndex), remaining.length - 1)];
      return { advanced: true, nextSelectionId: candidate?.id };
    },
    [selectedEventId, visibleItems],
  );

  const acknowledgeItems = useCallback(
    (
      itemsToAck: readonly EventInboxItem[],
      advanceSelected: boolean,
      bulk = false,
    ) => {
      const previousSelectedId = selectedEventId;
      const { ackPatch, clearedSnoozes } = mark(itemsToAck, bulk);
      const ackedIds = Object.keys(ackPatch);
      if (ackedIds.length === 0) return;

      const { advanced, nextSelectionId } = resolveNextSelection(
        new Set(ackedIds),
        advanceSelected,
      );
      if (advanced) {
        selectEventById(nextSelectionId);
      }
      const afterSelectedId = advanced ? nextSelectionId : previousSelectedId;
      const message =
        ackedIds.length === 1
          ? t('eventInbox.undoToast.ackedSingle')
          : t('eventInbox.undoToast.ackedBatch', { count: ackedIds.length });
      showUndoToast(message, () => {
        const restored = rollbackAck(ackPatch, clearedSnoozes);
        if (
          previousSelectedId &&
          restored.includes(previousSelectedId) &&
          selectedEventIdRef.current === afterSelectedId
        ) {
          selectEventById(previousSelectedId);
        }
      });
    },
    [
      mark,
      resolveNextSelection,
      rollbackAck,
      selectEventById,
      selectedEventId,
      showUndoToast,
      t,
    ],
  );

  const handleAckSingle = useCallback(
    (item: EventInboxItem) => {
      acknowledgeItems([item], false);
    },
    [acknowledgeItems],
  );

  const handleDoneAndNext = useCallback(
    (item: EventInboxItem) => {
      acknowledgeItems([item], true);
    },
    [acknowledgeItems],
  );

  const handleSnoozeSingle = useCallback(
    (item: EventInboxItem, untilMs: number, advanceSelected: boolean) => {
      const now = Date.now();
      const previousSelectedId = selectedEventId;
      const { snoozePatch, previousSnoozes } = snooze([item], untilMs, now);
      const snoozedIds = Object.keys(snoozePatch);
      if (snoozedIds.length === 0) return;
      setSnoozeClockNow(now);

      const { advanced, nextSelectionId } = resolveNextSelection(
        new Set(snoozedIds),
        advanceSelected,
      );
      if (advanced) {
        selectEventById(nextSelectionId);
      }
      const afterSelectedId = advanced ? nextSelectionId : previousSelectedId;
      showUndoToast(
        t('eventInbox.undoToast.snoozed', {
          time: formatSnoozeTargetTime(untilMs, now, language),
        }),
        () => {
          const restored = rollbackSnooze(
            snoozePatch,
            previousSnoozes,
            Date.now(),
          );
          if (
            previousSelectedId &&
            restored.includes(previousSelectedId) &&
            selectedEventIdRef.current === afterSelectedId
          ) {
            selectEventById(previousSelectedId);
          }
        },
      );
    },
    [
      language,
      resolveNextSelection,
      rollbackSnooze,
      selectEventById,
      selectedEventId,
      showUndoToast,
      snooze,
      t,
    ],
  );

  const handleUnsnoozeSingle = useCallback(
    (item: EventInboxItem, advanceSelected: boolean) => {
      const now = Date.now();
      const previousSelectedId = selectedEventId;
      const removed = unsnooze([item.id], now);
      const unsnoozedIds = Object.keys(removed);
      if (unsnoozedIds.length === 0) return;

      const { advanced, nextSelectionId } = resolveNextSelection(
        new Set(unsnoozedIds),
        advanceSelected,
      );
      if (advanced) {
        selectEventById(nextSelectionId);
      }
      const afterSelectedId = advanced ? nextSelectionId : previousSelectedId;
      showUndoToast(t('eventInbox.undoToast.unsnoozed'), () => {
        const restored = rollbackUnsnooze(removed, Date.now());
        if (
          previousSelectedId &&
          restored.includes(previousSelectedId) &&
          selectedEventIdRef.current === afterSelectedId
        ) {
          selectEventById(previousSelectedId);
        }
      });
    },
    [
      resolveNextSelection,
      rollbackUnsnooze,
      selectEventById,
      selectedEventId,
      showUndoToast,
      t,
      unsnooze,
    ],
  );

  // Non-PR alerts stay visible but must not bypass a binding filter in bulk actions.
  const batchItems = useMemo(() => {
    if (activeTab === 'resolved' || activeTab === 'snoozed') return [];
    return binding === 'all'
      ? visibleItems
      : visibleItems.filter((item) => matchesEventInboxFilter(item, 'pr'));
  }, [activeTab, binding, visibleItems]);
  const ackableVisible = batchItems.filter((item) => item.ackable);
  const handleAckVisible = () => acknowledgeItems(ackableVisible, true, true);

  const refreshScope = (cwd: string) => {
    if (cwd) sessionCatalogController.refreshWorkspace(cwd);
    else void reloadStandalone();
  };
  const closeTarget = (keys: Set<string>) => {
    if (!selectedItem || !keys.has(selectedItem.entityKey)) return;
    selectEventById(
      resolveNextEventExcludingEntity(
        visibleItems.filter(
          (item) =>
            item.entityKey === selectedItem.entityKey ||
            !keys.has(item.entityKey),
        ),
        selectedEventId,
        selectedItem.entityKey,
      ),
    );
  };

  const batch = useInboxBatch({
    cards,
    sessions: sessionsByIdentity,
    primary: primaryCwd,
    visible: batchItems,
    duplicate: duplicateLiveSessionIds,
    onOpenSession,
    onCurrentSessionRemoved,
    setError: setActionError,
    acknowledge: (items) => acknowledgeItems(items, false, true),
    ready: (card) =>
      available &&
      (card.sourceType === 'standalone'
        ? standaloneSupported && standaloneReady
        : trustedWorkspaceCwds.has(card.workspaceCwd) &&
          (card.workspaceCwd === scopedWorkspaceCwd
            ? !catalogError && !stale
            : !notReadyCwds.includes(card.workspaceCwd))),
    refresh: refreshScope,
    closeTarget,
  });
  const { busy: actionBusy, request: handleSessionMutation } = batch;
  const mergedCleanupArchive = useMergedCleanupBatchArchive({
    busy: actionBusy,
    cards,
    primaryCwd,
    canArchiveCard: (card) => Boolean(batch.caps(card)?.archive),
    onSingleArchive: (item) => handleSessionMutation(item, 'archive'),
    onCurrentSessionRemoved,
    setError: setActionError,
    refresh: refreshScope,
    closeTarget,
  });

  const handleTerminalArchived = useCallback(
    (archivedSessionId: string) => {
      if (selectedItem?.card?.sessionId === archivedSessionId) {
        selectEventById(
          resolveNextEventExcludingEntity(
            visibleItems,
            selectedEventId,
            getSessionIdentity(selectedItem.card),
          ),
        );
      }
      void reload();
      void reloadOther();
      void reloadStandalone();
    },
    [
      reload,
      reloadOther,
      reloadStandalone,
      selectEventById,
      selectedEventId,
      selectedItem?.card,
      visibleItems,
    ],
  );

  const [recoveryRevision, setRecoveryRevision] = useState(0);
  const handleRefreshAll = useCallback(() => {
    setRecoveryRevision((value) => value + 1);
    refreshDecisions();
    void reload();
    void reloadOther();
    void reloadStandalone();
    void reloadStatus();
  }, [refreshDecisions, reload, reloadOther, reloadStandalone, reloadStatus]);

  // Global keyboard navigation inside the Event Inbox workbench.
  // Capture phase lets the panel claim Escape before App's bubble-phase
  // full-view panel Escape listener tears down the entire workbench.
  useEffect(() => {
    if (showingAgent) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.composedPath()[0] ?? event.target;
      if (
        event.isComposing ||
        isEditableOrModalFocus(target) ||
        hasOpenOverlayOverPanel(portalRoot)
      ) {
        return;
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey) {
        if (event.key === 'ArrowUp' && navigation.previousId) {
          event.preventDefault();
          selectEventById(navigation.previousId);
          return;
        }
        if (event.key === 'ArrowDown' && navigation.nextId) {
          event.preventDefault();
          selectEventById(navigation.nextId);
          return;
        }
        if (
          event.code === 'KeyE' &&
          selectedItem &&
          selectedItem.ackable &&
          !selectedIsResolved
        ) {
          event.preventDefault();
          handleDoneAndNext(selectedItem);
          return;
        }
      }
      if (event.key === 'Escape' && selectedEventId) {
        event.preventDefault();
        event.stopPropagation();
        selectEventById(undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    showingAgent,
    handleDoneAndNext,
    navigation.nextId,
    navigation.previousId,
    portalRoot,
    selectEventById,
    selectedEventId,
    selectedIsResolved,
    selectedItem,
  ]);

  const handleSplitterPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const root = rootRef.current;
      if (!root) return;
      event.preventDefault();
      dragCleanupRef.current?.();
      setDraggingSplit(true);
      const rect = root.getBoundingClientRect();
      const isRtl =
        typeof window !== 'undefined' &&
        window.getComputedStyle(root).direction === 'rtl';
      const computeRatio = (clientX: number) =>
        clampInboxSplitRatio(
          isRtl
            ? (rect.right - clientX) / rect.width
            : (clientX - rect.left) / rect.width,
        );
      const onMove = (moveEvent: PointerEvent) => {
        if (rect.width <= 0) return;
        setSplitRatio(computeRatio(moveEvent.clientX));
      };
      const cleanupListeners = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        dragCleanupRef.current = null;
      };
      const onUp = (upEvent: PointerEvent) => {
        cleanupListeners();
        if (mountedRef.current) {
          setDraggingSplit(false);
          if (rect.width > 0) {
            const finalRatio = computeRatio(upEvent.clientX);
            setSplitRatio(finalRatio);
            writeInboxSplitRatio(finalRatio);
          }
        }
      };
      dragCleanupRef.current = cleanupListeners;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [],
  );

  const handleSplitterKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const root = rootRef.current;
      const isRtl =
        root !== null &&
        typeof window !== 'undefined' &&
        window.getComputedStyle(root).direction === 'rtl';
      let next: number | undefined;
      if (event.key === 'ArrowLeft') {
        next = clampInboxSplitRatio(splitRatio + (isRtl ? 0.03 : -0.03));
      } else if (event.key === 'ArrowRight') {
        next = clampInboxSplitRatio(splitRatio + (isRtl ? -0.03 : 0.03));
      } else if (event.key === 'Home') {
        next = DEFAULT_INBOX_SPLIT_RATIO;
      }
      if (next === undefined) return;
      event.preventDefault();
      setSplitRatio(next);
      writeInboxSplitRatio(next);
    },
    [splitRatio],
  );

  const ackableVisibleCount = ackableVisible.length;

  const resolvedReasonById = useMemo(() => {
    const map = new Map<string, 'auto_resolved' | 'acked'>();
    for (const entry of engineState.resolvedItems) {
      if (!map.has(entry.item.id)) map.set(entry.item.id, entry.reason);
    }
    return map;
  }, [engineState.resolvedItems]);

  const p0Count = useMemo(
    () =>
      engineState.activeItems.filter(
        (item) => item.inInbox && item.severity === 'p0',
      ).length,
    [engineState.activeItems],
  );

  const filtered =
    filter !== 'all' ||
    binding !== 'all' ||
    workspaceFilter !== ALL_WORKSPACES_FILTER ||
    !!searchQuery.trim();
  function clearFilters() {
    setFilter('all');
    setBinding('all');
    setWorkspaceFilter(ALL_WORKSPACES_FILTER);
    setSearchQuery('');
  }
  const prWatchSummary = useMemo(
    () => (watches ? summarizeAutofixPrWatches(watches.watchIndex) : null),
    [watches],
  );
  const manualAttentionSessions = useMemo(
    () => [...sessionsByIdentity.values()],
    [sessionsByIdentity],
  );
  const manualAttention = useEventInboxAttention({
    client: workspace.client,
    enabled: showingAgent,
    workspaceCwds: pollableLiveStateWorkspaceCwds,
    sessions: manualAttentionSessions,
    daemonIssues,
    prWatchNeedsHumanCount: prWatchSummary?.needsHumanCount ?? 0,
  });
  const alerts = useMemo(
    () =>
      showingAgent
        ? engineState.activeItems.filter((item) =>
            manualAttention.eventIds.has(item.id),
          )
        : [],
    [engineState.activeItems, manualAttention.eventIds, showingAgent],
  );
  const prAlerts = useMemo(
    () =>
      showingAgent && watches
        ? [...watches.watchIndex.values()].filter(
            (entry) => entry.needsHumanCount > 0,
          )
        : [],
    [showingAgent, watches],
  );
  const showSideOverlay = isNarrow && selectedItem !== undefined;
  const narrowOverlayRef = useRef<HTMLDivElement>(null);
  const restoreOverlayFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (showSideOverlay) {
      restoreOverlayFocus.current ??=
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      narrowOverlayRef.current?.focus();
      return;
    }
    restoreOverlayFocus.current?.focus?.();
    restoreOverlayFocus.current = null;
  }, [showSideOverlay]);

  return (
    <div
      ref={rootRef}
      className={`${styles.root} ${showingAgent ? styles.agentOpen : ''}`}
      data-web-shell-event-inbox="true"
      data-layout={isNarrow ? 'narrow' : 'wide'}
      data-testid="event-inbox-workbench"
    >
      {agent && agentOpen && (
        <div
          className="contents"
          onPointerDownCapture={() => {
            if (autoOpened) setAutoOpened(false);
          }}
          onKeyDownCapture={() => {
            if (autoOpened) setAutoOpened(false);
          }}
        >
          <InboxAgent
            client={workspace.client}
            initial={agent}
            workspaces={registeredWorkspaces}
            narrow={isNarrow}
            decisions={decisions}
            start={agentOpen}
            onExitInbox={onClose}
            attention={
              alerts.length || prAlerts.length ? (
                <details className="max-h-48 overflow-y-auto rounded-md border p-2">
                  <summary>
                    {t('eventInbox.home.attention')} ·{' '}
                    {alerts.length +
                      prAlerts.reduce(
                        (total, entry) => total + entry.needsHumanCount,
                        0,
                      )}
                  </summary>
                  {alerts.map((item) => (
                    <button
                      type="button"
                      className="block w-full min-w-0 p-2 text-start [overflow-wrap:anywhere] hover:bg-muted"
                      key={item.id}
                      onClick={() => {
                        setAutoOpened(false);
                        setAgentOpen(false);
                        selectEventById(item.id);
                      }}
                    >
                      {formatEventHeadline(item, t)} ·{' '}
                      {item.card?.label ?? item.daemonIssue?.message}
                    </button>
                  ))}
                  {prAlerts.map((entry) => (
                    <button
                      type="button"
                      className="block w-full min-w-0 p-2 text-start [overflow-wrap:anywhere] hover:bg-muted"
                      key={entry.watch.url}
                      onClick={() => {
                        if (watches?.openPrLinks)
                          watches.openPrLinks(entry.watch.url);
                        else void watches?.openWatch(entry);
                      }}
                    >
                      {t('eventInbox.home.watches')} · {entry.needsHumanCount} ·{' '}
                      {entry.watch.url}
                    </button>
                  ))}
                </details>
              ) : null
            }
            onEvents={() => {
              setAutoOpened(false);
              setAgentOpen(false);
              selectEventById(undefined);
              setActiveTab('all');
            }}
            onClose={() => {
              setAutoOpened(false);
              setAgentOpen(false);
            }}
          />
        </div>
      )}
      <div
        className={`${styles.leftColumn} ${isNarrow ? styles.leftColumnFull : ''}`}
        style={isNarrow ? undefined : { flexBasis: `${splitRatio * 100}%` }}
        aria-hidden={showSideOverlay || showingAgent || undefined}
        inert={showSideOverlay || showingAgent || undefined}
        onPointerDownCapture={() => {
          if (agentOpen === undefined) setAgentOpen(false);
        }}
        onKeyDownCapture={() => {
          if (agentOpen === undefined) setAgentOpen(false);
        }}
        data-testid="event-inbox-list-pane"
      >
        <header className={styles.inboxHeader}>
          <div className={styles.inboxHeaderLeft}>
            {onClose ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={onClose}
                aria-label={t('common.back')}
                title={t('common.back')}
                data-testid={showingAgent ? undefined : 'event-inbox-back'}
              >
                <ArrowLeftIcon size={16} aria-hidden="true" />
              </Button>
            ) : null}
            <InboxIcon size={16} aria-hidden="true" />
            <h2
              ref={initialFocusRef}
              tabIndex={-1}
              className={styles.inboxHeading}
            >
              {t('eventInbox.title')}
            </h2>
            {tabCounts.inbox > 0 ? (
              <Badge variant={p0Count > 0 ? 'destructive' : 'secondary'}>
                {tabCounts.inbox}
              </Badge>
            ) : null}
          </div>

          <div className={styles.inboxHeaderActions}>
            {agent && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('eventInbox.agent.title')}
                title={t('eventInbox.agent.title')}
                onClick={() => {
                  setAutoOpened(false);
                  void agent.refresh();
                  revalidateDecisions();
                  setAgentOpen('decisions');
                }}
              >
                <BotIcon size={16} aria-hidden="true" />
              </Button>
            )}
            {((activeTab !== 'resolved' && activeTab !== 'snoozed') ||
              batch.selecting) &&
              batch.menu}
            {!batch.selecting && ackableVisibleCount > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleAckVisible}
                title={t('eventInbox.ackVisible')}
                data-testid="event-inbox-ack-visible"
              >
                <CheckCheckIcon size={14} aria-hidden="true" />
                <span>
                  {t('eventInbox.ackVisibleCount', {
                    count: ackableVisibleCount,
                  })}
                </span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={handleRefreshAll}
              aria-label={t('eventInbox.refresh')}
              title={t('eventInbox.refresh')}
              data-testid="event-inbox-refresh"
            >
              <RefreshCwIcon size={14} aria-hidden="true" />
            </Button>
          </div>
        </header>

        <div className={styles.controls}>
          {agent && decisions.available && !showingAgent && (
            <InboxViews
              active="events"
              onEvents={() => setActiveTab('all')}
              onSelect={(key) => {
                setAutoOpened(false);
                revalidateDecisions();
                setAgentOpen(key);
              }}
            />
          )}
          <div className={styles.tabRow} role="tablist">
            {(tabCounts.snoozed > 0 || activeTab === 'snoozed'
              ? (['inbox', 'all', 'snoozed', 'resolved'] as const)
              : (['inbox', 'all', 'resolved'] as const)
            ).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                className={`${styles.tabButton} ${activeTab === tab ? styles.tabButtonActive : ''}`}
                onClick={() => {
                  setActiveTab(tab);
                  if (tab === 'snoozed') {
                    setSnoozeClockNow(Date.now());
                  }
                }}
                data-testid={`event-inbox-tab-${tab}`}
              >
                {tab === 'snoozed' ? (
                  <AlarmClockIcon size={12} aria-hidden="true" />
                ) : null}
                <span>{t(`eventInbox.tab.${tab}`)}</span>
                <span className={styles.tabCount}>{tabCounts[tab]}</span>
              </button>
            ))}
          </div>

          <details className={styles.filters} open={!decisions.available}>
            <summary>
              {t('eventInbox.home.filters')}
              {filtered && ` · ${visibleItems.length}/${tabItems.length}`}
            </summary>
            <div className={styles.searchRow}>
              <div className={styles.searchBox}>
                <SearchIcon
                  size={13}
                  className={styles.searchIcon}
                  aria-hidden="true"
                />
                <Input
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={t('eventInbox.searchPlaceholder')}
                  className={styles.searchInput}
                  data-testid="event-inbox-search"
                />
              </div>
              {workspaceOptions.cwds.length > 1 ||
              workspaceOptions.hasStandalone ? (
                <select
                  aria-label={t('eventInbox.workspaceAll')}
                  value={workspaceFilter}
                  onChange={(event) => setWorkspaceFilter(event.target.value)}
                  className={styles.workspaceSelect}
                  data-testid="event-inbox-workspace-filter"
                >
                  <option value={ALL_WORKSPACES_FILTER}>
                    {t('eventInbox.workspaceAll')}
                  </option>
                  {workspaceOptions.cwds.map((cwd) => (
                    <option key={cwd} value={cwd}>
                      {workspaceLabelOf(cwd)}
                    </option>
                  ))}
                  {workspaceOptions.hasStandalone ? (
                    <option value={STANDALONE_WORKSPACE_FILTER}>
                      {t('eventInbox.workspaceStandalone')}
                    </option>
                  ) : null}
                </select>
              ) : null}
            </div>

            <div className={styles.filterRow} role="group">
              {EVENT_INBOX_FILTERS.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  aria-pressed={filter === candidate}
                  className={`${styles.filterChip} ${filter === candidate ? styles.filterChipActive : ''}`}
                  onClick={() => setFilter(candidate)}
                  data-testid={`event-inbox-filter-${candidate}`}
                >
                  <span>{t(`eventInbox.filter.${candidate}`)}</span>
                  <span>{filterCounts[candidate]}</span>
                </button>
              ))}
              <InboxBindingFilter value={binding} onChange={setBinding} />
              {filtered && (
                <Button size="xs" variant="ghost" onClick={clearFilters}>
                  {t('eventInbox.home.reset')}
                </Button>
              )}
            </div>
          </details>
          <InboxLocalActions
            actions={local}
            resolved={activeTab === 'resolved'}
            onClear={() => dismissUndoToast()}
          />
        </div>

        {actionError && !selectedItem ? (
          <div className={styles.inlineActionError} role="alert">
            {actionError}
          </div>
        ) : null}

        <div className={styles.list} data-testid="event-inbox-list">
          {available && activeTab === 'inbox' && !searchQuery.trim() && (
            <InboxRecovery
              client={workspace.client}
              features={connection.capabilities?.features ?? []}
              filter={filter}
              revision={recoveryRevision}
              sessions={sessionsByIdentity}
              cwds={pollableLiveStateWorkspaceCwds.filter(
                (cwd) =>
                  (cwd === scopedWorkspaceCwd || includeOtherWorkspaces) &&
                  (workspaceFilter === ALL_WORKSPACES_FILTER ||
                    workspaceFilter === cwd),
              )}
              ready={(cwd) =>
                cwd === scopedWorkspaceCwd
                  ? !catalogError && !stale && !loading
                  : !notReadyCwds.includes(cwd)
              }
            />
          )}
          {loading && sessionsByIdentity.size === 0 ? (
            <div className={styles.emptyState}>
              <Spinner />
            </div>
          ) : visibleItems.length === 0 ? (
            <div className={styles.emptyState} data-testid="event-inbox-empty">
              <InboxIcon size={28} aria-hidden="true" />
              <h3 className={styles.emptyTitle}>
                {filtered
                  ? t('eventInbox.scheduler.empty')
                  : t(`eventInbox.empty.${activeTab}Title`)}
              </h3>
              {filtered ? (
                <Button variant="outline" size="sm" onClick={clearFilters}>
                  {t('eventInbox.home.reset')}
                </Button>
              ) : (
                <p className={styles.emptyDescription}>
                  {t(`eventInbox.empty.${activeTab}Description`)}
                </p>
              )}
            </div>
          ) : (
            <EventInboxMergedList
              items={visibleItems}
              isResolvedTab={activeTab === 'resolved'}
              busy={actionBusy || mergedCleanupArchive.busy}
              canArchiveItem={(item) =>
                Boolean(item.card && batch.caps(item.card)?.archive)
              }
              onAckAll={(items) => acknowledgeItems(items, true, true)}
              onBatchArchive={mergedCleanupArchive.requestBatch}
              renderItem={(item) => {
                const card = item.card;
                const isSelected = selectedEventId === item.id;
                const isResolvedTab = activeTab === 'resolved';
                const isSnoozedTab = activeTab === 'snoozed';
                const snoozeEntry = isSnoozedTab
                  ? snoozedById.get(item.id)
                  : undefined;
                const snoozeDisplayNow = snoozeEntry
                  ? Math.max(snoozeClockNow, snoozeEntry.snoozedAt)
                  : snoozeClockNow;
                const progressSession =
                  available &&
                  !isResolvedTab &&
                  card &&
                  card.sourceType !== 'standalone' &&
                  trustedWorkspaceCwds.has(card.workspaceCwd) &&
                  (card.workspaceCwd === scopedWorkspaceCwd
                    ? !catalogError && !stale
                    : !notReadyCwds.includes(card.workspaceCwd))
                    ? sessionsByIdentity.get(getSessionIdentity(card))
                    : undefined;
                const toneClass = isResolvedTab
                  ? styles.cardResolved
                  : isSnoozedTab
                    ? styles.cardSnoozed
                    : item.severity === 'p0'
                      ? styles.cardP0
                      : item.severity === 'p1'
                        ? styles.cardP1
                        : styles.cardP2;
                const headline = formatEventHeadline(item, t);
                const detailChip = formatEventDetailChip(item, t);
                const caps = batch.caps(card);
                const resolvedReason = isResolvedTab
                  ? resolvedReasonById.get(item.id)
                  : undefined;
                const wsChip =
                  card && card.sourceType === 'standalone'
                    ? t('eventInbox.workspaceStandalone')
                    : card?.workspaceCwd
                      ? workspaceLabelOf(card.workspaceCwd)
                      : undefined;

                return (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    className={`${styles.card} ${toneClass} ${isSelected ? styles.cardSelected : ''}`}
                    data-testid="event-inbox-card"
                    data-event-id={item.id}
                    data-event-kind={item.kind}
                    data-event-severity={item.severity}
                    data-web-shell-inbox-active-row={
                      isSelected ? 'true' : undefined
                    }
                    onClick={(event) => {
                      restoreOverlayFocus.current = event.currentTarget;
                      selectEventById(item.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        restoreOverlayFocus.current = event.currentTarget;
                        selectEventById(item.id);
                      }
                    }}
                  >
                    <div className={styles.cardTop}>
                      <div className={styles.cardTopBadges}>
                        {!isResolvedTab &&
                          !isSnoozedTab &&
                          batch.checkbox(item)}
                        <Badge
                          variant={
                            isResolvedTab
                              ? 'secondary'
                              : item.severity === 'p0'
                                ? 'destructive'
                                : item.severity === 'p1'
                                  ? 'default'
                                  : 'outline'
                          }
                        >
                          {resolvedReason
                            ? t(`eventInbox.resolved.${resolvedReason}`)
                            : t(`eventInbox.severity.${item.severity}`)}
                        </Badge>
                        {snoozeEntry ? (
                          <Badge
                            variant="secondary"
                            data-testid="event-inbox-snooze-badge"
                          >
                            <AlarmClockIcon size={11} aria-hidden="true" />
                            <span>
                              {t('eventInbox.snooze.until', {
                                time: formatSnoozeTargetTime(
                                  snoozeEntry.snoozeUntil,
                                  snoozeDisplayNow,
                                  language,
                                ),
                              })}{' '}
                              ·{' '}
                              {formatSnoozeRemaining(
                                snoozeEntry.snoozeUntil,
                                snoozeDisplayNow,
                                t,
                              )}
                            </span>
                          </Badge>
                        ) : null}
                        {item.isLiveEdge && !isResolvedTab && !isSnoozedTab ? (
                          <Badge variant="secondary">
                            {t('eventInbox.liveEdge')}
                          </Badge>
                        ) : null}
                        {item.occurrences > 1 ? (
                          <Badge variant="outline">
                            {t('eventInbox.occurrences', {
                              count: item.occurrences,
                            })}
                          </Badge>
                        ) : null}
                        {detailChip ? (
                          <Badge variant="outline">{detailChip}</Badge>
                        ) : null}
                      </div>
                      <span className={styles.cardTime}>
                        {formatRelativeTime(
                          new Date(item.occurredAt).toISOString(),
                          t,
                        )}
                      </span>
                    </div>

                    <div className={styles.cardHeadline}>{headline}</div>

                    <div className={styles.cardSessionRow}>
                      <span className={styles.cardSessionTitle}>
                        {card
                          ? card.label
                          : (item.daemonIssue?.message ?? item.entityKey)}
                      </span>
                      {card && (
                        <InboxParent
                          card={card}
                          relations={relations}
                          open={onOpenSession}
                        />
                      )}
                    </div>

                    {progressSession && (
                      <SessionProgress session={progressSession} />
                    )}

                    <div className={styles.cardMetaRow}>
                      <div className={styles.cardMetaLeft}>
                        {wsChip ? <span>{wsChip}</span> : null}
                        {card?.gitBranch ? (
                          <span className="inline-flex items-center gap-1">
                            <GitBranchIcon size={11} aria-hidden="true" />
                            {card.gitBranch}
                          </span>
                        ) : null}
                        {card?.prs && card.prs.length > 0 ? (
                          <SessionPrBadge
                            prs={card.prs}
                            sessionId={card.sessionId}
                            workspaceCwd={
                              card.sourceType === 'standalone'
                                ? undefined
                                : card.workspaceCwd
                            }
                            compact
                          />
                        ) : null}
                        {card?.prs?.length ? (
                          <InboxPrCounts card={card} relations={relations} />
                        ) : null}
                      </div>

                      {resolvedReason === 'acked' &&
                        local.restoreButton(item, () => dismissUndoToast())}
                      {isSnoozedTab ? (
                        <div
                          className={styles.cardQuickActions}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            aria-label={`${t('eventInbox.snooze.unsnooze')} ${headline}`}
                            onClick={() => handleUnsnoozeSingle(item, true)}
                            data-testid="event-inbox-card-unsnooze"
                          >
                            <Undo2Icon size={11} aria-hidden="true" />
                            <span>{t('eventInbox.snooze.unsnooze')}</span>
                          </Button>
                          <InboxSnoozeMenu
                            variant="card"
                            isSnoozed
                            ariaLabel={`${t('eventInbox.snooze.change')} ${headline}`}
                            onSnooze={(untilMs) =>
                              handleSnoozeSingle(item, untilMs, false)
                            }
                            onUnsnooze={() => handleUnsnoozeSingle(item, true)}
                            testId="event-inbox-card-snooze"
                          />
                        </div>
                      ) : !isResolvedTab ? (
                        <div
                          className={styles.cardQuickActions}
                          onClick={(event) => event.stopPropagation()}
                        >
                          {card && caps?.cancel ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={actionBusy}
                              aria-label={`${t('eventInbox.side.stop')} ${card.label}`}
                              onClick={() =>
                                void handleSessionMutation(item, 'cancel')
                              }
                              data-testid="event-inbox-card-stop"
                            >
                              <SquareIcon size={10} aria-hidden="true" />
                              <span>{t('eventInbox.side.stop')}</span>
                            </Button>
                          ) : null}
                          {card &&
                          caps?.release &&
                          item.kind === 'session_idle_resident' ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={actionBusy}
                              aria-label={`${t('eventInbox.side.release')} ${card.label}`}
                              onClick={() =>
                                void handleSessionMutation(item, 'release')
                              }
                              data-testid="event-inbox-card-release"
                            >
                              <PowerOffIcon size={11} aria-hidden="true" />
                              <span>{t('eventInbox.side.release')}</span>
                            </Button>
                          ) : null}
                          {card &&
                          caps?.archive &&
                          item.kind === 'pr_merged_cleanup' ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={actionBusy}
                              aria-label={`${t('eventInbox.side.archive')} ${card.label}`}
                              onClick={() =>
                                void handleSessionMutation(item, 'archive')
                              }
                              data-testid="event-inbox-card-archive"
                            >
                              <ArchiveIcon size={11} aria-hidden="true" />
                              <span>{t('eventInbox.side.archive')}</span>
                            </Button>
                          ) : null}
                          <InboxSnoozeMenu
                            variant="card"
                            ariaLabel={`${t('eventInbox.snooze.action')} ${headline}`}
                            onSnooze={(untilMs) =>
                              handleSnoozeSingle(item, untilMs, false)
                            }
                            testId="event-inbox-card-snooze"
                          />
                          {item.ackable ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              aria-label={`${t('eventInbox.side.ack')} ${headline}`}
                              title={t('eventInbox.side.ackHint')}
                              onClick={() => handleAckSingle(item)}
                              data-testid="event-inbox-card-ack"
                            >
                              <CheckIcon size={12} aria-hidden="true" />
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              }}
            />
          )}
        </div>
      </div>

      {batch.dialog}
      {mergedCleanupArchive.dialog}
      {!isNarrow ? (
        <>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('eventInbox.side.resizeHandle')}
            aria-valuemin={30}
            aria-valuemax={60}
            aria-valuenow={Math.round(splitRatio * 100)}
            tabIndex={0}
            className={`${styles.splitter} ${draggingSplit ? styles.splitterDragging : ''}`}
            onPointerDown={handleSplitterPointerDown}
            onDoubleClick={() => {
              setSplitRatio(DEFAULT_INBOX_SPLIT_RATIO);
              writeInboxSplitRatio(DEFAULT_INBOX_SPLIT_RATIO);
            }}
            onKeyDown={handleSplitterKeyDown}
            data-testid="event-inbox-splitter"
          />

          <div
            className={styles.rightColumn}
            data-testid="event-inbox-right-column"
          >
            {selectedItem ? (
              <EventInboxSidePane
                {...prProps}
                relations={relations}
                item={selectedItem}
                isResolved={selectedIsResolved}
                resolvedReason={
                  selectedEventId
                    ? resolvedReasonById.get(selectedEventId)
                    : undefined
                }
                snoozeUntil={selectedSnoozedEntry?.snoozeUntil}
                snoozeNow={
                  selectedSnoozedEntry
                    ? Math.max(snoozeClockNow, selectedSnoozedEntry.snoozedAt)
                    : snoozeClockNow
                }
                narrow={false}
                navigation={navigation}
                actionCapabilities={batch.caps(selectedItem.card)}
                actionBusy={actionBusy}
                actionError={actionError}
                sideSessionHost={sideSessionHost}
                onSelectEventId={selectEventById}
                onDoneAndNext={handleDoneAndNext}
                onAck={handleAckSingle}
                onSnooze={(target, untilMs) =>
                  handleSnoozeSingle(target, untilMs, activeTab !== 'snoozed')
                }
                onUnsnooze={(target) =>
                  handleUnsnoozeSingle(target, activeTab === 'snoozed')
                }
                onSessionMutation={(target, mutation) => {
                  void handleSessionMutation(target, mutation);
                }}
                onOpenSessionFull={onOpenSession}
                onOpenDaemonStatus={onOpenDaemonStatus}
                onClose={() => selectEventById(undefined)}
                onLiveSessionChange={setSideLiveSession}
                onTerminalArchived={handleTerminalArchived}
              />
            ) : (
              <div
                className={styles.placeholder}
                data-testid="event-inbox-placeholder"
              >
                <InboxIcon size={32} aria-hidden="true" />
                <h3 className={styles.placeholderTitle}>
                  {t('eventInbox.side.placeholderTitle')}
                </h3>
                <p className={styles.placeholderDescription}>
                  {t('eventInbox.side.placeholderDescription')}
                </p>
                <div className={styles.placeholderSummary}>
                  {p0Count > 0 ? (
                    <Badge variant="destructive">
                      {t('eventInbox.severity.p0')} · {p0Count}
                    </Badge>
                  ) : null}
                  <Badge variant="secondary">
                    {t('eventInbox.tab.inbox')} · {tabCounts.inbox}
                  </Badge>
                </div>
                {visibleItems[0] ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => selectEventById(visibleItems[0]!.id)}
                    data-testid="event-inbox-start-triage"
                  >
                    {t('eventInbox.side.startTriage')}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        </>
      ) : null}

      {showSideOverlay && selectedItem ? (
        <div
          ref={narrowOverlayRef}
          tabIndex={-1}
          className={`${styles.narrowOverlay} outline-none`}
          data-testid="event-inbox-narrow-overlay"
        >
          <EventInboxSidePane
            {...prProps}
            relations={relations}
            item={selectedItem}
            isResolved={selectedIsResolved}
            resolvedReason={
              selectedEventId
                ? resolvedReasonById.get(selectedEventId)
                : undefined
            }
            snoozeUntil={selectedSnoozedEntry?.snoozeUntil}
            snoozeNow={
              selectedSnoozedEntry
                ? Math.max(snoozeClockNow, selectedSnoozedEntry.snoozedAt)
                : snoozeClockNow
            }
            narrow
            navigation={navigation}
            actionCapabilities={batch.caps(selectedItem.card)}
            actionBusy={actionBusy}
            actionError={actionError}
            sideSessionHost={sideSessionHost}
            onSelectEventId={selectEventById}
            onDoneAndNext={handleDoneAndNext}
            onAck={handleAckSingle}
            onSnooze={(target, untilMs) =>
              handleSnoozeSingle(target, untilMs, activeTab !== 'snoozed')
            }
            onUnsnooze={(target) =>
              handleUnsnoozeSingle(target, activeTab === 'snoozed')
            }
            onSessionMutation={(target, mutation) => {
              void handleSessionMutation(target, mutation);
            }}
            onOpenSessionFull={onOpenSession}
            onOpenDaemonStatus={onOpenDaemonStatus}
            onClose={() => selectEventById(undefined)}
            onLiveSessionChange={setSideLiveSession}
            onTerminalArchived={handleTerminalArchived}
          />
        </div>
      ) : null}

      <InboxUndoToast
        entry={undoToast}
        enabled={!showingAgent}
        onDismiss={dismissUndoToast}
      />
    </div>
  );
}
