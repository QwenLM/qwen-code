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
  type WorktreeStatusEntry,
} from './worktree-cleanup-model';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const TEN_DAYS_AGO = new Date(
  NOW - SEVEN_DAYS_MS - 24 * 3_600_000,
).toISOString();
const ONE_HOUR_AGO = new Date(NOW - 3_600_000).toISOString();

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

function readyStatus(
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

function mergedSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-merged',
    workspaceCwd: '/repo',
    createdAt: TEN_DAYS_AGO,
    updatedAt: TEN_DAYS_AGO,
    prs: [{ number: 42, url: 'https://example/42', state: 'merged' }],
    ...overrides,
  };
}

describe('worktree force-clean eligibility', () => {
  it('allows force for a dirty merged-PR worktree while keeping it out of safe cleanup', () => {
    const wt = makeWorktree();
    const entry = classifyWorktreeGovernance(
      wt,
      readyStatus(wt.path, { unstaged: 2, untracked: 1 }),
      [mergedSession()],
      NOW,
      '/repo',
    );
    expect(entry.isSafeToClean).toBe(false);
    expect(entry.blockReason).toBe('dirty');
    expect(entry.dirtyCount).toBe(3);
    expect(entry.isForceCleanEligible).toBe(true);
    expect(entry.forceBlockReason).toBeNull();
    expect(entry.activeSessionCount).toBe(1);
    expect(entry.archivedSessionCount).toBe(0);
  });

  it('allows force for archived-only, sessionless, and stale7d worktrees even when blocked', () => {
    const archivedOnly = makeWorktree({
      path: '/repo/.qwen/worktrees/archived',
      slug: 'archived',
      sessionSummary: {
        totalCount: 3,
        activeCount: 0,
        archivedCount: 3,
        runningCount: 0,
      },
    });
    const archivedEntry = classifyWorktreeGovernance(
      archivedOnly,
      { kind: 'error' },
      [],
      NOW,
      '/repo',
    );
    expect(archivedEntry.isSafeToClean).toBe(false);
    expect(archivedEntry.blockReason).toBe('status_unavailable');
    expect(archivedEntry.activeSessionCount).toBe(0);
    expect(archivedEntry.archivedSessionCount).toBe(3);
    expect(archivedEntry.isForceCleanEligible).toBe(true);
    expect(archivedEntry.forceBlockReason).toBeNull();

    // An authoritative zero summary is what proves a worktree sessionless;
    // a legacy daemon's empty client bucket cannot (see the case below).
    const sessionless = makeWorktree({
      path: '/repo/.qwen/worktrees/orphan',
      slug: 'orphan',
      sessionSummary: {
        totalCount: 0,
        activeCount: 0,
        archivedCount: 0,
        runningCount: 0,
      },
    });
    const sessionlessEntry = classifyWorktreeGovernance(
      sessionless,
      { kind: 'loading' },
      [],
      NOW,
      '/repo',
    );
    expect(sessionlessEntry.hasNoSession).toBe(true);
    expect(sessionlessEntry.blockReason).toBe('status_pending');
    expect(sessionlessEntry.isForceCleanEligible).toBe(false);
    expect(sessionlessEntry.forceBlockReason).toBe('status_pending');
    expect(
      classifyWorktreeGovernance(
        sessionless,
        readyStatus(sessionless.path, { unstaged: 1 }),
        [],
        NOW,
        '/repo',
      ).isForceCleanEligible,
    ).toBe(true);

    const stale = makeWorktree({
      path: '/repo/.qwen/worktrees/stale',
      slug: 'stale',
    });
    const staleEntry = classifyWorktreeGovernance(
      stale,
      {
        kind: 'ready',
        data: {
          v: 1,
          path: stale.path,
          available: false,
        },
      },
      [
        {
          sessionId: 'sess-old',
          workspaceCwd: '/repo',
          createdAt: TEN_DAYS_AGO,
          updatedAt: TEN_DAYS_AGO,
        },
      ],
      NOW,
      '/repo',
    );
    expect(staleEntry.isStale7d).toBe(true);
    expect(staleEntry.blockReason).toBe('status_unavailable');
    expect(staleEntry.isForceCleanEligible).toBe(true);
  });

  it('detects archived-only sessions from legacy client sessions when no summary is present', () => {
    const wt = makeWorktree();
    const entry = classifyWorktreeGovernance(
      wt,
      { kind: 'error' },
      [
        {
          sessionId: 'sess-archived',
          workspaceCwd: '/repo',
          isArchived: true,
          createdAt: TEN_DAYS_AGO,
          updatedAt: TEN_DAYS_AGO,
        },
      ],
      NOW,
      '/repo',
    );
    expect(entry.activeSessionCount).toBe(0);
    expect(entry.archivedSessionCount).toBe(1);
    expect(entry.isForceCleanEligible).toBe(true);
    expect(entry.forceBlockReason).toBeNull();
  });

  it('never offers force on a legacy daemon when the session picture is unknown', () => {
    // The legacy client list only covers the current workspace, so a
    // worktree hosting a sibling workspace's live session arrives here with
    // an empty bucket and no summary — byte-identical to a genuine orphan.
    // Reading that as "no sessions" offers Force remove for a live checkout.
    const foreignLive = makeWorktree({
      path: '/repo/.qwen/worktrees/foreign-live',
      slug: 'foreign-live',
    });
    const entry = classifyWorktreeGovernance(
      foreignLive,
      readyStatus(foreignLive.path),
      [],
      NOW,
      '/repo',
    );
    expect(entry.hasNoSession).toBe(true);
    expect(entry.isForceCleanEligible).toBe(false);
    expect(entry.forceBlockReason).toBe('sessions_unknown');

    // A failed session fetch and a sibling-owned worktree are the same
    // unknown, whatever the row's own reclaimable signals look like.
    const staleForeign = makeWorktree({
      path: '/repo/.qwen/worktrees/stale-foreign',
      slug: 'stale-foreign',
      ownerWorkspaceCwd: '/repo-b',
    });
    expect(
      classifyWorktreeGovernance(
        staleForeign,
        { kind: 'error' },
        [],
        NOW,
        '/repo-a',
      ),
    ).toMatchObject({
      isForceCleanEligible: false,
      forceBlockReason: 'sessions_unknown',
    });

    // Ownership the current workspace can prove is still forceable, and so
    // is an authoritative zero summary from a modern daemon.
    const ownedHere = makeWorktree({
      path: '/repo/.qwen/worktrees/owned-here',
      slug: 'owned-here',
      ownerWorkspaceCwd: '/repo',
    });
    expect(
      classifyWorktreeGovernance(
        ownedHere,
        { kind: 'error' },
        [],
        NOW,
        '/repo',
      ),
    ).toMatchObject({ isForceCleanEligible: true, forceBlockReason: null });

    const modernOrphan = makeWorktree({
      path: '/repo/.qwen/worktrees/modern-orphan',
      slug: 'modern-orphan',
      sessionSummary: {
        totalCount: 0,
        activeCount: 0,
        archivedCount: 0,
        runningCount: 0,
      },
    });
    expect(
      classifyWorktreeGovernance(
        modernOrphan,
        readyStatus(modernOrphan.path),
        [],
        NOW,
        '/repo',
      ),
    ).toMatchObject({ isForceCleanEligible: true, forceBlockReason: null });
  });

  it('keeps locked worktrees force-eligible only when they belong to a reclaimable category', () => {
    const lockedMerged = makeWorktree({ locked: 'manual lock' });
    const eligible = classifyWorktreeGovernance(
      lockedMerged,
      readyStatus(lockedMerged.path),
      [mergedSession()],
      NOW,
      '/repo',
    );
    expect(eligible.blockReason).toBe('locked');
    expect(eligible.isForceCleanEligible).toBe(true);

    const lockedActiveRecent = makeWorktree({
      path: '/repo/.qwen/worktrees/locked-recent',
      locked: 'manual lock',
    });
    const notEligible = classifyWorktreeGovernance(
      lockedActiveRecent,
      readyStatus(lockedActiveRecent.path),
      [
        {
          sessionId: 'sess-active',
          workspaceCwd: '/repo',
          updatedAt: ONE_HOUR_AGO,
        },
      ],
      NOW,
      '/repo',
    );
    expect(notEligible.isSafeToClean).toBe(false);
    expect(notEligible.isForceCleanEligible).toBe(false);
    expect(notEligible.forceBlockReason).toBe('not_reclaimable');
  });

  it('never marks recent active-session worktrees without a terminal PR as force-eligible', () => {
    const wt = makeWorktree();
    const entry = classifyWorktreeGovernance(
      wt,
      readyStatus(wt.path, { staged: 1 }),
      [
        {
          sessionId: 'sess-active',
          workspaceCwd: '/repo',
          createdAt: ONE_HOUR_AGO,
          updatedAt: ONE_HOUR_AGO,
          prs: [{ number: 7, url: 'https://example/7', state: 'open' }],
        },
      ],
      NOW,
      '/repo',
    );
    expect(entry.hasMergedOrClosedPr).toBe(false);
    expect(entry.isStale7d).toBe(false);
    expect(entry.hasNoSession).toBe(false);
    expect(entry.isForceCleanEligible).toBe(false);
    expect(entry.forceBlockReason).toBe('not_reclaimable');
  });

  it('never offers force for main, workspace checkouts, bare, running sessions, or foreign active sessions', () => {
    const mergedSummary = {
      totalCount: 1,
      activeCount: 0,
      archivedCount: 1,
      runningCount: 0,
      terminalPrState: 'merged' as const,
    };

    const main = makeWorktree({
      path: '/repo',
      isMain: true,
      isWorkspace: true,
    });
    expect(
      classifyWorktreeGovernance(
        main,
        readyStatus('/repo'),
        [mergedSession()],
        NOW,
        '/repo',
      ),
    ).toMatchObject({
      isForceCleanEligible: false,
      forceBlockReason: 'main',
    });

    const currentWs = makeWorktree({
      path: '/repo',
      isWorkspace: true,
      ownerWorkspaceCwd: '/repo',
    });
    expect(
      classifyWorktreeGovernance(
        currentWs,
        readyStatus('/repo'),
        [],
        NOW,
        '/repo',
      ),
    ).toMatchObject({
      isForceCleanEligible: false,
      forceBlockReason: 'current_workspace',
    });

    const otherWs = makeWorktree({
      path: '/repo/.qwen/worktrees/ws-b',
      isWorkspace: true,
      ownerWorkspaceCwd: '/repo/.qwen/worktrees/ws-b',
      sessionSummary: mergedSummary,
    });
    expect(
      classifyWorktreeGovernance(
        otherWs,
        readyStatus(otherWs.path),
        [],
        NOW,
        '/repo',
      ),
    ).toMatchObject({
      isForceCleanEligible: false,
      forceBlockReason: 'other_workspace',
    });

    const bare = makeWorktree({ bare: true });
    expect(
      classifyWorktreeGovernance(bare, undefined, [], NOW, '/repo'),
    ).toMatchObject({
      isForceCleanEligible: false,
      forceBlockReason: 'bare',
    });

    const running = makeWorktree({
      sessionSummary: {
        totalCount: 1,
        activeCount: 1,
        archivedCount: 0,
        runningCount: 1,
        terminalPrState: 'merged',
      },
    });
    expect(
      classifyWorktreeGovernance(
        running,
        readyStatus(running.path),
        [],
        NOW,
        '/repo',
      ),
    ).toMatchObject({
      isForceCleanEligible: false,
      forceBlockReason: 'running_session',
    });

    const foreignActive = makeWorktree({
      sessionSummary: {
        totalCount: 1,
        activeCount: 1,
        archivedCount: 0,
        runningCount: 0,
        activeWorkspaceCwds: ['/repo-b'],
        terminalPrState: 'merged',
      },
    });
    expect(
      classifyWorktreeGovernance(
        foreignActive,
        readyStatus(foreignActive.path),
        [],
        NOW,
        '/repo-a',
      ),
    ).toMatchObject({
      isForceCleanEligible: false,
      forceBlockReason: 'other_workspace_session',
    });
  });

  it('does not treat an open PR as reclaimable when other activity signals are absent', () => {
    const wt = makeWorktree();
    const entry = classifyWorktreeGovernance(
      wt,
      readyStatus(wt.path, { untracked: 1 }),
      [
        {
          sessionId: 'sess-open',
          workspaceCwd: '/repo',
          updatedAt: ONE_HOUR_AGO,
          prs: [{ number: 9, url: 'https://example/9', state: 'open' }],
        },
      ],
      NOW,
      '/repo',
    );
    expect(entry.hasMergedOrClosedPr).toBe(false);
    expect(entry.isForceCleanEligible).toBe(false);
    expect(entry.forceBlockReason).toBe('not_reclaimable');
  });
});
