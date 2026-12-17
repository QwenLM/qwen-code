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
  ArchiveIcon,
  BotIcon,
  ArrowLeftIcon,
  CheckCheckIcon,
  CheckIcon,
  CornerDownRightIcon,
  GitBranchIcon,
  InboxIcon,
  PowerOffIcon,
  RefreshCwIcon,
  SearchIcon,
  SquareIcon,
} from 'lucide-react';
import {
  useActions,
  useConnection,
  useStatusReport,
  useWorkspace,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  STANDALONE_SESSIONS_CAPABILITY,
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
import { hasOpenModalSurface, isEditableTarget } from '../../utils/dom';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { workspaceLabelForCwd } from '../../utils/workspace';
import { SessionPrBadge } from '../SessionPrBadge';
import { SessionProgress } from '../SessionProgress';
import { isAbsolutePath } from '../sidebar/WorkspaceSection';
import {
  deriveSessionCards,
  getSessionIdentity,
  type SessionCard,
  type SessionIdentity,
} from '../overview/overview-model';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Spinner } from '../ui/spinner';
import {
  evaluateEventInboxSessionActions,
  executeEventInboxSessionMutation,
  type EventInboxSessionMutation,
} from './event-inbox-actions';
import {
  applyAckToEngineState,
  clampInboxSplitRatio,
  countEventInboxFilters,
  countEventInboxTabs,
  createInitialEventInboxEngineState,
  DEFAULT_INBOX_SPLIT_RATIO,
  EVENT_INBOX_FILTERS,
  INBOX_WIDE_BREAKPOINT_PX,
  matchesEventInboxFilter,
  matchesSearchQuery,
  matchesWorkspaceScope,
  pruneInboxAckMap,
  readInboxAckMap,
  readInboxSplitRatio,
  reconcileEventInbox,
  resolveInboxNavigation,
  resolveNextEventExcludingEntity,
  selectTabItems,
  writeInboxAckMap,
  writeInboxSplitRatio,
  type EventInboxAckMap,
  type EventInboxEngineState,
} from './event-inbox-model';
import {
  formatEventDetailChip,
  formatEventHeadline,
} from './event-inbox-presentation';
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
import styles from './EventInboxPanel.module.css';

const LIST_POLL_MS = 3_000;
const STANDALONE_POLL_MS = 15_000;
const STANDALONE_PAGE_SIZE = 50;
const STATUS_SUMMARY_POLL_MS = 30_000;
const ALL_WORKSPACES_FILTER = '__all__';
const STANDALONE_WORKSPACE_FILTER = '__standalone__';

const OPEN_FLOATING_OVERLAY_SELECTOR =
  '[data-slot="popover-content"][data-state="open"], ' +
  '[data-slot="dropdown-menu-content"][data-state="open"], ' +
  '[data-slot="select-content"][data-state="open"]';

function isEditableOrModalFocus(target: EventTarget | null): boolean {
  if (isEditableTarget(target)) return true;
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .xterm',
    ),
  );
}

function hasOpenOverlayOverPanel(portalRoot: HTMLElement | null): boolean {
  if (hasOpenModalSurface(portalRoot)) return true;
  return (
    document.querySelector(OPEN_FLOATING_OVERLAY_SELECTOR) !== null ||
    (portalRoot?.querySelector(OPEN_FLOATING_OVERLAY_SELECTOR) ?? null) !== null
  );
}

