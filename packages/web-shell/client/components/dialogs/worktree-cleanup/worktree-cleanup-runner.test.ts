/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonGitWorktree } from '@qwen-code/sdk/daemon';
import {
  classifyWorktreeGovernance,
  type WorktreeGovernanceEntry,
} from './worktree-cleanup-model';
import {
  runBatchWorktreeCleanup,
  type WorktreeCleanupProgress,
} from './worktree-cleanup-runner';

function safeEntry(name: string): WorktreeGovernanceEntry {
  const wt: DaemonGitWorktree = {
    path: `/repo/.qwen/worktrees/${name}`,
    head: 'a'.repeat(40),
    branch: `qwen/${name}`,
    detached: false,
    bare: false,
    isMain: false,
    isWorkspace: false,
    slug: name,
  };
  return classifyWorktreeGovernance(
    wt,
    {
      kind: 'ready',
      data: {
        v: 1,
        path: wt.path,
        available: true,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
      },
    },
    [],
  );
}

describe('worktree-cleanup-runner', () => {
  it('never invokes removeWorktree on main, dirty, locked, or running-session entries even if passed in', async () => {
    const main = classifyWorktreeGovernance(
      {
        path: '/repo',
        head: 'a'.repeat(40),
        branch: 'main',
        detached: false,
        bare: false,
        isMain: true,
        isWorkspace: true,
      },
      { kind: 'ready', data: { v: 1, path: '/repo', available: true } },
      [],
    );
    const dirty = classifyWorktreeGovernance(
      {
        path: '/repo/.qwen/worktrees/dirty',
        head: 'b'.repeat(40),
        branch: 'qwen/dirty',
        detached: false,
        bare: false,
        isMain: false,
        isWorkspace: false,
        slug: 'dirty',
      },
      {
        kind: 'ready',
        data: {
          v: 1,
          path: '/repo/.qwen/worktrees/dirty',
          available: true,
          unstaged: 2,
        },
      },
      [],
    );
    const running = classifyWorktreeGovernance(
      {
        path: '/repo/.qwen/worktrees/running',
        head: 'c'.repeat(40),
        branch: 'qwen/running',
        detached: false,
        bare: false,
        isMain: false,
        isWorkspace: false,
        slug: 'running',
      },
      {
        kind: 'ready',
        data: {
          v: 1,
          path: '/repo/.qwen/worktrees/running',
          available: true,
        },
      },
      [{ sessionId: 's-1', workspaceCwd: '/repo', hasActivePrompt: true }],
    );
    const ok = safeEntry('clean-one');

    const removeWorktree = vi.fn(async (path: string) => ({
      removed: true as const,
      path,
    }));

    const summary = await runBatchWorktreeCleanup(
      [main, dirty, running, ok, ok],
      removeWorktree,
    );

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledWith(ok.worktree.path, {
      force: false,
    });
    expect(summary.total).toBe(4);
    expect(summary.removed).toEqual([
      { path: ok.worktree.path, name: 'clean-one', directoryRemains: false },
    ]);
    expect(summary.skipped.map((s) => [s.path, s.reason])).toEqual([
      ['/repo', 'main'],
      ['/repo/.qwen/worktrees/dirty', 'dirty'],
      ['/repo/.qwen/worktrees/running', 'running_session'],
    ]);
    expect(summary.refused).toEqual([]);
  });

  it('bounds concurrency to the configured limit and aggregates partial refusals and directoryRemains', async () => {
    const items = Array.from({ length: 8 }, (_, idx) => safeEntry(`wt-${idx}`));
    let inFlight = 0;
    let peakInFlight = 0;
    const progressLog: WorktreeCleanupProgress[] = [];

    const removeWorktree = vi.fn(async (path: string) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;

      if (path.endsWith('wt-2')) {
        throw Object.assign(new Error('dirty'), {
          body: { code: 'worktree_dirty', message: '3 uncommitted changes' },
        });
      }
      if (path.endsWith('wt-4')) {
        throw Object.assign(new Error('not found'), {
          body: { code: 'worktree_not_found' },
        });
      }
      if (path.endsWith('wt-5')) {
        return {
          removed: true as const,
          path,
          directoryRemains: true as const,
        };
      }
      return { removed: true as const, path };
    });

    const summary = await runBatchWorktreeCleanup(items, removeWorktree, {
      concurrency: 3,
      onProgress: (p) => progressLog.push({ ...p }),
    });

    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(summary.removed).toHaveLength(7);
    expect(
      summary.removed.find((r) => r.name === 'wt-5')?.directoryRemains,
    ).toBe(true);
    expect(summary.refused).toEqual([
      {
        path: '/repo/.qwen/worktrees/wt-2',
        name: 'wt-2',
        code: 'worktree_dirty',
        message: '3 uncommitted changes',
      },
    ]);
    expect(progressLog.at(-1)).toEqual({
      total: 8,
      completed: 8,
      removed: 7,
      skipped: 0,
      refused: 1,
    });
  });

  it('stops queueing remaining worktrees when AbortSignal triggers and marks them aborted', async () => {
    const controller = new AbortController();
    const items = [
      safeEntry('a'),
      safeEntry('b'),
      safeEntry('c'),
      safeEntry('d'),
    ];

    const removeWorktree = vi.fn(async (path: string) => {
      controller.abort();
      return { removed: true as const, path };
    });

    const summary = await runBatchWorktreeCleanup(items, removeWorktree, {
      concurrency: 1,
      signal: controller.signal,
    });

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(summary.aborted).toBe(true);
    expect(summary.removed).toHaveLength(1);
    expect(summary.skipped).toHaveLength(3);
    expect(summary.skipped.every((s) => s.reason === 'aborted')).toBe(true);
  });
});
