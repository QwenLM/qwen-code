/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync, type PathLike } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { getProjectHash } from '../utils/paths.js';
import { CronScheduler } from './cronScheduler.js';
import { getLockFilePath } from './cronTasksLock.js';
import {
  addCronTask,
  getCronFilePath,
  readCronTasks,
  removeCronTasks,
  updateCronTasks,
  writeCronTasks,
} from './cronTasksFile.js';

describe('durable scheduled task storage', () => {
  let tmpDir: string;
  let legacy: string;
  let file: string;
  const task = {
    id: 'test001',
    cron: '*/5 * * * *',
    prompt: 'echo hello',
    recurring: true,
    createdAt: 1718000000000,
    lastFiredAt: null,
    extra: 42,
  };
  const raw = JSON.stringify([task]);
  const state = JSON.stringify({
    version: 2,
    watermark: 8,
    entries: [['old', 7]],
  });
  const seedLegacy = async (deletions = state) => {
    await fs.writeFile(legacy, raw);
    await fs.writeFile(`${legacy}.deletions`, deletions);
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-migration-'));
    Storage.setRuntimeBaseDir(tmpDir);
    legacy = path.join(
      tmpDir,
      'tmp',
      getProjectHash(tmpDir),
      'scheduled_tasks.json',
    );
    await fs.mkdir(path.dirname(legacy), { recursive: true });
    file = getCronFilePath(tmpDir);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('isolates project hashes and honors the runtime override and pinned workspace', async () => {
    const runtime = path.join(tmpDir, 'custom');
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
    const project = '/project/a-b';
    await addCronTask(project, task);
    expect(await fs.readdir(path.join(runtime, 'cron'))).toEqual([
      getProjectHash(project),
    ]);
    expect(await readCronTasks('/project/a/b')).toEqual([]);
    await Storage.runWithResolvedRuntimeBaseDir(tmpDir, async () => {
      expect(await readCronTasks(project)).toEqual([]);
    });
    expect(await readCronTasks(project)).toEqual([task]);
  });

  it('moves both files byte for byte on read, including unknown fields', async () => {
    const history = {
      incarnation: 'epoch1',
      watermark: 8,
      evictedThrough: 2,
      historyLost: true,
    };
    const v3 = JSON.stringify({
      version: 3,
      ...history,
      entries: [['old', 7]],
    });
    await seedLegacy(v3);
    expect(await readCronTasks(tmpDir)).toEqual([task]);
    expect(await fs.readFile(file, 'utf8')).toBe(raw);
    expect(await fs.readFile(`${file}.deletions`, 'utf8')).toBe(v3);
    if (process.platform !== 'win32') {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(`${file}.deletions`)).mode & 0o777).toBe(0o600);
    }
    const observed = vi.fn();
    await updateCronTasks(tmpDir, (tasks) => tasks, {
      observeDeletionIds: ['old'],
      onDeletionGenerations: observed,
    });
    expect(observed).toHaveBeenCalledWith(new Map([['old', 7]]), history);
    expect(await fs.readdir(path.dirname(legacy))).toEqual([]);
  });

  async function stopSchedulers(...schedulers: CronScheduler[]) {
    for (const scheduler of schedulers) scheduler.destroy();
    // The owner releases its lock after pending writes have settled.
    await vi.waitFor(async () => {
      await expect(fs.access(getLockFilePath(tmpDir))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });
  }

  it('restores a migrated schedule and reacquires ownership after restarting without tmp', async () => {
    const now = Date.now();
    const scheduled = {
      ...task,
      createdAt: now,
      lastFiredAt: now,
      runs: [{ at: now, kind: 'scheduled' }],
    };
    await fs.writeFile(legacy, JSON.stringify([scheduled]));
    await fs.writeFile(`${legacy}.deletions`, state);
    const lock = getLockFilePath(tmpDir);
    for (const session of ['first', 'restart']) {
      const scheduler = new CronScheduler(tmpDir);
      try {
        await scheduler.enableDurable(session);
        expect(scheduler.list().map((job) => job.id)).toEqual([task.id]);
        expect(JSON.parse(await fs.readFile(lock, 'utf8')).sessionId).toBe(
          session,
        );
      } finally {
        await stopSchedulers(scheduler);
      }
      if (session === 'first')
        await fs.rm(path.join(tmpDir, 'tmp'), { recursive: true });
    }
    expect(await readCronTasks(tmpDir)).toEqual([scheduled]);
    expect(await fs.readFile(`${file}.deletions`, 'utf8')).toBe(state);
  });

  it('releases its own lock on stop after a transient dispatch check failure', async () => {
    const now = new Date(2026, 0, 1, 10, 0).getTime();
    vi.useFakeTimers({ now });
    const due = new Date(2026, 0, 1, 10, 1, 59);
    await writeCronTasks(tmpDir, [
      { ...task, cron: '* * * * *', createdAt: now },
    ]);
    const lock = getLockFilePath(tmpDir);
    const previous = new CronScheduler(tmpDir);
    const fire = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await previous.enableDurable('previous');
      previous.start(fire);
      // Make exactly one ownership read fail, then restore the same token.
      await fs.rename(lock, `${lock}.away`);
      previous.tick(due);
      previous.tick(due);
      await fs.rename(`${lock}.away`, lock);
      expect(fire).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('scheduler lock'),
      );
    } finally {
      warn.mockRestore();
      await stopSchedulers(previous);
    }

    const next = new CronScheduler(tmpDir);
    try {
      await next.enableDurable('next');
      expect(JSON.parse(await fs.readFile(lock, 'utf8')).sessionId).toBe(
        'next',
      );
      next.start(fire);
      next.tick(due);
      expect(fire).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: task.id }),
      );
    } finally {
      await stopSchedulers(next);
    }
  });

  it.each([
    ['missed one-shot', false, 3],
    ['recurring catch-up', true, 3],
    ['final fire', true, 48],
  ] as const)(
    'leaves a buffered %s for the new lock owner',
    async (_, recurring, ageHours) => {
      const hour = 60 * 60 * 1000;
      const pending = {
        ...task,
        cron: '0 * * * *',
        recurring,
        createdAt: Date.now() - ageHours * hour,
      };
      const previous = new CronScheduler(tmpDir, 24 * hour);
      const current = new CronScheduler(tmpDir, 24 * hour);
      try {
        await writeCronTasks(tmpDir, [pending]);
        await previous.enableDurable('previous');
        await fs.unlink(getLockFilePath(tmpDir));
        await current.enableDurable('current');

        const staleFire = vi.fn();
        previous.start(staleFire);
        expect(staleFire).not.toHaveBeenCalled();
        expect(await readCronTasks(tmpDir)).toEqual([pending]);

        const fire = vi.fn();
        current.start(fire);
        expect(fire).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: pending.id }),
        );
      } finally {
        await stopSchedulers(previous, current);
      }
    },
  );

  it('migrates before a first delete and advances the existing watermark', async () => {
    await seedLegacy();
    expect(await removeCronTasks(tmpDir, ['test001'])).toBe(1);
    expect(await readCronTasks(tmpDir)).toEqual([]);
    expect(JSON.parse(await fs.readFile(`${file}.deletions`, 'utf8'))).toEqual({
      version: 3,
      incarnation: 'v2',
      evictedThrough: 0,
      historyLost: false,
      watermark: 9,
      entries: [
        ['old', 7],
        ['test001', 9],
      ],
    });
  });

  it('preserves a sidecar even when there is no legacy task file', async () => {
    await fs.writeFile(`${legacy}.deletions`, state);
    expect(await readCronTasks(tmpDir)).toEqual([]);
    expect(await fs.readFile(`${file}.deletions`, 'utf8')).toBe(state);
  });

  it('keeps the durable schedule authoritative even when empty', async () => {
    await writeCronTasks(tmpDir, []);
    await seedLegacy();
    expect(await readCronTasks(tmpDir)).toEqual([]);
    await addCronTask(tmpDir, { ...task, id: 'fresh' });
    expect(await readCronTasks(tmpDir)).toEqual([{ ...task, id: 'fresh' }]);
    await expect(fs.access(`${file}.deletions`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reuses an identical deletion history after an interrupted copy', async () => {
    await seedLegacy();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.deletions`, state);
    expect(await readCronTasks(tmpDir)).toEqual([task]);
    expect(await fs.readFile(`${file}.deletions`, 'utf8')).toBe(state);
    expect(await fs.readdir(path.dirname(legacy))).toEqual([]);
  });

  it('fences restores when a deletion preceded repair of the legacy schedule', async () => {
    await fs.mkdir(legacy);
    await fs.writeFile(`${legacy}.deletions`, state);
    expect(await removeCronTasks(tmpDir, ['x'])).toBe(0);
    const pending = JSON.parse(await fs.readFile(`${file}.deletions`, 'utf8'));
    await fs.rmdir(legacy);
    await fs.writeFile(legacy, raw);
    expect(await readCronTasks(tmpDir)).toEqual([task]);

    const current = JSON.parse(await fs.readFile(`${file}.deletions`, 'utf8'));
    expect(current).toMatchObject({ historyLost: true, entries: [['x', 1]] });
    expect(current.incarnation).not.toBe(pending.incarnation);
    const [saved] = await fs.readdir(path.dirname(legacy));
    expect(saved).toMatch(/\.superseded\.deletions$/);
    expect(
      await fs.readFile(path.join(path.dirname(legacy), saved), 'utf8'),
    ).toBe(state);
  });

  it('keeps newer deletion generations when only the histories remain', async () => {
    await fs.writeFile(`${legacy}.deletions`, state);
    const newer = JSON.stringify({
      version: 2,
      watermark: 10,
      entries: [['old', 10]],
    });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(`${file}.deletions`, newer);
    expect(await readCronTasks(tmpDir)).toEqual([]);
    expect(
      JSON.parse(await fs.readFile(`${file}.deletions`, 'utf8')),
    ).toMatchObject({
      watermark: 10,
      entries: [['old', 10]],
      historyLost: true,
    });
  });

  it.each(['symlink', 'malformed'])(
    'keeps the legacy pair intact when the destination history is %s',
    async (kind) => {
      await seedLegacy();
      const destination = `${file}.deletions`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      if (kind === 'symlink')
        await fs.symlink(`${legacy}.deletions`, destination);
      else await fs.writeFile(destination, '{');
      await expect(readCronTasks(tmpDir)).rejects.toThrow(destination);
      expect(await fs.readFile(legacy, 'utf8')).toBe(raw);
      expect(await fs.readFile(`${legacy}.deletions`, 'utf8')).toBe(state);
      if (kind === 'symlink')
        expect((await fs.lstat(destination)).isSymbolicLink()).toBe(true);
      else expect(await fs.readFile(destination, 'utf8')).toBe('{');
      await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it.each([
    ['newer pair', 3, 3],
    ['schedule tie', 2, 1],
    ['deletion history tie', 1, 2],
    ['both tied', 2, 2],
  ] as const)(
    'sets aside a conflicting legacy pair without reimporting deleted tasks (%s)',
    async (_, scheduleTime, historyTime) => {
      await writeCronTasks(tmpDir, []);
      await seedLegacy();
      await fs.utimes(file, 2, 2);
      await fs.utimes(legacy, scheduleTime, scheduleTime);
      await fs.utimes(`${legacy}.deletions`, historyTime, historyTime);
      await updateCronTasks(tmpDir, (tasks) => tasks);
      expect(await readCronTasks(tmpDir)).toEqual([]);
      const dir = path.dirname(legacy);
      const saved = (await fs.readdir(dir)).find((name) =>
        name.endsWith('.superseded'),
      );
      expect(saved).toBeDefined();
      expect(await fs.readFile(path.join(dir, saved!), 'utf8')).toBe(raw);
      expect(
        await fs.readFile(path.join(dir, `${saved}.deletions`), 'utf8'),
      ).toBe(state);
      await expect(fs.access(legacy)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(`${file}.deletions`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('finishes source cleanup after a crash between publication and unlink', async () => {
    await seedLegacy();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, raw);
    await fs.writeFile(`${file}.deletions`, state);
    await fs.utimes(legacy, 1, 1);
    await fs.utimes(`${legacy}.deletions`, 1, 1);
    expect(await removeCronTasks(tmpDir, [task.id])).toBe(1);
    await fs.unlink(file);
    expect(await readCronTasks(tmpDir)).toEqual([]);
    expect(await fs.readdir(path.dirname(legacy))).toEqual([]);
  });

  it('preserves both sources when the durable file needs repair', async () => {
    await seedLegacy();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'bad json');
    await expect(removeCronTasks(tmpDir, [task.id])).rejects.toThrow(
      /Malformed JSON/,
    );
    expect(await fs.readFile(legacy, 'utf8')).toBe(raw);
    expect(await fs.readFile(`${legacy}.deletions`, 'utf8')).toBe(state);
  });

  it('does not overwrite a new writer or release its lock after replacement', async () => {
    await writeCronTasks(tmpDir, [task]);
    const lock = `${legacy}.lock`;
    const replacement = `${process.pid}:${randomUUID()}`;
    const newer = [{ ...task, id: 'other' }];
    await expect(
      updateCronTasks(
        tmpDir,
        () => {
          writeFileSync(lock, replacement);
          writeFileSync(file, JSON.stringify(newer));
          return [];
        },
        { deletionIds: [task.id] },
      ),
    ).rejects.toThrow(/lost.*lock/i);
    expect(await readCronTasks(tmpDir)).toEqual(newer);
    expect(await fs.readFile(lock, 'utf8')).toBe(replacement);
    await expect(fs.stat(`${file}.deletions`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('can update on an inode-zero volume without following unverifiable legacy files', async () => {
    await seedLegacy();
    await fs.utimes(legacy, 1, 1);
    await fs.utimes(`${legacy}.deletions`, 1, 1);
    vi.stubEnv('QWEN_RUNTIME_DIR', tmpDir);
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const volume = {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
        lstatSync: (path: PathLike) =>
          Object.assign(actual.lstatSync(path), { ino: 0 }),
        promises: {
          ...actual.promises,
          lstat: async (filePath: PathLike) => {
            const stat = await actual.promises.lstat(filePath);
            // Only tmp is on an inode-zero volume. The published file can be verified.
            return filePath === legacy ? Object.assign(stat, { ino: 0 }) : stat;
          },
        },
      };
      return { ...volume, default: volume };
    });
    try {
      const cron = await import('./cronTasksFile.js');
      expect(await cron.readCronTasks(tmpDir)).toEqual([]);
      const fresh = { ...task, id: 'new' };
      await cron.updateCronTasks(tmpDir, () => [fresh]);
      await cron.updateCronTasks(tmpDir, (tasks) => tasks);
      expect(await cron.readCronTasks(tmpDir)).toEqual([fresh]);
      await expect(fs.access(`${legacy}.lock`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await fs.readFile(legacy, 'utf8')).toBe(raw);
      expect(await fs.readFile(`${legacy}.deletions`, 'utf8')).toBe(state);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  it('leaves a legacy symlink and its target intact when deleting a migrated task', async () => {
    await writeCronTasks(tmpDir, [task]);
    const other = path.join(tmpDir, 'other.json');
    await fs.writeFile(other, 'keep');
    await fs.symlink(other, legacy);
    expect((await fs.lstat(legacy)).isSymbolicLink()).toBe(true);
    expect(await removeCronTasks(tmpDir, ['test001'])).toBe(1);
    expect((await fs.lstat(legacy)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(other, 'utf8')).toBe('keep');
    expect(await readCronTasks(tmpDir)).toEqual([]);
  });

  it('leaves a malformed legacy schedule available for repair', async () => {
    await fs.writeFile(legacy, 'bad json');
    await expect(addCronTask(tmpDir, task)).rejects.toThrow(/Malformed JSON/);
    expect(await fs.readFile(legacy, 'utf8')).toBe('bad json');
    await expect(fs.access(file)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  async function expectMigrationToStop() {
    const closed = new Error('generation closed');
    await expect(
      updateCronTasks(tmpDir, (tasks) => tasks, {
        assertCanCommit: () => {
          throw closed;
        },
      }),
    ).rejects.toBe(closed);
    expect(await fs.readFile(legacy, 'utf8')).toBe(raw);
  }

  it('honors the runtime commit guard during migration', async () => {
    await fs.writeFile(legacy, raw);
    await expectMigrationToStop();
    await expect(fs.access(file)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['schedule', 'deletion history'])(
    'keeps both sources if the runtime closes after publishing the %s',
    async (published) => {
      await seedLegacy();
      await fs.mkdir(path.dirname(file), { recursive: true });
      if (published === 'schedule') await fs.writeFile(file, raw);
      else await fs.writeFile(`${file}.deletions`, state);
      await expectMigrationToStop();
      expect(await fs.readFile(`${legacy}.deletions`, 'utf8')).toBe(state);
    },
  );

  it.each(['schedule', 'deletion history', 'paired deletion history'])(
    'skips an unsafe %s without locking or repeating warnings, then picks up a repair',
    async (kind) => {
      const source = kind === 'schedule' ? legacy : `${legacy}.deletions`;
      if (kind === 'paired deletion history') await fs.writeFile(legacy, raw);
      const target = path.join(tmpDir, 'target');
      await fs.writeFile(target, raw);
      await fs.symlink(target, source);
      // An update would reclaim this stale lock. A plain read should leave it alone.
      const lock = `${legacy}.lock`;
      await fs.writeFile(lock, 'stale');
      await fs.utimes(lock, 1, 1);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await readCronTasks(tmpDir)).toEqual([]);
        expect(await readCronTasks(tmpDir)).toEqual([]);
        expect(warn).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(source),
        );
        expect(await fs.readFile(lock, 'utf8')).toBe('stale');
      } finally {
        warn.mockRestore();
      }
      await fs.unlink(source);
      if (kind === 'paired deletion history') await fs.writeFile(source, state);
      else await seedLegacy();
      expect(await readCronTasks(tmpDir)).toEqual([task]);
      expect(await fs.readFile(`${file}.deletions`, 'utf8')).toBe(state);
    },
  );

  it('leaves an unsafe source in tmp without blocking reads and writes', async () => {
    const outside = path.join(tmpDir, 'other.json');
    await fs.writeFile(outside, JSON.stringify([task]));
    await fs.symlink(outside, legacy);
    await fs.writeFile(`${legacy}.deletions`, state);
    expect(await readCronTasks(tmpDir)).toEqual([]);
    const fresh = { ...task, id: 'fresh' };
    await addCronTask(tmpDir, fresh);
    expect(await readCronTasks(tmpDir)).toEqual([fresh]);
    expect((await fs.lstat(legacy)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(outside, 'utf8')).toBe(raw);
    expect(await fs.readFile(`${legacy}.deletions`, 'utf8')).toBe(state);
  });

  it('blocks writes until a readable legacy schedule can migrate with its history', async () => {
    const history = `${legacy}.deletions`;
    const target = path.join(tmpDir, 'history');
    await fs.writeFile(legacy, raw);
    await fs.writeFile(target, state);
    await fs.symlink(target, history);
    const fresh = { ...task, id: 'fresh' };
    await expect(addCronTask(tmpDir, fresh)).rejects.toThrow(history);
    await expect(writeCronTasks(tmpDir, [])).rejects.toThrow(history);
    expect(await fs.readFile(legacy, 'utf8')).toBe(raw);
    expect((await fs.lstat(history)).isSymbolicLink()).toBe(true);
    await expect(fs.access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(`${file}.deletions`)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await fs.unlink(history);
    await fs.rename(target, history);
    await addCronTask(tmpDir, fresh);
    expect(await readCronTasks(tmpDir)).toEqual([task, fresh]);
    expect(await fs.readFile(`${file}.deletions`, 'utf8')).toBe(state);
    expect(await fs.readdir(path.dirname(legacy))).toEqual([]);
  });

  it('leaves a symlinked deletion file available for repair', async () => {
    const other = path.join(tmpDir, 'history');
    await fs.writeFile(other, state);
    await fs.symlink(other, `${legacy}.deletions`);
    expect(await readCronTasks(tmpDir)).toEqual([]);
    await addCronTask(tmpDir, task);
    expect(await readCronTasks(tmpDir)).toEqual([task]);
    expect((await fs.lstat(`${legacy}.deletions`)).isSymbolicLink()).toBe(true);
    await expect(fs.access(`${file}.deletions`)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('skips a non-regular legacy entry even on subsequent updates', async () => {
    await fs.mkdir(legacy);
    await addCronTask(tmpDir, task);
    await removeCronTasks(tmpDir, [task.id]);
    expect(await readCronTasks(tmpDir)).toEqual([]);
    expect((await fs.lstat(legacy)).isDirectory()).toBe(true);
  });
});
