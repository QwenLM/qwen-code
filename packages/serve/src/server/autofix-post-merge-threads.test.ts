/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  execTrackedGhSubprocess: vi.fn(),
  resolveGhBinary: vi.fn(() => '/usr/bin/gh'),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return {
      ...actual,
      execTrackedGhSubprocess: hoisted.execTrackedGhSubprocess,
      resolveGhBinary: hoisted.resolveGhBinary,
    };
  },
);

import { fetchUnresolvedReviewThreads } from './autofix-post-merge-closeout.js';

const PR_URL = 'https://github.com/org/repo/pull/42';

function page(payload: unknown): string {
  return JSON.stringify(payload);
}

describe('fetchUnresolvedReviewThreads', () => {
  afterEach(() => {
    hoisted.execTrackedGhSubprocess.mockReset();
    hoisted.resolveGhBinary.mockReturnValue('/usr/bin/gh');
  });

  it('paginates unresolved review threads, skips resolved and PENDING draft threads', async () => {
    hoisted.execTrackedGhSubprocess
      .mockResolvedValueOnce({
        stdout: page({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                  nodes: [
                    {
                      id: 'PRRT_1',
                      isResolved: false,
                      isOutdated: false,
                      path: 'src/a.ts',
                      line: 10,
                      comments: {
                        nodes: [
                          {
                            author: { login: 'alice' },
                            body: 'Please fix this',
                            createdAt: '2026-12-15T00:00:00Z',
                            url: 'https://github.com/org/repo/pull/42#discussion_r1',
                            pullRequestReview: { state: 'CHANGES_REQUESTED' },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        stdout: page({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'PRRT_resolved',
                      isResolved: true,
                      isOutdated: false,
                      path: 'src/b.ts',
                      comments: { nodes: [] },
                    },
                    {
                      id: 'PRRT_pending',
                      isResolved: false,
                      isOutdated: false,
                      path: 'src/c.ts',
                      comments: {
                        nodes: [
                          {
                            body: 'draft',
                            pullRequestReview: { state: 'PENDING' },
                          },
                        ],
                      },
                    },
                    {
                      id: 'PRRT_2',
                      isResolved: false,
                      isOutdated: true,
                      path: 'src/d.ts',
                      comments: { nodes: [] },
                    },
                  ],
                },
              },
            },
          },
        }),
      });

    const result = await fetchUnresolvedReviewThreads({
      prUrl: PR_URL,
      cwd: '/tmp',
      env: {},
    });

    expect(result).toEqual({
      status: 'ok',
      truncated: false,
      threads: [
        {
          id: 'PRRT_1',
          isOutdated: false,
          path: 'src/a.ts',
          line: 10,
          author: 'alice',
          bodyPreview: 'Please fix this',
          createdAt: '2026-12-15T00:00:00Z',
          url: 'https://github.com/org/repo/pull/42#discussion_r1',
        },
        {
          id: 'PRRT_2',
          isOutdated: true,
          path: 'src/d.ts',
        },
      ],
    });
    expect(hoisted.execTrackedGhSubprocess).toHaveBeenCalledTimes(2);
    const secondArgs = hoisted.execTrackedGhSubprocess.mock.calls[1]?.[1] as
      | string[]
      | undefined;
    expect(secondArgs).toContain('cursor=cursor-1');
  });

  it('reports truncation when hasNextPage is true without an endCursor', async () => {
    hoisted.execTrackedGhSubprocess.mockResolvedValueOnce({
      stdout: page({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: true, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      }),
    });

    const result = await fetchUnresolvedReviewThreads({
      prUrl: PR_URL,
      cwd: '/tmp',
      env: {},
    });
    expect(result).toEqual({ status: 'ok', threads: [], truncated: true });
  });

  it('surfaces missing pageInfo or GraphQL errors explicitly instead of reporting zero threads', async () => {
    hoisted.execTrackedGhSubprocess.mockResolvedValueOnce({
      stdout: page({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { nodes: [] },
            },
          },
        },
      }),
    });
    const missingPageInfo = await fetchUnresolvedReviewThreads({
      prUrl: PR_URL,
      cwd: '/tmp',
      env: {},
    });
    expect(missingPageInfo.status).toBe('error');
    if (missingPageInfo.status === 'error') {
      expect(missingPageInfo.error).toContain('pageInfo');
    }

    hoisted.execTrackedGhSubprocess.mockResolvedValueOnce({
      stdout: page({
        errors: [{ message: 'rate limited' }],
        data: null,
      }),
    });
    const graphqlError = await fetchUnresolvedReviewThreads({
      prUrl: PR_URL,
      cwd: '/tmp',
      env: {},
    });
    expect(graphqlError.status).toBe('error');
    if (graphqlError.status === 'error') {
      expect(graphqlError.error).toContain('rate limited');
    }
  });

  it('reports the 15s timeout budget when gh is killed', async () => {
    hoisted.execTrackedGhSubprocess.mockResolvedValueOnce({
      error: { killed: true },
      stdout: '',
    });
    const result = await fetchUnresolvedReviewThreads({
      prUrl: PR_URL,
      cwd: '/tmp',
      env: {},
    });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error).toContain('15s');
      expect(result.error).not.toContain('10s');
    }
  });

  it('surfaces the GraphQL error message printed on stdout on non-zero exit', async () => {
    hoisted.execTrackedGhSubprocess.mockResolvedValueOnce({
      error: { code: 1 },
      stdout: page({
        errors: [
          {
            message:
              'Could not resolve to a PullRequest with the number of 42.',
          },
        ],
      }),
    });
    const result = await fetchUnresolvedReviewThreads({
      prUrl: PR_URL,
      cwd: '/tmp',
      env: {},
    });
    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.error).toContain(
        'Could not resolve to a PullRequest with the number of 42.',
      );
      expect(result.error).not.toContain('exited with code 1');
    }
  });
});
