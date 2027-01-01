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
  type MutableRefObject,
  type ReactNode,
} from 'react';
import type {
  DaemonClient,
  DaemonWorkspaceCapability,
  DaemonInboxAgentPolicy,
  DaemonInboxAgentSettings,
  DaemonInboxAgentSettingsView,
  DaemonInboxAgentState,
  DaemonInboxAgentStatus,
  DaemonInboxCase,
  DaemonInboxCasePage,
  DaemonInboxCaseDetail,
  DaemonInboxCaseChoice,
  DaemonInboxAgentPreview,
  DaemonInboxEvent,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useDaemonTargetOptional } from '../../config/daemon-target';
import { useOptionalDaemonWorkspace } from '../../daemon/workspace/DaemonWorkspaceProvider';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { groupInboxCases } from './inbox-case-groups';
import {
  caseWakeKey,
  clearCaseWake,
  clearResolvedCaseWakes,
  evaluateCaseWake,
  isCaseAtLeastAsNew,
  partitionSnoozedCases,
  setCaseWake,
  useCaseWakeMap,
  type CaseWakeContext,
} from './inbox-case-wake';
import { InboxBriefingBar } from './InboxBriefingBar';
import type { InboxBriefing } from './inbox-briefing';
import { isInboxDeliveryBoundary } from './inbox-case-outcome';
import { InboxCaseLayout } from './InboxCaseLayout';
import { InboxCaseOutcomeCard } from './InboxCaseOutcomeCard';
import { InboxCaseProgress } from './InboxCaseProgress';
import { InboxCaseRouting } from './InboxCaseRouting';
import { InboxCaseWakePicker } from './InboxCaseWakePicker';
import { InboxDecisionCard } from './InboxDecisionCard';
import { InboxPreferenceSuggestionBar } from './InboxPreferenceSuggestionBar';
import {
  buildDraftPolicyFromSuggestion,
  derivePreferenceSuggestions,
  dismissPreferenceSuggestion,
  isEligiblePreferenceApproval,
  recordPreferenceApproval,
  resolveApprovalEventKind,
  usePreferenceStoreState,
  type ApprovalEventKindSource,
} from './inbox-preference-suggestions';
import { InboxLearningPanel } from './InboxLearningPanel';
import { InboxManageBar } from './InboxManageBar';
import { InboxSchedulerSettings } from './InboxSchedulerSettings';
import { errorStatus, isNotFound } from './inbox-error-status';
import {
  syncInboxDecisionCase,
  type InboxDecisionSnapshot,
} from './use-inbox-decision-snapshot';

const manualHistoryReasons = new Set([
  'human_review',
  'pr_ready_to_merge',
  'pr_merged_cleanup',
  'pr_merged_before_verification',
  'pr_closed_before_verification',
]);
const manualResetReasons = new Set(['review_required', 'evidence']);
function historyShowsManualAttention(
  history: ReadonlyArray<{ reason: string }>,
): boolean {
  for (let index = history.length - 1; index >= 0; index--) {
    const reason = history[index]?.reason;
    if (reason && manualHistoryReasons.has(reason)) return true;
    if (reason && manualResetReasons.has(reason)) return false;
  }
  return false;
}

const buckets = {
  decisions: ['awaiting_user'],
  processing: [
    'pending',
    'analyzing',
    'ready',
    'dispatching',
    'running',
    'verifying',
    'deferred',
  ],
  done: ['completed', 'cancelled'],
} satisfies Record<string, DaemonInboxCase['state'][]>;
export type Bucket = keyof typeof buckets;
type Filter = Bucket | DaemonInboxCase['state'];
type SchedulerTab = 'cases' | 'settings' | 'learning';
type ListError = 'decision-list' | 'status' | 'detail' | 'request';
type LoadErrorSource = 'status' | 'detail';
const loadErrorSources = new WeakMap<object, LoadErrorSource>();
function tagLoadError(error: unknown, source: LoadErrorSource) {
  if (typeof error === 'object' && error !== null) {
    loadErrorSources.set(error, source);
  }
  return error;
}
function loadErrorSource(error: unknown): LoadErrorSource | undefined {
  return typeof error === 'object' && error !== null
    ? loadErrorSources.get(error)
    : undefined;
}

async function readPage(
  client: DaemonClient,
  signal: AbortSignal,
  filter: Filter,
  cursor?: string,
): Promise<DaemonInboxCasePage> {
  const states: DaemonInboxCase['state'][] =
    filter === 'decisions' || filter === 'processing' || filter === 'done'
      ? buckets[filter]
      : [filter];
  const seen = new Set<string>();
  for (;;) {
    const page = await client.listInboxCases(
      { state: states.length === 1 ? states[0] : undefined, cursor },
      signal,
    );
    signal.throwIfAborted();
    const items = page.items.filter((item) => states.includes(item.state));
    if (items.length || !page.nextCursor) return { ...page, items };
    if (seen.has(page.nextCursor)) return { items: [] };
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

function parseInboxEventSnapshot(
  value: unknown,
): ApprovalEventKindSource[] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const events = (value as { events?: unknown }).events;
  if (!Array.isArray(events)) return undefined;
  const parsed: ApprovalEventKindSource[] = [];
  for (const entry of events) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const { id, version, kind, workspaceId } = record;
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      typeof version !== 'string' ||
      version.length === 0 ||
      typeof kind !== 'string' ||
      kind.length === 0 ||
      (workspaceId !== undefined && typeof workspaceId !== 'string')
    ) {
      continue;
    }
    parsed.push(
      workspaceId === undefined
        ? { id, version, kind }
        : { id, version, kind, workspaceId },
    );
  }
  if (events.length > 0 && parsed.length === 0) return undefined;
  return parsed;
}

