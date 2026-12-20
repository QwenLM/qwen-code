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
import { fetchGitHubPullRequestDecision } from './github-pr-decision.js';
import { DECISION_MIDDLE_COMMENTS_PAGE_MAX } from './github-pr-decision-comment-window.js';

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

function makeDecisionPayload(comments: Record<string, unknown>): string {
  return JSON.stringify({
    data: {
      viewer: { login: 'maintainer' },
      repository: {
        viewerPermission: 'MAINTAIN',
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        autoMergeAllowed: true,
        pullRequest: {
          number: 42,
          url: PR_URL,
          title: 'PR with many comments',
          body: '',
          state: 'OPEN',
          isDraft: false,
          isCrossRepository: false,
          headRefOid: HEAD_SHA,
          headRefName: 'feat/test',
          baseRefName: 'main',
          createdAt: '2026-12-17T00:00:00Z',
          updatedAt: '2026-12-17T10:00:00Z',
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          autoMergeRequest: null,
          reviewDecision: 'APPROVED',
          author: { login: 'author' },
          labels: { nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  oid: HEAD_SHA,
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [],
                    },
                  },
                },
              },
            ],
          },
          latestOpinionatedReviews: {
            pageInfo: { hasPreviousPage: false },
            nodes: [],
          },
          reviewThreads: {
            pageInfo: { hasPreviousPage: false },
            nodes: [],
          },
          comments,
          reviews: { nodes: [] },
        },
      },
    },
  });
}

function makeVerifyComment(
  id: string,
  verdict: string,
  timestamp: string,
): Record<string, unknown> {
  return {
    id,
    author: { login: 'qwen-code-review-bot' },
    createdAt: timestamp,
    updatedAt: timestamp,
    body: [
      '<!-- qwen-triage:verify -->',
      `<!-- qwen-triage:verify-head=${HEAD_SHA} -->`,
      `<!-- qwen-triage:verify-verdict=${verdict} -->`,
      '',
      `Report for ${id}`,
    ].join('\n'),
    url: `https://github.com/QwenLM/qwen-code/pull/42#issuecomment-${id}`,
  };
}

function makeHumanComment(id: string, timestamp: string) {
  return {
    id,
    author: { login: 'alice' },
    createdAt: timestamp,
    updatedAt: timestamp,
    body: 'chatter',
    url: `https://github.com/QwenLM/qwen-code/pull/42#issuecomment-${id}`,
  };
}

