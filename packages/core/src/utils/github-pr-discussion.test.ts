/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

import { execFile } from 'node:child_process';
import {
  GITHUB_PR_COMMENT_BODY_MAX,
  GITHUB_PR_DISCUSSION_BODY_MAX,
  GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
  GITHUB_PR_DISCUSSION_CURSOR_MAX,
  GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX,
  createGitHubPullRequestComment,
  createWorkspaceGitHubPullRequestComment,
  fetchGitHubPullRequestDiscussion,
  fetchWorkspaceGitHubPullRequestDiscussion,
  isValidGitHubDiscussionCursor,
  parseGitHubPullRequestDiscussionGraphQl,
  validateGitHubPullRequestCommentBody,
} from './github-pr-discussion.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_SHA = 'a'.repeat(40);

type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function mockExecOnce(result: {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}) {
  vi.mocked(execFile).mockImplementationOnce(((
    _file: string,
    _args: readonly string[] | undefined,
    _options: Record<string, unknown> | undefined,
    cb?: ExecCallback,
  ) => {
    const callback =
      typeof _options === 'function' ? (_options as ExecCallback) : cb;
    callback?.(result.error ?? null, result.stdout ?? '', result.stderr ?? '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function lastExecCall() {
  const calls = vi.mocked(execFile).mock.calls;
  const last = calls[calls.length - 1]!;
  return {
    binary: last[0] as string,
    args: last[1] as string[],
    options: last[2] as {
      cwd?: string;
      env?: Record<string, string | undefined>;
      timeout?: number;
    },
  };
}

function basePullRequest(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    number: 42,
    url: PR_URL,
    title: '  Add PR discussion panel  ',
    body: '## Summary\n\n- Line 1\n\t- Indented\r\nDone.',
    createdAt: '2026-12-16T10:00:00Z',
    updatedAt: '2026-12-17T11:00:00Z',
    headRefOid: HEAD_SHA,
    author: { login: 'octocat' },
    comments: {
      totalCount: 2,
      pageInfo: {
        hasPreviousPage: true,
        startCursor: 'Y3Vyc29yOnYyOpHOABCDEF==',
      },
      nodes: [
        {
          id: 'IC_2',
          author: { login: 'bob' },
          authorAssociation: 'MEMBER',
          createdAt: '2026-12-17T10:00:00Z',
          updatedAt: '2026-12-17T10:05:00Z',
          body: 'Second comment\n```ts\nconst x = 1;\n```',
          isMinimized: false,
          url: `${PR_URL}#issuecomment-2`,
        },
      ],
    },
    reviews: {
      pageInfo: { hasPreviousPage: false },
      nodes: [
        {
          id: 'PRR_1',
          fullDatabaseId: 101,
          state: 'APPROVED',
          author: { login: 'alice' },
          authorAssociation: 'OWNER',
          createdAt: '2026-12-17T08:00:00Z',
          submittedAt: '2026-12-17T09:00:00Z',
          updatedAt: '2026-12-17T09:00:00Z',
          body: '',
          url: `${PR_URL}#pullrequestreview-101`,
          commit: { oid: HEAD_SHA },
        },
        {
          id: 'PRR_EMPTY_COMMENT',
          fullDatabaseId: 102,
          state: 'COMMENTED',
          author: { login: 'carol' },
          createdAt: '2026-12-17T09:30:00Z',
          submittedAt: '2026-12-17T09:30:00Z',
          body: '   \n\t  ',
        },
        {
          id: 'PRR_PENDING',
          fullDatabaseId: 103,
          state: 'PENDING',
          author: { login: 'dave' },
          createdAt: '2026-12-17T09:45:00Z',
          body: 'Draft review not submitted',
        },
        {
          id: 'PRR_COMMENT_TEXT',
          fullDatabaseId: 104,
          state: 'COMMENTED',
          author: { login: 'carol' },
          authorAssociation: 'CONTRIBUTOR',
          createdAt: '2026-12-17T10:00:00Z',
          submittedAt: '2026-12-17T10:00:00Z',
          body: 'Non-empty review comment',
          url: `${PR_URL}#pullrequestreview-104`,
          commit: { oid: HEAD_SHA },
        },
      ],
    },
    reviewThreads: {
      pageInfo: { hasPreviousPage: false },
      nodes: [
        {
          id: 'PRRT_1',
          isResolved: false,
          isOutdated: true,
          path: 'packages/core/src/utils/github-pr-discussion.ts',
          line: 42,
          originalLine: 39,
          diffSide: 'RIGHT',
          comments: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                id: 'PRRC_1',
                author: { login: 'carol' },
                authorAssociation: 'MEMBER',
                createdAt: '2026-12-17T09:30:00Z',
                updatedAt: '2026-12-17T09:31:00Z',
                body: 'Consider extracting helper\n\n```ts\nfoo();\n```',
                diffHunk: '@@ -38,3 +40,4 @@\n+const x = 1;',
                url: `${PR_URL}#discussion_r1`,
                pullRequestReview: { state: 'COMMENTED' },
              },
            ],
          },
        },
      ],
    },
    ...overrides,
  };
}

