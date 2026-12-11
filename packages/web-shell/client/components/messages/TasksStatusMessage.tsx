import { MachineText } from '../ui/machine-text';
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
  type ReactNode,
} from 'react';
import type {
  DaemonSessionMonitorTaskStatus,
  DaemonSessionShellTaskRuntime,
  DaemonSessionShellTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
  DaemonSessionWorkflowTasksStatus,
} from '@qwen-code/sdk/daemon';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { isSessionDisconnectedError } from '../../utils/sessionErrors';
import {
  computeAgentTreeInfo,
  computeUserBlockingIds,
  reorderChildrenUnderParents,
  TREE_INDENT_MAX_LEVELS,
  type AgentTreeInfo,
} from './agentForest';
import {
  useActions,
  useConnection,
  type DaemonSessionActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useDelayedGlobalKeyDown } from '../../hooks/useDelayedGlobalKeyDown';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { formatRuntime } from '../../utils/formatRuntime';
import { formatContextTokens } from '../../utils/formatTokenCount';
import { createSentinelSerializer } from '../../utils/sentinelMessage';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import { useTranscriptRenderMode } from '../../transcriptRenderMode';
import { PlanExecutionView } from './PlanExecutionView';
import type { OpenSubagentDetails } from '../../subagentDetailsContext';
import { WorkflowExecutionView } from './WorkflowExecutionView';
import {
  localizeAgentTypeName,
  localizeToolDisplayName,
  sanitizeControlChars,
} from './toolFormatting';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import styles from './TasksStatusMessage.module.css';

const ACTIVE_EVENT = 'web-shell:tasks-panel-active';
const REFRESH_INTERVAL_MS = 3000;
const LIST_MAX_ROWS = 8;
// Compact web panel budget — intentionally smaller than core's
// MAX_RECENT_ACTIVITIES (10) retention cap, which the CLI's full-height
// detail dialog renders in full.
const MAX_DISPLAYED_ACTIVITIES = 5;

type DaemonSessionTaskStatus = DaemonSessionTaskWithWorkflowStatus;
type DaemonSessionTasksStatus = DaemonSessionWorkflowTasksStatus;
type LegacyTaskStatus = Exclude<
  DaemonSessionTaskWithWorkflowStatus,
  { kind: 'workflow' }
>;

export interface SerializedTasksMessage {
  snapshot: DaemonSessionTasksStatus;
}

export type TasksStatusView = 'all' | 'workflow-active' | 'workflow-history';

const {
  serialize: serializeTasksStatusMessage,
  parse: parseRawTasksStatusMessage,
} = createSentinelSerializer<SerializedTasksMessage>(
  'web-shell:tasks-status:v1:',
);

function parseTasksStatusMessage(
  content: string,
): SerializedTasksMessage | null {
  const parsed = parseRawTasksStatusMessage(content);
  if (!parsed || !parsed.snapshot) return null;
  return parsed;
}

export { serializeTasksStatusMessage, parseTasksStatusMessage };

type TasksPanelStep = 'list' | 'detail';

type TaskStatus = DaemonSessionTaskStatus['status'];

function dispatchActive(id: string, sessionId: string, active: boolean): void {
  window.dispatchEvent(
    new CustomEvent(ACTIVE_EVENT, { detail: { id, sessionId, active } }),
  );
}

function isActive(task: DaemonSessionTaskStatus): boolean {
  return (
    task.status === 'running' ||
    task.status === 'pausing' ||
    task.status === 'paused'
  );
}

function sortTasks(
  tasks: DaemonSessionTaskStatus[],
): DaemonSessionTaskStatus[] {
  return [...tasks].sort((a, b) => {
    const aActive = isActive(a);
    const bActive = isActive(b);
    if (aActive !== bActive) return aActive ? -1 : 1;
    if (aActive) return b.startTime - a.startTime;
    return (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime);
  });
}

/**
 * Display order for the panel: active-first sort, then each nested agent
 * grouped under its parent as a tree. The reorder is a post-pass so a tree
 * spanning the active/terminal buckets stays contiguous at whichever
 * position its root earned. Every visible task list must use this (not bare
 * `sortTasks`) — selection is index-based, so list order IS the contract.
 */
function arrangeTasks(
  tasks: DaemonSessionTaskStatus[],
): DaemonSessionTaskStatus[] {
  return reorderChildrenUnderParents(sortTasks(tasks));
}

function tasksForView(
  tasks: DaemonSessionTaskStatus[],
  view: TasksStatusView,
): DaemonSessionTaskStatus[] {
  if (view === 'all') return arrangeTasks(tasks);
  return arrangeTasks(
    tasks.filter(
      (task) =>
        task.kind === 'workflow' &&
        (view === 'workflow-active' ? isActive(task) : !isActive(task)),
    ),
  );
}

function findWorkflowSourceTask(
  task: DaemonSessionTaskStatus,
  tasks: DaemonSessionTaskStatus[],
): Extract<DaemonSessionTaskStatus, { kind: 'workflow' }> | undefined {
  if (
    task.kind !== 'workflow' ||
    !task.sourceRunId ||
    task.sourceRunId === task.id
  ) {
    return undefined;
  }
  const source = tasks.find(
    (candidate) =>
      candidate.kind === 'workflow' && candidate.id === task.sourceRunId,
  );
  return source?.kind === 'workflow' ? source : undefined;
}

function findWorkflowHistoryTasks(
  task: DaemonSessionTaskStatus,
  tasks: DaemonSessionTaskStatus[],
): Array<Extract<DaemonSessionTaskStatus, { kind: 'workflow' }>> {
  if (task.kind !== 'workflow' || !task.workflowName) return [];
  return tasks
    .filter(
      (
        candidate,
      ): candidate is Extract<DaemonSessionTaskStatus, { kind: 'workflow' }> =>
        candidate.kind === 'workflow' &&
        candidate.id !== task.id &&
        candidate.workflowName === task.workflowName,
    )
    .sort((a, b) => b.startTime - a.startTime);
}

function statusClassName(status: TaskStatus): string {
  switch (status) {
    case 'running':
      return styles.success;
    case 'paused':
      return styles.warning;
    case 'pausing':
      return styles.warning;
    case 'completed':
      return styles.success;
    case 'failed':
      return styles.error;
    case 'cancelled':
      return styles.warning;
    default:
      return '';
  }
}

function statusLabel(
  status: TaskStatus,
  t: ReturnType<typeof useI18n>['t'],
): string {
  switch (status) {
    case 'running':
      return t('tasks.running');
    case 'completed':
      return t('tasks.completed');
    case 'failed':
      return t('tasks.failed');
    case 'cancelled':
      return t('tasks.cancelled');
    case 'paused':
      return t('tasks.paused');
    case 'pausing':
      return t('tasks.pausing');
    default:
      return status;
  }
}

function terminalStatusIcon(status: TaskStatus): string | null {
  switch (status) {
    case 'paused':
      return '⏸';
    case 'pausing':
      return '⏸';
    case 'completed':
      return '✓';
    case 'failed':
    case 'cancelled':
      return '✗';
    case 'running':
      return null;
    default:
      return null;
  }
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={`${styles.chevron} ${expanded ? styles.chevronExpanded : ''}`}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <path
        d="M6 4.5 9.5 8 6 11.5"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function rowLabel(
  task: DaemonSessionTaskStatus,
  blocking: boolean,
  workflowOnly = false,
): ReactNode {
  switch (task.kind) {
    case 'agent':
      // `blocking` comes from computeUserBlockingIds — an agent is tagged
      // only when its entire ancestor chain is foreground up to the
      // top-level session (cancelling it would end the user's turn), not
      // merely for being a foreground entry (a foreground child awaited by
      // a background parent blocks that parent, not the user).
      return blocking ? `[blocking] ${task.label}` : task.label;
    case 'shell': {
      const hasDistinctDesc =
        Boolean(task.description?.trim()) &&
        task.description.trim() !== task.command.trim();
      return hasDistinctDesc ? (
        `[shell] ${task.description}`
      ) : (
        <>
          [shell] <MachineText>{task.command}</MachineText>
        </>
      );
    }
    case 'monitor':
      return `[monitor] ${task.description}`;
    case 'workflow':
      return workflowOnly ? task.label : `[workflow] ${task.label}`;
  }
}

function windowTasks(
  tasks: DaemonSessionTaskStatus[],
  selectedIndex: number,
): {
  visible: DaemonSessionTaskStatus[];
  windowStart: number;
  hiddenAbove: number;
  hiddenBelow: number;
} {
  if (tasks.length <= LIST_MAX_ROWS) {
    return {
      visible: tasks,
      windowStart: 0,
      hiddenAbove: 0,
      hiddenBelow: 0,
    };
  }

  const effectiveRows = Math.max(1, LIST_MAX_ROWS - 2);
  const windowStart = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(effectiveRows / 2),
      tasks.length - effectiveRows,
    ),
  );
  const windowEnd = Math.min(tasks.length, windowStart + effectiveRows);
  return {
    visible: tasks.slice(windowStart, windowEnd),
    windowStart,
    hiddenAbove: windowStart,
    hiddenBelow: tasks.length - windowEnd,
  };
}

