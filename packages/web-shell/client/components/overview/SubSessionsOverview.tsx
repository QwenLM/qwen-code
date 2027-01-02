/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
  SendToSubSessionRequest,
} from '@qwen-code/sdk/daemon';
import {
  useActions,
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  FolderIcon,
  LayersIcon,
  PanelRightIcon,
  SendIcon,
  SquareIcon,
} from 'lucide-react';
import {
  SESSION_SUB_SESSION_SEND_DAEMON_FEATURE,
  SESSION_SUB_SESSION_SEND_FEATURE,
} from '../../constants/sessions';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { workspaceBasename } from '../../utils/workspace';
import { PrQuickSignalBadge } from '../monitor/PrQuickSignalBadge';
import { derivePrQuickSignal } from '../monitor/live-monitor-model';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Label } from '../ui/label';
import { Textarea } from '../ui/textarea';
import {
  executeSessionControlBatch,
  type OverviewControlTarget,
} from './overview-actions';
import {
  getSessionIdentity,
  openSessionContext,
  type SessionCard,
} from './overview-model';
import {
  buildSubSessionFollowUpRequest,
  buildSubSessionRows,
  collectActiveSubSessionParentKeys,
  collectSubSessionTaskLookupPlan,
  countSubSessionFilters,
  filterSubSessionRowsBySearch,
  filteredSubSessionRows,
  getSubSessionFollowUpAvailability,
  getSubSessionParentTaskKey,
  groupSubSessionRows,
  SUB_SESSIONS_FILTERS,
  type SubSessionTaskSnapshots,
  type SubSessionFollowUpBlockedReason,
  type SubSessionFollowUpPolicy,
  type SubSessionRow,
  type SubSessionsFilter,
  type SubSessionTaskState,
  type SubSessionTaskUnknownReason,
} from './sub-sessions-overview-model';
import { useSubSessionParentTasks } from './use-sub-session-parent-tasks';
import { sendFollowUpBatch } from './sub-session-follow-up-batch';
import styles from './SubSessionsOverview.module.css';

export interface SubSessionOpenTarget {
  sessionId: string;
  workspaceCwd: string;
  label: string;
  daemonLink?: string;
  workspaceId?: string;
  workspaceGeneration?: string;
}

export interface SubSessionOpenOptions {
  onOpened?: () => void;
  isCurrent?: () => boolean;
}

export interface SubSessionsOverviewProps {
  parentScope?: {
    workspaceCwd: string;
    sessionId: string;
    tasks: readonly DaemonSessionSubSessionTaskStatus[];
    refresh: () => void;
  };
  cards: readonly SessionCard[];
  excludedWorkspaceCwds: ReadonlySet<string>;
  workspaceOptions: readonly { cwd: string; label: string }[];
  searchQuery: string;
  workspaceCwd?: string;
  catalogSummaries?: ReadonlyMap<string, DaemonSessionSummary>;
  catalogLoading?: boolean;
  catalogError?: string;
  catalogUnsettledWorkspaces?: readonly string[];
  canCancelCard: (card: SessionCard) => boolean;
  isCurrentCard: (card: SessionCard) => boolean;
  onOpenLocalSession: (card: SessionCard) => void;
  onOpenInPanel?: (target: SubSessionOpenTarget) => void;
  onRestoreWorktree?: (card: SessionCard) => void;
  restoringIds?: ReadonlySet<string>;
  onRefreshCatalog?: () => Promise<unknown> | unknown;
  onRefreshWorkspace?: (workspaceCwd: string) => void;
  refreshVersion?: number;
}

const NO_CARDS: readonly SessionCard[] = [];

interface BatchResultItem {
  key: string;
  label: string;
  status: 'queued' | 'sending' | 'success' | 'failure' | 'unknown' | 'unsent';
  error?: string;
}

export type { BatchResultItem };

interface BatchResult {
  action: 'followUp' | 'stop';
  items: BatchResultItem[];
}

function formatBatchAnnouncement(
  items: readonly BatchResultItem[],
  itemText: (item: BatchResultItem) => string,
  moreText: (count: number) => string,
  unsentText: (count: number) => string,
): string {
  const notable = items.filter(
    (item) => item.status === 'failure' || item.status === 'unknown',
  );
  const shown = notable.slice(0, 5);
  const parts = shown.map((item) => {
    const chars = Array.from(itemText(item));
    return chars.length > 240
      ? `${chars.slice(0, 239).join('')}…`
      : chars.join('');
  });
  if (notable.length > shown.length) {
    parts.push(moreText(notable.length - shown.length));
  }
  const unsent = items.filter((item) => item.status === 'unsent').length;
  if (unsent > 0) {
    parts.push(unsentText(unsent));
  }
  return parts.join('; ');
}

const TASK_UNKNOWN_REASON_KEY: Record<SubSessionTaskUnknownReason, string> = {
  unsupported: 'sessionsOverview.subSessions.reason.unsupported',
  loading: 'sessionsOverview.subSessions.reason.loading',
  budget: 'sessionsOverview.subSessions.reason.budget',
  unavailable: 'sessionsOverview.subSessions.reason.unavailable',
  'not-recorded': 'sessionsOverview.subSessions.reason.notRecorded',
  'ambiguous-parent': 'sessionsOverview.subSessions.reason.ambiguousParent',
  'contact-lost': 'sessionsOverview.subSessions.reason.contactLost',
};

const TASK_TRACKING_KEY: Record<
  NonNullable<DaemonSessionSubSessionTaskStatus['trackingStatus']>,
  string
> = {
  'no-progress': 'sessionsOverview.subSessions.tracking.noProgress',
  'lost-contact': 'sessionsOverview.subSessions.tracking.lostContact',
};

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  const fallback = String(error ?? '').trim();
  return fallback || 'Unknown error';
}

function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

function blockedReasonKey(reason: SubSessionFollowUpBlockedReason): string {
  switch (reason) {
    case 'capability-missing':
      return 'sessionsOverview.subSessions.blocked.capabilityMissing';
    case 'linked-capability-missing':
      return 'sessionsOverview.subSessions.blocked.linkedCapabilityMissing';
    case 'no-caller-session':
      return 'sessionsOverview.subSessions.blocked.noCallerSession';
    case 'workspace-locked':
      return 'sessionsOverview.subSessions.blocked.workspaceLocked';
    case 'self-target':
      return 'sessionsOverview.subSessions.blocked.selfTarget';
    case 'remote-unavailable':
      return 'sessionsOverview.subSessions.blocked.remoteUnavailable';
    case 'session-unavailable':
      return 'sessionsOverview.subSessions.blocked.sessionUnavailable';
  }
}

