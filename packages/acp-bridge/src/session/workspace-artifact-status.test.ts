/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as noFollow from '@qwen-code/qwen-code-core/noFollowOpen';
import { getWorkspaceStatus } from './workspace-artifact-status.js';

describe('getWorkspaceStatus identity checks', () => {
  let workspace: string;
  let file: string;

  beforeEach(async () => {
    workspace = await fs.realpath(
      await fs.mkdtemp(path.join(tmpdir(), 'workspace-status-')),
    );
    file = path.join(workspace, 'artifact.txt');
    await fs.writeFile(file, 'hello');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(workspace, { recursive: true, force: true });
  });

  const status = () =>
    getWorkspaceStatus('artifact.txt', Promise.resolve(workspace), undefined, {
      hashContent: false,
      rejectSymlinks: false,
    });

  function perturbStats(perturb: { dev?: bigint; ino?: bigint }) {
    const realLstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation((async (
      target: Parameters<typeof fs.lstat>[0],
      opts?: Parameters<typeof fs.lstat>[1],
    ) => {
      const stats = await realLstat(target, opts as { bigint: true });
      if (String(target) === file && opts?.bigint) {
        return Object.assign(
          Object.create(Object.getPrototypeOf(stats)),
          stats,
          perturb,
        );
      }
      return stats;
    }) as typeof fs.lstat);
  }

  it('reports available when path lstat reports dev 0 (Windows shape)', async () => {
    // Windows path-based lstat reports dev 0 while the handle reports the
    // volume serial (#21828); the shared predicate must not call that an
    // escape.
    perturbStats({ dev: 0n });
    await expect(status()).resolves.toMatchObject({ status: 'available' });
  });

  it('does not flag an escape on an inode-0 volume', async () => {
    // FAT/exFAT/SMB-style volumes report ino 0 on both sides. Identity is
    // unverifiable, so fail closed like a missing artifact, but do not
    // claim a symlink escape that was not observed.
    perturbStats({ ino: 0n });
    const realOpen = noFollow.openNoFollow.bind(noFollow);
    vi.spyOn(noFollow, 'openNoFollow').mockImplementation(async (target) => {
      const handle = await realOpen(target);
      const realStat = handle.stat.bind(handle);
      handle.stat = (async (opts?: { bigint?: boolean }) => {
        const stats = await realStat(opts as { bigint: true });
        return opts?.bigint
          ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, {
              ino: 0n,
            })
          : stats;
      }) as typeof handle.stat;
      return handle;
    });

    const result = await status();
    expect(result.status).toBe('missing');
    expect(result.escaped).toBeFalsy();
  });
});
