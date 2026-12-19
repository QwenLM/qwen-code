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

const URL_BASE = 'https://github.com/QwenLM/qwen-code/pull/42';
const cmt = (o: Record<string, unknown> = {}) => ({
  id: 'IC_1',
  kind: 'issue_comment',
  author: 'octocat',
  authorAssociation: 'MEMBER',
  createdAt: '2026-12-17T00:00:00Z',
  updatedAt: '2026-12-17T00:30:00Z',
  body: 'Looks good',
  bodyTruncated: false,
  isMinimized: false,
  url: `${URL_BASE}#issuecomment-1`,
  ...o,
});
const thCmt = (o: Record<string, unknown> = {}) => ({
  id: 'PRRC_1',
  author: 'alice',
  authorAssociation: 'OWNER',
  createdAt: '2026-12-17T01:00:00Z',
  updatedAt: '2026-12-17T01:05:00Z',
  body: 'Nit',
  bodyTruncated: false,
  diffHunk: '@@ -1 +1 @@\n+b',
  url: `${URL_BASE}#discussion_r1`,
  ...o,
});
const th = (o: Record<string, unknown> = {}) => ({
  id: 'PRRT_1',
  isResolved: false,
  isOutdated: false,
  path: 'src/index.ts',
  line: 12,
  originalLine: 10,
  diffSide: 'RIGHT',
  comments: [thCmt()],
  commentsTruncated: false,
  ...o,
});
const disc = (o: Record<string, unknown> = {}) => ({
  number: 42,
  url: URL_BASE,
  title: 'Add PR discussion panel',
  author: 'octocat',
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-17T02:00:00Z',
  headSha: 'a'.repeat(40),
  body: 'Details',
  bodyTruncated: false,
  comments: [cmt(), cmt({ id: 'PRR_1', kind: 'review', state: 'APPROVED' })],
  commentsHasMore: true,
  commentsBeforeCursor: 'C1',
  commentsTotalCount: 55,
  reviewsTruncated: false,
  reviewThreads: [th()],
  reviewThreadsTruncated: false,
  ...o,
});
const resp = (o: Record<string, unknown> = {}) => ({
  v: 1,
  workspaceCwd: '/work/repo',
  fetchedAt: 1_800_000_000_000,
  discussion: disc(),
  ...o,
});
const created = (o: Record<string, unknown> = {}) => ({
  v: 1,
  workspaceCwd: '/work/repo',
  prNumber: 42,
  comment: {
    id: '987654',
    author: 'wenshao',
    createdAt: '2026-12-19T12:00:00Z',
    body: 'Thanks!',
    url: `${URL_BASE}#issuecomment-987654`,
  },
  ...o,
});

describe('workspace pr discussion wire types', () => {
  it('validates discussion and create-comment responses', () => {
    expect(WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY).toBe(
      'workspace_github_pr_discussion',
    );
    expect(isDaemonGitHubPrDiscussionResponse(resp())).toBe(true);
    expect(
      isDaemonGitHubPrDiscussionResponse({
        v: 1,
        workspaceCwd: '/w',
        fetchedAt: 0,
        discussion: {
          number: 1,
          url: URL_BASE,
          title: 'M',
          author: 'g',
          body: '',
          comments: [],
          commentsHasMore: false,
          reviewThreads: [],
        },
      }),
    ).toBe(true);
    expect(
      isDaemonGitHubPrDiscussionResponse(
        resp({
          discussion: disc({
            reviewThreads: [
              th({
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

    const badFields: Array<[string, unknown]> = [
      ['number', 0],
      ['number', 1.5],
      ['url', 123],
      ['title', undefined],
      ['author', undefined],
      ['createdAt', 123],
      ['updatedAt', null],
      ['headSha', 42],
      ['body', undefined],
      ['bodyTruncated', 'yes'],
      ['comments', 'none'],
      ['comments', [cmt({ kind: 'commit' })]],
      ['comments', [cmt({ id: 1 })]],
      ['comments', [cmt({ authorAssociation: 1 })]],
      ['comments', [cmt({ commitOid: 1 })]],
      ['comments', [cmt({ isMinimized: 'true' })]],
      ['commentsHasMore', 'true'],
      ['commentsBeforeCursor', 123],
      ['commentsTotalCount', -1],
      ['commentsTotalCount', 1.5],
      ['reviewsTruncated', 'true'],
      ['reviewThreads', null],
      ['reviewThreads', [th({ isResolved: 'no' })]],
      ['reviewThreads', [th({ isOutdated: 1 })]],
      ['reviewThreads', [th({ line: 0 })]],
      ['reviewThreads', [th({ originalLine: -1 })]],
      ['reviewThreads', [th({ diffSide: 'CENTER' })]],
      ['reviewThreads', [th({ comments: [thCmt({ diffHunk: 1 })] })]],
      ['reviewThreadsTruncated', 'no'],
    ];
    for (const s of [
      null,
      undefined,
      'str',
      [],
      {},
      resp({ v: 2 }),
      resp({ workspaceCwd: 42 }),
      resp({ fetchedAt: -1 }),
      resp({ fetchedAt: Number.NaN }),
      resp({ discussion: null }),
      ...badFields.map(([k, v]) => resp({ discussion: disc({ [k]: v }) })),
    ]) {
      expect(isDaemonGitHubPrDiscussionResponse(s)).toBe(false);
    }

    expect(isDaemonWorkspacePrCreateCommentResult(created())).toBe(true);
    expect(
      isDaemonWorkspacePrCreateCommentResult({
        v: 1,
        workspaceCwd: '/w',
        prNumber: 42,
        comment: { id: '1', author: 'a', createdAt: '2026', body: 'Hi' },
      }),
    ).toBe(true);
    for (const s of [
      null,
      {},
      created({ v: 2 }),
      created({ workspaceCwd: null }),
      created({ prNumber: 0 }),
      created({ prNumber: '42' }),
      created({ comment: null }),
      created({
        comment: { id: 1, author: 'a', createdAt: '2026', body: 'H' },
      }),
      created({
        comment: { id: '1', author: 'a', createdAt: '2026', body: 'H', url: 9 },
      }),
    ]) {
      expect(isDaemonWorkspacePrCreateCommentResult(s)).toBe(false);
    }
  });
});
