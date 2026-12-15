/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalManager } from './GoalManager.js';
import { GoalStorage } from './GoalStorage.js';
import { GoalStatus } from './types.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import type { UnifiedTask, BashUnifiedTask } from '../tasks/unified-task.js';
import type { HookInput } from '../hooks/types.js';
import { getGoalWaitingTasks } from './goalCheckin.js';
import { runLogger } from '../utils/runLogger.js';
import { extractXmlTagContent } from '../services/taskNotification.js';

const minute = 60_000;
const input = {} as HookInput;

function shell(overrides: Partial<BashUnifiedTask> = {}): BashUnifiedTask {
  return {
    id: 'b-test',
    type: 'local_bash',
    sessionId: 'session',
    status: 'running',
    description: 'test task',
    startTime: Date.now(),
    notified: false,
    executionId: 1,
    completionBehavior: 'notify',
    command: 'test',
    isBackgrounded: true,
    output: '',
    ...overrides,
  };
}

describe('Goal 后台等待与有限检查', () => {
  let directory: string;
  let storage: GoalStorage;
  let manager: GoalManager;
  let registry: TaskRegistry;
  let delivered: Array<{ sessionId: string; text: string }>;
  let busy: boolean;
  let pendingInput: boolean;
  let pendingNotification: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    directory = mkdtempSync(join(tmpdir(), 'goal-checkin-'));
    storage = new GoalStorage(directory, 'session');
    manager = new GoalManager(storage, 'session');
    registry = new TaskRegistry();
    delivered = [];
    busy = pendingInput = pendingNotification = false;
    manager.setGoal({ objective: 'Finish the task', maxTurns: 100 });
    manager.bindCheckinRuntime({
      getTasks: () => registry.all(),
      isBusy: () => busy,
      hasPendingInput: () => pendingInput,
      hasPendingNotification: () => pendingNotification,
      enqueue: (sessionId, text) => {
        delivered.push({ sessionId, text });
      },
    });
    registry.register(shell());
  });

  afterEach(() => {
    manager.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  const stop = () => manager.goalLoopStopHook(input, undefined, registry.all());

  it('等待不增加轮次；同一 Goal 反复 refresh 不重置计时', async () => {
    expect(await stop()).toMatchObject({
      decision: 'allow',
      outcome: { reason: 'background_wait', turnsUsed: 0 },
    });
    await vi.advanceTimersByTimeAsync(20 * minute);
    manager.refresh();
    expect(await stop()).not.toHaveProperty('modelInjection');
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(delivered).toHaveLength(1);
    expect(extractXmlTagContent(delivered[0].text, 'summary')).toBe(
      'Goal check-in: background work still running',
    );
    expect(extractXmlTagContent(delivered[0].text, 'untrusted_objective')).toBe(
      'Finish the task',
    );
    expect(delivered[0].text).toContain('deferred for 30 min');
    expect(storage.load({ fresh: true })?.turnsUsed).toBe(0);
  });

  it('30/60/120 分钟退避且空闲最多三次，用户输入只恢复空闲额度', async () => {
    const log = vi.spyOn(runLogger, 'log');
    await stop();
    for (const interval of [30, 60, 120]) {
      const before = delivered.length;
      await vi.advanceTimersByTimeAsync(interval * minute - 1);
      expect(delivered).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(delivered).toHaveLength(before + 1);
      await stop();
    }
    expect(delivered[2].text).toContain('final automatic idle check-in');
    expect(extractXmlTagContent(delivered[2].text, 'summary')).toContain(
      'idle check-ins paused until your next message',
    );
    expect(log).toHaveBeenLastCalledWith(
      '[GoalCheckin]',
      expect.objectContaining({ trigger: 'idle', idle_cap_reached: true }),
    );
    await vi.advanceTimersByTimeAsync(240 * minute);
    expect(delivered).toHaveLength(3);
    manager.noteHumanInput();
    await vi.advanceTimersByTimeAsync(minute);
    expect(delivered).toHaveLength(4);
    expect(manager.getGoal()?.turnsUsed).toBe(0);
  });

  it('回合结束检查返回 deny 和文本，不消耗最后一轮，和空闲共用退避', async () => {
    manager.setGoal({ maxTurns: 1 });
    busy = true;
    await stop();
    await vi.advanceTimersByTimeAsync(30 * minute);
    expect(await stop()).toMatchObject({
      decision: 'deny',
      modelInjection: expect.stringContaining('deferred for 30 min'),
      outcome: {
        reason: 'background_checkin',
        continuationKind: 'none',
        turnsUsed: 0,
      },
    });
    busy = false;
    await vi.advanceTimersByTimeAsync(60 * minute - 1);
    expect(delivered).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toHaveLength(1);
    expect(manager.getGoal()?.status).toBe(GoalStatus.Active);
  });

  it.each(['busy', 'input', 'completion'] as const)(
    '%s 已有工作先处理，每分钟重查不投递',
    async (pending) => {
      await stop();
      busy = pending === 'busy';
      pendingInput = pending === 'input';
      pendingNotification = pending === 'completion';
      if (pendingNotification)
        registry.update('b-test', { status: 'completed' });
      await vi.advanceTimersByTimeAsync(32 * minute);
      expect(delivered).toHaveLength(0);
      busy = pendingInput = pendingNotification = false;
      await vi.advanceTimersByTimeAsync(minute);
      expect(delivered).toHaveLength(1);
    },
  );

  it('手动停止没有通知时仍检查，任务消失不会提前丢弃等待', async () => {
    await stop();
    registry.update('b-test', { status: 'killed', notified: true });
    await vi.advanceTimersByTimeAsync(30 * minute);
    expect(delivered[0].text).toContain('ended or stopped without reporting');
    expect(extractXmlTagContent(delivered[0].text, 'summary')).toBe(
      'Goal check-in: background work no longer running',
    );
    expect(await stop()).toMatchObject({
      decision: 'deny',
      outcome: { reason: 'active_continue', turnsUsed: 1 },
    });
    await vi.advanceTimersByTimeAsync(120 * minute);
    expect(delivered).toHaveLength(1);
  });

  it('无任务的 Stop 清理等待批次，保留三次空闲上限', async () => {
    await stop();
    for (const interval of [30, 60, 120])
      await vi.advanceTimersByTimeAsync(interval * minute);
    registry.update('b-test', { status: 'completed' });
    await stop();
    registry.register(shell({ id: 'b-next', executionId: 2 }));
    await stop();
    await vi.advanceTimersByTimeAsync(30 * minute);
    expect(delivered).toHaveLength(3);
    manager.noteHumanInput();
    await vi.advanceTimersByTimeAsync(minute);
    expect(delivered).toHaveLength(4);
  });

  it('新批任务在旧等待之后启动，重新起算三十分钟', async () => {
    busy = true;
    await stop();
    await vi.advanceTimersByTimeAsync(31 * minute);
    registry.update('b-test', { status: 'completed' });
    registry.register(shell({ id: 'b-next', executionId: 2 }));
    expect((await stop()).outcome?.reason).toBe('background_wait');
    busy = false;
    await vi.advanceTimersByTimeAsync(30 * minute);
    expect(delivered).toHaveLength(1);
  });

  it.each([
    GoalStatus.Paused,
    GoalStatus.Blocked,
    GoalStatus.UsageLimited,
    GoalStatus.BudgetLimited,
    GoalStatus.Complete,
  ])('%s 立即取消检查且不续跑', async (status) => {
    await stop();
    manager.setGoal({ status });
    await vi.advanceTimersByTimeAsync(180 * minute);
    expect(delivered).toHaveLength(0);
    expect((await stop()).decision).toBe('allow');
  });

  it.each(['stop', 'idle'] as const)(
    '已有轮次上限优先于 %s 检查',
    async (trigger) => {
      manager.recordTurn();
      await stop();
      manager.setGoal({ maxTurns: 1 });
      if (trigger === 'stop')
        expect((await stop()).outcome?.reason).toBe('safety_limit');
      else await vi.advanceTimersByTimeAsync(30 * minute);
      expect(delivered).toHaveLength(0);
      expect(manager.getGoal()).toMatchObject({
        status: GoalStatus.Paused,
        turnsUsed: 1,
      });
    },
  );

  it.each(['replace', 'clear', 'dispose'] as const)(
    '%s 后不遗留检查',
    async (action) => {
      await stop();
      if (action === 'replace')
        manager.setGoal({ objective: 'A different task' });
      if (action === 'clear') manager.clearGoal();
      if (action === 'dispose') manager.dispose();
      await vi.advanceTimersByTimeAsync(180 * minute);
      expect(delivered).toHaveLength(0);
    },
  );

  it('磁盘状态变化在到期时被读取；重建实例不恢复检查计时', async () => {
    await stop();
    await vi.advanceTimersByTimeAsync(20 * minute);
    manager.dispose();
    manager = new GoalManager(storage, 'session');
    await stop();
    vi.setSystemTime(Date.now() + 10 * minute);
    expect((await stop()).outcome?.reason).toBe('background_wait');
    vi.setSystemTime(Date.now() + 20 * minute);
    expect((await stop()).outcome?.reason).toBe('background_checkin');
    expect(manager.getGoal()?.turnsUsed).toBe(0);
  });

  it('外部暂停由定时检查复核，不投递', async () => {
    await stop();
    storage.save({ ...manager.getGoal()!, status: GoalStatus.Paused });
    await vi.advanceTimersByTimeAsync(30 * minute);
    expect(delivered).toHaveLength(0);
  });

  it('任务描述先折叠换行再截断，检查正文携带当前目标', async () => {
    manager.setGoal({ objective: 'Build <report> & verify' });
    registry.update('b-test', {
      description: `line one\r\n  line two\t${'x'.repeat(160)}`,
    });
    await stop();
    await vi.advanceTimersByTimeAsync(30 * minute);
    const text = delivered[0].text;
    expect(extractXmlTagContent(text, 'untrusted_objective')).toBe(
      'Build <report> & verify',
    );
    const taskLines = text.split('\n').filter((line) => line.startsWith('- '));
    expect(taskLines).toHaveLength(1);
    expect(taskLines[0]).toContain('line one line two ');
    expect(taskLines[0].length).toBeLessThanOrEqual(120);
  });
});

