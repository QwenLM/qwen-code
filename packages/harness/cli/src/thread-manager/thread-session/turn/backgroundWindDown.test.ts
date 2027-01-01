/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话关闭前收尾要锁的不变量，按「破了就能被 SDK 侧看见」排：
 *
 * 1. **到点必须真的收尾，而且只按 executionId 逐个杀。** 进程内会话没有 worker 那道
 *    SIGTERM 兜底：漏杀就是没有归属的孤儿执行，漏发 `task_notification{status:'stopped'}`
 *    就让 SDK 侧那个任务永远停在 running。`terminateAll()` 背后是进程级 static 登记表，
 *    调它会杀掉**所有**会话的后台任务，所以「绝不调用它」跟着逐个杀一起锁。
 * 2. **硬界（policy.boundMs）在没有运行中任务时也要触发。** 等待上限只在还有运行中
 *    任务时才收尾，管不到「只剩一个永远不来的终态通知」那个状态；不自己掐表就要等满
 *    240s 的 expired 才走得掉，daemon 控制面被钉死。这是 thread 独有的一条，单独锁。
 * 3. **不该收的不收。** 进程内队友与通知支撑型任务（shell / agent / workflow）自己会把
 *    结果送出来，为它们启动 5s 宽限收尾等于把正常完成的任务报成 stopped。
 * 4. **终态通知优先让路 240s**，到点标 expired、warn 一行、之后不再为它阻塞退出；
 *    `waits` 必须跨轮持有，每轮重建就等于永远等不到那个上限。
 * 5. **等待上限 = min(waitCeilingMs, boundMs)**，`waitCeilingMs` 为 `0`（无限等）时
 *    等待上限不生效，只剩硬界能收尾——无限等在 daemon 形态下是不可接受的。
 * 6. **上限触发时走 runLogger.warn 而不是 stderr**：daemon 的 stderr 是进程级共享的，
 *    多个会话往同一条流写会互相插话。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRAND_FIXED_ENV_PREFIX,
  DEFAULT_BACKGROUND_WIND_DOWN_POLICY,
  ExecutionLifecycleService,
  ShellExecutionService,
  TaskRegistry,
  bridgeExecutionLifecycleToRegistry,
  dequeueAllMatching,
  drainSubagentSdkEvents,
  stopTask,
  runLogger,
  type AgentUnifiedTask,
  type BackgroundWindDownPolicy,
  type BashUnifiedTask,
  type InternalAgentUnifiedTask,
  type UnifiedTask,
  type VideoGenUnifiedTask,
  type WorkflowUnifiedTask,
} from '@qwen-code/core';
import {
  drainBackgroundWorkBeforeClose,
  getTaskNotificationId,
  hasMainShellWithinDeadline,
  isPrintBackgroundTask,
  waitForPrintBackgroundTasks,
  hasPendingTerminalTaskNotifications,
  isNotificationBackedBackgroundTask,
  isPendingTerminalTaskNotification,
  isRunningBackgroundTask,
  type BackgroundWindDownParams,
} from './backgroundWindDown.js';
import { readPrintBackgroundWindDownPolicy } from '../../../headless/backgroundWindDownPolicy.js';

const TASK_BASE = {
  startTime: 0,
  notified: false,
  completionBehavior: 'notify',
} as const;

function bashTask(overrides: Partial<BashUnifiedTask> = {}): BashUnifiedTask {
  return {
    ...TASK_BASE,
    id: 'b-1',
    type: 'local_bash',
    status: 'running',
    description: 'background shell',
    executionId: 9001,
    command: 'sleep 30',
    isBackgrounded: true,
    output: '',
    ...overrides,
  };
}

function agentTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return {
    ...TASK_BASE,
    id: 'a-1',
    type: 'local_agent',
    status: 'running',
    description: 'background agent',
    executionId: 9002,
    agentId: 'agent-1',
    agentName: 'explore',
    agentType: 'general-purpose',
    prompt: 'explore the repo',
    isBackgrounded: true,
    taskId: 'agent-task-1',
    ...overrides,
  };
}

function teammateTask(
  overrides: Partial<AgentUnifiedTask> = {},
): AgentUnifiedTask {
  return agentTask({
    id: 't-1',
    type: 'in_process_teammate',
    description: 'teammate',
    executionId: 9006,
    ...overrides,
  });
}

function workflowTask(
  overrides: Partial<WorkflowUnifiedTask> = {},
): WorkflowUnifiedTask {
  return {
    ...TASK_BASE,
    id: 'wf-1',
    type: 'local_workflow',
    status: 'running',
    description: 'background workflow',
    executionId: 9003,
    workflowRunId: 'run-1',
    workflowName: 'wf',
    scriptPath: '/tmp/wf.js',
    transcriptDir: '/tmp/transcripts',
    progress: [],
    logs: [],
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    ...overrides,
  };
}

function videoGenTask(
  overrides: Partial<VideoGenUnifiedTask> = {},
): VideoGenUnifiedTask {
  return {
    ...TASK_BASE,
    id: 'v-1',
    type: 'local_video_gen',
    status: 'running',
    description: 'background video',
    executionId: 9004,
    videoId: 'video_1',
    prompt: 'a video',
    isBackgrounded: true,
    ...overrides,
  };
}

function internalAgentTask(
  overrides: Partial<InternalAgentUnifiedTask> = {},
): InternalAgentUnifiedTask {
  return {
    ...TASK_BASE,
    id: 'i-1',
    type: 'internal_agent',
    status: 'running',
    description: 'internal memory agent',
    executionId: 9005,
    agentName: 'memory',
    agentType: 'memory',
    prompt: 'extract memories',
    isBackgrounded: true,
    killable: true,
    ...overrides,
  };
}

function setup(
  options: { tasks?: UnifiedTask[]; policy?: BackgroundWindDownPolicy } = {},
) {
  const tasks = options.tasks ?? [];
  const order: string[] = [];
  const killExecution = vi
    .spyOn(ExecutionLifecycleService, 'kill')
    .mockResolvedValue(undefined);
  const terminateAll = vi
    .spyOn(ExecutionLifecycleService, 'terminateAll')
    .mockResolvedValue(undefined);
  const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  const stderrWrite = vi
    .spyOn(process.stderr, 'write')
    .mockReturnValue(true as never);
  const registryKill = vi.fn();
  const notifyStopped = vi.fn();
  const hasQueuedContinuation = vi.fn(() => false);
  const drainContinuations = vi.fn(async () => {
    order.push('drain');
    return 0;
  });
  const abort = new AbortController();

  const params: BackgroundWindDownParams = {
    sessionId: 's-1',
    taskRegistry: Object.assign(new TaskRegistry(), {
      all: () => [...tasks],
      get: (id: string) => tasks.find((task) => task.id === id),
      kill: registryKill,
    }),
    notifyStopped: (notification) => {
      order.push('notify');
      notifyStopped(notification);
    },
    signal: abort.signal,
    policy: options.policy ?? { waitCeilingMs: 600_000 },
    hasQueuedContinuation,
    drainContinuations,
  };

  const notifications = () =>
    notifyStopped.mock.calls.map(
      (call) => call[0] as { taskId: string; summary: string },
    );
  const warnings = () => warn.mock.calls.map((call) => String(call[0]));

  return {
    tasks,
    order,
    params,
    abort,
    notifyStopped,
    warn,
    stderrWrite,
    killExecution,
    terminateAll,
    registryKill,
    hasQueuedContinuation,
    drainContinuations,
    notifications,
    warnings,
  };
}

