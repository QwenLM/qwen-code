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
import {
  belongsToWorkspaceScope,
  buildWorktreeSessionDisplay,
  getWorkspaceShortName,
} from './worktree-ownership-scope';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const TEN_DAYS_AGO = new Date(NOW - 10 * 24 * 3_600_000).toISOString();
const ONE_DAY_AGO = new Date(NOW - 24 * 3_600_000).toISOString();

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

describe('worktree-cleanup-model multi-workspace & server sessionSummary ownership', () => {
  it('consumes authoritative server sessionSummary even when client sessions are empty (eliminating 100-item & archived blindness)', () => {
    const wt = makeWorktree({
      ownerWorkspaceCwd: '/repo',
      sessionSummary: {
        totalCount: 3,
        activeCount: 0,
        archivedCount: 3,
        runningCount: 0,
        primarySessionId: 's-arch',
        primarySessionWorkspaceCwd: '/repo',
        primarySessionTitle: 'Merged historical work',
        latestActivityAt: TEN_DAYS_AGO,
        terminalPrState: 'merged',
      },
    });

    const entry = classifyWorktreeGovernance(
      wt,
      makeReadyStatus(wt.path),
      [],
      NOW,
      '/repo',
    );

    expect(entry.hasNoSession).toBe(false);
    expect(entry.sessionTotalCount).toBe(3);
    expect(entry.archivedSessionCount).toBe(3);
    expect(entry.terminalPrState).toBe('merged');
    expect(entry.hasMergedOrClosedPr).toBe(true);
    expect(entry.isStale7d).toBe(true);
    expect(entry.isSafeToClean).toBe(true);
    expect(entry.blockReason).toBeNull();
  });

  it('protects a worktree when server sessionSummary reports runningCount > 0 even if client sessions are empty', () => {
    const wt = makeWorktree({
      ownerWorkspaceCwd: '/repo',
      sessionSummary: {
        totalCount: 1,
        activeCount: 1,
        archivedCount: 0,
        runningCount: 1,
        activeWorkspaceCwds: ['/repo-b'],
        primarySessionId: 's-run',
        primarySessionWorkspaceCwd: '/repo-b',
        latestActivityAt: ONE_DAY_AGO,
      },
    });

    const entry = classifyWorktreeGovernance(
      wt,
      makeReadyStatus(wt.path),
      [],
      NOW,
      '/repo',
    );

    expect(entry.hasRunningSession).toBe(true);
    expect(entry.isSafeToClean).toBe(false);
    expect(entry.blockReason).toBe('running_session');
    expect(entry.isStale7d).toBe(false);
  });

  it('suppresses terminalPrState when server sessionSummary reports hasOpenPr:true', () => {
    const wt = makeWorktree({
      ownerWorkspaceCwd: '/repo',
      sessionSummary: {
        totalCount: 1,
        activeCount: 1,
        archivedCount: 0,
        runningCount: 0,
        activeWorkspaceCwds: ['/repo'],
        primarySessionId: 's-open',
        primarySessionWorkspaceCwd: '/repo',
        latestActivityAt: TEN_DAYS_AGO,
        hasOpenPr: true,
        terminalPrState: 'merged',
      },
    });
    const entry = classifyWorktreeGovernance(
      wt,
      makeReadyStatus(wt.path),
      [],
      NOW,
      '/repo',
    );
    expect(entry.terminalPrState).toBeNull();
    expect(entry.hasMergedOrClosedPr).toBe(false);
  });

  it('never marks a registered sibling workspace (isWorkspace:true) as safe to clean', () => {
    const siblingWs = makeWorktree({
      path: '/repo/.qwen/worktrees/ws-b',
      slug: 'ws-b',
      isWorkspace: true,
      ownerWorkspaceCwd: '/repo/.qwen/worktrees/ws-b',
      sessionSummary: {
        totalCount: 0,
        activeCount: 0,
        archivedCount: 0,
        runningCount: 0,
      },
    });

    const entry = classifyWorktreeGovernance(
      siblingWs,
      makeReadyStatus(siblingWs.path),
      [],
      NOW,
      '/repo',
    );

    expect(entry.isSafeToClean).toBe(false);
    expect(entry.blockReason).toBe('other_workspace');
    expect(entry.isCurrentWorkspaceCheckout).toBe(false);
    expect(entry.isOtherWorkspace).toBe(true);
    expect(entry.hasNoSession).toBe(false);
  });

  it('never marks a clean worktree with an active session in another workspace as safe to clean', () => {
    const otherActiveWt = makeWorktree({
      path: '/repo-b/.qwen/worktrees/wt-b',
      slug: 'wt-b',
      ownerWorkspaceCwd: '/repo-b',
      sessionSummary: {
        totalCount: 1,
        activeCount: 1,
        archivedCount: 0,
        runningCount: 0,
        activeWorkspaceCwds: ['/repo-b'],
        primarySessionId: 's-b-idle',
        primarySessionWorkspaceCwd: '/repo-b',
        primarySessionTitle: 'Idle sibling session',
        latestActivityAt: TEN_DAYS_AGO,
      },
    });

    const entry = classifyWorktreeGovernance(
      otherActiveWt,
      makeReadyStatus(otherActiveWt.path),
      [],
      NOW,
      '/repo-a',
    );

    expect(entry.isSafeToClean).toBe(false);
    expect(entry.blockReason).toBe('other_workspace_session');
    expect(entry.hasOtherWorkspaceActiveSession).toBe(true);
    expect(entry.isClean).toBe(true);

    // Even if both workspaces have active sessions, the foreign active session still protects it.
    const sharedActiveWt = makeWorktree({
      ownerWorkspaceCwd: '/repo-a',
      sessionSummary: {
        totalCount: 2,
        activeCount: 2,
        archivedCount: 0,
        runningCount: 0,
        activeWorkspaceCwds: ['/repo-a', '/repo-b'],
        primarySessionId: 's-a',
        primarySessionWorkspaceCwd: '/repo-a',
        latestActivityAt: ONE_DAY_AGO,
      },
    });
    const sharedEntry = classifyWorktreeGovernance(
      sharedActiveWt,
      makeReadyStatus(sharedActiveWt.path),
      [],
      NOW,
      '/repo-a',
    );
    expect(sharedEntry.isSafeToClean).toBe(false);
    expect(sharedEntry.blockReason).toBe('other_workspace_session');
  });

  it('falls back cleanly to client sessions when sessionSummary is absent (legacy daemon)', () => {
    const wt = makeWorktree();
    const clientSession: DaemonSessionSummary = {
      sessionId: 'legacy-1',
      workspaceCwd: '/repo',
      createdAt: new Date(NOW - SEVEN_DAYS_MS - 60_000).toISOString(),
      updatedAt: new Date(NOW - SEVEN_DAYS_MS - 60_000).toISOString(),
      prs: [{ number: 12, url: 'https://example/12', state: 'closed' }],
    };
    const entry = classifyWorktreeGovernance(
      wt,
      makeReadyStatus(wt.path),
      [clientSession],
      NOW,
      '/repo',
    );
    expect(entry.hasNoSession).toBe(false);
    expect(entry.terminalPrState).toBe('closed');
    expect(entry.isStale7d).toBe(true);
    expect(entry.isSafeToClean).toBe(true);
  });

  it('evaluates workspace scope, short names, and session display accurately', () => {
    expect(getWorkspaceShortName('/home/dev/qwen-code-x2/')).toBe(
      'qwen-code-x2',
    );
    expect(
      belongsToWorkspaceScope(
        makeWorktree({ ownerWorkspaceCwd: '/repo-b' }),
        '/repo-a',
      ),
    ).toBe(false);
    expect(
      belongsToWorkspaceScope(
        makeWorktree({
          ownerWorkspaceCwd: '/repo-b',
          sessionSummary: {
            totalCount: 1,
            activeCount: 1,
            archivedCount: 0,
            runningCount: 0,
            activeWorkspaceCwds: ['/repo-a'],
          },
        }),
        '/repo-a',
      ),
    ).toBe(true);

    const display = buildWorktreeSessionDisplay(
      makeWorktree({
        sessionSummary: {
          totalCount: 4,
          activeCount: 1,
          archivedCount: 3,
          runningCount: 1,
          primarySessionId: 's-primary',
          primarySessionWorkspaceCwd: '/repo-b',
          primarySessionTitle: 'Primary task',
        },
      }),
      [],
    );
    expect(display).toEqual({
      chips: [
        {
          sessionId: 's-primary',
          title: 'Primary task',
          workspaceCwd: '/repo-b',
          isLive: true,
        },
      ],
      overflowCount: 3,
      archivedCount: 3,
    });
  });
});
