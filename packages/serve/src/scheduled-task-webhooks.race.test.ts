/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fsp, unlinkSync } from 'node:fs';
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
  deleteScheduledTaskWebhookRecord,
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
const renameHook = vi.hoisted(() => ({
  intercept: null as
    | null
    | ((sourcePath: string, destPath: string) => NodeJS.ErrnoException | null),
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
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const injected = renameHook.intercept?.(String(args[0]), String(args[1]));
      if (injected) throw injected;
      return actual.rename(...args);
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
    renameHook.intercept = null;
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-webhook-race-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    Storage.setRuntimeBaseDir(scratch);
    configPath = getScheduledTaskWebhooksFilePath(workspace);
    deliveriesPath = getScheduledTaskWebhookDeliveriesFilePath(workspace);
  });
  afterEach(async () => {
    readHook.intercept = null;
    renameHook.intercept = null;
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
  it('preserves delivery history when the webhook config commit fails', async () => {
    await updateCronTasks(workspace, () => [
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'a', sessionId: 'sess-2' }),
    ]);
    await seedOwner('a', 'sess-1');
    await seedOwner('a', 'sess-2');
    const configBefore = await fsp.readFile(configPath, 'utf8');
    const deliveriesBefore = await fsp.readFile(deliveriesPath, 'utf8');
    renameHook.intercept = (_sourcePath, destPath) => {
      if (destPath !== configPath) return null;
      const error = new Error('EPERM injected') as NodeJS.ErrnoException;
      error.code = 'EPERM';
      return error;
    };
    await expect(
      deleteScheduledTaskWebhookRecord(workspace, 'a', 'sess-1'),
    ).rejects.toThrow('EPERM injected');
    renameHook.intercept = null;
    expect(await fsp.readFile(configPath, 'utf8')).toBe(configBefore);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(deliveriesBefore);
  });
  it('recovers upsert from a transient config ENOENT and preserves siblings', async () => {
    await seedOwner('a', 'sess-a');
    await seedOwner('b', 'sess-b');
    let injected = false;
    readHook.intercept = (filePath) => {
      if (!injected && filePath === configPath) {
        injected = true;
        return enoent();
      }
      return null;
    };
    await upsertScheduledTaskWebhookRecord(workspace, {
      taskId: 'c',
      sessionId: 'sess-c',
      enabled: true,
      authMode: 'bearer',
    });
    readHook.intercept = null;
    expect(injected).toBe(true);
    expect(
      (await loadScheduledTaskWebhooks(workspace))
        .map((record) => record.taskId)
        .sort(),
    ).toEqual(['a', 'b', 'c']);
  });
  it('returns false without pruning deliveries when delete hits config ENOENT', async () => {
    await seedOwner('a', 'sess-a');
    const deliveriesBefore = await fsp.readFile(deliveriesPath, 'utf8');
    let injected = false;
    readHook.intercept = (filePath) => {
      if (!injected && filePath === configPath) {
        injected = true;
        return enoent();
      }
      return null;
    };
    const removed = await deleteScheduledTaskWebhookRecord(
      workspace,
      'a',
      'sess-a',
    );
    readHook.intercept = null;
    expect(injected).toBe(true);
    expect(removed).toBe(false);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(deliveriesBefore);
  });
  it('preserves other delivery histories when append hits a transient ENOENT', async () => {
    await seedOwner('a', 'sess-a');
    await seedOwner('b', 'sess-b');
    let injected = false;
    readHook.intercept = (filePath) => {
      if (!injected && filePath === deliveriesPath) {
        injected = true;
        return enoent();
      }
      return null;
    };
    await appendScheduledTaskWebhookDelivery(
      workspace,
      'b',
      'sess-b',
      createWebhookDeliveryRecord({
        eventType: 'push',
        matched: true,
        status: 'triggered',
        payloadPreview: '{}',
      }),
    );
    readHook.intercept = null;
    expect(injected).toBe(true);
    const parsed = JSON.parse(await fsp.readFile(deliveriesPath, 'utf8')) as {
      byTask: Record<string, unknown[]>;
    };
    expect(
      Object.values(parsed.byTask)
        .map((rows) => rows.length)
        .sort(),
    ).toEqual([1, 2]);
  });
  it('aborts a commit when lock ownership is lost before writing', async () => {
    await seedOwner('a', 'sess-a');
    await expect(
      upsertScheduledTaskWebhookRecord(
        workspace,
        {
          taskId: 'b',
          sessionId: 'sess-b',
          enabled: true,
          authMode: 'bearer',
        },
        Date.now(),
        {
          assertCanCommit: () => {
            unlinkSync(`${configPath}.lock`);
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'webhook_store_unreadable' });
    expect(
      (await loadScheduledTaskWebhooks(workspace)).map(
        (record) => record.taskId,
      ),
    ).toEqual(['a']);
  });
});