const runningCases: Array<[string, UnifiedTask, boolean]> = [
  ['在跑的后台 shell 算', bashTask(), true],
  ['排队中的后台 shell 算', bashTask({ status: 'pending' }), true],
  [
    '前台 shell（isBackgrounded=false）不算',
    bashTask({ isBackgrounded: false }),
    false,
  ],
  ['已完成的 shell 不算', bashTask({ status: 'completed' }), false],
  ['internal_agent 永远不算', internalAgentTask(), false],
  ['在跑的进程内队友算', teammateTask(), true],
  [
    '空闲的进程内队友不算——它只是挂着等下一条消息',
    teammateTask({ isIdle: true }),
    false,
  ],
  ['在跑的视频生成任务算', videoGenTask(), true],
];

const notificationBackedCases: Array<[string, UnifiedTask, boolean]> = [
  ['local_bash 是通知支撑型', bashTask(), true],
  ['local_agent 是通知支撑型', agentTask(), true],
  ['local_workflow 是通知支撑型', workflowTask(), true],
  ['in_process_teammate 不是通知支撑型', teammateTask(), false],
  ['local_video_gen 不是通知支撑型', videoGenTask(), false],
  ['internal_agent 不是通知支撑型', internalAgentTask(), false],
];

const pendingTerminalCases: Array<[string, UnifiedTask, boolean]> = [
  ['终态且未通知的后台 shell 待发', bashTask({ status: 'completed' }), true],
  ['终态且未通知的后台 agent 待发', agentTask({ status: 'failed' }), true],
  ['终态且未通知的 workflow 待发', workflowTask({ status: 'killed' }), true],
  [
    '已通知过的终态 shell 不再待发',
    bashTask({ status: 'completed', notified: true }),
    false,
  ],
  ['仍在跑的 shell 还没到终态', bashTask(), false],
  [
    '前台 shell 即使终态未通知也不待发',
    bashTask({ status: 'completed', isBackgrounded: false }),
    false,
  ],
  [
    '终态的进程内队友不发这类通知',
    teammateTask({ status: 'completed' }),
    false,
  ],
  [
    '终态的视频生成任务不发这类通知',
    videoGenTask({ status: 'completed' }),
    false,
  ],
];

describe('backgroundWindDown: 任务判定', () => {
  it.each(runningCases)('在跑判定：%s', (_label, task, expected) => {
    expect(isRunningBackgroundTask(task)).toBe(expected);
  });

  it.each(notificationBackedCases)(
    '通知支撑型判定：%s',
    (_label, task, expected) => {
      expect(isNotificationBackedBackgroundTask(task)).toBe(expected);
    },
  );

  it.each(pendingTerminalCases)(
    '待发终态通知判定：%s',
    (_label, task, expected) => {
      expect(isPendingTerminalTaskNotification(task)).toBe(expected);
    },
  );

  it('通知 id：local_agent 用 taskId，其余用 publicId，缺 publicId 才回落 id', () => {
    expect(
      getTaskNotificationId(
        agentTask({ taskId: 'agent-task-9', publicId: 'pub-9' }),
      ),
    ).toBe('agent-task-9');
    expect(getTaskNotificationId(bashTask({ publicId: 'pub-1' }))).toBe(
      'pub-1',
    );
    expect(getTaskNotificationId(bashTask({ publicId: undefined }))).toBe(
      'b-1',
    );
  });
});

describe('backgroundWindDown: 终态通知让路计时', () => {
  type TerminalWaits = Map<string, { firstSeenAt: number; expired: boolean }>;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('waits 跨轮持有：同一任务的 240s 计时连续，expired 后不再重复 warn', () => {
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const waits: TerminalWaits = new Map();
    const tasks = [bashTask({ status: 'completed', notified: false })];

    expect(hasPendingTerminalTaskNotifications(waits, tasks, 0, 's-1')).toBe(
      true,
    );
    expect(
      hasPendingTerminalTaskNotifications(waits, tasks, 239_999, 's-1'),
    ).toBe(true);
    expect(
      hasPendingTerminalTaskNotifications(waits, tasks, 240_000, 's-1'),
    ).toBe(false);
    expect(warn.mock.calls).toHaveLength(1);
    expect(String(warn.mock.calls[0]![0])).toContain(
      'was not queued within 240000ms',
    );
    expect(warn.mock.calls[0]![1]).toEqual({ sessionId: 's-1' });

    expect(
      hasPendingTerminalTaskNotifications(waits, tasks, 300_000, 's-1'),
    ).toBe(false);
    expect(warn.mock.calls).toHaveLength(1);
  });

  it('任务从 registry 消失后清掉对应 waits 条目，避免 Map 无界增长', () => {
    const waits: TerminalWaits = new Map();
    const gone = bashTask({ id: 'b-gone', status: 'completed' });
    hasPendingTerminalTaskNotifications(waits, [gone], 0, 's-1');
    expect(waits.size).toBe(1);

    hasPendingTerminalTaskNotifications(waits, [], 100, 's-1');
    expect(waits.size).toBe(0);
  });
});

