/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableCronTask } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getCronFilePath,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  appendScheduledTaskWebhookDelivery,
  createWebhookDeliveryRecord,
  getScheduledTaskWebhookDeliveriesFilePath,
  getScheduledTaskWebhooksFilePath,
  loadScheduledTaskWebhooks,
  reconcileScheduledTaskWebhooks,
  upsertScheduledTaskWebhookRecord,
} from './scheduled-task-webhooks.js';

const readHook = vi.hoisted(() => ({
  intercept: null as
    | null
    | ((filePath: string) => NodeJS.ErrnoException | null),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const injected = readHook.intercept?.(String(args[0]));
      if (injected) throw injected;
      return actual.readFile(...args);
    },
  };
});

function enoent(): NodeJS.ErrnoException {
  const error = new Error('ENOENT injected') as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

function task(over: Partial<DurableCronTask>): DurableCronTask {
  return {
    id: 't',
    cron: '0 9 * * *',
    prompt: 'p',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: null,
    ...over,
  };
}

describe('scheduled task webhook cleanup races', () => {
  let scratch: string;
  let workspace: string;
  let configPath: string;
  let deliveriesPath: string;

  beforeEach(async () => {
    readHook.intercept = null;
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-webhook-race-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    Storage.setRuntimeBaseDir(scratch);
    configPath = getScheduledTaskWebhooksFilePath(workspace);
    deliveriesPath = getScheduledTaskWebhookDeliveriesFilePath(workspace);
  });

  afterEach(async () => {
    readHook.intercept = null;
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  async function seedOwner(taskId: string, sessionId: string): Promise<void> {
    await upsertScheduledTaskWebhookRecord(workspace, {
      taskId,
      sessionId,
      enabled: true,
      authMode: 'bearer',
    });
    await appendScheduledTaskWebhookDelivery(
      workspace,
      taskId,
      sessionId,
      createWebhookDeliveryRecord({
        eventType: 'push',
        matched: true,
        status: 'triggered',
        payloadPreview: `{"task":"${taskId}"}`,
      }),
    );
  }

  it('preserves delivery history when the config read itself hits ENOENT during pruning', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-a' }),
      task({ id: 'b', sessionId: 'sess-b' }),
    ]);
    await seedOwner('a', 'sess-a');
    await seedOwner('b', 'sess-b');
    const deliveriesBefore = await fsp.readFile(deliveriesPath, 'utf8');

    let configReads = 0;
    readHook.intercept = (filePath) => {
      if (filePath !== configPath) return null;
      configReads += 1;
      return configReads === 2 ? enoent() : null;
    };
    await reconcileScheduledTaskWebhooks(workspace);
    readHook.intercept = null;

    expect(configReads).toBeGreaterThanOrEqual(2);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(deliveriesBefore);
  });

  it('skips orphan cascade when the lock re-read of tasks hits ENOENT', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'c', sessionId: 'sess-c' }),
    ]);
    await seedOwner('orphan', 'sess-orphan');
    const cronPath = getCronFilePath(workspace);
    let cronReads = 0;
    readHook.intercept = (filePath) => {
      if (filePath !== cronPath) return null;
      cronReads += 1;
      return cronReads === 2 ? enoent() : null;
    };
    await reconcileScheduledTaskWebhooks(workspace);
    readHook.intercept = null;

    expect(cronReads).toBeGreaterThanOrEqual(2);
    const records = await loadScheduledTaskWebhooks(workspace);
    expect(records.map((record) => record.taskId)).toEqual(['orphan']);
    const deliveries = JSON.parse(
      await fsp.readFile(deliveriesPath, 'utf8'),
    ) as { byTask: Record<string, unknown[]> };
    expect(Object.keys(deliveries.byTask)).toHaveLength(1);
  });
});
