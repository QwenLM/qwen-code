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
const lockDirOf = (ws: string) =>
  path.join(
    path.dirname(path.dirname(getCronFilePath(ws))),
    'webhook-task-locks',
  );
describe('scheduled task webhook cleanup races', () => {
  let scratch: string;
  let workspace: string;
  let configPath: string;
  let deliveriesPath: string;
  beforeEach(async () => {
    readHook.intercept = null;
    readHook.open = null;
    readHook.write = null;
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
    readHook.open = null;
    readHook.write = null;
    renameHook.intercept = null;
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
  async function seedOwner(taskId: string, sessionId: string): Promise<void> {
    await upsertRecord(taskId, sessionId);
    await appendScheduledTaskWebhookDelivery(
      workspace,
      taskId,
      sessionId,
      deliveryRecord(),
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
    ).rejects.toMatchObject({
      code: 'webhook_store_unreadable',
      message: expect.stringContaining('EPERM injected'),
    });
    renameHook.intercept = null;
    expect(await fsp.readFile(configPath, 'utf8')).toBe(configBefore);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(deliveriesBefore);
  });
  it.each(['write', 'generation'])(
    'preserves both stores after a failed delete with a full disk (%s)',
    async (fault) => {
      await updateCronTasks(workspace, () => [
        task({ id: 'a', sessionId: 'sess-a' }),
        task({ id: 'b', sessionId: 'sess-b' }),
      ]);
      await seedOwner('a', 'sess-a');
      await seedOwner('b', 'sess-b');
      const config = await fsp.readFile(configPath, 'utf8');
      const history = await fsp.readFile(deliveriesPath, 'utf8');
      let full = false;
      readHook.write = (file) => {
        if (
          fault === 'write' &&
          file.startsWith(deliveriesPath) &&
          file.endsWith('.tmp')
        )
          full = true;
        return full
          ? Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
          : null;
      };
      await expect(
        deleteScheduledTaskWebhookRecord(workspace, 'b', 'sess-b', {
          throwOnIndeterminateMissing: true,
          assertCanCommit() {
            if (
              fault === 'generation' &&
              readFileSync(deliveriesPath, 'utf8') !== history
            ) {
              full = true;
              throw new Error('Generation closed');
            }
          },
        }),
      ).rejects.toThrow(fault === 'write' ? /ENOSPC/ : /Generation closed/);
      readHook.write = null;
      await reconcileScheduledTaskWebhooks(workspace);
      expect(await fsp.readFile(configPath, 'utf8')).toBe(config);
      expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(history);
      expect(
        (await fsp.readdir(path.dirname(configPath))).filter((file) =>
          file.endsWith('.tmp'),
        ),
      ).toEqual([]);
    },
  );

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
    await upsertRecord('c');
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
      deliveryRecord(),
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
  it.each(['management', 'trigger', 'deliveries'])(
    'waits for delete rollback before reading %s',
    async (reader) => {
      await seedOwner('a', 'sess-a');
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
        expect(
          (
            await listScheduledTaskWebhookDeliveryRecords(
              workspace,
              'a',
              'sess-a',
            )
          ).total,
        ).toBe(1);
      }
    },
  );

  function exhaustDiskAtMarker(filePath: string) {
    let full = false;
    readHook.write = (file) => {
      if (file === `${filePath}.initialized`) full = true;
      return full
        ? Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
        : null;
    };
  }

  it('preserves legacy configuration if the disk stays full after marker failure', async () => {
    await seedOwner('a', 'sess-a');
    await fsp.unlink(`${configPath}.initialized`);
    const previous = await fsp.readFile(configPath, 'utf8');
    exhaustDiskAtMarker(configPath);
    await expect(
      rotateScheduledTaskWebhookRecordSecret(workspace, 'a', 'sess-a'),
    ).rejects.toThrow(/marker/);
    expect(await fsp.readFile(configPath, 'utf8')).toBe(previous);
  });

  it('keeps both legacy histories after a transient missing read and marker write failure', async () => {
    await seedOwner('a', 'sess-a');
    await seedOwner('b', 'sess-b');
    await fsp.unlink(`${deliveriesPath}.initialized`);
    const previous = await fsp.readFile(deliveriesPath, 'utf8');
    let missed = false;
    readHook.intercept = (file) => {
      if (file !== deliveriesPath || missed) return null;
      missed = true;
      return enoent();
    };
    exhaustDiskAtMarker(deliveriesPath);
    await expect(
      appendScheduledTaskWebhookDelivery(
        workspace,
        'b',
        'sess-b',
        deliveryRecord(),
      ),
    ).rejects.toThrow(/marker/);
    expect(missed).toBe(true);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(previous);
  });

  it('does not rotate if writing the temporary file exhausts the deadline', async () => {
    await seedOwner('a', 'sess-a');
    const previous = readFileSync(configPath);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    readHook.write = (file) => {
      if (file.startsWith(configPath) && file.endsWith('.tmp'))
        clock.mockReturnValue(now + 1100);
      return null;
    };
    try {
      await expect(
        rotateScheduledTaskWebhookRecordSecret(workspace, 'a', 'sess-a', now, {
          deadline: now + 1000,
        }),
      ).rejects.toThrow(/Timed out/);
      expect(readFileSync(configPath)).toEqual(previous);
    } finally {
      clock.mockRestore();
    }
  });

  it('rolls back a rotation if rename crosses the deadline and the disk is full', async () => {
    await seedOwner('a', 'sess-a');
    const original = readFileSync(configPath, 'utf8');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    renameHook.intercept = (_from, to) => {
      if (to === configPath) {
        clock.mockReturnValue(now + 1100);
        readHook.write = () =>
          Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return null;
    };
    try {
      await expect(
        rotateScheduledTaskWebhookRecordSecret(workspace, 'a', 'sess-a', now, {
          deadline: now + 1000,
        }),
      ).rejects.toThrow(/Timed out/);
      expect(readFileSync(configPath, 'utf8')).toBe(original);
    } finally {
      clock.mockRestore();
    }
  });

  it('shares the cleanup deadline with a contended orphan cascade', async () => {
    await updateCronTasks(workspace, () => [task({ id: 'live' })]);
    await seedOwner('orphan', 'sess-orphan');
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
    try {
      await reconcileScheduledTaskWebhooks(workspace);
      expect(released).toBe(true);
      expect(readFileSync(configPath)).toEqual(previous);
    } finally {
      clock.mockRestore();
    }
  });
  it('aborts a commit when lock ownership is lost before writing', async () => {
    await seedOwner('a', 'sess-a');
    await expect(
      upsertRecord('b', 'sess-b', {
        assertCanCommit: () => {
          unlinkSync(`${configPath}.lock`);
        },
      }),
    ).rejects.toMatchObject({ code: 'webhook_store_unreadable' });
    expect(
      (await loadScheduledTaskWebhooks(workspace)).map(
        (record) => record.taskId,
      ),
    ).toEqual(['a']);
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
    await seedOwner('a', 'sess-a');
    await seedOwner('b', 'sess-b');
    await fsp.unlink(`${configPath}.initialized`).catch(() => {});
    await fsp.unlink(`${deliveriesPath}.initialized`).catch(() => {});
    const configBefore = await fsp.readFile(configPath, 'utf8');
    const deliveriesBefore = await fsp.readFile(deliveriesPath, 'utf8');
    readHook.intercept = (p) => (p === configPath ? enoent() : null);
    readHook.open = (p) => (p === configPath ? enoent() : null);
    const expectUnreadable = (p: Promise<unknown>) =>
      expect(p).rejects.toMatchObject({ code: 'webhook_store_unreadable' });
    try {
      await expectUnreadable(
        rotateScheduledTaskWebhookRecordSecret(workspace, 'a', 'sess-a'),
      );
      await expect(
        deleteScheduledTaskWebhookRecord(workspace, 'a', 'sess-a', {
          throwOnIndeterminateMissing: true,
        }),
      ).rejects.toMatchObject({
        code: 'webhook_store_unreadable',
        message: expect.stringMatching(/exists but could not be read; restore/),
      });
      await expectUnreadable(upsertRecord('c'));
      readHook.intercept = (p) => (p === deliveriesPath ? enoent() : null);
      readHook.open = (p) => (p === deliveriesPath ? enoent() : null);
      await expectUnreadable(
        appendScheduledTaskWebhookDelivery(
          workspace,
          'a',
          'sess-a',
          deliveryRecord(),
        ),
      );
    } finally {
      readHook.intercept = null;
      readHook.open = null;
    }
    expect(await fsp.readFile(configPath, 'utf8')).toBe(configBefore);
    expect(await fsp.readFile(deliveriesPath, 'utf8')).toBe(deliveriesBefore);
    await fsp.writeFile(`${deliveriesPath}.initialized`, '');
    await fsp.rename(deliveriesPath, `${deliveriesPath}.bak`);
    await expectUnreadable(
      deleteScheduledTaskWebhookRecord(workspace, 'a', 'sess-a', {
        throwOnIndeterminateMissing: true,
      }),
    );
    await expectUnreadable(
      listScheduledTaskWebhookDeliveryRecords(workspace, 'a', 'sess-a'),
    );
    expect(
      (await loadScheduledTaskWebhooks(workspace)).map((rec) => rec.taskId),
    ).toEqual(['a', 'b']);
  });
  it('throws structured webhook_store_unreadable for lock write, read, and timeout errors', async () => {
    const lockFile = `${configPath}.lock`;
    const badCode = 'webhook_store_unreadable';
    const eacces = () => Object.assign(new Error('denied'), { code: 'EACCES' });
    type WErr = { code?: string; message?: string };
    const errOf = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: WErr) => e,
      );
    readHook.write = (p) => (p === lockFile ? eacces() : null);
    try {
      expect((await errOf(upsertRecord('w')))?.code).toBe(badCode);
      readHook.write = null;
      await fsp.writeFile(lockFile, `${process.pid}:owner`);
      readHook.intercept = (p) => (p === lockFile ? eacces() : null);
      expect((await errOf(upsertRecord('r')))?.code).toBe(badCode);
      readHook.intercept = null;
      let now = Date.now() - 25000;
      const spy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => (now += 25000));
      const timeoutErr = await errOf(upsertRecord('t'));
      spy.mockRestore();
      expect(timeoutErr?.code).toBe(badCode);
      expect(timeoutErr?.message).toMatch(/Timed out waiting for/);
      await fsp.writeFile(lockDirOf(workspace), 'block');
      expect(
        (
          await errOf(
            withScheduledTaskWebhookTaskLock(workspace, 'm', async () => {}),
          )
        )?.code,
      ).toBe(badCode);
      await fsp.unlink(lockDirOf(workspace));
      await fsp.unlink(lockFile);
      const base = Date.now();
      let calls = 0;
      const deadlineSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => base + (calls++ >= 5 ? 10_000 : 0));
      expect(
        (await errOf(upsertRecord('dl', 'sess-dl', { deadline: base + 5_000 })))
          ?.code,
      ).toBe(badCode);
      deadlineSpy.mockRestore();
      await expect(fsp.stat(configPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      readHook.write = (p) =>
        p === `${configPath}.initialized`
          ? Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
          : null;
      expect((await errOf(upsertRecord('mk')))?.code).toBe(badCode);
      await expect(fsp.stat(configPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      readHook.write = null;
      await upsertRecord('mk');
      readHook.write = (p) =>
        p === `${deliveriesPath}.initialized`
          ? Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
          : null;
      expect(
        (
          await errOf(
            appendScheduledTaskWebhookDelivery(
              workspace,
              'mk',
              'sess-mk',
              deliveryRecord(),
            ),
          )
        )?.code,
      ).toBe(badCode);
      await expect(fsp.stat(deliveriesPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      readHook.write = null;
      await expect(
        appendScheduledTaskWebhookDelivery(
          workspace,
          'mk',
          'sess-mk',
          deliveryRecord(),
        ),
      ).resolves.toBe(true);
      await fsp.unlink(deliveriesPath);
      await expect(
        appendScheduledTaskWebhookDelivery(
          workspace,
          'mk',
          'sess-mk',
          deliveryRecord(),
        ),
      ).rejects.toMatchObject({ code: 'webhook_store_unreadable' });
    } finally {
      readHook.write = null;
      readHook.intercept = null;
      await fsp.unlink(lockFile).catch(() => {});
    }
  });
  it('holds a cross-process task transition lock file while the callback runs', async () => {
    const key = `${path.resolve(workspace)}\0task-1`;
    const lockDir = lockDirOf(workspace);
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
