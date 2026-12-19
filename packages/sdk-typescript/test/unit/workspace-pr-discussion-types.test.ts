/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
  isDaemonGitHubPrDiscussionResponse,
  isDaemonWorkspacePrCreateCommentResult,
} from '../../src/daemon/workspace-pr-discussion-types.js';

function validComment(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'IC_1',
    kind: 'issue_comment',
    author: 'octocat',
    authorAssociation: 'MEMBER',
    createdAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:30:00Z',
    body: 'Looks good\n\n- item 1',
    bodyTruncated: false,
    isMinimized: false,
    url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
    ...overrides,
  };
}

function validThreadComment(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'PRRC_1',
    author: 'alice',
    authorAssociation: 'OWNER',
    createdAt: '2026-12-17T01:00:00Z',
    updatedAt: '2026-12-17T01:05:00Z',
    body: 'Nit: rename variable',
    bodyTruncated: false,
    diffHunk: '@@ -1,3 +1,3 @@\n-const a = 1;\n+const b = 1;',
    url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
    ...overrides,
  };
}

function validThread(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'PRRT_1',
    isResolved: false,
    isOutdated: false,
    path: 'src/index.ts',
    line: 12,
    originalLine: 10,
    diffSide: 'RIGHT',
    comments: [validThreadComment()],
    commentsTruncated: false,
    ...overrides,
  };
}

function validDiscussion(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    title: 'Add PR discussion panel',
    author: 'octocat',
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-17T02:00:00Z',
    headSha: 'a'.repeat(40),
    body: '## Description\n\nDetails here.',
    bodyTruncated: false,
    comments: [
      validComment(),
      validComment({
        id: 'PRR_1',
        kind: 'review',
        state: 'APPROVED',
        commitOid: 'a'.repeat(40),
      }),
    ],
    commentsHasMore: true,
    commentsBeforeCursor: 'Y3Vyc29yOnYyOpHOABCDEF==',
    commentsTotalCount: 55,
    reviewsTruncated: false,
    reviewThreads: [validThread()],
    reviewThreadsTruncated: false,
    ...overrides,
  };
}

function validResponse(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    workspaceCwd: '/work/repo',
    fetchedAt: 1_800_000_000_000,
    discussion: validDiscussion(),
    ...overrides,
  };
}

function validCreateCommentResult(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    workspaceCwd: '/work/repo',
    prNumber: 42,
    comment: {
      id: '987654',
      author: 'wenshao',
      createdAt: '2026-12-19T12:00:00Z',
      body: 'Thanks for the update!',
      url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-987654',
    },
    ...overrides,
  };
}

describe('workspace pr discussion wire types', () => {
  it('exports the capability name', () => {
    expect(WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY).toBe(
      'workspace_github_pr_discussion',
    );
  });

  it('accepts complete and minimal valid discussion responses', () => {
    expect(isDaemonGitHubPrDiscussionResponse(validResponse())).toBe(true);
    expect(
      isDaemonGitHubPrDiscussionResponse({
        v: 1,
        workspaceCwd: '/work/repo',
        fetchedAt: 0,
        discussion: {
          number: 1,
          url: 'https://github.com/org/repo/pull/1',
          title: 'Minimal',
          author: 'ghost',
          body: '',
          comments: [],
          commentsHasMore: false,
          reviewThreads: [],
        },
      }),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDiscussionResponse(
        validResponse({
          discussion: validDiscussion({
            reviewThreads: [
              validThread({
                path: undefined,
                line: undefined,
                originalLine: undefined,
                diffSide: 'LEFT',
                commentsTruncated: undefined,
              }),
            ],
          }),
        }),
      ),
    ).toBe(true);
  });

  it('rejects malformed discussion response envelopes and fields', () => {
    const withDiscussion = (patch: Record<string, unknown>) =>
      validResponse({ discussion: validDiscussion(patch) });
    const invalid: unknown[] = [
      null,
      undefined,
      'str',
      [],
      {},
      validResponse({ v: 2 }),
      validResponse({ workspaceCwd: 42 }),
      validResponse({ fetchedAt: -1 }),
      validResponse({ fetchedAt: Number.NaN }),
      validResponse({ discussion: null }),
      withDiscussion({ number: 0 }),
      withDiscussion({ number: 1.5 }),
      withDiscussion({ url: 123 }),
      withDiscussion({ title: undefined }),
      withDiscussion({ author: undefined }),
      withDiscussion({ createdAt: 123 }),
      withDiscussion({ updatedAt: null }),
      withDiscussion({ headSha: 42 }),
      withDiscussion({ body: undefined }),
      withDiscussion({ bodyTruncated: 'yes' }),
      withDiscussion({ comments: 'none' }),
      withDiscussion({ comments: [validComment({ kind: 'commit' })] }),
      withDiscussion({ comments: [validComment({ id: 1 })] }),
      withDiscussion({ comments: [validComment({ authorAssociation: 1 })] }),
      withDiscussion({ comments: [validComment({ commitOid: 1 })] }),
      withDiscussion({ comments: [validComment({ isMinimized: 'true' })] }),
      withDiscussion({ commentsHasMore: 'true' }),
      withDiscussion({ commentsBeforeCursor: 123 }),
      withDiscussion({ commentsTotalCount: -1 }),
      withDiscussion({ commentsTotalCount: 1.5 }),
      withDiscussion({ reviewsTruncated: 'true' }),
      withDiscussion({ reviewThreads: null }),
      withDiscussion({ reviewThreads: [validThread({ isResolved: 'no' })] }),
      withDiscussion({ reviewThreads: [validThread({ isOutdated: 1 })] }),
      withDiscussion({ reviewThreads: [validThread({ line: 0 })] }),
      withDiscussion({ reviewThreads: [validThread({ originalLine: -1 })] }),
      withDiscussion({ reviewThreads: [validThread({ diffSide: 'CENTER' })] }),
      withDiscussion({
        reviewThreads: [
          validThread({ comments: [validThreadComment({ diffHunk: 1 })] }),
        ],
      }),
      withDiscussion({ reviewThreadsTruncated: 'no' }),
    ];
    for (const sample of invalid) {
      expect(isDaemonGitHubPrDiscussionResponse(sample)).toBe(false);
    }
  });

  it('validates create-comment responses', () => {
    expect(
      isDaemonWorkspacePrCreateCommentResult(validCreateCommentResult()),
    ).toBe(true);
    expect(
      isDaemonWorkspacePrCreateCommentResult({
        v: 1,
        workspaceCwd: '/work/repo',
        prNumber: 42,
        comment: {
          id: 'IC_1',
          author: 'octocat',
          createdAt: '2026-12-19T12:00:00Z',
          body: 'Hi',
        },
      }),
    ).toBe(true);

    const invalid: unknown[] = [
      null,
      {},
      validCreateCommentResult({ v: 2 }),
      validCreateCommentResult({ workspaceCwd: null }),
      validCreateCommentResult({ prNumber: 0 }),
      validCreateCommentResult({ prNumber: '42' }),
      validCreateCommentResult({ comment: null }),
      validCreateCommentResult({
        comment: {
          id: 123,
          author: 'a',
          createdAt: '2026-12-19T12:00:00Z',
          body: 'Hi',
        },
      }),
      validCreateCommentResult({
        comment: {
          id: '123',
          author: 'a',
          createdAt: '2026-12-19T12:00:00Z',
          body: 'Hi',
          url: 99,
        },
      }),
    ];
    for (const sample of invalid) {
      expect(isDaemonWorkspacePrCreateCommentResult(sample)).toBe(false);
    }
  });
});
