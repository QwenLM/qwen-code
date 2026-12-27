/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  GoalManager,
  GoalStorage,
  GoalStatus,
  ShellExecutionService,
  ExecutionLifecycleService,
  TaskRegistry,
  bridgeExecutionLifecycleToRegistry,
  makeFakeConfig,
  dequeueAllMatching,
  getCommandQueue,
  type HookInput,
} from '@qwen-code/core';
import { waitForPrintBackgroundTasks } from './backgroundWindDown.js';

it
  .runIf(process.platform !== 'win32')
  .each(['completed', 'user-stop', 'print-limit'] as const)(
  '真实后台 Shell → %s → Goal 接续',
  async (ending) => {
    const directory = await mkdtemp(join(tmpdir(), 'goal-shell-'));
    const sessionId = `goal-shell-${ending}`;
    const config = makeFakeConfig({
      sessionId,
      cwd: directory,
      targetDir: directory,
      interactive: ending !== 'print-limit',
    });
    const manager = new GoalManager(
      new GoalStorage(directory, sessionId),
      sessionId,
    );
    const restoreFactory = GoalManager.setFactory(() => manager);
    config.getGoalManager();
    config.bindGoalCheckinRuntime(() => false);
    const registry = new TaskRegistry();
    config.taskRegistry = registry;
    const disconnect = bridgeExecutionLifecycleToRegistry(registry, {
      sessionId,
    });
    const controller = new AbortController();
    let executionId: number | undefined;
    try {
      manager.setGoal({ objective: 'Read the background result' });
      const handle = await ShellExecutionService.execute(
        'while [ ! -e release ]; do sleep 0.05; done; printf done',
        directory,
        () => {},
        controller.signal,
        {
          sessionId,
          taskKind: 'bash',
          taskId: `shell-${randomUUID()}`,
          taskDescription: 'Background work',
          startInBackground: { reason: 'model' },
          completionBehavior: 'notify',
          sanitizationConfig: {
            enableEnvironmentVariableRedaction: false,
            allowedEnvironmentVariables: [],
            blockedEnvironmentVariables: [],
          },
        },
      );
      executionId = handle.pid;
      const stop = () =>
        manager.goalLoopStopHook({} as HookInput, undefined, registry.all());
      expect(await stop()).toMatchObject({
        decision: 'allow',
        outcome: { reason: 'background_wait', turnsUsed: 0 },
      });
      if (ending === 'completed')
        await writeFile(join(directory, 'release'), '');
      if (ending === 'user-stop')
        await ExecutionLifecycleService.stopShellForUser(executionId!);
      if (ending === 'print-limit') {
        const result = await waitForPrintBackgroundTasks(
          {
            sessionId,
            taskRegistry: registry,
            notifyStopped: () => {},
            signal: controller.signal,
          },
          100,
          () => false,
        );
        expect([...result.values()]).toEqual([null]);
      }
      await handle.result;
      await vi.waitFor(() =>
        expect(registry.all()[0].status).toBe(
          ending === 'completed' ? 'completed' : 'killed',
        ),
      );
      const notifications = dequeueAllMatching(
        (cmd) => cmd.sessionId === sessionId,
      );
      expect(notifications).toHaveLength(ending === 'user-stop' ? 0 : 1);
      if (ending === 'user-stop') {
        vi.useFakeTimers();
        config.bindGoalCheckinRuntime(() => false);
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(getCommandQueue()).toEqual([
          expect.objectContaining({
            sessionId,
            isMeta: true,
            prompt: expect.stringContaining(
              'ended or stopped without reporting',
            ),
          }),
        ]);
      }
      expect(await stop()).toMatchObject({
        decision: 'deny',
        outcome: { reason: 'active_continue' },
      });
      expect(manager.getGoal()?.status).toBe(GoalStatus.Active);
    } finally {
      controller.abort();
      if (executionId !== undefined)
        await ExecutionLifecycleService.kill(executionId);
      for (const task of registry.all()) {
        if (task.outputPath) await rm(task.outputPath, { force: true });
      }
      disconnect();
      manager.dispose();
      await config.dispose();
      restoreFactory();
      dequeueAllMatching((cmd) => cmd.sessionId === sessionId);
      vi.useRealTimers();
      vi.restoreAllMocks();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
