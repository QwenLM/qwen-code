/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ArrowLeftIcon, ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import {
  createDaemonTranscriptState,
  normalizeDaemonEvent,
  reduceDaemonTranscriptEvents,
  type DaemonClient,
  type DaemonInboxAgentState,
  type DaemonInboxAgentStatus,
  type DaemonInboxAnalysis,
  type DaemonInboxAuditEntry,
  type DaemonInboxAuditStatus,
  type DaemonInboxAutopilotStatus,
  type DaemonInboxCase,
  type DaemonInboxEvent,
  type DaemonInboxProposedAction,
  type DaemonTranscriptBlock,
  type DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useTheme } from '../../themeContext';
import { isEditableTarget } from '../../utils/dom';
import { hasOpenOverlay, useOverlayLayer } from '../overlays/overlay-stack';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { InboxNumber } from './InboxNumber';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { WebShellTranscript } from '../WebShellTranscript';
import { InboxAutopilotControl } from './InboxAutopilotControl';
import type { InboxBriefing } from './inbox-briefing';
import type { CaseWakeContext } from './inbox-case-wake';
import type {
  InboxAnalysisRequestGate,
  InboxAskManualHandoff,
} from './inbox-ask-context';
import { analyzeInboxWithBusyRetry } from './inbox-ask-request';
import { InboxScheduler, type Bucket } from './InboxScheduler';
import type { InboxDecisionSnapshot } from './use-inbox-decision-snapshot';

export function canInspectInboxSource(
  event: DaemonInboxEvent,
  workspaces?: readonly DaemonWorkspaceCapability[],
): boolean {
  return Boolean(
    event.workspaceId &&
      event.sessionId &&
      !['.', '..'].includes(event.sessionId) &&
      workspaces?.some(
        (entry) => entry.trusted && entry.id === event.workspaceId,
      ),
  );
}

export function isExecutableAction(action: DaemonInboxProposedAction): boolean {
  return (
    action.executable &&
    (action.kind === 'archive_session' || action.kind === 'dispatch_playbook')
  );
}

function isActionSettled(status?: DaemonInboxAuditStatus): boolean {
  return status === 'succeeded' || status === 'undone';
}

export function resolveDefaultModelId(
  state: Pick<DaemonInboxAgentState, 'models' | 'defaultModelId'>,
): string {
  if (
    state.defaultModelId &&
    state.models.some((m) => m.id === state.defaultModelId)
  ) {
    return state.defaultModelId;
  }
  return '';
}

function defaultSelectedActionIds(
  actions?: readonly DaemonInboxProposedAction[],
): Set<string> {
  const next = new Set<string>();
  if (!actions) return next;
  for (const action of actions) {
    if (isExecutableAction(action) && action.risk === 'low') {
      next.add(action.actionId);
    }
  }
  return next;
}

function mergeAuditEntries(
  existing: readonly DaemonInboxAuditEntry[],
  incoming: readonly DaemonInboxAuditEntry[],
): DaemonInboxAuditEntry[] {
  const byId = new Map<string, DaemonInboxAuditEntry>();
  for (const entry of incoming) byId.set(entry.executionId, entry);
  for (const entry of existing) {
    if (!byId.has(entry.executionId)) byId.set(entry.executionId, entry);
  }
  return [...byId.values()].sort((a, b) => b.executedAt - a.executedAt);
}

function auditStatusBadgeVariant(
  status: DaemonInboxAuditStatus,
): 'destructive' | 'secondary' | 'outline' {
  if (status === 'failed') return 'destructive';
  if (status === 'succeeded') return 'secondary';
  return 'outline';
}

export function riskBadgeVariant(
  risk: DaemonInboxProposedAction['risk'],
): 'secondary' | 'outline' {
  return risk === 'low' ? 'secondary' : 'outline';
}

export function useInboxAgent(client: DaemonClient, scope: string | undefined) {
  const [state, setState] = useState<{
    scope: string | undefined;
    client: DaemonClient;
    data: DaemonInboxAgentState;
  }>();
  const latestRef = useRef({ client, scope });
  latestRef.current = { client, scope };
  const refreshGenRef = useRef(0);
  const invalidateRefresh = () => {
    refreshGenRef.current += 1;
  };
  useEffect(() => {
    invalidateRefresh();
    const controller = new AbortController();
    void client
      .getInboxAgent?.(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted && data)
          setState({ scope, client, data });
      })
      .catch(() => {
        // Older daemons do not expose the assistant.
      });
    return () => controller.abort();
  }, [client, scope]);
  if (!state || state.client !== client || state.scope !== scope)
    return undefined;
  return {
    ...state.data,
    append(messages: DaemonInboxAgentState['messages']) {
      invalidateRefresh();
      setState((prev) =>
        prev && prev.client === client && prev.scope === scope
          ? {
              ...prev,
              data: {
                ...prev.data,
                messages: [...prev.data.messages.slice(-10), ...messages],
              },
            }
          : prev,
      );
    },
    replace(messages: DaemonInboxAgentState['messages']) {
      invalidateRefresh();
      setState((prev) =>
        prev && prev.client === client && prev.scope === scope
          ? {
              ...prev,
              data: { ...prev.data, messages: messages.slice(-12) },
            }
          : prev,
      );
    },
    mergeAudit(entries: readonly DaemonInboxAuditEntry[]) {
      invalidateRefresh();
      setState((prev) =>
        prev && prev.client === client && prev.scope === scope
          ? {
              ...prev,
              data: {
                ...prev.data,
                audit: mergeAuditEntries(prev.data.audit ?? [], entries),
              },
            }
          : prev,
      );
    },
    applyUndo(entry: DaemonInboxAuditEntry) {
      invalidateRefresh();
      setState((prev) => {
        if (!prev || prev.client !== client || prev.scope !== scope) {
          return prev;
        }
        const previous = prev.data.audit?.find(
          (item) => item.executionId === entry.executionId,
        );
        const audit = mergeAuditEntries(prev.data.audit ?? [], [entry]);
        const autopilot = prev.data.autopilot;
        const shouldDecrement =
          entry.kind === 'archive_session' &&
          entry.source === 'autopilot' &&
          entry.status === 'undone' &&
          previous?.status !== 'undone';
        return {
          ...prev,
          data: {
            ...prev.data,
            audit,
            ...(autopilot && shouldDecrement
              ? {
                  autopilot: {
                    ...autopilot,
                    autoArchivedCount: Math.max(
                      0,
                      autopilot.autoArchivedCount - 1,
                    ),
                  },
                }
              : {}),
          },
        };
      });
    },
    async refresh(): Promise<void> {
      const gen = ++refreshGenRef.current;
      const requestClient = client;
      const requestScope = scope;
      const data = await client.getInboxAgent?.();
      if (!data) return;
      if (
        gen !== refreshGenRef.current ||
        latestRef.current.client !== requestClient ||
        latestRef.current.scope !== requestScope
      ) {
        return;
      }
      setState((prev) =>
        prev && prev.client === requestClient && prev.scope === requestScope
          ? {
              ...prev,
              data: { ...data, messages: prev.data.messages },
            }
          : prev,
      );
    },
    setAutopilot(autopilot: DaemonInboxAutopilotStatus) {
      invalidateRefresh();
      setState((prev) =>
        prev && prev.client === client && prev.scope === scope
          ? { ...prev, data: { ...prev.data, autopilot } }
          : prev,
      );
    },
  };
}

