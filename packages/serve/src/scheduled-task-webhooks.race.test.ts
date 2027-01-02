/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash } from 'node:crypto';
import {
  promises as fsp,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableCronTask } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getCronFilePath,
  readCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  appendScheduledTaskWebhookDelivery,
  createWebhookDeliveryRecord,
  deleteScheduledTaskWebhookRecord,
  findScheduledTaskWebhooksByTaskId,
  getScheduledTaskWebhookRecord,
  getScheduledTaskWebhookDeliveriesFilePath,
  getScheduledTaskWebhooksFilePath,
  listScheduledTaskWebhookDeliveryRecords,
  loadScheduledTaskWebhooks,
  reconcileScheduledTaskWebhooks,
  rotateScheduledTaskWebhookRecordSecret,
  upsertScheduledTaskWebhookRecord,
  withScheduledTaskWebhookTaskLock,
} from './scheduled-task-webhooks.js';
type FaultFn = (filePath: string) => NodeJS.ErrnoException | null;
const readHook = vi.hoisted(() => ({
  intercept: null as FaultFn | null,
  open: null as FaultFn | null,
  write: null as FaultFn | null,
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
    open: async (...args: Parameters<typeof actual.open>) => {
      const injected = readHook.open?.(String(args[0]));
      if (injected) throw injected;
      return actual.open(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const injected = readHook.write?.(String(args[0]));
      if (injected) throw injected;
      return actual.writeFile(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      const injected = renameHook.intercept?.(String(args[0]), String(args[1]));
      if (injected) throw injected;
      return actual.rename(...args);
    },
  };
});
const faultError = (code: string) =>
  Object.assign(new Error(`${code} injected`), { code });
const expectUnreadable = (op: Promise<unknown>, message?: RegExp) =>
  expect(op).rejects.toMatchObject({
    code: 'webhook_store_unreadable',
    message: message ? expect.stringMatching(message) : expect.any(String),
  });
const expectMissing = (file: string) =>
  expect(fsp.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });

function task(id: string, sessionId = `sess-${id}`): DurableCronTask {
  return {
    id,
    sessionId,
    cron: '0 9 * * *',
    prompt: 'p',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: null,
  };
}
describe('scheduled task webhook cleanup races', () => {
  let scratch: string;
  let workspace: string;
  let lockDir: string;
  let configPath: string;
  let deliveriesPath: string;
  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-webhook-race-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    Storage.setRuntimeBaseDir(scratch);
    lockDir = path.join(scratch, 'tmp', 'webhook-task-locks');
    configPath = getScheduledTaskWebhooksFilePath(workspace);
    deliveriesPath = getScheduledTaskWebhookDeliveriesFilePath(workspace);
  });
  afterEach(async () => {
    readHook.intercept = null;
    readHook.open = null;
    readHook.write = null;
    renameHook.intercept = null;
    vi.restoreAllMocks();
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(scratch, { recursive: true, force: true });
  });
  const upsertRecord = (
    taskId: string,
    sessionId = `sess-${taskId}`,
    options: { assertCanCommit?: () => void; deadline?: number } = {},
  ) =>
    upsertScheduledTaskWebhookRecord(
      workspace,
      { taskId, sessionId, enabled: true, authMode: 'bearer' },
      Date.now(),
      options,
    );
  const deliveryRecord = () =>
    createWebhookDeliveryRecord({
      eventType: 'push',
      matched: true,
      status: 'triggered',
      payloadPreview: '{}',
    });
  const append = (id: string, session = `sess-${id}`) =>
    appendScheduledTaskWebhookDelivery(
      workspace,
      id,
      session,
      deliveryRecord(),
    );
  const rotate = () =>
    rotateScheduledTaskWebhookRecordSecret(workspace, 'a', 'sess-a');
  const list = (id = 'a') =>
    listScheduledTaskWebhookDeliveryRecords(workspace, id, `sess-${id}`);
  const remove = () =>
    deleteScheduledTaskWebhookRecord(workspace, 'a', 'sess-a', {
      throwOnIndeterminateMissing: true,
    });
  const taskIds = async () =>
    (await loadScheduledTaskWebhooks(workspace)).map((r) => r.taskId);
  const snapshot = () => ({
    config: readFileSync(configPath, 'utf8'),
    history: readFileSync(deliveriesPath, 'utf8'),
  });
  async function seedOwner(id: string, session = `sess-${id}`) {
    await upsertRecord(id, session);
    await append(id, session);
  }
  async function seedPair() {
    await seedOwner('a');
    await seedOwner('b');
  }
  function missRead(file: string, attempt = 1) {
    let reads = 0;
    readHook.intercept = (p) =>
      p === file && ++reads === attempt ? faultError('ENOENT') : null;
    return () => expect(reads).toBeGreaterThanOrEqual(attempt);
  }

  it('keeps existing webhook settings and deliveries when the schedule migrates', async () => {
    await seedOwner('a');
    const tmp = new Storage(workspace).getProjectTempDir();
    expect(path.dirname(configPath)).toBe(tmp);
    expect(path.dirname(deliveriesPath)).toBe(tmp);
    const before = snapshot();
    await fsp.writeFile(
      path.join(tmp, 'scheduled_tasks.json'),
      JSON.stringify([task('a')]),
    );
    expect(await readCronTasks(workspace)).toHaveLength(1);
    await reconcileScheduledTaskWebhooks(workspace);
    expect(await taskIds()).toEqual(['a']);
    expect(snapshot()).toEqual(before);
  });

  it('preserves delivery history when the config read itself hits ENOENT during pruning', async () => {
    await updateCronTasks(workspace, () => [task('a'), task('b')]);
    await seedPair();
    const before = snapshot();
    const checkMiss = missRead(configPath, 2);
    await reconcileScheduledTaskWebhooks(workspace);
    checkMiss();
    expect(snapshot()).toEqual(before);
  });
  it('skips orphan cascade when the lock re-read of tasks hits ENOENT', async () => {
    await updateCronTasks(workspace, () => [task('c')]);
    await seedOwner('orphan');
    const before = snapshot();
    const checkMiss = missRead(getCronFilePath(workspace), 2);
    await reconcileScheduledTaskWebhooks(workspace);
    checkMiss();
    expect(await taskIds()).toEqual(['orphan']);
    expect(snapshot()).toEqual(before);
    expect((await list('orphan')).total).toBe(1);
  });
  it('preserves delivery history when the webhook config commit fails', async () => {
    await updateCronTasks(workspace, () => [
      task('a', 'sess-1'),
      task('a', 'sess-2'),
    ]);
    await seedOwner('a', 'sess-1');
    await seedOwner('a', 'sess-2');
    const before = snapshot();
    renameHook.intercept = (_, to) =>
      to === configPath ? faultError('EPERM') : null;
    await expectUnreadable(
      deleteScheduledTaskWebhookRecord(workspace, 'a', 'sess-1'),
      /EPERM injected/,
    );
    expect(snapshot()).toEqual(before);
  });
  it.each(['write', 'generation'])(
    'preserves both stores after a failed delete with a full disk (%s)',
    async (fault) => {
      await updateCronTasks(workspace, () => [task('a'), task('b')]);
      await seedPair();
      const before = snapshot();
      let full = false;
      readHook.write = (file) => {
        if (
          fault === 'write' &&
          file.startsWith(deliveriesPath) &&
          file.endsWith('.tmp')
        )
          full = true;
        return full ? faultError('ENOSPC') : null;
      };
      await expect(
        deleteScheduledTaskWebhookRecord(workspace, 'b', 'sess-b', {
          throwOnIndeterminateMissing: true,
          assertCanCommit() {
            if (
              fault === 'generation' &&
              readFileSync(deliveriesPath, 'utf8') !== before.history
            ) {
              full = true;
              throw new Error('Generation closed');
            }
          },
        }),
      ).rejects.toThrow(fault === 'write' ? /ENOSPC/ : /Generation closed/);
      readHook.write = null;
      await reconcileScheduledTaskWebhooks(workspace);
      expect(snapshot()).toEqual(before);
      expect(
        (await fsp.readdir(path.dirname(configPath))).filter((file) =>
          file.endsWith('.tmp'),
        ),
      ).toEqual([]);
    },
  );

  it('recovers upsert from a transient config ENOENT and preserves siblings', async () => {
    await seedPair();
    const checkMiss = missRead(configPath);
    await upsertRecord('c');
    checkMiss();
    expect((await taskIds()).sort()).toEqual(['a', 'b', 'c']);
  });
  it('returns false without pruning deliveries when delete hits config ENOENT', async () => {
    await seedOwner('a');
    const before = snapshot();
    const checkMiss = missRead(configPath);
    expect(
      await deleteScheduledTaskWebhookRecord(workspace, 'a', 'sess-a'),
    ).toBe(false);
    checkMiss();
    expect(snapshot()).toEqual(before);
  });
  it('preserves other delivery histories when append hits a transient ENOENT', async () => {
    await seedPair();
    const checkMiss = missRead(deliveriesPath);
    await append('b');
    checkMiss();
    expect((await list()).total).toBe(1);
    expect((await list('b')).total).toBe(2);
  });
  it.each(['management', 'trigger', 'deliveries'])(
    'waits for delete rollback before reading %s',
    async (reader) => {
      await seedOwner('a');
      const previous = readFileSync(configPath);
      const lock = `${configPath}.lock`;
      writeFileSync(lock, `${process.pid}:deleting`);
      writeFileSync(configPath, JSON.stringify({ version: 1, webhooks: [] }));
      // Simulate another daemon rolling back on the first lock retry.
      let restored = false;
      readHook.intercept = (file) => {
        if (file === lock && !restored) {
          restored = true;
          writeFileSync(configPath, previous);
          unlinkSync(lock);
        }
        return null;
      };
      if (reader === 'management') {
        expect(
          await getScheduledTaskWebhookRecord(workspace, 'a', 'sess-a'),
        ).toBeDefined();
      } else if (reader === 'trigger') {
        expect(
          await findScheduledTaskWebhooksByTaskId(workspace, 'a'),
        ).toHaveLength(1);
      } else {
        expect((await list()).total).toBe(1);
      }
    },
  );

  function exhaustDiskAtMarker(filePath: string) {
    let full = false;
    readHook.write = (file) => {
      if (file === `${filePath}.initialized`) full = true;
      return full ? faultError('ENOSPC') : null;
    };
  }

  it('preserves legacy configuration if the disk stays full after marker failure', async () => {
    await seedOwner('a');
    await fsp.unlink(`${configPath}.initialized`);
    const before = snapshot();
    exhaustDiskAtMarker(configPath);
    await expect(rotate()).rejects.toThrow(/marker/);
    expect(snapshot()).toEqual(before);
  });

  it('keeps both legacy histories after a transient missing read and marker write failure', async () => {
    await seedPair();
    await fsp.unlink(`${deliveriesPath}.initialized`);
    const before = snapshot();
    const checkMiss = missRead(deliveriesPath);
    exhaustDiskAtMarker(deliveriesPath);
    await expect(append('b')).rejects.toThrow(/marker/);
    checkMiss();
    expect(snapshot()).toEqual(before);
  });

  it.each(['temporary write', 'rename with disk full'])(
    'restores the secret if %s crosses the deadline',
    async (phase) => {
      await seedOwner('a');
      const before = snapshot();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      if (phase === 'temporary write') {
        readHook.write = (file) => {
          if (file.startsWith(configPath) && file.endsWith('.tmp'))
            clock.mockReturnValue(now + 1100);
          return null;
        };
      } else {
        renameHook.intercept = (_, to) => {
          if (to === configPath) {
            clock.mockReturnValue(now + 1100);
            readHook.write = () => faultError('ENOSPC');
          }
          return null;
        };
      }
      await expect(
        rotateScheduledTaskWebhookRecordSecret(workspace, 'a', 'sess-a', now, {
          deadline: now + 1000,
        }),
      ).rejects.toThrow(/Timed out/);
      expect(snapshot()).toEqual(before);
    },
  );

  it('shares the cleanup deadline with a contended orphan cascade', async () => {
    await updateCronTasks(workspace, () => [
      { ...task('live'), sessionId: undefined },
    ]);
    await seedOwner('orphan');
    const lock = `${configPath}.lock`;
    const previous = readFileSync(configPath);
    writeFileSync(lock, `${process.pid}:busy`);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    let released = false;
    readHook.intercept = (file) => {
      if (file === lock && !released) {
        released = true;
        clock.mockReturnValue(now + 1000);
        unlinkSync(lock);
      }
      return null;
    };
    await reconcileScheduledTaskWebhooks(workspace);
    expect(released).toBe(true);
    expect(readFileSync(configPath)).toEqual(previous);
  });
  it('aborts a commit when lock ownership is lost before writing', async () => {
    await seedOwner('a');
    await expectUnreadable(
      upsertRecord('b', 'sess-b', {
        assertCanCommit: () => unlinkSync(`${configPath}.lock`),
      }),
    );
    expect(await taskIds()).toEqual(['a']);
    let calls = 0;
    await upsertRecord('b', 'sess-b', {
      assertCanCommit: () => {
        calls += 1;
        if (calls === 2) {
          writeFileSync(`${configPath}.lock`, 'foreign:token');
        }
      },
    });
    expect(readFileSync(`${configPath}.lock`, 'utf8')).toBe('foreign:token');
  });
  it('fails closed on double ENOENT for existing markerless config and delivery files', async () => {
    await seedPair();
    await fsp.unlink(`${configPath}.initialized`);
    await fsp.unlink(`${deliveriesPath}.initialized`);
    const before = snapshot();
    const failBothReads = (file: string) => {
      readHook.intercept = readHook.open = (p) =>
        p === file ? faultError('ENOENT') : null;
    };
    failBothReads(configPath);
    await expectUnreadable(rotate());
    await expectUnreadable(remove(), /exists but could not be read; restore/);
    await expectUnreadable(upsertRecord('c'));
    failBothReads(deliveriesPath);
    await expectUnreadable(append('a'));
    readHook.intercept = readHook.open = null;
    expect(snapshot()).toEqual(before);
    await fsp.writeFile(`${deliveriesPath}.initialized`, '');
    await fsp.rename(deliveriesPath, `${deliveriesPath}.bak`);
    await expectUnreadable(remove());
    await expectUnreadable(list());
    expect(await taskIds()).toEqual(['a', 'b']);
  });

  it('reports structured errors for lock write, read and timeout failures', async () => {
    const lock = `${configPath}.lock`;
    const denied = (p: string) => (p === lock ? faultError('EACCES') : null);
    readHook.write = denied;
    await expectUnreadable(upsertRecord('w'));
    readHook.write = null;
    await fsp.writeFile(lock, `${process.pid}:owner`);
    readHook.intercept = denied;
    await expectUnreadable(upsertRecord('r'));
    readHook.intercept = null;
    let now = Date.now() - 25000;
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => (now += 25000));
    await expectUnreadable(upsertRecord('t'), /Timed out waiting for/);
    clock.mockRestore();
    await fsp.writeFile(lockDir, 'block');
    await expectUnreadable(
      withScheduledTaskWebhookTaskLock(workspace, 'm', async () => {}),
    );
  });
  it('leaves no config if the upsert deadline expires', async () => {
    const base = Date.now();
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(
      () => base + (calls++ >= 5 ? 10_000 : 0),
    );
    await expectUnreadable(
      upsertRecord('dl', 'sess-dl', { deadline: base + 5000 }),
    );
    await expectMissing(configPath);
  });
  it('rolls back failed initialization and detects missing initialized history', async () => {
    exhaustDiskAtMarker(configPath);
    await expectUnreadable(upsertRecord('mk'));
    await expectMissing(configPath);
    readHook.write = null;
    await upsertRecord('mk');
    exhaustDiskAtMarker(deliveriesPath);
    await expectUnreadable(append('mk'));
    await expectMissing(deliveriesPath);
    readHook.write = null;
    await expect(append('mk')).resolves.toBe(true);
    await fsp.unlink(deliveriesPath);
    await expectUnreadable(append('mk'));
  });
  it('holds a cross-process task transition lock file while the callback runs', async () => {
    const key = `${path.resolve(workspace)}\0task-1`;
    const lockPath = path.join(
      lockDir,
      `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.lock`,
    );
    let owner = '';
    await withScheduledTaskWebhookTaskLock(workspace, 'task-1', async () => {
      owner = readFileSync(lockPath, 'utf8');
    });
    expect(owner.startsWith(`${process.pid}:`)).toBe(true);
  });
});
