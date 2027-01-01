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
import {
  createBackupScheduler,
  openBackupTarget,
  protectedBackupRoots,
} from './targets.js';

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
  loadRecoveryKey: async () => Buffer.from(key),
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
  vi.unstubAllGlobals();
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

it('forwards includeSessions and signal through createStream', async () => {
  const options = {
    directory,
    repositoryId: target.repositoryId,
    protectedRoots: protectedBackupRoots(roots),
  };
  const storage = await DirectoryBackupStorage.create(options);
  await BackupService.initialize(storage, target.repositoryId, key);
  const createStream = vi.spyOn(BackupService.prototype, 'createStream');
  try {
    const disk = {
      ...target,
      type: 'directory' as const,
      directory,
      includeSessions: true,
    };
    const scheduler = createBackupScheduler([disk], roots);
    scheduler.start();
    scheduler.run('local');
    await vi.waitFor(() => expect(createStream).toHaveBeenCalledOnce());
    expect(streamBackupFiles).toHaveBeenCalledWith(
      expect.objectContaining({ includeSessions: true }),
    );
    expect(createStream).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        includeSessions: true,
        protectAgainstLoss: true,
        signal: expect.any(AbortSignal),
      }),
    );
    await scheduler.close();
  } finally {
    createStream.mockRestore();
  }
});

it('cancels an in-flight stream through close and warns with Backup cancelled', async () => {
  const options = {
    directory,
    repositoryId: target.repositoryId,
    protectedRoots: protectedBackupRoots(roots),
  };
  const storage = await DirectoryBackupStorage.create(options);
  await BackupService.initialize(storage, target.repositoryId, key);
  const warn = vi.fn();
  const disk = { ...target, type: 'directory' as const, directory };
  const createStream = vi
    .spyOn(BackupService.prototype, 'createStream')
    .mockImplementationOnce(async (_files, options) => {
      await new Promise<void>((resolve) => {
        options?.signal?.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      options?.signal?.throwIfAborted();
      throw new Error('unreachable');
    });
  try {
    const scheduler = createBackupScheduler([disk], roots, warn);
    scheduler.start();
    scheduler.run('local');
    await vi.waitFor(() => expect(createStream).toHaveBeenCalledTimes(1));
    await scheduler.close();
    expect(warn).toHaveBeenCalledWith('local', 'Backup cancelled');
    expect(scheduler.list()[0].status).toBe('failed');
  } finally {
    createStream.mockRestore();
  }
});

it('merges per-request transport timeout signals with scheduler cancellation', async () => {
  const requestController = new AbortController();
  const timeoutSpy = vi
    .spyOn(AbortSignal, 'timeout')
    .mockReturnValue(requestController.signal);
  let fetchSignal: AbortSignal | null | undefined;
  const transport = vi.fn(
    (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        fetchSignal = init?.signal;
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('transport aborted')),
          { once: true },
        );
      }),
  );
  vi.stubGlobal('fetch', transport);
  const warn = vi.fn();
  try {
    const scheduler = createBackupScheduler(
      [
        {
          id: 'cloud',
          name: 'Cloud',
          intervalMinutes: 5,
          type: 'oss',
          bucket: 'synthetic-bucket',
          region: 'cn-hangzhou',
          prefix: 'daily',
          repositoryId: target.repositoryId,
          loadRecoveryKey: async () => Buffer.from(key),
          loadCredentials: async () => ({
            accessKeyId: 'id',
            accessKeySecret: 'secret',
            securityToken: 'token',
          }),
        },
      ],
      roots,
      warn,
    );
    scheduler.start();
    expect(scheduler.run('cloud')).toBe('accepted');
    await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
    expect(scheduler.list()[0].status).toBe('running');
    requestController.abort();
    await vi.waitFor(() => expect(scheduler.list()[0].status).toBe('failed'));
    expect(fetchSignal?.aborted).toBe(true);
    expect(warn.mock.calls).toEqual([['cloud', 'Backup failed']]);
    await scheduler.close();
  } finally {
    timeoutSpy.mockRestore();
  }
});

it('protects memories under a distinct memoryRoot from repository overlap', async () => {
  const memoryRoot = path.join(base, 'memory-base');
  await mkdir(path.join(memoryRoot, 'memories'), { recursive: true });
  const protectedList = protectedBackupRoots({
    qwenHome: roots.qwenHome,
    runtimeRoot: roots.runtimeRoot,
    memoryRoot,
  });
  expect(protectedList).toContain(path.join(memoryRoot, 'memories'));
  await expect(
    DirectoryBackupStorage.open({
      directory: path.join(memoryRoot, 'memories'),
      repositoryId: target.repositoryId,
      protectedRoots: protectedList,
    }),
  ).rejects.toThrow(/overlaps/);
});

it('merges scheduler cancellation into openBackupTarget requests that carry a per-request signal', async () => {
  const controller = new AbortController();
  let fetchSignal: AbortSignal | null | undefined;
  const transport = vi.fn(
    (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        fetchSignal = init?.signal;
        init?.signal?.addEventListener(
          'abort',
          () => reject(new Error('transport aborted')),
          { once: true },
        );
      }),
  );
  vi.stubGlobal('fetch', transport);
  const opening = openBackupTarget(
    {
      ...target,
      type: 'oss',
      bucket: 'synthetic-bucket',
      region: 'cn-hangzhou',
      prefix: 'daily',
      loadCredentials: async () => ({
        accessKeyId: 'id',
        accessKeySecret: 'secret',
        securityToken: 'token',
      }),
    },
    [],
    controller.signal,
  );
  await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
  expect(fetchSignal).toBeDefined();
  expect(fetchSignal?.aborted).toBe(false);
  controller.abort();
  await vi.waitFor(() => expect(fetchSignal?.aborted).toBe(true), {
    timeout: 1000,
  });
  await expect(opening).rejects.toThrow('transport aborted');
});

it('zeroes loaded recovery keys after opening a target on success and failure', async () => {
  const options = {
    directory,
    repositoryId: target.repositoryId,
    protectedRoots: Object.values(roots),
  };
  const storage = await DirectoryBackupStorage.create(options);
  await BackupService.initialize(storage, target.repositoryId, key);

  const directKey = Buffer.from(key);
  await openBackupTarget(
    {
      ...target,
      type: 'directory',
      directory,
      loadRecoveryKey: async () => directKey,
    },
    options.protectedRoots,
  );
  expect(directKey.every((byte) => byte === 0)).toBe(true);

  const wrongKey = Buffer.alloc(32, 9);
  await expect(
    openBackupTarget(
      {
        ...target,
        type: 'directory',
        directory,
        loadRecoveryKey: async () => wrongKey,
      },
      options.protectedRoots,
    ),
  ).rejects.toThrow();
  expect(wrongKey.every((byte) => byte === 0)).toBe(true);

  const scheduledKey = Buffer.from(key);
  const scheduler = createBackupScheduler(
    [
      {
        ...target,
        type: 'directory',
        directory,
        loadRecoveryKey: async () => scheduledKey,
      },
    ],
    roots,
  );
  scheduler.start();
  scheduler.run('local');
  await scheduler.close();
  expect(scheduler.list()[0].status).toBe('idle');
  expect(scheduledKey.every((byte) => byte === 0)).toBe(true);
});
