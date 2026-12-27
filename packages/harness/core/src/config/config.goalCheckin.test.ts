/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from './config.js';
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { GoalManager } from '../goal/GoalManager.js';
import { GoalStorage } from '../goal/GoalStorage.js';
import { TaskRegistry } from '../tasks/task-registry.js';
import { getGoalHooksConfiguration } from '../goal/registerGoalHooks.js';
import {
  HookEventName,
  type HookInput,
  type RuntimeHookConfig,
} from '../hooks/types.js';
import {
  dequeueAllMatching,
  enqueue,
  getCommandQueue,
} from '../services/messageQueueManager.js';

const minute = 60_000;

describe('Config Goal 检查绑定与真实命令队列', () => {
  let directory: string;
  let config: Config;
  let restoreFactory: () => void;
  const stop = () => {
    const hook = getGoalHooksConfiguration(config)[HookEventName.Stop]![0]
      .hooks[0] as RuntimeHookConfig;
    return hook.action({} as HookInput, {
      signal: new AbortController().signal,
    });
  };
  function start(sessionId: string) {
    config.setSessionId(sessionId);
    config.taskRegistry = new TaskRegistry();
    config.taskRegistry.register({
      id: 'b-test',
      type: 'local_bash',
      sessionId,
      status: 'running',
      description: 'test task',
      startTime: Date.now(),
      notified: false,
      executionId: 1,
      completionBehavior: 'notify',
      command: 'test',
      isBackgrounded: true,
      output: '',
    });
    config.getGoalManager().setGoal({ objective: 'Finish the task' });
  }
  beforeEach(() => {
    vi.useFakeTimers();
    directory = mkdtempSync(join(tmpdir(), 'config-goal-checkin-'));
    restoreFactory = GoalManager.setFactory(
      (_storage, sessionId) =>
        new GoalManager(new GoalStorage(directory, sessionId), sessionId),
    );
    config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      sessionId: 'session',
      cwd: directory,
      targetDir: directory,
      debugMode: false,
      model: 'test-model',
      interactive: true,
    });
    config.bindGoalCheckinRuntime(() => false);
    start('session');
  });
  afterEach(async () => {
    await config.dispose();
    restoreFactory();
    dequeueAllMatching(() => true);
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  it('/clear 后懒创建的新实例沿用宿主绑定和当前任务表，只投递给新 session', async () => {
    await stop();
    await vi.advanceTimersByTimeAsync(20 * minute);
    start('new-session');
    await stop();
    await vi.advanceTimersByTimeAsync(10 * minute);
    expect(getCommandQueue()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(20 * minute);
    expect(getCommandQueue()).toEqual([
      expect.objectContaining({
        sessionId: 'new-session',
        commandMode: 'task-notification',
        isMeta: true,
        origin: { kind: 'task-notification' },
      }),
    ]);
    expect(config.getGoalManager().getGoal()?.turnsUsed).toBe(0);
  });

  it('当前会话输入先处理；其他会话和子 Agent 队列不阻止检查', async () => {
    await stop();
    enqueue({ prompt: 'user', commandMode: 'prompt', sessionId: 'session' });
    await vi.advanceTimersByTimeAsync(30 * minute);
    expect(getCommandQueue()).toHaveLength(1);
    dequeueAllMatching(() => true);
    enqueue({ prompt: 'other', commandMode: 'prompt', sessionId: 'other' });
    enqueue({
      prompt: 'child',
      commandMode: 'prompt',
      sessionId: 'session',
      targetAgentId: 'child',
    });
    await vi.advanceTimersByTimeAsync(minute);
    expect(getCommandQueue().filter((cmd) => cmd.isMeta)).toHaveLength(1);
  });

  it('完成通知已排队时不发重复检查，通知处理后没有任务则正常续跑', async () => {
    await stop();
    config.taskRegistry!.update('b-test', {
      status: 'completed',
      notified: true,
    });
    enqueue({
      prompt: 'done',
      commandMode: 'task-notification',
      sessionId: 'session',
    });
    await vi.advanceTimersByTimeAsync(31 * minute);
    expect(getCommandQueue()).toHaveLength(1);
    dequeueAllMatching(() => true);
    expect(await stop()).toMatchObject({
      decision: 'deny',
      outcome: { reason: 'active_continue' },
    });
    await vi.advanceTimersByTimeAsync(120 * minute);
    expect(getCommandQueue()).toHaveLength(0);
  });

  it.each(['unbind', 'dispose'] as const)(
    '%s 清除保存的绑定，后续实例也不再唤醒',
    async (action) => {
      await stop();
      if (action === 'unbind') config.bindGoalCheckinRuntime(undefined);
      else await config.dispose();
      start('after-close');
      await stop();
      await vi.advanceTimersByTimeAsync(240 * minute);
      expect(getCommandQueue()).toHaveLength(0);
    },
  );

  it.each([
    [false, false, false],
    [false, true, true],
    [true, false, true],
  ])(
    'interactive=%s、canConsumeAsyncRewake=%s → idle=%s',
    async (interactive, canConsumeAsyncRewake, enabled) => {
      await config.dispose();
      config = new Config({
        loadedSettings: createEmptyLoadedSettings(),
        sessionId: 'host',
        cwd: directory,
        targetDir: directory,
        model: 'test-model',
        debugMode: false,
        interactive,
        canConsumeAsyncRewake,
      });
      config.bindGoalCheckinRuntime(() => false);
      start('host');
      await stop();
      await vi.advanceTimersByTimeAsync(30 * minute);
      expect(getCommandQueue()).toHaveLength(enabled ? 1 : 0);
    },
  );
});