function sessionStatusToneClass(
  status: SubSessionRow['sessionStatus'],
): string {
  switch (status) {
    case 'needsApproval':
    case 'askUserQuestion':
      return styles.badgeWarning;
    case 'error':
      return styles.badgeError;
    case 'running':
      return styles.badgeInfo;
    case 'idle':
      return styles.badgeMuted;
    case 'unknown':
      return styles.badgeUnknown;
  }
}

function taskToneClass(task: SubSessionTaskState): string {
  switch (task.kind) {
    case 'waiting':
      return styles.badgeWarning;
    case 'running':
      return styles.badgeInfo;
    case 'completed':
      return styles.badgeSuccess;
    case 'failed':
      return styles.badgeError;
    case 'interrupted':
      return styles.badgeWarning;
    case 'cancelled':
      return styles.badgeMuted;
    case 'unknown':
      return styles.badgeUnknown;
  }
}

export function SubSessionsOverview({
  parentScope,
  cards,
  excludedWorkspaceCwds,
  workspaceOptions,
  searchQuery,
  workspaceCwd,
  catalogSummaries,
  catalogLoading = false,
  catalogError,
  catalogUnsettledWorkspaces,
  canCancelCard,
  isCurrentCard,
  onOpenLocalSession,
  onOpenInPanel,
  onRestoreWorktree,
  restoringIds,
  onRefreshCatalog,
  onRefreshWorkspace,
  refreshVersion = 0,
}: SubSessionsOverviewProps) {
  const { t } = useI18n();
  const connection = useConnection();
  const workspace = useWorkspace();
  const actions = useActions();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [filter, setFilter] = useState<SubSessionsFilter>('all');
  const [selection, setSelection] = useState(
    () => new Map<string, 'manual' | 'retry'>(),
  );
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [followUpPrompt, setFollowUpPrompt] = useState('');
  const [pendingStopRows, setPendingStopRows] = useState<
    SubSessionRow[] | null
  >(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchResult, setBatchResult] = useState<BatchResult | null>(null);
  const [dismissedResult, setDismissedResult] = useState<BatchResult | null>(
    null,
  );
  const batchBusyRef = useRef(false);
  batchBusyRef.current = batchBusy;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const followUpPromptId = useId();
  const selectionCountId = useId();
  const activeFollowUp = useRef<{
    controller: AbortController;
    dismissed: boolean;
  } | null>(null);
  const activeStopRef = useRef<object | null>(null);
  const lastKnownRowWorkspacesRef = useRef(new Map<string, string>());
  const deferredSelectionResetRef = useRef<Set<string> | null>(null);
  const hadStopButtonRef = useRef(false);
  const pendingResultsFocusRef = useRef(false);
  const batchBarRef = useRef<HTMLDivElement>(null);
  const resultsPanelRef = useRef<HTMLDivElement>(null);

  const discoveryCards = parentScope ? NO_CARDS : cards;
  const plan = useMemo(
    () =>
      collectSubSessionTaskLookupPlan(
        discoveryCards,
        excludedWorkspaceCwds,
        undefined,
        workspaceCwd,
      ),
    [discoveryCards, excludedWorkspaceCwds, workspaceCwd],
  );
  const activeParentKeys = useMemo(
    () =>
      collectActiveSubSessionParentKeys(
        discoveryCards,
        excludedWorkspaceCwds,
        workspaceCwd,
      ),
    [discoveryCards, excludedWorkspaceCwds, workspaceCwd],
  );
  const connectionFeatures = connection.capabilities?.features;
  const workspaceFeatures = workspace.capabilities?.features;
  const client = workspace.client;
  const {
    snapshots: discovered,
    unsupported,
    refresh,
  } = useSubSessionParentTasks({
    client,
    parents: plan.parents,
    activeParentKeys,
    refreshVersion,
  });

  const refreshParentTasks = parentScope?.refresh ?? refresh;
  const parentKey =
    parentScope &&
    getSubSessionParentTaskKey(parentScope.workspaceCwd, parentScope.sessionId);
  const tasks = parentScope?.tasks;
  const snapshots = useMemo<SubSessionTaskSnapshots>(
    () =>
      parentKey
        ? new Map([[parentKey, { state: 'ready', tasks }]])
        : discovered,
    [discovered, parentKey, tasks],
  );
  const rows = useMemo(() => {
    const all = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds,
      ...(workspaceCwd !== undefined
        ? { lockedWorkspaceCwd: workspaceCwd }
        : {}),
      snapshots,
      unsupported,
      plan,
      catalogSummaries,
    });
    return parentKey
      ? all.filter((row) => row.task.task && row.parent.key === parentKey)
      : all;
  }, [
    cards,
    catalogSummaries,
    excludedWorkspaceCwds,
    parentKey,
    plan,
    snapshots,
    unsupported,
    workspaceCwd,
  ]);
  const knownRowKeys = useMemo(() => {
    const all = buildSubSessionRows({
      cards,
      excludedWorkspaceCwds: new Set<string>(),
      snapshots,
      unsupported,
      plan,
      catalogSummaries,
    });
    const scoped = parentKey
      ? all.filter((row) => row.task.task && row.parent.key === parentKey)
      : all;
    const known = new Map<string, string>();
    for (const row of scoped) known.set(row.key, row.workspaceCwd);
    for (const [key, workspaceCwd] of lastKnownRowWorkspacesRef.current) {
      if (!known.has(key) && excludedWorkspaceCwds.has(workspaceCwd)) {
        known.set(key, workspaceCwd);
      }
    }
    lastKnownRowWorkspacesRef.current = known;
    return new Set(known.keys());
  }, [
    cards,
    catalogSummaries,
    excludedWorkspaceCwds,
    parentKey,
    plan,
    snapshots,
    unsupported,
  ]);
  const searchedRows = useMemo(
    () => filterSubSessionRowsBySearch(rows, searchQuery),
    [rows, searchQuery],
  );
  const filterCounts = useMemo(
    () => countSubSessionFilters(searchedRows),
    [searchedRows],
  );
  const visibleRows = useMemo(
    () => filteredSubSessionRows(searchedRows, filter),
    [filter, searchedRows],
  );
  const groups = useMemo(() => groupSubSessionRows(visibleRows), [visibleRows]);

  const workspaceScopeKey = `${workspaceCwd ?? ''}\u0000${[
    ...excludedWorkspaceCwds,
  ]
    .sort()
    .join('\u0000')}`;
  useEffect(() => {
    if (activeFollowUp.current || batchBusyRef.current) {
      const pending = deferredSelectionResetRef.current ?? new Set<string>();
      for (const [key, kind] of selectionRef.current) {
        if (kind === 'manual') pending.add(key);
      }
      deferredSelectionResetRef.current = pending;
      return;
    }
    deferredSelectionResetRef.current = null;
    setSelection((previous) => {
      if (previous.size === 0) return previous;
      const next = new Map(
        [...previous].filter(([, kind]) => kind === 'retry'),
      );
      return next.size === previous.size ? previous : next;
    });
    setFollowUpOpen(false);
    setPendingStopRows(null);
  }, [searchQuery, filter, workspaceScopeKey]);
  useEffect(() => {
    const parentTasksUnavailable =
      Boolean(parentKey) &&
      !(connectionFeatures ?? []).includes(SESSION_SUB_SESSION_SEND_FEATURE);
    if (
      activeFollowUp.current ||
      batchBusy ||
      connection.status !== 'connected' ||
      parentTasksUnavailable
    ) {
      return;
    }
    setSelection((previous) => {
      if (previous.size === 0) return previous;
      const present = new Set(rows.map((row) => row.key));
      const next = new Map(
        [...previous].filter(([key, kind]) =>
          kind === 'retry' ? knownRowKeys.has(key) : present.has(key),
        ),
      );
      return next.size === previous.size ? previous : next;
    });
  }, [
    batchBusy,
    connection.status,
    connectionFeatures,
    knownRowKeys,
    parentKey,
    rows,
  ]);
  useLayoutEffect(() => {
    const pendingSelectionReset = deferredSelectionResetRef.current;
    if (batchBusy || activeFollowUp.current || !pendingSelectionReset) {
      return;
    }
    deferredSelectionResetRef.current = null;
    setSelection((previous) => {
      if (previous.size === 0) return previous;
      const next = new Map(
        [...previous].filter(
          ([key, kind]) => kind === 'retry' || !pendingSelectionReset.has(key),
        ),
      );
      return next.size === previous.size ? previous : next;
    });
    setFollowUpOpen(false);
    setPendingStopRows(null);
  }, [batchBusy]);

  const followUpPolicy = useMemo<SubSessionFollowUpPolicy>(() => {
    const featureList = connectionFeatures ?? workspaceFeatures ?? [];
    const sendSupported =
      featureList.includes(SESSION_SUB_SESSION_SEND_FEATURE) &&
      typeof client?.sendToSubSession === 'function';
    const sendDaemonSupported =
      sendSupported &&
      client?.supportsLinkedSubSessionSend === true &&
      featureList.includes(SESSION_SUB_SESSION_SEND_DAEMON_FEATURE);
    return {
      sendSupported,
      sendDaemonSupported,
      connected: connection.status === 'connected',
      callerSessionId: connection.sessionId,
      callerWorkspaceCwd: connection.workspaceCwd,
      lockedWorkspaceCwd: workspaceCwd,
    };
  }, [
    client,
    connection.sessionId,
    connection.status,
    connection.workspaceCwd,
    connectionFeatures,
    workspaceCwd,
    workspaceFeatures,
  ]);
  const abortQueuedFollowUps = () => {
    activeFollowUp.current?.controller.abort();
    resultsPanelRef.current?.focus({ preventScroll: true });
  };
  const dismissResults = () => {
    if (activeFollowUp.current) activeFollowUp.current.dismissed = true;
    setBatchResult(null);
    batchBarRef.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    setBatchResult(null);
    setDismissedResult(null);
    setSelection(new Map());
    setFollowUpOpen(false);
    setFollowUpPrompt('');
    setPendingStopRows(null);
    pendingResultsFocusRef.current = false;
    deferredSelectionResetRef.current = null;
    return () => {
      const batch = activeFollowUp.current;
      const hadStop = activeStopRef.current !== null;
      activeStopRef.current = null;
      if (batch) {
        activeFollowUp.current = null;
        batch.controller.abort();
      }
      if (batch || hadStop) setBatchBusy(false);
    };
  }, [
    client,
    connection.clientId,
    followUpPolicy.callerSessionId,
    followUpPolicy.callerWorkspaceCwd,
    parentKey,
    workspaceCwd,
  ]);
  const cancelCurrentAction = actions.cancel;

  const canStopRow = useCallback(
    (row: SubSessionRow) =>
      Boolean(row.card && !row.daemonLink && canCancelCard(row.card)),
    [canCancelCard],
  );

  const selectedRows = useMemo(
    () => visibleRows.filter((row) => selection.has(row.key)),
    [selection, visibleRows],
  );
  const eligibleFollowUpRows = selectedRows.filter(
    (row) => getSubSessionFollowUpAvailability(row, followUpPolicy).available,
  );
  const eligibleStopRows = selectedRows.filter(canStopRow);
  const blockedFollowUpCount =
    selectedRows.length - eligibleFollowUpRows.length;
  const firstBlockedFollowUp = selectedRows
    .map((row) => getSubSessionFollowUpAvailability(row, followUpPolicy))
    .find((availability) => !availability.available);

  const snapshotErrorCount = useMemo(
    () =>
      [...snapshots.values()].filter((snapshot) => snapshot.state === 'error')
        .length,
    [snapshots],
  );
  const budgetExcludedCount = plan.budgetExcludedParentKeys.size;

  const workspaceLabelFor = useCallback(
    (cwd: string) =>
      workspaceOptions.find((option) => option.cwd === cwd)?.label ??
      workspaceBasename(cwd),
    [workspaceOptions],
  );

  const taskLabelFor = useCallback(
    (task: SubSessionTaskState): string => {
      switch (task.kind) {
        case 'running':
          return t('tasks.running');
        case 'waiting':
          return t('tasks.waitingForInput');
        case 'completed':
          return t('tasks.completed');
        case 'failed':
          return t('tasks.failed');
        case 'interrupted':
          return t('restartRecovery.interrupted');
        case 'cancelled':
          return t('tasks.cancelled');
        case 'unknown':
          return task.unknownReason
            ? t('sessionsOverview.subSessions.taskUnknownWithReason', {
                details: t(TASK_UNKNOWN_REASON_KEY[task.unknownReason]),
              })
            : t('sessionsOverview.subSessions.unknown');
      }
    },
    [t],
  );

  const sessionStatusLabelFor = useCallback(
    (status: SubSessionRow['sessionStatus']): string =>
      status === 'unknown'
        ? t('sessionsOverview.subSessions.unknown')
        : t(`sessionsOverview.status.${status}`),
    [t],
  );

  const canOpenRow = useCallback(
    (row: SubSessionRow) => {
      if (row.daemonLink && workspaceCwd) return false;
      if (parentScope && !row.daemonLink && !row.card) {
        const workspaceUnsettled = catalogUnsettledWorkspaces
          ? catalogUnsettledWorkspaces.includes(row.workspaceCwd)
          : catalogLoading || Boolean(catalogError);
        return Boolean(onOpenInPanel) && !workspaceUnsettled;
      }
      return Boolean(row.card && !row.daemonLink) || Boolean(onOpenInPanel);
    },
    [
      catalogError,
      catalogLoading,
      catalogUnsettledWorkspaces,
      onOpenInPanel,
      parentScope,
      workspaceCwd,
    ],
  );

  const openRow = useCallback(
    (row: SubSessionRow) => {
      if (row.daemonLink && workspaceCwd) return;
      if (row.card && !row.daemonLink && (!parentScope || !onOpenInPanel)) {
        onOpenLocalSession(row.card);
        return;
      }
      if (onOpenInPanel) {
        onOpenInPanel({
          sessionId: row.sessionId,
          workspaceCwd: row.workspaceCwd,
          label: row.label,
          ...(row.daemonLink ? { daemonLink: row.daemonLink } : {}),
          ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
          ...(row.workspaceGeneration
            ? { workspaceGeneration: row.workspaceGeneration }
            : {}),
        });
      }
    },
    [onOpenInPanel, onOpenLocalSession, parentScope, workspaceCwd],
  );

  const toggleRowSelection = useCallback((rowKey: string, checked: boolean) => {
    setSelection((previous) => {
      const next = new Map(previous);
      if (checked) next.set(rowKey, 'manual');
      else next.delete(rowKey);
      return next;
    });
    if (checked) deferredSelectionResetRef.current?.delete(rowKey);
  }, []);

  const toggleAll = useCallback(
    (checked: boolean) => {
      if (checked) {
        for (const row of visibleRows) {
          deferredSelectionResetRef.current?.delete(row.key);
        }
      }
      setSelection((previous) => {
        if (!checked) return new Map();
        const next = new Map(previous);
        for (const row of visibleRows) {
          if (!next.has(row.key)) next.set(row.key, 'manual');
        }
        return next;
      });
    },
    [visibleRows],
  );

  const batchItemText = useCallback(
    (action: BatchResult['action'], item: BatchResultItem): string => {
      if (item.status === 'success') {
        return t(
          action === 'stop'
            ? 'sessionsOverview.subSessions.stopSucceeded'
            : 'sessionsOverview.subSessions.followUpSucceeded',
        );
      }
      if (item.status === 'failure') {
        return t('sessionsOverview.subSessions.resultFailed', {
          details: item.error ?? '',
        });
      }
      return `${t(`sessionsOverview.subSessions.delivery.${item.status}`)}${
        item.error ? ` ${item.error}` : ''
      }`;
    },
    [t],
  );
  const formatAnnouncement = useCallback(
    (items: readonly BatchResultItem[], action: BatchResult['action']) =>
      formatBatchAnnouncement(
        items,
        (item) => `${item.label}: ${batchItemText(action, item)}`,
        (count) =>
          t('sessionsOverview.subSessions.batchResultsMore', { count }),
        (count) =>
          t('sessionsOverview.subSessions.batchResultsUnsent', { count }),
      ),
    [batchItemText, t],
  );

  const confirmFollowUp = useCallback(() => {
    const prompt = followUpPrompt.trim();
    const callerSessionId = followUpPolicy.callerSessionId;
    if (
      !prompt ||
      batchBusy ||
      activeFollowUp.current ||
      !callerSessionId ||
      !client ||
      typeof client.sendToSubSession !== 'function'
    ) {
      return;
    }
    const targets: Array<{
      row: SubSessionRow;
      request: SendToSubSessionRequest;
    }> = [];
    for (const row of selectedRows) {
      const request = buildSubSessionFollowUpRequest(
        row,
        followUpPolicy,
        prompt,
      );
      if (request) targets.push({ row, request });
    }
    if (targets.length === 0) return;
    pendingResultsFocusRef.current = true;
    setDismissedResult(null);
    setFollowUpOpen(false);
    setFollowUpPrompt('');
    setBatchBusy(true);
    const batch = { controller: new AbortController(), dismissed: false };
    activeFollowUp.current = batch;
    const clientId = connection.clientId;
    void (async () => {
      try {
        const items = await sendFollowUpBatch(
          targets,
          (request) =>
            client.sendToSubSession(callerSessionId, request, clientId),
          batch.controller.signal,
          (progress) => {
            if (activeFollowUp.current === batch && !batch.dismissed)
              setBatchResult({ action: 'followUp', items: progress });
          },
        );
        if (activeFollowUp.current !== batch) return;
        if (batch.dismissed) {
          setDismissedResult({ action: 'followUp', items });
        }
        setSelection((previous) => {
          const next = new Map(previous);
          for (const item of items) {
            if (!next.has(item.key)) continue;
            if (item.status === 'failure') next.set(item.key, 'retry');
            else next.delete(item.key);
          }
          return next;
        });
        const workspaces = new Set<string>();
        targets.forEach(({ row }, index) => {
          if (!row.daemonLink && items[index]!.status === 'success')
            workspaces.add(row.workspaceCwd);
        });
        for (const cwd of workspaces) onRefreshWorkspace?.(cwd);
        await Promise.resolve()
          .then(() => {
            if (activeFollowUp.current === batch) return onRefreshCatalog?.();
          })
          .catch(() => undefined);
        if (activeFollowUp.current === batch) refreshParentTasks();
      } finally {
        if (activeFollowUp.current === batch) {
          activeFollowUp.current = null;
          setBatchBusy(false);
        }
      }
    })();
  }, [
    batchBusy,
    client,
    connection.clientId,
    followUpPolicy,
    followUpPrompt,
    onRefreshCatalog,
    onRefreshWorkspace,
    refreshParentTasks,
    selectedRows,
  ]);

  const confirmStop = useCallback(() => {
    const targetRows = pendingStopRows;
    if (
      !targetRows ||
      targetRows.length === 0 ||
      batchBusy ||
      activeStopRef.current
    ) {
      return;
    }
    const stoppableRows = targetRows.filter(
      (row): row is SubSessionRow & { card: SessionCard } =>
        Boolean(row.card && !row.daemonLink),
    );
    setPendingStopRows(null);
    if (stoppableRows.length === 0) return;
    pendingResultsFocusRef.current = true;
    setDismissedResult(null);
    setBatchResult(null);
    setBatchBusy(true);
    const stopBatch = {};
    activeStopRef.current = stopBatch;
    const isActiveStop = () =>
      mountedRef.current && activeStopRef.current === stopBatch;
    const controlTargets: OverviewControlTarget[] = stoppableRows.map((row) => {
      const card = row.card;
      const isStandalone = Boolean(openSessionContext(card));
      return {
        card,
        isCurrent: isCurrentCard(card),
        isStandalone,
        ownerCwd: isStandalone
          ? undefined
          : card.workspaceCwd || connection.workspaceCwd,
      };
    });
    void (async () => {
      try {
        const result = await executeSessionControlBatch(
          controlTargets,
          'cancel',
          {
            currentClientId: connection.clientId,
            cancelCurrentSession:
              typeof cancelCurrentAction === 'function'
                ? () => cancelCurrentAction()
                : undefined,
            cancelSession:
              typeof client?.cancel === 'function'
                ? (sessionId, clientId) => client.cancel(sessionId, clientId)
                : undefined,
            onRefreshWorkspace: (cwd) => {
              if (isActiveStop()) onRefreshWorkspace?.(cwd);
            },
            onRefreshStandalone: () => {
              void Promise.resolve()
                .then(() => {
                  if (!isActiveStop()) return;
                  return onRefreshCatalog?.();
                })
                .catch(() => undefined);
            },
          },
        );
        if (!isActiveStop()) return;
        const items: BatchResultItem[] = stoppableRows.map((row) => {
          const identity = getSessionIdentity(row.card);
          const failure = result.failures.find(
            (entry) => entry.identity === identity,
          );
          return failure
            ? {
                key: row.key,
                label: row.label,
                status: 'failure',
                error: failure.error,
              }
            : { key: row.key, label: row.label, status: 'success' };
        });
        setBatchResult({ action: 'stop', items });
        const succeededKeys = new Set(
          items
            .filter((item) => item.status === 'success')
            .map((item) => item.key),
        );
        if (succeededKeys.size > 0) {
          setSelection((previous) => {
            const next = new Map(previous);
            for (const key of succeededKeys) next.delete(key);
            return next;
          });
        }
        await Promise.resolve()
          .then(() => {
            if (isActiveStop()) return onRefreshCatalog?.();
          })
          .catch(() => undefined);
        if (isActiveStop()) refreshParentTasks();
      } catch (error) {
        if (!isActiveStop()) return;
        const message = errorMessage(error);
        setBatchResult({
          action: 'stop',
          items: stoppableRows.map((row) => ({
            key: row.key,
            label: row.label,
            status: 'failure',
            error: message,
          })),
        });
      } finally {
        if (activeStopRef.current === stopBatch) {
          activeStopRef.current = null;
          if (mountedRef.current) setBatchBusy(false);
        }
      }
    })();
  }, [
    batchBusy,
    cancelCurrentAction,
    client,
    connection.clientId,
    connection.workspaceCwd,
    isCurrentCard,
    onRefreshCatalog,
    onRefreshWorkspace,
    pendingStopRows,
    refreshParentTasks,
  ]);

  const followUpTitle =
    selectedRows.length === 0
      ? t('sessionsOverview.subSessions.followUpHint')
      : eligibleFollowUpRows.length === 0 &&
          firstBlockedFollowUp &&
          !firstBlockedFollowUp.available
        ? t(blockedReasonKey(firstBlockedFollowUp.reason))
        : t('sessionsOverview.subSessions.followUpHint');
  const stopTitle =
    selectedRows.length === 0 || eligibleStopRows.length > 0
      ? t('sessionsOverview.subSessions.stopHint')
      : t(
          selectedRows[0]!.daemonLink
            ? 'sessionsOverview.subSessions.blocked.stopRemote'
            : 'sessionsOverview.subSessions.blocked.stopUnavailable',
        );
  const blockedNotes: string[] = [];
  if (
    selectedRows.length > 0 &&
    eligibleFollowUpRows.length === 0 &&
    firstBlockedFollowUp &&
    !firstBlockedFollowUp.available
  ) {
    blockedNotes.push(t(blockedReasonKey(firstBlockedFollowUp.reason)));
  }
  if (selectedRows.length > 0 && eligibleStopRows.length === 0) {
    blockedNotes.push(
      t(
        selectedRows[0]!.daemonLink
          ? 'sessionsOverview.subSessions.blocked.stopRemote'
          : 'sessionsOverview.subSessions.blocked.stopUnavailable',
      ),
    );
  }
  const uniqueBlockedNotes = [...new Set(blockedNotes)];

  const followUpLabel =
    eligibleFollowUpRows.length > 0
      ? t('sessionsOverview.subSessions.followUpCount', {
          count: eligibleFollowUpRows.length,
        })
      : t('sessionsOverview.subSessions.followUp');
  const stopLabel =
    eligibleStopRows.length > 0
      ? t('sessionsOverview.subSessions.stopCount', {
          count: eligibleStopRows.length,
        })
      : t('sessionsOverview.subSessions.stop');

  const allVisibleSelected =
    visibleRows.length > 0 && selectedRows.length === visibleRows.length;
  const someVisibleSelected =
    selectedRows.length > 0 && selectedRows.length < visibleRows.length;
  const hiddenSelected = selection.size - selectedRows.length;
  const hiddenOnlySelected = visibleRows.length === 0 && hiddenSelected > 0;
  const clearAllLabel =
    (allVisibleSelected || hiddenOnlySelected) && hiddenSelected > 0
      ? t('sessionsOverview.subSessions.clearAll', { count: hiddenSelected })
      : undefined;
  const hiddenSelectedCount =
    hiddenSelected > 0
      ? t('sessionsOverview.subSessions.selectedCountHidden', {
          count: selectedRows.length,
          hidden: hiddenSelected,
        })
      : undefined;
  const selectionSummary =
    clearAllLabel ??
    hiddenSelectedCount ??
    t('sessionsOverview.subSessions.selectedCount', {
      count: selectedRows.length,
    });
  const selectAllChecked = allVisibleSelected || hiddenOnlySelected;
  const selectAllName = selectAllChecked
    ? (clearAllLabel ?? t('sessionsOverview.subSessions.clearAllAction'))
    : t('sessionsOverview.subSessions.selectAll');
  const selectAllDescriptionId =
    !clearAllLabel && (selectedRows.length > 0 || hiddenSelected > 0)
      ? selectionCountId
      : undefined;

  const emptyMessage: string | undefined = (() => {
    if (!parentScope && catalogLoading && cards.length === 0) {
      return t('sessionsOverview.subSessions.loading');
    }
    if (rows.length === 0 && searchedRows.length === 0) {
      return !parentScope && catalogError && cards.length === 0
        ? `${t('sessionsOverview.loadFailed')}: ${catalogError}`
        : t('sessionsOverview.subSessions.empty');
    }
    if (visibleRows.length === 0) {
      return t('sessionsOverview.subSessions.noMatches');
    }
    return undefined;
  })();

  const resultSummaryCounts = batchResult
    ? {
        succeeded: batchResult.items.filter((item) => item.status === 'success')
          .length,
        total: batchResult.items.length,
        queued: batchResult.items.filter((item) => item.status === 'queued')
          .length,
        sending: batchResult.items.filter((item) => item.status === 'sending')
          .length,
      }
    : undefined;
  const completionAnnouncement = batchResult
    ? formatAnnouncement(batchResult.items, batchResult.action)
    : '';
  const dismissedAnnouncement = dismissedResult
    ? (() => {
        const summary = t('sessionsOverview.subSessions.batchResultsSummary', {
          succeeded: dismissedResult.items.filter(
            (item) => item.status === 'success',
          ).length,
          total: dismissedResult.items.length,
        });
        const details = formatAnnouncement(
          dismissedResult.items,
          dismissedResult.action,
        );
        return details ? `${summary} ${details}` : summary;
      })()
    : '';
  const hasStopControl = Boolean(
    batchResult?.action === 'followUp' &&
      resultSummaryCounts &&
      resultSummaryCounts.queued > 0,
  );
  useLayoutEffect(() => {
    if (
      hadStopButtonRef.current &&
      !hasStopControl &&
      (!document.activeElement || document.activeElement === document.body)
    ) {
      resultsPanelRef.current?.focus({ preventScroll: true });
    }
    hadStopButtonRef.current = hasStopControl;
  }, [hasStopControl]);
  useLayoutEffect(() => {
    if (!pendingResultsFocusRef.current || !batchResult) return;
    pendingResultsFocusRef.current = false;
    resultsPanelRef.current?.focus({ preventScroll: true });
  }, [batchResult]);

  return (
    <div className={styles.root} data-web-shell-subsessions>
      <div
        className="sr-only"
        role="status"
        data-web-shell-subsession-dismissed-announcement
      >
        {dismissedAnnouncement}
      </div>
      <div className={styles.controlsBar}>
        <div
          className={styles.filterBar}
          role="group"
          aria-label={t('sessionsOverview.statusFilter')}
        >
          {SUB_SESSIONS_FILTERS.map((option) => (
            <Button
              key={option}
              type="button"
              size="sm"
              variant={filter === option ? 'secondary' : 'ghost'}
              aria-pressed={filter === option}
              data-web-shell-subsession-filter={option}
              onClick={() => setFilter(option)}
            >
              {t(`sessionsOverview.filter.${option}`)}
              <span className={styles.filterCount}>{filterCounts[option]}</span>
            </Button>
          ))}
        </div>
      </div>

      {(unsupported ||
        snapshotErrorCount > 0 ||
        budgetExcludedCount > 0 ||
        plan.skippedDiscoveryCount > 0) && (
        <div className={styles.notices}>
          {unsupported && (
            <div
              className={cx(styles.notice, styles.noticeInfo)}
              role="status"
              data-web-shell-subsession-unsupported-notice
            >
              {t('sessionsOverview.subSessions.unsupportedNotice')}
            </div>
          )}
          {snapshotErrorCount > 0 && (
            <div
              className={styles.notice}
              role="alert"
              data-web-shell-subsession-unavailable-notice
            >
              {t('sessionsOverview.subSessions.unavailableNotice', {
                count: snapshotErrorCount,
              })}
            </div>
          )}
          {budgetExcludedCount > 0 && (
            <div
              className={styles.notice}
              role="status"
              data-web-shell-subsession-budget-notice
            >
              {t('sessionsOverview.subSessions.budgetNotice', {
                count: budgetExcludedCount,
              })}
            </div>
          )}
          {plan.skippedDiscoveryCount > 0 && (
            <div
              className={cx(styles.notice, styles.noticeInfo)}
              role="status"
              data-web-shell-subsession-scan-budget-notice
            >
              {t('sessionsOverview.subSessions.scanBudgetNotice', {
                count: plan.skippedDiscoveryCount,
              })}
            </div>
          )}
        </div>
      )}

      <div
        ref={batchBarRef}
        tabIndex={-1}
        className={styles.batchBar}
        role="region"
        aria-label={t('sessionsOverview.subSessions.batchBarLabel')}
      >
        <label className={styles.selectAll}>
          <Checkbox
            checked={
              allVisibleSelected ||
              hiddenOnlySelected ||
              (someVisibleSelected && 'indeterminate')
            }
            disabled={visibleRows.length === 0 && hiddenSelected === 0}
            onCheckedChange={(checked) => toggleAll(checked === true)}
            aria-label={selectAllName}
            aria-describedby={selectAllDescriptionId}
            data-web-shell-subsession-select-all
          />
          <span id={selectionCountId}>{selectionSummary}</span>
        </label>
        <div className={styles.batchActions}>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={eligibleFollowUpRows.length === 0 || batchBusy}
            title={followUpTitle}
            aria-label={followUpLabel}
            data-web-shell-subsession-batch-follow-up
            onClick={() => {
              setBatchResult(null);
              setFollowUpOpen(true);
            }}
          >
            <SendIcon data-icon="inline-start" />
            {followUpLabel}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={eligibleStopRows.length === 0 || batchBusy}
            title={stopTitle}
            aria-label={stopLabel}
            data-web-shell-subsession-batch-stop
            onClick={() => setPendingStopRows(eligibleStopRows)}
          >
            <SquareIcon data-icon="inline-start" />
            {stopLabel}
          </Button>
        </div>
        {uniqueBlockedNotes.length > 0 && (
          <div
            className={styles.blockedNote}
            role="status"
            data-web-shell-subsession-blocked-note
          >
            {uniqueBlockedNotes.join(' · ')}
          </div>
        )}
      </div>

      {batchResult && resultSummaryCounts && (
        <div
          ref={resultsPanelRef}
          role="region"
          aria-label={t('sessionsOverview.subSessions.batchResultsTitle')}
          tabIndex={-1}
          className={styles.resultsPanel}
          data-web-shell-subsession-batch-results={batchResult.action}
        >
          <div className={styles.resultsHeader}>
            <strong>
              {t('sessionsOverview.subSessions.batchResultsTitle')}
            </strong>
            <span className={styles.resultsSummary} role="status">
              {resultSummaryCounts.sending > 0
                ? t(
                    'sessionsOverview.subSessions.progress',
                    resultSummaryCounts,
                  )
                : t(
                    'sessionsOverview.subSessions.batchResultsSummary',
                    resultSummaryCounts,
                  )}
              {resultSummaryCounts.sending === 0 &&
                resultSummaryCounts.queued === 0 &&
                completionAnnouncement !== '' && (
                  <span className="sr-only">{` ${completionAnnouncement}`}</span>
                )}
            </span>
            {resultSummaryCounts.queued > 0 ? (
              <Button
                key="stopQueued"
                type="button"
                size="sm"
                variant="outline"
                onClick={abortQueuedFollowUps}
              >
                {t('sessionsOverview.subSessions.stopQueued')}
              </Button>
            ) : (
              <Button
                key="dismiss"
                type="button"
                size="sm"
                variant="ghost"
                onClick={dismissResults}
              >
                {t('sessionsOverview.subSessions.batchResultsDismiss')}
              </Button>
            )}
          </div>
          <ul className={styles.resultsList}>
            {batchResult.items.map((item) => (
              <li
                key={item.key}
                data-web-shell-subsession-batch-result={item.status}
                data-row-key={item.key}
              >
                <span className={styles.resultLabel}>{item.label}</span>
                <span className={styles.resultStatus}>
                  {batchItemText(batchResult.action, item)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {emptyMessage ? (
        <div className={styles.empty} data-web-shell-subsession-empty>
          <span>{emptyMessage}</span>
          {visibleRows.length === 0 &&
            searchedRows.length > 0 &&
            filter !== 'all' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setFilter('all')}
              >
                {t('sessionsOverview.subSessions.resetFilter')}
              </Button>
            )}
        </div>
      ) : (
        <div
          className={styles.groupList}
          role="list"
          aria-label={t('sessionsOverview.subSessions.listLabel')}
          data-web-shell-subsession-list
        >
          {groups.map((workspaceGroup) => (
            <section
              key={workspaceGroup.key}
              className={styles.workspaceGroup}
              aria-label={workspaceLabelFor(workspaceGroup.workspaceCwd)}
              data-web-shell-subsession-workspace={workspaceGroup.workspaceCwd}
              data-daemon-link={workspaceGroup.daemonLink}
            >
              <h3 className={styles.workspaceHeading}>
                <FolderIcon
                  className={styles.workspaceIcon}
                  aria-hidden="true"
                />
                <span>{workspaceLabelFor(workspaceGroup.workspaceCwd)}</span>
                {workspaceGroup.daemonLink && (
                  <span className={cx(styles.badge, styles.badgeMuted)}>
                    {workspaceGroup.daemonLink}
                  </span>
                )}
                <span className={styles.groupCount}>
                  {workspaceGroup.parentGroups.reduce(
                    (total, parentGroup) => total + parentGroup.rows.length,
                    0,
                  )}
                </span>
              </h3>
              {workspaceGroup.parentGroups.map((parentGroup) => {
                const parent = parentGroup.parent;
                const parentTitle =
                  parent.card?.label ??
                  parent.sessionId?.slice(0, 8) ??
                  t('sessionsOverview.subSessions.parentUnknown');
                const parentReason =
                  parent.kind === 'ambiguous'
                    ? t('sessionsOverview.subSessions.parentAmbiguous')
                    : parent.kind === 'missing'
                      ? t('sessionsOverview.subSessions.parentMissing')
                      : parent.kind === 'unknown'
                        ? t('sessionsOverview.subSessions.parentUnknown')
                        : undefined;
                const parentWorkspaceNote =
                  parent.kind === 'known' &&
                  parent.workspaceCwd &&
                  !workspaceGroup.daemonLink &&
                  parent.workspaceCwd !== workspaceGroup.workspaceCwd
                    ? t('sessionsOverview.subSessions.parentWorkspaceNote', {
                        name: workspaceLabelFor(parent.workspaceCwd),
                      })
                    : undefined;
                return (
                  <div
                    key={parentGroup.key}
                    className={styles.parentGroup}
                    data-web-shell-subsession-parent-group
                    data-parent-session-id={parent.sessionId}
                    data-parent-kind={parent.kind}
                  >
                    <div className={styles.parentHeading}>
                      <LayersIcon
                        className={styles.workspaceIcon}
                        aria-hidden="true"
                      />
                      <span
                        className={styles.parentTitle}
                        title={
                          parent.card
                            ? `${parent.card.label} (${parent.card.workspaceCwd})`
                            : parentTitle
                        }
                      >
                        {parentTitle}
                      </span>
                      {parentReason && (
                        <span
                          className={cx(styles.badge, styles.badgeWarning)}
                          title={parentReason}
                        >
                          {parentReason}
                        </span>
                      )}
                      {parentWorkspaceNote && (
                        <span className={styles.parentNote}>
                          {parentWorkspaceNote}
                        </span>
                      )}
                      <span className={styles.groupCount}>
                        {parentGroup.rows.length}
                      </span>
                    </div>
                    {parentGroup.rows.map((row) => {
                      const prSignal = derivePrQuickSignal(row.card?.prs);
                      const relativeTime = row.updatedAt
                        ? formatRelativeTime(row.updatedAt, t)
                        : '';
                      const removedCard =
                        parentScope &&
                        row.card?.worktree?.worktreeRemoved !== undefined
                          ? row.card
                          : undefined;
                      const restoring =
                        removedCard &&
                        restoringIds?.has(getSessionIdentity(removedCard));
                      const rowCanOpen = !removedCard && canOpenRow(row);
                      const rowCanStop = canStopRow(row);
                      const selected = selection.has(row.key);
                      const taskLabel = taskLabelFor(row.task);
                      const trackingStatus =
                        row.task.task?.status === 'running'
                          ? row.task.task.trackingStatus
                          : undefined;
                      const trackingLabel = trackingStatus
                        ? t(TASK_TRACKING_KEY[trackingStatus])
                        : undefined;
                      const sessionStatusLabel = sessionStatusLabelFor(
                        row.sessionStatus,
                      );
                      const openTitle = rowCanOpen
                        ? t('sessionsOverview.subSessions.openInPanel')
                        : t('sessionsOverview.subSessions.openUnavailable');
                      return (
                        <div
                          key={row.key}
                          role="listitem"
                          className={styles.row}
                          data-web-shell-subsession-row={row.sessionId}
                          data-row-key={row.key}
                          data-workspace-cwd={row.workspaceCwd}
                          data-daemon-link={row.daemonLink}
                        >
                          <div className={styles.rowSelect}>
                            <Checkbox
                              checked={selected}
                              onCheckedChange={(checked) =>
                                toggleRowSelection(row.key, checked === true)
                              }
                              aria-label={t(
                                'sessionsOverview.subSessions.selectRow',
                                { name: row.label },
                              )}
                              data-web-shell-subsession-select={row.sessionId}
                            />
                          </div>
                          <div className={styles.rowMain}>
                            <div className={styles.rowTitleLine}>
                              <button
                                type="button"
                                className={styles.rowTitleButton}
                                disabled={!rowCanOpen}
                                title={openTitle}
                                data-web-shell-subsession-open-title={
                                  row.sessionId
                                }
                                onClick={() => openRow(row)}
                              >
                                {row.label}
                              </button>
                              {row.branch && (
                                <span
                                  className={styles.branch}
                                  title={row.branch}
                                >
                                  {row.branch}
                                </span>
                              )}
                            </div>
                            <div className={styles.rowBadges}>
                              <span
                                className={cx(
                                  styles.badge,
                                  sessionStatusToneClass(row.sessionStatus),
                                )}
                                data-web-shell-subsession-session-status={
                                  row.sessionStatus
                                }
                              >
                                <span className={styles.badgeLabel}>
                                  {t(
                                    'sessionsOverview.subSessions.sessionLabel',
                                  )}
                                  :{' '}
                                </span>
                                {sessionStatusLabel}
                              </span>
                              <span
                                className={cx(
                                  styles.badge,
                                  taskToneClass(row.task),
                                )}
                                data-web-shell-subsession-task-status={
                                  row.task.kind
                                }
                                data-task-unknown-reason={
                                  row.task.unknownReason
                                }
                                data-tracking-status={trackingStatus}
                                title={
                                  trackingLabel
                                    ? `${taskLabel} · ${trackingLabel}`
                                    : taskLabel
                                }
                              >
                                <span className={styles.badgeLabel}>
                                  {t('sessionsOverview.subSessions.taskLabel')}
                                  :{' '}
                                </span>
                                {taskLabel}
                                {trackingStatus && trackingLabel ? (
                                  <span
                                    className={styles.trackingNote}
                                    data-web-shell-subsession-tracking-status={
                                      trackingStatus
                                    }
                                  >
                                    {' '}
                                    · {trackingLabel}
                                  </span>
                                ) : null}
                              </span>
                              {prSignal && (
                                <PrQuickSignalBadge signal={prSignal} />
                              )}
                              {relativeTime && (
                                <span className={styles.time}>
                                  {relativeTime}
                                </span>
                              )}
                            </div>
                            {removedCard &&
                              (onRestoreWorktree &&
                              removedCard.worktree?.canRestore ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-auto max-w-full self-start py-1 whitespace-normal pointer-coarse:min-h-[44px]"
                                  disabled={restoring || batchBusy}
                                  aria-busy={restoring}
                                  onClick={() => onRestoreWorktree(removedCard)}
                                >
                                  {restoring
                                    ? t('sessionsOverview.restoringWorktree')
                                    : t(
                                        'sessionsOverview.subSessions.restoreAndSwitch',
                                      )}
                                </Button>
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  {t(
                                    'sessionsOverview.restoreWorktreeUnavailable',
                                  )}
                                </span>
                              ))}
                          </div>
                          <div className={styles.rowActions}>
                            {!removedCard && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={!rowCanOpen}
                                aria-label={openTitle}
                                title={openTitle}
                                data-web-shell-subsession-open-panel={
                                  row.sessionId
                                }
                                onClick={() => openRow(row)}
                              >
                                <PanelRightIcon aria-hidden="true" />
                              </Button>
                            )}
                            {rowCanStop && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-label={t(
                                  'sessionsOverview.subSessions.stop',
                                )}
                                title={t(
                                  'sessionsOverview.subSessions.stopHint',
                                )}
                                data-web-shell-subsession-row-stop={
                                  row.sessionId
                                }
                                disabled={batchBusy}
                                onClick={() => setPendingStopRows([row])}
                              >
                                <SquareIcon aria-hidden="true" />
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      )}

      <Dialog
        open={followUpOpen}
        onOpenChange={(open) => {
          if (batchBusy) return;
          setFollowUpOpen(open);
          if (!open) setFollowUpPrompt('');
        }}
      >
        <DialogContent
          data-testid="subsessions-follow-up-dialog"
          showCloseButton={false}
        >
          <DialogHeader>
            <DialogTitle>
              {t('sessionsOverview.subSessions.followUpDialogTitle')}
            </DialogTitle>
            <DialogDescription>
              {t('sessionsOverview.subSessions.followUpDialogDescription', {
                count: eligibleFollowUpRows.length,
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor={followUpPromptId}>
              {t('sessionsOverview.subSessions.followUpPromptLabel')}
            </Label>
            <Textarea
              id={followUpPromptId}
              value={followUpPrompt}
              onChange={(event) => setFollowUpPrompt(event.target.value)}
              placeholder={t(
                'sessionsOverview.subSessions.followUpPromptPlaceholder',
              )}
              disabled={batchBusy}
              rows={4}
            />
            {blockedFollowUpCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {t('sessionsOverview.subSessions.followUpBlockedSelected', {
                  count: blockedFollowUpCount,
                })}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={batchBusy}
              onClick={() => setFollowUpOpen(false)}
            >
              {t('sessionsOverview.subSessions.cancel')}
            </Button>
            <Button
              type="button"
              disabled={
                batchBusy ||
                followUpPrompt.trim().length === 0 ||
                eligibleFollowUpRows.length === 0
              }
              data-testid="subsessions-follow-up-confirm"
              onClick={confirmFollowUp}
            >
              {t('sessionsOverview.subSessions.followUpConfirm', {
                count: eligibleFollowUpRows.length,
              })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={pendingStopRows !== null}
        onOpenChange={(open) => {
          if (!open && !batchBusy) setPendingStopRows(null);
        }}
      >
        <AlertDialogContent data-testid="subsessions-stop-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('sessionsOverview.subSessions.stopDialogTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('sessionsOverview.subSessions.stopDialogDescription', {
                count: pendingStopRows?.length ?? 0,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={batchBusy}>
              {t('sessionsOverview.subSessions.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={batchBusy}
              data-testid="subsessions-stop-confirm"
              onClick={() => confirmStop()}
            >
              {t('sessionsOverview.subSessions.stopCount', {
                count: pendingStopRows?.length ?? 0,
              })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