function formatActivityLabel(
  name: string,
  description: string | undefined,
  t: ReturnType<typeof useI18n>['t'],
) {
  const display = localizeToolDisplayName(name, t);
  const singleLineDescription = description
    ? description.replace(/\s*\n\s*/g, ' ').trim()
    : '';
  const label = singleLineDescription
    ? `${display}(${singleLineDescription})`
    : display;
  // The description is LLM-generated; strip bare control bytes so a stray
  // \r/BEL/ESC can't garble the panel (matches the CLI surfaces).
  return sanitizeControlChars(label);
}

/**
 * The daemon's own sentence for a refused workflow action, when it sent one.
 *
 * Some refusals rest on state only the daemon can see — the run is recorded
 * as live in another process, its history could not keep the args it was
 * launched with, its journal is gone, the record that would keep a second
 * runner off it could not be written — and each says what to do instead.
 * They arrive as a `400`/`409`/`503` whose body carries `{code: 'workflow_…',
 * error}`. Every other failure keeps the generic message: an unexpected
 * error's text is not written for a reader.
 */
const WORKFLOW_REFUSAL_STATUSES: ReadonlySet<unknown> = new Set([
  400, 409, 503,
]);

function workflowRefusalMessage(error: unknown): string | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (!WORKFLOW_REFUSAL_STATUSES.has(status)) return undefined;
  const body = (error as { body?: unknown }).body;
  if (typeof body !== 'object' || body === null) return undefined;
  const { code, error: message } = body as { code?: unknown; error?: unknown };
  if (typeof code !== 'string' || !code.startsWith('workflow_')) {
    return undefined;
  }
  if (typeof message !== 'string' || message.trim().length === 0) {
    return undefined;
  }
  return sanitizeControlChars(message.trim());
}

