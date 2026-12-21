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

describe('workspace-pr-discussion SDK helpers', () => {
  it('fetches PR discussion, creates comments, and rejects bad PR numbers/responses', async () => {
    const discClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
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
      }),
    };
    const ac = new AbortController();
    const disc = await fetchWorkspaceGitHubPrDiscussion(
      discClient,
      '/tmp/org/my repo',
      42,
      {
        refresh: true,
        before: 'CURSOR_2',
        repo: 'org/repo',
        cwd: '/tmp/org/my repo/.qwen/worktrees/w1',
        sessionId: 'sess-1',
        signal: ac.signal,
      },
    );
    expect(disc.discussion.commentsBeforeCursor).toBe('CURSOR_1');
    expect(discClient.workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Ftmp%2Forg%2Fmy%20repo',
      '/github/prs/42/discussion?refresh=1&before=CURSOR_2&cwd=%2Ftmp%2Forg%2Fmy+repo%2F.qwen%2Fworktrees%2Fw1&sessionId=sess-1&repo=org%2Frepo',
      'GET /workspaces/:workspace/github/prs/:number/discussion',
      {
        mode: 'rest',
        conditionalGet: true,
        timeoutMs: 200_000,
        signal: ac.signal,
      },
    );
    await expect(
      fetchWorkspaceGitHubPrDiscussion(discClient, 'primary', 99),
    ).rejects.toThrow('invalid PR discussion response');
    await expect(
      fetchWorkspaceGitHubPrDiscussion(discClient, 'primary', 0),
    ).rejects.toThrow('positive integer');

    const postClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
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
      }),
    };
    const created = await createWorkspaceGitHubPrComment(
      postClient,
      'primary',
      42,
      { body: 'LGTM!' },
      { repo: 'org/repo', cwd: '/repo', sessionId: 'sess-1' },
    );
    expect(created.comment.id).toBe('987654');
    expect(postClient.workspaceJsonRequest).toHaveBeenCalledWith(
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
      createWorkspaceGitHubPrComment(postClient, 'primary', 99, { body: 'Hi' }),
    ).rejects.toThrow('invalid PR comment response');
    await expect(
      createWorkspaceGitHubPrComment(postClient, 'primary', -1, { body: 'Hi' }),
    ).rejects.toThrow('positive integer');
  });
});