async function fetchInboxEventSnapshot(
  client: DaemonClient,
  signal?: AbortSignal,
): Promise<ApprovalEventKindSource[] | undefined> {
  if (typeof client.requestRest !== 'function') return undefined;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await client.requestRest('/daemon/inbox', {
      method: 'GET',
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return parseInboxEventSnapshot(await response.json());
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}

function isPreferenceTrackingEnabled(
  view: DaemonInboxAgentSettingsView | undefined,
): boolean {
  return view !== undefined && view.settings.learning?.enabled !== false;
}

const row = 'flex flex-wrap items-center gap-1';

function dispatchUnconfirmed(history: DaemonInboxCaseDetail['history']) {
  let boundarySeen = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const reason = history[i]?.reason;
    if (reason === 'retry') return false;
    if (isInboxDeliveryBoundary(reason)) {
      boundarySeen = true;
      continue;
    }
    if (
      reason === 'not_delivered' ||
      reason === 'dispatch_failed' ||
      reason === 'receipt' ||
      reason === 'bound' ||
      reason === 'late_receipt'
    )
      return false;
    if (reason === 'receipt_unknown') return true;
    if (reason === 'intent') return !boundarySeen;
  }
  return false;
}

export function InboxViews({
  active,
  busy,
  onSelect,
  onEvents,
}: {
  active?: Bucket | 'events';
  busy?: boolean;
  onSelect: (key: Bucket) => void;
  onEvents: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={row}>
      {(['decisions', 'processing', 'done', 'events'] as const).map((key) => (
        <Button
          key={key}
          size="xs"
          variant={active === key ? 'secondary' : 'ghost'}
          aria-pressed={active === key}
          disabled={key !== 'events' && busy}
          data-testid={`event-inbox-view-${key}`}
          onClick={() => (key === 'events' ? onEvents() : onSelect(key))}
        >
          {key === 'done'
            ? t('eventInbox.scheduler.completed')
            : t(`eventInbox.home.${key}`)}
        </Button>
      ))}
    </div>
  );
}

export function InboxScheduler({
  client,
  models,
  workspaces,
  currentCwd,
  open,
  onOpen,
  onEvents,
  events,
  decisions,
  start: entry = 'decisions',
  attention,
  wakeContext,
  briefing,
  onDismissBriefing,
  onRetryDecisions,
  onRefreshSessions,
  onOpenSession,
  resolveOpenSessionCwd,
  onSelectedCaseChange,
  onViewContextChange,
  onStatusChange,
  onDetailOpenChange,
  closeDetailRef,
  onSettingsDirty,
  onRefreshModels,
  onOpenModelSettings,
  settingsResetToken,
}: {
  onSettingsDirty?: (dirty: boolean) => void;
  onRefreshModels?: () => Promise<void>;
  onOpenModelSettings?: () => void;
  settingsResetToken?: number;
  start?: Bucket | 'settings';
  decisions?: InboxDecisionSnapshot;
  attention?: ReactNode;
  wakeContext?: CaseWakeContext;
  briefing?: InboxBriefing;
  onDismissBriefing?: () => void;
  onRetryDecisions?: () => void;
  onRefreshSessions?: () => void;
  onOpenSession?: (workspaceId: string, sessionId: string) => void;
  resolveOpenSessionCwd?: (workspaceId: string) => string | undefined;
  onSelectedCaseChange?: (item: DaemonInboxCase | undefined) => void;
  onViewContextChange?: (bucket: Bucket, visibleCount: number) => void;
  onStatusChange?: (status: DaemonInboxAgentStatus | undefined) => void;
  client: DaemonClient;
  models?: DaemonInboxAgentState['models'];
  workspaces?: readonly DaemonWorkspaceCapability[];
  currentCwd?: string;
  open: boolean;
  onOpen: (open: boolean) => void;
  onEvents: () => void;
  events?: DaemonInboxEvent[];
  onDetailOpenChange?: (open: boolean) => void;
  closeDetailRef?: MutableRefObject<(() => void) | null>;
}) {
  const { t } = useI18n();
  const label = (key: string) => t(`eventInbox.scheduler.${key}`);
  const wakeMap = useCaseWakeMap();
  const daemonTarget = useDaemonTargetOptional();
  const daemonWorkspace = useOptionalDaemonWorkspace();
  const daemonOrigin = daemonTarget?.activeOrigin ?? daemonWorkspace?.baseUrl;
  const preferenceState = usePreferenceStoreState(open, daemonOrigin);
  const [{ view, saveUnconfirmed }, setSettings] = useState<{
    view?: DaemonInboxAgentSettingsView;
    saveUnconfirmed?: boolean;
  }>({});
  const configuredMode = view?.unavailableModels?.mode ?? view?.settings.mode;
  const [status, setStatus] = useState<DaemonInboxAgentStatus>();
  const [page, setPage] = useState<DaemonInboxCasePage>();
  const start = entry === 'settings' ? 'decisions' : entry;
  const [bucket, setBucket] = useState<Bucket>(start);
  const [filter, setFilter] = useState<Filter>(start);
  const [detail, setDetail] = useState<DaemonInboxCaseDetail>();
  const [staleDetail, setStaleDetail] = useState(false);
  const [pendingDraftPolicy, setPendingDraftPolicy] = useState<{
    key: number;
    revision: number;
    policy: DaemonInboxAgentPolicy;
  }>();
  const [tab, setTab] = useState<SchedulerTab>('cases');
  const [learningAvailable, setLearningAvailable] = useState(false);
  const [pendingProposalCount, setPendingProposalCount] = useState(0);
  const [learningRefreshToken, setLearningRefreshToken] = useState(0);
  const [preview, setPreview] = useState<{
    key: string;
    value: DaemonInboxAgentPreview;
  }>();
  const [notice, setNotice] = useState('');
  const saveError =
    notice === 'saveInvalid' ||
    notice === 'saveForbidden' ||
    notice === 'saveUnavailable';
  const [listError, setListError] = useState<ListError | null>(null);
  const preferenceSettings = useMemo(() => {
    const viewSettings = view?.settings;
    const viewWorkspaceIds = view?.workspaceIds;
    if (!viewSettings || !viewWorkspaceIds) return undefined;
    const available = new Set(viewWorkspaceIds);
    const workspaceIds = viewSettings.workspaceIds.filter((id) =>
      available.has(id),
    );
    return workspaceIds.length === viewSettings.workspaceIds.length
      ? viewSettings
      : { ...viewSettings, workspaceIds };
  }, [view?.settings, view?.workspaceIds]);
  const preferenceSuggestions = useMemo(
    () => derivePreferenceSuggestions(preferenceSettings, preferenceState),
    [preferenceSettings, preferenceState],
  );
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const settingsPanel = useRef<HTMLDivElement>(null);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const [editorKey, setEditorKey] = useState(0);
  useEffect(() => {
    if (!settingsResetToken) return;
    setTab('cases');
    setPendingDraftPolicy(undefined);
    setPreview(undefined);
    setEditorKey((key) => key + 1);
  }, [settingsResetToken]);
  useEffect(() => onSettingsDirty?.(dirty), [dirty, onSettingsDirty]);
  const canLeaveSettings = () =>
    !dirty || window.confirm(t('eventInbox.schedulerSettings.confirmDiscard'));
  const headerRef = useRef<HTMLDivElement>(null);
  const pointerFocus = useRef(false);
  const selectionRef = useRef(0);
  const activeSelectionRef = useRef<number | null>(null);
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const viewRef = useRef(view);
  viewRef.current = view;
  const decisionsRef = useRef(decisions);
  decisionsRef.current = decisions;
  const openRef = useRef(open);
  openRef.current = open;
  const preferenceTrackingEnabledRef = useRef(false);
  preferenceTrackingEnabledRef.current = isPreferenceTrackingEnabled(view);
  const closeDetail = useCallback(() => {
    activeSelectionRef.current = null;
    setListError((current) => (current === 'detail' ? null : current));
    setDetail(undefined);
    setStaleDetail(false);
  }, []);
  const item = detail?.case;
  const proposal = item?.decision;
  const refs = item
    ? item.eventRefs.map((ref) => ({ ...ref, workspaceId: item.workspaceId }))
    : (events?.map(({ id, version, workspaceId }) => ({
        id,
        version,
        workspaceId,
      })) ?? []);
  const refKey = refs
    .map(
      ({ id, version, workspaceId }) => `${workspaceId ?? ''}/${id}@${version}`,
    )
    .join('\n');
  const refKeyRef = useRef(refKey);
  refKeyRef.current = refKey;
  const lastRefKey = useRef(refKey);
  const visiblePreview = preview?.key === refKey ? preview.value : undefined;
  const last = detail?.history.at(-1);
  const lastReason = last?.reason;
  const rejected = lastReason === 'reject' && last?.decisionId === proposal?.id;
  const actionable =
    item?.state === 'awaiting_user' &&
    !!proposal &&
    (rejected || proposal.caseRevision === item.revision);
  const manualNotice = historyShowsManualAttention(detail?.history ?? []);
  const diagnosisReady =
    item?.state === 'awaiting_user' &&
    !proposal &&
    lastReason === 'readonly_diagnosis_ready';
  const unconfirmed = detail ? dispatchUnconfirmed(detail.history) : false;
  const canRetry =
    !!item &&
    !manualNotice &&
    !diagnosisReady &&
    (item.state === 'awaiting_user' ||
      item.state === 'deferred' ||
      item.state === 'ready');
  const canCancel =
    !!item && item.state !== 'completed' && item.state !== 'cancelled';
  const showCancelRow = canCancel && !actionable;
  const canAct = actionable || canRetry || showCancelRow;
  const useSnapshotDecisions = Boolean(
    decisions?.available && bucket === 'decisions' && filter === 'decisions',
  );
  const onSnapshotView =
    bucket === 'decisions' && filter === 'decisions' && page === undefined;
  const snapshotUnavailable =
    onSnapshotView && decisions !== undefined && !decisions.available;
  const snapshotFailed = onSnapshotView && decisions?.reason === 'failed';
  const snapshotBlocked =
    snapshotUnavailable &&
    decisions?.reason !== undefined &&
    decisions.reason !== 'failed';
  const snapshotOwnsDecisionList =
    onSnapshotView &&
    decisions !== undefined &&
    (decisions.available || decisions.reason === 'failed');
  const hasListResult = useSnapshotDecisions || page !== undefined;
  const wakeItem = useMemo(() => {
    if (!item) return undefined;
    let latest = item;
    const consider = (candidate: DaemonInboxCase) => {
      if (isCaseAtLeastAsNew(candidate, latest)) latest = candidate;
    };
    if (decisions?.available) {
      for (const candidate of decisions.cases) consider(candidate);
    }
    if (!useSnapshotDecisions) {
      for (const candidate of page?.items ?? []) consider(candidate);
    }
    return latest;
  }, [
    decisions?.available,
    decisions?.cases,
    item,
    page?.items,
    useSnapshotDecisions,
  ]);
  const { groups, allGroups, snoozed, resolvedWakes } = useMemo(() => {
    const raw = useSnapshotDecisions
      ? (decisions?.cases ?? [])
      : (page?.items ?? []);
    if (bucket === 'decisions' && filter === 'decisions') {
      const partitioned = partitionSnoozedCases(raw, wakeMap, wakeContext);
      return {
        groups: groupInboxCases(partitioned.active),
        allGroups: groupInboxCases(raw),
        snoozed: partitioned.snoozed,
        resolvedWakes: partitioned.resolvedWakes,
      };
    }
    const grouped = groupInboxCases(raw);
    return {
      groups: grouped,
      allGroups: grouped,
      snoozed: [],
      resolvedWakes: [],
    };
  }, [
    bucket,
    decisions?.cases,
    filter,
    page?.items,
    useSnapshotDecisions,
    wakeContext,
    wakeMap,
  ]);
  const snapshotFailureVisible = snapshotFailed && groups.length === 0;
  const showListError =
    listError !== null &&
    !snapshotFailureVisible &&
    (listError !== 'decision-list' || !snapshotOwnsDecisionList);

  useEffect(() => {
    if (resolvedWakes.length) {
      clearResolvedCaseWakes(resolvedWakes);
    }
  }, [resolvedWakes]);
  const hasMore = !useSnapshotDecisions && Boolean(page?.nextCursor);
  const selectedGroup = useMemo(
    () =>
      item
        ? allGroups.find((group) =>
            group.items.some(
              (member) =>
                member.workspaceId === item.workspaceId &&
                member.id === item.id,
            ),
          )
        : undefined,
    [allGroups, item],
  );
  const activeWakeEntry = useMemo(() => {
    if (!wakeItem) return undefined;
    const key = caseWakeKey(wakeItem.workspaceId, wakeItem.id);
    const entry = Object.hasOwn(wakeMap, key) ? wakeMap[key] : undefined;
    if (!entry) return undefined;
    return evaluateCaseWake(wakeItem, entry, wakeContext).awake
      ? undefined
      : entry;
  }, [wakeContext, wakeItem, wakeMap]);
  const selectedSessionBusy = Boolean(
    wakeItem?.sessionId &&
      wakeContext?.getSessionStatus?.(
        wakeItem.workspaceId,
        wakeItem.sessionId,
      ) === 'busy',
  );

  useLayoutEffect(() => {
    if (!open) return;
    const target = settingsPanel.current ?? headerRef.current;
    if (!target) return;
    const doc = target.ownerDocument;
    const win = doc.defaultView;
    let listening = false;
    const stopListening = () => {
      if (!listening) return;
      listening = false;
      win?.removeEventListener('focus', settle);
      doc.removeEventListener('visibilitychange', settle);
    };
    const startListening = () => {
      if (listening) return;
      listening = true;
      win?.addEventListener('focus', settle);
      doc.addEventListener('visibilitychange', settle);
    };
    const settle = () => {
      if (!doc.hasFocus()) {
        startListening();
        return;
      }
      stopListening();
      const active = doc.activeElement;
      const disabledInside =
        busy &&
        active &&
        target.contains(active) &&
        active.matches(':disabled');
      if (
        active &&
        !disabledInside &&
        (target.contains(active) || active !== doc.body)
      )
        return;
      target.focus({ preventScroll: true });
    };
    settle();
    const timer = setTimeout(settle, 50);
    return () => {
      clearTimeout(timer);
      stopListening();
    };
  }, [entry, open, tab, notice, busy, view?.revision]);

  useEffect(() => {
    if (listError === 'decision-list' && snapshotOwnsDecisionList) {
      setListError(null);
    }
  }, [listError, snapshotOwnsDecisionList]);

  useEffect(() => {
    if (useSnapshotDecisions && page !== undefined) setPage(undefined);
  }, [useSnapshotDecisions, page]);

  useEffect(() => {
    onSelectedCaseChange?.(open && tab === 'cases' ? detail?.case : undefined);
  }, [open, tab, detail, onSelectedCaseChange]);

  useEffect(
    () => () => {
      onSelectedCaseChange?.(undefined);
    },
    [onSelectedCaseChange],
  );

  useEffect(() => {
    onViewContextChange?.(bucket, groups.length);
  }, [bucket, groups.length, onViewContextChange]);

  useEffect(() => {
    onStatusChange?.(status);
  }, [status, onStatusChange]);

  useLayoutEffect(() => {
    const isOpen = open && tab === 'cases' && Boolean(detail);
    onDetailOpenChange?.(isOpen);
    if (closeDetailRef) {
      closeDetailRef.current = isOpen ? closeDetail : null;
    }
  }, [open, tab, detail, onDetailOpenChange, closeDetailRef, closeDetail]);

  useLayoutEffect(
    () => () => {
      onDetailOpenChange?.(false);
      if (closeDetailRef) closeDetailRef.current = null;
    },
    [onDetailOpenChange, closeDetailRef],
  );

  useEffect(() => {
    if (lastRefKey.current === refKey) return;
    lastRefKey.current = refKey;
    setPreview(undefined);
    setNotice((current) =>
      current === 'staleManual' || current === 'staleEvents' ? '' : current,
    );
  }, [refKey]);

  const probeLearning = useCallback(
    async (signal: AbortSignal) => {
      if (!client.inboxLearning) {
        setLearningAvailable(false);
        setPendingProposalCount(0);
        return;
      }
      try {
        const result = await client.inboxLearning.listInboxProposals(
          { status: 'pending' },
          signal,
        );
        if (signal.aborted) return;
        setLearningAvailable(true);
        setPendingProposalCount(result.items.length);
      } catch (error) {
        if (signal.aborted) return;
        if (isNotFound(error)) {
          setLearningAvailable(false);
          setPendingProposalCount(0);
          setTab((current) => (current === 'learning' ? 'cases' : current));
        }
      }
    },
    [client],
  );

  const load = useCallback(
    async (
      signal: AbortSignal,
      state: Filter,
      selected?: Pick<DaemonInboxCase, 'id' | 'workspaceId'>,
      discover = false,
      initial?: DaemonInboxAgentSettingsView,
      discardDraft = false,
    ) => {
      const selection = selected ? activeSelectionRef.current : null;
      if (selected) {
        if (selection !== null) setStaleDetail(true);
      } else {
        closeDetail();
      }
      setPreview(undefined);
      setListError(null);
      const useSnapshot =
        state === 'decisions' && Boolean(decisionsRef.current?.available);
      setPage(undefined);
      setStatus(undefined);
      const snapshot = initial ?? (await client.getInboxAgentSettings(signal));
      if (signal.aborted) return;
      const applySettings = () => {
        preferenceTrackingEnabledRef.current =
          isPreferenceTrackingEnabled(snapshot);
        setSettings({ view: snapshot });
      };
      if (!discardDraft) applySettings();
      const savedMode =
        snapshot.unavailableModels?.mode ?? snapshot.settings.mode;
      if (discover && savedMode === 'off') {
        await probeLearning(signal);
        return;
      }
      let decisionListFailed = false;
      const [stats, cases] = await Promise.all([
        client.getInboxAgentStatus(signal).catch((error) => {
          throw tagLoadError(error, 'status');
        }),
        useSnapshot
          ? Promise.resolve(undefined)
          : readPage(client, signal, state).catch((error) => {
              if (state !== 'decisions' || signal.aborted) throw error;
              decisionListFailed = true;
              return undefined;
            }),
        probeLearning(signal),
      ]);
      if (signal.aborted) return;
      if (discover && (stats.mode !== 'off' || snapshot.unavailableModels))
        onOpen(true);
      setStatus(stats);
      if (cases && !(state === 'decisions' && decisionsRef.current?.available))
        setPage(cases);
      if (selected && selection !== null) {
        if (snapshot.settings.workspaceIds.includes(selected.workspaceId)) {
          let next: DaemonInboxCaseDetail | undefined;
          try {
            next = await client.getInboxCase(selected.id, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            if (activeSelectionRef.current === selection) {
              throw tagLoadError(error, 'detail');
            }
          }
          if (
            next &&
            !signal.aborted &&
            activeSelectionRef.current === selection
          ) {
            syncInboxDecisionCase(client, next.case);
            setStaleDetail(false);
            setDetail(next);
          }
        } else if (activeSelectionRef.current === selection) {
          activeSelectionRef.current = null;
          setDetail(undefined);
          setStaleDetail(false);
        }
      }
      if (discardDraft && !signal.aborted) {
        applySettings();
        setPendingDraftPolicy(undefined);
        setEditorKey((key) => key + 1);
      }
      if (decisionListFailed && !signal.aborted) setListError('decision-list');
    },
    [client, onOpen, closeDetail, probeLearning],
  );

  function reloadSettings(signal: AbortSignal) {
    return load(signal, filter, item, false, undefined, true);
  }

  async function refreshModels(signal: AbortSignal) {
    await onRefreshModels?.();
    if (signal.aborted) return;
    const snapshot = await client.getInboxAgentSettings(signal);
    if (signal.aborted) return;
    const discardDraft =
      dirtyRef.current && snapshot.revision !== viewRef.current?.revision;
    if (
      discardDraft &&
      !window.confirm(t('eventInbox.schedulerSettings.confirmDiscard'))
    ) {
      setNotice('conflict');
      return;
    }
    await load(signal, filter, item, false, snapshot, discardDraft);
  }

  useEffect(() => {
    const hasSnapshot = Boolean(decisionsRef.current?.available);
    const discover = !hasSnapshot && !openRef.current;
    preferenceTrackingEnabledRef.current = false;
    setSettings({});
    setPage(undefined);
    setStatus(undefined);
    closeDetail();
    setNotice('');
    setListError(null);
    setBucket(start);
    setFilter(start);
    setPendingDraftPolicy(undefined);
    setTab(entry === 'settings' ? 'settings' : 'cases');
    setLearningAvailable(false);
    setPendingProposalCount(0);
    onOpen(entry === 'settings' || hasSnapshot);
    if (!client.getInboxAgentSettings) return () => controller.current?.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    setBusy(true);
    const initialLoad =
      entry === 'settings'
        ? client.getInboxAgentSettings(signal).then((settings) => {
            if (signal.aborted) return;
            setSettings({ view: settings });
            void probeLearning(signal);
          })
        : load(signal, start, undefined, discover);
    void initialLoad
      .catch((error) => {
        if (!signal.aborted && (entry === 'settings' || error?.status !== 404))
          setNotice('failed');
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    return () => controller.current?.abort();
  }, [client, load, onOpen, entry, start, closeDetail, probeLearning]);

  async function run(
    operation: (signal: AbortSignal) => Promise<void>,
    {
      reloadOnError = false,
      reloadOnConflict = true,
      conflictNotice = 'conflict',
      refreshDecisions = reloadOnError,
      preserveNotice = false,
      isCurrent,
    }: {
      reloadOnError?: boolean;
      reloadOnConflict?: boolean;
      conflictNotice?: string;
      refreshDecisions?: boolean;
      preserveNotice?: boolean;
      isCurrent?: () => boolean;
    } = {},
  ) {
    if (busy) return;
    const request = new AbortController();
    controller.current = request;
    const { signal } = request;
    setBusy(true);
    if (preserveNotice) {
      setNotice((current) => (current === 'failed' ? '' : current));
    } else {
      setNotice('');
    }
    setPreview(undefined);
    try {
      await operation(signal);
    } catch (error) {
      if (signal.aborted || (isCurrent && !isCurrent())) return;
      const conflict = errorStatus(error) === 409;
      setNotice(
        conflict ? (reloadOnConflict ? 'conflict' : conflictNotice) : 'failed',
      );
      if (reloadOnError || (conflict && reloadOnConflict)) {
        setPendingDraftPolicy(undefined);
        preferenceTrackingEnabledRef.current = false;
        setSettings((current) =>
          saveUnconfirmed ? { view: current.view, saveUnconfirmed: true } : {},
        );
        try {
          await load(signal, filter, item);
        } catch {
          if (!signal.aborted) setNotice('failed');
        }
      }
      return;
    } finally {
      if (refreshDecisions) decisionsRef.current?.refresh();
      if (!signal.aborted) setBusy(false);
    }
  }

  function markPointerFocus() {
    pointerFocus.current = true;
    setTimeout(() => {
      pointerFocus.current = false;
    }, 0);
  }

  const revealSettingsControl = useCallback((target: HTMLElement) => {
    const viewport = settingsPanel.current;
    if (!viewport?.contains(target) || target === viewport) return;
    const actions = viewport.querySelector('[data-inbox-settings-actions]');
    if (!actions || actions.contains(target)) return;
    const top = viewport.getBoundingClientRect().top;
    const bottom = actions.getBoundingClientRect().top;
    const label = target.closest('label')?.getBoundingClientRect();
    const rect =
      label && label.height <= bottom - top - 8
        ? label
        : target.getBoundingClientRect();
    if (rect.top < top || rect.height > bottom - top) {
      viewport.scrollTop += rect.top - top - 4;
    } else if (rect.bottom > bottom) {
      viewport.scrollTop += rect.bottom - bottom + 4;
    }
  }, []);

  function save(settings: DaemonInboxAgentSettings) {
    if (!view) return;
    void run(
      async (signal) => {
        let saved: DaemonInboxAgentSettingsView;
        try {
          saved = await client.updateInboxAgentSettings(
            { revision: view.revision, settings },
            signal,
          );
        } catch (error) {
          if (signal.aborted) return;
          if (tab !== 'settings') throw error;
          const code = errorStatus(error);
          if (code !== 409) {
            if (code === 400) setNotice('saveInvalid');
            else if (code === 401 || code === 403) setNotice('saveForbidden');
            else if (code === 503) setNotice('saveUnavailable');
            else setSettings({ view, saveUnconfirmed: true });
            return;
          }
          if (window.confirm(label('confirmConflict'))) {
            await reloadSettings(signal);
          }
          if (!signal.aborted) setNotice('conflict');
          return;
        }
        if (signal.aborted) return;
        setPendingDraftPolicy(undefined);
        if (entry !== 'settings') setTab('cases');
        else if (settingsPanel.current) settingsPanel.current.scrollTop = 0;
        setNotice('saved');
        try {
          await load(signal, filter, item, false, saved);
        } catch (error) {
          if (!signal.aborted) {
            setNotice('saved');
            setListError(loadErrorSource(error) ?? 'request');
          }
        }
      },
      {
        refreshDecisions: true,
        reloadOnConflict: tab !== 'settings',
        conflictNotice: 'failed',
      },
    );
  }

  function retryList() {
    void run(
      async (signal) => {
        try {
          await load(signal, filter, item);
        } catch (error) {
          if (!signal.aborted) {
            setListError(loadErrorSource(error) ?? 'request');
          }
        }
      },
      { preserveNotice: true },
    );
  }

  function retryDecisions() {
    setNotice((current) => (current === 'failed' ? '' : current));
    if (
      listError === 'decision-list' ||
      (listError === null && status !== undefined && !staleDetail)
    ) {
      if (onRetryDecisions) onRetryDecisions();
      else decisions?.revalidate();
      return;
    }
    void run(
      async (signal) => {
        try {
          await load(signal, filter, item);
        } catch (error) {
          if (!signal.aborted) {
            setListError(loadErrorSource(error) ?? 'request');
            return;
          }
        }
        if (!signal.aborted) {
          if (onRetryDecisions) onRetryDecisions();
          else decisions?.revalidate();
        }
      },
      { preserveNotice: true },
    );
  }

  function decide(choice: DaemonInboxCaseChoice['choice'], sessionId?: string) {
    if (!item) return;
    const selected = item;
    const { id, revision } = selected;
    const submit = (
      request: DaemonInboxCaseChoice,
      approval?: {
        item: DaemonInboxCase;
        proposal: NonNullable<DaemonInboxCase['decision']>;
      },
    ) => {
      setStaleDetail(true);
      const preferenceTrackingEnabled = isPreferenceTrackingEnabled(view);
      void run(
        async (signal) => {
          const trackedApproval =
            approval &&
            preferenceTrackingEnabled &&
            isEligiblePreferenceApproval(approval.proposal)
              ? approval
              : undefined;
          const snapshotPromise = trackedApproval
            ? fetchInboxEventSnapshot(client, signal)
            : undefined;
          await client.decideInboxCase(id, request, signal);
          if (snapshotPromise && trackedApproval) {
            const fallbackEvents = events;
            void snapshotPromise.then((snapshot) => {
              if (signal.aborted || !preferenceTrackingEnabledRef.current) {
                return;
              }
              const eventKind = resolveApprovalEventKind(
                trackedApproval.item.workspaceId,
                trackedApproval.item.eventRefs,
                snapshot ?? fallbackEvents,
              );
              if (!eventKind) return;
              recordPreferenceApproval(
                {
                  workspaceId: trackedApproval.item.workspaceId,
                  caseId: trackedApproval.item.id,
                  decisionId: trackedApproval.proposal.id,
                  action: trackedApproval.proposal.action,
                  playbookId: trackedApproval.proposal.playbookId,
                  eventKind,
                },
                daemonOrigin,
              );
            });
          }
          if (!signal.aborted) await load(signal, filter, selected);
        },
        { reloadOnError: true },
      );
    };
    if (choice === 'redirect') {
      const target = sessionId?.trim();
      if (!proposal || !target) return;
      submit({
        revision,
        decisionId: proposal.id,
        choice,
        sessionId: target,
      });
      return;
    }
    if (choice === 'cancel' || choice === 'retry') {
      submit(
        proposal
          ? { revision, choice, decisionId: proposal.id }
          : { revision, choice },
      );
      return;
    }
    if (proposal) {
      submit(
        { revision, choice, decisionId: proposal.id },
        choice === 'accept' ? { item: selected, proposal } : undefined,
      );
    }
  }

  function openCase(id: string) {
    const generation = ++selectionRef.current;
    activeSelectionRef.current = generation;
    setStaleDetail(true);
    void run(
      async (signal) => {
        const selected = await client.getInboxCase(id, signal);
        if (!signal.aborted && activeSelectionRef.current === generation) {
          syncInboxDecisionCase(client, selected.case);
          setListError((current) => (current === 'detail' ? null : current));
          setStaleDetail(false);
          setDetail(selected);
        }
      },
      { isCurrent: () => activeSelectionRef.current === generation },
    );
  }

  function recheckCase(workspaceId: string, id: string) {
    const selection = activeSelectionRef.current;
    const isCurrent = () => {
      if (selection === null || activeSelectionRef.current !== selection) {
        return false;
      }
      if (!viewRef.current?.settings.workspaceIds.includes(workspaceId)) {
        return false;
      }
      const current = detailRef.current;
      return (
        !!current &&
        current.case.workspaceId === workspaceId &&
        current.case.id === id
      );
    };
    void run(
      async (signal) => {
        const selected = await client.getInboxCase(id, signal);
        if (signal.aborted || !isCurrent()) return;
        syncInboxDecisionCase(client, selected.case);
        setListError((current) => (current === 'detail' ? null : current));
        setStaleDetail(false);
        setDetail(selected);
      },
      { isCurrent },
    );
  }

  const handleLearningUnavailable = useCallback(() => {
    setLearningAvailable(false);
    setPendingProposalCount(0);
    setTab((current) => (current === 'learning' ? 'cases' : current));
  }, []);

  const handleRefreshSettings = useCallback(
    async (signal?: AbortSignal) => {
      const snapshot = await client.getInboxAgentSettings(signal);
      if (!signal?.aborted) {
        if (!dirtyRef.current) {
          preferenceTrackingEnabledRef.current =
            isPreferenceTrackingEnabled(snapshot);
          setSettings({ view: snapshot });
        }
        decisionsRef.current?.refresh();
      }
      return snapshot;
    },
    [client],
  );

  const handleLearningSettingsUpdated = useCallback(
    (updated: DaemonInboxAgentSettingsView) => {
      if (dirtyRef.current) return;
      preferenceTrackingEnabledRef.current =
        isPreferenceTrackingEnabled(updated);
      setSettings({ view: updated });
      decisionsRef.current?.refresh();
    },
    [],
  );

  if (!open && !view && !notice) return null;

  const caseList = (
    <div className="space-y-2" data-testid="event-inbox-scheduler-list">
      {groups.length === 0 && hasListResult && !snapshotFailed && (
        <p>{filter === bucket ? t('eventInbox.home.empty') : label('empty')}</p>
      )}
      {groups.length === 0 && snapshotBlocked && (
        <p role="status">{t('eventInbox.home.unavailable')}</p>
      )}
      {groups.map((group) => {
        const entry = group.items[0]!;
        const extra = group.items.length - 1;
        const active =
          item !== undefined &&
          group.items.some(
            (member) =>
              member.workspaceId === item.workspaceId && member.id === item.id,
          );
        return (
          <button
            type="button"
            className={`block w-full min-w-0 rounded-md border p-2 text-start [overflow-wrap:anywhere] hover:bg-muted ${
              active ? 'border-primary bg-muted/60' : ''
            }`}
            key={group.key}
            aria-current={active ? 'true' : undefined}
            disabled={busy}
            onClick={() => openCase(entry.id)}
          >
            <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <strong>{entry.title}</strong>
              {extra > 0 && (
                <span className="text-xs font-medium text-muted-foreground">
                  +{extra}
                </span>
              )}
              {entry.workspaceId && (
                <span className="text-xs text-muted-foreground">
                  · <bdi>{entry.workspaceId}</bdi>
                </span>
              )}
            </div>
            <InboxCaseProgress item={entry} />
            {entry.summary && (
              <p className="line-clamp-2 text-xs text-muted-foreground">
                {entry.summary}
              </p>
            )}
          </button>
        );
      })}
      {hasMore && page?.nextCursor && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() =>
            void run(async (signal) => {
              const next = await readPage(
                client,
                signal,
                filter,
                page.nextCursor,
              );
              if (!signal.aborted)
                setPage({
                  ...next,
                  items: [...page.items, ...next.items],
                });
            })
          }
        >
          {label('more')}
        </Button>
      )}
      {snoozed.length > 0 && (
        <details
          className="rounded-md border p-2"
          data-testid="event-inbox-snoozed-cases"
        >
          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
            {t('eventInbox.wake.snoozedSection')} · {snoozed.length}
          </summary>
          <div className="mt-2 space-y-2">
            {snoozed.map(({ item: entry, entry: wakeEntry }) => {
              const active =
                item !== undefined &&
                entry.workspaceId === item.workspaceId &&
                entry.id === item.id;
              return (
                <div
                  key={caseWakeKey(entry.workspaceId, entry.id)}
                  className={`flex items-start justify-between gap-2 rounded-md border p-2 ${
                    active ? 'border-primary bg-muted/60' : ''
                  }`}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-start [overflow-wrap:anywhere]"
                    disabled={busy}
                    onClick={() => openCase(entry.id)}
                  >
                    <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                      <strong>{entry.title}</strong>
                      {entry.workspaceId && (
                        <span className="text-xs text-muted-foreground">
                          · <bdi>{entry.workspaceId}</bdi>
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {wakeEntry.condition.kind === 'until'
                        ? t('eventInbox.wake.activeUntil')
                        : wakeEntry.condition.kind === 'session_idle'
                          ? t('eventInbox.wake.activeSessionIdle')
                          : t('eventInbox.wake.activeCaseUpdated')}
                    </p>
                  </button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => clearCaseWake(entry.workspaceId, entry.id)}
                  >
                    {t('eventInbox.wake.wakeNow')}
                  </Button>
                </div>
              );
            })}
          </div>
        </details>
      )}
    </div>
  );

  const caseDetail = detail ? (
    <div className="mt-2 space-y-2">
      {selectedGroup && selectedGroup.items.length > 1 && (
        <div
          className={`${row} min-w-0`}
          role="group"
          aria-label={label('cases')}
        >
          {selectedGroup.items.map((member) => {
            const current =
              member.workspaceId === detail.case.workspaceId &&
              member.id === detail.case.id;
            return (
              <Button
                key={JSON.stringify([member.workspaceId, member.id])}
                type="button"
                size="xs"
                variant={current ? 'secondary' : 'outline'}
                className="h-auto max-w-full whitespace-normal text-start [overflow-wrap:anywhere]"
                aria-pressed={current}
                disabled={busy || current}
                onClick={() => openCase(member.id)}
              >
                {member.title}
              </Button>
            );
          })}
        </div>
      )}
      {!staleDetail && (
        <InboxDecisionCard
          detail={detail}
          busy={busy}
          onDecide={decide}
          settingsRevision={view?.revision}
          unconfirmed={unconfirmed}
        />
      )}
      {!staleDetail && (canRetry || showCancelRow) && (
        <div className={row}>
          {canRetry && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy || unconfirmed}
              onClick={() => decide('retry')}
            >
              {label('retry')}
            </Button>
          )}
          {showCancelRow && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => decide('cancel')}
            >
              {label('cancel')}
            </Button>
          )}
        </div>
      )}
      {!staleDetail && unconfirmed && canAct && (
        <p role="status" className="text-xs text-destructive">
          {label('unconfirmed')}
        </p>
      )}
      <InboxCaseWakePicker
        item={wakeItem ?? detail.case}
        entry={activeWakeEntry}
        sessionBusy={selectedSessionBusy}
        onSet={(condition) => setCaseWake(wakeItem ?? detail.case, condition)}
        onClear={() =>
          clearCaseWake((wakeItem ?? detail.case).workspaceId, detail.case.id)
        }
      />
      <InboxCaseOutcomeCard
        detail={detail}
        busy={busy}
        onRecheck={() => recheckCase(detail.case.workspaceId, detail.case.id)}
        onOpenSession={onOpenSession}
        resolveOpenSessionCwd={resolveOpenSessionCwd}
      />
      <InboxCaseRouting
        key={`${detail.case.workspaceId}:${detail.case.id}`}
        routing={detail.case.modelRouting}
      />
      <InboxCaseProgress item={detail.case} history={detail.history} />
    </div>
  ) : undefined;

  return (
    <>
      <div
        ref={headerRef}
        tabIndex={-1}
        role="group"
        aria-label={t('eventInbox.agent.title')}
        className={`${row} shrink-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring`}
        data-testid="inbox-scheduler-header"
      >
        <InboxViews
          active={open && tab === 'cases' ? bucket : undefined}
          busy={busy}
          onEvents={() => {
            if (canLeaveSettings()) onEvents();
          }}
          onSelect={(key) => {
            if (!canLeaveSettings()) return;
            onOpen(true);
            setPreview(undefined);
            setPendingDraftPolicy(undefined);
            setTab('cases');
            if (key !== bucket || (!useSnapshotDecisions && !page)) {
              setListError(null);
              setBucket(key);
              setFilter(key);
              closeDetail();
              setPage(undefined);
              if (
                key === 'decisions' &&
                (decisions?.available || decisions?.reason === 'failed')
              ) {
                setNotice((current) => (current === 'failed' ? '' : current));
                decisions.revalidate();
              } else {
                void run((signal) => load(signal, key));
              }
            }
          }}
        />
        <Button
          size="sm"
          variant={open && tab === 'settings' ? 'secondary' : 'ghost'}
          disabled={!view || busy}
          onClick={() => {
            if (tab === 'settings') {
              onOpen(true);
              return;
            }
            setPendingDraftPolicy(undefined);
            onOpen(true);
            setTab('settings');
          }}
        >
          {label('settings')}
        </Button>
        {learningAvailable && (
          <Button
            size="sm"
            variant={open && tab === 'learning' ? 'secondary' : 'ghost'}
            disabled={!view || busy}
            data-testid="inbox-scheduler-tab-learning"
            onClick={() => {
              if (!canLeaveSettings()) return;
              onOpen(true);
              setPreview(undefined);
              setTab('learning');
            }}
          >
            <span>{label('learning')}</span>
            {pendingProposalCount > 0 && (
              <Badge
                variant="secondary"
                className="ms-1 px-1.5 py-0 text-[10px]"
              >
                {pendingProposalCount}
              </Badge>
            )}
          </Button>
        )}
        <Button
          size="sm"
          variant={open ? 'ghost' : 'secondary'}
          disabled={busy}
          onClick={() => {
            setPreview(undefined);
            onOpen(false);
          }}
        >
          {label('manual')}
        </Button>
      </div>
      {(open || view) && (
        <div
          hidden={!open}
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden [overflow-wrap:anywhere]"
        >
          <div className={`${row} shrink-0 text-xs text-muted-foreground`}>
            {(view || status) && (
              <span data-testid="inbox-scheduler-status">
                {saveUnconfirmed && <>{label('lastConfirmedMode')}: </>}
                {view?.unavailableModels && configuredMode !== 'off' && (
                  <>{label('modelUnavailable')} · </>
                )}
                {t(
                  `eventInbox.schedulerSettings.${configuredMode ?? status?.mode}`,
                )}
                {status && (
                  <>
                    {' '}
                    · {label('queued')} {status.queued} · {label('running')}{' '}
                    {status.running} · {label('calls')} {status.callsLastHour} ·{' '}
                    {label('created')} {status.createdLastDay}
                  </>
                )}
              </span>
            )}
            {view && configuredMode !== 'off' && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || tab === 'settings'}
                onClick={() =>
                  save({
                    ...view.settings,
                    ...view.unavailableModels,
                    mode: 'off',
                  })
                }
              >
                {label('pause')}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                if (!canLeaveSettings()) return;
                onRefreshSessions?.();
                setLearningRefreshToken((n) => n + 1);
                decisions?.refresh();
                if (tab === 'settings' && (dirty || pendingDraftPolicy)) {
                  void run(reloadSettings, {
                    reloadOnConflict: false,
                    conflictNotice: 'failed',
                  });
                } else {
                  void run((signal) => load(signal, filter, item));
                }
              }}
            >
              {t('eventInbox.refresh')}
            </Button>
          </div>
          {status?.lastError && (
            <p className="shrink-0" role="alert">
              {status.lastError}
            </p>
          )}
          {saveUnconfirmed && (
            <p className="shrink-0" role="status">
              {label('saveUnconfirmed')}
            </p>
          )}
          {notice && (!saveError || (tab === 'settings' && dirty)) && (
            <p className="shrink-0" role="status">
              {label(notice)}
            </p>
          )}
          {busy && (
            <p className="shrink-0" role="status">
              {t('common.loading')}
            </p>
          )}
          {tab === 'settings' ? (
            view && (
              <div
                ref={settingsPanel}
                tabIndex={-1}
                role="region"
                aria-label={label('settings')}
                className="min-h-0 flex-1 space-y-2 overflow-y-auto focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                data-testid="inbox-scheduler-settings-panel"
                onMouseDownCapture={markPointerFocus}
                onClickCapture={(event) => {
                  if (event.nativeEvent.detail > 0) markPointerFocus();
                }}
                onFocus={(event) => {
                  if (!pointerFocus.current) {
                    revealSettingsControl(event.target);
                  }
                }}
              >
                <InboxSchedulerSettings
                  resetKey={editorKey}
                  view={view}
                  saveUnconfirmed={saveUnconfirmed}
                  models={models}
                  workspaces={workspaces}
                  currentCwd={currentCwd}
                  busy={busy}
                  draftPolicy={pendingDraftPolicy}
                  refs={refs}
                  onReveal={revealSettingsControl}
                  onSave={save}
                  onDirtyChange={setDirty}
                  onOpenModelSettings={onOpenModelSettings}
                  onDiscard={() => setPendingDraftPolicy(undefined)}
                  onRefreshModels={() =>
                    void run(refreshModels, {
                      reloadOnConflict: false,
                      conflictNotice: 'failed',
                    })
                  }
                  onEdit={() => {
                    setPreview(undefined);
                    if (notice === 'saved' || saveError) setNotice('');
                  }}
                  onPreview={(settings, eventRefs) => {
                    const key = refKey;
                    const isCurrent = () => key === refKeyRef.current;
                    void run(
                      async (signal) => {
                        const result = await client.previewInboxAgent(
                          { settings, eventRefs },
                          signal,
                        );
                        if (!signal.aborted && isCurrent())
                          setPreview({ key, value: result });
                      },
                      {
                        reloadOnConflict: false,
                        conflictNotice: item ? 'staleEvents' : 'staleManual',
                        isCurrent,
                      },
                    );
                  }}
                />
                {visiblePreview && (
                  <div role="status">
                    {visiblePreview.matches.length
                      ? visiblePreview.matches.map((match, i) => (
                          <p key={i}>
                            {match.eventId} ·{' '}
                            {t(`eventInbox.schedulerSettings.${match.mode}`)} ·{' '}
                            {match.policyIds.join(', ')}
                          </p>
                        ))
                      : label('empty')}
                  </div>
                )}
              </div>
            )
          ) : tab === 'learning' && view && learningAvailable ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <InboxLearningPanel
                client={client}
                view={view}
                onSettingsUpdated={handleLearningSettingsUpdated}
                onRefreshSettings={handleRefreshSettings}
                onUnavailable={handleLearningUnavailable}
                onPendingCountChange={setPendingProposalCount}
                refreshToken={learningRefreshToken}
              />
            </div>
          ) : (
            <>
              {bucket === 'decisions' && briefing && onDismissBriefing && (
                <InboxBriefingBar
                  briefing={briefing}
                  onSelectCase={openCase}
                  onDismiss={onDismissBriefing}
                  busy={busy}
                />
              )}
              {bucket === 'decisions' &&
                view &&
                preferenceSuggestions.length > 0 && (
                  <InboxPreferenceSuggestionBar
                    suggestions={preferenceSuggestions}
                    disabled={busy}
                    onReviewDraft={(suggestion) => {
                      if (busy) return;
                      if (notice === 'saved' || saveError) setNotice('');
                      const policy = buildDraftPolicyFromSuggestion(
                        suggestion,
                        view.settings.policies.map((entry) => entry.id),
                      );
                      setPendingDraftPolicy((prev) => ({
                        key: (prev?.key ?? 0) + 1,
                        revision: view.revision,
                        policy,
                      }));
                      setPreview(undefined);
                      onOpen(true);
                      setTab('settings');
                    }}
                    onDismiss={(patternKey) =>
                      dismissPreferenceSuggestion(
                        patternKey,
                        Date.now(),
                        daemonOrigin,
                      )
                    }
                  />
                )}
              {bucket === 'decisions' ? (
                attention ? (
                  <div className="shrink-0">{attention}</div>
                ) : null
              ) : (
                <details className="shrink-0" key={bucket}>
                  <summary>
                    {t('eventInbox.home.filters')}
                    {filter !== bucket && ` · ${label(filter)}`}
                  </summary>
                  <select
                    aria-label={label('cases')}
                    className="h-8 max-w-full rounded-md border bg-background px-2"
                    value={filter}
                    disabled={busy}
                    onChange={(e) => {
                      const state = e.target.value as Filter;
                      setFilter(state);
                      void run((signal) => load(signal, state));
                    }}
                  >
                    {buckets[bucket].map((state) => (
                      <option key={state} value={state}>
                        {label(state)}
                      </option>
                    ))}
                    <option value={bucket}>{t('eventInbox.filter.all')}</option>
                  </select>
                </details>
              )}
              {snapshotFailureVisible && (
                <div className="shrink-0 space-y-1" role="alert">
                  <p>{t('eventInbox.home.loadFailed')}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-testid="event-inbox-scheduler-retry"
                    onClick={retryDecisions}
                  >
                    {label('retry')}
                  </Button>
                </div>
              )}
              {showListError && (
                <div className="shrink-0 space-y-1" role="alert">
                  <p>{label('failed')}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-testid="event-inbox-scheduler-list-retry"
                    onClick={retryList}
                  >
                    {label('retry')}
                  </Button>
                </div>
              )}
              <InboxCaseLayout
                list={caseList}
                detail={caseDetail}
                onBack={closeDetail}
              />
            </>
          )}
          {learningAvailable && view && (
            <InboxManageBar
              client={client}
              view={view}
              settingsDirty={dirty}
              onSettingsUpdated={handleLearningSettingsUpdated}
              onApplied={() => setLearningRefreshToken((n) => n + 1)}
              onConflictRefresh={async (signal) => {
                setLearningRefreshToken((n) => n + 1);
                await handleRefreshSettings(signal);
              }}
              onUnavailable={handleLearningUnavailable}
            />
          )}
        </div>
      )}
    </>
  );
}
