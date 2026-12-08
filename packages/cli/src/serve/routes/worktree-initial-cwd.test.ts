/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  cleanupWorktreeAfterFailedSpawn,
  getWorktreeInitialCwdRejectionKind,
  resolveWorktreeCreateAllowedRoots,
  retireUnusedWorktreePreheat,
  startColdWorktreePreheat,
} from './worktree-initial-cwd.js';

describe('worktree-initial-cwd helpers', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-initial-cwd-')),
    );
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('resolves canonical allowed roots for workspace and distinct repo top-level', async () => {
    const repoTop = path.join(tmpRoot, 'repo');
    const subWorkspace = path.join(repoTop, 'packages', 'app');
    const wsWtRoot = path.join(subWorkspace, '.qwen', 'worktrees');
    const topWtRoot = path.join(repoTop, '.qwen', 'worktrees');
    await fs.mkdir(wsWtRoot, { recursive: true });
    await fs.mkdir(topWtRoot, { recursive: true });

    const roots = await resolveWorktreeCreateAllowedRoots(
      subWorkspace,
      ['.qwen', 'worktrees'],
      async () => repoTop,
    );
    expect(roots).toEqual([wsWtRoot, topWtRoot]);
  });

  it('falls back gracefully when getRepoTopLevel rejects or matches workspace', async () => {
    const ws = path.join(tmpRoot, 'ws');
    await fs.mkdir(ws, { recursive: true });

    const sameTop = await resolveWorktreeCreateAllowedRoots(
      ws,
      ['.qwen', 'worktrees'],
      async () => ws,
    );
    expect(sameTop).toEqual([path.join(ws, '.qwen', 'worktrees')]);

    const failedTop = await resolveWorktreeCreateAllowedRoots(
      ws,
      ['.qwen', 'worktrees'],
      async () => {
        throw new Error('git unavailable');
      },
    );
    expect(failedTop).toEqual([path.join(ws, '.qwen', 'worktrees')]);
  });

  it('classifies only known initialCwd rejection errorKinds', () => {
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'directory_not_found' },
      }),
    ).toBe('directory_not_found');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'directory_not_trusted' },
      }),
    ).toBe('directory_not_trusted');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'restrictive_sandbox' },
      }),
    ).toBe('restrictive_sandbox');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'containment_violation' },
      }),
    ).toBe('containment_violation');
    expect(
      getWorktreeInitialCwdRejectionKind({
        data: { errorKind: 'auth_type_enforced' },
      }),
    ).toBeUndefined();
    expect(getWorktreeInitialCwdRejectionKind(null)).toBeUndefined();
    expect(
      getWorktreeInitialCwdRejectionKind(new Error('boom')),
    ).toBeUndefined();
  });

  it('gates cold preheat on isWorkspaceControlLive before isChannelLive and retires only the newly booted channel', async () => {
    const preheat = vi.fn(async () => {});
    const reclaimIdleChannel = vi.fn(async () => true);
    let currentCandidate:
      | { channelId: string; runtimeEpoch: number; lastUsedAt: number }
      | undefined = {
      channelId: 'managed-1',
      runtimeEpoch: 1,
      lastUsedAt: 10,
    };

    const handle = startColdWorktreePreheat({
      isWorkspaceControlLive: () => false,
      isChannelLive: () => true,
      preheat,
      getIdleChannelCandidate: () => currentCandidate,
    });
    expect(handle).toBeDefined();
    expect(preheat).toHaveBeenCalledTimes(1);

    // Must not reclaim the pre-existing idle managed channel.
    retireUnusedWorktreePreheat(
      {
        getIdleChannelCandidate: () => currentCandidate,
        reclaimIdleChannel,
      },
      handle,
    );
    await handle!.promise;
    await Promise.resolve();
    expect(reclaimIdleChannel).not.toHaveBeenCalled();

    // Must reclaim a newly booted workspace-control channel.
    currentCandidate = {
      channelId: 'legacy-2',
      runtimeEpoch: 2,
      lastUsedAt: 20,
    };
    retireUnusedWorktreePreheat(
      {
        getIdleChannelCandidate: () => currentCandidate,
        reclaimIdleChannel,
      },
      handle,
    );
    await handle!.promise;
    await new Promise((r) => setTimeout(r, 0));
    expect(reclaimIdleChannel).toHaveBeenCalledWith(currentCandidate);
  });

  it('defers failed-spawn worktree removal until teardown settles and preserves with warning on inconclusive teardown', async () => {
    const removeWorktree = vi.fn(async () => {});
    const warn = vi.fn();
    const daemonLog = { warn } as unknown as DaemonLogger;
    const worktreeMeta = {
      slug: 'wt-1',
      path: '/repo/.qwen/worktrees/wt-1',
      branch: 'worktree-wt-1',
    };

    let resolveTeardown!: (closed: boolean) => void;
    const deferred = new Promise<boolean>((r) => {
      resolveTeardown = r;
    });

    await cleanupWorktreeAfterFailedSpawn({
      err: new Error('timeout'),
      worktreeMeta,
      removeWorktree,
      failedSpawnTeardowns: [deferred],
      startupConfigRemoved: undefined,
      daemonLog,
    });
    expect(removeWorktree).not.toHaveBeenCalled();

    resolveTeardown(true);
    await deferred;
    await new Promise((r) => setTimeout(r, 0));
    expect(removeWorktree).toHaveBeenCalledTimes(1);

    removeWorktree.mockClear();
    await cleanupWorktreeAfterFailedSpawn({
      err: new Error('timeout'),
      worktreeMeta,
      removeWorktree,
      failedSpawnTeardowns: [Promise.resolve(false)],
      startupConfigRemoved: undefined,
      daemonLog,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('preserving worktree'),
      expect.objectContaining(worktreeMeta),
    );

    // Definitive startupConfigRemoved=true overrides an earlier failed-spawn teardown=false.
    removeWorktree.mockClear();
    await cleanupWorktreeAfterFailedSpawn({
      err: new Error('startup_config_rejected'),
      worktreeMeta,
      removeWorktree,
      failedSpawnTeardowns: [Promise.resolve(false)],
      startupConfigRemoved: true,
      daemonLog,
    });
    expect(removeWorktree).toHaveBeenCalledTimes(1);
  });
});
