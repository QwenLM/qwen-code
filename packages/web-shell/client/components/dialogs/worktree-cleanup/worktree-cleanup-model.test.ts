/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonGitWorktree,
  DaemonGitWorktreeStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  SEVEN_DAYS_MS,
  classifyWorktreeGovernance,
  computeGovernanceCounts,
  isSessionRunningOrActive,
  matchesGovernanceFilter,
  type WorktreeStatusEntry,
} from './worktree-cleanup-model';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const EIGHT_DAYS_AGO = new Date(NOW - SEVEN_DAYS_MS - 3_600_000).toISOString();
const TWO_DAYS_AGO = new Date(NOW - 2 * 24 * 3_600_000).toISOString();

function makeWorktree(
  overrides: Partial<DaemonGitWorktree> = {},
): DaemonGitWorktree {
  return {
    path: '/repo/.qwen/worktrees/wt-1',
    head: 'a'.repeat(40),
    branch: 'qwen/wt-1',
    detached: false,
    bare: false,
    isMain: false,
    isWorkspace: false,
    slug: 'wt-1',
    ...overrides,
  };
}

function makeReadyStatus(
  path: string,
  overrides: Partial<DaemonGitWorktreeStatus> = {},
): WorktreeStatusEntry {
  return {
    kind: 'ready',
    data: {
      v: 1,
      path,
      available: true,
      branch: 'qwen/wt-1',
      detached: false,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      ahead: 0,
      behind: 0,
      ...overrides,
    },
  };
}

function makeSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-1',
    workspaceCwd: '/repo',
    createdAt: EIGHT_DAYS_AGO,
    updatedAt: EIGHT_DAYS_AGO,
    ...overrides,
  };
}

