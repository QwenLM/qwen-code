/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type {
  DaemonGitWorktreeStatusBatchRequest,
  DaemonGitWorktreeStatusesResult,
} from '../../src/daemon/index.js';

describe('DaemonClient worktree status batch contract', () => {
  it('posts requested paths to the batch status route and returns items unchanged', async () => {
    const payload: DaemonGitWorktreeStatusesResult = {
      v: 1,
      items: [
        {
          path: '/repo',
          available: true,
          branch: 'main',
          detached: false,
          hasHead: true,
          staged: 1,
          unstaged: 2,
          untracked: 3,
          conflicted: 0,
          ahead: 4,
          behind: 5,
        },
        { path: '/repo/.qwen/worktrees/gone', available: false },
        { path: '/repo/.qwen/worktrees/broken', error: 'status_unavailable' },
      ],
    };
    let seenUrl = '';
    let seenMethod = '';
    let seenBody = '';
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenMethod = init?.method ?? 'GET';
        seenBody = String(init?.body ?? '');
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const request: DaemonGitWorktreeStatusBatchRequest = {
      paths: [
        '/repo',
        '/repo/.qwen/worktrees/gone',
        '/repo/.qwen/worktrees/broken',
      ],
    };
    const result = await client
      .workspaceByCwd('/repo')
      .workspaceGitWorktreeStatuses(request.paths);

    expect(seenMethod).toBe('POST');
    expect(seenUrl).toBe(
      'http://daemon/workspaces/%2Frepo/git/worktrees/statuses',
    );
    expect(JSON.parse(seenBody)).toEqual(request);
    expect(result).toEqual(payload);
  });
});
