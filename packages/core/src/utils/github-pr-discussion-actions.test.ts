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
  parseGitHubPullRequestDiscussionGraphQl,
  parseReactionGroups,
} from './github-pr-discussion.js';
import {
  replyToGitHubPullRequestReviewThread,
  setGitHubPullRequestReaction,
  setGitHubPullRequestReviewThreadResolution,
} from './github-pr-discussion-actions.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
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

describe('github-pr-discussion S4 parsing & mutations', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-disc-actions-'));
    vi.mocked(execFile).mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses PR id, canonical non-empty reactionGroups, and thread viewerCan* flags', () => {
    const raw = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: 'PR_kwDO42',
            number: 42,
            url: PR_URL,
            title: 'S4 test',
            body: 'Description',
            author: { login: 'alice' },
            reactionGroups: [
              {
                content: 'EYES',
                viewerHasReacted: false,
                reactors: { totalCount: 2 },
              },
              {
                content: 'THUMBS_UP',
                viewerHasReacted: true,
                reactors: { totalCount: 3 },
              },
              {
                content: 'HEART',
                viewerHasReacted: false,
                reactors: { totalCount: 0 },
              },
              {
                content: 'BOGUS',
                viewerHasReacted: true,
                reactors: { totalCount: 1 },
              },
            ],
            comments: {
              totalCount: 1,
              pageInfo: { hasPreviousPage: false, startCursor: null },
              nodes: [
                {
                  id: 'IC_1',
                  author: { login: 'bob' },
                  createdAt: '2026-12-20T00:00:00Z',
                  body: 'Nice!',
                  reactionGroups: [
                    {
                      content: 'ROCKET',
                      viewerHasReacted: true,
                      reactors: { totalCount: 1 },
                    },
                  ],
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
                  isOutdated: false,
                  viewerCanReply: true,
                  viewerCanResolve: true,
                  viewerCanUnresolve: false,
                  path: 'src/a.ts',
                  line: 10,
                  comments: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        id: 'PRRC_1',
                        author: { login: 'carol' },
                        createdAt: '2026-12-20T00:01:00Z',
                        body: 'Please rename.',
                        reactionGroups: [
                          {
                            content: 'THUMBS_UP',
                            viewerHasReacted: false,
                            reactors: { totalCount: 1 },
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    });
    const parsed = parseGitHubPullRequestDiscussionGraphQl(raw, PR_URL);
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') return;
    expect(parsed.discussion.id).toBe('PR_kwDO42');
    expect(parsed.discussion.reactionGroups).toEqual([
      { content: 'THUMBS_UP', count: 3, viewerHasReacted: true },
      { content: 'EYES', count: 2, viewerHasReacted: false },
    ]);
    expect(parsed.discussion.comments[0]?.reactionGroups).toEqual([
      { content: 'ROCKET', count: 1, viewerHasReacted: true },
    ]);
    expect(parsed.discussion.reviewThreads[0]).toMatchObject({
      viewerCanReply: true,
      viewerCanResolve: true,
      viewerCanUnresolve: false,
    });
    expect(
      parsed.discussion.reviewThreads[0]?.comments[0]?.reactionGroups,
    ).toEqual([{ content: 'THUMBS_UP', count: 1, viewerHasReacted: false }]);
    expect(parseReactionGroups(null)).toEqual([]);
  });

  it('replies to a review thread after verifying PR ownership', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          node: {
            __typename: 'PullRequestReviewThread',
            id: 'PRRT_1',
            comments: {
              nodes: [
                {
                  pullRequest: {
                    number: 42,
                    repository: { nameWithOwner: 'qwenlm/qwen-code' },
                  },
                },
              ],
            },
          },
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          addPullRequestReviewThreadReply: {
            comment: {
              id: 'PRRC_new',
              author: { login: 'wenshao' },
              authorAssociation: 'MEMBER',
              createdAt: '2026-12-24T01:00:00Z',
              body: 'Fixed in latest commit.',
              url: `${PR_URL}#discussion_r999`,
            },
          },
        },
      }),
    });

    const res = await replyToGitHubPullRequestReviewThread(PR_URL, tmpDir, {
      threadId: 'PRRT_1',
      body: '  Fixed in latest commit.  ',
    });
    expect(res).toEqual({
      kind: 'ok',
      threadId: 'PRRT_1',
      comment: {
        id: 'PRRC_new',
        author: 'wenshao',
        authorAssociation: 'MEMBER',
        createdAt: '2026-12-24T01:00:00Z',
        body: 'Fixed in latest commit.',
        url: `${PR_URL}#discussion_r999`,
      },
    });
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
  });

  it('rejects cross-PR thread reply/resolution without running the mutation', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          node: {
            __typename: 'PullRequestReviewThread',
            id: 'PRRT_other',
            comments: {
              nodes: [
                {
                  pullRequest: {
                    number: 999,
                    repository: { nameWithOwner: 'QwenLM/qwen-code' },
                  },
                },
              ],
            },
          },
        },
      }),
    });
    const replyRes = await replyToGitHubPullRequestReviewThread(
      PR_URL,
      tmpDir,
      {
        threadId: 'PRRT_other',
        body: 'Should not post',
      },
    );
    expect(replyRes).toMatchObject({ kind: 'error', reason: 'not_found' });
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);

    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          node: {
            __typename: 'IssueComment',
            pullRequest: {
              number: 42,
              repository: { nameWithOwner: 'QwenLM/qwen-code' },
            },
          },
        },
      }),
    });
    const resolveRes = await setGitHubPullRequestReviewThreadResolution(
      PR_URL,
      tmpDir,
      { threadId: 'IC_not_thread', resolved: true },
    );
    expect(resolveRes).toMatchObject({ kind: 'error', reason: 'not_found' });
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
  });

  it('resolves and unresolves a review thread and rejects invalid inputs', async () => {
    const ownerStdout = JSON.stringify({
      data: {
        node: {
          __typename: 'PullRequestReviewThread',
          id: 'PRRT_1',
          comments: {
            nodes: [
              {
                pullRequest: {
                  number: 42,
                  repository: { nameWithOwner: 'QwenLM/qwen-code' },
                },
              },
            ],
          },
        },
      },
    });
    mockExecOnce({ stdout: ownerStdout });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          resolveReviewThread: {
            thread: {
              id: 'PRRT_1',
              isResolved: true,
              viewerCanResolve: false,
              viewerCanUnresolve: true,
            },
          },
        },
      }),
    });
    const resolved = await setGitHubPullRequestReviewThreadResolution(
      PR_URL,
      tmpDir,
      { threadId: 'PRRT_1', resolved: true },
    );
    expect(resolved).toEqual({
      kind: 'ok',
      thread: {
        id: 'PRRT_1',
        isResolved: true,
        viewerCanResolve: false,
        viewerCanUnresolve: true,
      },
    });

    mockExecOnce({ stdout: ownerStdout });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          unresolveReviewThread: {
            thread: {
              id: 'PRRT_1',
              isResolved: false,
              viewerCanResolve: true,
              viewerCanUnresolve: false,
            },
          },
        },
      }),
    });
    const unresolved = await setGitHubPullRequestReviewThreadResolution(
      PR_URL,
      tmpDir,
      { threadId: 'PRRT_1', resolved: false },
    );
    expect(unresolved).toEqual({
      kind: 'ok',
      thread: {
        id: 'PRRT_1',
        isResolved: false,
        viewerCanResolve: true,
        viewerCanUnresolve: false,
      },
    });

    const badId = await setGitHubPullRequestReviewThreadResolution(
      PR_URL,
      tmpDir,
      { threadId: '../bad', resolved: true },
    );
    expect(badId).toMatchObject({ kind: 'error', reason: 'invalid_input' });
  });

  it('adds and removes reactions with ownership verification and rejects plain issue comments', async () => {
    // Plain issue comment has pullRequest: null — must fail closed without mutating.
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          node: {
            __typename: 'IssueComment',
            pullRequest: null,
          },
        },
      }),
    });
    const rejected = await setGitHubPullRequestReaction(PR_URL, tmpDir, {
      subjectId: 'IC_plain_issue',
      content: 'THUMBS_UP',
      action: 'add',
    });
    expect(rejected).toMatchObject({ kind: 'error', reason: 'not_found' });
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);

    // Valid PR comment addReaction
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          node: {
            __typename: 'IssueComment',
            pullRequest: {
              number: 42,
              repository: { nameWithOwner: 'QwenLM/qwen-code' },
            },
          },
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          addReaction: {
            reaction: { content: 'THUMBS_UP' },
            subject: {
              id: 'IC_1',
              reactionGroups: [
                {
                  content: 'THUMBS_UP',
                  viewerHasReacted: true,
                  reactors: { totalCount: 1 },
                },
                {
                  content: 'HEART',
                  viewerHasReacted: false,
                  reactors: { totalCount: 0 },
                },
              ],
            },
          },
        },
      }),
    });
    const added = await setGitHubPullRequestReaction(PR_URL, tmpDir, {
      subjectId: 'IC_1',
      content: 'THUMBS_UP',
      action: 'add',
    });
    expect(added).toEqual({
      kind: 'ok',
      subjectId: 'IC_1',
      content: 'THUMBS_UP',
      viewerHasReacted: true,
      reactionGroups: [
        { content: 'THUMBS_UP', count: 1, viewerHasReacted: true },
      ],
    });

    // Valid PR body removeReaction -> empty reactionGroups
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          node: {
            __typename: 'PullRequest',
            number: 42,
            repository: { nameWithOwner: 'QwenLM/qwen-code' },
          },
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          removeReaction: {
            reaction: { content: 'ROCKET' },
            subject: {
              id: 'PR_kwDO42',
              reactionGroups: [
                {
                  content: 'ROCKET',
                  viewerHasReacted: false,
                  reactors: { totalCount: 0 },
                },
              ],
            },
          },
        },
      }),
    });
    const removed = await setGitHubPullRequestReaction(PR_URL, tmpDir, {
      subjectId: 'PR_kwDO42',
      content: 'ROCKET',
      action: 'remove',
    });
    expect(removed).toEqual({
      kind: 'ok',
      subjectId: 'PR_kwDO42',
      content: 'ROCKET',
      viewerHasReacted: false,
      reactionGroups: [],
    });
  });

  it('rejects incomplete GraphQL mutation payloads instead of returning ok', async () => {
    const ownerThread = JSON.stringify({
      data: {
        node: {
          __typename: 'PullRequestReviewThread',
          id: 'PRRT_1',
          comments: {
            nodes: [
              {
                pullRequest: {
                  number: 42,
                  repository: { nameWithOwner: 'QwenLM/qwen-code' },
                },
              },
            ],
          },
        },
      },
    });

    // Reply missing createdAt -> failed (not ok with undefined timestamp).
    mockExecOnce({ stdout: ownerThread });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          addPullRequestReviewThreadReply: {
            comment: {
              id: 'PRRC_new',
              author: { login: 'wenshao' },
              body: 'Fixed',
            },
          },
        },
      }),
    });
    const missingCreatedAt = await replyToGitHubPullRequestReviewThread(
      PR_URL,
      tmpDir,
      { threadId: 'PRRT_1', body: 'Fixed' },
    );
    expect(missingCreatedAt).toMatchObject({ kind: 'error', reason: 'failed' });

    // Reply missing id -> failed.
    mockExecOnce({ stdout: ownerThread });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          addPullRequestReviewThreadReply: {
            comment: {
              author: { login: 'wenshao' },
              createdAt: '2026-12-24T01:00:00Z',
              body: 'Fixed',
            },
          },
        },
      }),
    });
    const missingId = await replyToGitHubPullRequestReviewThread(
      PR_URL,
      tmpDir,
      { threadId: 'PRRT_1', body: 'Fixed' },
    );
    expect(missingId).toMatchObject({ kind: 'error', reason: 'failed' });

    // Resolution payload missing isResolved -> failed.
    mockExecOnce({ stdout: ownerThread });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          resolveReviewThread: {
            thread: {
              id: 'PRRT_1',
              viewerCanResolve: false,
            },
          },
        },
      }),
    });
    const missingResolved = await setGitHubPullRequestReviewThreadResolution(
      PR_URL,
      tmpDir,
      { threadId: 'PRRT_1', resolved: true },
    );
    expect(missingResolved).toMatchObject({ kind: 'error', reason: 'failed' });
  });

  it('re-checks the workspace generation after ownership lookup before each mutation', async () => {
    const ownerThread = JSON.stringify({
      data: {
        node: {
          __typename: 'PullRequestReviewThread',
          id: 'PRRT_1',
          comments: {
            nodes: [
              {
                pullRequest: {
                  number: 42,
                  repository: { nameWithOwner: 'QwenLM/qwen-code' },
                },
              },
            ],
          },
        },
      },
    });
    const ownerComment = JSON.stringify({
      data: {
        node: {
          __typename: 'IssueComment',
          pullRequest: {
            number: 42,
            repository: { nameWithOwner: 'QwenLM/qwen-code' },
          },
        },
      },
    });
    const closedError = () =>
      Object.assign(new Error('runtime generation closed'), {
        code: 'workspace_generation_closed',
      });

    mockExecOnce({ stdout: ownerThread });
    const beforeReply = vi.mocked(execFile).mock.calls.length;
    const assertReply = vi.fn(() => {
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(beforeReply + 1);
      throw closedError();
    });
    await expect(
      replyToGitHubPullRequestReviewThread(PR_URL, tmpDir, {
        threadId: 'PRRT_1',
        body: 'Fixed',
        assertGenerationOpen: assertReply,
      }),
    ).rejects.toThrow('runtime generation closed');
    expect(assertReply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(beforeReply + 1);

    mockExecOnce({ stdout: ownerThread });
    const beforeResolve = vi.mocked(execFile).mock.calls.length;
    const assertResolve = vi.fn(() => {
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(beforeResolve + 1);
      throw closedError();
    });
    await expect(
      setGitHubPullRequestReviewThreadResolution(PR_URL, tmpDir, {
        threadId: 'PRRT_1',
        resolved: true,
        assertGenerationOpen: assertResolve,
      }),
    ).rejects.toThrow('runtime generation closed');
    expect(assertResolve).toHaveBeenCalledTimes(1);
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(beforeResolve + 1);

    mockExecOnce({ stdout: ownerComment });
    const beforeReact = vi.mocked(execFile).mock.calls.length;
    const assertReact = vi.fn(() => {
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(beforeReact + 1);
      throw closedError();
    });
    await expect(
      setGitHubPullRequestReaction(PR_URL, tmpDir, {
        subjectId: 'IC_1',
        content: 'THUMBS_UP',
        action: 'add',
        assertGenerationOpen: assertReact,
      }),
    ).rejects.toThrow('runtime generation closed');
    expect(assertReact).toHaveBeenCalledTimes(1);
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(beforeReact + 1);
  });
});
