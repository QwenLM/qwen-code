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
  GitBranchIcon,
  InboxIcon,
  PowerOffIcon,
  RefreshCwIcon,
  SearchIcon,
  SquareIcon,
} from 'lucide-react';
import {
  useConnection,
  useStatusReport,
  useWorkspace,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  STANDALONE_SESSIONS_CAPABILITY,
  type DaemonInboxAgentStatus,
  type DaemonInboxCase,
  type DaemonSessionClient,
  type DaemonSessionSummary,
  type DaemonStandaloneSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../../daemon/availability-context.js';
import { useSuspendDaemonSessionEventStream } from '../../daemon/session/session-event-stream.js';
import { isPageOriginDaemon } from '../../config/daemon';
import { useI18n } from '../../i18n';
import { useWebShellNavigation } from '../../navigation';
import { useWebShellPortalRoot } from '../../portalRoot';
import { readNavigationUrl } from '../../utils/navigationUrl';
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
import { InboxAuditAlerts, isLocalAuditTarget } from '../DaemonAuditAlerts';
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
  INBOX_UNDO_TOAST_DURATION_MS,
  InboxUndoToast,
  type InboxUndoToastEntry,
} from './InboxUndoToast';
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
import { cancelMatchingInboxAgentPrCases } from './event-inbox-pr-sync';
import { prAttentionReasonsForDisplay } from './event-inbox-pr-attention';
import { groupEventInboxItems } from './event-inbox-attention-groups';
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
import { InboxAskDrawer } from './InboxAskDrawer';
import { InboxRecords, inboxNumber, linkedInboxQuery } from './InboxNumber';
import type {
  InboxAnalysisRequestGate,
  InboxAskManualHandoff,
  InboxAskScope,
  InboxAskTarget,
} from './inbox-ask-context';
import {
  computeInboxBriefing,
  readBriefingWatermark,
  writeBriefingWatermark,
  type InboxBriefingWatermark,
} from './inbox-briefing';
import {
  EventInboxMergedList,
  useMergedCleanupBatchArchive,
} from './InboxMergedCleanupGroup';
import { InboxRecovery } from './InboxRecovery';
import { InboxViews, type Bucket } from './InboxScheduler';
import {
  resolveInboxDecisionScope,
  useEventInboxAttentionWithWakeContext,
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
    options?: {
      historyMode?: 'replace';
      onRestoreAccepted?: () => void;
    },
  ) => Promise<void> | void;
  onCurrentSessionRemoved?: (
    session: SessionIdentity,
  ) => Promise<boolean | void> | boolean | void;
  onSessionsDeleted?: (sessionIds: readonly string[]) => void;
  onOpenDaemonStatus?: () => void;
  includeOtherWorkspaces: boolean;
  workspaceCwd?: string;
  onLiveStateWorkspaceCwdsChange?: (cwds: readonly string[]) => void;
  hostLiveStateWorkspaceCwds?: readonly string[];
  sideSessionHost?: EventInboxSideSessionHost;
  initialFocusRef?: Ref<HTMLHeadingElement>;
  onSettingsDirtyChange?: (dirty: boolean) => void;
  onOpenModelSettings?: () => void;
}

function isInboxRoute(basePath: string | undefined) {
  return (
    basePath !== undefined &&
    readNavigationUrl(new URL(window.location.href), basePath)?.page ===
      'event-inbox'
  );
}

