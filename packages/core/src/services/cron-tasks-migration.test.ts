/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { getProjectHash } from '../utils/paths.js';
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
    const observed = vi.fn();
    await updateCronTasks(tmpDir, (tasks) => tasks, {
      observeDeletionIds: ['old'],
      onDeletionGenerations: observed,
    });
    expect(observed).toHaveBeenCalledWith(new Map([['old', 7]]), history);
    expect(await fs.readdir(path.dirname(legacy))).toEqual([]);
  });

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

  it('ignores a stale symlink loop in tmp when deleting a migrated task', async () => {
    await writeCronTasks(tmpDir, [task]);
    await fs.symlink(legacy, legacy);
    expect(await removeCronTasks(tmpDir, ['test001'])).toBe(1);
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

  it('honors the runtime commit guard during migration', async () => {
    await fs.writeFile(legacy, raw);
    const closed = new Error('generation closed');
    await expect(
      updateCronTasks(tmpDir, () => [], {
        assertCanCommit: () => {
          throw closed;
        },
      }),
    ).rejects.toBe(closed);
    expect(await fs.readFile(legacy, 'utf8')).toBe(raw);
    await expect(fs.access(file)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('declines to import a symlink from tmp', async () => {
    const outside = path.join(tmpDir, 'other.json');
    await fs.writeFile(outside, JSON.stringify([task]));
    await fs.symlink(outside, legacy);
    await expect(readCronTasks(tmpDir)).rejects.toMatchObject({
      code: 'ELOOP',
    });
    expect((await fs.lstat(legacy)).isSymbolicLink()).toBe(true);
  });
});