describe('Goal 任务筛选', () => {
  it('宽筛选保留 monitor、paused workflow 和子 Shell，不按 Agent 名称排除任务', () => {
    const task = (id: string, fields: Record<string, unknown>) =>
      ({ ...shell({ id }), ...fields }) as UnifiedTask;
    const tasks = [
      task('monitor', { kind: 'monitor', persistent: true }),
      task('child-shell', { ownerAgentId: 'child' }),
      task('workflow', {
        type: 'local_workflow',
        status: 'paused',
        notified: true,
      }),
      task('agent', { type: 'local_agent', agentType: 'explore' }),
      task('teammate', { type: 'in_process_teammate', isIdle: false }),
      task('idle', { type: 'in_process_teammate', isIdle: true }),
      task('named-agent', { type: 'local_agent', agentType: 'main-session' }),
      task('internal', { type: 'internal_agent' }),
      task('video', { type: 'local_video_gen' }),
      ...['completed', 'failed', 'killed'].map((status) =>
        task(status, { status }),
      ),
      task('other-session', { sessionId: 'other' }),
    ];
    const registry = new TaskRegistry();
    tasks.forEach((entry) => registry.register(entry));
    expect(
      getGoalWaitingTasks(registry.all(), 'session').map((entry) => entry.id),
    ).toEqual(['monitor', 'child-shell', 'workflow', 'agent', 'teammate', 'named-agent']);
  });
});