export interface EventInboxPanelProps {
  onClose?: () => void;
  onOpenSession: (
    sessionId: string,
    workspaceCwd?: string,
    sessionContext?: DaemonProductSessionContext,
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
  const { t } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const connection = useConnection();
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const workspace = useWorkspace();
  const agent = useInboxAgent(
    workspace.client,
    JSON.stringify(
      (
        connection.capabilities?.workspaces ??
        workspace.capabilities?.workspaces
      )
        ?.filter((w) => w.trusted)
        .map((w) => w.id)
        .sort(),
    ),
  );
  const [agentOpen, setAgentOpen] = useState(false);
  const showingAgent = Boolean(agent && agentOpen);
  const actions = useActions();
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
  const sessionArchiveEnabled =
    connection.capabilities?.features?.includes('session_archive') ?? false;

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
        setStandaloneSessions((prev) =>
          collected.length === 0 && prev.length === 0 ? prev : collected,
        );
      }
    } catch {
      // Non-fatal: standalone sessions retry on next interval or manual refresh.
    } finally {
      if (standaloneWalkGenRef.current === generation) {
        standaloneWalkGenRef.current = null;
      }
    }
  }, [available, availability, standaloneSupported, workspace.client]);

  useEffect(() => {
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

  const [ackMap, setAckMap] = useState<EventInboxAckMap>(() =>
    readInboxAckMap(),
  );
  const ackMapRef = useRef(ackMap);
  ackMapRef.current = ackMap;
  const [engineState, setEngineState] = useState<EventInboxEngineState>(() =>
    createInitialEventInboxEngineState(),
  );
  const engineStateRef = useRef(engineState);
  engineStateRef.current = engineState;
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
        now: Date.now(),
        cardsLoaded: !loading,
        issuesLoaded: statusReportLoaded,
      }),
    );
  }, [ackMap, cards, daemonIssues, loading, statusReportLoaded]);

  const [activeTab, setActiveTab] = useState<EventInboxTab>('inbox');
  const [filter, setFilter] = useState<EventInboxFilter>('all');
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(
    ALL_WORKSPACES_FILTER,
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedEventId, setSelectedEventId] = useState<string | undefined>(
    undefined,
  );
  // Keep a snapshot of the selected event so auto-resolution never yanks an
  // active ChatPane away while the user is reading or typing in it.
  const [selectedSnapshot, setSelectedSnapshot] = useState<
    EventInboxItem | undefined
  >(undefined);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sideLiveSession, setSideLiveSession] =
    useState<SidePaneLiveSessionReport | null>(null);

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
          matchesSearchQuery(item, searchQuery, workspaceLabelOf),
      ),
    [searchQuery, tabItems, workspaceFilter, workspaceLabelOf],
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
      resolvedById.get(selectedEventId) ??
      (selectedSnapshot?.id === selectedEventId ? selectedSnapshot : undefined)
    );
  }, [activeById, resolvedById, selectedEventId, selectedSnapshot]);

  const selectedIsResolved = Boolean(
    selectedEventId && !activeById.has(selectedEventId),
  );

  useEffect(() => {
    if (selectedItem) {
      setSelectedSnapshot(selectedItem);
    }
  }, [selectedItem]);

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
        resolvedById.get(eventId) ??
        visibleItems.find((entry) => entry.id === eventId);
      if (found) setSelectedSnapshot(found);
    },
    [activeById, resolvedById, visibleItems],
  );

  const acknowledgeItems = useCallback(
    (itemsToAck: readonly EventInboxItem[], advanceSelected: boolean) => {
      const now = Date.now();
      let nextSelectionId: string | undefined;
      if (advanceSelected && selectedEventId) {
        const ackedIdSet = new Set(
          itemsToAck.filter((item) => item.ackable).map((item) => item.id),
        );
        if (ackedIdSet.has(selectedEventId)) {
          const remaining = visibleItems.filter(
            (item) => !ackedIdSet.has(item.id),
          );
          const currentIndex = visibleItems.findIndex(
            (item) => item.id === selectedEventId,
          );
          const candidate =
            remaining[
              Math.min(Math.max(0, currentIndex), remaining.length - 1)
            ];
          nextSelectionId = candidate?.id;
        }
      }

      const { nextState, ackPatch } = applyAckToEngineState(
        engineStateRef.current,
        itemsToAck,
        now,
      );
      if (Object.keys(ackPatch).length === 0) return;

      const mergedAckMap = pruneInboxAckMap({
        ...ackMapRef.current,
        ...ackPatch,
      });
      ackMapRef.current = mergedAckMap;
      engineStateRef.current = nextState;
      setAckMap(mergedAckMap);
      writeInboxAckMap(mergedAckMap);
      setEngineState(nextState);

      if (advanceSelected) {
        selectEventById(nextSelectionId);
      }
    },
    [selectEventById, selectedEventId, visibleItems],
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

  const handleAckVisible = useCallback(() => {
    const ackableVisible = visibleItems.filter((item) => item.ackable);
    acknowledgeItems(ackableVisible, true);
  }, [acknowledgeItems, visibleItems]);

  const getCardActionCapabilities = useCallback(
    (card: SessionCard) => {
      const isStandalone = card.sourceType === 'standalone';
      const isUntrustedWorkspace =
        !isStandalone &&
        Boolean(card.workspaceCwd) &&
        workspaceCatalogAdvertised &&
        !trustedWorkspaceCwds.has(card.workspaceCwd);
      return evaluateEventInboxSessionActions({
        card,
        isUntrustedWorkspace,
        isDuplicateSessionId: duplicateLiveSessionIds.has(card.sessionId),
        sessionArchiveEnabled,
      });
    },
    [
      duplicateLiveSessionIds,
      sessionArchiveEnabled,
      trustedWorkspaceCwds,
      workspaceCatalogAdvertised,
    ],
  );

  const handleSessionMutation = useCallback(
    async (item: EventInboxItem, mutation: EventInboxSessionMutation) => {
      const card = item.card;
      if (!card || actionBusy) return;
      setActionBusy(true);
      setActionError(null);
      try {
        // Close side pane first when archiving its own session so standalone
        // archive does not race with an attached client, and skip any sibling
        // inbox events backed by the same session.
        if (
          mutation === 'archive' &&
          selectedItem?.card?.sessionId === card.sessionId
        ) {
          selectEventById(
            resolveNextEventExcludingEntity(
              visibleItems,
              selectedEventId,
              getSessionIdentity(card),
            ),
          );
        }
        await executeEventInboxSessionMutation(card, mutation, {
          currentClientId: connectionRef.current.clientId,
          cancelCurrentSession: actions.cancel,
          cancelSession: (sessionId, clientId) =>
            workspace.client.cancel(sessionId, clientId, {
              cancelReason: 'user',
            }),
          releaseSession: (sessionId) =>
            actions.releaseSession
              ? actions.releaseSession(sessionId)
              : workspace.client.closeSession(sessionId),
          archiveSession: async (sessionId, ownerCwd, isStandalone) => {
            if (isStandalone) {
              const selectedId = connectionRef.current.sessionId;
              const selectedClientId = connectionRef.current.clientId;
              if (selectedId === sessionId && selectedClientId) {
                await workspace.client.detachSession(
                  sessionId,
                  selectedClientId,
                );
              }
              const result = await workspace.client.archiveStandaloneSessions([
                sessionId,
              ]);
              if (result.errors[0]) {
                throw new Error(result.errors[0].message);
              }
              return;
            }
            const client =
              ownerCwd && ownerCwd !== primaryCwd
                ? workspace.client.workspaceByCwd(ownerCwd)
                : workspace.client;
            const result = await client.archiveSessionsData([sessionId]);
            if (result.errors[0]) {
              throw new Error(result.errors[0].error);
            }
          },
          onRefreshWorkspace: (cwd) =>
            sessionCatalogController.refreshWorkspace(cwd),
          onRefreshStandalone: () => {
            void reloadStandalone();
          },
        });
        if (mutation === 'archive' && card.isCurrent) {
          const cleared = await onCurrentSessionRemoved?.({
            sessionId: card.sessionId,
            workspaceCwd:
              card.sourceType === 'standalone' ? '' : card.workspaceCwd,
          });
          if (cleared === false && mountedRef.current) {
            setActionError(t('sidebar.newSessionFailed'));
          }
        }
      } catch (err) {
        if (mountedRef.current) {
          const message = err instanceof Error ? err.message : String(err);
          setActionError(t('eventInbox.side.actionFailed', { error: message }));
        }
      } finally {
        if (mountedRef.current) {
          setActionBusy(false);
        }
      }
    },
    [
      actionBusy,
      actions,
      onCurrentSessionRemoved,
      primaryCwd,
      reloadStandalone,
      selectEventById,
      selectedEventId,
      selectedItem?.card?.sessionId,
      sessionCatalogController,
      t,
      visibleItems,
      workspace.client,
    ],
  );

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

  const handleRefreshAll = useCallback(() => {
    void reload();
    void reloadOther();
    void reloadStandalone();
    void reloadStatus();
  }, [reload, reloadOther, reloadStandalone, reloadStatus]);

  // Global keyboard navigation inside the Event Inbox workbench.
  // Capture phase lets the panel claim Escape before App's bubble-phase
  // full-view panel Escape listener tears down the entire workbench.
  useEffect(() => {
    if (showingAgent) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        isEditableOrModalFocus(event.target) ||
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

  const ackableVisibleCount = useMemo(
    () =>
      activeTab === 'resolved'
        ? 0
        : visibleItems.filter((item) => item.ackable).length,
    [activeTab, visibleItems],
  );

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

  const showSideOverlay = isNarrow && selectedItem !== undefined;

  return (
    <div
      ref={rootRef}
      className={`${styles.root} ${showingAgent ? styles.agentOpen : ''}`}
      data-web-shell-event-inbox="true"
      data-layout={isNarrow ? 'narrow' : 'wide'}
      data-testid="event-inbox-workbench"
    >
      {agent && agentOpen && (
        <InboxAgent
          client={workspace.client}
          initial={agent}
          workspaces={registeredWorkspaces}
          narrow={isNarrow}
          onClose={() => setAgentOpen(false)}
        />
      )}
      <div
        className={`${styles.leftColumn} ${isNarrow ? styles.leftColumnFull : ''}`}
        style={isNarrow ? undefined : { flexBasis: `${splitRatio * 100}%` }}
        aria-hidden={showSideOverlay || undefined}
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
                data-testid="event-inbox-back"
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
                onClick={() => setAgentOpen(true)}
              >
                <BotIcon size={16} aria-hidden="true" />
              </Button>
            )}
            {ackableVisibleCount > 0 ? (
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
          <div className={styles.tabRow} role="tablist">
            {(['inbox', 'all', 'resolved'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                className={`${styles.tabButton} ${activeTab === tab ? styles.tabButtonActive : ''}`}
                onClick={() => setActiveTab(tab)}
                data-testid={`event-inbox-tab-${tab}`}
              >
                <span>{t(`eventInbox.tab.${tab}`)}</span>
                <span className={styles.tabCount}>{tabCounts[tab]}</span>
              </button>
            ))}
          </div>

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
          </div>
        </div>

        {actionError && !selectedItem ? (
          <div className={styles.inlineActionError} role="alert">
            {actionError}
          </div>
        ) : null}

        <div className={styles.list} data-testid="event-inbox-list">
          {loading && sessionsByIdentity.size === 0 ? (
            <div className={styles.emptyState}>
              <Spinner />
            </div>
          ) : visibleItems.length === 0 ? (
            <div className={styles.emptyState} data-testid="event-inbox-empty">
              <InboxIcon size={28} aria-hidden="true" />
              <h3 className={styles.emptyTitle}>
                {t(`eventInbox.empty.${activeTab}Title`)}
              </h3>
              <p className={styles.emptyDescription}>
                {t(`eventInbox.empty.${activeTab}Description`)}
              </p>
            </div>
          ) : (
            visibleItems.map((item) => {
              const card = item.card;
              const isSelected = selectedEventId === item.id;
              const isResolvedTab = activeTab === 'resolved';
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
                : item.severity === 'p0'
                  ? styles.cardP0
                  : item.severity === 'p1'
                    ? styles.cardP1
                    : styles.cardP2;
              const headline = formatEventHeadline(item, t);
              const detailChip = formatEventDetailChip(item, t);
              const caps = card ? getCardActionCapabilities(card) : undefined;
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
                  onClick={() => selectEventById(item.id)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      selectEventById(item.id);
                    }
                  }}
                >
                  <div className={styles.cardTop}>
                    <div className={styles.cardTopBadges}>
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
                      {item.isLiveEdge && !isResolvedTab ? (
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
                    {item.parentLabel ? (
                      <Badge variant="ghost">
                        <CornerDownRightIcon size={11} aria-hidden="true" />
                        {t('eventInbox.parentSession', {
                          name: item.parentLabel,
                        })}
                      </Badge>
                    ) : null}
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
                          compact
                        />
                      ) : null}
                    </div>

                    {!isResolvedTab ? (
                      <div
                        className={styles.cardQuickActions}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {card && caps?.canStop ? (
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
                        caps?.canRelease &&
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
                        caps?.canArchive &&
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
            })
          )}
        </div>
      </div>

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
                item={selectedItem}
                isResolved={selectedIsResolved}
                resolvedReason={
                  selectedEventId
                    ? resolvedReasonById.get(selectedEventId)
                    : undefined
                }
                narrow={false}
                navigation={navigation}
                actionCapabilities={
                  selectedItem.card
                    ? getCardActionCapabilities(selectedItem.card)
                    : { canStop: false, canRelease: false, canArchive: false }
                }
                actionBusy={actionBusy}
                actionError={actionError}
                sideSessionHost={sideSessionHost}
                onSelectEventId={selectEventById}
                onDoneAndNext={handleDoneAndNext}
                onAck={handleAckSingle}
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
          className={styles.narrowOverlay}
          data-testid="event-inbox-narrow-overlay"
        >
          <EventInboxSidePane
            item={selectedItem}
            isResolved={selectedIsResolved}
            resolvedReason={
              selectedEventId
                ? resolvedReasonById.get(selectedEventId)
                : undefined
            }
            narrow
            navigation={navigation}
            actionCapabilities={
              selectedItem.card
                ? getCardActionCapabilities(selectedItem.card)
                : { canStop: false, canRelease: false, canArchive: false }
            }
            actionBusy={actionBusy}
            actionError={actionError}
            sideSessionHost={sideSessionHost}
            onSelectEventId={selectEventById}
            onDoneAndNext={handleDoneAndNext}
            onAck={handleAckSingle}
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
    </div>
  );
}
