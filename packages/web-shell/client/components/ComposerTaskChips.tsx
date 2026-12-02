import {
  Fragment,
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import {
  BotIcon,
  CalendarClockIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  CirclePauseIcon,
  LoaderCircleIcon,
  SquareActivityIcon,
  SquareTerminalIcon,
  WorkflowIcon,
} from 'lucide-react';
import type {
  DaemonSessionShellTaskRuntime,
  DaemonSessionShellTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import { useSharedNow } from '../hooks/useSharedNow';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../utils/dom';
import {
  explainDisplayLabel,
  getComposerTaskChipGroups,
  type ComposerChipTask,
  type ComposerTaskChipGroup,
  type ComposerTaskChipKind,
} from '../utils/composerTasks';
import { formatBytes } from '../utils/formatBytes';
import { formatRuntime } from '../utils/formatRuntime';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import styles from './ComposerTaskChips.module.css';

export interface ComposerTaskChipsHandle {
  /** Focus the first chip; false when there is none to focus. */
  focus(): boolean;
}

export interface ComposerTaskChipsProps {
  tasks: readonly ComposerChipTask[];
  /** Whether background agents get a chip (hosts without agent surfaces opt out). */
  includeAgents: boolean;
  /** Select a task; direct single-chip activation also allows collapsing it. */
  onSelectTask: (task: ComposerChipTask, toggle?: boolean) => void;
  /** Whether a single-task chip's target panel or dialog is currently open. */
  isTaskOpen?: (task: ComposerChipTask) => boolean;
  /** Ask the model to explain the task as a side question, without opening it. */
  onExplainTask?: (task: DaemonSessionTaskWithWorkflowStatus) => void;
  /** Hand focus back to the composer, optionally with a typed character. */
  onReturnToInput?: (text?: string) => void;
  /** On-demand runtime probe (memory + output activity) for a hovered running shell. */
  onReadShellRuntime?: (
    taskId: string,
  ) => Promise<DaemonSessionShellTaskRuntime | null>;
  /** Count of active in-memory session-scoped cron jobs and pending wakeups. */
  activeScheduledCount?: number;
  /** Opens the environment panel's scheduled-tasks section. */
  onOpenScheduledTasks?: () => void;
}

const SHELL_TOOLTIP_DELAY_MS = 300;
const SHELL_RUNTIME_PROBE_DEBOUNCE_MS = 150;
const SHELL_RUNTIME_CACHE_TTL_MS = 5_000;
const SHELL_COMMAND_PREVIEW_MAX_CHARS = 600;

interface ShellRuntimeCacheEntry {
  runtime: DaemonSessionShellTaskRuntime | null;
  sampledAt: number;
}

interface ActiveShellTooltip {
  surface: 'chip' | 'row';
  taskId: string;
}

const LABEL_KEYS: Record<ComposerTaskChipKind, [string, string]> = {
  workflow: ['tasks.pill.workflow', 'tasks.pill.workflows'],
  agent: ['tasks.pill.agent', 'tasks.pill.agents'],
  session: ['tasks.pill.session', 'tasks.pill.sessions'],
  shell: ['tasks.pill.shell', 'tasks.pill.shells'],
  monitor: ['tasks.pill.monitor', 'tasks.pill.monitors'],
};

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
  switch (task.kind) {
    case 'shell':
      return task.command;
    case 'monitor':
      return task.description;
    case 'agent':
    case 'session':
    case 'workflow':
      return task.label;
  }
}

/**
 * The session's own background task, which the model can explain; a message
 * sent to another session is not one of them.
 */
function isChildTask(
  task: ComposerChipTask,
): task is DaemonSessionTaskWithWorkflowStatus {
  return task.kind !== 'session';
}

/** A session the message went to is waiting on a permission or a question. */
function isWaiting(task: ComposerChipTask): boolean {
  return task.kind === 'session' && task.waitingForInput === true;
}

function isMoving(task: ComposerChipTask): boolean {
  return task.status === 'running' || task.status === 'pausing';
}

function taskElapsedMs(task: ComposerChipTask, now: number): number {
  // A paused task's clock stopped; the snapshot's runtime is the honest number.
  return isMoving(task)
    ? Math.max(task.runtimeMs, now - task.startTime)
    : task.runtimeMs;
}

function TaskElapsed({ task, now }: { task: ComposerChipTask; now: number }) {
  return (
    <span className={styles.elapsed}>
      {formatRuntime(taskElapsedMs(task, now))}
    </span>
  );
}

function formatShellCommandPreview(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length <= SHELL_COMMAND_PREVIEW_MAX_CHARS) return trimmed;
  return `${trimmed
    .slice(0, SHELL_COMMAND_PREVIEW_MAX_CHARS)
    .replace(/[\uD800-\uDBFF]$/, '')}…`;
}