export function TasksStatusMessage({
  message,
  embedded = false,
  manageActiveEvent = true,
  keyboardShortcuts = true,
  syncSnapshot = false,
  includeWorkflows = false,
  taskView = 'all',
  emptyLabel,
  onWorkflowRunStarted,
  onTasksChange,
  onClose,
  planTodos = [],
  agentTools = [],
  onOpenSubagent,
  onOpenMonitor,
}: {
  message: SerializedTasksMessage;
  embedded?: boolean;
  manageActiveEvent?: boolean;
  keyboardShortcuts?: boolean;
  syncSnapshot?: boolean;
  includeWorkflows?: boolean;
  taskView?: TasksStatusView;
  emptyLabel?: string;
  onWorkflowRunStarted?: () => void;
  onTasksChange?: (snapshot: DaemonSessionTasksStatus) => void;
  onClose?: () => void;
  planTodos?: readonly TodoItem[];
  agentTools?: readonly ACPToolCall[];
  onOpenSubagent?: OpenSubagentDetails;
  onOpenMonitor?: (task: DaemonSessionMonitorTaskStatus) => void;
}) {
  const { t, isRtl } = useI18n();
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const documentMode = useTranscriptRenderMode() === 'document';
  const actions = useActions();
  const shouldIncludeWorkflows =
    taskView !== 'all' ||
    includeWorkflows ||
    message.snapshot.tasks.some((task) => task.kind === 'workflow');
  const loadTasks = useCallback(
    async (): Promise<DaemonSessionWorkflowTasksStatus> =>
      shouldIncludeWorkflows ? actions.getWorkflowTasks() : actions.getTasks(),
    [actions, shouldIncludeWorkflows],
  );
  const [allTasks, setAllTasks] = useState(message.snapshot.tasks);
  const tasks = useMemo(
    () => tasksForView(allTasks, taskView),
    [allTasks, taskView],
  );
  const [isOpen, setIsOpen] = useState(true);
  const [step, setStep] = useState<TasksPanelStep>('list');
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    () => tasksForView(message.snapshot.tasks, taskView)[0]?.id ?? null,
  );
  const [pendingCancelId, setPendingCancelId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const panelIdRef = useRef(`tasks-${Math.random().toString(36).slice(2)}`);
  const refreshInFlightRef = useRef(false);
  const pausedRef = useRef(false);
  const expectedSessionIdRef = useRef(message.snapshot.sessionId);
  expectedSessionIdRef.current = message.snapshot.sessionId;
  const initialDetailStatusRef = useRef<{
    taskId: string;
    status: TaskStatus;
  } | null>(null);

  useEffect(() => {
    if (syncSnapshot) setAllTasks(message.snapshot.tasks);
  }, [message.snapshot, syncSnapshot]);

  useEffect(() => {
    setBusy(false);
    setActionError(null);
    setPendingCancelId(null);
    setStep('list');
  }, [message.snapshot.sessionId]);

  const selectedIndex = selectedTaskId
    ? tasks.findIndex((task) => task.id === selectedTaskId)
    : -1;
  const clampedSelectedIndex = selectedIndex >= 0 ? selectedIndex : 0;
  const selectedTask = selectedIndex >= 0 ? tasks[selectedIndex] : null;

  // Tree metadata is computed on the full task list (not the windowed
  // slice) so a row's indent doesn't shift when the window scrolls past
  // its parent.
  const treeInfo = useMemo(() => computeAgentTreeInfo(tasks), [tasks]);
  const blockingIds = useMemo(() => computeUserBlockingIds(tasks), [tasks]);

  useEffect(() => {
    if (!available) {
      pausedRef.current = true;
      return;
    }
    if (documentMode || !isOpen) return;
    const refresh = () => {
      if (
        (availability && availability.getSnapshot() !== 'available') ||
        refreshInFlightRef.current
      )
        return;
      refreshInFlightRef.current = true;
      const requestedSessionId = expectedSessionIdRef.current;
      loadTasks()
        .then((snapshot) => {
          if (
            expectedSessionIdRef.current !== requestedSessionId ||
            snapshot.sessionId !== requestedSessionId
          ) {
            return;
          }
          setAllTasks(snapshot.tasks);
          onTasksChange?.(snapshot);
          setRefreshError(false);
        })
        .catch((error: unknown) => {
          if (
            expectedSessionIdRef.current !== requestedSessionId ||
            isDaemonUnavailableError(error) ||
            (availability && availability.getSnapshot() !== 'available')
          )
            return;
          if (isSessionDisconnectedError(error)) {
            setRefreshError(false);
            return;
          }
          console.warn('[web-shell] failed to refresh tasks:', error);
          setRefreshError(true);
        })
        .finally(() => {
          refreshInFlightRef.current = false;
        });
    };
    if (pausedRef.current) {
      pausedRef.current = false;
      refresh();
    }
    const id = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [availability, available, documentMode, isOpen, loadTasks, onTasksChange]);

  useEffect(() => {
    if (selectedIndex >= 0) return;
    setPendingCancelId(null);
    if (step === 'detail') setStep('list');
    setSelectedTaskId(tasks[0]?.id ?? null);
  }, [selectedIndex, step, tasks]);

  useEffect(() => {
    if (!isOpen || step !== 'detail') {
      initialDetailStatusRef.current = null;
      return;
    }

    if (!selectedTask) {
      initialDetailStatusRef.current = null;
      setStep('list');
      return;
    }

    const initial = initialDetailStatusRef.current;
    if (!initial || initial.taskId !== selectedTask.id) {
      initialDetailStatusRef.current = {
        taskId: selectedTask.id,
        status: selectedTask.status,
      };
      return;
    }

    if (
      (initial.status === 'running' ||
        initial.status === 'pausing' ||
        initial.status === 'paused') &&
      !isActive(selectedTask)
    ) {
      setPendingCancelId(null);
      setStep('list');
    }
  }, [isOpen, step, selectedTask]);

  useEffect(() => {
    if (documentMode || !manageActiveEvent) return undefined;
    const id = panelIdRef.current;
    const sessionId = message.snapshot.sessionId;
    dispatchActive(id, sessionId, isOpen);
    return () => dispatchActive(id, sessionId, false);
  }, [documentMode, isOpen, manageActiveEvent, message.snapshot.sessionId]);

  useEffect(() => {
    if (documentMode || !manageActiveEvent) return undefined;
    const onActiveChange = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; active?: boolean }>)
        .detail;
      if (detail?.active && detail.id && detail.id !== panelIdRef.current) {
        setIsOpen(false);
      }
    };
    window.addEventListener(ACTIVE_EVENT, onActiveChange);
    return () => window.removeEventListener(ACTIVE_EVENT, onActiveChange);
  }, [documentMode, manageActiveEvent]);

  useEffect(() => {
    if (!documentMode && !isOpen) onClose?.();
  }, [documentMode, isOpen, onClose]);

  const handleCancel = useCallback(
    async (task: DaemonSessionTaskStatus) => {
      if (documentMode || busy) return;
      const sessionId = expectedSessionIdRef.current;
      const isRunning = task.status === 'running';
      const isAbandonable = task.kind === 'agent' && task.status === 'paused';
      const isActiveWorkflow = task.kind === 'workflow' && isActive(task);
      if (!isRunning && !isAbandonable && !isActiveWorkflow) return;
      // Two-step confirm only when cancelling would end the USER's turn —
      // the same chain-aware verdict as the `[blocking]` row prefix. A
      // foreground child awaited by a *background* parent unblocks that
      // parent, not the user, so it cancels on the first press like any
      // background entry. Mirrors BackgroundTasksDialog's cancel gate.
      const isUserBlockingAgent =
        task.kind === 'agent' && blockingIds.has(task.id);
      if (isUserBlockingAgent && pendingCancelId !== task.id) {
        setPendingCancelId(task.id);
        return;
      }
      setPendingCancelId(null);
      setBusy(true);
      try {
        const result = await actions.cancelTask(task.id, task.kind);
        if (expectedSessionIdRef.current !== sessionId) return;
        if (!result.cancelled) {
          setActionError(t('tasks.alreadyStopped'));
          return;
        }
        const snapshot = await loadTasks();
        if (
          expectedSessionIdRef.current !== sessionId ||
          snapshot.sessionId !== sessionId
        ) {
          return;
        }
        setAllTasks(snapshot.tasks);
        onTasksChange?.(snapshot);
        if (taskView === 'workflow-active') setStep('list');
        setActionError(null);
      } catch (error: unknown) {
        if (expectedSessionIdRef.current !== sessionId) return;
        console.warn('[web-shell] failed to cancel task:', error);
        setActionError(t('tasks.cancelFailed'));
      } finally {
        if (expectedSessionIdRef.current === sessionId) setBusy(false);
      }
    },
    [
      actions,
      busy,
      blockingIds,
      documentMode,
      loadTasks,
      onTasksChange,
      pendingCancelId,
      t,
      taskView,
    ],
  );

  const handleWorkflowAction = useCallback(
    async (
      task: Extract<DaemonSessionTaskStatus, { kind: 'workflow' }>,
      action: 'pause' | 'resume' | 'retry' | 'rerun',
    ) => {
      if (documentMode || busy) return;
      const sessionId = expectedSessionIdRef.current;
      setBusy(true);
      try {
        const result = await actions.controlWorkflowTask(task.id, action);
        if (expectedSessionIdRef.current !== sessionId) return;
        if (!result.changed) {
          setActionError(t('workflow.action.unavailable'));
          return;
        }
        if (action === 'retry' || action === 'rerun') {
          onWorkflowRunStarted?.();
        }
        const snapshot = await loadTasks();
        if (
          expectedSessionIdRef.current !== sessionId ||
          snapshot.sessionId !== sessionId
        ) {
          return;
        }
        const nextTasks = tasksForView(snapshot.tasks, taskView);
        setAllTasks(snapshot.tasks);
        onTasksChange?.(snapshot);
        if (result.taskId) {
          if (nextTasks.some((candidate) => candidate.id === result.taskId)) {
            setSelectedTaskId(result.taskId);
          }
        }
        setActionError(null);
      } catch (error: unknown) {
        if (expectedSessionIdRef.current !== sessionId) return;
        console.warn('[web-shell] failed to control workflow:', error);
        setActionError(
          workflowRefusalMessage(error) ?? t('workflow.action.failed'),
        );
      } finally {
        if (expectedSessionIdRef.current === sessionId) setBusy(false);
      }
    },
    [
      actions,
      busy,
      documentMode,
      loadTasks,
      onTasksChange,
      onWorkflowRunStarted,
      t,
      taskView,
    ],
  );

  const handleWorkflowHistoryDelete = useCallback(
    async (runId: string) => {
      if (documentMode || busy) return;
      const sessionId = expectedSessionIdRef.current;
      setBusy(true);
      try {
        const result = await actions.controlWorkflowTask(
          runId,
          'delete-history',
        );
        if (expectedSessionIdRef.current !== sessionId) return;
        if (!result.changed) {
          setActionError(t('workflow.history.deleteUnavailable'));
          return;
        }
        const snapshot = await loadTasks();
        if (
          expectedSessionIdRef.current !== sessionId ||
          snapshot.sessionId !== sessionId
        ) {
          return;
        }
        setAllTasks(snapshot.tasks);
        onTasksChange?.(snapshot);
        if (selectedTask?.id === runId) setStep('list');
        setActionError(null);
      } catch (error: unknown) {
        if (expectedSessionIdRef.current !== sessionId) return;
        console.warn('[web-shell] failed to delete workflow history:', error);
        setActionError(t('workflow.history.deleteFailed'));
      } finally {
        if (expectedSessionIdRef.current === sessionId) setBusy(false);
      }
    },
    [
      actions,
      busy,
      documentMode,
      loadTasks,
      onTasksChange,
      selectedTask?.id,
      t,
    ],
  );

  useDelayedGlobalKeyDown(
    (event: KeyboardEvent) => {
      if (documentMode || !keyboardShortcuts || !isOpen) return;

      if (
        event.key !== 'Escape' &&
        event.target instanceof Element &&
        event.target.closest('[data-plan-interactive]')
      ) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (pendingCancelId) {
          setPendingCancelId(null);
          return;
        }
        if (step === 'detail') {
          setStep('list');
        } else {
          setIsOpen(false);
        }
        return;
      }

      if (event.key === (isRtl ? 'ArrowRight' : 'ArrowLeft')) {
        event.preventDefault();
        event.stopPropagation();
        if (step === 'detail') {
          setPendingCancelId(null);
          setStep('list');
        } else {
          setIsOpen(false);
        }
        return;
      }

      if (
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        step === 'list'
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (tasks.length === 0) return;
        const delta = event.key === 'ArrowUp' ? -1 : 1;
        const nextIndex = Math.min(
          Math.max(clampedSelectedIndex + delta, 0),
          tasks.length - 1,
        );
        setSelectedTaskId(tasks[nextIndex]?.id ?? null);
        setPendingCancelId(null);
        return;
      }

      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (step === 'list' && selectedTask) {
          if (embedded && selectedTask.kind === 'monitor' && onOpenMonitor) {
            onOpenMonitor(selectedTask);
          } else {
            setStep('detail');
          }
        } else if (step === 'detail') {
          setIsOpen(false);
        }
        return;
      }

      if (event.key === ' ' && step === 'detail') {
        event.preventDefault();
        event.stopPropagation();
        setIsOpen(false);
        return;
      }

      if (event.key === 'x' && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        if (selectedTask) {
          void handleCancel(selectedTask);
        }
        return;
      }
    },
    [
      embedded,
      documentMode,
      keyboardShortcuts,
      isOpen,
      step,
      tasks.length,
      clampedSelectedIndex,
      selectedTask,
      handleCancel,
      onOpenMonitor,
      pendingCancelId,
    ],
  );

  if (!documentMode && !isOpen) return null;

  const showCancelConfirm =
    pendingCancelId !== null &&
    selectedTask !== null &&
    pendingCancelId === selectedTask.id;

  const listHints: string[] = [];
  if (showCancelConfirm) {
    listHints.push(t('tasks.confirmStop'));
    listHints.push(t('tasks.shortcut.cancelConfirm'));
  } else {
    listHints.push(t('tasks.shortcut.select'));
    listHints.push(t('tasks.shortcut.view'));
    if (selectedTask?.kind === 'agent' && selectedTask?.status === 'paused') {
      listHints.push(t('tasks.shortcut.abandon'));
    } else if (selectedTask && isActive(selectedTask)) {
      listHints.push(t('tasks.shortcut.stop'));
    }
    listHints.push(t('tasks.shortcut.listClose'));
  }

  const detailHints: string[] = [];
  if (showCancelConfirm) {
    detailHints.push(t('tasks.confirmStop'));
    detailHints.push(t('tasks.shortcut.cancelConfirm'));
  } else {
    detailHints.push(t('tasks.shortcut.detailBack'));
    detailHints.push(t('tasks.shortcut.detailClose'));
    if (selectedTask?.kind === 'agent' && selectedTask?.status === 'paused') {
      detailHints.push(t('tasks.shortcut.abandon'));
    } else if (selectedTask && isActive(selectedTask)) {
      detailHints.push(t('tasks.shortcut.stop'));
    }
  }

  if (tasks.length === 0) {
    return (
      <div
        className={
          embedded ? `${styles.panel} ${styles.embeddedPanel}` : styles.panel
        }
        data-keyboard-scope
      >
        {(refreshError || actionError || !embedded) && (
          <div className={styles.header}>
            {!embedded && (
              <div className={styles.title}>{t('tasks.title')}</div>
            )}
            {refreshError && (
              <div className={styles.warning}>{t('tasks.refreshStale')}</div>
            )}
            {actionError && <div className={styles.error}>{actionError}</div>}
          </div>
        )}
        <PlanExecutionView
          todos={planTodos}
          tools={agentTools}
          tasks={tasks.filter(
            (task): task is LegacyTaskStatus => task.kind !== 'workflow',
          )}
          onOpenSubagent={onOpenSubagent}
        />
        <div>
          <div className={styles.secondary}>
            {emptyLabel ?? t('tasks.empty')}
          </div>
        </div>
        {!documentMode && !embedded && (
          <div className={styles.shortcuts}>{t('tasks.shortcut.close')}</div>
        )}
      </div>
    );
  }

  const { visible, windowStart, hiddenAbove, hiddenBelow } = windowTasks(
    tasks,
    clampedSelectedIndex,
  );
  const listTasks = embedded || documentMode ? tasks : visible;
  const listOffset = embedded || documentMode ? 0 : windowStart;

  return (
    <div
      className={
        embedded ? `${styles.panel} ${styles.embeddedPanel}` : styles.panel
      }
      data-keyboard-scope
    >
      {(embedded || step === 'list') &&
        (refreshError || actionError || !embedded) && (
          <div className={styles.header}>
            {!embedded && (
              <div className={styles.title}>{t('tasks.title')}</div>
            )}
            {refreshError && (
              <div className={styles.warning}>{t('tasks.refreshStale')}</div>
            )}
            {actionError && <div className={styles.error}>{actionError}</div>}
          </div>
        )}

      {(embedded || step === 'list') && (
        <PlanExecutionView
          todos={planTodos}
          tools={agentTools}
          tasks={tasks.filter(
            (task): task is LegacyTaskStatus => task.kind !== 'workflow',
          )}
          onOpenSubagent={onOpenSubagent}
        />
      )}
      {(embedded || step === 'list') && (
        <div className={styles.list}>
          {!embedded && (
            <div className={styles.sectionTitle}>
              {t('tasks.title')}{' '}
              <span className={styles.secondary}>({tasks.length})</span>
            </div>
          )}
          {!documentMode && !embedded && hiddenAbove > 0 && (
            <div className={styles.overflowHint}>
              {t('tasks.moreAbove', { count: hiddenAbove })}
            </div>
          )}
          {listTasks.map((task, visibleIndex) => {
            const index = listOffset + visibleIndex;
            const selected = !documentMode && index === clampedSelectedIndex;
            const stClass = statusClassName(task.status);
            const taskStatusLabel = statusLabel(task.status, t);
            const expanded =
              documentMode || (embedded && selected && step === 'detail');
            const showSelected = embedded ? expanded : selected;
            const tree: AgentTreeInfo | undefined =
              task.kind === 'agent' ? treeInfo.get(task.id) : undefined;
            // Indent clamps so deep trees don't starve the label column;
            // the detail view's nesting line carries the exact depth.
            const indentLevels = Math.min(
              tree?.visibleDepth ?? 0,
              TREE_INDENT_MAX_LEVELS,
            );
            // The ↳ marker is kept even for orphans (parent already gone,
            // depth back at 0) so "this was a nested agent" stays legible.
            const nestedMarker =
              task.kind === 'agent' && task.parentAgentId != null;
            const orphanNote = tree?.orphaned
              ? task.kind === 'agent' && task.parentName
                ? t('tasks.row.from', { parent: task.parentName })
                : t('tasks.row.nested')
              : null;
            const activateTask = () => {
              setSelectedTaskId(task.id);
              if (embedded && task.kind === 'monitor' && onOpenMonitor) {
                onOpenMonitor(task);
              } else {
                setStep(embedded && expanded ? 'list' : 'detail');
              }
            };
            return (
              <div
                key={task.id}
                className={`${styles.task} ${
                  expanded ? styles.taskExpanded : ''
                }`}
              >
                <div
                  className={
                    showSelected
                      ? `${styles.row} ${styles.selected}`
                      : styles.row
                  }
                  role={documentMode ? undefined : 'button'}
                  tabIndex={documentMode ? undefined : 0}
                  aria-expanded={
                    embedded && !(task.kind === 'monitor' && onOpenMonitor)
                      ? expanded
                      : undefined
                  }
                  onClick={documentMode ? undefined : activateTask}
                  onKeyDown={
                    documentMode
                      ? undefined
                      : (event) => {
                          if (event.key !== 'Enter' && event.key !== ' ')
                            return;
                          event.preventDefault();
                          activateTask();
                        }
                  }
                  onFocus={
                    documentMode
                      ? undefined
                      : () => {
                          // Embedded rows are focusable too, and the global
                          // shortcuts (`x` to cancel) act on the SELECTION — so
                          // without this the user can Tab to one row and cancel
                          // another. Not while a row is expanded: focus moving
                          // into the detail must not re-target the selection
                          // (pinned by the "focus does not expand" case).
                          if (!embedded || step !== 'detail') {
                            setSelectedTaskId(task.id);
                          }
                        }
                  }
                  onMouseEnter={
                    documentMode
                      ? undefined
                      : () => {
                          if (!embedded) setSelectedTaskId(task.id);
                        }
                  }
                >
                  <span className={styles.pointer}>
                    {showSelected ? '❯' : ''}
                  </span>
                  {embedded && (
                    <span className={styles.taskIcon} aria-hidden="true" />
                  )}
                  <span
                    className={styles.nameCell}
                    style={
                      indentLevels > 0
                        ? { paddingInlineStart: `${indentLevels * 16}px` }
                        : undefined
                    }
                  >
                    {nestedMarker && (
                      <span className={styles.treeMarker} aria-hidden="true">
                        {'↳ '}
                      </span>
                    )}
                    {rowLabel(
                      task,
                      blockingIds.has(task.id),
                      taskView !== 'all',
                    )}
                    {orphanNote && (
                      <span className={styles.orphanNote}>
                        {' · '}
                        {orphanNote}
                      </span>
                    )}
                  </span>
                  <span className={`${styles.status} ${stClass}`}>
                    {taskStatusLabel}
                  </span>
                  <span className={styles.chevronCell}>
                    <ChevronIcon expanded={expanded} />
                  </span>
                </div>
                {expanded && (
                  <div className={styles.inlineDetail} data-kind={task.kind}>
                    <TaskDetail
                      task={task}
                      onOpenSubagent={onOpenSubagent}
                      t={t}
                      hideHeader
                      busy={busy}
                      showCancelConfirm={
                        !documentMode && pendingCancelId === task.id
                      }
                      onCancel={
                        documentMode ? undefined : () => void handleCancel(task)
                      }
                      sourceWorkflowTask={findWorkflowSourceTask(
                        task,
                        allTasks,
                      )}
                      workflowHistoryTasks={findWorkflowHistoryTasks(
                        task,
                        allTasks,
                      )}
                      onWorkflowAction={
                        documentMode
                          ? undefined
                          : (action) =>
                              task.kind === 'workflow'
                                ? void handleWorkflowAction(task, action)
                                : undefined
                      }
                      onDeleteWorkflowHistory={
                        documentMode
                          ? undefined
                          : (runId) => void handleWorkflowHistoryDelete(runId)
                      }
                      onCancelConfirmDismiss={
                        documentMode
                          ? undefined
                          : () => setPendingCancelId(null)
                      }
                    />
                  </div>
                )}
              </div>
            );
          })}
          {!documentMode && !embedded && hiddenBelow > 0 && (
            <div className={styles.overflowHint}>
              {t('tasks.moreBelow', { count: hiddenBelow })}
            </div>
          )}
        </div>
      )}

      {!documentMode && !embedded && step === 'detail' && selectedTask && (
        <>
          {actionError && <div className={styles.error}>{actionError}</div>}
          <TaskDetail
            task={selectedTask}
            onOpenSubagent={onOpenSubagent}
            t={t}
            busy={busy}
            showCancelConfirm={pendingCancelId === selectedTask.id}
            onCancel={() => void handleCancel(selectedTask)}
            sourceWorkflowTask={findWorkflowSourceTask(selectedTask, allTasks)}
            workflowHistoryTasks={findWorkflowHistoryTasks(
              selectedTask,
              allTasks,
            )}
            onWorkflowAction={(action) =>
              selectedTask.kind === 'workflow'
                ? void handleWorkflowAction(selectedTask, action)
                : undefined
            }
            onDeleteWorkflowHistory={(runId) =>
              void handleWorkflowHistoryDelete(runId)
            }
            onCancelConfirmDismiss={() => setPendingCancelId(null)}
          />
        </>
      )}

      {!documentMode && !embedded && (
        <div
          className={
            showCancelConfirm
              ? `${styles.shortcuts} ${styles.confirmHint}`
              : styles.shortcuts
          }
        >
          {(step === 'list' ? listHints : detailHints).join(' · ')}
        </div>
      )}
    </div>
  );
}