function discussionPayload(
  prOverrides: Record<string, unknown> = {},
  envelope: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: basePullRequest(prOverrides),
      },
    },
    ...envelope,
  });
}

describe('github-pr-discussion', () => {
  let tmpDir: string;
  let gitDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-discussion-'));
    gitDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('validators', () => {
    it('validates GraphQL discussion cursors strictly', () => {
      expect(isValidGitHubDiscussionCursor('Y3Vyc29yOnYyOpHOABCDEF==')).toBe(
        true,
      );
      expect(
        isValidGitHubDiscussionCursor(
          'x'.repeat(GITHUB_PR_DISCUSSION_CURSOR_MAX),
        ),
      ).toBe(true);
      expect(isValidGitHubDiscussionCursor('')).toBe(false);
      expect(
        isValidGitHubDiscussionCursor(
          'x'.repeat(GITHUB_PR_DISCUSSION_CURSOR_MAX + 1),
        ),
      ).toBe(false);
      expect(isValidGitHubDiscussionCursor('abc def')).toBe(false);
      expect(isValidGitHubDiscussionCursor('abc\ndef')).toBe(false);
      expect(isValidGitHubDiscussionCursor('abc\u0000def')).toBe(false);
      expect(isValidGitHubDiscussionCursor('abc\u00A0def')).toBe(false);
      expect(isValidGitHubDiscussionCursor(null)).toBe(false);
      expect(isValidGitHubDiscussionCursor(['cursor'])).toBe(false);
    });

    it('validates comment bodies while keeping newlines and tabs', () => {
      expect(
        validateGitHubPullRequestCommentBody('  Line 1\n\tLine 2\r\n  '),
      ).toEqual({
        kind: 'ok',
        body: 'Line 1\n\tLine 2',
      });
      expect(
        validateGitHubPullRequestCommentBody(
          'a'.repeat(GITHUB_PR_COMMENT_BODY_MAX),
        ),
      ).toEqual({
        kind: 'ok',
        body: 'a'.repeat(GITHUB_PR_COMMENT_BODY_MAX),
      });
      expect(validateGitHubPullRequestCommentBody('   \n\t ')).toMatchObject({
        kind: 'error',
      });
      expect(
        validateGitHubPullRequestCommentBody(
          'a'.repeat(GITHUB_PR_COMMENT_BODY_MAX + 1),
        ),
      ).toMatchObject({ kind: 'error' });
      expect(
        validateGitHubPullRequestCommentBody('hello\u0000world'),
      ).toMatchObject({ kind: 'error' });
      expect(validateGitHubPullRequestCommentBody('\u000Chello')).toMatchObject(
        { kind: 'error' },
      );
      expect(validateGitHubPullRequestCommentBody(123)).toMatchObject({
        kind: 'error',
      });
    });
  });

  describe('parseGitHubPullRequestDiscussionGraphQl', () => {
    it('parses PR metadata, merges sorted comments+reviews, skips empty COMMENTED & PENDING reviews, and parses review threads', () => {
      const result = parseGitHubPullRequestDiscussionGraphQl(
        discussionPayload(),
        PR_URL,
      );
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') return;

      const d = result.discussion;
      expect(d.number).toBe(42);
      expect(d.url).toBe(PR_URL);
      expect(d.title).toBe('Add PR discussion panel');
      expect(d.author).toBe('octocat');
      expect(d.headSha).toBe(HEAD_SHA);
      expect(d.body).toBe('## Summary\n\n- Line 1\n\t- Indented\r\nDone.');
      expect(d.bodyTruncated).toBeUndefined();
      expect(d.commentsHasMore).toBe(true);
      expect(d.commentsBeforeCursor).toBe('Y3Vyc29yOnYyOpHOABCDEF==');
      expect(d.commentsTotalCount).toBe(2);
      expect(d.reviewsTruncated).toBeUndefined();
      expect(d.reviewThreadsTruncated).toBeUndefined();

      // Chronological merge: PRR_1 (09:00), then IC_2 (10:00) before PRR_COMMENT_TEXT (10:00) by id tie-break.
      expect(d.comments.map((c) => [c.id, c.kind, c.state])).toEqual([
        ['PRR_1', 'review', 'APPROVED'],
        ['IC_2', 'issue_comment', undefined],
        ['PRR_COMMENT_TEXT', 'review', 'COMMENTED'],
      ]);
      expect(d.comments[0]).toMatchObject({
        id: 'PRR_1',
        kind: 'review',
        author: 'alice',
        authorAssociation: 'OWNER',
        createdAt: '2026-12-17T09:00:00Z',
        state: 'APPROVED',
        commitOid: HEAD_SHA,
        body: '',
      });
      expect(d.comments[1]?.body).toBe(
        'Second comment\n```ts\nconst x = 1;\n```',
      );

      expect(d.reviewThreads).toHaveLength(1);
      expect(d.reviewThreads[0]).toEqual({
        id: 'PRRT_1',
        isResolved: false,
        isOutdated: true,
        path: 'packages/core/src/utils/github-pr-discussion.ts',
        line: 42,
        originalLine: 39,
        diffSide: 'RIGHT',
        comments: [
          {
            id: 'PRRC_1',
            author: 'carol',
            authorAssociation: 'MEMBER',
            createdAt: '2026-12-17T09:30:00Z',
            updatedAt: '2026-12-17T09:31:00Z',
            body: 'Consider extracting helper\n\n```ts\nfoo();\n```',
            diffHunk: '@@ -38,3 +40,4 @@\n+const x = 1;',
            url: `${PR_URL}#discussion_r1`,
          },
        ],
      });
    });

    it('strips disallowed control chars while preserving markdown formatting and enforces truncation bounds', () => {
      const longBody = `line1\u0000\u0007\u000B\u000C\u001F\u007F\n\t${'x'.repeat(GITHUB_PR_DISCUSSION_BODY_MAX + 50)}`;
      const longComment = `${'y'.repeat(GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX + 10)}`;
      const longHunk = `${'z'.repeat(GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX + 25)}`;
      const result = parseGitHubPullRequestDiscussionGraphQl(
        discussionPayload({
          body: longBody,
          comments: {
            totalCount: 1,
            pageInfo: { hasPreviousPage: false, startCursor: null },
            nodes: [
              {
                id: 'IC_LONG',
                author: null,
                createdAt: '2026-12-17T10:00:00Z',
                body: longComment,
                isMinimized: true,
              },
            ],
          },
          reviews: {
            pageInfo: { hasPreviousPage: true },
            nodes: [],
          },
          reviewThreads: {
            pageInfo: { hasPreviousPage: true },
            nodes: [
              {
                id: 'PRRT_LONG',
                isResolved: true,
                isOutdated: false,
                comments: {
                  pageInfo: { hasNextPage: true },
                  nodes: [
                    {
                      id: 'PRRC_LONG',
                      author: { login: 'alice' },
                      createdAt: '2026-12-17T10:00:00Z',
                      body: longComment,
                      diffHunk: longHunk,
                    },
                  ],
                },
              },
              {
                id: 'PRRT_PENDING_ONLY',
                isResolved: false,
                isOutdated: false,
                comments: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      id: 'PRRC_DRAFT',
                      author: { login: 'alice' },
                      createdAt: '2026-12-17T10:00:00Z',
                      body: 'draft inline',
                      pullRequestReview: { state: 'PENDING' },
                    },
                  ],
                },
              },
            ],
          },
        }),
        PR_URL,
      );
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') return;

      expect(result.discussion.body.startsWith('line1\n\t')).toBe(true);
      expect(result.discussion.body.length).toBe(GITHUB_PR_DISCUSSION_BODY_MAX);
      expect(result.discussion.bodyTruncated).toBe(true);
      expect(result.discussion.commentsHasMore).toBe(false);
      expect(result.discussion.commentsBeforeCursor).toBeUndefined();
      expect(result.discussion.reviewsTruncated).toBe(true);
      expect(result.discussion.reviewThreadsTruncated).toBe(true);

      expect(result.discussion.comments).toHaveLength(1);
      expect(result.discussion.comments[0]?.author).toBe('ghost');
      expect(result.discussion.comments[0]?.body.length).toBe(
        GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
      );
      expect(result.discussion.comments[0]?.bodyTruncated).toBe(true);
      expect(result.discussion.comments[0]?.isMinimized).toBe(true);

      expect(result.discussion.reviewThreads).toHaveLength(1);
      expect(result.discussion.reviewThreads[0]?.commentsTruncated).toBe(true);
      expect(
        result.discussion.reviewThreads[0]?.comments[0]?.bodyTruncated,
      ).toBe(true);
      expect(
        result.discussion.reviewThreads[0]?.comments[0]?.diffHunk?.length,
      ).toBe(GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX);
    });

    it('clears commentsHasMore when hasPreviousPage is true but startCursor is missing', () => {
      const result = parseGitHubPullRequestDiscussionGraphQl(
        discussionPayload({
          comments: {
            totalCount: 10,
            pageInfo: { hasPreviousPage: true, startCursor: null },
            nodes: [],
          },
        }),
        PR_URL,
      );
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') return;
      expect(result.discussion.commentsHasMore).toBe(false);
      expect(result.discussion.commentsBeforeCursor).toBeUndefined();
    });

    it('rejects mismatched PR numbers and classifies GraphQL errors', () => {
      expect(
        parseGitHubPullRequestDiscussionGraphQl(
          discussionPayload({ number: 999 }),
          PR_URL,
        ),
      ).toMatchObject({ kind: 'error', reason: 'failed' });

      expect(
        parseGitHubPullRequestDiscussionGraphQl(
          JSON.stringify({
            errors: [
              {
                type: 'NOT_FOUND',
                message: 'Could not resolve to a PullRequest',
              },
            ],
          }),
          PR_URL,
        ),
      ).toMatchObject({ kind: 'error', reason: 'not_found' });

      expect(
        parseGitHubPullRequestDiscussionGraphQl(
          JSON.stringify({
            errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }],
          }),
          PR_URL,
        ),
      ).toMatchObject({ kind: 'error', reason: 'forbidden' });
    });
  });

  describe('fetchWorkspaceGitHubPullRequestDiscussion', () => {
    it('resolves PR URL and executes initial full GraphQL query', async () => {
      mockExecOnce({
        stdout: JSON.stringify({ number: 42, url: PR_URL, state: 'OPEN' }),
      });
      mockExecOnce({ stdout: discussionPayload() });

      const result = await fetchWorkspaceGitHubPullRequestDiscussion(
        gitDir,
        42,
        { repo: 'QwenLM/qwen-code' },
      );
      expect(result.kind).toBe('ok');
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
      const firstArgs = vi.mocked(execFile).mock.calls[0]?.[1] as string[];
      expect(firstArgs).toEqual([
        'pr',
        'view',
        '42',
        '--json',
        'number,url,state',
        '--repo',
        'QwenLM/qwen-code',
      ]);
      const second = lastExecCall();
      expect(second.args).toContain('graphql');
      expect(second.args).toContain('--hostname');
      expect(second.args).toContain('github.com');
      expect(second.args).toContain('owner=QwenLM');
      expect(second.args).toContain('repo=qwen-code');
      expect(second.args).toContain('number=42');
      expect(second.args.some((a) => a.startsWith('before='))).toBe(false);
    });

    it('uses older-comments-only GraphQL query when before cursor is supplied', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 42,
                url: PR_URL,
                title: 'Add PR discussion panel',
                body: 'PR body',
                author: { login: 'octocat' },
                comments: {
                  totalCount: 75,
                  pageInfo: { hasPreviousPage: false, startCursor: 'OLD_1' },
                  nodes: [
                    {
                      id: 'IC_OLD',
                      author: { login: 'alice' },
                      createdAt: '2026-12-16T12:00:00Z',
                      body: 'Older comment',
                    },
                  ],
                },
              },
            },
          },
        }),
      });

      const result = await fetchGitHubPullRequestDiscussion(PR_URL, gitDir, {
        before: 'CURSOR_50',
      });
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') return;
      expect(result.discussion.comments).toHaveLength(1);
      expect(result.discussion.comments[0]?.id).toBe('IC_OLD');
      expect(result.discussion.commentsHasMore).toBe(false);
      expect(result.discussion.reviewThreads).toEqual([]);

      const call = lastExecCall();
      expect(call.args).toContain('before=CURSOR_50');
      const queryArg = call.args.find((a) => a.startsWith('query='));
      expect(queryArg).toContain('$before: String!');
      expect(queryArg).not.toContain('reviewThreads');
      expect(queryArg).not.toContain('reviews(last:');
    });

    it('rejects invalid before cursor without invoking gh', async () => {
      const result = await fetchWorkspaceGitHubPullRequestDiscussion(
        gitDir,
        42,
        { before: 'bad cursor' },
      );
      expect(result).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(execFile).not.toHaveBeenCalled();
    });

    it('dispatches enterprise host with port via GH_HOST instead of --hostname', async () => {
      const gheUrl = 'https://ghe.internal:8443/team/app/pull/7';
      mockExecOnce({
        stdout: discussionPayload({ number: 7, url: gheUrl }),
      });

      const result = await fetchGitHubPullRequestDiscussion(gheUrl, gitDir);
      expect(result.kind).toBe('ok');
      const call = lastExecCall();
      expect(call.args).not.toContain('--hostname');
      expect(call.options.env?.['GH_HOST']).toBe('ghe.internal:8443');
    });
  });

  describe('createWorkspaceGitHubPullRequestComment', () => {
    it('posts issue comment safely via -f body= even with leading dashes, @file tokens, and newlines', async () => {
      mockExecOnce({
        stdout: JSON.stringify({ number: 42, url: PR_URL, state: 'OPEN' }),
      });
      const trickyBody =
        '--not-a-flag\n@/etc/passwd\n@octocat please check `true` & 123';
      mockExecOnce({
        stdout: JSON.stringify({
          id: 987654321,
          user: { login: 'wenshao' },
          created_at: '2026-12-19T12:00:00Z',
          body: trickyBody,
          html_url: `${PR_URL}#issuecomment-987654321`,
        }),
      });

      const result = await createWorkspaceGitHubPullRequestComment(gitDir, 42, {
        body: `  ${trickyBody}  `,
        repo: 'QwenLM/qwen-code',
      });
      expect(result).toEqual({
        kind: 'ok',
        comment: {
          id: '987654321',
          author: 'wenshao',
          createdAt: '2026-12-19T12:00:00Z',
          body: trickyBody,
          url: `${PR_URL}#issuecomment-987654321`,
        },
      });

      const postCall = lastExecCall();
      expect(postCall.args).toContain('--method');
      expect(postCall.args).toContain('POST');
      expect(postCall.args).toContain(
        'repos/QwenLM/qwen-code/issues/42/comments',
      );
      const rawFlagIdx = postCall.args.indexOf('-f');
      expect(rawFlagIdx).toBeGreaterThan(-1);
      expect(postCall.args[rawFlagIdx + 1]).toBe(`body=${trickyBody}`);
      expect(postCall.args).not.toContain('-F');
    });

    it('rejects empty, oversized, or control-char body before invoking gh', async () => {
      expect(
        await createWorkspaceGitHubPullRequestComment(gitDir, 42, {
          body: '   ',
        }),
      ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(
        await createGitHubPullRequestComment(PR_URL, gitDir, {
          body: 'bad\u0007bell',
        }),
      ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(execFile).not.toHaveBeenCalled();
    });

    it('classifies forbidden and incomplete REST responses', async () => {
      mockExecOnce({
        error: Object.assign(new Error('Command failed'), { code: 1 }),
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
      });
      expect(
        await createGitHubPullRequestComment(PR_URL, gitDir, { body: 'Hi' }),
      ).toMatchObject({ kind: 'error', reason: 'forbidden' });

      mockExecOnce({
        stdout: JSON.stringify({ user: { login: 'wenshao' } }),
      });
      expect(
        await createGitHubPullRequestComment(PR_URL, gitDir, { body: 'Hi' }),
      ).toMatchObject({ kind: 'error', reason: 'failed' });
    });
  });
});