describe('PR decision comment window paging and truncation', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-comment-window-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('pages through the middle on >200-comment PRs so a newer middle verdict supersedes an early pass', async () => {
    const earlyPass = makeVerifyComment(
      'IC_early_pass',
      'passed:merge_ready',
      '2026-12-17T01:00:00Z',
    );
    const middleFail = makeVerifyComment(
      'IC_middle_fail',
      'failed:blocked',
      '2026-12-17T05:00:00Z',
    );

    mockExecOnce({
      stdout: makeDecisionPayload({
        totalCount: 250,
        pageInfo: { hasPreviousPage: true, startCursor: 'CUR_250' },
        nodes: [makeHumanComment('IC_latest_250', '2026-12-17T09:00:00Z')],
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              earlyComments: {
                pageInfo: { hasNextPage: true, endCursor: 'CUR_100' },
                nodes: [
                  earlyPass,
                  makeHumanComment('IC_early_100', '2026-12-17T02:00:00Z'),
                ],
              },
            },
          },
        },
      }),
    });
    // First middle page brings the newer failure and closes onto early_100.
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              comments: {
                pageInfo: { hasPreviousPage: true, startCursor: 'CUR_050' },
                nodes: [
                  makeHumanComment('IC_early_100', '2026-12-17T02:00:00Z'),
                  middleFail,
                ],
              },
            },
          },
        },
      }),
    });

    const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
      env: { PATH: process.env['PATH'] },
    });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.decision.verification?.commentId).toBe('IC_middle_fail');
      expect(result.decision.verification?.status).toBe('failed');
      expect(result.decision.verification?.reason).toBe('blocked');
      expect(result.decision.verificationWindowTruncated).toBeUndefined();
    }
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(3);
  });

  it('closes without middle fetches when early and recent windows overlap', async () => {
    const shared = makeHumanComment('IC_overlap', '2026-12-17T03:00:00Z');
    mockExecOnce({
      stdout: makeDecisionPayload({
        totalCount: 150,
        pageInfo: { hasPreviousPage: true, startCursor: 'CUR_051' },
        nodes: [shared],
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              earlyComments: {
                pageInfo: { hasNextPage: true, endCursor: 'CUR_100' },
                nodes: [
                  makeVerifyComment(
                    'IC_early_pass',
                    'passed:merge_ready',
                    '2026-12-17T01:00:00Z',
                  ),
                  shared,
                ],
              },
            },
          },
        },
      }),
    });

    const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
      env: { PATH: process.env['PATH'] },
    });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.decision.verification?.commentId).toBe('IC_early_pass');
      expect(result.decision.verificationWindowTruncated).toBeUndefined();
    }
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
  });

  it('marks verificationWindowTruncated when middle paging exceeds the page budget', async () => {
    const earlyPass = makeVerifyComment(
      'IC_early_pass',
      'passed:merge_ready',
      '2026-12-17T01:00:00Z',
    );
    mockExecOnce({
      stdout: makeDecisionPayload({
        totalCount: 1500,
        pageInfo: { hasPreviousPage: true, startCursor: 'CUR_START' },
        nodes: [makeHumanComment('IC_tail', '2026-12-17T09:00:00Z')],
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              earlyComments: {
                pageInfo: { hasNextPage: true, endCursor: 'CUR_EARLY_END' },
                nodes: [earlyPass],
              },
            },
          },
        },
      }),
    });
    for (let page = 1; page <= DECISION_MIDDLE_COMMENTS_PAGE_MAX; page += 1) {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 42,
                comments: {
                  pageInfo: {
                    hasPreviousPage: true,
                    startCursor: `CUR_PAGE_${page}`,
                  },
                  nodes: [
                    makeHumanComment(
                      `IC_mid_${page}`,
                      `2026-12-17T0${Math.min(page, 9)}:00:00Z`,
                    ),
                  ],
                },
              },
            },
          },
        }),
      });
    }

    const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
      env: { PATH: process.env['PATH'] },
    });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.decision.verification?.commentId).toBe('IC_early_pass');
      expect(result.decision.verificationWindowTruncated).toBe(true);
    }
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(
      2 + DECISION_MIDDLE_COMMENTS_PAGE_MAX,
    );
  });

  it('rejects a middle page for the wrong PR number and marks the window truncated', async () => {
    mockExecOnce({
      stdout: makeDecisionPayload({
        totalCount: 300,
        pageInfo: { hasPreviousPage: true, startCursor: 'CUR_201' },
        nodes: [makeHumanComment('IC_tail', '2026-12-17T09:00:00Z')],
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              earlyComments: {
                pageInfo: { hasNextPage: true, endCursor: 'CUR_100' },
                nodes: [makeHumanComment('IC_early', '2026-12-17T01:00:00Z')],
              },
            },
          },
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 99,
              comments: {
                pageInfo: { hasPreviousPage: false, startCursor: null },
                nodes: [
                  makeVerifyComment(
                    'IC_wrong_pr_mid',
                    'passed:merge_ready',
                    '2026-12-17T05:00:00Z',
                  ),
                ],
              },
            },
          },
        },
      }),
    });

    const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
      env: { PATH: process.env['PATH'] },
    });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.decision.verification).toBeUndefined();
      expect(result.decision.verificationWindowTruncated).toBe(true);
    }
  });

  it('stops on a repeated cursor and marks the window truncated', async () => {
    mockExecOnce({
      stdout: makeDecisionPayload({
        totalCount: 400,
        pageInfo: { hasPreviousPage: true, startCursor: 'CUR_REPEAT' },
        nodes: [makeHumanComment('IC_tail', '2026-12-17T09:00:00Z')],
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              earlyComments: {
                pageInfo: { hasNextPage: true, endCursor: 'CUR_100' },
                nodes: [makeHumanComment('IC_early', '2026-12-17T01:00:00Z')],
              },
            },
          },
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 42,
              comments: {
                pageInfo: { hasPreviousPage: true, startCursor: 'CUR_REPEAT' },
                nodes: [makeHumanComment('IC_mid', '2026-12-17T05:00:00Z')],
              },
            },
          },
        },
      }),
    });

    const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
      env: { PATH: process.env['PATH'] },
    });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.decision.verificationWindowTruncated).toBe(true);
    }
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(3);
  });

  it('marks verificationWindowTruncated when the early page fails', async () => {
    mockExecOnce({
      stdout: makeDecisionPayload({
        totalCount: 150,
        pageInfo: { hasPreviousPage: true, startCursor: 'CUR_51' },
        nodes: [makeHumanComment('IC_tail', '2026-12-17T09:00:00Z')],
      }),
    });
    mockExecOnce({ error: new Error('network failed'), stdout: '' });

    const result = await fetchGitHubPullRequestDecision(PR_URL, tmpDir, {
      env: { PATH: process.env['PATH'] },
    });
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.decision.verificationWindowTruncated).toBe(true);
    }
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
  });
});
