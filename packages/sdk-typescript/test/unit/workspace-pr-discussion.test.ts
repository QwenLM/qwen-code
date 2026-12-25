/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceGitHubPrComment,
  fetchWorkspaceGitHubPrDiscussion,
  replyToWorkspaceGitHubPrReviewThread,
  setWorkspaceGitHubPrReaction,
  setWorkspaceGitHubPrReviewThreadResolution,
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

  it('replies to review threads, updates resolution, and toggles reactions with validation', async () => {
    const replyClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        threadId: 'PRRT_1',
        comment: {
          id: 'PRRC_2',
          author: 'wenshao',
          createdAt: '2026-12-24T01:00:00Z',
          body: 'Done!',
        },
      }),
    };
    const reply = await replyToWorkspaceGitHubPrReviewThread(
      replyClient,
      'primary',
      42,
      'PRRT_1',
      { body: 'Done!' },
      { repo: 'org/repo' },
    );
    expect(reply.comment.id).toBe('PRRC_2');
    expect(replyClient.workspaceJsonRequest).toHaveBeenCalledWith(
      'primary',
      '/github/prs/42/review-threads/PRRT_1/replies?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/replies',
      {
        method: 'POST',
        body: { body: 'Done!' },
        mode: 'rest',
        timeoutMs: 90_000,
      },
    );
    await expect(
      replyToWorkspaceGitHubPrReviewThread(replyClient, 'primary', 42, '', {
        body: 'x',
      }),
    ).rejects.toThrow('non-empty string');

    const resolveClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        thread: {
          id: 'PRRT_1',
          isResolved: true,
          viewerCanResolve: false,
          viewerCanUnresolve: true,
        },
      }),
    };
    const resolved = await setWorkspaceGitHubPrReviewThreadResolution(
      resolveClient,
      'primary',
      42,
      'PRRT_1',
      { resolved: true },
    );
    expect(resolved.thread.isResolved).toBe(true);
    expect(resolveClient.workspaceJsonRequest).toHaveBeenCalledWith(
      'primary',
      '/github/prs/42/review-threads/PRRT_1/resolution',
      'POST /workspaces/:workspace/github/prs/:number/review-threads/:threadId/resolution',
      {
        method: 'POST',
        body: { resolved: true },
        mode: 'rest',
        timeoutMs: 90_000,
      },
    );

    const reactClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        subjectId: 'IC_1',
        content: 'THUMBS_UP',
        viewerHasReacted: true,
        reactionGroups: [
          { content: 'THUMBS_UP', count: 1, viewerHasReacted: true },
        ],
      }),
    };
    const reacted = await setWorkspaceGitHubPrReaction(
      reactClient,
      'primary',
      42,
      { subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' },
      { repo: 'org/repo' },
    );
    expect(reacted.reactionGroups).toHaveLength(1);
    expect(reactClient.workspaceJsonRequest).toHaveBeenCalledWith(
      'primary',
      '/github/prs/42/reactions?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/reactions',
      {
        method: 'POST',
        body: { subjectId: 'IC_1', content: 'THUMBS_UP', action: 'add' },
        mode: 'rest',
        timeoutMs: 90_000,
      },
    );
    await expect(
      setWorkspaceGitHubPrReaction(reactClient, 'primary', 42, {
        subjectId: 'IC_other',
        content: 'THUMBS_UP',
        action: 'add',
      }),
    ).rejects.toThrow('invalid PR reaction response');
  });

  it('rejects malformed S4 responses even when PR, thread, and subject identifiers match', async () => {
    const badReplyClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        threadId: 'PRRT_1',
        comment: {
          id: 'PRRC_2',
          author: 'wenshao',
          createdAt: '2026-12-24T01:00:00Z',
          // body omitted
        },
      }),
    };
    await expect(
      replyToWorkspaceGitHubPrReviewThread(
        badReplyClient,
        'primary',
        42,
        'PRRT_1',
        { body: 'Done!' },
      ),
    ).rejects.toThrow('invalid PR review thread reply response');

    const badResolutionClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        thread: { id: 'PRRT_1' }, // isResolved omitted
      }),
    };
    await expect(
      setWorkspaceGitHubPrReviewThreadResolution(
        badResolutionClient,
        'primary',
        42,
        'PRRT_1',
        { resolved: true },
      ),
    ).rejects.toThrow('invalid PR review thread resolution response');

    const badReactionClient = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        subjectId: 'IC_1',
        content: 'THUMBS_UP',
        viewerHasReacted: true,
        reactionGroups: 'not-an-array',
      }),
    };
    await expect(
      setWorkspaceGitHubPrReaction(badReactionClient, 'primary', 42, {
        subjectId: 'IC_1',
        content: 'THUMBS_UP',
        action: 'add',
      }),
    ).rejects.toThrow('invalid PR reaction response');
  });
});
