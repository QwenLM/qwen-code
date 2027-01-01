/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  classifyWorktreeGovernance,
  type WorktreeGovernanceEntry,
} from './worktree-cleanup-model';
import { runBatchWorktreeCleanup } from './worktree-cleanup-runner';

function makeWorktree(
  slug: string,
  overrides: Partial<DaemonGitWorktree> = {},
): DaemonGitWorktree {
  return {
    path: `/repo/.qwen/worktrees/${slug}`,
    head: 'a'.repeat(40),
    branch: `qwen/${slug}`,
    detached: false,
    bare: false,
    isMain: false,
    isWorkspace: false,
    slug,
    ...overrides,
  };
}

function cleanStatus(path: string): {
  kind: 'ready';
  data: DaemonGitWorktreeStatus;
} {
  return {
    kind: 'ready',
    data: {
      v: 1,
      path,
      available: true,
      branch: 'qwen/x',
      detached: false,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      ahead: 0,
      behind: 0,
    },
  };
}

function dirtyStatus(
  path: string,
  count = 1,
): { kind: 'ready'; data: DaemonGitWorktreeStatus } {
  return {
    kind: 'ready',
    data: {
      ...cleanStatus(path).data,
      unstaged: count,
    },
  };
}

const MERGED_SESSION: DaemonSessionSummary = {
  sessionId: 'sess-merged',
  workspaceCwd: '/repo',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  prs: [{ number: 42, url: 'https://example/42', state: 'merged' }],
};

function dirtyMergedEntry(): WorktreeGovernanceEntry {
  const wt = makeWorktree('dirty-merged');
  return classifyWorktreeGovernance(
    wt,
    dirtyStatus(wt.path, 2),
    [MERGED_SESSION],
    Date.parse('2026-12-17T12:00:00.000Z'),
    '/repo',
  );
}

function lockedArchivedEntry(): WorktreeGovernanceEntry {
  const wt = makeWorktree('locked-archived', {
    locked: 'keep-lock',
    sessionSummary: {
      totalCount: 2,
      activeCount: 0,
      archivedCount: 2,
      runningCount: 0,
    },
  });
  return classifyWorktreeGovernance(
    wt,
    cleanStatus(wt.path),
    [],
    Date.parse('2026-12-17T12:00:00.000Z'),
    '/repo',
  );
}

/**
 * Legacy daemon, no summary, empty current-workspace bucket: the same lock
 * as `lockedArchivedEntry`, but nothing proves a sibling workspace is not
 * running a session in it.
 */
function legacyUnknownEntry(): WorktreeGovernanceEntry {
  const wt = makeWorktree('legacy-unknown', { locked: 'keep-lock' });
  return classifyWorktreeGovernance(
    wt,
    cleanStatus(wt.path),
    [],
    Date.parse('2026-12-17T12:00:00.000Z'),
    '/repo',
  );
}

function safeEntry(): WorktreeGovernanceEntry {
  const wt = makeWorktree('safe-clean');
  return classifyWorktreeGovernance(
    wt,
    cleanStatus(wt.path),
    [],
    Date.parse('2026-12-17T12:00:00.000Z'),
    '/repo',
  );
}

function recentDirtyEntry(): WorktreeGovernanceEntry {
  const wt = makeWorktree('dirty-recent');
  return classifyWorktreeGovernance(
    wt,
    dirtyStatus(wt.path),
    [
      {
        sessionId: 'sess-recent',
        workspaceCwd: '/repo',
        updatedAt: '2026-12-17T11:00:00.000Z',
      },
    ],
    Date.parse('2026-12-17T12:00:00.000Z'),
    '/repo',
  );
}

function mainEntry(): WorktreeGovernanceEntry {
  const wt = makeWorktree('main', {
    path: '/repo',
    branch: 'main',
    isMain: true,
    isWorkspace: true,
    slug: undefined,
  });
  return classifyWorktreeGovernance(
    wt,
    cleanStatus('/repo'),
    [MERGED_SESSION],
    Date.parse('2026-12-17T12:00:00.000Z'),
    '/repo',
  );
}

