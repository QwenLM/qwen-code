/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceGitHubPrComment,
  fetchWorkspaceGitHubPrDiscussion,
} from '../../src/daemon/workspace-pr-discussion.js';

function makeClient(response: unknown) {
  return {
    workspaceJsonRequest: vi.fn().mockResolvedValue(response),
  };
}

describe('workspace-pr-discussion SDK helpers', () => {
  it('fetches PR discussion with refresh, before cursor, and selector query params', async () => {
    const client = makeClient({
      v: 1,
      workspaceCwd: '/repo',
      fetchedAt: 1_800_000_000_000,
      discussion: {
        number: 42,
        url: 'https://github.com/org/repo/pull/42',
        title: 'Add PR discussion panel',
        author: 'alice',
        body: 'Body text',
        comments: [],
        commentsHasMore: true,
        commentsBeforeCursor: 'CURSOR_1',
        commentsTotalCount: 60,
        reviewThreads: [],
      },
    });

    const controller = new AbortController();
    const result = await fetchWorkspaceGitHubPrDiscussion(
      client,
      '/tmp/org/my repo',
      42,
      {
        refresh: true,
        before: 'CURSOR_2',
        repo: 'org/repo',
        cwd: '/tmp/org/my repo/.qwen/worktrees/w1',
        sessionId: 'sess-1',
        signal: controller.signal,
      },
    );
    expect(result.discussion.number).toBe(42);
    expect(result.discussion.commentsBeforeCursor).toBe('CURSOR_1');
    expect(client.workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Ftmp%2Forg%2Fmy%20repo',
      '/github/prs/42/discussion?refresh=1&before=CURSOR_2&cwd=%2Ftmp%2Forg%2Fmy+repo%2F.qwen%2Fworktrees%2Fw1&sessionId=sess-1&repo=org%2Frepo',
      'GET /workspaces/:workspace/github/prs/:number/discussion',
      { mode: 'rest', timeoutMs: 200_000, signal: controller.signal },
    );

    await expect(
      fetchWorkspaceGitHubPrDiscussion(client, 'primary', 99),
    ).rejects.toThrow('invalid PR discussion response');
    await expect(
      fetchWorkspaceGitHubPrDiscussion(client, 'primary', 0),
    ).rejects.toThrow('positive integer');
  });

  it('creates PR issue comment and validates response PR number', async () => {
    const client = makeClient({
      v: 1,
      workspaceCwd: '/repo',
      prNumber: 42,
      comment: {
        id: '987654',
        author: 'wenshao',
        createdAt: '2026-12-19T12:00:00Z',
        body: 'LGTM!',
        url: 'https://github.com/org/repo/pull/42#issuecomment-987654',
      },
    });

    const result = await createWorkspaceGitHubPrComment(
      client,
      'primary',
      42,
      { body: 'LGTM!' },
      { repo: 'org/repo', cwd: '/repo', sessionId: 'sess-1' },
    );
    expect(result.comment.id).toBe('987654');
    expect(client.workspaceJsonRequest).toHaveBeenCalledWith(
      'primary',
      '/github/prs/42/comments?cwd=%2Frepo&sessionId=sess-1&repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/comments',
      {
        method: 'POST',
        body: { body: 'LGTM!' },
        mode: 'rest',
        timeoutMs: 90_000,
      },
    );

    await expect(
      createWorkspaceGitHubPrComment(client, 'primary', 99, { body: 'Hi' }),
    ).rejects.toThrow('invalid PR comment response');
    await expect(
      createWorkspaceGitHubPrComment(client, 'primary', -1, { body: 'Hi' }),
    ).rejects.toThrow('positive integer');
  });
});