function detailTitle(
  task: DaemonSessionTaskStatus,
  t: ReturnType<typeof useI18n>['t'],
): ReactNode {
  switch (task.kind) {
    case 'agent':
      return `${task.subagentType ? localizeAgentTypeName(task.subagentType, t) : t('common.agent')} › ${task.label}`;
    case 'shell': {
      const hasDistinctDesc =
        Boolean(task.description?.trim()) &&
        task.description.trim() !== task.command.trim();
      return hasDistinctDesc ? (
        `${t('tasks.kind.shell')} › ${task.description}`
      ) : (
        <>
          {t('tasks.kind.shell')} › <MachineText>{task.command}</MachineText>
        </>
      );
    }
    case 'monitor':
      return `${t('tasks.kind.monitor')} › ${task.description}`;
    case 'workflow':
      return `${t('tasks.kind.workflow')} › ${task.label}`;
  }
}

export function MonitorTaskDetail({
  task,
  actions: providedActions,
}: {
  task: DaemonSessionMonitorTaskStatus;
  actions?: DaemonSessionActions;
}) {
  const { t } = useI18n();
  const contextActions = useActions();
  const actions = providedActions ?? contextActions;
  const [currentTask, setCurrentTask] = useState(task);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setCurrentTask((current) =>
      current.id === task.id &&
      current.status !== 'running' &&
      task.status === 'running'
        ? current
        : task,
    );
  }, [task]);

  useEffect(() => {
    setActionError(null);
  }, [task.id, task.status]);

  const handleCancel = useCallback(async () => {
    if (busy || currentTask.status !== 'running') return;
    setActionError(null);
    setBusy(true);
    try {
      const result = await actions.cancelTask(currentTask.id, 'monitor');
      if (!result.cancelled) {
        setActionError(t('tasks.alreadyStopped'));
        return;
      }
      setCurrentTask({
        ...currentTask,
        status: 'cancelled',
        endTime: Date.now(),
      });
      setActionError(null);
      try {
        const snapshot = await actions.getTasks();
        const updatedTask = snapshot.tasks.find(
          (candidate): candidate is DaemonSessionMonitorTaskStatus =>
            candidate.kind === 'monitor' && candidate.id === currentTask.id,
        );
        if (updatedTask && updatedTask.status !== 'running') {
          setCurrentTask(updatedTask);
        }
      } catch (error: unknown) {
        console.warn('[web-shell] failed to refresh stopped monitor:', error);
      }
    } catch (error: unknown) {
      console.warn('[web-shell] failed to cancel monitor:', error);
      setActionError(t('tasks.cancelFailed'));
    } finally {
      setBusy(false);
    }
  }, [actions, busy, currentTask, t]);

  return (
    <div className={styles.monitorDetail}>
      <div className={styles.monitorOverview}>
        <div className={styles.monitorHeadingRow}>
          <div className={styles.monitorDescription}>
            {currentTask.description}
          </div>
          <div className={styles.monitorStatusActions}>
            <Badge
              variant="outline"
              className={styles.monitorStatusTag}
              data-status={currentTask.status}
            >
              {statusLabel(currentTask.status, t)}
            </Badge>
            {currentTask.status === 'running' && (
              <button
                type="button"
                className={styles.monitorStopButton}
                disabled={busy}
                onClick={() => void handleCancel()}
              >
                {busy ? t('common.loading') : t('tasks.action.stop')}
              </button>
            )}
          </div>
        </div>
        {actionError && (
          <div className={styles.monitorActionError}>{actionError}</div>
        )}
        <div className={styles.monitorMetrics}>
          <MonitorMetric
            label={t('tasks.detail.runtime')}
            value={formatRuntime(currentTask.runtimeMs)}
          />
          <MonitorMetric
            label={t('tasks.detail.eventCount')}
            value={String(currentTask.eventCount)}
          />
          {currentTask.pid !== undefined && (
            <MonitorMetric
              label={t('tasks.detail.pid')}
              value={String(currentTask.pid)}
            />
          )}
          {currentTask.eventCount > 0 && (
            <MonitorMetric
              label={t('tasks.detail.lastEvent')}
              value={new Date(currentTask.lastEventTime).toLocaleTimeString()}
            />
          )}
          {currentTask.droppedLines > 0 && (
            <MonitorMetric
              label={t('tasks.detail.droppedCount')}
              value={String(currentTask.droppedLines)}
            />
          )}
          {currentTask.exitCode !== undefined && (
            <MonitorMetric
              label={t('tasks.detail.exitCode')}
              value={String(currentTask.exitCode)}
            />
          )}
        </div>
      </div>
      <div className={styles.monitorCommandSection}>
        <div className={styles.monitorSectionLabel}>
          {t('tasks.detail.command')}
        </div>
        <pre className={styles.monitorCommand}>{currentTask.command}</pre>
      </div>
      {currentTask.error && (
        <div className={styles.monitorError}>
          <div className={styles.monitorSectionLabel}>
            {t('tasks.detail.error')}
          </div>
          <div>{currentTask.error}</div>
        </div>
      )}
    </div>
  );
}

