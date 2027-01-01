/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it, expect, onTestFinished, vi } from 'vitest';
import yargs from 'yargs';
import {
  DirectoryBackupStorage,
  repositoryRoot,
} from '@qwen-code/serve/backup/directory.js';
import {
  repository,
  runBackup,
  setupBackup,
} from '../test-utils/backup-fixture.js';
import { backupCommand } from './backup.js';

async function fixture() {
  const previous = process.exitCode;
  onTestFinished(() => {
    process.exitCode = previous;
  });
  const { root, target, key } = await setupBackup();
  await runBackup(key, 'init', '--to', target);
  return {
    root,
    target,
    key,
    create: () => runBackup(key, 'create', '--to', target),
    status: () => runBackup(key, 'status', '--from', target),
  };
}

it('distinguishes empty, partial and entirely unreadable repositories', async () => {
  const { create, status, target } = await fixture();
  expect(await status()).toEqual({
    verification: 'manifests-only',
    targets: [{ status: 'empty', snapshotCount: 0 }],
  });
  expect(process.exitCode).toBe(1);
  process.exitCode = 0;
  const first = await create();
  const second = await create();
  const get = vi.spyOn(DirectoryBackupStorage.prototype, 'get');
  expect(await status()).toMatchObject({
    targets: [
      {
        status: 'available',
        snapshotCount: 2,
        latest: { snapshotId: second.snapshotId, createdAt: second.createdAt },
      },
    ],
  });
  expect(process.exitCode).toBe(0);
  const corrupt = (id: string) =>
    writeFile(
      join(repositoryRoot(target, repository), 'snapshots', `${id}.enc`),
      'broken',
    );
  await corrupt(second.snapshotId);
  expect(await status()).toMatchObject({
    targets: [
      {
        status: 'incomplete',
        snapshotCount: 1,
        latest: { snapshotId: first.snapshotId },
      },
    ],
  });
  expect(process.exitCode).toBe(1);
  await corrupt(first.snapshotId);
  expect(await status()).toEqual({
    verification: 'manifests-only',
    targets: [{ status: 'unavailable' }],
  });
  expect(get.mock.calls.some(([key]) => key.startsWith('objects/'))).toBe(
    false,
  );
});

it.skipIf(!process.geteuid)(
  'isolates private targets and infers age only from authenticated timestamps',
  async () => {
    const { root, target, key, create } = await fixture();
    const { snapshotId, createdAt } = await create();
    const config = join(root, 'private-config');
    const good = {
      id: 'second',
      name: 'secret',
      type: 'directory',
      directory: target,
      repositoryId: repository,
      keyFile: key,
      intervalMinutes: 1,
    };
    await writeFile(
      config,
      JSON.stringify({
        targets: [
          { ...good, id: 'first', keyFile: join(root, 'missing') },
          good,
        ],
      }),
      { mode: 0o600 },
    );
    let output = '';
    vi.mocked(process.stdout.write).mockImplementation(
      (chunk, _encoding, callback) => {
        output += String(chunk);
        callback?.();
        return true;
      },
    );
    const query = async (...args: string[]) => {
      output = '';
      await yargs(['backup', 'status', '--backup-config', config, ...args])
        .command(backupCommand)
        .exitProcess(false)
        .fail((message, error) => {
          throw error ?? new Error(message);
        })
        .parseAsync();
      return JSON.parse(output);
    };
    const now = vi
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse(createdAt) + 60_000);
    expect(await query()).toEqual({
      verification: 'manifests-only',
      targets: [
        { status: 'unavailable' },
        {
          status: 'fresh',
          intervalMinutes: 1,
          snapshotCount: 1,
          latest: { snapshotId, createdAt, ageSeconds: 60 },
        },
      ],
    });
    expect(process.exitCode).toBe(1);
    now.mockReturnValue(Date.parse(createdAt) + 60_001);
    expect((await query()).targets[1].status).toBe('stale');
    now.mockReturnValue(Date.parse(createdAt) - 1);
    expect((await query()).targets[1]).toMatchObject({
      status: 'incomplete',
      latest: { ageSeconds: null },
    });
    await expect(query('--from', target)).rejects.toThrow(/mutually exclusive/);
    await chmod(config, 0o644);
    await expect(query()).rejects.toThrow(
      /^Cannot load private --backup-config$/,
    );
  },
);
