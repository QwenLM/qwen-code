/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type {
  DaemonGitWorktreeArtifacts,
  DaemonGitWorktreesResult,
} from '../../src/daemon/index.js';

describe('DaemonClient worktree artifact markers contract', () => {
  it('passes root-level artifact markers through unchanged', async () => {
    const markers: DaemonGitWorktreeArtifacts = {
      hasNodeModules: true,
      hasDist: true,
    };
    const payload: DaemonGitWorktreesResult = {
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      worktrees: [
        {
          path: '/repo/.qwen/worktrees/heavy',
          head: 'a'.repeat(40),
          branch: 'qwen/heavy',
          detached: false,
          bare: false,
          isMain: false,
          isWorkspace: false,
          slug: 'heavy',
          ...markers,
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

    const result = await client.workspaceByCwd('/repo').workspaceGitWorktrees();
    expect(result).toEqual(payload);
    expect(result.worktrees[0]?.hasNodeModules).toBe(true);
    expect(result.worktrees[0]?.hasDist).toBe(true);
  });

  it('stays backward-compatible when an older daemon omits artifact markers', async () => {
    const payload: DaemonGitWorktreesResult = {
      v: 1,
      workspaceCwd: '/repo',
      available: true,
      worktrees: [
        {
          path: '/repo/.qwen/worktrees/legacy',
          head: 'b'.repeat(40),
          branch: 'qwen/legacy',
          detached: false,
          bare: false,
          isMain: false,
          isWorkspace: false,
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

    const result = await client.workspaceByCwd('/repo').workspaceGitWorktrees();
    expect(result.worktrees[0]?.hasNodeModules).toBeUndefined();
    expect(result.worktrees[0]?.hasDist).toBeUndefined();
  });
});
