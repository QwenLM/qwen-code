/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话结束前的后台任务收尾：退出前排干排队的主线续跑，等待或强收仍在跑的后台任务，
 * print 阶段从主会话空闲（无运行中或待派发命令）起算等待上限，默认 600 秒，0 表示无限等待；
 * 新一轮主线续跑会清零重计，仍在自身 deadlineAt（+5 秒宽限）内的后台 Bash 会继续持有等待。
 * retire 阶段收尾剩余后台任务，默认从进入该阶段起另计 10 秒硬上限。
 *
 * 到点必须真收：`close()` 返回后 daemon 还在跑，未收掉的任务会变成没有归属的孤儿执行。
 */

import {
  DEFAULT_BACKGROUND_WIND_DOWN_POLICY,
  ExecutionLifecycleService,
  ShellExecutionService,
  isInternalAgentTask,
  isTerminalStatus,
  runLogger,
  type BackgroundWindDownPolicy,
  type BashUnifiedTask,
  type TaskRegistry,
  type UnifiedTask,
} from '@qwen-code/core';

/** 收尾轮询间隔、强收前的宽限期、终态通知等待上限。 */
const BACKGROUND_TASK_POLL_MS = 100;
const BACKGROUND_TASK_WIND_DOWN_GRACE_MS = 5_000;
const TERMINAL_NOTIFICATION_WAIT_MS = 240_000;

interface TerminalNotificationWait {
  firstSeenAt: number;
  expired: boolean;
}

/** retire 阶段同时受等待上限和可选硬上限约束。等待上限为 0 时，仅硬上限生效。 */
function effectiveWaitCeilingMs(
  policy: BackgroundWindDownPolicy,
): number {
  const { waitCeilingMs, boundMs } = policy;
  if (boundMs === undefined) return waitCeilingMs;
  return waitCeilingMs > 0 ? Math.min(waitCeilingMs, boundMs) : boundMs;
}

/** running/pending 且未转后台的任务才算在跑；内部 agent 与空闲的进程内队友不算。 */
export function isRunningBackgroundTask(task: UnifiedTask): boolean {
  if (
    (task.status !== 'running' && task.status !== 'pending') ||
    isInternalAgentTask(task)
  ) {
    return false;
  }
  // 空闲的进程内队友不算「还在跑」：它只是挂着等下一条消息，为它阻塞退出没有意义。
  if (task.type === 'in_process_teammate' && task.isIdle) {
    return false;
  }
  if ('isBackgrounded' in task && task.isBackgrounded === false) {
    return false;
  }
  return true;
}

function isMainBackgroundShell(task: UnifiedTask): task is BashUnifiedTask {
  return (
    task.type === 'local_bash' &&
    task.kind !== 'monitor' &&
    task.ownerAgentId === undefined &&
    task.isBackgrounded
  );
}

function isSubagentOwnedBackgroundShell(
  task: UnifiedTask,
  tasks: readonly UnifiedTask[],
): task is BashUnifiedTask {
  if (
    task.type !== 'local_bash' ||
    task.kind === 'monitor' ||
    task.ownerAgentId === undefined ||
    !task.isBackgrounded
  ) {
    return false;
  }
  return tasks.some(
    (candidate) =>
      candidate.type === 'local_agent' &&
      candidate.isBackgrounded &&
      candidate.agentId === task.ownerAgentId,
  );
}

function isMainBackgroundMonitor(task: UnifiedTask): boolean {
  return (
    (task.type === 'monitor_ws' ||
      (task.type === 'local_bash' && task.kind === 'monitor')) &&
    task.ownerAgentId === undefined &&
    task.isBackgrounded
  );
}

export function isPrintBackgroundTask(task: UnifiedTask): boolean {
  return (
    (task.type === 'local_agent' && task.isBackgrounded) ||
    isMainBackgroundShell(task) ||
    isMainBackgroundMonitor(task)
  );
}

/**
 * True while any running main-session or background-subagent-owned background
 * Bash command is still within its background `deadlineAt` (+ 5s grace so its
 * own timer settles first).
 */
export function hasMainShellWithinDeadline(
  tasks: readonly UnifiedTask[],
  now: number,
): boolean {
  return tasks.some(
    (task) =>
      isRunningBackgroundTask(task) &&
      (isMainBackgroundShell(task) ||
        isSubagentOwnedBackgroundShell(task, tasks)) &&
      task.deadlineAt !== undefined &&
      now < task.deadlineAt + BACKGROUND_TASK_WIND_DOWN_GRACE_MS,
  );
}

