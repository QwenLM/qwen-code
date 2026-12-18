import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import { createPortal } from 'react-dom';
import {
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  CirclePauseIcon,
  ClockIcon,
  LoaderCircleIcon,
  type LucideIcon,
  SquareActivityIcon,
  SquareIcon,
  SquareTerminalIcon,
  WorkflowIcon,
  XIcon,
} from 'lucide-react';
import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';
import { resolveScrollBehavior } from '../hooks/usePrefersReducedMotion';
import { useI18n } from '../i18n';
import { cn } from '../lib/utils';
import { useSharedNow } from '../hooks/useSharedNow';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../utils/dom';
import {
  explainDisplayLabel,
  getComposerTaskChipGroups,
  type ComposerChipTask,
  type ComposerTaskChipGroup,
  type ComposerTaskChipKind,
} from '../utils/composerTasks';
import {
  cancelComposerTask,
  canStopComposerTask,
  formatComposerTaskDuration,
  getComposerTaskTitle,
  isBackgroundChipTask,
  requiresStopConfirmation,
} from './composer/composerTaskHelpers';
import { formatRuntime } from '../utils/formatRuntime';
import { sanitizeControlChars } from './messages/toolFormatting';
import { useLiveRuntimeMs } from './tasks/task-runtime-format';
import styles from './ComposerTaskChips.module.css';

export interface ComposerTaskChipsHandle {
  /** Focus the first chip; false when there is none to focus. */
  focus(): boolean;
}

export function useCancelComposerTask(
  actions: Parameters<typeof cancelComposerTask>[0],
  setTasksRefresh: Dispatch<SetStateAction<number>>,
): (task: ComposerChipTask) => Promise<void> {
  return useCallback(
    (task: ComposerChipTask) =>
      cancelComposerTask(actions, task, () => setTasksRefresh((v) => v + 1)),
    [actions, setTasksRefresh],
  );
}

export interface ComposerTaskChipsProps {
  tasks: readonly ComposerChipTask[];
  intents?: {
    title: string;
    dismiss: ReactNode;
    items: readonly {
      kind: string;
      label: string;
      icon: LucideIcon;
      onSelect: (button: HTMLButtonElement) => void;
    }[];
  };
  taskSnapshotAt?: number;
  /** Whether background agents get a chip (hosts without agent surfaces opt out). */
  includeAgents: boolean;
  /** Select a task; direct single-chip activation also allows collapsing it. */
  onSelectTask: (task: ComposerChipTask, toggle?: boolean) => void;
  /** Whether a single-task chip's target panel or dialog is currently open. */
  isTaskOpen?: (task: ComposerChipTask) => boolean;
  /** Ask the model to explain the task as a side question, without opening it. */
  onExplainTask?: (task: DaemonSessionTaskWithWorkflowStatus) => void;
  /** Stop or abandon a running/paused task directly from the chip or list row. */
  onCancelTask?: (task: ComposerChipTask) => Promise<void> | void;
  /** True when the main chat prompt is idle and only background work remains. */
  mainPromptIdle?: boolean;
  /** Hand focus back to the composer, optionally with a typed character. */
  onReturnToInput?: (text?: string) => void;
  /** Count of active in-memory session-scoped cron jobs and pending wakeups. */
  activeScheduledCount?: number;
  /** Opens the environment panel's scheduled-tasks section. */
  onOpenScheduledTasks?: () => void;
  /**
   * Optional full-width slot above a shared status row for the expanded list.
   * The slot must be mounted before the chips render: while `current` is null
   * the list falls back to rendering inside the chip root, which is also the
   * only case where it omits `data-web-shell-composer-task-chips` (inside the
   * root, ancestor queries already find that attribute).
   */
  listContainerRef?: RefObject<HTMLElement | null>;
}

const LABEL_KEYS: Record<ComposerTaskChipKind, [string, string]> = {
  workflow: ['tasks.pill.workflow', 'tasks.pill.workflows'],
  agent: ['tasks.pill.agent', 'tasks.pill.agents'],
  session: ['tasks.pill.session', 'tasks.pill.sessions'],
  shell: ['tasks.pill.shell', 'tasks.pill.shells'],
  monitor: ['tasks.pill.monitor', 'tasks.pill.monitors'],
};

const REMOTE_STATUS_KEYS = {
  queued: 'collab.runtime.queued',
  running: 'collab.runtime.running',
  awaiting_approval: 'managed.tasks.awaitingApproval',
} as const;