export function ShellTaskDetail({
  task,
  actions: providedActions,
}: {
  task: DaemonSessionShellTaskStatus;
  actions?: DaemonSessionActions;
}) {
  const { t, language } = useI18n();
  const contextActions = useActions();
  const actions = providedActions ?? contextActions;
  const [currentTask, setCurrentTask] = useState(task);
  const [busy, setBusy] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<DaemonSessionShellTaskRuntime | null>(
    null,
  );
  const [runtimeLoaded, setRuntimeLoaded] = useState(false);
  const [runtimeFailed, setRuntimeFailed] = useState(false);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeRefreshKey, setRuntimeRefreshKey] = useState(0);
  const lastTaskIdRef = useRef(currentTask.id);

  useEffect(() => {
    setCurrentTask((current) =>
      current.id === task.id &&
      current.status !== 'running' &&
      task.status === 'running'
        ? current
        : task,
    );
  }, [task]);

  useEffect(() => {
    setActionError(null);
    setStopRequested(false);
  }, [task.id, task.status]);

  useEffect(() => {
    let cancelled = false;
    let pending = false;
    const taskIdChanged = lastTaskIdRef.current !== currentTask.id;
    lastTaskIdRef.current = currentTask.id;
    if (taskIdChanged) {
      setRuntime(null);
      setRuntimeLoaded(false);
      setRuntimeFailed(false);
    }
    const load = async () => {
      if (pending) return;
      pending = true;
      setRuntimeLoading(true);
      try {
        if (stopRequested && currentTask.status === 'running') {
          try {
            const snapshot = await actions.getTasks({ silent: true });
            if (cancelled) return;
            const updatedTask = snapshot.tasks.find(
              (candidate): candidate is DaemonSessionShellTaskStatus =>
                candidate.kind === 'shell' && candidate.id === currentTask.id,
            );
            if (updatedTask && updatedTask.status !== 'running') {
              setCurrentTask(updatedTask);
              return;
            }
          } catch (error: unknown) {
            if (cancelled) return;
            console.warn(
              '[web-shell] failed to refresh stopping shell task:',
              error,
            );
          }
        }
        const result = await actions.getTaskRuntime(currentTask.id);
        if (cancelled) return;
        setRuntime(result.runtime);
        setRuntimeFailed(false);
        setRuntimeLoaded(true);
      } catch {
        if (cancelled) return;
        setRuntimeFailed(true);
        setRuntimeLoaded(true);
      } finally {
        pending = false;
        if (!cancelled) setRuntimeLoading(false);
      }
    };
    void load();
    if (currentTask.status !== 'running') {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(load, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    actions,
    currentTask.id,
    currentTask.status,
    runtimeRefreshKey,
    stopRequested,
  ]);

  const handleCancel = useCallback(async () => {
    if (busy || stopRequested || currentTask.status !== 'running') return;
    setActionError(null);
    setBusy(true);
    try {
      const result = await actions.cancelTask(currentTask.id, 'shell');
      if (!result.cancelled) {
        setActionError(t('tasks.alreadyStopped'));
        return;
      }
      setStopRequested(true);
    } catch (error: unknown) {
      console.warn('[web-shell] failed to cancel shell task:', error);
      setActionError(t('tasks.cancelFailed'));
    } finally {
      setBusy(false);
    }
  }, [actions, busy, currentTask, stopRequested, t]);

  return (
    <div className={styles.monitorDetail}>
      <div className={styles.monitorOverview}>
        <div className={styles.monitorHeadingRow}>
          <div className={styles.monitorDescription}>
            {currentTask.description &&
            currentTask.description.trim() !== currentTask.command.trim()
              ? currentTask.description
              : t('tasks.kind.shell')}
          </div>
          <div className={styles.monitorStatusActions}>
            <Badge
              variant="outline"
              className={styles.monitorStatusTag}
              data-status={currentTask.status}
            >
              {statusLabel(currentTask.status, t)}
            </Badge>
            {currentTask.status === 'running' && (
              <button
                type="button"
                className={styles.monitorStopButton}
                disabled={busy || stopRequested}
                onClick={() => void handleCancel()}
              >
                {busy || stopRequested
                  ? t('common.loading')
                  : t('tasks.action.stop')}
              </button>
            )}
          </div>
        </div>
        <div className={styles.monitorCommandSection}>
          <div className={styles.monitorSectionHeader}>
            <div className={styles.monitorSectionLabel}>
              {t('tasks.detail.command')}
            </div>
            <CopyValueButton
              value={currentTask.command}
              label={t('tasks.detail.command')}
            />
          </div>
          <pre className={styles.monitorCommand}>{currentTask.command}</pre>
        </div>
        {actionError && (
          <div className={styles.monitorActionError}>{actionError}</div>
        )}
        <div className={styles.monitorInlineMetrics}>
          <InlineMetric
            label={t('tasks.detail.startedAt')}
            value={formatClockTime(currentTask.startTime, language)}
          />
          <InlineMetric
            label={t('tasks.detail.endedAt')}
            value={
              currentTask.endTime !== undefined
                ? formatClockTime(currentTask.endTime, language)
                : '—'
            }
          />
          <InlineMetric
            label={t('tasks.detail.totalDuration')}
            value={formatRuntime(currentTask.runtimeMs)}
          />
        </div>
        {(currentTask.pid !== undefined ||
          currentTask.exitCode !== undefined) && (
          <div className={styles.monitorInlineMetrics}>
            {currentTask.pid !== undefined && (
              <InlineMetric
                label={t('tasks.detail.pid')}
                value={String(currentTask.pid)}
              />
            )}
            {currentTask.exitCode !== undefined && (
              <InlineMetric
                label={t('tasks.detail.exitCode')}
                value={String(currentTask.exitCode)}
              />
            )}
          </div>
        )}
        {currentTask.status === 'running' &&
          runtime?.memoryBytes !== undefined && (
            <div className={styles.monitorInlineMetrics}>
              <InlineMetric
                label={t('tasks.detail.residentMemory')}
                value={formatBytes(runtime.memoryBytes)}
              />
            </div>
          )}
      </div>
      <div className={styles.shellFields}>
        <div className={styles.monitorCommandSection}>
          <div className={styles.monitorSectionHeader}>
            <div className={styles.monitorSectionLabel}>
              {t('tasks.detail.workingDir')}
            </div>
            <CopyValueButton
              value={currentTask.cwd}
              label={t('tasks.detail.workingDir')}
            />
          </div>
          <div className={styles.shellFieldValue} dir="ltr">
            {currentTask.cwd}
          </div>
        </div>
        {currentTask.outputFile && (
          <div className={styles.monitorCommandSection}>
            <div className={styles.monitorSectionHeader}>
              <div className={styles.monitorSectionLabel}>
                {t('tasks.detail.outputFile')}
              </div>
              <CopyValueButton
                value={currentTask.outputFile}
                label={t('tasks.detail.outputFile')}
              />
            </div>
            <div className={styles.shellFieldValue} dir="ltr">
              {currentTask.outputFile}
            </div>
          </div>
        )}
      </div>
      {runtimeLoaded && (
        <div className={styles.monitorCommandSection}>
          <div
            className={`${styles.monitorSectionLabel} ${styles.shellOutputLabel}`}
          >
            {t('tasks.detail.output')}
            {runtime?.outputBytes !== undefined && (
              <span className={styles.shellSectionMeta}>
                {t('tasks.detail.outputSize', {
                  size: formatBytes(runtime.outputBytes),
                })}
                {runtime.outputModifiedAt !== undefined && (
                  <>
                    {' · '}
                    {t('tasks.detail.lastWrite')}{' '}
                    {formatClockTime(runtime.outputModifiedAt, language)}
                  </>
                )}
              </span>
            )}
          </div>
          {runtime?.outputTail ? (
            <>
              <pre className={styles.shellOutput}>{runtime.outputTail}</pre>
              {runtime.outputTailTruncated && (
                <div className={styles.shellOutputHint}>
                  {t('tasks.detail.outputTruncated')}
                </div>
              )}
            </>
          ) : runtimeFailed || runtime?.outputError ? (
            <div className={styles.shellFieldValue}>
              {t('tasks.detail.outputUnavailable')}
            </div>
          ) : runtime === null ? (
            <div className={styles.shellFieldValue}>
              {t('tasks.detail.runtimeUnavailable')}
            </div>
          ) : (
            <div className={styles.shellFieldValue}>
              {t(
                currentTask.status === 'running'
                  ? 'tasks.detail.outputEmpty'
                  : 'tasks.detail.outputNone',
              )}
            </div>
          )}
          {runtime?.outputTail && runtime.outputError && (
            <div className={styles.shellOutputHint}>
              {t('tasks.detail.outputPartial')}
            </div>
          )}
          {(runtimeFailed || runtime?.outputError) && (
            <div role="status">
              {runtimeFailed &&
                runtime?.outputTail &&
                t('tasks.detail.outputRefreshFailed')}
              <Button
                variant="outline"
                size="xs"
                disabled={runtimeLoading}
                onClick={() => setRuntimeRefreshKey((key) => key + 1)}
              >
                {t(runtimeLoading ? 'common.loading' : 'common.retry')}
              </Button>
            </div>
          )}
        </div>
      )}
      {currentTask.error && (
        <div className={`${styles.monitorError} ${styles.shellError}`}>
          <div className={styles.monitorSectionLabel}>
            {t('tasks.detail.error')}
          </div>
          <div>{currentTask.error}</div>
        </div>
      )}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function formatClockTime(timestamp: number, language: string): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(timestamp)) return '—';
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(language)
    : date.toLocaleString(language);
}

/**
 * Tab title for a shell task. The full command is unreadable once the tab
 * truncates it, so use the executable's basename (`/opt/homebrew/.../mariadbd`
 * becomes `mariadbd`) and fall back to the first line.
 */
export function shellTaskPanelTitle(
  command: string,
  description?: string,
): string {
  const normalizedDesc = description?.replace(/\s+/g, ' ').trim();
  const normalizedCmd = command.replace(/\s+/g, ' ').trim();
  if (normalizedDesc && normalizedDesc !== normalizedCmd) {
    const chars = Array.from(normalizedDesc);
    return chars.length > 48
      ? `${chars.slice(0, 47).join('')}…`
      : normalizedDesc;
  }
  const firstLine = command.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const tokens = firstLine.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  let index = 0;
  while (
    index < tokens.length &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]!)
  ) {
    index++;
  }
  const executable = tokens[index]?.replace(/^['"]|['"]$/g, '');
  if (!executable) return firstLine || command;
  return executable.split('/').filter(Boolean).pop() ?? executable;
}

function CopyValueButton({ value, label }: { value: string; label: string }) {
  const { t } = useI18n();
  const [copied, flash] = useCopiedFlash(1500);
  const handleCopy = useCallback(async () => {
    try {
      await writeClipboardText(value);
      flash();
    } catch {
      // Clipboard access can be denied outside a secure context.
    }
  }, [value, flash]);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className={styles.shellCopyButton}
      title={t('common.copy')}
      aria-label={`${t('common.copy')} ${label}`}
      onClick={() => void handleCopy()}
    >
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      <span className="sr-only" role="status">
        {copied ? t('copy.toClipboard', { label }) : ''}
      </span>
    </Button>
  );
}