describe('backgroundWindDown: 退出条件与让路规则', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([true, false])('waits for both notifications after a wake before the first poll (old first: %s)', async (oldFirst) => {
    vi.useFakeTimers();
    const registry = new TaskRegistry();
    const old = agentTask({ status: 'completed' });
    const wake = { ...old, executionId: old.executionId + 1, taskId: 'wake-task' };
    registry.register(old);
    registry.register(wake);
    registry.update(old.id, { status: 'failed' }, old.executionId);
    expect(registry.get(wake.id)?.status).toBe('completed');
    let closed = false;
    let parentBusy = false;
    const waiting = waitForPrintBackgroundTasks(
      { ...setup().params, taskRegistry: registry }, 100, () => parentBusy,
    ).then(() => { closed = true; });

    const [first, last] = oldFirst ? [old, wake] : [wake, old];
    registry.markNotified(first.id, first.executionId);
    await vi.advanceTimersByTimeAsync(300);
    expect(closed).toBe(false);
    expect(registry.get(wake.id)?.notified).toBe(!oldFirst);
    parentBusy = true;
    registry.markNotified(last.id, last.executionId);
    await vi.advanceTimersByTimeAsync(300);
    expect(registry.getSupersededNotifications()).toEqual([]);
    expect(closed).toBe(false);
    parentBusy = false;
    await vi.advanceTimersByTimeAsync(100);
    await waiting;
  });

  it('reports an expired superseded notification without failing its successor or waiting again at retire', async () => {
    vi.useFakeTimers();
    const taskRegistry = new TaskRegistry();
    const old = agentTask({ status: 'completed' });
    const wake = { ...old, taskId: 'wake', executionId: old.executionId + 1, notified: true };
    taskRegistry.register(old);
    taskRegistry.register(wake);
    const params = { ...setup().params, taskRegistry };
    const wait = waitForPrintBackgroundTasks(params, 100, () => false);
    await vi.advanceTimersByTimeAsync(240_000);
    const printResult = await wait;
    expect([...printResult.values()]).toEqual([null, expect.stringContaining(old.taskId)]);
    await drainBackgroundWorkBeforeClose({ ...params, printResult });
  });

  it('reports the task ID if a terminal notification never arrives', async () => {
    vi.useFakeTimers();
    const task = agentTask({ status: 'completed' });
    const h = setup({ tasks: [task] });
    const waiting = waitForPrintBackgroundTasks(h.params, 100, () => false);
    await vi.advanceTimersByTimeAsync(240_000);
    const result = await waiting;
    expect([...result.values()]).toEqual([expect.stringContaining(`${task.taskId}: completion notification`)]);
    expect(h.killExecution).not.toHaveBeenCalled();
  });

  it('shares the Agent stopped notification with a concurrent TaskStop', async () => {
    vi.useFakeTimers();
    const h = setup();
    h.killExecution.mockRestore();
    const registry = new TaskRegistry();
    const sessionId = 'print-and-task-stop';
    let confirm!: () => void;
    const confirmation = new Promise<void>((resolve) => { confirm = resolve; });
    const handle = ExecutionLifecycleService.createExecution('', () => confirmation);
    const task = agentTask({ executionId: handle.pid!, publicId: 'agent-task-1' });
    registry.register(task);
    const waiting = waitForPrintBackgroundTasks({ ...h.params, taskRegistry: registry, sessionId }, 100, () => false);
    await vi.advanceTimersByTimeAsync(100);
    const stopped = stopTask({ registry, taskId: task.taskId, sessionId });
    confirm();
    await stopped;
    await vi.advanceTimersByTimeAsync(100);
    expect([...(await waiting).values()]).toEqual([null]);
    const notifications = drainSubagentSdkEvents(sessionId, () => true)
      .filter((event) => event.type === 'system' && event.subtype === 'task_notification');
    expect(notifications).toEqual([expect.objectContaining({ task_id: task.taskId, status: 'stopped' })]);
    expect(h.notifyStopped).not.toHaveBeenCalled();
  });

  it('keeps the natural terminal result when an Agent completes during its stop', async () => {
    vi.useFakeTimers();
    const task = agentTask();
    const h = setup({ tasks: [task] });
    let confirm!: () => void;
    h.killExecution.mockImplementation(() => new Promise<void>((resolve) => { confirm = resolve; }));
    const waiting = waitForPrintBackgroundTasks(h.params, 100, () => false);
    await vi.advanceTimersByTimeAsync(100);
    task.status = 'completed';
    task.notified = true;
    confirm();
    await vi.advanceTimersByTimeAsync(100);
    expect([...(await waiting).values()]).toEqual([null]);
    expect(h.notifyStopped).not.toHaveBeenCalled();
  });

  it('keeps the real print poll timer referenced while an agent is running', async () => {
    const h = setup({ tasks: [agentTask()] });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const waiting = waitForPrintBackgroundTasks(h.params, 0, () => false);
    try {
      expect(timers).toHaveBeenCalledOnce();
      const timer = timers.mock.results[0]!.value as NodeJS.Timeout;
      expect(timer.hasRef()).toBe(true);
    } finally {
      h.abort.abort();
      await waiting;
    }
  });

  it.each(['completed', 'timed out'] as const)(
    'does not kill while a parent turn runs and gives a SendMessage wake a fresh idle deadline after %s',
    async (previous) => {
      vi.useFakeTimers();
      const first = agentTask();
      const h = setup({ tasks: [first] });
      let parentRunning = true;
      const waiting = waitForPrintBackgroundTasks(h.params, 500, () => parentRunning);
      if (previous === 'completed') {
        first.status = 'completed';
        first.notified = true;
      }
      // Active main-session turn holds off the print wait ceiling even past 500 ms.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.killExecution).not.toHaveBeenCalled();

      // Main session goes idle; for 'timed out', first now reaches its 500 ms idle ceiling.
      parentRunning = false;
      await vi.advanceTimersByTimeAsync(600);
      const previousKills = previous === 'completed' ? [] : [[first.executionId]];
      if (previous === 'completed') {
        await waiting;
        expect(h.killExecution.mock.calls).toEqual([]);
        expect(h.notifications()).toEqual([]);
        return;
      }
      expect(h.killExecution.mock.calls).toEqual(previousKills);

      // A follow-up turn resumes the agent via SendMessage, resetting the idle clock.
      parentRunning = true;
      const resumed = agentTask({ id: first.id, executionId: 9010, taskId: 'resumed' });
      h.tasks[0] = resumed;
      await vi.advanceTimersByTimeAsync(800);
      expect(h.killExecution.mock.calls).toEqual(previousKills);

      parentRunning = false;
      // Idle starts on the next 100 ms poll; the resumed execution gets the full 500 ms idle window.
      await vi.advanceTimersByTimeAsync(599);
      expect(h.killExecution.mock.calls).toEqual(previousKills);
      await vi.advanceTimersByTimeAsync(101);
      await waiting;
      expect(h.killExecution.mock.calls).toEqual([[first.executionId], [resumed.executionId]]);
      expect(h.notifications().map((n) => n.taskId)).toEqual([first.taskId, resumed.taskId]);
    },
  );

  it('keeps standalone Monitor and background Agent alive across periodic wake turns until idle for waitCeilingMs', async () => {
    vi.useFakeTimers();
    const monitor = bashTask({
      id: 'b-standalone-mon',
      publicId: 'standalone-mon',
      executionId: 9151,
      kind: 'monitor',
      description: 'watch dev server events',
    });
    const worker = agentTask({
      id: 'a-long-worker',
      publicId: 'long-worker',
      taskId: 'long-worker',
      executionId: 9152,
      description: 'long foreground-tool subagent',
    });
    const h = setup({ tasks: [monitor, worker] });
    let turnSeq = 0;
    let parentRunning = false;
    let closed = false;
    const waiting = waitForPrintBackgroundTasks(
      { ...h.params, getTurnActivitySeq: () => turnSeq },
      1_000,
      () => parentRunning,
    ).then((result) => {
      closed = true;
      return result;
    });

    // Simulate 4 monitor event wakes every 600ms (2400ms total > 1000ms ceiling),
    // including sub-100ms turns that start and finish between two polls.
    for (let round = 0; round < 4; round++) {
      await vi.advanceTimersByTimeAsync(600);
      expect(h.killExecution).not.toHaveBeenCalled();
      expect(closed).toBe(false);
      // Sub-poll turn completes without overlapping a 100ms poll boundary.
      turnSeq += 2;
    }

    // Also simulate a long 1500ms active main-session turn: must never kill mid-turn.
    parentRunning = true;
    turnSeq += 1;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(h.killExecution).not.toHaveBeenCalled();
    expect(closed).toBe(false);
    parentRunning = false;
    turnSeq += 1;

    // Idle starts on the next 100ms poll (+100ms); still alive at +1099ms, swept at +1100ms and settled by +1200ms.
    await vi.advanceTimersByTimeAsync(1_099);
    expect(h.killExecution).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(201);
    await waiting;
    expect(h.killExecution.mock.calls).toEqual([
      [monitor.executionId],
      [worker.executionId],
    ]);
  });

  it('lets Bash deliver its stop and waits for its parent continuation and other execution deadlines', async () => {
    vi.useFakeTimers();
    const shell = bashTask();
    const sibling = agentTask();
    const h = setup({ tasks: [shell] });
    let confirmStop!: () => void;
    let parentRunning = false;
    h.killExecution.mockImplementation(async (executionId) => {
      if (executionId === shell.executionId) {
        await new Promise<void>((resolve) => { confirmStop = resolve; });
        shell.status = 'killed';
        shell.notified = true;
        parentRunning = true;
      }
    });
    let settled = false;
    const waiting = waitForPrintBackgroundTasks(h.params, 300, () => parentRunning)
      .then((drained) => { settled = true; return drained; });

    await vi.advanceTimersByTimeAsync(300);
    h.tasks.push(sibling);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.killExecution.mock.calls).toEqual([[shell.executionId], [sibling.executionId]]);
    expect(settled).toBe(false);
    confirmStop();
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    parentRunning = false;
    await vi.advanceTimersByTimeAsync(100);
    expect([...(await waiting).values()]).toEqual([null, null]);
    expect(h.notifications().map((n) => n.taskId)).toEqual([sibling.taskId]);
  });

  it.each(['reject then confirm', 'confirm after 240s'] as const)(
    'delivers the Bash lifecycle notification before finishing print (%s)', async (outcome) => {
      vi.useFakeTimers();
      const shell = bashTask({ executionId: 2_101_234_501 });
      const h = setup({ tasks: [shell] });
      h.killExecution.mockRestore();
      let confirm!: () => void;
      const confirmation = new Promise<void>((resolve) => { confirm = resolve; });
      const osStop = vi.fn(() => confirmation);
      if (outcome === 'reject then confirm') osStop.mockRejectedValueOnce(new Error('OS stop failed'));
      ExecutionLifecycleService.attachExecution(shell.executionId, {
        executionMethod: 'child_process', taskId: shell.id, taskKind: 'bash',
        sessionId: h.params.sessionId, completionBehavior: 'notify', kill: osStop,
      });
      ExecutionLifecycleService.background(shell.executionId, 'model');
      const takeNotifications = () => dequeueAllMatching((c) => c.sessionId === h.params.sessionId);
      let parentRunning = false;
      const received: string[] = [];
      let settled = false;
      const waiting = waitForPrintBackgroundTasks(h.params, 100, () => {
        const notifications = takeNotifications();
        if (notifications.length) parentRunning = true;
        received.push(...notifications.map((c) => String(c.prompt)));
        return parentRunning;
      }).then((result) => { settled = true; return result; });

      try {
        await vi.advanceTimersByTimeAsync(outcome === 'reject then confirm' ? 550 : 240_550);
        expect(osStop).toHaveBeenCalledTimes(outcome === 'reject then confirm' ? 2 : 1);
        expect(settled).toBe(false);
        confirm();
        await vi.advanceTimersByTimeAsync(100);
        expect(received).toEqual([expect.stringContaining('<status>killed</status>')]);
        expect(h.notifyStopped).not.toHaveBeenCalled();
        expect(settled).toBe(false);
        parentRunning = false;
        await vi.advanceTimersByTimeAsync(100);
        const printResult = await waiting;
        expect([...printResult.values()]).toEqual([null]);
        await drainBackgroundWorkBeforeClose({ ...h.params, printResult });
        expect(takeNotifications()).toHaveLength(0);
        expect(h.notifyStopped).not.toHaveBeenCalled();
      } finally {
        confirm();
        h.abort.abort();
        await vi.advanceTimersByTimeAsync(100);
        await waiting;
        await ExecutionLifecycleService.kill(shell.executionId);
        takeNotifications();
      }
    },
  );

  it.each(['reject twice', 'retry stalls', 'never confirm'] as const)(
    'reports an unconfirmed stop and bounds the final cleanup attempt (%s)', async (outcome) => {
      vi.useFakeTimers();
      const shell = bashTask();
      const h = setup({ tasks: [shell] });
      h.killExecution.mockImplementation(() => new Promise<void>(() => {}));
      if (outcome === 'reject twice') h.killExecution.mockRejectedValue(new Error('access denied'));
      if (outcome === 'retry stalls') h.killExecution.mockRejectedValueOnce(new Error('retryable'));
      const waiting = waitForPrintBackgroundTasks(h.params, 100, () => false);
      const elapsed = { 'reject twice': 200, 'retry stalls': 5_100, 'never confirm': 245_100 };
      await vi.advanceTimersByTimeAsync(elapsed[outcome]);
      const printResult = await waiting;
      expect([...printResult.values()]).toEqual([
        expect.stringContaining(outcome === 'reject twice' ? 'access denied' : 'not confirmed'),
      ]);
      expect(h.killExecution).toHaveBeenCalledTimes(outcome === 'never confirm' ? 1 : 2);
      const retiring = drainBackgroundWorkBeforeClose({ ...h.params, printResult });
      await vi.advanceTimersByTimeAsync(DEFAULT_BACKGROUND_WIND_DOWN_POLICY.boundMs);
      await retiring;
      expect(h.killExecution).toHaveBeenCalledTimes(outcome === 'never confirm' ? 2 : 3);
      expect(h.notifyStopped).not.toHaveBeenCalled();
    },
  );

  it('keeps retire alive until its final Bash stop is confirmed', async () => {
    vi.useFakeTimers();
    const shell = bashTask();
    const h = setup({ tasks: [shell] });
    let confirm!: () => void;
    h.killExecution.mockImplementation(() => new Promise<void>((resolve) => { confirm = resolve; }));
    const printResult = new Map([[`${shell.id}:${shell.executionId}`, 'stop failed']]);
    let closed = false;
    const retiring = drainBackgroundWorkBeforeClose({
      ...h.params, printResult,
    }).then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(6_500);
    expect(closed).toBe(false);
    confirm();
    await vi.advanceTimersByTimeAsync(100);
    await retiring;
    expect(h.killExecution).toHaveBeenCalledExactlyOnceWith(shell.executionId);
    expect(h.notifyStopped).not.toHaveBeenCalled();
  });

  it('waits for the real Bash result when output is flushing at the print deadline', async () => {
    vi.useFakeTimers();
    const shell = bashTask();
    const h = setup({ tasks: [shell] });
    vi.spyOn(ShellExecutionService, 'isFinishingOutput').mockReturnValue(true);
    let closed = false;
    const waiting = waitForPrintBackgroundTasks(h.params, 100, () => false)
      .then((result) => { closed = true; return result; });
    await vi.advanceTimersByTimeAsync(4_500);
    expect(closed).toBe(false);
    shell.status = 'completed';
    shell.notified = true;
    await vi.advanceTimersByTimeAsync(100);
    expect([...(await waiting).values()]).toEqual([null]);
    expect(h.killExecution).not.toHaveBeenCalled();
  });

  it('does not sweep sibling tasks while a completed Bash is still flushing output for its notification', async () => {
    vi.useFakeTimers();
    const shell = bashTask({ id: 'b-flushing', executionId: 9161 });
    const monitor = bashTask({
      id: 'b-sibling-mon',
      executionId: 9162,
      kind: 'monitor',
      description: 'watch events',
    });
    const h = setup({ tasks: [shell, monitor] });
    const finishingSpy = vi
      .spyOn(ShellExecutionService, 'isFinishingOutput')
      .mockImplementation((id) => id === shell.executionId);
    let parentRunning = false;
    const waiting = waitForPrintBackgroundTasks(
      h.params,
      200,
      () => parentRunning,
    );

    // Past 200ms idle ceiling, shell is flushing output -> sibling monitor is held.
    await vi.advanceTimersByTimeAsync(500);
    expect(h.killExecution).not.toHaveBeenCalled();

    // Flush completes and wakes a main-session turn, which finishes the monitor cleanly.
    finishingSpy.mockReturnValue(false);
    shell.status = 'completed';
    shell.notified = true;
    parentRunning = true;
    await vi.advanceTimersByTimeAsync(200);
    monitor.status = 'completed';
    monitor.notified = true;
    parentRunning = false;
    await vi.advanceTimersByTimeAsync(100);
    expect([...(await waiting).values()]).toEqual([null, null]);
    expect(h.killExecution).not.toHaveBeenCalled();
  });

  it('honors main-session Bash deadlineAt past waitCeilingMs and holds sibling Monitor alive', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const shell = bashTask({
      id: 'b-long',
      publicId: 'long-e2e',
      executionId: 9101,
      deadlineAt: start + 7_200_000,
    });
    const monitor = bashTask({
      id: 'b-mon',
      publicId: 'mon-e2e',
      executionId: 9102,
      kind: 'monitor',
      description: 'watch e2e log',
    });
    expect(isPrintBackgroundTask(monitor)).toBe(true);
    expect(hasMainShellWithinDeadline([shell, monitor], start + 600_000)).toBe(
      true,
    );

    const h = setup({ tasks: [shell, monitor] });
    let closed = false;
    const waiting = waitForPrintBackgroundTasks(h.params, 600_000, () => false)
      .then((result) => {
        closed = true;
        return result;
      });

    // Advance past 10-minute default print wait ceiling (e.g. 15 minutes): neither Bash nor Monitor is killed.
    await vi.advanceTimersByTimeAsync(900_000);
    expect(closed).toBe(false);
    expect(h.killExecution).not.toHaveBeenCalled();

    // Natural completion of both tasks closes waitForPrintBackgroundTasks cleanly.
    shell.status = 'completed';
    shell.notified = true;
    monitor.status = 'completed';
    monitor.notified = true;
    await vi.advanceTimersByTimeAsync(100);
    expect([...(await waiting).values()]).toEqual([null, null]);
    expect(h.killExecution).not.toHaveBeenCalled();
    expect(h.notifyStopped).not.toHaveBeenCalled();
  });

  it('bypasses 2h deadlineAt and immediately stops background tasks when 403 suppresses wakeups', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const shell = bashTask({
      id: 'b-403-shell',
      publicId: 'shell-403',
      executionId: 9191,
      deadlineAt: start + 7_200_000,
      completionBehavior: 'silent',
    });
    const monitor = bashTask({
      id: 'b-403-mon',
      publicId: 'mon-403',
      executionId: 9192,
      kind: 'monitor',
      description: 'watch 403',
    });
    const h = setup({ tasks: [shell, monitor] });
    const waiting = waitForPrintBackgroundTasks(
      { ...h.params, isWakeupSuppressed: () => true },
      600_000,
      () => false,
    );

    await vi.advanceTimersByTimeAsync(200);
    await waiting;
    expect(h.killExecution.mock.calls).toEqual([
      [shell.executionId],
      [monitor.executionId],
    ]);

    const shellRetire = bashTask({
      id: 'b-403-retire',
      publicId: 'retire-403',
      executionId: 9193,
      deadlineAt: start + 7_200_000,
    });
    const h2 = setup({
      tasks: [shellRetire],
      policy: { waitCeilingMs: 600_000 },
    });
    const draining = drainBackgroundWorkBeforeClose({
      ...h2.params,
      isWakeupSuppressed: () => true,
    });
    await vi.advanceTimersByTimeAsync(200);
    await expect(draining).resolves.toBeUndefined();
    expect(h2.killExecution).toHaveBeenCalledWith(shellRetire.executionId);
  });

  it('includes background time limit summary and <note> when print wait ceiling stops a Bash task', async () => {
    vi.useFakeTimers();
    const shell = bashTask({ executionId: 2_101_234_599, publicId: 'print-cap' });
    const h = setup({ tasks: [shell] });
    h.killExecution.mockRestore();
    ExecutionLifecycleService.attachExecution(shell.executionId, {
      executionMethod: 'child_process',
      taskId: shell.publicId,
      taskKind: 'bash',
      label: 'run long playwright suite',
      sessionId: h.params.sessionId,
      completionBehavior: 'notify',
      kill: async () => {},
    });
    ExecutionLifecycleService.background(shell.executionId, 'model');
    const received: string[] = [];
    const waiting = waitForPrintBackgroundTasks(h.params, 200, () => {
      const items = dequeueAllMatching((c) => c.sessionId === h.params.sessionId);
      received.push(...items.map((c) => String(c.prompt)));
      return false;
    });

    await vi.advanceTimersByTimeAsync(300);
    await waiting;
    expect(received).toHaveLength(1);
    expect(received[0]).toContain('<status>killed</status>');
    expect(received[0]).toContain(
      'Background command "run long playwright suite" was stopped after reaching its background time limit',
    );
    expect(received[0]).toContain(
      '<note>If the work in progress still needs it, start it again with `run_in_background` and a longer `timeout`. If it already had the longest `timeout` allowed, do not restart it. Either way, report that it was stopped.</note>',
    );
  });

  it.each(['with task IDs', 'with legacy PID IDs'] as const)(
    'waits for a new Bash when the OS reuses a PID (%s)', async (ids) => {
      vi.useFakeTimers();
      const registry = new TaskRegistry();
      const h = setup();
      h.killExecution.mockRestore();
      const params = { ...h.params, taskRegistry: registry };
      const disconnect = bridgeExecutionLifecycleToRegistry(registry, { sessionId: params.sessionId });
      const pid = 2_101_234_502;
      const start = (name: string, kill: () => Promise<void>) => {
        ExecutionLifecycleService.attachExecution(pid, {
          executionMethod: 'child_process', taskKind: 'bash', sessionId: params.sessionId,
          taskId: ids === 'with task IDs' ? name : undefined, initialOutput: name + ' output', kill,
        });
        ExecutionLifecycleService.background(pid, 'model');
      };
      let finishOldStop!: () => void;
      const oldStop = new Promise<void>((resolve) => { finishOldStop = resolve; });
      let parentRunning = false;
      try {
        start('old', () => oldStop);
        const [old] = registry.all();
        const waiting = waitForPrintBackgroundTasks(params, 300, () => parentRunning);
        await vi.advanceTimersByTimeAsync(300);
        // The leader exited while its OS stop callback was still in flight, waking a turn that starts 'new'.
        parentRunning = true;
        ExecutionLifecycleService.completeExecution(pid, { exitCode: 0 });
        const stopNew = vi.fn(async () => {});
        start('new', stopNew);
        const current = registry.getByExecutionId(pid)!;
        expect(current.id).not.toBe(old.id);
        expect(registry.getByPublicId(current.publicId!)).toBe(current);
        expect(current.status).toBe('running');
        await vi.advanceTimersByTimeAsync(100);
        parentRunning = false;
        await vi.advanceTimersByTimeAsync(399);
        expect(stopNew).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(101);
        expect(stopNew).toHaveBeenCalledOnce();
        finishOldStop();
        await vi.advanceTimersByTimeAsync(100);
        await waiting;
        expect(registry.get(current.id)).toMatchObject({ status: 'killed' });
        expect(registry.get(old.id)).toMatchObject({ status: 'completed', output: 'old output' });
      } finally {
        finishOldStop();
        h.abort.abort();
        await ExecutionLifecycleService.kill(pid);
        dequeueAllMatching((c) => c.sessionId === params.sessionId);
        disconnect();
      }
    },
  );

  it.each([0, 137])('settles a stopped process as killed even when descendant cleanup is unconfirmed after leader exit %i', async (exitCode) => {
    vi.useFakeTimers();
    const h = setup();
    h.killExecution.mockRestore();
    const registry = new TaskRegistry();
    const params = { ...h.params, taskRegistry: registry };
    const disconnect = bridgeExecutionLifecycleToRegistry(registry, { sessionId: params.sessionId });
    const pid = 2_101_234_503;
    const terminationError = 'could not stop descendants';
    let attempts = 0;
    ExecutionLifecycleService.attachExecution(pid, {
      executionMethod: 'child_process', sessionId: params.sessionId, taskId: 'tree', taskKind: 'bash',
      kill: async () => {
        if (++attempts === 2) {
          ExecutionLifecycleService.completeWithResult(pid, {
            pid, executionMethod: 'child_process', exitCode, signal: 9, error: new Error(terminationError),
            aborted: true, terminationError, outputLimitExceeded: true, output: '',
          });
        }
        throw new Error(terminationError);
      },
    });
    try {
      ExecutionLifecycleService.background(pid, 'model');
      const waiting = waitForPrintBackgroundTasks(params, 100, () => false);
      await vi.advanceTimersByTimeAsync(200);
      const result = await waiting;
      expect([...result.values()]).toEqual([expect.stringContaining(terminationError)]);
      expect(registry.get('b-tree')).toMatchObject({ status: 'killed' });
      expect((registry.get('b-tree') as { terminationError?: string } | undefined)?.terminationError).toBeUndefined();
      const frames = dequeueAllMatching((c) => c.sessionId === params.sessionId);
      expect(frames.map((c) => c.prompt)).toEqual([expect.stringContaining('<status>killed</status>')]);
      expect(frames[0].prompt).not.toContain('<status>failed</status>');
      expect(h.notifyStopped).not.toHaveBeenCalled();
    } finally {
      disconnect();
    }
  });
  it('没有排队续跑、没有在跑任务、没有待发终态通知时立刻返回，不再轮询', async () => {
    const harness = setup({
      tasks: [bashTask({ status: 'completed', notified: true })],
    });

    await drainBackgroundWorkBeforeClose(harness.params);

    expect(harness.drainContinuations).toHaveBeenCalledTimes(1);
    expect(harness.notifications()).toHaveLength(0);
    expect(harness.registryKill).not.toHaveBeenCalled();
  });

  it('会话信号已中止时一轮都不进，连排干续跑都不做', async () => {
    const harness = setup({ tasks: [bashTask()] });
    harness.abort.abort();

    await drainBackgroundWorkBeforeClose(harness.params);

    expect(harness.drainContinuations).not.toHaveBeenCalled();
    expect(harness.notifications()).toHaveLength(0);
  });

  it('排队续跑没排完时不启动收尾，超过 5s 宽限也不上报 stopped', async () => {
    vi.useFakeTimers();
    const harness = setup({ tasks: [videoGenTask()] });
    harness.hasQueuedContinuation.mockReturnValue(true);
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(harness.notifications()).toHaveLength(0);

    harness.hasQueuedContinuation.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(5_200);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.notifications()).toHaveLength(1);
  });

  it('在跑的进程内队友挡住收尾，转成 idle 后立刻返回', async () => {
    vi.useFakeTimers();
    const teammate = teammateTask();
    const harness = setup({ tasks: [teammate] });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(harness.notifications()).toHaveLength(0);
    expect(harness.killExecution).not.toHaveBeenCalled();

    teammate.isIdle = true;
    await vi.advanceTimersByTimeAsync(100);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.notifications()).toHaveLength(0);
  });

  it('通知支撑型任务在跑时不启动收尾，等它自己把结果送出来', async () => {
    vi.useFakeTimers();
    const shell = bashTask();
    const harness = setup({ tasks: [shell] });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(harness.notifications()).toHaveLength(0);
    expect(harness.killExecution).not.toHaveBeenCalled();

    shell.status = 'completed';
    shell.notified = true;
    await vi.advanceTimersByTimeAsync(100);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.notifications()).toHaveLength(0);
  });

  it('非通知支撑型任务给满 5s 宽限，到点只上报 stopped、不按 executionId 杀', async () => {
    vi.useFakeTimers();
    const harness = setup({ tasks: [videoGenTask({ executionId: 9100 })] });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(4_900);
    expect(harness.notifications()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(200);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.killExecution).not.toHaveBeenCalled();
    expect(harness.registryKill).not.toHaveBeenCalled();
    expect(harness.notifications()).toEqual([
      { taskId: 'v-1', summary: 'background video' },
    ]);
  });

  it('终态通知优先让路 240s，到点标 expired、warn 一行后不再阻塞退出', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [bashTask({ status: 'completed', notified: false })],
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);
    let settled = false;
    void draining.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(239_900);
    expect(settled).toBe(false);
    expect(harness.notifications()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(200);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.warnings()).toEqual([
      expect.stringContaining('was not queued within 240000ms'),
    ]);
    expect(harness.warn.mock.calls[0]![1]).toEqual({ sessionId: 's-1' });
    expect(harness.notifications()).toHaveLength(0);
  });
});