describe('runBatchWorktreeCleanup force opt-in', () => {
  it('uses force:true only for explicitly confirmed force-eligible paths and keeps safe items force:false', async () => {
    const dirtyMerged = dirtyMergedEntry();
    const lockedArchived = lockedArchivedEntry();
    const safe = safeEntry();
    const recentDirty = recentDirtyEntry();

    const removeWorktree = vi.fn(async (path: string) => ({
      removed: true as const,
      path,
    }));
    const progress = vi.fn();

    const summary = await runBatchWorktreeCleanup(
      [safe, dirtyMerged, lockedArchived, recentDirty],
      removeWorktree,
      {
        forcePaths: new Set([
          dirtyMerged.worktree.path,
          lockedArchived.worktree.path,
          recentDirty.worktree.path,
        ]),
        onProgress: progress,
      },
    );

    expect(removeWorktree).toHaveBeenCalledTimes(3);
    expect(removeWorktree).toHaveBeenCalledWith(safe.worktree.path, {
      force: false,
    });
    expect(removeWorktree).toHaveBeenCalledWith(dirtyMerged.worktree.path, {
      force: true,
    });
    expect(removeWorktree).toHaveBeenCalledWith(lockedArchived.worktree.path, {
      force: true,
    });
    expect(removeWorktree).not.toHaveBeenCalledWith(
      recentDirty.worktree.path,
      expect.anything(),
    );

    expect(summary.removed).toEqual([
      {
        path: safe.worktree.path,
        name: 'safe-clean',
        directoryRemains: false,
      },
      {
        path: dirtyMerged.worktree.path,
        name: 'dirty-merged',
        directoryRemains: false,
        forced: true,
      },
      {
        path: lockedArchived.worktree.path,
        name: 'locked-archived',
        directoryRemains: false,
        forced: true,
      },
    ]);
    expect(summary.skipped).toEqual([
      {
        path: recentDirty.worktree.path,
        name: 'dirty-recent',
        reason: 'dirty',
      },
    ]);
    expect(progress).toHaveBeenLastCalledWith({
      total: 4,
      completed: 4,
      removed: 3,
      skipped: 1,
      refused: 0,
      forced: 2,
    });
  });

  it('defaults blocked entries to skipped when forcePaths is absent', async () => {
    const dirtyMerged = dirtyMergedEntry();
    const safe = safeEntry();
    const removeWorktree = vi.fn(async (path: string) => ({
      removed: true as const,
      path,
    }));

    const summary = await runBatchWorktreeCleanup(
      [safe, dirtyMerged],
      removeWorktree,
    );

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledWith(safe.worktree.path, {
      force: false,
    });
    expect(summary.skipped).toEqual([
      {
        path: dirtyMerged.worktree.path,
        name: 'dirty-merged',
        reason: 'dirty',
      },
    ]);
  });

  it('never sends force for a legacy worktree whose sessions are unknown', async () => {
    const unknown = legacyUnknownEntry();
    const archived = lockedArchivedEntry();
    expect(unknown.isForceCleanEligible).toBe(false);
    expect(unknown.forceBlockReason).toBe('sessions_unknown');
    const removeWorktree = vi.fn(async (path: string) => ({
      removed: true as const,
      path,
    }));

    const summary = await runBatchWorktreeCleanup(
      [unknown, archived],
      removeWorktree,
      {
        forcePaths: new Set([unknown.worktree.path, archived.worktree.path]),
      },
    );

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledWith(archived.worktree.path, {
      force: true,
    });
    expect(removeWorktree).not.toHaveBeenCalledWith(
      unknown.worktree.path,
      expect.anything(),
    );
    expect(summary.skipped).toEqual([
      {
        path: unknown.worktree.path,
        name: 'legacy-unknown',
        reason: 'locked',
      },
    ]);
  });

  it('never forces hard-protected main worktrees even when their path is in forcePaths', async () => {
    const main = mainEntry();
    const removeWorktree = vi.fn(async (path: string) => ({
      removed: true as const,
      path,
    }));

    const summary = await runBatchWorktreeCleanup([main], removeWorktree, {
      forcePaths: new Set([main.worktree.path]),
    });

    expect(removeWorktree).not.toHaveBeenCalled();
    expect(summary.skipped).toEqual([
      { path: main.worktree.path, name: 'main', reason: 'main' },
    ]);
    expect(summary.removed).toEqual([]);
  });

  it('keeps 409 refusals from forced removals in the refused list without crashing', async () => {
    const dirtyMerged = dirtyMergedEntry();
    const lockedArchived = lockedArchivedEntry();
    const removeWorktree = vi.fn(async (path: string) => {
      if (path === dirtyMerged.worktree.path) {
        throw Object.assign(new Error('in use'), {
          body: {
            code: 'worktree_in_use',
            message: 'Sessions are still running in this worktree',
            sessions: 1,
          },
        });
      }
      return { removed: true as const, path };
    });

    const summary = await runBatchWorktreeCleanup(
      [dirtyMerged, lockedArchived],
      removeWorktree,
      {
        forcePaths: new Set([
          dirtyMerged.worktree.path,
          lockedArchived.worktree.path,
        ]),
      },
    );

    expect(summary.removed).toEqual([
      {
        path: lockedArchived.worktree.path,
        name: 'locked-archived',
        directoryRemains: false,
        forced: true,
      },
    ]);
    expect(summary.refused).toEqual([
      {
        path: dirtyMerged.worktree.path,
        name: 'dirty-merged',
        code: 'worktree_in_use',
        message: 'Sessions are still running in this worktree',
      },
    ]);
    expect(summary.skipped).toEqual([]);
    expect(summary.aborted).toBe(false);
  });

  it('marks remaining confirmed force targets aborted when the signal fires mid-batch', async () => {
    const controller = new AbortController();
    const first = dirtyMergedEntry();
    const second = lockedArchivedEntry();
    const removeWorktree = vi.fn(async (path: string) => {
      controller.abort();
      return { removed: true as const, path };
    });

    const summary = await runBatchWorktreeCleanup(
      [first, second],
      removeWorktree,
      {
        concurrency: 1,
        signal: controller.signal,
        forcePaths: new Set([first.worktree.path, second.worktree.path]),
      },
    );

    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(summary.removed[0]).toMatchObject({ forced: true });
    expect(summary.aborted).toBe(true);
    expect(summary.skipped).toEqual([
      {
        path: second.worktree.path,
        name: 'locked-archived',
        reason: 'aborted',
      },
    ]);
  });
});