function kindIcon(kind: ComposerTaskChipKind): ReactNode | undefined {
  switch (kind) {
    case 'workflow':
      return <WorkflowIcon aria-hidden="true" />;
    case 'agent':
      return <BotIcon aria-hidden="true" />;
    case 'session':
      return undefined;
    case 'shell':
      return <SquareTerminalIcon aria-hidden="true" />;
    case 'monitor':
      return <SquareActivityIcon aria-hidden="true" />;
  }
}

function taskLabel(task: ComposerChipTask): string {
  return sanitizeControlChars(getComposerTaskTitle(task));
}

/** Only the session's own background tasks can be explained. */
function isChildTask(
  task: ComposerChipTask,
): task is DaemonSessionTaskWithWorkflowStatus {
  return task.kind !== 'session' && task.kind !== 'remote-run';
}

function isWaiting(task: ComposerChipTask): boolean {
  return (
    (task.kind === 'session' && task.waitingForInput === true) ||
    task.status === 'awaiting_approval'
  );
}

function isMoving(task: ComposerChipTask): boolean {
  return task.status === 'running' || task.status === 'pausing';
}

function ShellChipLabel({
  task,
  receivedAt,
  count,
}: {
  task: Extract<ComposerChipTask, { kind: 'shell' }>;
  receivedAt?: number;
  count: string;
}) {
  const { liveRuntimeMs, now } = useLiveRuntimeMs(
    task.id,
    true,
    task.runtimeMs,
  );
  if (!receivedAt || now - receivedAt >= 10_000)
    return <span className={styles.chipLabel}>{count}</span>;
  const name = sanitizeControlChars(explainDisplayLabel(taskLabel(task)));
  return (
    <>
      <span className="sr-only">{count}: </span>
      <bdi className={styles.chipLabel}>{name}</bdi>
      <bdi className={styles.elapsed}>
        {' · '}
        <span data-testid="composer-task-duration">
          {formatRuntime(liveRuntimeMs)}
        </span>
      </bdi>
    </>
  );
}

function TaskStatus({ task, now }: { task: ComposerChipTask; now: number }) {
  const { t } = useI18n();
  if (task.kind === 'remote-run') {
    return (
      <span className={isWaiting(task) ? styles.waitingTag : styles.elapsed}>
        {t(REMOTE_STATUS_KEYS[task.status])}
      </span>
    );
  }
  if (isWaiting(task)) {
    return (
      <span className={styles.waitingTag}>{t('tasks.waitingForInput')}</span>
    );
  }
  // A paused task's clock stopped; the snapshot's runtime is the honest number.
  const ms = isMoving(task)
    ? Math.max(task.runtimeMs, now - task.startTime)
    : task.runtimeMs;
  return <span className={styles.elapsed}>{formatRuntime(ms)}</span>;
}

/**
 * Chips above the composer for this session's unfinished background work —
 * one per kind ("1 workflow", "2 shells"). A chip that stands for a single
 * task toggles its detail; one that stands for several opens a list above the
 * row to pick from and collapses that list on repeat activation. Session
 * shortcuts follow the task chips and can also appear on their own.
 */
export const ComposerTaskChips = forwardRef<
  ComposerTaskChipsHandle,
  ComposerTaskChipsProps
