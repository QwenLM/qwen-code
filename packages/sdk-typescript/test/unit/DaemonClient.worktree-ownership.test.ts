/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type {
  DaemonGitWorktree,
  DaemonGitWorktreeSessionSummary,
  DaemonGitWorktreeTerminalPrState,
  DaemonGitWorktreesResult,
} from '../../src/daemon/index.js';

describe('DaemonClient worktree ownership contract', () => {
  it('returns multi-workspace ownership and sessionSummary fields unchanged', async () => {
    const terminalPrState: DaemonGitWorktreeTerminalPrState = 'merged';
    const summary: DaemonGitWorktreeSessionSummary = {
      totalCount: 3,
      activeCount: 1,
      archivedCount: 2,
      runningCount: 1,
      activeWorkspaceCwds: ['/repo-b'],
      primarySessionId: 'sess-running',
      primarySessionWorkspaceCwd: '/repo-b',
      primarySessionTitle: 'Fix ownership',
      latestActivityAt: '2026-12-17T08:00:00.000Z',
      terminalPrState,
    };
    const payload: DaemonGitWorktreesResult = {
      v: 1,
      workspaceCwd: '/repo-a',
      available: true,
      worktrees: [
        {
          path: '/repo-a',
          head: 'a'.repeat(40),
          branch: 'main',
          detached: false,
          bare: false,
          isMain: true,
          isWorkspace: true,
          ownerWorkspaceCwd: '/repo-a',
          sessionSummary: {
            totalCount: 0,
            activeCount: 0,
            archivedCount: 0,
            runningCount: 0,
          },
        },
        {
          path: '/repo-b',
          head: 'b'.repeat(40),
          branch: 'feat/ws-b',
          detached: false,
          bare: false,
          isMain: false,
          isWorkspace: true,
          ownerWorkspaceCwd: '/repo-b',
          sessionSummary: summary,
          slug: 'ws-b',
        },
      ],
    };

    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const result = await client
      .workspaceByCwd('/repo-a')
      .workspaceGitWorktrees();
    expect(result).toEqual(payload);
    expect(result.worktrees[1]?.ownerWorkspaceCwd).toBe('/repo-b');
    expect(result.worktrees[1]?.sessionSummary).toEqual(summary);
  });

  it('remains backward-compatible when an older daemon omits ownership fields', async () => {
    const legacyEntry: DaemonGitWorktree = {
      path: '/repo/.qwen/worktrees/legacy',
      head: 'c'.repeat(40),
      branch: 'qwen/legacy',
      detached: false,
      bare: false,
      isMain: false,
      isWorkspace: false,
      slug: 'legacy',
    };
    const payload: DaemonGitWorktreesResult = {
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      worktrees: [legacyEntry],
    };

    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const result = await client.workspaceByCwd('/repo').workspaceGitWorktrees();
    expect(result.worktrees[0]?.ownerWorkspaceCwd).toBeUndefined();
    expect(result.worktrees[0]?.sessionSummary).toBeUndefined();
  });
});