type InboxAgentInitial = Omit<
  NonNullable<ReturnType<typeof useInboxAgent>>,
  'mergeAudit' | 'applyUndo' | 'refresh' | 'setAutopilot'
> & {
  mergeAudit?: (entries: readonly DaemonInboxAuditEntry[]) => void;
  applyUndo?: (entry: DaemonInboxAuditEntry) => void;
  refresh?: () => Promise<void>;
  setAutopilot?: (autopilot: DaemonInboxAutopilotStatus) => void;
};

const DEFAULT_VISIBLE_ACTIONS = 20;
const AUTO_COLLAPSE_THRESHOLD = 10;
const DEFAULT_VISIBLE_GROUP_EVENTS = 10;
const LOAD_MORE_STEP = 20;
const MAX_EXECUTE_BATCH = 100;

export function InboxAgent({
  client,
  initial,
  workspaces,
  currentCwd,
  narrow,
  onClose,
  onEvents = onClose,
  onExitInbox,
  onOpenAsk,
  decisions,
  start,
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
  onSettingsDirtyChange,
  onOpenModelSettings,
  settingsResetToken,
  manualTrigger = 0,
  manualHandoff,
  analysisSequence,
  advanceAnalysisSequence,
  analysisRequestGate,
  allowNumberLink = false,
}: {
  onEvents?: () => void;
  onExitInbox?: () => void;
  onOpenAsk?: () => void;
  start?: Bucket | 'settings';
  decisions?: InboxDecisionSnapshot;
  attention?: React.ReactNode;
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
  onSettingsDirtyChange?: (dirty: boolean) => void;
  onOpenModelSettings?: () => void;
  settingsResetToken?: number;
  manualTrigger?: number;
  manualHandoff?: InboxAskManualHandoff & { seq: number };
  analysisSequence?: number;
  advanceAnalysisSequence?: () => number;
  analysisRequestGate?: InboxAnalysisRequestGate;
  client: DaemonClient;
  initial: InboxAgentInitial;
  workspaces?: readonly DaemonWorkspaceCapability[];
  currentCwd?: string;
  narrow: boolean;
  onClose: () => void;
  allowNumberLink?: boolean;
}) {
  const { t } = useI18n();
  const [schedulerOpen, setSchedulerOpen] = useState(
    start === 'settings' || Boolean(decisions?.available),
  );
  const [caseDetailOpen, setCaseDetailOpen] = useState(false);
  const closeCaseDetailRef = useRef<(() => void) | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const canLeaveSettings = () =>
    !settingsDirty ||
    window.confirm(t('eventInbox.schedulerSettings.confirmDiscard'));
  useEffect(() => {
    onSettingsDirtyChange?.(settingsDirty);
  }, [onSettingsDirtyChange, settingsDirty]);
  useEffect(
    () => () => onSettingsDirtyChange?.(false),
    [onSettingsDirtyChange],
  );
  useEffect(() => {
    if (manualTrigger > 0) setSchedulerOpen(false);
  }, [manualTrigger]);
  const actionIdPrefix = useId();
  const [model, setModel] = useState(() => resolveDefaultModelId(initial));
  const userSelectedModel = useRef(false);
  const [question, setQuestion] = useState('');
  const { messages } = initial;
  const [result, setResult] = useState<DaemonInboxAnalysis>();
  const [source, setSource] = useState<DaemonInboxEvent>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [selectedActionIds, setSelectedActionIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [actionOutcomes, setActionOutcomes] = useState<
    Readonly<Record<string, DaemonInboxAuditEntry>>
  >({});
  const [executing, setExecuting] = useState(false);
  const [executeError, setExecuteError] = useState(false);
  const [localAudit, setLocalAudit] = useState<
    readonly DaemonInboxAuditEntry[]
  >([]);
  const [auditExpanded, setAuditExpanded] = useState(true);
  const [escalationsExpanded, setEscalationsExpanded] = useState(true);
  const [deferredExpanded, setDeferredExpanded] = useState(true);
  const [groupsExpanded, setGroupsExpanded] = useState(true);
  const [executableLimit, setExecutableLimit] = useState(
    DEFAULT_VISIBLE_ACTIONS,
  );
  const [escalationLimit, setEscalationLimit] = useState(
    DEFAULT_VISIBLE_ACTIONS,
  );
  const [deferredLimit, setDeferredLimit] = useState(DEFAULT_VISIBLE_ACTIONS);
  const [expandedGroupKeys, setExpandedGroupKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [undoingIds, setUndoingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [undoErrorIds, setUndoErrorIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const pending = useRef<AbortController | null>(null);
  const executingRef = useRef<AbortController | null>(null);
  const undoingRefs = useRef<Map<string, AbortController>>(new Map());
  const planGenRef = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const appliedHandoffRef = useRef(0);
  const resultSeqRef = useRef(-1);
  const latestSequenceRef = useRef(analysisSequence ?? 0);
  latestSequenceRef.current = analysisSequence ?? latestSequenceRef.current;

  const selectedModel = initial.models.some((entry) => entry.id === model)
    ? model
    : '';
  const resetModelResult = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    if (result && result === manualHandoff?.result) {
      advanceAnalysisSequence?.();
    }
    planGenRef.current += 1;
    resultSeqRef.current = -1;
    setResult(undefined);
    setSource(undefined);
    setFailed(false);
    setSelectedActionIds(new Set());
    setActionOutcomes({});
    setExecuteError(false);
  }, [advanceAnalysisSequence, manualHandoff?.result, result]);

  useEffect(() => {
    const stillValid = Boolean(
      model && initial.models.some((entry) => entry.id === model),
    );
    if (stillValid) return;
    if (model) {
      userSelectedModel.current = false;
      resetModelResult();
      setModel(resolveDefaultModelId(initial));
      return;
    }
    if (!userSelectedModel.current) {
      const next = resolveDefaultModelId(initial);
      if (next) setModel(next);
    }
  }, [initial, model, resetModelResult]);

  useEffect(() => {
    if (!manualHandoff || manualHandoff.seq <= appliedHandoffRef.current) {
      return;
    }
    appliedHandoffRef.current = manualHandoff.seq;
    const handoffSequence =
      manualHandoff.analysisSequence ?? latestSequenceRef.current;
    if (
      analysisSequence !== undefined &&
      handoffSequence !== latestSequenceRef.current
    ) {
      return;
    }
    if (result && resultSeqRef.current === handoffSequence) {
      setSchedulerOpen(false);
      return;
    }
    resultSeqRef.current = handoffSequence;
    planGenRef.current += 1;
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    if (initial.models.some((entry) => entry.id === manualHandoff.model)) {
      userSelectedModel.current = true;
      setModel(manualHandoff.model);
    }
    setSource(undefined);
    setFailed(false);
    setResult(manualHandoff.result);
    setSelectedActionIds(
      defaultSelectedActionIds(manualHandoff.result.actions),
    );
    setActionOutcomes({});
    setExecuteError(false);
    setExecutableLimit(DEFAULT_VISIBLE_ACTIONS);
    setEscalationLimit(DEFAULT_VISIBLE_ACTIONS);
    setDeferredLimit(DEFAULT_VISIBLE_ACTIONS);
    const nextActions = manualHandoff.result.actions ?? [];
    const nextEscalationCount = nextActions.filter(
      (action) => action.kind === 'escalate_human',
    ).length;
    const nextDeferredCount = nextActions.filter(
      (action) =>
        !isExecutableAction(action) && action.kind !== 'escalate_human',
    ).length;
    const knownEventIds = new Set(
      manualHandoff.result.events.map((event) => event.id),
    );
    const nextGroupEventCount = manualHandoff.result.groups.reduce(
      (sum, group) =>
        sum +
        [...new Set(group.eventIds)].filter((id) => knownEventIds.has(id))
          .length,
      0,
    );
    setEscalationsExpanded(nextEscalationCount <= AUTO_COLLAPSE_THRESHOLD);
    setDeferredExpanded(nextDeferredCount <= AUTO_COLLAPSE_THRESHOLD);
    setGroupsExpanded(
      nextActions.length === 0 ||
        nextGroupEventCount <= AUTO_COLLAPSE_THRESHOLD,
    );
    setExpandedGroupKeys(new Set());
    setSchedulerOpen(false);
  }, [analysisSequence, initial.models, manualHandoff, result]);

  useEffect(() => {
    if (analysisSequence === undefined) return;
    if (resultSeqRef.current === analysisSequence) return;
    planGenRef.current += 1;
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setResult(undefined);
    setSource(undefined);
    setFailed(false);
    setSelectedActionIds(new Set());
    setActionOutcomes({});
    setExecuteError(false);
    setExecutableLimit(DEFAULT_VISIBLE_ACTIONS);
    setEscalationLimit(DEFAULT_VISIBLE_ACTIONS);
    setDeferredLimit(DEFAULT_VISIBLE_ACTIONS);
    setExpandedGroupKeys(new Set());
  }, [analysisSequence]);

  useEffect(() => {
    if (!source) backButton.current?.focus();
  }, [source]);

  useEffect(() => {
    const undoMap = undoingRefs.current;
    return () => {
      pending.current?.abort();
      pending.current = null;
      executingRef.current?.abort();
      for (const controller of undoMap.values()) controller.abort();
      undoMap.clear();
    };
  }, []);

  useEffect(() => {
    if (list.current) {
      list.current.scrollTop = list.current.scrollHeight;
      list.current.parentElement?.scrollTo?.(0, 0);
    }
  }, [messages]);

  const canExecute = typeof client.executeInboxActions === 'function';
  const canUndoRpc = typeof client.undoInboxAction === 'function';

  const audit = useMemo(
    () => mergeAuditEntries(initial.audit ?? [], localAudit),
    [initial.audit, localAudit],
  );

  const proposedActions = useMemo(() => result?.actions ?? [], [result]);
  const executableActions = useMemo(
    () => proposedActions.filter(isExecutableAction),
    [proposedActions],
  );
  const escalationActions = useMemo(
    () => proposedActions.filter((a) => a.kind === 'escalate_human'),
    [proposedActions],
  );
  const deferredActions = useMemo(
    () =>
      proposedActions.filter(
        (a) => !isExecutableAction(a) && a.kind !== 'escalate_human',
      ),
    [proposedActions],
  );

  const runnableExecutableIds = useMemo(
    () =>
      executableActions
        .filter((a) => !isActionSettled(actionOutcomes[a.actionId]?.status))
        .map((a) => a.actionId),
    [executableActions, actionOutcomes],
  );

  const selectedExecutableIds = useMemo(
    () => runnableExecutableIds.filter((id) => selectedActionIds.has(id)),
    [runnableExecutableIds, selectedActionIds],
  );

  const allRunnableSelected =
    runnableExecutableIds.length > 0 &&
    selectedExecutableIds.length === runnableExecutableIds.length;

  async function submit() {
    if (!selectedModel || pending.current || executingRef.current) return;
    const controller = new AbortController();
    const requestToken = analysisRequestGate?.begin(controller);
    pending.current = controller;
    setBusy(true);
    setFailed(false);
    const text = question.trim();
    try {
      const reply = await analyzeInboxWithBusyRetry(
        client,
        {
          modelServiceId: selectedModel,
          ...(text ? { question: text } : {}),
        },
        controller.signal,
        {
          canRetry: () =>
            pending.current === controller &&
            (requestToken === undefined ||
              analysisRequestGate?.isCurrent(requestToken) !== false),
        },
      );
      if (controller.signal.aborted) return;
      if (
        requestToken !== undefined &&
        !analysisRequestGate?.isCurrent(requestToken)
      ) {
        return;
      }
      const committedSequence = advanceAnalysisSequence?.();
      if (committedSequence !== undefined) {
        resultSeqRef.current = committedSequence;
      } else if (analysisSequence !== undefined) {
        resultSeqRef.current = latestSequenceRef.current;
      }
      const turn = [
        { role: 'user' as const, text: text || t('eventInbox.agent.analyze') },
        { role: 'assistant' as const, text: reply.answer },
      ];
      if (reply.reset) initial.replace(turn);
      else initial.append(turn);
      planGenRef.current += 1;
      const nextActions = reply.actions ?? [];
      const nextEscalationCount = nextActions.filter(
        (a) => a.kind === 'escalate_human',
      ).length;
      const nextDeferredCount = nextActions.filter(
        (a) => !isExecutableAction(a) && a.kind !== 'escalate_human',
      ).length;
      const knownEventIds = new Set(reply.events.map((event) => event.id));
      const nextGroupEventCount = reply.groups.reduce(
        (sum, group) =>
          sum +
          [...new Set(group.eventIds)].filter((id) => knownEventIds.has(id))
            .length,
        0,
      );
      setQuestion('');
      setSource(undefined);
      setResult(reply);
      setSelectedActionIds(defaultSelectedActionIds(reply.actions));
      setActionOutcomes({});
      setExecuteError(false);
      setExecutableLimit(DEFAULT_VISIBLE_ACTIONS);
      setEscalationLimit(DEFAULT_VISIBLE_ACTIONS);
      setDeferredLimit(DEFAULT_VISIBLE_ACTIONS);
      setEscalationsExpanded(nextEscalationCount <= AUTO_COLLAPSE_THRESHOLD);
      setDeferredExpanded(nextDeferredCount <= AUTO_COLLAPSE_THRESHOLD);
      setGroupsExpanded(
        nextActions.length === 0 ||
          nextGroupEventCount <= AUTO_COLLAPSE_THRESHOLD,
      );
      setExpandedGroupKeys(new Set());
    } catch {
      if (
        !controller.signal.aborted &&
        (requestToken === undefined ||
          analysisRequestGate?.isCurrent(requestToken))
      ) {
        setFailed(true);
      }
    } finally {
      if (requestToken !== undefined) analysisRequestGate?.end(requestToken);
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  function toggleAction(actionId: string, checked: boolean) {
    setSelectedActionIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(actionId);
      else next.delete(actionId);
      return next;
    });
  }

  async function handleExecute() {
    if (
      !canExecute ||
      pending.current ||
      executingRef.current ||
      selectedExecutableIds.length === 0
    ) {
      return;
    }
    const actionIds = [...selectedExecutableIds];
    const planGen = planGenRef.current;
    const controller = new AbortController();
    executingRef.current = controller;
    setExecuting(true);
    setExecuteError(false);
    try {
      for (let i = 0; i < actionIds.length; i += MAX_EXECUTE_BATCH) {
        const chunk = actionIds.slice(i, i + MAX_EXECUTE_BATCH);
        const response = await client.executeInboxActions(
          { actionIds: chunk, confirmed: true },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (response.results.length > 0) {
          setLocalAudit((prev) => mergeAuditEntries(prev, response.results));
          initial.mergeAudit?.(response.results);
          setAuditExpanded(true);
        }
        if (planGenRef.current === planGen) {
          setActionOutcomes((prev) => {
            const next = { ...prev };
            for (const entry of response.results) {
              next[entry.actionId] = entry;
            }
            return next;
          });
          const executedSet = new Set(chunk);
          for (const entry of response.results) executedSet.add(entry.actionId);
          setSelectedActionIds((prev) => {
            const next = new Set(prev);
            for (const id of executedSet) next.delete(id);
            return next;
          });
        }
      }
    } catch {
      if (!controller.signal.aborted) setExecuteError(true);
    } finally {
      executingRef.current = null;
      decisions?.refresh();
      if (!controller.signal.aborted) setExecuting(false);
    }
  }

  async function handleUndo(executionId: string) {
    if (!canUndoRpc || undoingRefs.current.has(executionId)) return;
    const controller = new AbortController();
    undoingRefs.current.set(executionId, controller);
    setUndoingIds((prev) => {
      const next = new Set(prev);
      next.add(executionId);
      return next;
    });
    setUndoErrorIds((prev) => {
      if (!prev.has(executionId)) return prev;
      const next = new Set(prev);
      next.delete(executionId);
      return next;
    });
    try {
      const response = await client.undoInboxAction(
        { executionId },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const updated = response.entry;
      setLocalAudit((prev) => mergeAuditEntries(prev, [updated]));
      if (initial.applyUndo) initial.applyUndo(updated);
      else initial.mergeAudit?.([updated]);
      setActionOutcomes((prev) => {
        const current = prev[updated.actionId];
        if (!current || current.executionId !== updated.executionId) {
          return prev;
        }
        return { ...prev, [updated.actionId]: updated };
      });
    } catch {
      if (!controller.signal.aborted) {
        setUndoErrorIds((prev) => {
          const next = new Set(prev);
          next.add(executionId);
          return next;
        });
      }
    } finally {
      undoingRefs.current.delete(executionId);
      decisions?.refresh();
      if (!controller.signal.aborted) {
        setUndoingIds((prev) => {
          if (!prev.has(executionId)) return prev;
          const next = new Set(prev);
          next.delete(executionId);
          return next;
        });
      }
    }
  }

  const events = new Map(result?.events.map((event) => [event.id, event]));
  const canInspect = (event: DaemonInboxEvent) =>
    canInspectInboxSource(event, workspaces);
  const inspecting = source && canInspect(source);
  useEffect(() => {
    if (source && !inspecting) setSource(undefined);
  }, [inspecting, source]);
  function back() {
    if (schedulerOpen && closeCaseDetailRef.current) {
      closeCaseDetailRef.current();
      return;
    }
    if (source && inspecting) {
      setSource(undefined);
      return;
    }
    if (!canLeaveSettings()) return;
    setSource(undefined);
    onClose();
  }
  const backRef = useRef(back);
  backRef.current = back;
  const canHandleAgentEscape = (event: KeyboardEvent) => {
    const target = event.composedPath()[0] ?? event.target;
    return (
      !(target instanceof Element && target.closest('[data-sidebar-shell]')) &&
      !isEditableTarget(target)
    );
  };
  useOverlayLayer({
    band: 'page',
    canHandleEscape: canHandleAgentEscape,
    onEscape: () => back(),
  });
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.key !== 'Escape'
      )
        return;
      if (
        hasOpenOverlay('popup') ||
        hasOpenOverlay('modal') ||
        hasOpenOverlay('drawer')
      )
        return;
      const target = event.composedPath()[0] ?? event.target;
      if (target instanceof Element && target.closest('[data-sidebar-shell]'))
        return;
      if (isEditableTarget(target)) return;
      event.preventDefault();
      backRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const schedulerBack =
    start === 'settings'
      ? back
      : onExitInbox &&
        (() => {
          if (canLeaveSettings()) onExitInbox();
        });
  const hasActionPlan = proposedActions.length > 0;
  return (
    <section
      className="absolute inset-0 z-30 flex bg-background text-sm"
      aria-label={t('eventInbox.agent.title')}
      data-testid="event-inbox-agent"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          event.preventDefault();
          back();
        }
      }}
    >
      <div
        className={`${narrow && inspecting ? 'hidden' : 'flex'} min-h-0 min-w-0 flex-1 flex-col gap-3 p-3`}
      >
        <header className="flex shrink-0 flex-wrap items-center gap-2">
          {!schedulerOpen ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.back')}
              ref={backButton}
              onClick={back}
            >
              <ArrowLeftIcon size={16} />
            </Button>
          ) : schedulerBack && !caseDetailOpen ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.back')}
              title={t('common.back')}
              data-testid="event-inbox-back"
              ref={backButton}
              onClick={schedulerBack}
            >
              <ArrowLeftIcon size={16} />
            </Button>
          ) : null}
          <strong>{t('eventInbox.agent.title')}</strong>
          {onOpenAsk && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="event-inbox-ask-ai-button"
              onClick={onOpenAsk}
            >
              {t('eventInbox.ask.title')}
            </Button>
          )}
          <InboxAutopilotControl
            client={client}
            initialStatus={initial.autopilot}
            audit={audit}
            onUpdated={initial.setAutopilot}
          />
        </header>
        <InboxScheduler
          client={client}
          models={initial.models}
          workspaces={workspaces}
          currentCwd={currentCwd}
          onSettingsDirty={setSettingsDirty}
          onRefreshModels={initial.refresh}
          onOpenModelSettings={onOpenModelSettings}
          settingsResetToken={settingsResetToken}
          decisions={decisions}
          start={start}
          attention={attention}
          wakeContext={wakeContext}
          briefing={briefing}
          onDismissBriefing={onDismissBriefing}
          onRetryDecisions={onRetryDecisions}
          onRefreshSessions={onRefreshSessions}
          onOpenSession={onOpenSession}
          resolveOpenSessionCwd={resolveOpenSessionCwd}
          onSelectedCaseChange={onSelectedCaseChange}
          onViewContextChange={onViewContextChange}
          onStatusChange={onStatusChange}
          open={schedulerOpen}
          onOpen={setSchedulerOpen}
          onEvents={onEvents}
          onDetailOpenChange={setCaseDetailOpen}
          closeDetailRef={closeCaseDetailRef}
          events={result?.events}
        />
        <div
          hidden={schedulerOpen}
          className="min-h-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]"
        >
          <div
            ref={list}
            className="max-h-64 space-y-2 overflow-y-auto"
            role="log"
          >
            {messages.map((message, i) => (
              <p
                key={i}
                className={`whitespace-pre-wrap rounded-md p-2 ${message.role === 'user' ? 'bg-muted' : ''}`}
              >
                <strong>
                  {message.role === 'user'
                    ? t('eventInbox.agent.you')
                    : t('eventInbox.agent.title')}
                </strong>{' '}
                · {message.text}
              </p>
            ))}
          </div>
          {result?.stats && (
            <p
              className="mt-2 text-xs text-muted-foreground"
              data-testid="inbox-agent-stats"
            >
              {[
                t('eventInbox.agent.statsTotal', {
                  count: result.stats.totalEvents,
                }),
                t('eventInbox.agent.statsClustered', {
                  count: result.stats.clusteredCount,
                }),
                t('eventInbox.agent.statsAutoClean', {
                  count: result.stats.autoCleanCandidates,
                }),
                t('eventInbox.agent.statsSuppressed', {
                  count: result.stats.suppressedActiveCount,
                }),
              ].join(' · ')}
            </p>
          )}
          {hasActionPlan && (
            <section
              className="mt-4 border-t pt-3"
              data-testid="inbox-agent-action-plan"
            >
              {executableActions.length > 0 && (
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold">
                      {t('eventInbox.agent.actionPlanTitle')}
                    </h3>
                    <div className="ms-auto flex items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={
                          !canExecute ||
                          executing ||
                          runnableExecutableIds.length === 0 ||
                          allRunnableSelected
                        }
                        onClick={() =>
                          setSelectedActionIds(new Set(runnableExecutableIds))
                        }
                      >
                        {t('eventInbox.agent.selectAll')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={
                          !canExecute ||
                          executing ||
                          selectedExecutableIds.length === 0
                        }
                        onClick={() => setSelectedActionIds(new Set())}
                      >
                        {t('eventInbox.agent.clearSelection')}
                      </Button>
                    </div>
                  </div>
                  <div className="mt-2 space-y-2">
                    {executableActions
                      .slice(0, executableLimit)
                      .map((action) => {
                        const outcome = actionOutcomes[action.actionId];
                        const isDone = isActionSettled(outcome?.status);
                        const checked =
                          !isDone && selectedActionIds.has(action.actionId);
                        const sourceEvent = events.get(action.eventId);
                        const checkboxId = `${actionIdPrefix}-${action.actionId}`;
                        const disabled = !canExecute || executing || isDone;
                        return (
                          <div
                            key={action.actionId}
                            className="rounded-md bg-muted p-2.5"
                            data-testid={`inbox-action-item-${action.actionId}`}
                          >
                            <div className="flex items-start gap-2">
                              <Checkbox
                                id={checkboxId}
                                className="mt-0.5"
                                checked={checked}
                                disabled={disabled}
                                aria-label={action.title}
                                data-testid={`inbox-action-checkbox-${action.actionId}`}
                                onCheckedChange={(value) =>
                                  toggleAction(action.actionId, value === true)
                                }
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <label
                                    htmlFor={checkboxId}
                                    className={`font-medium ${disabled ? 'text-muted-foreground' : 'cursor-pointer'}`}
                                  >
                                    {action.title}
                                  </label>
                                  <Badge variant="secondary">
                                    {t(`eventInbox.agent.kind.${action.kind}`)}
                                  </Badge>
                                  <Badge
                                    variant={riskBadgeVariant(action.risk)}
                                  >
                                    {t(`eventInbox.agent.risk.${action.risk}`)}
                                  </Badge>
                                  {outcome && (
                                    <Badge
                                      variant={auditStatusBadgeVariant(
                                        outcome.status,
                                      )}
                                      data-testid={`inbox-action-outcome-${action.actionId}`}
                                    >
                                      {t(
                                        `eventInbox.agent.status.${outcome.status}`,
                                      )}
                                    </Badge>
                                  )}
                                </div>
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {action.reason}
                                </p>
                                {action.kind === 'dispatch_playbook' &&
                                  action.promptPreview && (
                                    <div className="mt-1.5 rounded border border-border/60 bg-background/70 px-2 py-1.5">
                                      <div className="text-[11px] font-medium text-muted-foreground">
                                        {t(
                                          'eventInbox.agent.promptPreviewLabel',
                                        )}
                                      </div>
                                      <pre
                                        className="mt-0.5 whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground"
                                        data-testid={`inbox-action-prompt-${action.actionId}`}
                                      >
                                        {action.promptPreview}
                                      </pre>
                                    </div>
                                  )}
                                {outcome?.detail && (
                                  <p
                                    className={`mt-1 text-xs ${outcome.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}
                                  >
                                    {outcome.detail}
                                  </p>
                                )}
                                {sourceEvent &&
                                  (canInspect(sourceEvent) ||
                                    sourceEvent.eventNumber !== undefined) && (
                                    <div className="mt-1.5 space-y-1">
                                      <InboxNumber
                                        event={sourceEvent}
                                        allowLink={
                                          allowNumberLink &&
                                          canInspect(sourceEvent)
                                        }
                                      />
                                      {canInspect(sourceEvent) && (
                                        <Button
                                          type="button"
                                          variant="outline"
                                          size="xs"
                                          onClick={() => setSource(sourceEvent)}
                                        >
                                          {t('eventInbox.agent.inspectSource')}
                                        </Button>
                                      )}
                                    </div>
                                  )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                  {executableActions.length > executableLimit && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="mt-2"
                      data-testid="inbox-agent-executable-more"
                      onClick={() =>
                        setExecutableLimit((prev) => prev + LOAD_MORE_STEP)
                      }
                    >
                      {t('eventInbox.agent.showMore', {
                        count: Math.min(
                          executableActions.length - executableLimit,
                          LOAD_MORE_STEP,
                        ),
                      })}
                    </Button>
                  )}
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        !canExecute ||
                        busy ||
                        executing ||
                        selectedExecutableIds.length === 0
                      }
                      data-testid="inbox-agent-approve-run"
                      onClick={() => void handleExecute()}
                    >
                      {executing
                        ? t('eventInbox.agent.executing')
                        : t('eventInbox.agent.approveAndRun', {
                            count: selectedExecutableIds.length,
                          })}
                    </Button>
                    {!canExecute && (
                      <span className="text-xs text-muted-foreground">
                        {t('eventInbox.agent.executionUnavailable')}
                      </span>
                    )}
                  </div>
                  {executeError && (
                    <p role="alert" className="mt-1.5 text-xs text-destructive">
                      {t('eventInbox.agent.executeFailed')}
                    </p>
                  )}
                </div>
              )}
              {escalationActions.length > 0 && (
                <div
                  className={executableActions.length > 0 ? 'mt-3' : ''}
                  data-testid="inbox-agent-escalations"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-auto px-1 py-1 font-semibold"
                    aria-expanded={escalationsExpanded}
                    data-testid="inbox-agent-escalations-toggle"
                    onClick={() => setEscalationsExpanded((prev) => !prev)}
                  >
                    {escalationsExpanded ? (
                      <ChevronDownIcon size={14} aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon size={14} aria-hidden="true" />
                    )}
                    <span>
                      {t('eventInbox.agent.escalationsTitle')} (
                      {escalationActions.length})
                    </span>
                  </Button>
                  {escalationsExpanded && (
                    <div className="mt-2 space-y-2">
                      {escalationActions
                        .slice(0, escalationLimit)
                        .map((action) => {
                          const sourceEvent = events.get(action.eventId);
                          return (
                            <div
                              key={action.actionId}
                              className="rounded-md bg-muted p-2.5"
                              data-testid={`inbox-escalation-item-${action.actionId}`}
                            >
                              <div className="flex flex-wrap items-center gap-1.5">
                                <strong className="font-medium">
                                  {action.title}
                                </strong>
                                <Badge variant="outline">
                                  {t('eventInbox.agent.readOnlyBadge')}
                                </Badge>
                                <Badge variant={riskBadgeVariant(action.risk)}>
                                  {t(`eventInbox.agent.risk.${action.risk}`)}
                                </Badge>
                              </div>
                              <p className="mt-1 text-xs text-muted-foreground">
                                {action.reason}
                              </p>
                              {sourceEvent && (
                                <div className="mt-2 space-y-1">
                                  <InboxNumber
                                    event={sourceEvent}
                                    allowLink={
                                      allowNumberLink && canInspect(sourceEvent)
                                    }
                                  />
                                  <Button
                                    type="button"
                                    variant="outline"
                                    className="h-auto w-full justify-start whitespace-normal py-1.5 text-start text-xs"
                                    disabled={!canInspect(sourceEvent)}
                                    onClick={() => setSource(sourceEvent)}
                                  >
                                    <span className="min-w-0">
                                      {sourceEvent.summary} ·{' '}
                                      {new Date(
                                        sourceEvent.occurredAt,
                                      ).toLocaleString()}
                                    </span>
                                  </Button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      {escalationActions.length > escalationLimit && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          data-testid="inbox-agent-escalations-more"
                          onClick={() =>
                            setEscalationLimit((prev) => prev + LOAD_MORE_STEP)
                          }
                        >
                          {t('eventInbox.agent.showMore', {
                            count: Math.min(
                              escalationActions.length - escalationLimit,
                              LOAD_MORE_STEP,
                            ),
                          })}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {deferredActions.length > 0 && (
                <div
                  className={
                    executableActions.length > 0 || escalationActions.length > 0
                      ? 'mt-3'
                      : ''
                  }
                  data-testid="inbox-agent-deferred"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-auto px-1 py-1 font-semibold"
                    aria-expanded={deferredExpanded}
                    data-testid="inbox-agent-deferred-toggle"
                    onClick={() => setDeferredExpanded((prev) => !prev)}
                  >
                    {deferredExpanded ? (
                      <ChevronDownIcon size={14} aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon size={14} aria-hidden="true" />
                    )}
                    <span>
                      {t('eventInbox.agent.deferredTitle')} (
                      {deferredActions.length})
                    </span>
                  </Button>
                  {deferredExpanded && (
                    <div className="mt-2 space-y-2">
                      {deferredActions.slice(0, deferredLimit).map((action) => {
                        const sourceEvent = events.get(action.eventId);
                        return (
                          <div
                            key={action.actionId}
                            className="rounded-md bg-muted p-2.5"
                            data-testid={`inbox-deferred-item-${action.actionId}`}
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <strong className="font-medium">
                                {action.title}
                              </strong>
                              <Badge variant="outline">
                                {t(`eventInbox.agent.kind.${action.kind}`)}
                              </Badge>
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {action.reason}
                            </p>
                            {sourceEvent &&
                              (canInspect(sourceEvent) ||
                                sourceEvent.eventNumber !== undefined) && (
                                <div className="mt-1.5 space-y-1">
                                  <InboxNumber
                                    event={sourceEvent}
                                    allowLink={
                                      allowNumberLink && canInspect(sourceEvent)
                                    }
                                  />
                                  {canInspect(sourceEvent) && (
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="xs"
                                      onClick={() => setSource(sourceEvent)}
                                    >
                                      {t('eventInbox.agent.inspectSource')}
                                    </Button>
                                  )}
                                </div>
                              )}
                          </div>
                        );
                      })}
                      {deferredActions.length > deferredLimit && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          data-testid="inbox-agent-deferred-more"
                          onClick={() =>
                            setDeferredLimit((prev) => prev + LOAD_MORE_STEP)
                          }
                        >
                          {t('eventInbox.agent.showMore', {
                            count: Math.min(
                              deferredActions.length - deferredLimit,
                              LOAD_MORE_STEP,
                            ),
                          })}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
          {audit.length > 0 && (
            <section
              className="mt-4 border-t pt-2"
              data-testid="inbox-agent-audit"
            >
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="h-auto px-1 py-1 font-semibold"
                aria-expanded={auditExpanded}
                data-testid="inbox-agent-audit-toggle"
                onClick={() => setAuditExpanded((prev) => !prev)}
              >
                {auditExpanded ? (
                  <ChevronDownIcon size={14} aria-hidden="true" />
                ) : (
                  <ChevronRightIcon size={14} aria-hidden="true" />
                )}
                <span>
                  {t('eventInbox.agent.auditTitle', { count: audit.length })}
                </span>
              </Button>
              {auditExpanded && (
                <div className="mt-2 max-h-48 space-y-2 overflow-y-auto">
                  {audit.map((entry) => {
                    const showUndo =
                      entry.canUndo === true &&
                      entry.status === 'succeeded' &&
                      canUndoRpc;
                    const isUndoing = undoingIds.has(entry.executionId);
                    const hasUndoError = undoErrorIds.has(entry.executionId);
                    return (
                      <div
                        key={entry.executionId}
                        className="rounded-md bg-muted p-2.5"
                        data-testid={`inbox-audit-entry-${entry.executionId}`}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium">{entry.title}</span>
                          {entry.source === 'autopilot' && (
                            <Badge
                              variant="outline"
                              data-testid={`inbox-audit-source-${entry.executionId}`}
                            >
                              {t('eventInbox.agent.autopilotBadge')}
                            </Badge>
                          )}
                          <Badge
                            variant={auditStatusBadgeVariant(entry.status)}
                            data-testid={`inbox-audit-status-${entry.executionId}`}
                          >
                            {t(`eventInbox.agent.status.${entry.status}`)}
                          </Badge>
                          {showUndo && (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              className="ms-auto"
                              disabled={isUndoing}
                              data-testid={`inbox-audit-undo-${entry.executionId}`}
                              onClick={() => void handleUndo(entry.executionId)}
                            >
                              {isUndoing
                                ? t('common.loading')
                                : t('eventInbox.agent.undo')}
                            </Button>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {t(`eventInbox.agent.kind.${entry.kind}`)} ·{' '}
                          {new Date(entry.executedAt).toLocaleString()}
                          {entry.source === 'autopilot' && (
                            <span
                              data-testid={`inbox-audit-target-${entry.executionId}`}
                            >
                              {' · '}
                              {entry.workspaceId}/{entry.sessionId}
                            </span>
                          )}
                        </p>
                        {entry.detail && (
                          <p
                            className={`mt-1 text-xs ${entry.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}
                          >
                            {entry.detail}
                          </p>
                        )}
                        {hasUndoError && (
                          <p
                            role="alert"
                            className="mt-1 text-xs text-destructive"
                          >
                            {t('eventInbox.agent.undoFailed')}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
          {(result?.groups.length ?? 0) > 0 &&
            (() => {
              const renderGroups = (asSections: boolean) =>
                (['human', 'watch', 'info'] as const).map((disposition) => {
                  const groups = result?.groups.filter(
                    (g) => g.disposition === disposition,
                  );
                  if (!groups?.length) return null;
                  const content = (
                    <>
                      <h3 className="font-semibold">
                        {t(`eventInbox.agent.${disposition}`)}
                      </h3>
                      {groups.map((group, i) => {
                        const groupKey = `${disposition}:${i}`;
                        const uniqueIds = [...new Set(group.eventIds)].filter(
                          (id) => events.has(id),
                        );
                        const expanded = expandedGroupKeys.has(groupKey);
                        const visibleIds = expanded
                          ? uniqueIds
                          : uniqueIds.slice(0, DEFAULT_VISIBLE_GROUP_EVENTS);
                        return (
                          <div key={i} className="mt-2 rounded-md bg-muted p-3">
                            <strong>{group.title}</strong>
                            <p className="text-muted-foreground">
                              {group.reason}
                            </p>
                            {visibleIds.map((id) => {
                              const event = events.get(id);
                              if (!event) return null;
                              return (
                                <div key={id} className="mt-2 space-y-1">
                                  <InboxNumber
                                    event={event}
                                    allowLink={
                                      allowNumberLink && canInspect(event)
                                    }
                                  />
                                  <Button
                                    variant="outline"
                                    className="h-auto w-full justify-start whitespace-normal py-2 text-start"
                                    disabled={!canInspect(event)}
                                    onClick={() => setSource(event)}
                                  >
                                    <span className="min-w-0">
                                      {event.summary} ·{' '}
                                      {new Date(
                                        event.occurredAt,
                                      ).toLocaleString()}
                                    </span>
                                  </Button>
                                </div>
                              );
                            })}
                            {!expanded &&
                              uniqueIds.length >
                                DEFAULT_VISIBLE_GROUP_EVENTS && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  className="mt-2"
                                  data-testid={`inbox-group-more-${disposition}-${i}`}
                                  onClick={() =>
                                    setExpandedGroupKeys((prev) => {
                                      const next = new Set(prev);
                                      next.add(groupKey);
                                      return next;
                                    })
                                  }
                                >
                                  {t('eventInbox.agent.showMore', {
                                    count:
                                      uniqueIds.length -
                                      DEFAULT_VISIBLE_GROUP_EVENTS,
                                  })}
                                </Button>
                              )}
                          </div>
                        );
                      })}
                    </>
                  );
                  return asSections ? (
                    <section key={disposition} className="mt-4 border-t pt-2">
                      {content}
                    </section>
                  ) : (
                    <div key={disposition} className="mt-3">
                      {content}
                    </div>
                  );
                });
              return hasActionPlan ? (
                <section
                  className="mt-4 border-t pt-2"
                  data-testid="inbox-agent-groups"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-auto px-1 py-1 font-semibold"
                    aria-expanded={groupsExpanded}
                    data-testid="inbox-agent-groups-toggle"
                    onClick={() => setGroupsExpanded((prev) => !prev)}
                  >
                    {groupsExpanded ? (
                      <ChevronDownIcon size={14} aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon size={14} aria-hidden="true" />
                    )}
                    <span>
                      {t('eventInbox.agent.groupsTitle', {
                        count: result?.groups.length ?? 0,
                      })}
                    </span>
                  </Button>
                  {groupsExpanded && renderGroups(false)}
                </section>
              ) : (
                renderGroups(true)
              );
            })()}
        </div>
        <p hidden={schedulerOpen} className="text-xs text-muted-foreground">
          {hasActionPlan
            ? t('eventInbox.agent.noticeCopilot')
            : t('eventInbox.agent.notice')}
        </p>
        {!schedulerOpen && failed && (
          <p role="alert" className="text-xs text-destructive">
            {t('eventInbox.agent.failed')}
          </p>
        )}
        {!schedulerOpen && initial.models.length > 0 && (
          <>
            <select
              className="h-9 w-full rounded-md border bg-background px-2 text-foreground"
              aria-label={t('eventInbox.agent.model')}
              value={selectedModel}
              disabled={busy || executing}
              onChange={(event) => {
                userSelectedModel.current = true;
                resetModelResult();
                setModel(event.target.value);
              }}
            >
              <option value="" disabled>
                {t('eventInbox.agent.model')}
              </option>
              {initial.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
            <form
              className="flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Input
                className="min-w-0"
                placeholder={t('eventInbox.agent.question')}
                aria-label={t('eventInbox.agent.question')}
                disabled={busy || executing}
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
              />
              <Button
                type="submit"
                disabled={!selectedModel || busy || executing}
              >
                {busy
                  ? t('common.loading')
                  : question.trim()
                    ? t('eventInbox.agent.ask')
                    : t('eventInbox.agent.analyze')}
              </Button>
            </form>
          </>
        )}
      </div>
      {inspecting && (
        <SourcePreview
          key={source.id}
          client={client}
          source={source}
          onBack={back}
          allowNumberLink={allowNumberLink}
        />
      )}
    </section>
  );
}

export function SourcePreview({
  client,
  source,
  onBack,
  allowNumberLink = false,
}: {
  client: DaemonClient;
  source: DaemonInboxEvent;
  onBack: () => void;
  allowNumberLink?: boolean;
}) {
  const { language, t } = useI18n();
  const theme = useTheme();
  const [blocks, setBlocks] = useState<
    readonly DaemonTranscriptBlock[] | null
  >();
  useEffect(() => {
    let active = true;
    void client
      .workspaceById(source.workspaceId!)
      .getSessionTranscriptPage(source.sessionId!, {
        direction: 'backward',
        limit: 250,
      })
      .then((page) => {
        if (!active) return;
        if (page.partial || page.replayError) {
          setBlocks(null);
          return;
        }
        setBlocks(
          reduceDaemonTranscriptEvents(
            createDaemonTranscriptState(),
            page.events.flatMap((event) => normalizeDaemonEvent(event)),
          ).blocks,
        );
      })
      .catch(() => {
        if (active) setBlocks(null);
      });
    return () => {
      active = false;
    };
  }, [client, source]);
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col border-s"
      data-vaul-no-drag
    >
      <header className="flex items-start gap-2 border-b p-3">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('common.back')}
          autoFocus
          onClick={onBack}
          data-testid="inbox-source-back"
        >
          <ArrowLeftIcon size={16} />
        </Button>
        <div className="min-w-0 flex-1">
          <strong className="block truncate">{source.summary}</strong>
          <div className="mt-1">
            <InboxNumber event={source} allowLink={allowNumberLink} />
          </div>
        </div>
      </header>
      {blocks?.length ? (
        <WebShellTranscript
          blocks={blocks}
          language={language}
          theme={theme}
          renderMode="readonly"
        />
      ) : (
        <p role="status" className="p-3">
          {blocks === undefined
            ? t('common.loading')
            : t('eventInbox.agent.unavailable')}
        </p>
      )}
    </div>
  );
}
