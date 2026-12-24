/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { scheduledDeliveryId } from '@qwen-code/acp-bridge/status';
import type { Config } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { CronScheduler } from '@qwen-code/qwen-code-core/services/cronScheduler.js';
import { updateCronTasks } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { CronDeleteTool } from '@qwen-code/qwen-code-core/tools/cron-delete.js';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import { createBoundChannelDeliveryHandler } from './run-qwen-serve.js';

it.each(['never', 'before interim', 'after interim'])(
  'rejects a pending final after cron_delete (edited to one-shot: %s)',
  async (edit) => {
    const runtime = mkdtempSync(path.join(os.tmpdir(), 'channel-delete-'));
    const workspace = path.join(runtime, 'workspace');
    const sessionId = 'session-1';
    const taskId = 'task-1';
    const targets = [
      { channelName: 'dingtalk', type: 'user' as const, id: 'user-1' },
      { channelName: 'feishu', type: 'chat' as const, id: 'group-1' },
    ];
    const store = new ChannelDeliveryAuthorizationStore();
    store.registerScheduledTask(workspace, {
      taskId,
      sessionId,
      targets,
      recurring: true,
    });
    const deliverChannelMessage = vi.fn();
    const handler = createBoundChannelDeliveryHandler(
      workspace,
      () => ({ deliverChannelMessage }) as never,
      store,
      undefined,
      undefined,
      runtime,
    );
    const send = (firedAt: number, stage: 'interim' | 'final') =>
      handler({
        source: 'scheduled',
        sessionId,
        taskId,
        targets,
        text: 'report',
        firedAt,
        stage,
        deliveryId: scheduledDeliveryId(taskId, firedAt, stage),
      });
    const scheduler = new CronScheduler(workspace);
    onTestFinished(() => {
      scheduler.destroy();
      rmSync(runtime, { recursive: true, force: true });
    });
    await Storage.runWithResolvedRuntimeBaseDir(runtime, () =>
      updateCronTasks(workspace, () => [
        {
          id: taskId,
          sessionId,
          cron: '* * * * *',
          prompt: 'report',
          recurring: true,
          createdAt: 1,
          lastFiredAt: null,
          deliveries: targets.map((target) => ({ kind: 'channel', target })),
        },
      ]),
    );
    await send(100, 'interim');
    await expect(send(100, 'final')).resolves.toMatchObject({
      status: 'batch',
    });
    const makeOneShot = async () => {
      const patch = { recurring: false, createdAt: 210, lastFiredAt: 200 };
      await Storage.runWithResolvedRuntimeBaseDir(runtime, () =>
        updateCronTasks(workspace, (tasks) =>
          tasks.map((task) => ({ ...task, ...patch })),
        ),
      );
      store.registerScheduledTask(workspace, {
        taskId,
        sessionId,
        targets,
        recurring: patch.recurring,
        lastFiredAt: patch.lastFiredAt,
      });
    };
    if (edit === 'before interim') await makeOneShot();
    await send(200, 'interim');
    expect(deliverChannelMessage).toHaveBeenCalledTimes(6);
    if (edit === 'after interim') await makeOneShot();
    const tool = new CronDeleteTool({
      getProjectRoot: () => workspace,
      getCronScheduler: () => scheduler,
    } as Config);
    const result = await Storage.runWithResolvedRuntimeBaseDir(runtime, () =>
      tool.build({ id: taskId }).execute(new AbortController().signal),
    );
    expect(result.error).toBeUndefined();
    await expect(send(200, 'final')).resolves.toMatchObject({
      status: 'failed',
      code: 'channel_delivery_invalid',
    });
    expect(deliverChannelMessage).toHaveBeenCalledTimes(6);
  },
);