function InlineMetric({ label, value }: { label: string; value: string }) {
  return (
    <span className={styles.monitorInlineMetric}>
      <span className={styles.monitorInlineLabel}>{label}</span>
      <span className={styles.monitorInlineValue}>{value}</span>
    </span>
  );
}

function MonitorMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className={styles.monitorMetric}>
      <div className={styles.monitorMetricValue}>{value}</div>
      <div className={styles.monitorMetricLabel}>{label}</div>
    </div>
  );
}

function TaskDetail({
  task,
  onOpenSubagent,
  t,
  hideHeader = false,
  busy = false,
  showCancelConfirm = false,
  onCancel,
  sourceWorkflowTask,
  workflowHistoryTasks,
  onWorkflowAction,
  onDeleteWorkflowHistory,
  onCancelConfirmDismiss,
}: {
  task: DaemonSessionTaskStatus;
  onOpenSubagent?: OpenSubagentDetails;
  t: ReturnType<typeof useI18n>['t'];
  hideHeader?: boolean;
  busy?: boolean;
  showCancelConfirm?: boolean;
  onCancel?: () => void;
  sourceWorkflowTask?: Extract<DaemonSessionTaskStatus, { kind: 'workflow' }>;
  workflowHistoryTasks?: Array<
    Extract<DaemonSessionTaskStatus, { kind: 'workflow' }>
  >;
  onWorkflowAction?: (action: 'pause' | 'resume' | 'retry' | 'rerun') => void;
  onDeleteWorkflowHistory?: (runId: string) => void;
  onCancelConfirmDismiss?: () => void;
}) {
  const documentMode = useTranscriptRenderMode() === 'document';
  // Restarting a run restored from history is a daemon capability: an older
  // daemon answers those actions with `{changed: false}`, so without the flag
  // the controls stay hidden for history the way they were before it existed.
  const retryHistorical =
    useConnection().supportedCommands?.workflowToolFeatures?.retryHistorical ===
    true;
  const terminalIcon = terminalStatusIcon(task.status);
  const stClass = statusClassName(task.status);
  const isAbandonable = task.kind === 'agent' && task.status === 'paused';
  const canCancel =
    task.status === 'running' ||
    isAbandonable ||
    (task.kind === 'workflow' &&
      (task.status === 'pausing' || task.status === 'paused'));
  const canPause =
    task.kind === 'workflow' &&
    task.isBackgrounded &&
    task.status === 'running';
  const canResume = task.kind === 'workflow' && task.status === 'paused';
  // A run restored from history restarts like a live one, as long as the
  // daemon takes those actions for history and its history has the args to
  // start it with -- which covers a run whose args were too large to keep and
  // one recorded before they were kept at all.
  //
  // `argsOmitted` is still read beside it: a daemon older than
  // `argsUnavailable` sends only that one, and dropping it would put back a
  // Retry this client had learned to hide.
  const canRestart =
    task.kind === 'workflow' &&
    (!task.isHistorical ||
      (retryHistorical && !task.argsUnavailable && !task.argsOmitted));
  // Withholding the buttons takes away the only place the daemon's reason
  // used to appear: it arrived by pressing Retry and being refused. Say it
  // without the failed round trip.
  const restartWithheld =
    task.kind === 'workflow' &&
    task.isHistorical === true &&
    retryHistorical === true &&
    (task.argsUnavailable === true || task.argsOmitted === true);
  const canRetry = canRestart && task.status === 'failed';
  const canRerun =
    canRestart &&
    (task.status === 'completed' ||
      task.status === 'failed' ||
      task.status === 'cancelled');
  const cancelLabel = isAbandonable
    ? t('tasks.action.abandon')
    : t('tasks.action.stop');
  const confirmLabel = isAbandonable
    ? t('tasks.action.confirmAbandon')
    : t('tasks.action.confirmStop');
  const subtitleParts = [formatRuntime(task.runtimeMs)];
  const compactFields = [
    {
      label: t('tasks.detail.runtime'),
      value: formatRuntime(task.runtimeMs),
    },
  ];

  const agentOutputTokens =
    task.kind === 'agent'
      ? (((task.stats as Record<string, unknown> | undefined)?.[
          'outputTokens'
        ] as number | undefined) ?? task.stats?.totalTokens)
      : undefined;
  if (agentOutputTokens) {
    subtitleParts.push(
      t('tasks.detail.tokens', {
        count: formatContextTokens(agentOutputTokens),
      }),
    );
    compactFields.push({
      label: t('tasks.detail.tokenCount'),
      value: formatContextTokens(agentOutputTokens),
    });
  }

  if (task.kind === 'workflow' && task.tokensSpent > 0) {
    // Subtitle only: compactFields is read from `headerContent`, which
    // short-circuits to null for workflow tasks before it looks at the
    // array — a compact entry here renders in no state.
    subtitleParts.push(
      t('tasks.detail.tokens', {
        count: formatContextTokens(task.tokensSpent),
      }),
    );
  }

  if (task.kind === 'agent' && task.stats?.toolUses !== undefined) {
    subtitleParts.push(
      t('tasks.detail.toolCalls', {
        count: task.stats.toolUses,
      }),
    );
    compactFields.push({
      label: t('tasks.detail.toolCallCount'),
      value: String(task.stats.toolUses),
    });
  }

  if (
    (task.kind === 'shell' || task.kind === 'monitor') &&
    task.pid !== undefined
  ) {
    subtitleParts.push(`pid ${task.pid}`);
  }

  if (task.kind === 'shell' && task.exitCode !== undefined) {
    subtitleParts.push(t('tasks.detail.exit', { exitCode: task.exitCode }));
  }

  if (task.kind === 'monitor') {
    subtitleParts.push(t('tasks.detail.events', { count: task.eventCount }));
    if (task.droppedLines > 0) {
      subtitleParts.push(
        t('tasks.detail.dropped', { count: task.droppedLines }),
      );
    }
    if (task.exitCode !== undefined) {
      subtitleParts.push(t('tasks.detail.exit', { exitCode: task.exitCode }));
    }
  }

  const promptLines =
    task.kind === 'agent' && task.prompt ? task.prompt.split('\n') : [];
  const actionControls =
    !documentMode &&
    ((canCancel && onCancel) ||
      restartWithheld ||
      ((canPause || canResume || canRetry || canRerun) && onWorkflowAction)) ? (
      <div className={styles.actionBar} data-plan-interactive>
        {showCancelConfirm ? (
          <>
            <span className={styles.actionHint}>
              {t('tasks.action.confirmHint')}
            </span>
            <button
              type="button"
              className={`${styles.actionButton} ${styles.dangerButton}`}
              disabled={busy}
              onClick={onCancel}
            >
              {confirmLabel}
            </button>
            <button
              type="button"
              className={styles.actionButton}
              onClick={onCancelConfirmDismiss}
            >
              {t('common.cancel')}
            </button>
          </>
        ) : (
          <>
            {(canPause || canResume) && onWorkflowAction && (
              <button
                type="button"
                className={styles.actionButton}
                disabled={busy}
                onClick={() => onWorkflowAction(canPause ? 'pause' : 'resume')}
              >
                {canPause
                  ? t('workflow.action.pause')
                  : t('workflow.action.resume')}
              </button>
            )}
            {restartWithheld && (
              <span className={styles.actionHint}>
                {t('workflow.action.argsUnavailable')}
              </span>
            )}
            {canRetry && onWorkflowAction && (
              <button
                type="button"
                className={`${styles.actionButton} ${styles.primaryActionButton}`}
                data-tone="primary"
                disabled={busy}
                onClick={() => onWorkflowAction('retry')}
              >
                {t('workflow.action.retry')}
              </button>
            )}
            {canRerun && onWorkflowAction && (
              <button
                type="button"
                className={styles.actionButton}
                disabled={busy}
                onClick={() => onWorkflowAction('rerun')}
              >
                {t('workflow.action.rerun')}
              </button>
            )}
            {canCancel && onCancel && (
              <button
                type="button"
                className={`${styles.actionButton} ${styles.dangerButton}`}
                disabled={busy}
                onClick={onCancel}
              >
                {cancelLabel}
              </button>
            )}
          </>
        )}
      </div>
    ) : null;
  const headerContent = !hideHeader ? (
    <>
      <div className={styles.title}>{detailTitle(task, t)}</div>
      <div className={styles.statusBadge}>
        {terminalIcon && (
          <>
            <span className={stClass}>
              {terminalIcon} {t(`tasks.${task.status}`)}
            </span>
            <span className={styles.separator}>·</span>
          </>
        )}
        <span className={styles.secondary}>{subtitleParts.join(' · ')}</span>
      </div>
    </>
  ) : task.kind === 'workflow' ? null : compactFields.length > 0 ? (
    <div className={styles.compactSummary}>
      {compactFields
        .map((field) => `${field.label} ${field.value}`)
        .join(' · ')}
    </div>
  ) : null;

  // Workflow controls live in the execution graph's own toolbar, next to the
  // metrics they act on, instead of floating above the card.
  const topActions = task.kind === 'workflow' ? null : actionControls;

  return (
    <div className={styles.detail}>
      {(headerContent || topActions) && (
        <div className={styles.detailTop}>
          {headerContent && (
            <div className={styles.detailTopMain}>{headerContent}</div>
          )}
          {topActions}
        </div>
      )}

      {task.kind === 'shell' && (
        <>
          <DetailField
            label={t('tasks.detail.workingDir')}
            value={task.cwd}
            machine
          />
          {task.outputFile && (
            <DetailField
              label={t('tasks.detail.outputFile')}
              value={task.outputFile}
              machine
            />
          )}
        </>
      )}

      {task.kind === 'monitor' && (
        <DetailField
          label={t('tasks.detail.command')}
          value={task.command}
          machine
        />
      )}

      {task.kind === 'agent' && task.subagentType && (
        <DetailField
          label={t('tasks.detail.type')}
          value={localizeAgentTypeName(task.subagentType, t)}
        />
      )}

      {task.kind === 'agent' && (task.depth ?? 0) > 0 && (
        <DetailField
          label={t('tasks.detail.nesting')}
          value={
            // User-facing level = launch depth + 1 (depth 0 = spawned by
            // the top-level session). Unlike the row indent, this is the
            // absolute launch level, unaffected by departed ancestors.
            task.parentName
              ? t('tasks.detail.nestingValue', {
                  level: (task.depth ?? 0) + 1,
                  parent: task.parentName,
                })
              : t('tasks.detail.nestingLevel', {
                  level: (task.depth ?? 0) + 1,
                })
          }
        />
      )}

      {task.kind === 'agent' &&
        task.recentActivities &&
        task.recentActivities.length > 0 && (
          <div className={styles.detailField}>
            <div className={styles.detailFieldLabel}>
              {t('tasks.detail.progress')}
            </div>
            <div className={styles.detailContent}>
              {task.recentActivities
                .slice(documentMode ? 0 : -MAX_DISPLAYED_ACTIVITIES)
                .map((a, i, arr) => {
                  const isLast = i === arr.length - 1;
                  const desc = formatActivityLabel(a.name, a.description, t);
                  return (
                    <div
                      key={`${a.at}-${i}`}
                      className={
                        isLast ? styles.activityCurrent : styles.activityPast
                      }
                    >
                      {isLast ? '> ' : '  '}
                      {desc}
                    </div>
                  );
                })}
            </div>
          </div>
        )}

      {task.kind === 'agent' && task.prompt && (
        <div className={styles.detailField}>
          <div className={styles.detailFieldLabel}>
            {t('tasks.detail.prompt')}
          </div>
          <div className={styles.promptContent}>
            {promptLines
              .slice(0, documentMode ? undefined : 5)
              .map((line, i, arr) => (
                <div key={i}>
                  {!documentMode &&
                  i === arr.length - 1 &&
                  promptLines.length > 5
                    ? `${line}…`
                    : line || ' '}
                </div>
              ))}
          </div>
        </div>
      )}

      {task.kind === 'agent' && task.outputFile && (
        <DetailField
          label={t('tasks.detail.outputFile')}
          value={task.outputFile}
          machine
        />
      )}

      {task.kind === 'agent' &&
        task.status === 'paused' &&
        task.resumeBlockedReason && (
          <div className={styles.detailField}>
            <div className={`${styles.detailFieldLabel} ${styles.error}`}>
              {t('tasks.detail.resumeBlocked')}
            </div>
            <div className={styles.error}>{task.resumeBlockedReason}</div>
          </div>
        )}

      {task.kind === 'workflow' && (
        <WorkflowExecutionView
          task={task}
          onOpenSubagent={onOpenSubagent}
          sourceTask={sourceWorkflowTask}
          historyTasks={workflowHistoryTasks}
          historyActionBusy={busy}
          onDeleteHistory={onDeleteWorkflowHistory}
          actions={actionControls}
        />
      )}

      {task.error && (
        <div className={styles.detailField}>
          <div
            className={`${styles.detailFieldLabel} ${
              task.kind === 'monitor' && task.status !== 'failed'
                ? styles.warning
                : styles.error
            }`}
          >
            {task.kind === 'monitor' && task.status !== 'failed'
              ? t('tasks.detail.stoppedBecause')
              : t('tasks.detail.error')}
          </div>
          <div
            className={
              task.kind === 'monitor' && task.status !== 'failed'
                ? styles.warning
                : styles.error
            }
          >
            {task.error}
          </div>
        </div>
      )}
    </div>
  );
}

function DetailField({
  label,
  value,
  machine = false,
}: {
  label: string;
  value: string;
  machine?: boolean;
}) {
  return (
    <div className={styles.detailField}>
      <div className={styles.detailFieldLabel}>{label}</div>
      <div className={styles.detailContent} dir={machine ? 'ltr' : undefined}>
        {value}
      </div>
    </div>
  );
}

export { ACTIVE_EVENT as TASKS_STATUS_ACTIVE_EVENT };
