/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

import { execFile } from 'node:child_process';
import {
  GITHUB_PR_COMMENT_BODY_MAX,
  GITHUB_PR_DISCUSSION_BODY_MAX,
  GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX,
  GITHUB_PR_DISCUSSION_CURSOR_MAX,
  GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX,
  createGitHubPullRequestComment,
  fetchGitHubPullRequestDiscussion,
  fetchWorkspaceGitHubPullRequestDiscussion,
  isValidGitHubDiscussionCursor,
  parseGitHubPullRequestDiscussionGraphQl,
  validateGitHubPullRequestCommentBody,
} from './github-pr-discussion.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_SHA = 'a'.repeat(40);
type ExecCb = (error: Error | null, stdout: string, stderr: string) => void;

function mockExecOnce(res: {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}) {
  vi.mocked(execFile).mockImplementationOnce(((
    _f: string,
    _a: readonly string[] | undefined,
    opts: Record<string, unknown> | undefined,
    cb?: ExecCb,
  ) => {
    const fn = typeof opts === 'function' ? (opts as ExecCb) : cb;
    fn?.(res.error ?? null, res.stdout ?? '', res.stderr ?? '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function lastExecCall() {
  const last = vi.mocked(execFile).mock.calls.at(-1)!;
  return {
    binary: last[0] as string,
    args: last[1] as string[],
    options: last[2] as {
      cwd?: string;
      env?: Record<string, string | undefined>;
    },
  };
}

function discussionPayload(
  prOverrides: Record<string, unknown> = {},
  envelope: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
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
                url: 'javascript:alert(1)',
              },
            ],
          },
          reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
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
          ...prOverrides,
        },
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

  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('validates cursors and comment bodies strictly while keeping newlines/tabs', () => {
    expect(isValidGitHubDiscussionCursor('Y3Vyc29yOnYyOpHOABCDEF==')).toBe(
      true,
    );
    expect(
      isValidGitHubDiscussionCursor(
        'x'.repeat(GITHUB_PR_DISCUSSION_CURSOR_MAX),
      ),
    ).toBe(true);
    for (const bad of [
      '',
      'x'.repeat(GITHUB_PR_DISCUSSION_CURSOR_MAX + 1),
      'abc def',
      'abc\ndef',
      'abc\u0000def',
      'abc\u00A0def',
      null,
      ['cursor'],
    ]) {
      expect(isValidGitHubDiscussionCursor(bad)).toBe(false);
    }

    expect(
      validateGitHubPullRequestCommentBody('  Line 1\n\tLine 2\r\n  '),
    ).toEqual({ kind: 'ok', body: 'Line 1\n\tLine 2' });
    expect(
      validateGitHubPullRequestCommentBody(
        'a'.repeat(GITHUB_PR_COMMENT_BODY_MAX),
      ),
    ).toEqual({ kind: 'ok', body: 'a'.repeat(GITHUB_PR_COMMENT_BODY_MAX) });
    for (const bad of [
      '   \n\t ',
      'a'.repeat(GITHUB_PR_COMMENT_BODY_MAX + 1),
      'hello\u0000world',
      '\u000Chello',
      123,
    ]) {
      expect(validateGitHubPullRequestCommentBody(bad)).toMatchObject({
        kind: 'error',
      });
    }
  });

  it('parses metadata, merges sorted comments+reviews, skips empty/PENDING reviews, and parses threads', () => {
    // createdAt stays distinct from submittedAt so precedence is observable.
    const review = (
      id: string | undefined,
      state: string,
      author: string,
      ts: string,
      body: string,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      state,
      author: { login: author },
      createdAt: '2026-12-17T00:00:00Z',
      submittedAt: ts,
      body,
      ...extra,
    });
    const res = parseGitHubPullRequestDiscussionGraphQl(
      discussionPayload({
        reviews: {
          pageInfo: { hasPreviousPage: false },
          nodes: [
            review(
              undefined,
              'APPROVED',
              'erin',
              '2026-12-17T08:00:00Z',
              'db-id review',
              { fullDatabaseId: 90210 },
            ),
            review('PRR_1', 'APPROVED', 'alice', '2026-12-17T09:00:00Z', '', {
              authorAssociation: 'OWNER',
              url: `${PR_URL}#pullrequestreview-101`,
              commit: { oid: HEAD_SHA },
            }),
            review(
              'PRR_EMPTY',
              'COMMENTED',
              'carol',
              '2026-12-17T09:30:00Z',
              '   \n\t  ',
            ),
            review(
              'PRR_PENDING',
              'PENDING',
              'dave',
              '2026-12-17T09:45:00Z',
              'Draft',
            ),
            review(
              'PRR_COMMENT_TEXT',
              'COMMENTED',
              'carol',
              '2026-12-17T10:00:00Z',
              'Non-empty review comment',
              {
                authorAssociation: 'CONTRIBUTOR',
                url: 'https://u:p@github.com/QwenLM/qwen-code/pull/42#r104',
                commit: { oid: HEAD_SHA },
              },
            ),
            review(
              'PRR_NO_SUBMIT',
              'APPROVED',
              'frank',
              '',
              'created fallback',
              { submittedAt: undefined, createdAt: '2026-12-17T11:00:00Z' },
            ),
          ],
        },
      }),
      PR_URL,
    );
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    const d = res.discussion;
    expect(d).toMatchObject({
      number: 42,
      url: PR_URL,
      title: 'Add PR discussion panel',
      author: 'octocat',
      headSha: HEAD_SHA,
      body: '## Summary\n\n- Line 1\n\t- Indented\r\nDone.',
      commentsHasMore: true,
      commentsBeforeCursor: 'Y3Vyc29yOnYyOpHOABCDEF==',
      commentsTotalCount: 2,
    });
    expect(d.bodyTruncated).toBeUndefined();
    expect(d.reviewsTruncated).toBeUndefined();
    expect(d.reviewThreadsTruncated).toBeUndefined();
    // Chronological merge with id tie-break at 10:00Z; id falls back to
    // fullDatabaseId when the GraphQL node id is absent.
    expect(d.comments.map((c) => [c.id, c.kind, c.state])).toEqual([
      ['90210', 'review', 'APPROVED'],
      ['PRR_1', 'review', 'APPROVED'],
      ['IC_2', 'issue_comment', undefined],
      ['PRR_COMMENT_TEXT', 'review', 'COMMENTED'],
      ['PRR_NO_SUBMIT', 'review', 'APPROVED'],
    ]);
    // submittedAt (09:00Z) wins over createdAt (00:00Z).
    expect(d.comments[1]).toMatchObject({
      author: 'alice',
      authorAssociation: 'OWNER',
      createdAt: '2026-12-17T09:00:00Z',
      commitOid: HEAD_SHA,
      body: '',
    });
    // Without submittedAt, createdAt is the fallback.
    expect(d.comments[4]?.createdAt).toBe('2026-12-17T11:00:00Z');
    // Non-http and credential-bearing URLs are dropped, not normalized.
    expect(d.comments.map((c) => c.url)).toEqual([
      undefined,
      `${PR_URL}#pullrequestreview-101`,
      undefined,
      undefined,
      undefined,
    ]);
    expect(d.reviewThreads).toEqual([
      {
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
      },
    ]);
  });

  it('strips disallowed control chars, bounds lengths, skips pending-only threads, and clears missing startCursor', () => {
    const longBody = `line1\u0000\u0007\u000B\u000C\u001F\u007F\n\t${'x'.repeat(GITHUB_PR_DISCUSSION_BODY_MAX + 50)}`;
    const cMax = GITHUB_PR_DISCUSSION_COMMENT_BODY_MAX;
    // Cut lands mid surrogate pair, so bounding must back off one unit.
    const longComment = 'y'.repeat(cMax - 1) + '🚀tail';
    const longHunk = 'z'.repeat(GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX + 25);
    const res = parseGitHubPullRequestDiscussionGraphQl(
      discussionPayload({
        body: longBody,
        comments: {
          totalCount: 1,
          pageInfo: { hasPreviousPage: true, startCursor: null },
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
        reviews: { pageInfo: { hasPreviousPage: true }, nodes: [] },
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
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.discussion.body.startsWith('line1\n\t')).toBe(true);
    expect(res.discussion.body.length).toBe(GITHUB_PR_DISCUSSION_BODY_MAX);
    expect(res.discussion.bodyTruncated).toBe(true);
    expect(res.discussion.commentsHasMore).toBe(false);
    expect(res.discussion.commentsBeforeCursor).toBeUndefined();
    expect(res.discussion.reviewsTruncated).toBe(true);
    expect(res.discussion.reviewThreadsTruncated).toBe(true);
    expect(res.discussion.comments[0]).toMatchObject({
      author: 'ghost',
      bodyTruncated: true,
      isMinimized: true,
    });
    expect(res.discussion.comments[0]?.body.length).toBe(cMax - 1);
    expect(res.discussion.reviewThreads).toHaveLength(1);
    expect(res.discussion.reviewThreads[0]?.commentsTruncated).toBe(true);
    expect(res.discussion.reviewThreads[0]?.comments[0]?.diffHunk?.length).toBe(
      GITHUB_PR_DISCUSSION_DIFF_HUNK_MAX,
    );
  });

  it.each([
    { total: 21, expectTruncated: false, expectCount: 21 },
    { total: 25, expectTruncated: false, expectCount: 25 },
    { total: 26, expectTruncated: true, expectCount: 25 },
  ])(
    'merges latestComments into long review threads ($total comments) and reports truncation only when a gap remains',
    ({ total, expectTruncated, expectCount }) => {
      const firstPage = Array.from({ length: 20 }, (_, i) => ({
        id: `PRRC_${i + 1}`,
        author: { login: 'alice' },
        createdAt: `2026-12-17T10:${String(i).padStart(2, '0')}:00Z`,
        body: `comment ${i + 1}`,
      }));
      const latest = Array.from({ length: 5 }, (_, i) => {
        const commentNumber = total - 4 + i;
        return {
          id: `PRRC_${commentNumber}`,
          author: { login: 'bob' },
          createdAt: `2026-12-17T10:${String(commentNumber + 1).padStart(2, '0')}:00Z`,
          body: `latest ${commentNumber}`,
        };
      });
      const raw = JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              url: PR_URL,
              title: 'Threaded PR',
              body: 'Body',
              author: { login: 'octocat' },
              comments: {
                totalCount: 0,
                pageInfo: { hasPreviousPage: false },
                nodes: [],
              },
              reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
              reviewThreads: {
                pageInfo: { hasPreviousPage: false },
                nodes: [
                  {
                    id: 'PRRT_LONG',
                    isResolved: false,
                    isOutdated: false,
                    comments: {
                      totalCount: total,
                      pageInfo: { hasNextPage: true },
                      nodes: firstPage,
                    },
                    latestComments: { nodes: latest },
                  },
                ],
              },
            },
          },
        },
      });
      const res = parseGitHubPullRequestDiscussionGraphQl(raw, PR_URL);
      expect(res.kind).toBe('ok');
      if (res.kind !== 'ok') return;
      const thread = res.discussion.reviewThreads[0]!;
      expect(Boolean(thread.commentsTruncated)).toBe(expectTruncated);
      expect(thread.comments).toHaveLength(expectCount);
      expect(thread.comments.at(-1)?.id).toBe(`PRRC_${total}`);
      if (expectTruncated) {
        expect(thread.comments.some((c) => c.id === 'PRRC_21')).toBe(false);
      }
    },
  );

  it('requests latestComments and thread totalCount in the discussion GraphQL query', async () => {
    mockExecOnce({ stdout: discussionPayload() });
    const res = await fetchGitHubPullRequestDiscussion(PR_URL, gitDir);
    expect(res.kind).toBe('ok');
    const queryArg =
      lastExecCall().args.find((a) => a.startsWith('query=')) ?? '';
    expect(queryArg).toMatch(
      /comments\(first: 20\)\s*\{\s*totalCount\s+pageInfo\s*\{\s*hasNextPage/,
    );
    expect(queryArg).toContain('latestComments: comments(last: 5)');
  });

  it.each([
    ['mismatched number', discussionPayload({ number: 999 }), 'failed'],
    [
      'NOT_FOUND',
      JSON.stringify({ errors: [{ type: 'NOT_FOUND', message: 'missing' }] }),
      'not_found',
    ],
    [
      'FORBIDDEN',
      JSON.stringify({ errors: [{ type: 'FORBIDDEN', message: 'denied' }] }),
      'forbidden',
    ],
  ])('classifies GraphQL error (%s)', (_label, raw, reason) => {
    expect(parseGitHubPullRequestDiscussionGraphQl(raw, PR_URL)).toMatchObject({
      kind: 'error',
      reason,
    });
  });

  it('fetches workspace discussion, pages older comments with before, rejects bad cursor, and sets GH_HOST for port hosts', async () => {
    mockExecOnce({
      stdout: JSON.stringify({ number: 42, url: PR_URL, state: 'OPEN' }),
    });
    mockExecOnce({ stdout: discussionPayload() });
    const first = await fetchWorkspaceGitHubPullRequestDiscussion(gitDir, 42, {
      repo: 'QwenLM/qwen-code',
    });
    expect(first.kind).toBe('ok');
    expect(vi.mocked(execFile).mock.calls[0]?.[1]).toEqual([
      'pr',
      'view',
      '42',
      '--json',
      'number,url,state',
      '--repo',
      'QwenLM/qwen-code',
    ]);
    const gqlCall = lastExecCall();
    expect(gqlCall.args).toEqual(
      expect.arrayContaining([
        'graphql',
        '--hostname',
        'github.com',
        'owner=QwenLM',
        'repo=qwen-code',
        'number=42',
      ]),
    );
    expect(gqlCall.args.some((a) => a.startsWith('before='))).toBe(false);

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
    const paged = await fetchGitHubPullRequestDiscussion(PR_URL, gitDir, {
      before: 'CURSOR_50',
    });
    expect(paged.kind).toBe('ok');
    if (paged.kind === 'ok') {
      expect(paged.discussion.comments[0]?.id).toBe('IC_OLD');
      expect(paged.discussion.reviewThreads).toEqual([]);
    }
    const pageArgs = lastExecCall().args;
    expect(pageArgs).toContain('before=CURSOR_50');
    const q = pageArgs.find((a) => a.startsWith('query=')) ?? '';
    expect(q).toContain('$before: String!');
    expect(q).not.toContain('reviewThreads');
    expect(q).not.toContain('reviews(last:');

    vi.mocked(execFile).mockClear();
    expect(
      await fetchWorkspaceGitHubPullRequestDiscussion(gitDir, 42, {
        before: 'bad cursor',
      }),
    ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
    expect(execFile).not.toHaveBeenCalled();

    const gheUrl = 'https://ghe.internal:8443/team/app/pull/7';
    mockExecOnce({ stdout: discussionPayload({ number: 7, url: gheUrl }) });
    expect((await fetchGitHubPullRequestDiscussion(gheUrl, gitDir)).kind).toBe(
      'ok',
    );
    expect(lastExecCall().args).not.toContain('--hostname');
    expect(lastExecCall().options.env?.['GH_HOST']).toBe('ghe.internal:8443');

    // A vetoed resolved host must never reach the GraphQL call.
    vi.mocked(execFile).mockClear();
    mockExecOnce({
      stdout: JSON.stringify({
        number: 42,
        url: 'https://evil.example/o/r/pull/42',
        state: 'OPEN',
      }),
    });
    expect(
      await fetchWorkspaceGitHubPullRequestDiscussion(gitDir, 42, {
        isResolvedHostAllowed: async () => false,
      }),
    ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('creates PR issue comments safely via -f body=, rejects invalid input, and classifies errors', async () => {
    const trickyBody =
      '--not-a-flag\n@/etc/passwd\n@octocat please check `true` & 123';
    mockExecOnce({
      stdout: JSON.stringify({
        id: 987654321,
        node_id: 'IC_kwDO_TEST_NODE_987654321',
        user: { login: 'wenshao' },
        created_at: '2026-12-19T12:00:00Z',
        body: trickyBody,
        html_url: `${PR_URL}#issuecomment-987654321`,
      }),
    });
    const posted = await createGitHubPullRequestComment(PR_URL, gitDir, {
      body: `  ${trickyBody}  `,
    });
    expect(posted).toEqual({
      kind: 'ok',
      comment: {
        id: 'IC_kwDO_TEST_NODE_987654321',
        author: 'wenshao',
        createdAt: '2026-12-19T12:00:00Z',
        body: trickyBody,
        url: `${PR_URL}#issuecomment-987654321`,
      },
    });
    const postArgs = lastExecCall().args;
    expect(postArgs).toEqual(
      expect.arrayContaining([
        '--method',
        'POST',
        'repos/QwenLM/qwen-code/issues/42/comments',
      ]),
    );
    expect(postArgs[postArgs.indexOf('-f') + 1]).toBe(`body=${trickyBody}`);
    expect(postArgs).not.toContain('-F');

    mockExecOnce({
      stdout: JSON.stringify({
        id: 555,
        user: { login: 'wenshao' },
        created_at: '2026-12-19T12:05:00Z',
        body: 'Numeric fallback',
      }),
    });
    expect(
      await createGitHubPullRequestComment(PR_URL, gitDir, {
        body: 'Numeric fallback',
      }),
    ).toMatchObject({ kind: 'ok', comment: { id: '555' } });

    vi.mocked(execFile).mockClear();
    expect(
      await createGitHubPullRequestComment(PR_URL, gitDir, { body: '   ' }),
    ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
    expect(
      await createGitHubPullRequestComment(PR_URL, gitDir, {
        body: 'bad\u0007bell',
      }),
    ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
    expect(execFile).not.toHaveBeenCalled();

    mockExecOnce({
      error: Object.assign(new Error('Command failed'), { code: 1 }),
      stderr: 'gh: Resource not accessible by integration (HTTP 403)',
    });
    expect(
      await createGitHubPullRequestComment(PR_URL, gitDir, { body: 'Hi' }),
    ).toMatchObject({ kind: 'error', reason: 'forbidden' });

    mockExecOnce({ stdout: JSON.stringify({ user: { login: 'wenshao' } }) });
    expect(
      await createGitHubPullRequestComment(PR_URL, gitDir, { body: 'Hi' }),
    ).toMatchObject({ kind: 'error', reason: 'failed' });
  });
});