// These shells enqueue both the SDK notification and the main agent's continuation on exit.
function hasMainShellNotification(task: UnifiedTask): boolean {
  return isMainBackgroundShell(task) && task.completionBehavior !== 'silent';
}

/** 会自己把结果以通知形式送出的后台任务类型。 */
export function isNotificationBackedBackgroundTask(task: UnifiedTask): boolean {
  return (
    task.type === 'monitor_ws' ||
    task.type === 'local_bash' ||
    task.type === 'local_agent' ||
    task.type === 'local_workflow'
  );
}

/** 已到终态、完成通知却还没入队。 */
export function isPendingTerminalTaskNotification(task: UnifiedTask): boolean {
  if (!isNotificationBackedBackgroundTask(task)) {
    return false;
  }
  if ('isBackgrounded' in task && task.isBackgrounded === false) {
    return false;
  }
  return isTerminalStatus(task.status) && !task.notified;
}

/** 通知里的任务 ID：local_agent 用 `taskId`，其余用 `publicId` 兜底 `id`。 */
export function getTaskNotificationId(task: UnifiedTask): string {
  if (task.type === 'local_agent') return task.taskId;
  return task.publicId ?? task.id;
}

function executionKey(task: UnifiedTask): string {
  return `${task.id}:${task.executionId}`;
}

/**
 * 只要还有未发出的终态通知就返回 true；超时未到的通知标记 expired 并不再阻塞退出。
 * `waits` 由调用方跨轮持有：计时要连续，每轮新建就等于永远等不到 240s 上限。
 */
export function hasPendingTerminalTaskNotifications(
  waits: Map<string, TerminalNotificationWait>,
  tasks: UnifiedTask[],
  now: number,
  sessionId: string,
  notificationWaitMs = TERMINAL_NOTIFICATION_WAIT_MS,
): boolean {
  let pending = false;
  const currentTaskIds = new Set<string>();

  for (const task of tasks) {
    if (!isPendingTerminalTaskNotification(task)) continue;

    const key = executionKey(task);
    currentTaskIds.add(key);
    let wait = waits.get(key);
    if (!wait) {
      wait = { firstSeenAt: now, expired: false };
      waits.set(key, wait);
    }
    if (wait.expired) continue;

    if (now - wait.firstSeenAt >= notificationWaitMs) {
      wait.expired = true;
      runLogger.warn(
        `[thread-session] Task ${task.id} became terminal but its completion notification was not queued within ${notificationWaitMs}ms; exiting without it.`,
        { sessionId },
      );
      continue;
    }

    pending = true;
  }

  for (const taskId of waits.keys()) {
    if (!currentTaskIds.has(taskId)) {
      waits.delete(taskId);
    }
  }

  return pending;
}

export interface BackgroundWindDownParams {
  readonly sessionId: string;
  readonly taskRegistry: TaskRegistry;
  /**
   * 报告一个后台任务被强制收尾。中立回调——本模块不构造帧，帧形态由上游适配层决定。
   */
  readonly notifyStopped: (notification: {
    taskId: string;
    summary: string;
  }) => void;
  /** 会话级中止信号；会话已经在关就别再等。 */
  readonly signal: AbortSignal;
  /**
   * 会话关闭时的等待策略，由宿主在 open 时注入；`boundMs` 缺省表示不设硬界。
   */
  readonly policy: BackgroundWindDownPolicy;
  readonly printResult?: PrintBackgroundResult;
  readonly hasQueuedContinuation: () => boolean;
  /** 排干排队的主线续跑，返回本轮排干条数（0 表示没有可排的）。 */
  readonly drainContinuations: () => Promise<number>;
  /** 不可恢复错误（如 403/配额耗尽）已抑制通知唤醒时，跳过 deadlineAt 立即收尾。 */
  readonly isWakeupSuppressed?: () => boolean;
}

