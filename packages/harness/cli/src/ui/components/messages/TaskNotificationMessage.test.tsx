/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GoalManager, GoalStorage, type BashUnifiedTask, type HookInput } from '@qwen-code/core';
import { render } from '../../../test-utils/render.js';
import { TaskNotificationMessage, buildTaskNotificationHistoryItem } from './TaskNotificationMessage.js';

describe('<TaskNotificationMessage />', () => {
  it('renders the terminal workflow status and duration', async () => {
    const value = [
      '<task-notification>',
      '<status>completed</status>',
      '<summary>Dynamic workflow "deep-research" completed</summary>',
      '<usage><duration_ms>125000</duration_ms></usage>',
      '</task-notification>',
    ].join('\n');

    const { lastFrame, unmount } = await render(
      <TaskNotificationMessage value={value} />,
    );

    const output = lastFrame();
    expect(output).toContain('Dynamic workflow "deep-research" completed');
    expect(output).toContain('2m 5s');
    unmount();
  });

  it('真实 Goal 第三次空闲检查展示摘要和停止自动检查提示', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'goal-notification-'));
    const manager = new GoalManager(new GoalStorage(directory, 'session'), 'session');
    let notification = '';
    vi.useFakeTimers();
    try {
      const task: BashUnifiedTask = {
        id: 'background-task', type: 'local_bash', status: 'running',
        description: 'Background work', startTime: Date.now(), notified: false,
        executionId: 1, command: 'test', isBackgrounded: true, output: '',
        completionBehavior: 'notify',
      };
      manager.setGoal({ objective: 'Read the background result' });
      manager.bindCheckinRuntime({
        getTasks: () => [task], isBusy: () => false,
        hasPendingInput: () => false, hasPendingNotification: () => false,
        enqueue: (_sessionId, text) => { notification = text; },
      });
      await manager.goalLoopStopHook({} as HookInput, undefined, [task]);
      await vi.advanceTimersByTimeAsync((30 + 60 + 120) * 60_000);
    } finally {
      manager.dispose();
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
    const item = buildTaskNotificationHistoryItem(notification);
    expect(item).not.toBeNull();
    const { lastFrame, unmount } = await render(<>{item!.content}</>);
    const output = lastFrame();
    expect(output).toContain('Goal check-in: background work still running');
    expect(output).toContain('idle check-ins paused until your next message');
    expect(output).not.toContain('Read the background result');
    unmount();
  });
});
