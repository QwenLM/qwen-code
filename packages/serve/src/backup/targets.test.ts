/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, realpath, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DirectoryBackupStorage } from './directory.js';
import { BackupService } from './engine.js';
import { streamBackupFiles } from './sources.js';
import { createBackupScheduler } from './targets.js';

vi.mock(import('./sources.js'), async (original) => ({
  ...(await original()),
  streamBackupFiles: vi.fn(),
}));
const key = Buffer.alloc(32, 7);
const target = {
  id: 'local',
  name: 'Local',
  intervalMinutes: 5,
  repositoryId: 'b'.repeat(32),
  loadRecoveryKey: async () => key,
};
const files = [
  { source: 'global', path: 'QWEN.md', data: Buffer.from('synthetic') },
];
let base: string;
let directory: string;
let roots: { qwenHome: string; runtimeRoot: string; managedRoot: string };

beforeEach(async () => {
  base = await mkdtemp(path.join(await realpath(tmpdir()), 'backup-targets-'));
  directory = path.join(base, 'destination');
  await mkdir(directory);
  roots = {
    qwenHome: path.join(base, 'home'),
    runtimeRoot: path.join(base, 'runtime'),
    managedRoot: path.join(base, 'managed'),
  };
  vi.mocked(streamBackupFiles).mockImplementation(async function* () {
    for (const { source, path, data } of files) {
      yield {
        source,
        path,
        size: data.length,
        chunks: (async function* () {
          yield data;
        })(),
      };
    }
  });
});

afterEach(async () => {
  vi.clearAllMocks();
  await rm(base, { recursive: true, force: true });
});

it('opens an initialized repository, collects only pinned roots and publishes a readable snapshot', async () => {
  const options = {
    directory,
    repositoryId: target.repositoryId,
    protectedRoots: Object.values(roots),
  };
  const storage = await DirectoryBackupStorage.create(options);
  await BackupService.initialize(storage, target.repositoryId, key);
  const scheduler = createBackupScheduler(
    [{ ...target, type: 'directory', directory }],
    {
      ...roots,
      memoryRoot: path.join(base, 'memory'),
      sessionRoot: path.join(base, 'sessions'),
    },
    undefined,
    [' QWEN.md ', ' ', 'CUSTOM.MD'],
  );
  scheduler.start();
  expect(scheduler.run('local')).toBe('accepted');
  await scheduler.close();
  expect(streamBackupFiles).toHaveBeenCalledWith({
    qwenHome: roots.qwenHome,
    runtimeRoot: roots.runtimeRoot,
    memoryRoot: path.join(base, 'memory'),
    sessionRoot: path.join(base, 'sessions'),
    contextFileNames: ['QWEN.md', 'CUSTOM.MD'],
  });
  const service = await BackupService.open(
    await DirectoryBackupStorage.open(options),
    target.repositoryId,
    key,
  );
  const snapshots = await service.list();
  expect(snapshots).toHaveLength(1);
  expect(await service.restore(snapshots[0].snapshotId)).toEqual(files);
});

it.each(['../outside.md', 'notes.txt'])(
  'rejects a mixed context list containing %s before scheduling',
  (invalid) => {
    expect(() =>
      createBackupScheduler(
        [{ ...target, type: 'directory', directory }],
        roots,
        undefined,
        ['QWEN.md', invalid],
      ),
    ).toThrow(/context.fileName/);
  },
);

it('never initializes an empty destination or collects before repository authentication', async () => {
  const scheduler = createBackupScheduler(
    [{ ...target, type: 'directory', directory }],
    roots,
  );
  scheduler.start();
  scheduler.run('local');
  await scheduler.close();
  expect(scheduler.list()[0].status).toBe('failed');
  expect(streamBackupFiles).not.toHaveBeenCalled();
  expect(await readdir(directory)).toEqual([]);
});

it('isolates a wrong recovery key and rejects overlap with custom roots', async () => {
  const options = {
    directory,
    repositoryId: target.repositoryId,
    protectedRoots: Object.values(roots),
  };
  const storage = await DirectoryBackupStorage.create(options);
  await BackupService.initialize(storage, target.repositoryId, key);
  const disk = { ...target, type: 'directory' as const, directory };
  for (const root of [
    'managedRoot',
    'runtimeRoot',
    'sessionRoot',
    'memoryRoot',
    'qwenHome',
  ]) {
    const scheduler = createBackupScheduler([disk], {
      ...roots,
      [root]: directory,
    });
    scheduler.start();
    scheduler.run('local');
    await scheduler.close();
    expect(scheduler.list()[0].status).toBe('failed');
  }
  expect(streamBackupFiles).not.toHaveBeenCalled();
  const scheduler = createBackupScheduler(
    [
      { ...disk, id: 'wrong', loadRecoveryKey: async () => Buffer.alloc(32) },
      disk,
    ],
    roots,
  );
  scheduler.start();
  scheduler.run('wrong');
  scheduler.run('local');
  await scheduler.close();
  expect(scheduler.list().map(({ status }) => status)).toEqual([
    'failed',
    'idle',
  ]);
  expect(streamBackupFiles).toHaveBeenCalledOnce();
});