function buildShellTooltipStats(
  task: DaemonSessionShellTaskStatus,
  runtime: DaemonSessionShellTaskRuntime | null | undefined,
  now: number,
  t: ReturnType<typeof useI18n>['t'],
): string[] {
  const stats = [
    `${t('tasks.running')} ${formatRuntime(taskElapsedMs(task, now))}`,
  ];
  if (!runtime) return stats;

  if (
    task.status === 'running' &&
    runtime.memoryBytes !== undefined &&
    Number.isFinite(runtime.memoryBytes) &&
    runtime.memoryBytes >= 0
  ) {
    stats.push(
      t('tasks.hover.memory', { size: formatBytes(runtime.memoryBytes) }),
    );
  }

  if (
    runtime.outputBytes !== undefined &&
    Number.isFinite(runtime.outputBytes) &&
    runtime.outputBytes > 0
  ) {
    const size = formatBytes(runtime.outputBytes);
    if (
      runtime.outputModifiedAt !== undefined &&
      Number.isFinite(runtime.outputModifiedAt)
    ) {
      const ageMs = now - runtime.outputModifiedAt;
      stats.push(
        ageMs < 1000
          ? t('tasks.hover.outputJustNow', { size })
          : t('tasks.hover.outputAgo', { size, age: formatRuntime(ageMs) }),
      );
    } else {
      stats.push(t('tasks.hover.outputSize', { size }));
    }
  } else if (
    runtime.outputBytes === 0 ||
    (runtime.outputBytes === undefined && !runtime.outputError)
  ) {
    stats.push(t('tasks.detail.outputEmpty'));
  }

  return stats;
}

function ShellTaskHoverTooltip({
  task,
  open,
  onOpenChange,
  runtime,
  now,
  children,
}: {
  task?: DaemonSessionShellTaskStatus;
  open: boolean;
  onOpenChange: (nextOpen: boolean) => void;
  runtime: DaemonSessionShellTaskRuntime | null | undefined;
  now: number;
  children: ReactElement;
}) {
  const { t } = useI18n();
  const command = task ? formatShellCommandPreview(task.command) : '';
  const stats = task
    ? buildShellTooltipStats(task, runtime, now, t)
    : undefined;
  const accessibleLabel =
    task && (command || (stats && stats.length > 0))
      ? [command, ...(stats ?? [])].filter(Boolean).join(' · ')
      : undefined;

  return (
    <Tooltip
      open={task ? open : false}
      onOpenChange={(nextOpen) => {
        if (!task) return;
        onOpenChange(nextOpen);
      }}
    >
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      {task && (
        <TooltipContent
          side="top"
          align="start"
          sideOffset={6}
          aria-label={accessibleLabel}
          className={styles.shellTooltip}
          data-testid="shell-task-tooltip"
        >
          {command && (
            <div
              className={styles.shellTooltipCommand}
              data-testid="shell-task-tooltip-command"
            >
              {command}
            </div>
          )}
          {stats && stats.length > 0 && (
            <div
              className={styles.shellTooltipMeta}
              data-testid="shell-task-tooltip-meta"
            >
              {stats.map((stat, index) => (
                <Fragment key={index}>
                  {index > 0 && (
                    <span className={styles.shellTooltipDot} aria-hidden="true">
                      ·
                    </span>
                  )}
                  <span className={styles.shellTooltipStat}>{stat}</span>
                </Fragment>
              ))}
            </div>
          )}
        </TooltipContent>
      )}
    </Tooltip>
  );
}