async function awaitWindDownStops(
  stops: Array<Promise<void>>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (stops.length === 0 || signal.aborted) {
    await Promise.resolve();
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      Promise.allSettled(stops),
      new Promise<void>((resolve) => {
        onAbort = () => resolve();
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * 强收仍在跑的后台任务，逐个上报停止事实。`workflowTerminationReason` 只在等待上限或
 * 硬界触发时给；宽限期到点的正常收尾不带理由。
 */
function windDownBackgroundTasks(
  params: BackgroundWindDownParams,
  tasks: UnifiedTask[],
  workflowTerminationReason?: 'headless_wait_ceiling',
): Array<Promise<void>> {
  const stops: Array<Promise<void>> = [];
  const { sessionId, taskRegistry, notifyStopped } = params;
  for (const task of tasks) {
    const reportStopped = () => notifyStopped({
      taskId: getTaskNotificationId(task),
      summary: task.description,
    });
    if (
      task.type === 'local_bash' ||
      task.type === 'local_agent' ||
      task.type === 'monitor_ws'
    ) {
      runLogger.log(
        `[thread-session] Stopping background ${task.type} ${task.id} during session wind-down.`,
        { sessionId },
      );
      // The retire deadline is a hard bound. Only report a stop once it succeeds.
      stops.push(ExecutionLifecycleService.kill(task.executionId).then(
        () => {
          // A retried print shell still delivers its terminal event through the lifecycle.
          if (task.type === 'local_agent' && !taskRegistry.claimAgentStoppedNotification(task.id, task.executionId)) return;
          if (!params.printResult || !hasMainShellNotification(task)) reportStopped();
        },
        (error: unknown) => {
          runLogger.warn(`[thread-session] Failed to stop background task ${task.id} during retire.`, {
            sessionId, error,
          });
        },
      ));
      continue;
    }
    if (task.type === 'local_workflow' && workflowTerminationReason) {
      taskRegistry.kill(task.id, workflowTerminationReason);
      runLogger.log(
        `[thread-session] Stopping Workflow ${task.id} after reaching the background wait ceiling.`,
        { sessionId },
      );
    } else {
      runLogger.log(
        `[thread-session] No longer waiting for background ${task.type} task ${task.id}.`,
        { sessionId },
      );
    }

    reportStopped();
  }
  return stops;
}

/** One entry per handled task execution. A null result means it drained successfully. */
export type PrintBackgroundResult = Map<string, string | null>;

interface PrintExecutionWait {
  executionId: number;
  stop?: 'pending' | 'confirmed' | 'failed';
  stopDeadline?: number;
  error?: string;
}

export type PrintWaitParams = Pick<
  BackgroundWindDownParams,
  'sessionId' | 'taskRegistry' | 'notifyStopped' | 'signal' | 'isWakeupSuppressed'
> & {
  readonly getTurnActivitySeq?: () => number;
};

// Retry an OS rejection once while the command pump and output channel are live.
// A still-pending kill keeps its original promise and must never signal a reused PID.
async function stopPrintExecution(
  params: PrintWaitParams,
  task: UnifiedTask,
  wait: PrintExecutionWait,
): Promise<void> {
  const { executionId } = wait;
  const parkedSubagent =
    task.type === 'local_agent' &&
    !isRunningBackgroundTask(task) &&
    params.taskRegistry.isWaitingForBackgroundShell(task);
  if (parkedSubagent) {
    const stopped = await ExecutionLifecycleService.stopShellsForAgent(
      params.sessionId,
      task.agentId,
      task.toolUseId,
    );
    if (wait.stop !== 'pending' || params.signal.aborted) return;
    if (!stopped) {
      wait.stop = 'failed';
      wait.error = 'timed out stopping child background shells';
      return;
    }
    wait.stop = 'confirmed';
    if (
      !params.taskRegistry.claimAgentStoppedNotification(task.id, executionId)
    ) {
      return;
    }
    params.taskRegistry.update(
      task.id,
      {
        status: 'killed',
        endTime: Date.now(),
        notified: true,
        waitingForBackgroundShell: false,
      },
      executionId,
    );
    params.notifyStopped({
      taskId: getTaskNotificationId(task),
      summary: task.description,
    });
    return;
  }
  if (isMainBackgroundShell(task)) {
    ExecutionLifecycleService.notePrintWaitCeiling(executionId);
  }
  try {
    await ExecutionLifecycleService.kill(executionId);
  } catch (error) {
    if (params.signal.aborted || wait.stop !== 'pending') return;
    const current = params.taskRegistry.get(task.id);
    if (current?.executionId !== executionId || !isRunningBackgroundTask(current)) {
      wait.stop = 'failed';
      wait.error = String(error);
      return;
    }
    runLogger.warn(`[thread-session] Retrying stop for background task ${task.id}.`, {
      sessionId: params.sessionId, error,
    });
    wait.stopDeadline = Math.min(
      wait.stopDeadline ?? Infinity,
      Date.now() + BACKGROUND_TASK_WIND_DOWN_GRACE_MS,
    );
    try {
      await ExecutionLifecycleService.kill(executionId);
    } catch (retryError) {
      wait.stop = 'failed';
      wait.error = String(retryError);
      return;
    }
  }
  if (wait.stop !== 'pending' || params.signal.aborted) return;
  wait.stop = 'confirmed';
  if (hasMainShellNotification(task)) return;
  if (task.type === 'local_agent' && !params.taskRegistry.claimAgentStoppedNotification(task.id, executionId)) return;
  const current = params.taskRegistry.get(task.id);
  if (isMainBackgroundMonitor(task) && current?.notified) return;
  if (current?.executionId === executionId &&
      !(current.type === 'local_bash' && current.terminationError !== undefined)) {
    params.notifyStopped({ taskId: getTaskNotificationId(task), summary: task.description });
  }
}

/**
 * Print leaves dispatch to the live command pump. The wait ceiling counts
 * continuous main-session idle time after the last turn and resets whenever
 * a queued command or continuation turn runs.
 */
export async function waitForPrintBackgroundTasks(
  params: PrintWaitParams,
  waitCeilingMs: number,
  hasPendingCommands: () => boolean,
): Promise<PrintBackgroundResult> {
  const executions = new Map<string, PrintExecutionWait>();
  const terminalWaits = new Map<string, TerminalNotificationWait>();
  const maxWait = waitCeilingMs > 0 ? waitCeilingMs : Infinity;
  let backgroundWaitFirstIdle: number | null = null;
  let lastTurnSeq = params.getTurnActivitySeq?.();
  while (!params.signal.aborted) {
    const now = Date.now();
    const currentTurnSeq = params.getTurnActivitySeq?.();
    const turnRanSinceLastPoll =
      lastTurnSeq !== undefined &&
      currentTurnSeq !== undefined &&
      currentTurnSeq !== lastTurnSeq;
    lastTurnSeq = currentTurnSeq;
    const pendingCommands = hasPendingCommands();
    if (pendingCommands) {
      backgroundWaitFirstIdle = null;
    } else if (turnRanSinceLastPoll || backgroundWaitFirstIdle === null) {
      backgroundWaitFirstIdle = now;
    }

    const wakeupSuppressed = params.isWakeupSuppressed?.() === true;
    const allTasks = params.taskRegistry.all();
    const holdForShellDeadline =
      !wakeupSuppressed && hasMainShellWithinDeadline(allTasks, now);
    const terminalTasks: UnifiedTask[] = [];
    const activeCandidates: Array<{
      task: UnifiedTask;
      wait: PrintExecutionWait;
    }> = [];
    let hasRunningTask = false;
    const result: PrintBackgroundResult = new Map();
    for (const task of allTasks.filter(isPrintBackgroundTask)) {
      const { id, executionId } = task;
      let wait = executions.get(id);
      // A wake reuses the task ID. A different Bash task can reuse the OS PID.
      if (wait?.executionId !== executionId) {
        wait = { executionId };
        executions.set(id, wait);
      }
      if (wait.stop === 'pending') {
        if (wait.stopDeadline === undefined || now < wait.stopDeadline) {
          hasRunningTask = true;
          continue;
        }
        wait.stop = 'failed';
        wait.error = 'stop was not confirmed before the shutdown deadline';
      }
      const terminationError = task.type === 'local_bash' ? task.terminationError : undefined;
      if (wait.stop === 'failed' || terminationError !== undefined) {
        terminalTasks.push(task);
        result.set(executionKey(task), `${getTaskNotificationId(task)}: ${terminationError ?? wait.error}`);
        continue;
      }
      if (task.type === 'local_bash' && isRunningBackgroundTask(task) &&
          ShellExecutionService.isFinishingOutput(executionId)) {
        // The registry publishes the real status after the output flush.
        terminalTasks.push({ ...task, status: 'completed', notified: false });
        continue;
      }
      const waitingOnChildShell =
        params.taskRegistry.isWaitingForBackgroundShell(task);
      if (
        (!isRunningBackgroundTask(task) && !waitingOnChildShell) ||
        wait.stop === 'confirmed'
      ) {
        if (wait.stop !== 'confirmed' || hasMainShellNotification(task) ||
            task.status === 'completed' || task.status === 'failed') terminalTasks.push(task);
        result.set(executionKey(task), null);
        continue;
      }
      hasRunningTask = true;
      activeCandidates.push({ task, wait });
    }
    terminalTasks.push(...params.taskRegistry.getSupersededNotifications());
    const awaitingNotification = hasPendingTerminalTaskNotifications(
      terminalWaits, terminalTasks, now, params.sessionId,
    );
    const ceilingExceeded =
      ((wakeupSuppressed && !pendingCommands) ||
        (Number.isFinite(maxWait) &&
          backgroundWaitFirstIdle !== null &&
          now - backgroundWaitFirstIdle >= maxWait &&
          !holdForShellDeadline)) &&
      !awaitingNotification;
    if (ceilingExceeded) {
      for (const { task, wait } of activeCandidates) {
        runLogger.warn(
          wakeupSuppressed
            ? `[thread-session] Background task ${task.id} stopped after unrecoverable turn error suppressed task notifications.`
            : `[thread-session] Background task ${task.id} reached its print wait ceiling of ${waitCeilingMs}ms.`,
          { sessionId: params.sessionId },
        );
        wait.stop = 'pending';
        // A pending OS stop keeps its original request through the final grace period.
        wait.stopDeadline =
          now + TERMINAL_NOTIFICATION_WAIT_MS + BACKGROUND_TASK_WIND_DOWN_GRACE_MS;
        void stopPrintExecution(params, task, wait);
      }
    }
    if (!hasRunningTask && !awaitingNotification && !pendingCommands) {
      for (const task of terminalTasks) {
        const key = executionKey(task);
        if (terminalWaits.get(key)?.expired && !result.get(key)) {
          result.set(key, `${getTaskNotificationId(task)}: completion notification was not queued within ${TERMINAL_NOTIFICATION_WAIT_MS}ms`);
        }
      }
      return result;
    }
    await new Promise<void>((resolve) => {
      // stdin 已关闭时，这可能是最后一个活跃句柄。保留引用，让 CLI 等到子任务和续跑完成。
      setTimeout(resolve, BACKGROUND_TASK_POLL_MS);
    });
  }
  return new Map();
}

/**
 * 会话关闭前排干后台工作：直到没有排队续跑、没有运行中任务、没有待发终态通知，
 * 或撞上等待上限与硬界。
 */
export async function drainBackgroundWorkBeforeClose(
  params: BackgroundWindDownParams,
): Promise<void> {
  const {
    sessionId,
    taskRegistry,
    signal,
    policy,
    hasQueuedContinuation,
    drainContinuations,
  } = params;

  const terminalNotificationWaits = new Map<string, TerminalNotificationWait>();
  const startedAt = Date.now();
  let backgroundWaitStartedAt: number | null = null;
  let windDownDeadline: number | null = null;

  runLogger.log('[thread-session] background wind-down entered', {
    sessionId,
    waitCeilingMs: policy.waitCeilingMs,
    boundMs: policy.boundMs,
  });

  // 排干续跑失败不能让收尾跳过，否则正好造出本模块要防的孤儿执行：
  // 记 error、不再重试（失败那条已出队），循环继续走到收尾。
  let drainFailed = false;
  const drainSafely = async (): Promise<number> => {
    if (drainFailed) return 0;
    try {
      return await drainContinuations();
    } catch (error) {
      drainFailed = true;
      runLogger.error(
        '[thread-session] draining queued continuations failed during background wind-down; collecting running tasks instead',
        { sessionId, error },
      );
      return 0;
    }
  };

  // These executions already exhausted the live confirmation window and were reported
  // to the caller. Give each remaining execution a final best-effort cleanup immediately.
  const printResult = params.printResult;
  // A custom print wait removes the general retire bound. Still bound the last OS stop.
  const retryBoundMs = policy.boundMs ?? DEFAULT_BACKGROUND_WIND_DOWN_POLICY.boundMs;
  let retryPending = false;
  if (!signal.aborted && printResult?.size) {
    const retries = windDownBackgroundTasks(params, taskRegistry.all().filter((task) =>
      printResult.get(executionKey(task)) && isRunningBackgroundTask(task),
    ));
    retryPending = retries.length > 0;
    void Promise.all(retries).then(() => { retryPending = false; });
  }

  while (!signal.aborted) {
    const drainedCount = await drainSafely();
    const tasks = [...taskRegistry.all(), ...taskRegistry.getSupersededNotifications()]
      .filter((task) => !printResult?.has(executionKey(task)));
    const runningBackgroundTasks = tasks.filter(isRunningBackgroundTask);
    const hasQueued = hasQueuedContinuation();
    const now = Date.now();
    if (retryPending && now - startedAt >= retryBoundMs) {
      runLogger.warn('[thread-session] Final stop confirmation timed out during retire.', { sessionId });
      retryPending = false;
    }
    const hasPendingTerminalNotification = hasPendingTerminalTaskNotifications(
      terminalNotificationWaits,
      tasks,
      now,
      sessionId,
    );

    if (
      !hasQueued &&
      runningBackgroundTasks.length === 0 &&
      !hasPendingTerminalNotification && !retryPending
    ) {
      runLogger.log('[thread-session] background wind-down settled', {
        sessionId,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    // 没有续跑可排才开始计等待时间；一旦有活可干就把计时清零重来。
    if (!hasQueued && drainedCount === 0) {
      backgroundWaitStartedAt ??= now;
    } else {
      backgroundWaitStartedAt = null;
    }

    const wakeupSuppressed = params.isWakeupSuppressed?.() === true;
    const waitCeiling = effectiveWaitCeilingMs(policy);
    const ceilingExceeded =
      wakeupSuppressed ||
      (waitCeiling > 0 &&
        backgroundWaitStartedAt !== null &&
        now - backgroundWaitStartedAt >= waitCeiling &&
        !hasMainShellWithinDeadline(tasks, now));

    // 硬界与等待上限分开判：`shouldStartWindDown` 要求还有运行中任务，管不到
    // 「没有运行中任务、只剩一个永远不来的终态通知」；那种状态只能等 240s 的 expired。
    if (policy.boundMs !== undefined && now - startedAt >= policy.boundMs) {
      runLogger.warn(
        `[thread-session] Giving up on background work after ${policy.boundMs}ms; closing the session anyway.`,
        { sessionId },
      );
      // 硬界的语义就是「等不下去了」，理由无条件给；不看 ceilingExceeded——
      // `backgroundWaitStartedAt` 每排到一轮活就清零，两者到点不同步。
      const stops = windDownBackgroundTasks(
        params,
        runningBackgroundTasks,
        'headless_wait_ceiling',
      );
      await awaitWindDownStops(stops, 1_500, signal);
      await drainSafely();
      return;
    }

    const shouldStartWindDown =
      !hasQueued &&
      runningBackgroundTasks.length > 0 &&
      (ceilingExceeded ||
        (!hasPendingTerminalNotification &&
          !runningBackgroundTasks.some(
            (task) => task.type === 'in_process_teammate',
          ) &&
          !runningBackgroundTasks.some(isNotificationBackedBackgroundTask)));

    if (shouldStartWindDown) {
      // 上限触发就立刻收（已经等够了），否则给 5s 宽限让任务自己结束。
      windDownDeadline ??= ceilingExceeded
        ? now
        : now + BACKGROUND_TASK_WIND_DOWN_GRACE_MS;
    } else {
      windDownDeadline = null;
    }

    if (!retryPending && windDownDeadline !== null && now >= windDownDeadline) {
      if (ceilingExceeded) {
        // daemon 的 stderr 是进程级共享的，多个会话往同一条流写会互相插话，
        // 这里用带 sessionId 的 warn。
        runLogger.warn(
          `[thread-session] Background tasks are still running after ${Math.round(waitCeiling / 1000)}s; terminating the wait.`,
          { sessionId },
        );
      }
      const stops = windDownBackgroundTasks(
        params,
        runningBackgroundTasks,
        ceilingExceeded ? 'headless_wait_ceiling' : undefined,
      );
      const remainingBoundMs =
        policy.boundMs !== undefined
          ? Math.max(1_500, startedAt + policy.boundMs - Date.now())
          : BACKGROUND_TASK_WIND_DOWN_GRACE_MS;
      await awaitWindDownStops(
        stops,
        Math.min(BACKGROUND_TASK_WIND_DOWN_GRACE_MS, remainingBoundMs),
        signal,
      );
      await drainSafely();
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, BACKGROUND_TASK_POLL_MS);
      if (!retryPending) timer.unref?.();
    });
  }
}