>(function ComposerTaskChips(
  {
    tasks,
    intents,
    taskSnapshotAt,
    includeAgents,
    onSelectTask,
    isTaskOpen,
    onExplainTask,
    onCancelTask,
    mainPromptIdle = false,
    onReturnToInput,
    activeScheduledCount = 0,
    onOpenScheduledTasks,
    listContainerRef,
  },
  ref,
) {
  const { t, isRtl } = useI18n();
  const descIdPrefix = useId();
  const groups = useMemo(
    () => getComposerTaskChipGroups(tasks, { includeAgents }),
    [includeAgents, tasks],
  );
  const [openKind, setOpenKind] = useState<ComposerTaskChipKind | null>(null);
  const [confirmingStopKey, setConfirmingStopKey] = useState<string | null>(
    null,
  );
  const [stoppingKeys, setStoppingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [stopError, setStopError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const confirmSurfaceRef = useRef<'chip' | 'row' | null>(null);
  const pendingStopFocusRef = useRef<{
    surface: 'chip' | 'row';
    key: string;
  } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [canScrollStart, setCanScrollStart] = useState(false);
  const [canScrollEnd, setCanScrollEnd] = useState(false);
  const openGroup: ComposerTaskChipGroup | undefined = groups.find(
    (group) => group.kind === openKind && group.tasks.length > 1,
  );
  const showScheduledChip =
    activeScheduledCount > 0 && Boolean(onOpenScheduledTasks);
  const kinds = useMemo(() => {
    const keys: string[] = groups.map((group) => group.kind);
    if (showScheduledChip) keys.push('scheduled');
    if (intents) keys.push(...intents.items.map((item) => item.kind));
    return keys;
  }, [groups, showScheduledChip, intents]);
  const firstKind = kinds[0];
  const rootRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusedElementRef = useRef<{ element: HTMLElement; root: Node } | null>(
    null,
  );
  const pointerDownInsideRef = useRef(false);
  const hasSingleRunningLocal = groups.some(
    (group) =>
      group.tasks.length === 1 &&
      isChildTask(group.tasks[0]) &&
      isMoving(group.tasks[0]) &&
      !isWaiting(group.tasks[0]),
  );
  const now = useSharedNow(
    hasSingleRunningLocal ||
      (openGroup?.tasks.some(
        (task) =>
          task.kind !== 'remote-run' && isMoving(task) && !isWaiting(task),
      ) ??
        false),
  );

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        const chip = firstKind && chipRefs.current.get(firstKind);
        if (!chip) return false;
        chip.focus({ preventScroll: true });
        return true;
      },
    }),
    [firstKind],
  );

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const max = toolbar.scrollWidth - toolbar.clientWidth;
      const offset = Math.min(max, Math.abs(toolbar.scrollLeft));
      setCanScrollStart(offset > 1);
      setCanScrollEnd(max - offset > 1);
    };
    const observer = new ResizeObserver(update);
    observer.observe(toolbar);
    toolbar.querySelectorAll(`.${styles.chipWrap}`).forEach((chip) => {
      observer.observe(chip);
    });
    toolbar.addEventListener('scroll', update, { passive: true });
    return () => {
      observer.disconnect();
      toolbar.removeEventListener('scroll', update);
    };
  }, [groups, showScheduledChip]);

  // A list whose group shrank to one task (or vanished) closes for good,
  // rather than popping back open if the group grows again.
  useEffect(() => {
    if (openKind && !openGroup) setOpenKind(null);
  }, [openGroup, openKind]);

  useEffect(() => {
    if (!confirmingStopKey) return;
    const surface = confirmSurfaceRef.current;
    const group = groups.find((candidate) =>
      candidate.tasks.some(
        (task) => `${task.kind}:${task.id}` === confirmingStopKey,
      ),
    );
    const task = group?.tasks.find(
      (candidate) => `${candidate.kind}:${candidate.id}` === confirmingStopKey,
    );
    const renderable =
      Boolean(group && task && canStopComposerTask(task)) &&
      (surface === 'row'
        ? Boolean(group && group.tasks.length > 1 && openKind === group.kind)
        : Boolean(group && group.tasks.length === 1));
    if (!renderable) {
      confirmSurfaceRef.current = null;
      pendingStopFocusRef.current = null;
      setConfirmingStopKey(null);
    }
  }, [confirmingStopKey, groups, openKind]);

  const prevConfirmingStopKeyRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const prevConfirming = prevConfirmingStopKeyRef.current;
    prevConfirmingStopKeyRef.current = confirmingStopKey;
    if (confirmingStopKey) {
      if (prevConfirming === confirmingStopKey) return;
      const cancelButton =
        rootRef.current?.querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-cancel-confirm"]',
        ) ??
        listRef.current?.querySelector<HTMLButtonElement>(
          '[data-testid="composer-task-cancel-confirm"]',
        );
      cancelButton?.focus({ preventScroll: true });
      return;
    }
    const pending = pendingStopFocusRef.current;
    if (!pending) return;
    pendingStopFocusRef.current = null;
    const scope = pending.surface === 'row' ? listRef.current : rootRef.current;
    if (!scope) return;
    const target = Array.from(
      scope.querySelectorAll<HTMLButtonElement>(
        '[data-testid="composer-task-stop"]',
      ),
    ).find(
      (button) =>
        button.getAttribute('data-stop-surface') === pending.surface &&
        button.getAttribute('data-stop-task-key') === pending.key,
    );
    if (target && !target.disabled) {
      target.focus({ preventScroll: true });
      return;
    }
    const owningKind = pending.key.split(':')[0] as ComposerTaskChipKind;
    chipRefs.current.get(owningKind)?.focus({ preventScroll: true });
  }, [confirmingStopKey, stoppingKeys]);

  useEffect(() => {
    if (!stopError) return;
    const taskStillStoppable = groups.some((group) =>
      group.tasks.some(
        (task) =>
          `${task.kind}:${task.id}` === stopError.key &&
          canStopComposerTask(task),
      ),
    );
    if (!taskStillStoppable) setStopError(null);
  }, [groups, stopError]);

  useEffect(() => {
    if (openKind) {
      listRef.current?.querySelector('button')?.focus({ preventScroll: true });
    }
  }, [openKind]);

  useLayoutEffect(() => {
    const focused = focusedElementRef.current;
    if (!focused || focused.element.isConnected) return;
    focusedElementRef.current = null;
    if (!isFocusUnclaimed(focused.root)) return;
    // A chip "?" or stop button unmounts when its group grows; reclaim focus
    // to the owning group's chip, not to whichever group happens to sort first.
    const focusedKind =
      focused.element.getAttribute('data-explain-kind') ??
      focused.element.getAttribute('data-stop-kind') ??
      focused.element.getAttribute('data-kind');
    const chip =
      (focusedKind &&
        chipRefs.current.get(focusedKind as ComposerTaskChipKind)) ||
      (openKind && chipRefs.current.get(openKind)) ||
      (firstKind && chipRefs.current.get(firstKind));
    if (chip) chip.focus({ preventScroll: true });
    else onReturnToInput?.();
  }, [kinds, firstKind, openKind, onReturnToInput]);

  const listOpen = Boolean(openGroup);
  const dismissibleOpen = listOpen || confirmingStopKey !== null;
  const containsNode = (node: Node | null): boolean =>
    Boolean(
      node &&
        (rootRef.current?.contains(node) || listRef.current?.contains(node)),
    );

  // The list and any inline stop confirmation close on a click anywhere outside.
  useEffect(() => {
    if (!dismissibleOpen) return;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if (
        (rootRef.current && path.includes(rootRef.current)) ||
        (listRef.current && path.includes(listRef.current))
      ) {
        return;
      }
      pointerDownInsideRef.current = false;
      focusedElementRef.current = null;
      confirmSurfaceRef.current = null;
      pendingStopFocusRef.current = null;
      setOpenKind(null);
      setConfirmingStopKey(null);
    };
    const clearInsidePointerDown = () => {
      if (!pointerDownInsideRef.current) return;
      pointerDownInsideRef.current = false;
      const activeElement =
        getShadowAwareActiveElement(rootRef.current) ?? document.activeElement;
      if (containsNode(activeElement)) return;
      focusedElementRef.current = null;
      confirmSurfaceRef.current = null;
      pendingStopFocusRef.current = null;
      setOpenKind(null);
      setConfirmingStopKey(null);
    };
    const closeOnWindowBlur = () => {
      pointerDownInsideRef.current = false;
      focusedElementRef.current = null;
      confirmSurfaceRef.current = null;
      pendingStopFocusRef.current = null;
      setOpenKind(null);
      setConfirmingStopKey(null);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointerDown);
    document.addEventListener('pointerup', clearInsidePointerDown, true);
    document.addEventListener('pointercancel', clearInsidePointerDown, true);
    window.addEventListener('blur', closeOnWindowBlur);
    return () => {
      pointerDownInsideRef.current = false;
      document.removeEventListener('pointerdown', closeOnOutsidePointerDown);
      document.removeEventListener('pointerup', clearInsidePointerDown, true);
      document.removeEventListener(
        'pointercancel',
        clearInsidePointerDown,
        true,
      );
      window.removeEventListener('blur', closeOnWindowBlur);
    };
  }, [dismissibleOpen]);

  if (!firstKind) return null;

  const selectTask = (
    task: ComposerChipTask,
    kind: ComposerTaskChipKind,
    toggle = false,
  ) => {
    chipRefs.current.get(kind)?.focus({ preventScroll: true });
    setOpenKind(null);
    if (toggle) {
      onSelectTask(task, true);
    } else {
      onSelectTask(task);
    }
  };

  const cancelStopConfirmation = (surface: 'chip' | 'row', key: string) => {
    confirmSurfaceRef.current = null;
    pendingStopFocusRef.current = { surface, key };
    setConfirmingStopKey(null);
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (confirmingStopKey && confirmSurfaceRef.current === 'row') {
      cancelStopConfirmation('row', confirmingStopKey);
      return;
    }
    setOpenKind(null);
    if (openGroup) {
      chipRefs.current.get(openGroup.kind)?.focus({ preventScroll: true });
    }
  };

  const invokeStopTask = (task: ComposerChipTask, surface: 'chip' | 'row') => {
    if (!onCancelTask || !canStopComposerTask(task)) return;
    const key = `${task.kind}:${task.id}`;
    if (stoppingKeys.has(key)) return;
    confirmSurfaceRef.current = null;
    pendingStopFocusRef.current = { surface, key };
    setConfirmingStopKey(null);
    setStopError(null);
    setStoppingKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    void Promise.resolve()
      .then(() => onCancelTask(task))
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        const explicitCode =
          error instanceof Error
            ? typeof (error as Error & { code?: unknown }).code === 'string'
              ? (error as Error & { code: string }).code.trim()
              : ''
            : '';
        const code =
          explicitCode || (error instanceof Error ? error.message : '');
        if (code === 'not_running' || code === 'not_found') {
          setStopError(null);
          return;
        }
        const knownRefusal =
          code === 'disabled' ||
          code === 'not_session_scoped' ||
          code === 'ambiguous';
        setStopError({
          key,
          message: knownRefusal
            ? t('bgStatus.composer.stopFailed')
            : error instanceof Error && error.message
              ? sanitizeControlChars(error.message)
              : t('bgStatus.composer.stopFailed'),
        });
      })
      .finally(() => {
        if (!mountedRef.current) return;
        setStoppingKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      });
  };

  const stopControls = (
    task: ComposerChipTask,
    surface: 'chip' | 'row',
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void,
    stopKind?: ComposerTaskChipKind,
  ) => {
    if (!onCancelTask || !canStopComposerTask(task)) return null;
    const key = `${task.kind}:${task.id}`;
    const label = explainDisplayLabel(taskLabel(task));
    const isStopping = stoppingKeys.has(key);
    if (confirmingStopKey === key && confirmSurfaceRef.current === surface) {
      return (
        <span
          className={styles.confirmGroup}
          data-testid="composer-task-stop-confirm-group"
        >
          <button
            type="button"
            className={
              surface === 'chip'
                ? styles.chipConfirmStop
                : styles.rowConfirmStop
            }
            data-testid="composer-task-confirm-stop"
            data-stop-kind={stopKind}
            data-stop-surface={surface}
            disabled={isStopping}
            title={t('tasks.action.confirmHint')}
            onClick={() => invokeStopTask(task, surface)}
            onKeyDown={onKeyDown}
          >
            {isStopping
              ? t('bgStatus.composer.stopping')
              : t('tasks.action.confirmStop')}
          </button>
          <button
            type="button"
            className={
              surface === 'chip'
                ? `${styles.stopButton} ${styles.chipStop}`
                : `${styles.stopButton} ${styles.rowStop}`
            }
            data-testid="composer-task-cancel-confirm"
            data-stop-kind={stopKind}
            data-stop-surface={surface}
            aria-label={t('bgStatus.composer.cancelConfirmAria')}
            title={t('bgStatus.composer.cancelConfirmAria')}
            onClick={() => cancelStopConfirmation(surface, key)}
            onKeyDown={onKeyDown}
          >
            <XIcon aria-hidden="true" />
          </button>
        </span>
      );
    }
    return (
      <button
        type="button"
        className={
          surface === 'chip'
            ? `${styles.stopButton} ${styles.chipStop}`
            : `${styles.stopButton} ${styles.rowStop}`
        }
        data-testid="composer-task-stop"
        data-stop-kind={stopKind}
        data-stop-surface={surface}
        data-stop-task-key={key}
        disabled={isStopping}
        aria-label={
          isStopping
            ? t('bgStatus.composer.stopping')
            : t('bgStatus.composer.stopAria', { label })
        }
        title={
          isStopping ? t('bgStatus.composer.stopping') : t('tasks.action.stop')
        }
        onClick={() => {
          if (requiresStopConfirmation(task)) {
            confirmSurfaceRef.current = surface;
            pendingStopFocusRef.current = null;
            setConfirmingStopKey(key);
            return;
          }
          invokeStopTask(task, surface);
        }}
        onKeyDown={onKeyDown}
      >
        <SquareIcon fill="currentColor" aria-hidden="true" />
      </button>
    );
  };

  const explainButton = (
    task: DaemonSessionTaskWithWorkflowStatus,
    className: string,
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void,
    explainKind?: ComposerTaskChipKind,
  ) => (
    <button
      type="button"
      className={className}
      aria-label={t('tasks.explain.aria', {
        label: explainDisplayLabel(taskLabel(task)),
      })}
      title={t('tasks.explain.tooltip')}
      data-testid="composer-task-explain"
      data-explain-kind={explainKind}
      onClick={() => onExplainTask?.(task)}
      onKeyDown={onKeyDown}
    >
      <CircleHelpIcon aria-hidden="true" />
    </button>
  );

  const activateChip = (group: ComposerTaskChipGroup) => {
    if (group.tasks.length === 1) {
      selectTask(group.tasks[0], group.kind, true);
      return;
    }
    if (openKind === group.kind) {
      setOpenKind(null);
      chipRefs.current.get(group.kind)?.focus({ preventScroll: true });
      return;
    }
    setOpenKind(group.kind);
  };

  const chipRef = (kind: string) => (node: HTMLButtonElement | null) => {
    if (node) chipRefs.current.set(kind, node);
    else chipRefs.current.delete(kind);
  };

  const focusChipAt = (index: number) => {
    const kind = kinds[(index + kinds.length) % kinds.length];
    chipRefs.current.get(kind)?.focus({ preventScroll: true });
  };

  const handleChipKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const step =
        event.key === 'ArrowRight' ? (isRtl ? -1 : 1) : isRtl ? 1 : -1;
      focusChipAt(index + step);
      return;
    }
    if (event.key === 'Escape' && confirmingStopKey) {
      event.preventDefault();
      event.stopPropagation();
      const surface = confirmSurfaceRef.current ?? 'chip';
      cancelStopConfirmation(surface, confirmingStopKey);
      return;
    }
    if (event.key === 'Escape' && openGroup) {
      event.preventDefault();
      event.stopPropagation();
      setOpenKind(null);
      return;
    }
    // The chips sit right above the composer: Down (or Esc) drops back into it.
    if (event.key === 'ArrowDown' || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpenKind(null);
      onReturnToInput?.();
      return;
    }
    if (
      event.key.length === 1 &&
      event.key !== ' ' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      setOpenKind(null);
      onReturnToInput?.(event.key);
    }
  };

  // The chip "?" sits after its chip in reading order, so the chip's index
  // arithmetic would step the back key past the owning chip; that key returns
  // to the chip instead (ArrowLeft in LTR, ArrowRight in RTL).
  const handleChipExplainKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    kind: ComposerTaskChipKind,
    index: number,
  ) => {
    if (event.key === (isRtl ? 'ArrowRight' : 'ArrowLeft')) {
      event.preventDefault();
      chipRefs.current.get(kind)?.focus({ preventScroll: true });
      return;
    }
    handleChipKeyDown(event, index);
  };

  const groupLabel = (group: ComposerTaskChipGroup) => {
    const waiting = group.tasks.filter(isWaiting).length;
    if (waiting > 0) return t('tasks.pill.sessionWaiting', { count: waiting });
    const [singular, plural] = LABEL_KEYS[group.kind];
    return t(group.tasks.length === 1 ? singular : plural, {
      count: group.tasks.length,
    });
  };

  function scrollButton(edge: 'start' | 'end') {
    return (
      <button
        data-edge={edge}
        type="button"
        tabIndex={-1}
        aria-label={t(edge === 'start' ? 'common.previous' : 'common.next')}
        onClick={() => {
          const toolbar = toolbarRef.current;
          const direction = (edge === 'start') === isRtl ? 1 : -1;
          toolbar?.scrollBy({
            left: direction * toolbar.clientWidth * 0.8,
            behavior: resolveScrollBehavior('smooth'),
          });
        }}
      >
        <ChevronRightIcon size={22} aria-hidden="true" />
      </button>
    );
  }

  const listPortalTarget = listContainerRef?.current ?? null;
  const listNode = openGroup ? (
    <div
      ref={listRef}
      className={styles.list}
      role="group"
      aria-label={groupLabel(openGroup)}
      // Keep Escape-handling ancestor queries working when the list portals out
      // of `rootRef` into a full-width slot above a shared status row.
      data-web-shell-composer-task-chips={listPortalTarget ? '' : undefined}
      data-testid="composer-task-list"
    >
      <div className={styles.listTitle}>{groupLabel(openGroup)}</div>
      {openGroup.tasks.map((task) => (
        <div
          key={`${task.kind}:${task.id}`}
          className={styles.listRow}
          data-testid="composer-task-row"
        >
          <button
            type="button"
            className={styles.listRowMain}
            data-testid="composer-task-open"
            onClick={() => selectTask(task, openGroup.kind)}
            onKeyDown={handleListKeyDown}
          >
            {kindIcon(openGroup.kind) && (
              <span className={styles.rowIcon}>{kindIcon(openGroup.kind)}</span>
            )}
            <span className={styles.rowLabel} title={taskLabel(task)}>
              {taskLabel(task)}
            </span>
            <TaskStatus task={task} now={now} />
          </button>
          {onExplainTask &&
            isChildTask(task) &&
            explainButton(
              task,
              `${styles.explainButton} ${styles.rowExplain}`,
              handleListKeyDown,
            )}
          {stopControls(task, 'row', handleListKeyDown)}
        </div>
      ))}
    </div>
  ) : null;

  return (
    <div
      ref={rootRef}
      className={cn(
        styles.root,
        intents && 'group/status relative grow pe-8 pointer-coarse:pe-[44px]',
      )}
      data-web-shell-composer-task-chips=""
      data-testid="composer-task-chips"
      onPointerDown={() => {
        if (openGroup) pointerDownInsideRef.current = true;
      }}
      onMouseDown={(event) => {
        if (openGroup) event.preventDefault();
      }}
      onFocus={(event) => {
        focusedElementRef.current = {
          element: event.target,
          root: event.target.getRootNode(),
        };
      }}
      onBlur={(event) => {
        if (
          pendingStopFocusRef.current ||
          (pointerDownInsideRef.current &&
            !(event.relatedTarget instanceof Node)) ||
          (event.relatedTarget instanceof Node &&
            containsNode(event.relatedTarget))
        ) {
          return;
        }
        focusedElementRef.current = null;
        confirmSurfaceRef.current = null;
        pendingStopFocusRef.current = null;
        setOpenKind(null);
        setConfirmingStopKey(null);
      }}
    >
      {listNode &&
        (listPortalTarget
          ? createPortal(listNode, listPortalTarget)
          : listNode)}
      <div
        ref={toolbarRef}
        className={styles.chips}
        role="toolbar"
        aria-label={t('tasks.title')}
        onFocus={({ currentTarget, target }) => {
          if (
            target.matches(':focus-visible') &&
            currentTarget.scrollWidth > currentTarget.clientWidth
          ) {
            // Keyboard navigation uses preventScroll. Reveal the chip and its "?" together.
            target.parentElement?.scrollIntoView({
              block: 'nearest',
              inline: 'nearest',
            });
          }
        }}
      >
        <div className={styles.scrollControls}>
          {canScrollStart && scrollButton('start')}
          {canScrollEnd && scrollButton('end')}
        </div>
        {groups.map((group, index) => {
          const moving = group.tasks.some(isMoving);
          const waiting = group.tasks.some(isWaiting);
          const multiple = group.tasks.length > 1;
          const single = multiple ? undefined : group.tasks[0];
          const isSingleLocal = Boolean(
            single && isChildTask(single) && !waiting,
          );
          const isSingleBackground = Boolean(
            isSingleLocal && single && isBackgroundChipTask(single),
          );
          const singleSummary = single ? taskLabel(single) : undefined;
          const singleDuration =
            single && isSingleLocal
              ? formatComposerTaskDuration(single, now)
              : undefined;
          const backgroundIdleSingle = Boolean(
            isSingleBackground && mainPromptIdle && single && isMoving(single),
          );
          const srName =
            isSingleLocal && singleSummary
              ? [t(LABEL_KEYS[group.kind][0], { count: 1 }), singleSummary]
                  .filter(Boolean)
                  .join(' · ')
              : undefined;
          const srDetail =
            isSingleLocal && singleSummary
              ? [
                  singleDuration,
                  backgroundIdleSingle
                    ? t('bgStatus.composer.backgroundIdleAria')
                    : undefined,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : undefined;
          const descId =
            isSingleLocal && srDetail
              ? `${descIdPrefix}-${group.kind}`
              : undefined;
          const chip = (
            <button
              ref={chipRef(group.kind)}
              type="button"
              className={
                isSingleLocal
                  ? `${styles.chip} ${styles.chipRich}`
                  : styles.chip
              }
              data-kind={group.kind}
              data-waiting={waiting ? '' : undefined}
              data-background-idle={backgroundIdleSingle ? 'true' : undefined}
              aria-expanded={
                multiple
                  ? openGroup === group
                  : single && single.kind !== 'remote-run'
                    ? isTaskOpen?.(single)
                    : undefined
              }
              aria-haspopup={multiple ? 'true' : undefined}
              aria-label={srName}
              aria-describedby={descId}
              title={
                single?.kind === 'remote-run'
                  ? `${sanitizeControlChars(single.label)} · ${t(REMOTE_STATUS_KEYS[single.status])}`
                  : single && (singleSummary || undefined)
              }
              onMouseDown={(event) => {
                if (openGroup) event.preventDefault();
              }}
              onClick={() => activateChip(group)}
              onKeyDown={(event) => handleChipKeyDown(event, index)}
            >
              <span className={styles.state} aria-hidden="true">
                {waiting ? (
                  <CircleAlertIcon />
                ) : moving && isSingleLocal && kindIcon(group.kind) ? (
                  kindIcon(group.kind)
                ) : moving ? (
                  <LoaderCircleIcon className={styles.spinning} />
                ) : group.tasks[0].status === 'queued' ? (
                  <ClockIcon />
                ) : (
                  <CirclePauseIcon />
                )}
              </span>
              {isSingleLocal && singleSummary ? (
                <>
                  {isSingleBackground && (
                    <>
                      <span
                        className={
                          backgroundIdleSingle
                            ? `${styles.bgIdleTag} ${styles.bgIdleTagHighlighted}`
                            : styles.bgIdleTag
                        }
                        data-testid="composer-task-bg-idle-tag"
                        data-idle={backgroundIdleSingle ? 'true' : 'false'}
                      >
                        {t('bgStatus.composer.backgroundIdleTag')}
                      </span>{' '}
                    </>
                  )}
                  {single?.kind === 'shell' ? (
                    single.status === 'running' ? (
                      <ShellChipLabel
                        task={single}
                        receivedAt={taskSnapshotAt}
                        count={groupLabel(group)}
                      />
                    ) : (
                      <span className={styles.chipLabel}>
                        {groupLabel(group)}
                      </span>
                    )
                  ) : (
                    <>
                      <span className={styles.chipLabel} dir="auto">
                        {singleSummary}
                      </span>
                      {singleDuration && (
                        <span
                          className={styles.elapsed}
                          data-testid="composer-task-duration"
                        >
                          {singleDuration}
                        </span>
                      )}
                    </>
                  )}
                </>
              ) : (
                <span className={styles.chipLabel}>{groupLabel(group)}</span>
              )}
            </button>
          );
          // The wrapper is unconditional so the chip node keeps its identity
          // when a group crosses the 1↔2 task boundary; remounting it would
          // drop keyboard focus onto another chip.
          return (
            <span key={group.kind} className={styles.chipWrap}>
              {chip}
              {descId && srDetail && (
                <span id={descId} className="sr-only">
                  {srDetail}
                </span>
              )}
              {!multiple &&
                onExplainTask &&
                isChildTask(group.tasks[0]) &&
                explainButton(
                  group.tasks[0],
                  `${styles.explainButton} ${styles.chipExplain}`,
                  (event) => handleChipExplainKeyDown(event, group.kind, index),
                  group.kind,
                )}
              {!multiple &&
                stopControls(
                  group.tasks[0],
                  'chip',
                  (event) => handleChipExplainKeyDown(event, group.kind, index),
                  group.kind,
                )}
            </span>
          );
        })}
        {showScheduledChip && (
          <span className={styles.chipWrap}>
            <button
              ref={chipRef('scheduled')}
              type="button"
              className={styles.chip}
              data-kind="scheduled"
              data-testid="composer-scheduled-chip"
              onKeyDown={(event) => handleChipKeyDown(event, groups.length)}
              onClick={onOpenScheduledTasks}
              disabled={!onOpenScheduledTasks}
            >
              <span className={styles.state} aria-hidden="true">
                <CalendarClockIcon />
              </span>
              <span className={styles.chipLabel}>
                {t('tasks.pill.scheduled', { count: activeScheduledCount })}
              </span>
            </button>
          </span>
        )}
        {intents && (
          <div
            role="group"
            aria-label={intents.title}
            data-web-shell-intent-chips
            className="contents"
          >
            {intents.items.map(({ kind, label, icon: Icon, onSelect }) => (
              <span key={kind} className={styles.chipWrap}>
                <button
                  ref={chipRef(kind)}
                  type="button"
                  className={styles.chip}
                  data-kind={kind}
                  title={label}
                  onKeyDown={(event) =>
                    handleChipKeyDown(event, kinds.indexOf(kind))
                  }
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpenKind(null);
                    onSelect(event.currentTarget);
                  }}
                >
                  <span className={styles.state} aria-hidden="true">
                    <Icon />
                  </span>
                  <span className={styles.chipLabel}>{label}</span>
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
      {stopError && (
        <div
          className={styles.stopError}
          role="alert"
          data-testid="composer-task-stop-error"
        >
          {stopError.message}
        </div>
      )}
      {intents?.dismiss}
    </div>
  );
});