/**
 * Chips above the composer for this session's unfinished background work —
 * one per kind ("1 workflow", "2 shells"). A chip that stands for a single
 * task toggles its detail; one that stands for several opens a list above the
 * row to pick from and collapses that list on repeat activation. Finished
 * tasks have no chip, so the row clears itself.
 */
export const ComposerTaskChips = forwardRef<
  ComposerTaskChipsHandle,
  ComposerTaskChipsProps
>(function ComposerTaskChips(
  {
    tasks,
    includeAgents,
    onSelectTask,
    isTaskOpen,
    onExplainTask,
    onReturnToInput,
    onReadShellRuntime,
    activeScheduledCount = 0,
    onOpenScheduledTasks,
  },
  ref,
) {
  const { t, isRtl } = useI18n();
  const groups = useMemo(
    () => getComposerTaskChipGroups(tasks, { includeAgents }),
    [includeAgents, tasks],
  );
  const [openKind, setOpenKind] = useState<ComposerTaskChipKind | null>(null);
  const openGroup: ComposerTaskChipGroup | undefined = groups.find(
    (group) => group.kind === openKind && group.tasks.length > 1,
  );
  const showScheduledChip =
    activeScheduledCount > 0 && Boolean(onOpenScheduledTasks);
  const [activeShellTooltip, setActiveShellTooltip] =
    useState<ActiveShellTooltip | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  const chipRefCallbacks = useRef(
    new Map<string, (node: HTMLButtonElement | null) => void>(),
  );
  const getChipRef = (kind: string) => {
    let callback = chipRefCallbacks.current.get(kind);
    if (!callback) {
      callback = (node) => {
        if (node) chipRefs.current.set(kind, node);
        else chipRefs.current.delete(kind);
      };
      chipRefCallbacks.current.set(kind, callback);
    }
    return callback;
  };
  const focusedElementRef = useRef<{ element: HTMLElement; root: Node } | null>(
    null,
  );
  const pointerDownInsideRef = useRef(false);
  const suppressAutoFocusTooltipRef = useRef(false);
  const runtimeCacheRef = useRef(new Map<string, ShellRuntimeCacheEntry>());
  const inFlightRuntimeRef = useRef(new Set<string>());
  const probeEpochRef = useRef(0);
  const [, setRuntimeCacheVersion] = useState(0);

  const runningShellIds = useMemo(() => {
    const ids = new Set<string>();
    for (const task of tasks) {
      if (task.kind === 'shell' && task.status === 'running') {
        ids.add(task.id);
      }
    }
    return ids;
  }, [tasks]);
  const runningShellIdsRef = useRef(runningShellIds);
  runningShellIdsRef.current = runningShellIds;

  const activeShellTask = useMemo<
    DaemonSessionShellTaskStatus | undefined
  >(() => {
    if (!activeShellTooltip) return undefined;
    if (activeShellTooltip.surface === 'chip') {
      const shellGroup = groups.find(
        (group) => group.kind === 'shell' && group.tasks.length === 1,
      );
      const task = shellGroup?.tasks[0];
      return task &&
        task.kind === 'shell' &&
        task.id === activeShellTooltip.taskId
        ? task
        : undefined;
    }
    if (openGroup?.kind !== 'shell') return undefined;
    const task = openGroup.tasks.find(
      (candidate) => candidate.id === activeShellTooltip.taskId,
    );
    return task && task.kind === 'shell' ? task : undefined;
  }, [activeShellTooltip, groups, openGroup]);

  const now = useSharedNow(Boolean(openGroup) || Boolean(activeShellTask));

  useEffect(() => {
    return () => {
      probeEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (activeShellTooltip && !activeShellTask) {
      setActiveShellTooltip(null);
    }
  }, [activeShellTask, activeShellTooltip]);

  useEffect(() => {
    probeEpochRef.current += 1;
    runtimeCacheRef.current.clear();
    inFlightRuntimeRef.current.clear();
    setRuntimeCacheVersion((version) => version + 1);
  }, [onReadShellRuntime]);

  useEffect(() => {
    let pruned = false;
    for (const taskId of runtimeCacheRef.current.keys()) {
      if (!runningShellIds.has(taskId)) {
        runtimeCacheRef.current.delete(taskId);
        pruned = true;
      }
    }
    if (pruned) setRuntimeCacheVersion((version) => version + 1);
  }, [runningShellIds]);

  const activeRunningShellId =
    activeShellTask?.status === 'running' ? activeShellTask.id : undefined;

  useEffect(() => {
    if (!onReadShellRuntime || !activeRunningShellId) {
      return;
    }
    const taskId = activeRunningShellId;
    const cached = runtimeCacheRef.current.get(taskId);
    if (cached && Date.now() - cached.sampledAt < SHELL_RUNTIME_CACHE_TTL_MS) {
      return;
    }
    if (inFlightRuntimeRef.current.has(taskId)) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || inFlightRuntimeRef.current.has(taskId)) return;
      const latestCached = runtimeCacheRef.current.get(taskId);
      if (
        latestCached &&
        Date.now() - latestCached.sampledAt < SHELL_RUNTIME_CACHE_TTL_MS
      ) {
        return;
      }
      inFlightRuntimeRef.current.add(taskId);
      const epoch = probeEpochRef.current;
      void Promise.resolve()
        .then(() => onReadShellRuntime(taskId))
        .then(
          (runtime) => runtime ?? null,
          () => null,
        )
        .then((runtime) => {
          if (epoch !== probeEpochRef.current) return;
          inFlightRuntimeRef.current.delete(taskId);
          if (!runningShellIdsRef.current.has(taskId)) {
            return;
          }
          runtimeCacheRef.current.set(taskId, {
            runtime,
            sampledAt: Date.now(),
          });
          setRuntimeCacheVersion((version) => version + 1);
        });
    }, SHELL_RUNTIME_PROBE_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeRunningShellId, onReadShellRuntime]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        const kind =
          groups[0]?.kind ?? (showScheduledChip ? 'scheduled' : undefined);
        const chip = kind ? chipRefs.current.get(kind) : undefined;
        if (!chip) return false;
        chip.focus({ preventScroll: true });
        return true;
      },
    }),
    [groups, showScheduledChip],
  );

  // A list whose group shrank to one task (or vanished) closes for good,
  // rather than popping back open if the group grows again.
  useEffect(() => {
    if (openKind && !openGroup) setOpenKind(null);
  }, [openGroup, openKind]);

  useEffect(() => {
    if (openKind) {
      suppressAutoFocusTooltipRef.current = true;
      listRef.current?.querySelector('button')?.focus({ preventScroll: true });
      suppressAutoFocusTooltipRef.current = false;
    }
  }, [openKind]);

  useLayoutEffect(() => {
    const focused = focusedElementRef.current;
    if (!focused || focused.element.isConnected) return;
    focusedElementRef.current = null;
    if (!isFocusUnclaimed(focused.root)) return;
    // A chip "?" unmounts when its group grows; reclaim focus to the owning
    // group's chip, not to whichever group happens to sort first — and not
    // to a different group whose list happens to be open. Row "?" buttons
    // carry no kind attribute, so openKind stays as their fallback.
    const focusedKind =
      focused.element.getAttribute('data-explain-kind') ??
      focused.element.getAttribute('data-kind');
    const chip =
      (focusedKind &&
        chipRefs.current.get(focusedKind as ComposerTaskChipKind)) ||
      (openKind && chipRefs.current.get(openKind)) ||
      chipRefs.current.get(groups[0]?.kind) ||
      (showScheduledChip ? chipRefs.current.get('scheduled') : undefined);
    if (chip) chip.focus({ preventScroll: true });
    else onReturnToInput?.();
  }, [groups, openKind, onReturnToInput, showScheduledChip]);

  const listOpen = Boolean(openGroup);

  // The list closes on a click anywhere outside the chip row.
  useEffect(() => {
    if (!listOpen) return;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      if (rootRef.current && event.composedPath().includes(rootRef.current)) {
        return;
      }
      pointerDownInsideRef.current = false;
      focusedElementRef.current = null;
      setOpenKind(null);
    };
    const clearInsidePointerDown = () => {
      if (!pointerDownInsideRef.current) return;
      pointerDownInsideRef.current = false;
      const activeElement =
        getShadowAwareActiveElement(rootRef.current) ?? document.activeElement;
      if (rootRef.current?.contains(activeElement)) return;
      focusedElementRef.current = null;
      setOpenKind(null);
    };
    const closeOnWindowBlur = () => {
      pointerDownInsideRef.current = false;
      focusedElementRef.current = null;
      setOpenKind(null);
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
  }, [listOpen]);

  if (groups.length === 0 && !showScheduledChip) return null;

  const selectTask = (task: ComposerChipTask, toggle = false) => {
    setActiveShellTooltip(null);
    suppressAutoFocusTooltipRef.current = true;
    chipRefs.current.get(task.kind)?.focus({ preventScroll: true });
    suppressAutoFocusTooltipRef.current = false;
    setOpenKind(null);
    if (toggle) {
      onSelectTask(task, true);
    } else {
      onSelectTask(task);
    }
  };

  const handleShellTooltipOpenChange = (
    surface: 'chip' | 'row',
    taskId: string,
    nextOpen: boolean,
  ) => {
    if (nextOpen) {
      if (suppressAutoFocusTooltipRef.current) return;
      setActiveShellTooltip({ surface, taskId });
      return;
    }
    setActiveShellTooltip((current) =>
      current && current.surface === surface && current.taskId === taskId
        ? null
        : current,
    );
  };

  const cachedRuntimeFor = (
    task: DaemonSessionShellTaskStatus | undefined,
  ): DaemonSessionShellTaskRuntime | null | undefined => {
    if (!task || task.status !== 'running') return undefined;
    return runtimeCacheRef.current.get(task.id)?.runtime;
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setOpenKind(null);
    if (openGroup) {
      chipRefs.current.get(openGroup.kind)?.focus({ preventScroll: true });
    }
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
      selectTask(group.tasks[0], true);
      return;
    }
    if (openKind === group.kind) {
      setOpenKind(null);
      chipRefs.current.get(group.kind)?.focus({ preventScroll: true });
      return;
    }
    setOpenKind(group.kind);
  };

  const focusChipAt = (index: number) => {
    const kinds: (ComposerTaskChipKind | 'scheduled')[] = groups.map(
      (group) => group.kind,
    );
    if (showScheduledChip) kinds.push('scheduled');
    if (kinds.length === 0) return;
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

  return (
    <TooltipProvider
      delayDuration={SHELL_TOOLTIP_DELAY_MS}
      skipDelayDuration={0}
      disableHoverableContent
    >
      <div
        ref={rootRef}
        className={styles.root}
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
            (pointerDownInsideRef.current &&
              !(event.relatedTarget instanceof Node)) ||
            (event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget))
          ) {
            return;
          }
          focusedElementRef.current = null;
          setOpenKind(null);
        }}
      >
        {openGroup && (
          <div
            ref={listRef}
            className={styles.list}
            role="group"
            aria-label={groupLabel(openGroup)}
            data-testid="composer-task-list"
          >
            <div className={styles.listTitle}>{groupLabel(openGroup)}</div>
            {openGroup.tasks.map((task) => {
              const shellRowTask = task.kind === 'shell' ? task : undefined;
              const rowMainButton = (
                <button
                  type="button"
                  className={styles.listRowMain}
                  data-testid="composer-task-open"
                  onClick={() => selectTask(task)}
                  onKeyDown={handleListKeyDown}
                >
                  {kindIcon(openGroup.kind) && (
                    <span className={styles.rowIcon}>
                      {kindIcon(openGroup.kind)}
                    </span>
                  )}
                  <span
                    className={styles.rowLabel}
                    title={shellRowTask ? undefined : taskLabel(task)}
                  >
                    {taskLabel(task)}
                  </span>
                  {isWaiting(task) ? (
                    <span className={styles.waitingTag}>
                      {t('tasks.waitingForInput')}
                    </span>
                  ) : (
                    <TaskElapsed task={task} now={now} />
                  )}
                </button>
              );

              return (
                <div
                  key={task.id}
                  className={styles.listRow}
                  data-testid="composer-task-row"
                >
                  {shellRowTask ? (
                    <ShellTaskHoverTooltip
                      task={shellRowTask}
                      open={
                        activeShellTooltip?.surface === 'row' &&
                        activeShellTooltip.taskId === shellRowTask.id
                      }
                      onOpenChange={(nextOpen) =>
                        handleShellTooltipOpenChange(
                          'row',
                          shellRowTask.id,
                          nextOpen,
                        )
                      }
                      runtime={cachedRuntimeFor(shellRowTask)}
                      now={now}
                    >
                      {rowMainButton}
                    </ShellTaskHoverTooltip>
                  ) : (
                    rowMainButton
                  )}
                  {onExplainTask &&
                    isChildTask(task) &&
                    explainButton(
                      task,
                      `${styles.explainButton} ${styles.rowExplain}`,
                      handleListKeyDown,
                    )}
                </div>
              );
            })}
          </div>
        )}
        <div
          className={styles.chips}
          role="toolbar"
          aria-label={t('tasks.title')}
        >
          {groups.map((group, index) => {
            const moving = group.tasks.some(isMoving);
            const waiting = group.tasks.some(isWaiting);
            const multiple = group.tasks.length > 1;
            const singleShellTask =
              !multiple && group.tasks[0]?.kind === 'shell'
                ? group.tasks[0]
                : undefined;
            const chip = (
              <button
                ref={getChipRef(group.kind)}
                type="button"
                className={styles.chip}
                data-kind={group.kind}
                data-waiting={waiting ? '' : undefined}
                aria-expanded={
                  multiple
                    ? openGroup === group
                    : isTaskOpen
                      ? isTaskOpen(group.tasks[0])
                      : undefined
                }
                aria-haspopup={multiple ? 'true' : undefined}
                title={
                  multiple || group.kind === 'shell'
                    ? undefined
                    : taskLabel(group.tasks[0]) || undefined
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
                  ) : moving ? (
                    <LoaderCircleIcon className={styles.spinning} />
                  ) : (
                    <CirclePauseIcon />
                  )}
                </span>
                <span className={styles.chipLabel}>{groupLabel(group)}</span>
              </button>
            );
            // The wrapper is unconditional so the chip node keeps its identity
            // when a group crosses the 1↔2 task boundary; remounting it would
            // drop keyboard focus onto another chip.
            return (
              <span key={group.kind} className={styles.chipWrap}>
                {group.kind === 'shell' ? (
                  <ShellTaskHoverTooltip
                    task={singleShellTask}
                    open={
                      Boolean(singleShellTask) &&
                      activeShellTooltip?.surface === 'chip' &&
                      activeShellTooltip.taskId === singleShellTask?.id
                    }
                    onOpenChange={(nextOpen) => {
                      if (!singleShellTask) return;
                      handleShellTooltipOpenChange(
                        'chip',
                        singleShellTask.id,
                        nextOpen,
                      );
                    }}
                    runtime={cachedRuntimeFor(singleShellTask)}
                    now={now}
                  >
                    {chip}
                  </ShellTaskHoverTooltip>
                ) : (
                  chip
                )}
                {!multiple &&
                  onExplainTask &&
                  isChildTask(group.tasks[0]) &&
                  explainButton(
                    group.tasks[0],
                    `${styles.explainButton} ${styles.chipExplain}`,
                    (event) =>
                      handleChipExplainKeyDown(event, group.kind, index),
                    group.kind,
                  )}
              </span>
            );
          })}
          {showScheduledChip && (
            <span className={styles.chipWrap}>
              <button
                ref={getChipRef('scheduled')}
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
        </div>
      </div>
    </TooltipProvider>
  );
});