describe('worktree-cleanup-model', () => {
  it('keeps ahead rows out of normal and force batches across 500 checkouts', () => {
    const entries = Array.from({ length: 500 }, (_, i) => {
      const path = `/repo/wt-${i}`;
      const worktree = makeWorktree({
        path,
        sessionSummary: {
          totalCount: 0,
          activeCount: 0,
          archivedCount: 0,
          runningCount: 0,
        },
      });
      return classifyWorktreeGovernance(
        worktree,
        makeReadyStatus(path, { ahead: i % 2, unstaged: i % 4 === 3 ? 1 : 0 }),
        [],
      );
    });
    expect(computeGovernanceCounts(entries)).toMatchObject({
      all: 500,
      ahead: 250,
      safe: 250,
      blocked: 250,
      noSession: 500,
      dirty: 125,
    });
    expect(entries[0].ahead).toBeNull();
    for (const entry of entries.filter((e) =>
      matchesGovernanceFilter(e, 'ahead'),
    )) {
      expect(entry.isSafeToClean).toBe(false);
      expect(entry.isForceCleanEligible).toBe(false);
      expect(entry.forceBlockReason).toBe('ahead');
    }
  });

  it('classifies a clean, idle, non-main worktree as safe to remove', () => {
    const wt = makeWorktree();
    const entry = classifyWorktreeGovernance(
      wt,
      makeReadyStatus(wt.path),
      [
        makeSession({
          prs: [{ number: 42, url: 'https://example/42', state: 'merged' }],
        }),
      ],
      NOW,
    );

    expect(entry.isSafeToClean).toBe(true);
    expect(entry.blockReason).toBeNull();
    expect(entry.isClean).toBe(true);
    expect(entry.isDirty).toBe(false);
    expect(entry.terminalPrState).toBe('merged');
    expect(entry.hasMergedOrClosedPr).toBe(true);
    expect(entry.isStale7d).toBe(true);
    expect(entry.hasNoSession).toBe(false);
  });

  it('never marks main, active workspace, bare, locked, dirty, running, or pending-status worktrees as safe', () => {
    const mainWt = makeWorktree({
      path: '/repo',
      isMain: true,
      isWorkspace: true,
    });
    expect(
      classifyWorktreeGovernance(mainWt, makeReadyStatus(mainWt.path), [], NOW),
    ).toMatchObject({
      isSafeToClean: false,
      blockReason: 'main',
      hasNoSession: false,
    });

    const currentWsWt = makeWorktree({ isWorkspace: true });
    expect(
      classifyWorktreeGovernance(
        currentWsWt,
        makeReadyStatus(currentWsWt.path),
        [],
        NOW,
      ),
    ).toMatchObject({ isSafeToClean: false, blockReason: 'current_workspace' });

    const bareWt = makeWorktree({ bare: true });
    expect(
      classifyWorktreeGovernance(bareWt, undefined, [], NOW),
    ).toMatchObject({ isSafeToClean: false, blockReason: 'bare' });

    const lockedWt = makeWorktree({ locked: 'manual lock' });
    expect(
      classifyWorktreeGovernance(
        lockedWt,
        makeReadyStatus(lockedWt.path),
        [],
        NOW,
      ),
    ).toMatchObject({ isSafeToClean: false, blockReason: 'locked' });

    const dirtyWt = makeWorktree();
    expect(
      classifyWorktreeGovernance(
        dirtyWt,
        makeReadyStatus(dirtyWt.path, { untracked: 1 }),
        [],
        NOW,
      ),
    ).toMatchObject({
      isSafeToClean: false,
      blockReason: 'dirty',
      isDirty: true,
      dirtyCount: 1,
    });

    expect(
      classifyWorktreeGovernance(dirtyWt, { kind: 'loading' }, [], NOW),
    ).toMatchObject({ isSafeToClean: false, blockReason: 'status_pending' });

    expect(
      classifyWorktreeGovernance(dirtyWt, { kind: 'error' }, [], NOW),
    ).toMatchObject({
      isSafeToClean: false,
      blockReason: 'status_unavailable',
    });

    expect(
      classifyWorktreeGovernance(
        dirtyWt,
        makeReadyStatus(dirtyWt.path, { available: false }),
        [],
        NOW,
      ),
    ).toMatchObject({
      isSafeToClean: false,
      blockReason: 'status_unavailable',
    });
  });

  it('detects every active/running session signal and protects its worktree', () => {
    const activeCases: Array<Partial<DaemonSessionSummary>> = [
      { hasActivePrompt: true },
      { pendingPromptCount: 1 },
      { activeWorkState: 'active' },
      { hasRunningBackgroundTasks: true },
      { isWaitingForPermission: true },
      { isWaitingForUserQuestion: true },
      { pendingInteractionCount: 1 },
    ];
    for (const overrides of activeCases) {
      const session = makeSession(overrides);
      expect(isSessionRunningOrActive(session)).toBe(true);
      const wt = makeWorktree();
      const entry = classifyWorktreeGovernance(
        wt,
        makeReadyStatus(wt.path),
        [session],
        NOW,
      );
      expect(entry.isSafeToClean).toBe(false);
      expect(entry.blockReason).toBe('running_session');
      expect(entry.isStale7d).toBe(false);
    }
  });

  it('treats prunable non-main unlocked worktrees with no running session as safe even without status', () => {
    const staleWt = makeWorktree({
      path: '/tmp/gone',
      prunable: 'gitdir file points to non-existent location',
    });
    const entry = classifyWorktreeGovernance(staleWt, undefined, [], NOW);
    expect(entry.isSafeToClean).toBe(true);
    expect(entry.isPrunable).toBe(true);
    expect(entry.hasNoSession).toBe(true);
    expect(entry.isStale7d).toBe(false);
  });

  it('classifies terminal PR states strictly and ignores review-only PRs when an owned PR exists', () => {
    const wt = makeWorktree();
    const ready = makeReadyStatus(wt.path);

    const closedOnly = classifyWorktreeGovernance(
      wt,
      ready,
      [
        makeSession({
          prs: [{ number: 1, url: 'https://example/1', state: 'closed' }],
        }),
      ],
      NOW,
    );
    expect(closedOnly.terminalPrState).toBe('closed');

    const mixedWithOpen = classifyWorktreeGovernance(
      wt,
      ready,
      [
        makeSession({
          prs: [
            { number: 1, url: 'https://example/1', state: 'merged' },
            { number: 2, url: 'https://example/2', state: 'open' },
          ],
        }),
      ],
      NOW,
    );
    expect(mixedWithOpen.terminalPrState).toBeNull();
    expect(mixedWithOpen.hasMergedOrClosedPr).toBe(false);

    const ownedMergedPlusReviewOpen = classifyWorktreeGovernance(
      wt,
      ready,
      [
        makeSession({
          prs: [
            {
              number: 10,
              url: 'https://example/10',
              state: 'merged',
              source: 'worktree',
            },
            {
              number: 11,
              url: 'https://example/11',
              state: 'open',
              source: 'review',
            },
          ],
        }),
      ],
      NOW,
    );
    expect(ownedMergedPlusReviewOpen.terminalPrState).toBe('merged');
  });

  it('computes accurate counts and filter matches across all 7 governance buckets', () => {
    const main = classifyWorktreeGovernance(
      makeWorktree({ path: '/repo', isMain: true, isWorkspace: true }),
      makeReadyStatus('/repo'),
      [],
      NOW,
    );
    const safeOrphan = classifyWorktreeGovernance(
      makeWorktree({ path: '/repo/.qwen/worktrees/orphan', slug: 'orphan' }),
      makeReadyStatus('/repo/.qwen/worktrees/orphan'),
      [],
      NOW,
    );
    const safeMergedStale = classifyWorktreeGovernance(
      makeWorktree({ path: '/repo/.qwen/worktrees/merged', slug: 'merged' }),
      makeReadyStatus('/repo/.qwen/worktrees/merged'),
      [
        makeSession({
          updatedAt: EIGHT_DAYS_AGO,
          prs: [{ number: 5, url: 'https://example/5', state: 'merged' }],
        }),
      ],
      NOW,
    );
    const dirtyRecent = classifyWorktreeGovernance(
      makeWorktree({ path: '/repo/.qwen/worktrees/dirty', slug: 'dirty' }),
      makeReadyStatus('/repo/.qwen/worktrees/dirty', { staged: 2 }),
      [makeSession({ updatedAt: TWO_DAYS_AGO })],
      NOW,
    );
    const runningClean = classifyWorktreeGovernance(
      makeWorktree({ path: '/repo/.qwen/worktrees/running', slug: 'running' }),
      makeReadyStatus('/repo/.qwen/worktrees/running'),
      [makeSession({ hasActivePrompt: true, updatedAt: EIGHT_DAYS_AGO })],
      NOW,
    );

    const entries = [
      main,
      safeOrphan,
      safeMergedStale,
      dirtyRecent,
      runningClean,
    ];
    expect(computeGovernanceCounts(entries)).toEqual({
      all: 5,
      safe: 2,
      terminalPr: 1,
      noSession: 0,
      blocked: 3,
      occupied: 1,
      ahead: 0,
      clean: 4,
      dirty: 1,
      stale7d: 1,
    });

    expect(
      entries
        .filter((e) => matchesGovernanceFilter(e, 'safe'))
        .map((e) => e.worktree.slug),
    ).toEqual(['orphan', 'merged']);
    expect(
      entries
        .filter((e) => matchesGovernanceFilter(e, 'dirty'))
        .map((e) => e.worktree.slug),
    ).toEqual(['dirty']);
    expect(
      entries
        .filter((e) => matchesGovernanceFilter(e, 'stale7d'))
        .map((e) => e.worktree.slug),
    ).toEqual(['merged']);
  });
});
