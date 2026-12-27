/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DirectoryBackupStorage } from './directory.js';
import { BackupService } from './engine.js';
import { loadOwnerBackupTargets } from './owner-config.js';
import { createBackupScheduler, protectedBackupRoots } from './targets.js';

describe.skipIf(!process.geteuid)('private owner schedules', () => {
  let base: string;
  let file: string;
  let home: string;
  let keyFile: string;
  let directory: string;
  const repositoryId = 'a'.repeat(32);
  const key = Buffer.alloc(32, 42);
  const privateMode = { mode: 0o600 };
  const target = () => ({
    type: 'directory',
    id: 'disk',
    name: 'Disk',
    intervalMinutes: 1,
    directory,
    repositoryId,
    keyFile,
  });
  beforeEach(async () => {
    base = await mkdtemp(join(await realpath(tmpdir()), 'owner-backup-'));
    home = join(base, 'data');
    directory = join(base, 'repo');
    keyFile = join(base, 'key');
    file = join(base, 'config');
    await mkdir(home);
    await mkdir(directory);
    await writeFile(keyFile, key, privateMode);
    await writeFile(file, JSON.stringify({ targets: [target()] }), privateMode);
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('follows the user memory root but excludes private files and repositories there', async () => {
    const memory = join(base, 'external');
    const link = join(home, 'memories');
    await mkdir(memory);
    await symlink(memory, link);
    await writeFile(join(memory, '.topic.md'), 'linked');
    await symlink(keyFile, join(memory, 'skip.md'));
    const roots = { qwenHome: home, runtimeRoot: home };
    const excluded = protectedBackupRoots(roots);
    const config = join(memory, 'config');
    await writeFile(
      config,
      JSON.stringify({ targets: [target()] }),
      privateMode,
    );
    await expect(loadOwnerBackupTargets(config, excluded)).rejects.toThrow();
    const storage = await DirectoryBackupStorage.create({
      directory,
      repositoryId,
      protectedRoots: [home],
    });
    const service = await BackupService.initialize(storage, repositoryId, key);
    const [disk] = await loadOwnerBackupTargets(file, excluded);
    const scheduler = createBackupScheduler([disk], roots);
    scheduler.start();
    scheduler.run('disk');
    await scheduler.close();
    const [snapshot] = await service.list();
    expect(await service.restore(snapshot.snapshotId)).toEqual([
      {
        source: 'user-memory',
        path: 'memories/.topic.md',
        data: Buffer.from('linked'),
      },
    ]);
    await rm(link);
    await symlink(directory, link);
    await expect(
      DirectoryBackupStorage.open({
        directory,
        repositoryId,
        protectedRoots: excluded,
      }),
    ).rejects.toThrow(/overlaps/);
  });

  it('publishes on the timer only after the correct key is supplied, then rejects changed permissions', async () => {
    const storage = await DirectoryBackupStorage.create({
      directory,
      repositoryId,
      protectedRoots: [home],
    });
    const service = await BackupService.initialize(storage, repositoryId, key);
    await writeFile(join(home, 'QWEN.md'), 'fixture');
    const targets = await loadOwnerBackupTargets(file, [home]);
    const scheduler = createBackupScheduler(targets, {
      qwenHome: home,
      runtimeRoot: home,
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      scheduler.start();
      for (const status of ['failed', 'idle', 'failed']) {
        if (status === 'idle') await writeFile(keyFile, key);
        else if (scheduler.list()[0].lastSuccessAt) await chmod(keyFile, 0o644);
        else await writeFile(keyFile, Buffer.alloc(32));
        vi.advanceTimersByTime(60000);
        expect(scheduler.list()[0].status).toBe('running');
        await vi.waitFor(() => expect(scheduler.list()[0].status).toBe(status));
      }
    } finally {
      await scheduler.close();
      vi.useRealTimers();
    }
    const snapshots = await service.list();
    expect(snapshots).toHaveLength(1);
    expect(
      (await service.restore(snapshots[0].snapshotId))[0].data.toString(),
    ).toBe('fixture');
    expect(JSON.stringify(scheduler.list())).not.toContain(base);
  });

  it('warns without publishing when ordinary data shrinks unexpectedly', async () => {
    const storage = await DirectoryBackupStorage.create({
      directory,
      repositoryId,
      protectedRoots: [home],
    });
    const service = await BackupService.initialize(storage, repositoryId, key);
    const warn = vi.fn();
    const scheduler = createBackupScheduler(
      await loadOwnerBackupTargets(file, [home]),
      { qwenHome: home, runtimeRoot: home },
      warn,
    );
    scheduler.start();
    try {
      for (const text of ['synthetic fixture', 'x']) {
        await writeFile(join(home, 'QWEN.md'), text);
        expect(scheduler.run('disk')).toBe('accepted');
        await vi.waitFor(() =>
          expect(scheduler.list()[0].status).not.toBe('running'),
        );
      }
    } finally {
      await scheduler.close();
    }
    expect(warn.mock.calls).toEqual([['disk', 'Possible backup source loss']]);
    expect(await service.list()).toHaveLength(1);
  });

  it('rejects workspace or linked config, loose permissions, relative paths and inline secrets', async () => {
    const alias = join(base, 'alias');
    await symlink(file, alias);
    for (const path of [alias, 'relative', file]) {
      await expect(
        loadOwnerBackupTargets(path, path === file ? [base] : []),
      ).rejects.toThrow(/backup-config/);
    }
    await chmod(file, 0o644);
    await expect(loadOwnerBackupTargets(file, [])).rejects.toThrow(
      /backup-config/,
    );
    await chmod(file, 0o600);
    for (const extra of [
      { keyFile: 'relative' },
      { key: 'synthetic' },
      { type: 'oss' },
    ]) {
      await writeFile(
        file,
        JSON.stringify({ targets: [{ ...target(), ...extra }] }),
      );
      await expect(loadOwnerBackupTargets(file, [])).rejects.toThrow(
        /^Invalid or inaccessible private --backup-config file$/,
      );
    }
  });

  it('rejects keys in source or destination trees and rechecks links', async () => {
    const [disk] = await loadOwnerBackupTargets(file, [home]);
    await link(keyFile, join(base, 'linked'));
    await expect(disk.loadRecoveryKey()).rejects.toThrow();
    for (const dir of [home, directory]) {
      const inside = join(dir, 'private');
      await writeFile(inside, key, privateMode);
      await writeFile(
        file,
        JSON.stringify({ targets: [{ ...target(), keyFile: inside }] }),
      );
      const [bad] = await loadOwnerBackupTargets(file, [home]);
      await expect(bad.loadRecoveryKey()).rejects.toThrow();
    }
  });
});