export function EventInboxPanel({
  onClose,
  onOpenSession,
  onCurrentSessionRemoved,
  onSessionsDeleted,
  onOpenDaemonStatus,
  includeOtherWorkspaces,
  workspaceCwd,
  onLiveStateWorkspaceCwdsChange,
  hostLiveStateWorkspaceCwds,
  sideSessionHost,
  initialFocusRef,
  onSettingsDirtyChange,
  onOpenModelSettings,
}: EventInboxPanelProps) {
  const { t } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const connection = useConnection();
  const workspace = useWorkspace();
  const basePath = useWebShellNavigation()?.basePath;
  const allowNumberLink =
    isInboxRoute(basePath) && isPageOriginDaemon(workspace.baseUrl);
  const watches = useAutofixPrOptional();
  const scope = resolveInboxDecisionScope(
    connection.capabilities?.workspaces ?? workspace.capabilities?.workspaces,
  );
  const agent = useInboxAgent(workspace.client, scope);
  const decisions = useInboxDecisionSnapshot(workspace.client, scope);
  const refreshDecisions = decisions.refresh;
  const revalidateDecisions = decisions.revalidate;
  const [agentOpen, setAgentOpen] = useState<Bucket | 'settings' | false>();
  const [autoOpened, setAutoOpened] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [settingsResetToken, setSettingsResetToken] = useState(0);
  const [manualTrigger, setManualTrigger] = useState(0);
  const [manualHandoff, setManualHandoff] = useState<
    InboxAskManualHandoff & { seq: number }
  >();
  const manualHandoffSeqRef = useRef(0);
  const analysisSequenceRef = useRef(0);
  const [analysisSequence, setAnalysisSequence] = useState(0);
  const advanceAnalysisSequence = useCallback(() => {
    analysisSequenceRef.current += 1;
    setAnalysisSequence(analysisSequenceRef.current);
    return analysisSequenceRef.current;
  }, []);
  const analysisRequestGate = useMemo<InboxAnalysisRequestGate>(() => {
    let latest = 0;
    const active = new Set<AbortController>();
    return {
      begin: (controller) => {
        for (const previous of active) previous.abort();
        active.clear();
        active.add(controller);
        latest += 1;
        return latest;
      },
      end: (token) => {
        if (token === latest) active.clear();
      },
      isCurrent: (token) => token === latest,
    };
  }, []);
  const [selectedCase, setSelectedCase] = useState<DaemonInboxCase>();
  const [agentViewContext, setAgentViewContext] = useState<{
    bucket: Bucket;
    visibleCount: number;
  }>({ bucket: 'decisions', visibleCount: 0 });
  const [schedulerStatus, setSchedulerStatus] =
    useState<DaemonInboxAgentStatus>();
  const [briefingWatermark, setBriefingWatermark] =
    useState<InboxBriefingWatermark>();
  const watermarkScopeRef = useRef<string | undefined>(undefined);
  const retryFocusRef = useRef(false);
  const decisionsSnapshotRef = useRef(decisions);
  decisionsSnapshotRef.current = decisions;
  const mountSnapshotRef = useRef(decisions);
  const showingAgent = Boolean(agent && agentOpen);
  useEffect(() => {
    onSettingsDirtyChange?.(settingsDirty);
  }, [onSettingsDirtyChange, settingsDirty]);
  useEffect(
    () => () => onSettingsDirtyChange?.(false),
    [onSettingsDirtyChange],
  );
  const hasAgent = Boolean(agent);
  const [searchQuery, setSearchQuery] = useState(() =>
    isInboxRoute(basePath) ? linkedInboxQuery() : '',
  );
  const [filtersOpen, setFiltersOpen] = useState<boolean | undefined>(
    searchQuery ? true : undefined,
  );
  const filtersExpanded = filtersOpen ?? !decisions.available;
  const eventNumber = inboxNumber(searchQuery);
  const snapshotFailure = Boolean(
    agent && decisions.reason === 'failed' && !showingAgent,
  );
  useEffect(() => {
    setAgentOpen(undefined);
    setAutoOpened(false);
    setAskOpen(false);
    setManualTrigger(0);
    setManualHandoff(undefined);
    analysisSequenceRef.current = 0;
    setAnalysisSequence(0);
    setSelectedCase(undefined);
    watermarkScopeRef.current = undefined;
    setBriefingWatermark(undefined);
    mountSnapshotRef.current = decisionsSnapshotRef.current;
  }, [workspace.client, scope]);
  useEffect(() => {
    if (
      eventNumber ||
      !hasAgent ||
      !decisions.available ||
      agentOpen !== undefined
    )
      return;
    setAutoOpened(true);
    setAgentOpen('decisions');
  }, [eventNumber, hasAgent, decisions.available, agentOpen]);
  useEffect(() => {
    if (!decisions.available || !scope) {
      watermarkScopeRef.current = undefined;
      setBriefingWatermark(undefined);
      return;
    }
    if (watermarkScopeRef.current === scope) return;
    const existing = readBriefingWatermark(scope);
    if (!existing) {
      if (
        decisions === mountSnapshotRef.current ||
        decisions.reason === 'failed'
      ) {
        return;
      }
      watermarkScopeRef.current = scope;
      const baseline = writeBriefingWatermark(scope, decisions.cases);
      setBriefingWatermark(baseline);
      return;
    }
    watermarkScopeRef.current = scope;
    setBriefingWatermark(existing);
  }, [decisions, scope]);
  const handleViewContextChange = useCallback(
    (bucket: Bucket, visibleCount: number) => {
      setAgentViewContext((prev) =>
        prev.bucket === bucket && prev.visibleCount === visibleCount
          ? prev
          : { bucket, visibleCount },
      );
    },
    [],
  );
  const handleDismissBriefing = useCallback(() => {
    if (!scope) return;
    const next = writeBriefingWatermark(scope, decisions.cases);
    setBriefingWatermark(next);
  }, [decisions.cases, scope]);
  const handleRetryDecisions = useCallback(() => {
    retryFocusRef.current = true;
    revalidateDecisions();
  }, [revalidateDecisions]);
  function openAgent(tab: 'decisions' | 'settings') {
    setAutoOpened(false);
    setManualTrigger(0);
    setManualHandoff(undefined);
    void agent?.refresh().catch(() => {
      // The panel can open with the last known models if background refresh fails.
    });
    if (tab === 'decisions') revalidateDecisions();
    setAgentOpen(tab);
  }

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
  useEffect(() => {
    if (!retryFocusRef.current || !decisions.available) return;
    if (decisions.reason === 'failed') return;
    if (scope && !briefingWatermark) return;
    if (!showingAgent && agentOpen !== false) return;
    retryFocusRef.current = false;
    const root = rootRef.current;
    if (!root) return;
    const target = showingAgent
      ? (root.querySelector<HTMLElement>(
          '[data-testid="event-inbox-new-decisions-toggle"]',
        ) ??
        root.querySelector<HTMLElement>(
          '[data-testid="event-inbox-agent"] button:not([disabled])',
        ))
      : (root.querySelector<HTMLElement>(
          '[data-testid="event-inbox-view-decisions"]',
        ) ??
        root.querySelector<HTMLElement>('[data-testid="event-inbox-refresh"]'));
    target?.focus();
  }, [
    agentOpen,
    briefingWatermark,
    decisions.available,
    decisions.reason,
    scope,
    showingAgent,
  ]);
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
  const lockedWorkspaceIds = useMemo(() => {
    if (!workspaceCwd) return undefined;
    return [
      ...new Set(
        (visibleWorkspaces ?? [])
          .filter((entry) => entry.trusted)
          .map((entry) => entry.id),
      ),
    ].sort();
  }, [visibleWorkspaces, workspaceCwd]);

  const resolveOpenSessionCwd = useCallback(
    (workspaceId: string): string | undefined => {
      if (!visibleWorkspaces) return undefined;
      const target = visibleWorkspaces.find(
        (entry) => entry.trusted && entry.id === workspaceId,
      );
      return target?.cwd;
    },
    [visibleWorkspaces],
  );

  const handleOpenCaseSession = useCallback(
    (workspaceId: string, sessionId: string) => {
      const targetCwd = resolveOpenSessionCwd(workspaceId);
      if (!targetCwd) return;
      onOpenSession(sessionId, targetCwd);
    },
    [onOpenSession, resolveOpenSessionCwd],
  );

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
  const { ackMap, engineState, setEngineState, mark, rollbackAck } = local;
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
        now: Date.now(),
        cardsLoaded: !loading,
        issuesLoaded: statusReportLoaded,
      }),
    );
  }, [
    ackMap,
    cards,
    daemonIssues,
    loading,
    statusReportLoaded,
    setEngineState,
  ]);

  const [activeTab, setActiveTab] = useState<EventInboxTab>('inbox');
  const [filter, setFilter] = useState<EventInboxFilter>('all');
  const [workspaceFilter, setWorkspaceFilter] = useState<string>(
    ALL_WORKSPACES_FILTER,
  );
  const [recordsOpen, setRecordsOpen] = useState(false);
  useEffect(() => {
    if (basePath === undefined) return;
    function syncLink() {
      if (!isInboxRoute(basePath)) return;
      const query = linkedInboxQuery();
      setSearchQuery(query);
      if (!query) return;
      setFiltersOpen(true);
      setRecordsOpen(false);
      setAgentOpen(false);
      setAskOpen(false);
      setSelectedEventId(undefined);
      setActionError(null);
    }
    syncLink();
    window.addEventListener('popstate', syncLink);
    return () => {
      window.removeEventListener('popstate', syncLink);
      const url = new URL(window.location.href);
      const route = readNavigationUrl(url, basePath);
      if (!route || route.page === 'event-inbox') return;
      if (!url.searchParams.has('inboxEvent')) return;
      url.searchParams.delete('inboxEvent');
      window.history.replaceState(window.history.state, '', url);
    };
  }, [basePath]);
  useEffect(() => {
    if (!isInboxRoute(basePath)) return;
    const url = new URL(window.location.href);
    const value = eventNumber ? `E${eventNumber}` : '';
    const params = url.searchParams.getAll('inboxEvent');
    if (
      value ? params.length === 1 && params[0] === value : params.length === 0
    ) {
      return;
    }
    if (value) url.searchParams.set('inboxEvent', value);
    else url.searchParams.delete('inboxEvent');
    window.history.replaceState(window.history.state, '', url);
  }, [eventNumber, basePath]);
  const [selectedEventId, setSelectedEventId] = useState<string | undefined>(
    undefined,
  );
  const selectionRevisionRef = useRef(0);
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
    setUndoToast({
      id,
      message,
      onUndo,
      expiresAt: Date.now() + INBOX_UNDO_TOAST_DURATION_MS,
    });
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
          !eventNumber &&
          matchesWorkspaceScope(item, workspaceFilter) &&
          matchesSearchQuery(item, searchQuery, workspaceLabelOf) &&
          matchesInboxBinding(item, binding),
      ),
    [
      binding,
      eventNumber,
      searchQuery,
      tabItems,
      workspaceFilter,
      workspaceLabelOf,
    ],
  );

  const filterCounts = useMemo(
    () => countEventInboxFilters(scopedTabItems),
    [scopedTabItems],
  );

  const attentionGroups = useMemo(
    () =>
      groupEventInboxItems(
        scopedTabItems.filter((item) => matchesEventInboxFilter(item, filter)),
        { resolved: activeTab === 'resolved' },
      ),
    [activeTab, filter, scopedTabItems],
  );
  const visibleItems = useMemo(
    () => attentionGroups.flatMap((group) => group.items),
    [attentionGroups],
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

  const navigation = useMemo(
    () => resolveInboxNavigation(visibleItems, selectedEventId),
    [selectedEventId, visibleItems],
  );

  const selectEventById = useCallback(
    (eventId: string | undefined) => {
      selectionRevisionRef.current += 1;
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
    (itemsToAck: readonly EventInboxItem[], advanceSelected: boolean) => {
      const previousSelectedId = selectedEventId;
      const ackPatch = mark(itemsToAck);
      const ackedIds = Object.keys(ackPatch);
      if (ackedIds.length === 0) return;

      const ackedIdSet = new Set(ackedIds);
      const { advanced, nextSelectionId } = resolveNextSelection(
        ackedIdSet,
        advanceSelected,
      );
      if (advanced) {
        selectEventById(nextSelectionId);
      }
      const afterSelectionRevision = selectionRevisionRef.current;
      const message =
        ackedIds.length === 1
          ? t('eventInbox.undoToast.ackedSingle')
          : t('eventInbox.undoToast.ackedBatch', { count: ackedIds.length });
      showUndoToast(message, () => {
        const restored = rollbackAck(ackPatch);
        if (
          previousSelectedId &&
          restored.includes(previousSelectedId) &&
          selectionRevisionRef.current === afterSelectionRevision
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

  const handlePrActionHandled = useCallback(
    (item: EventInboxItem, meta?: { headSha?: string }) => {
      mark([item]);
      const workspaceCwd = item.card?.workspaceCwd;
      const prUrl = item.card?.prSummary?.prUrl;
      const expectedHead = meta?.headSha ?? item.card?.prSummary?.headSha;
      if (!workspaceCwd || !prUrl || !expectedHead) return;
      void cancelMatchingInboxAgentPrCases({
        client: workspace.client,
        workspaceCwd,
        prUrl,
        expectedHead,
        workspaces: registeredWorkspaces,
      });
    },
    [mark, registeredWorkspaces, workspace.client],
  );

  const prProps = {
    prOwner,
    onPrChange: sessionCatalogController.refreshWorkspace,
    onPrHandled: handlePrActionHandled,
  };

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

  // Non-PR alerts stay visible but must not bypass a binding filter in bulk actions.
  const batchItems = useMemo(() => {
    if (activeTab === 'resolved') return [];
    return binding === 'all'
      ? visibleItems
      : visibleItems.filter((item) => matchesEventInboxFilter(item, 'pr'));
  }, [activeTab, binding, visibleItems]);
  const ackableVisible = batchItems.filter((item) => item.ackable);
  const handleAckVisible = () => acknowledgeItems(ackableVisible, true);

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
    onSessionsDeleted,
    setError: setActionError,
    acknowledge: (items) => acknowledgeItems(items, false),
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
    if (showingAgent || askOpen) return;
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
    askOpen,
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
  const { attention: manualAttention, wakeContext } =
    useEventInboxAttentionWithWakeContext({
      client: workspace.client,
      enabled: showingAgent,
      workspaces: registeredWorkspaces,
      workspaceCwds: pollableLiveStateWorkspaceCwds,
      sessions: manualAttentionSessions,
      daemonIssues,
      prWatchNeedsHumanCount: prWatchSummary?.needsHumanCount ?? 0,
      prWatchIndex: watches?.watchIndex,
    });
  const alerts = useMemo(
    () =>
      showingAgent
        ? engineState.activeItems.filter((item) =>
            item.prAttention
              ? manualAttention.prAlerts?.get(
                  item.prAttention.correlationKey,
                ) === item.entityKey
              : manualAttention.eventIds.has(item.id),
          )
        : [],
    [engineState.activeItems, manualAttention, showingAgent],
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
  const briefing = useMemo(() => {
    if (!decisions.available || !scope) return undefined;
    const activeCount = schedulerStatus
      ? schedulerStatus.queued + schedulerStatus.running
      : undefined;
    return computeInboxBriefing(decisions.cases, briefingWatermark, {
      activeCount,
      manualCount: manualAttention.count,
    });
  }, [
    briefingWatermark,
    decisions.available,
    decisions.cases,
    manualAttention.count,
    schedulerStatus,
    scope,
  ]);
  const askScopeDefault = useMemo<InboxAskScope>(() => {
    if (showingAgent) return selectedCase ? 'selected' : 'view';
    return selectedItem ? 'selected' : 'view';
  }, [selectedCase, selectedItem, showingAgent]);
  const askTarget = useMemo<InboxAskTarget>(() => {
    if (showingAgent) {
      const viewName =
        agentViewContext.bucket === 'done'
          ? t('eventInbox.scheduler.completed')
          : t(`eventInbox.home.${agentViewContext.bucket}`);
      return {
        view: viewName,
        visibleCount: agentViewContext.visibleCount,
        ...(selectedCase
          ? {
              selected: {
                kind: 'case' as const,
                id: selectedCase.id,
                title: selectedCase.title,
                summary: selectedCase.summary,
                state: selectedCase.state,
                workspaceId: selectedCase.workspaceId,
                sessionId: selectedCase.sessionId,
                eventIds: selectedCase.eventRefs.map((ref) => ref.id),
              },
            }
          : {}),
      };
    }
    const viewWorkspaceId =
      workspaceFilter !== ALL_WORKSPACES_FILTER &&
      workspaceFilter !== STANDALONE_WORKSPACE_FILTER
        ? registeredWorkspaces?.find((entry) => entry.cwd === workspaceFilter)
            ?.id
        : undefined;
    const selectedWorkspaceId = selectedItem?.card?.workspaceCwd
      ? registeredWorkspaces?.find(
          (entry) => entry.cwd === selectedItem.card?.workspaceCwd,
        )?.id
      : undefined;
    return {
      view: t(`eventInbox.tab.${activeTab}`),
      filter,
      binding,
      ...(viewWorkspaceId ? { workspaceId: viewWorkspaceId } : {}),
      searchQuery: searchQuery.trim() || undefined,
      visibleCount: visibleItems.length,
      ...(selectedItem
        ? {
            selected: {
              kind: 'event' as const,
              eventKind: selectedItem.kind,
              title: formatEventHeadline(selectedItem, t),
              summary:
                selectedItem.card?.label ?? selectedItem.daemonIssue?.message,
              ...(selectedWorkspaceId
                ? { workspaceId: selectedWorkspaceId }
                : {}),
              sessionId: selectedItem.card?.sessionId,
            },
          }
        : {}),
    };
  }, [
    activeTab,
    agentViewContext.bucket,
    agentViewContext.visibleCount,
    binding,
    filter,
    registeredWorkspaces,
    searchQuery,
    selectedCase,
    selectedItem,
    showingAgent,
    t,
    visibleItems.length,
    workspaceFilter,
  ]);
  const showSideOverlay = isNarrow && selectedItem !== undefined;
  const markRawViewInteraction = (target: EventTarget | null, key?: string) => {
    if (
      key === 'Tab' ||
      key === 'Shift' ||
      key === 'Control' ||
      key === 'Alt' ||
      key === 'Meta'
    ) {
      return;
    }
    if (
      target instanceof Element &&
      target.closest('[data-testid="event-inbox-snapshot-failure"]')
    ) {
      return;
    }
    if (agentOpen === undefined) setAgentOpen(false);
  };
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
            workspaces={visibleWorkspaces}
            currentCwd={workspaceCwd || connection.workspaceCwd || primaryCwd}
            narrow={isNarrow}
            allowNumberLink={allowNumberLink}
            decisions={decisions}
            start={agentOpen}
            onExitInbox={
              onClose
                ? () => {
                    onSettingsDirtyChange?.(false);
                    onClose();
                  }
                : undefined
            }
            onOpenAsk={() => setAskOpen(true)}
            wakeContext={wakeContext}
            briefing={briefing}
            onDismissBriefing={handleDismissBriefing}
            onRetryDecisions={handleRetryDecisions}
            onRefreshSessions={handleRefreshAll}
            onOpenSession={handleOpenCaseSession}
            resolveOpenSessionCwd={resolveOpenSessionCwd}
            onSelectedCaseChange={setSelectedCase}
            onViewContextChange={handleViewContextChange}
            onStatusChange={setSchedulerStatus}
            onSettingsDirtyChange={setSettingsDirty}
            onOpenModelSettings={onOpenModelSettings}
            settingsResetToken={settingsResetToken}
            manualTrigger={manualTrigger}
            manualHandoff={manualHandoff}
            analysisSequence={analysisSequence}
            advanceAnalysisSequence={advanceAnalysisSequence}
            analysisRequestGate={analysisRequestGate}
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
                        else
                          void watches?.openWatch(entry).catch(() => undefined);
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
              setManualTrigger(0);
              setManualHandoff(undefined);
              setAgentOpen(false);
              selectEventById(undefined);
              setActiveTab('all');
            }}
            onClose={() => {
              setAutoOpened(false);
              setManualTrigger(0);
              setManualHandoff(undefined);
              setAgentOpen(false);
            }}
          />
        </div>
      )}
      {agent && (
        <InboxAskDrawer
          open={askOpen}
          onClose={() => setAskOpen(false)}
          client={workspace.client}
          initial={agent}
          workspaces={visibleWorkspaces}
          scopeDefault={askScopeDefault}
          target={askTarget}
          narrow={isNarrow}
          allowNumberLink={allowNumberLink}
          analysisSequence={analysisSequence}
          advanceAnalysisSequence={advanceAnalysisSequence}
          analysisRequestGate={analysisRequestGate}
          onOpenManual={(handoff) => {
            if (
              settingsDirty &&
              !window.confirm(t('eventInbox.schedulerSettings.confirmDiscard'))
            ) {
              return;
            }
            setAskOpen(false);
            setAgentOpen('decisions');
            setSettingsResetToken((value) => value + 1);
            manualHandoffSeqRef.current += 1;
            setManualHandoff({
              ...handoff,
              seq: manualHandoffSeqRef.current,
            });
            setManualTrigger((value) => value + 1);
          }}
        />
      )}
      <div
        className={`${styles.leftColumn} ${isNarrow ? styles.leftColumnFull : ''}`}
        style={isNarrow ? undefined : { flexBasis: `${splitRatio * 100}%` }}
        aria-hidden={showSideOverlay || showingAgent || undefined}
        inert={showSideOverlay || showingAgent || undefined}
        onPointerDownCapture={(event) => markRawViewInteraction(event.target)}
        onKeyDownCapture={(event) =>
          markRawViewInteraction(event.target, event.key)
        }
        data-testid="event-inbox-list-pane"
      >
        <div className={styles.leftScrollRegion}>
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
              {!eventNumber && tabCounts.inbox > 0 ? (
                <Badge variant={p0Count > 0 ? 'destructive' : 'secondary'}>
                  {tabCounts.inbox}
                </Badge>
              ) : null}
            </div>

            <div className={styles.inboxHeaderActions}>
              {!eventNumber && agent && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid={
                      showingAgent ? undefined : 'event-inbox-ask-ai-button'
                    }
                    onClick={() => setAskOpen(true)}
                  >
                    {t('eventInbox.ask.title')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('eventInbox.agent.title')}
                    title={t('eventInbox.agent.title')}
                    onClick={() => openAgent('decisions')}
                  >
                    <BotIcon size={16} aria-hidden="true" />
                  </Button>
                  {decisions.reason !== 'unsupported' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => openAgent('settings')}
                    >
                      {t('eventInbox.scheduler.modelSettings')}
                    </Button>
                  )}
                </>
              )}
              {!eventNumber &&
                (activeTab !== 'resolved' || batch.selecting) &&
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

          {isLocalAuditTarget(workspace.baseUrl) && (
            <InboxAuditAlerts
              key={`${workspace.baseUrl}:${recoveryRevision}`}
            />
          )}

          <div className={styles.controls}>
            {!eventNumber && agent && decisions.available && !showingAgent && (
              <InboxViews
                active="events"
                onEvents={() => setActiveTab('all')}
                onSelect={(key) => {
                  setAutoOpened(false);
                  setManualTrigger(0);
                  setManualHandoff(undefined);
                  revalidateDecisions();
                  setAgentOpen(key);
                }}
              />
            )}
            {!eventNumber && (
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
            )}

            <details className={styles.filters} open={filtersExpanded}>
              <summary
                onClick={(event) => {
                  event.preventDefault();
                  setFiltersOpen(!filtersExpanded);
                }}
              >
                {t('eventInbox.home.filters')}
                {eventNumber
                  ? ` · E${eventNumber}`
                  : filtered && ` · ${visibleItems.length}/${tabItems.length}`}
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
                    onFocus={() => setFiltersOpen(true)}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (inboxNumber(value)) {
                        selectEventById(undefined);
                        setActionError(null);
                      }
                      setFiltersOpen(true);
                      setRecordsOpen(false);
                      setSearchQuery(value);
                    }}
                    aria-label={t('eventInbox.searchPlaceholder')}
                    placeholder={`E123 · ${t('eventInbox.searchPlaceholder')}`}
                    className={styles.searchInput}
                    data-testid="event-inbox-search"
                  />
                </div>
                {!eventNumber &&
                (workspaceOptions.cwds.length > 1 ||
                  workspaceOptions.hasStandalone) ? (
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

              {!eventNumber && (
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
              )}
            </details>
            {!eventNumber && (
              <InboxLocalActions
                actions={local}
                resolved={activeTab === 'resolved'}
                onClear={() => dismissUndoToast()}
              />
            )}
          </div>

          {!eventNumber && actionError && !selectedItem ? (
            <div className={styles.inlineActionError} role="alert">
              {actionError}
            </div>
          ) : null}

          <div className={styles.list} data-testid="event-inbox-list">
            {eventNumber ? (
              <div className="text-xs text-muted-foreground">
                {t('eventInbox.number.readOnly')}
              </div>
            ) : (
              !searchQuery.trim() && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-expanded={recordsOpen}
                  onClick={() => {
                    if (!recordsOpen) setFiltersOpen(true);
                    setRecordsOpen(!recordsOpen);
                  }}
                >
                  {t('eventInbox.number.title')}
                </Button>
              )
            )}
            {(eventNumber || recordsOpen) && (
              <InboxRecords
                key={JSON.stringify([scope, eventNumber, recoveryRevision])}
                client={workspace.client}
                number={eventNumber}
                workspaceIds={lockedWorkspaceIds}
                allowLink={allowNumberLink}
              />
            )}
            {!eventNumber && snapshotFailure && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-xs"
                role="status"
                data-testid="event-inbox-snapshot-failure"
              >
                <span>{t('eventInbox.home.loadFailed')}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={handleRetryDecisions}
                >
                  {t('eventInbox.scheduler.retry')}
                </Button>
              </div>
            )}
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
            {eventNumber ? null : loading && sessionsByIdentity.size === 0 ? (
              <div className={styles.emptyState}>
                <Spinner />
              </div>
            ) : visibleItems.length === 0 ? (
              eventNumber ||
              recordsOpen ||
              (snapshotFailure && !filtered) ? null : (
                <div
                  className={styles.emptyState}
                  data-testid="event-inbox-empty"
                >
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
              )
            ) : (
              (() => {
                const renderList = (items: readonly EventInboxItem[]) => (
                  <EventInboxMergedList
                    items={items}
                    isResolvedTab={activeTab === 'resolved'}
                    busy={actionBusy || mergedCleanupArchive.busy}
                    canArchiveItem={(item) =>
                      Boolean(item.card && batch.caps(item.card)?.archive)
                    }
                    onAckAll={(items) => acknowledgeItems(items, true)}
                    onBatchArchive={mergedCleanupArchive.requestBatch}
                    renderItem={(item) => {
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
                      const prAttentionEvidence =
                        item.kind === 'pr_attention'
                          ? prAttentionReasonsForDisplay(item, t)
                          : [];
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
                              {!isResolvedTab && batch.checkbox(item)}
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
                          {prAttentionEvidence.length > 0 ? (
                            <div
                              className={styles.cardAttentionEvidence}
                              data-testid="event-inbox-card-pr-attention-evidence"
                            >
                              {prAttentionEvidence[0]}
                            </div>
                          ) : null}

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
                                <InboxPrCounts
                                  card={card}
                                  relations={relations}
                                />
                              ) : null}
                            </div>

                            {resolvedReason === 'acked' &&
                              local.restoreButton(item, () =>
                                dismissUndoToast(),
                              )}
                            {!isResolvedTab ? (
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
                                      void handleSessionMutation(
                                        item,
                                        'release',
                                      )
                                    }
                                    data-testid="event-inbox-card-release"
                                  >
                                    <PowerOffIcon
                                      size={11}
                                      aria-hidden="true"
                                    />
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
                                      void handleSessionMutation(
                                        item,
                                        'archive',
                                      )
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
                                    aria-label={`${
                                      item.kind === 'pr_attention'
                                        ? t('eventInbox.prAttention.handled')
                                        : t('eventInbox.side.ack')
                                    } ${headline}`}
                                    title={
                                      item.kind === 'pr_attention'
                                        ? t(
                                            'eventInbox.prAttention.handledHint',
                                          )
                                        : t('eventInbox.side.ackHint')
                                    }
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
                );
                return (
                  <>
                    {attentionGroups.map((group) => (
                      <section
                        key={group.bucket}
                        aria-label={t(`eventInbox.group.${group.bucket}`)}
                        data-testid={`event-inbox-group-${group.bucket}`}
                      >
                        <h3 className={styles.inboxGroupHeading}>
                          {t(`eventInbox.group.${group.bucket}`)}
                          <span>{group.items.length}</span>
                        </h3>
                        {renderList(group.items)}
                      </section>
                    ))}
                  </>
                );
              })()
            )}
          </div>
        </div>
        {!showSideOverlay ? (
          <InboxUndoToast
            entry={undoToast}
            enabled={!showingAgent && !eventNumber}
            onDismiss={dismissUndoToast}
          />
        ) : null}
      </div>

      {!eventNumber && batch.dialog}
      {!eventNumber && mergedCleanupArchive.dialog}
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
            {eventNumber ? (
              <div
                className={styles.placeholder}
                data-testid="event-inbox-number-placeholder"
              >
                <InboxIcon size={32} aria-hidden="true" />
                <h3 className={styles.placeholderTitle}>
                  {t('eventInbox.number.readOnly')}
                </h3>
              </div>
            ) : selectedItem ? (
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
                narrow={false}
                navigation={navigation}
                actionCapabilities={batch.caps(selectedItem.card)}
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
            narrow
            navigation={navigation}
            actionCapabilities={batch.caps(selectedItem.card)}
            actionBusy={actionBusy}
            actionError={actionError}
            banner={
              <InboxUndoToast
                entry={undoToast}
                enabled={!showingAgent && !eventNumber}
                onDismiss={dismissUndoToast}
              />
            }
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
