/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  swap: null as null | (() => Promise<void>),
  beforeOpen: null as null | ((file: string) => Promise<void>),
}));

vi.mock('../no-follow-open.js', async (original) => {
  const actual = await original<typeof import('../no-follow-open.js')>();
  return {
    ...actual,
    openNoFollowRegularFileForRead: async (file: string) => {
      if (hooks.beforeOpen) await hooks.beforeOpen(file);
      return actual.openNoFollowRegularFileForRead(file);
    },
  };
});

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      const result = await actual.realpath(...args);
      if (hooks.swap) {
        const swap = hooks.swap;
        hooks.swap = null;
        await swap();
      }
      return result;
    },
  };
});

import { loadOwnerBackupTargets } from './owner-config.js';

afterEach(() => {
  hooks.swap = null;
  hooks.beforeOpen = null;
});

describe.skipIf(!process.geteuid)('owner config parent-swap race', () => {
  it('rejects a config whose parent is replaced with a symlink after realpath validation', async () => {
    const base = await mkdtemp(
      path.join(await realpath(tmpdir()), 'owner-swap-'),
    );
    try {
      const originalParent = path.join(base, 'private');
      const evilDir = path.join(base, 'excluded-workspace');
      await mkdir(originalParent);
      await mkdir(evilDir);
      const makeCfg = (id: string) =>
        JSON.stringify({
          targets: [
            {
              type: 'directory',
              id,
              name: 'Disk',
              intervalMinutes: 1,
              directory: path.join(base, 'repo'),
              repositoryId: 'a'.repeat(32),
              keyFile: path.join(base, 'key'),
            },
          ],
        });
      await writeFile(
        path.join(originalParent, 'config.json'),
        makeCfg('good'),
        {
          mode: 0o600,
        },
      );
      await writeFile(path.join(evilDir, 'config.json'), makeCfg('evil'), {
        mode: 0o600,
      });
      const file = path.join(originalParent, 'config.json');
      hooks.swap = async () => {
        await rename(originalParent, path.join(base, 'moved-away'));
        await symlink(evilDir, originalParent);
      };
      await expect(loadOwnerBackupTargets(file, [evilDir])).rejects.toThrow(
        /^Invalid or inaccessible private --backup-config file: /,
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('rejects a lazy key replaced at the same path between pre-open stat and open', async () => {
    const base = await mkdtemp(
      path.join(await realpath(tmpdir()), 'owner-leaf-swap-'),
    );
    try {
      const keyFile = path.join(base, 'key');
      const configFile = path.join(base, 'config');
      await writeFile(keyFile, Buffer.alloc(32, 1), { mode: 0o600 });
      await writeFile(
        configFile,
        JSON.stringify({
          targets: [
            {
              type: 'directory',
              id: 'disk',
              name: 'Disk',
              intervalMinutes: 1,
              directory: path.join(base, 'repo'),
              repositoryId: 'a'.repeat(32),
              keyFile,
            },
          ],
        }),
        { mode: 0o600 },
      );
      const [disk] = await loadOwnerBackupTargets(configFile, []);
      const moved = path.join(base, 'original-key');
      hooks.beforeOpen = async (file) => {
        if (file !== keyFile) return;
        hooks.beforeOpen = null;
        await rename(keyFile, moved);
        await writeFile(keyFile, Buffer.alloc(32, 2), { mode: 0o600 });
      };
      await expect(disk.loadRecoveryKey()).rejects.toMatchObject({
        message:
          'Cannot read private backup recovery key: Invalid private file identity, permissions or size',
        cause: {
          message: 'Invalid private file identity, permissions or size',
        },
      });
      expect(await readFile(moved)).toEqual(Buffer.alloc(32, 1));
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