describe('backgroundWindDown: 等待上限与硬界', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('core 缺省策略：600s 等待、10s 硬界', () => {
    expect(DEFAULT_BACKGROUND_WIND_DOWN_POLICY).toEqual({
      waitCeilingMs: 600_000,
      boundMs: 10_000,
    });
  });

  it('等待上限取 waitCeilingMs 与 boundMs 的较小值，触发时不给 5s 宽限', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [bashTask()],
      policy: { waitCeilingMs: 1_000, boundMs: 60_000 },
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(1_100);
    await expect(draining).resolves.toBeUndefined();

    expect(harness.killExecution).toHaveBeenCalledWith(9001);
    expect(harness.warnings()).toEqual([
      expect.stringContaining('still running after 1s'),
    ]);
  });

  it('没有 boundMs 时只受 waitCeilingMs 约束', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [bashTask()],
      policy: { waitCeilingMs: 1_000 },
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(1_100);
    await expect(draining).resolves.toBeUndefined();

    expect(harness.killExecution).toHaveBeenCalledWith(9001);
  });

  it('显式配置的 print 等待超过 10s 后仍等待后台 Agent，直到配置上限', async () => {
    vi.useFakeTimers();
    const envName = `${BRAND_FIXED_ENV_PREFIX.replace(/_$/, '')}CLI_PRINT_BG_WAIT_CEILING_MS`;
    const harness = setup({
      tasks: [agentTask()],
      policy: readPrintBackgroundWindDownPolicy({ [envName]: '30000' }),
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);
    let settled = false;
    void draining.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(10_100);
    expect(settled).toBe(false);
    expect(harness.notifications()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(20_000);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.notifications()).toHaveLength(1);
    expect(harness.warnings()).toEqual([
      expect.stringContaining('still running after 30s'),
    ]);
  });

  it('显式配置为 0 时超过默认 600s 仍等待，后台 Agent 完成后正常退出', async () => {
    vi.useFakeTimers();
    const envName = `${BRAND_FIXED_ENV_PREFIX.replace(/_$/, '')}CLI_PRINT_BG_WAIT_CEILING_MS`;
    const harness = setup({
      tasks: [agentTask()],
      policy: readPrintBackgroundWindDownPolicy({ [envName]: '0' }),
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);
    let settled = false;
    void draining.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(600_100);
    expect(settled).toBe(false);
    expect(harness.notifications()).toHaveLength(0);

    harness.tasks[0]!.status = 'completed';
    harness.tasks[0]!.notified = true;
    await vi.advanceTimersByTimeAsync(100);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.notifications()).toHaveLength(0);
    expect(harness.warnings()).toHaveLength(0);
  });

  it('上限触发时 warn 带 sessionId，不写进程级 stderr', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [workflowTask()],
      policy: { waitCeilingMs: 1_000 },
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(1_100);
    await expect(draining).resolves.toBeUndefined();

    expect(harness.stderrWrite).not.toHaveBeenCalled();
    expect(harness.warn.mock.calls[0]![1]).toEqual({ sessionId: 's-1' });
    expect(harness.warnings()).toEqual([
      expect.stringContaining('still running after 1s'),
    ]);
    expect(harness.registryKill).toHaveBeenCalledWith(
      'wf-1',
      'headless_wait_ceiling',
    );
  });

  it('waitCeilingMs 为 0（无限等）时等待上限不生效，只剩硬界能收尾', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [bashTask()],
      policy: { waitCeilingMs: 0, boundMs: 3_000 },
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(2_900);
    expect(harness.notifications()).toHaveLength(0);
    expect(harness.killExecution).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.killExecution).toHaveBeenCalledWith(9001);
    expect(harness.warnings()).toEqual([
      expect.stringContaining('Giving up on background work after 3000ms'),
    ]);
  });

  it('硬界在「没有运行中任务、只剩待发终态通知」时也触发，不必等满 240s', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [bashTask({ status: 'completed', notified: false })],
      policy: { waitCeilingMs: 600_000, boundMs: 10_000 },
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);
    let settled = false;
    void draining.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(9_900);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    await expect(draining).resolves.toBeUndefined();
    expect(harness.warnings()).toEqual([
      expect.stringContaining('Giving up on background work after 10000ms'),
    ]);
    expect(harness.notifications()).toHaveLength(0);
    expect(harness.killExecution).not.toHaveBeenCalled();
  });

  it('硬界触发时 workflow 无条件带 headless_wait_ceiling 理由，不看等待上限是否也到了', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [workflowTask()],
      policy: { waitCeilingMs: 600_000, boundMs: 10_000 },
    });
    // 第一轮排到一条续跑，等待计时被清零重来；于是硬界到点时按重置后的起点算，
    // 等待上限还差 100ms 才到，收到的理由仍然必须是 headless_wait_ceiling。
    harness.hasQueuedContinuation.mockReturnValueOnce(true);
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(10_100);
    await expect(draining).resolves.toBeUndefined();

    expect(harness.registryKill).toHaveBeenCalledWith(
      'wf-1',
      'headless_wait_ceiling',
    );
    expect(harness.warnings()).toEqual([
      expect.stringContaining('Giving up on background work after 10000ms'),
    ]);
  });
});

describe('backgroundWindDown: 收尾动作', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('每个在跑的任务各发一帧 stopped，shell 与子 Agent 按 executionId 逐个杀且不碰 terminateAll', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [
        bashTask({ id: 'b-1', executionId: 9001, publicId: 'pub-b1' }),
        bashTask({
          id: 'b-2',
          executionId: 9002,
          description: 'second shell',
        }),
        agentTask({ id: 'a-1', executionId: 9003, taskId: 'agent-task-1' }),
      ],
      policy: { waitCeilingMs: 1 },
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(200);
    await expect(draining).resolves.toBeUndefined();

    expect(harness.killExecution.mock.calls).toEqual([[9001], [9002], [9003]]);
    expect(harness.terminateAll).not.toHaveBeenCalled();
    expect(harness.registryKill).not.toHaveBeenCalled();
    expect(harness.notifications().map((n) => n.taskId)).toEqual([
      'pub-b1',
      'b-2',
      'agent-task-1',
    ]);
  });

  it('收尾路径在上报完 stopped 后再排一次续跑', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [bashTask()],
      policy: { waitCeilingMs: 1 },
    });
    const draining = drainBackgroundWorkBeforeClose(harness.params);

    await vi.advanceTimersByTimeAsync(200);
    await expect(draining).resolves.toBeUndefined();

    expect(harness.order.slice(-2)).toEqual(['notify', 'drain']);
  });

  it('收尾路径在异步 OS 进程树清理完成后才上报 stopped 并退出', async () => {
    vi.useFakeTimers();
    const harness = setup({
      tasks: [bashTask({ id: 'b-async', executionId: 9099 })],
      policy: { waitCeilingMs: 1 },
    });
    let confirmOsKill!: () => void;
    harness.killExecution.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          confirmOsKill = resolve;
        }),
    );

    let finished = false;
    const draining = drainBackgroundWorkBeforeClose(harness.params).then(() => {
      finished = true;
    });

    await vi.advanceTimersByTimeAsync(200);
    expect(harness.killExecution).toHaveBeenCalledExactlyOnceWith(9099);
    expect(finished).toBe(false);
    expect(harness.notifications()).toHaveLength(0);

    confirmOsKill();
    await Promise.resolve();
    await expect(draining).resolves.toBeUndefined();
    expect(finished).toBe(true);
    expect(harness.order.slice(-2)).toEqual(['notify', 'drain']);
  });
});

describe('backgroundWindDown: 排干续跑失败', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // close() 没有 worker 那个 finally（headlessSession.ts:7017），排干一抛就会让会话
  // 在半路中断，留下正好是本模块要防的孤儿执行。所以这里必须既不上抛、也照样收尾。
  it('续跑排干抛错时不上抛，仍然收掉在跑的任务并发出 stopped 帧', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(runLogger, 'error').mockImplementation(() => {});
    const harness = setup({ tasks: [videoGenTask({ executionId: 9100 })] });
    harness.drainContinuations.mockRejectedValue(
      new Error('lost the wire frame for queued command'),
    );

    const draining = drainBackgroundWorkBeforeClose(harness.params);
    await vi.advanceTimersByTimeAsync(5_100);

    await expect(draining).resolves.toBeUndefined();
    expect(harness.notifications()).toHaveLength(1);
    expect(harness.notifications()[0]).toMatchObject({ taskId: 'v-1' });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('draining queued continuations failed'),
      { sessionId: 's-1', error: expect.any(Error) },
    );
  });

  it('排干失败后不再重试：失败那条已出队，每轮 100ms 重抛同一个错没有意义', async () => {
    vi.useFakeTimers();
    vi.spyOn(runLogger, 'error').mockImplementation(() => {});
    const harness = setup({ tasks: [videoGenTask()] });
    harness.drainContinuations.mockRejectedValue(new Error('boom'));

    const draining = drainBackgroundWorkBeforeClose(harness.params);
    // 5s 宽限期里循环跑约 50 轮，重试的话调用次数会是几十次。
    await vi.advanceTimersByTimeAsync(5_100);
    await expect(draining).resolves.toBeUndefined();

    expect(harness.drainContinuations).toHaveBeenCalledTimes(1);
  });
});

describe('backgroundWindDown: 后台子 Agent 持有后台 Bash 收尾对齐', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('在子 Agent 挂起等待自有后台 Bash 期间保持 -p 会话存活，直到子 Agent 被唤醒并完成终态轮', async () => {
    vi.useFakeTimers();
    const registry = new TaskRegistry();
    const sessionId = 's-subagent-bash';
    const subagent = agentTask({
      id: 'a-worker',
      publicId: 'worker-task-1',
      taskId: 'worker-task-1',
      agentId: 'worker',
      sessionId,
      status: 'completed',
      notified: true,
      waitingForBackgroundShell: true,
      executionId: 9201,
    });
    const childShell = bashTask({
      id: 'b-child',
      publicId: 'child-1',
      sessionId,
      ownerAgentId: 'worker',
      status: 'running',
      executionId: 9202,
    });
    registry.register(subagent);
    registry.register(childShell);

    const h = setup();
    const params = { ...h.params, sessionId, taskRegistry: registry };
    let settled = false;
    const waiting = waitForPrintBackgroundTasks(params, 5_000, () => false).then(
      (res) => {
        settled = true;
        return res;
      },
    );

    // Subagent Turn 1 is already completed & notified, main queue is empty, but child Bash is running: must NOT exit!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    expect(h.killExecution).not.toHaveBeenCalled();

    // Child Bash finishes and wakes subagent with a fresh executionId (9203).
    registry.update(childShell.id, { status: 'completed', notified: true });
    registry.register({
      ...subagent,
      status: 'running',
      notified: false,
      waitingForBackgroundShell: false,
      executionId: 9203,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(false);

    // Resumed subagent turn completes and notifies main session.
    registry.update(subagent.id, { status: 'completed', notified: true }, 9203);
    await vi.advanceTimersByTimeAsync(150);
    expect(settled).toBe(true);
    expect([...(await waiting).values()]).toEqual([null]);
    expect(h.killExecution).not.toHaveBeenCalled();
    expect(h.notifyStopped).not.toHaveBeenCalled();
  });

  it('子 Agent 持有的后台 Bash 带长 deadlineAt 时，超过默认 10 分钟等待上限也不提前强杀', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const registry = new TaskRegistry();
    const sessionId = 's-subagent-deadline';
    const subagent = agentTask({
      id: 'a-worker',
      publicId: 'worker-task-2',
      taskId: 'worker-task-2',
      agentId: 'worker',
      sessionId,
      status: 'completed',
      notified: true,
      waitingForBackgroundShell: true,
      executionId: 9301,
    });
    const childShell = bashTask({
      id: 'b-child-long',
      publicId: 'child-long',
      sessionId,
      ownerAgentId: 'worker',
      status: 'running',
      executionId: 9302,
      timeoutMs: 7_200_000,
      deadlineAt: start + 7_200_000,
    });
    registry.register(subagent);
    registry.register(childShell);

    expect(
      hasMainShellWithinDeadline(registry.all(), start + 900_000),
    ).toBe(true);

    const h = setup();
    const params = { ...h.params, sessionId, taskRegistry: registry };
    let settled = false;
    const waiting = waitForPrintBackgroundTasks(
      params,
      600_000,
      () => false,
    ).then((res) => {
      settled = true;
      return res;
    });

    // 15 minutes > 10m default ceiling, still within 2h deadlineAt -> keep waiting!
    await vi.advanceTimersByTimeAsync(900_000);
    expect(settled).toBe(false);
    expect(h.killExecution).not.toHaveBeenCalled();

    registry.update(childShell.id, { status: 'completed', notified: true });
    await vi.advanceTimersByTimeAsync(150);
    expect(settled).toBe(true);
    expect([...(await waiting).values()]).toEqual([null]);
  });

  it('挂起的子 Agent 到达 print 等待上限且无延长 deadlineAt 时，联动停止其后台子 Bash 并上报 notifyStopped', async () => {
    vi.useFakeTimers();
    const registry = new TaskRegistry();
    const sessionId = 's-subagent-cap';
    const childPid = 2_103_000_001;
    const killChild = vi.fn(async () => {});
    const subagent = agentTask({
      id: 'a-worker',
      publicId: 'worker-task-3',
      taskId: 'worker-task-3',
      agentId: 'worker',
      description: 'stuck subagent worker',
      sessionId,
      status: 'completed',
      notified: true,
      waitingForBackgroundShell: true,
      executionId: 9401,
    });
    const childShell = bashTask({
      id: 'b-child-stuck',
      publicId: 'child-stuck',
      sessionId,
      ownerAgentId: 'worker',
      status: 'running',
      executionId: childPid,
    });
    registry.register(subagent);
    registry.register(childShell);

    ExecutionLifecycleService.attachExecution(childPid, {
      executionMethod: 'child_process',
      taskId: childShell.publicId,
      taskKind: 'bash',
      label: 'stuck child',
      sessionId,
      ownerAgentId: 'worker',
      completionBehavior: 'notify',
      kill: killChild,
    });
    ExecutionLifecycleService.background(childPid, 'model');

    const h = setup();
    h.killExecution.mockRestore();
    const params = { ...h.params, sessionId, taskRegistry: registry };
    const waiting = waitForPrintBackgroundTasks(params, 200, () => false);

    await vi.advanceTimersByTimeAsync(350);
    await waiting;

    expect(killChild).toHaveBeenCalledOnce();
    expect(registry.get(subagent.id)).toMatchObject({
      status: 'killed',
      notified: true,
      waitingForBackgroundShell: false,
    });
    expect(h.notifications()).toEqual([
      { taskId: 'worker-task-3', summary: 'stuck subagent worker' },
    ]);
  });
});
