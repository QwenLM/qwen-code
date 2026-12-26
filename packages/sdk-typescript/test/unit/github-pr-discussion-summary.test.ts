/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DAEMON_GITHUB_PR_DISCUSSION_REVIEW_DECISIONS,
  DAEMON_GITHUB_PR_DISCUSSION_STATES,
  DAEMON_GITHUB_PR_RECENT_COMMENT_KINDS,
  DAEMON_GITHUB_PR_THREAD_SEVERITIES,
  DAEMON_GITHUB_PR_VERIFICATION_REASONS,
  DAEMON_GITHUB_PR_VERIFICATION_STATUSES,
  isDaemonGitHubPullRequestDiscussion,
  parseGitHubPullRequestDiscussionResult,
  type DaemonGitHubPullRequestDiscussion,
} from '../../src/daemon/index.js';
import { buildGitHubPullRequestDiscussionSuffix } from '../../src/daemon/github-pr-discussion-summary.js';

function makeValidDiscussion(
  overrides: Partial<DaemonGitHubPullRequestDiscussion> = {},
): DaemonGitHubPullRequestDiscussion {
  return {
    number: 42,
    title: 'Implement PR discussion sheet',
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    headSha: '16cf5e301053',
    reviewDecision: 'changes_requested',
    observedAt: '2026-12-13T05:00:00Z',
    verificationReportWindowTruncated: false,
    verificationReport: {
      id: 'IC_verify_1',
      url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
      createdAt: '2026-12-13T04:50:00Z',
      author: 'github-actions',
      status: 'failed',
      reason: 'findings',
      headSha: '16cf5e301053',
      matchesHead: true,
      assertionsSummary: 'Scripted assertions: 5 passed · 1 failed · 6 total',
      summaryMarkdown: '中文摘要',
      findingsMarkdown: '## Findings\n- F1',
      truncated: false,
    },
    unresolvedThreads: [
      {
        id: 'PRRT_1',
        path: 'packages/cli/src/serve/routes/workspace-github-prs.ts',
        line: 42,
        isOutdated: false,
        severity: 'critical',
        url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
        commentCount: 2,
        firstComment: {
          id: 'PRRC_1',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
          createdAt: '2026-12-13T04:10:00Z',
          author: 'reviewer',
          body: 'Missing guard',
          truncated: false,
        },
        latestComment: {
          id: 'PRRC_2',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r2',
          createdAt: '2026-12-13T04:20:00Z',
          author: 'author',
          body: 'Adding now',
          truncated: false,
        },
      },
    ],
    totalUnresolvedThreads: 1,
    unresolvedThreadsTruncated: false,
    unresolvedThreadsWindowTruncated: false,
    recentComments: [
      {
        id: 'IC_1',
        kind: 'comment',
        author: 'alice',
        createdAt: '2026-12-13T04:30:00Z',
        url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-2',
        body: 'Looks good overall',
        truncated: false,
      },
    ],
    recentCommentsTruncated: false,
    ...overrides,
  };
}

describe('github-pr-discussion SDK helpers & runtime guards', () => {
  it('exposes the closed verification status and reason enums', () => {
    expect(DAEMON_GITHUB_PR_VERIFICATION_STATUSES).toEqual([
      'running',
      'passed',
      'passed_with_findings',
      'failed',
      'inconclusive',
      'incomplete',
    ]);
    expect(DAEMON_GITHUB_PR_VERIFICATION_REASONS).toEqual([
      'merge_ready',
      'findings',
      'blocked',
      'flaky',
      'build_failed',
      'cancelled',
      'timeout',
      'infra_error',
      'skipped',
      'unavailable',
      'inconclusive',
    ]);
  });

  it('builds query suffixes omitting empty optional params and setting refresh=1', () => {
    expect(buildGitHubPullRequestDiscussionSuffix(42)).toBe(
      '/github/prs/42/discussion-summary',
    );
    expect(
      buildGitHubPullRequestDiscussionSuffix(42, {
        cwd: '/work/main',
        sessionId: 'sess-1',
        repo: 'QwenLM/qwen-code',
        refresh: true,
      }),
    ).toBe(
      '/github/prs/42/discussion-summary?cwd=%2Fwork%2Fmain&sessionId=sess-1&repo=QwenLM%2Fqwen-code&refresh=1',
    );
    expect(
      buildGitHubPullRequestDiscussionSuffix(42, {
        cwd: '',
        repo: '',
        refresh: false,
      }),
    ).toBe('/github/prs/42/discussion-summary');
    expect(() => buildGitHubPullRequestDiscussionSuffix(0)).toThrow(RangeError);
    expect(() => buildGitHubPullRequestDiscussionSuffix(-1)).toThrow(
      RangeError,
    );
    expect(() => buildGitHubPullRequestDiscussionSuffix(1.5)).toThrow(
      RangeError,
    );
  });

  it('validates available:true and available:false envelopes', () => {
    const ok = parseGitHubPullRequestDiscussionResult(
      {
        v: 1,
        workspaceCwd: '/work/main',
        available: true,
        discussion: makeValidDiscussion(),
      },
      42,
    );
    expect(ok.available).toBe(true);
    expect(ok.discussion?.number).toBe(42);

    const unavailable = parseGitHubPullRequestDiscussionResult(
      {
        v: 1,
        workspaceCwd: '/work/main',
        available: false,
      },
      42,
    );
    expect(unavailable).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: false,
    });
  });

  it('rejects malformed envelopes, mismatched PR numbers, unknown enums, and javascript: URLs', () => {
    expect(() => parseGitHubPullRequestDiscussionResult(null)).toThrow();
    expect(() =>
      parseGitHubPullRequestDiscussionResult({
        v: 2,
        workspaceCwd: '/w',
        available: false,
      }),
    ).toThrow();
    expect(() =>
      parseGitHubPullRequestDiscussionResult(
        {
          v: 1,
          workspaceCwd: '/w',
          available: true,
          discussion: makeValidDiscussion({ number: 99 }),
        },
        42,
      ),
    ).toThrow(/#99 instead of #42/);

    expect(
      isDaemonGitHubPullRequestDiscussion(
        makeValidDiscussion({
          url: 'javascript:alert(1)',
        }),
      ),
    ).toBe(false);

    expect(
      isDaemonGitHubPullRequestDiscussion({
        ...makeValidDiscussion(),
        verificationReport: {
          ...makeValidDiscussion().verificationReport!,
          status: 'bogus_status',
        },
      }),
    ).toBe(false);

    expect(
      isDaemonGitHubPullRequestDiscussion({
        ...makeValidDiscussion(),
        verificationReport: {
          ...makeValidDiscussion().verificationReport!,
          reason: 'bogus_reason',
        },
      }),
    ).toBe(false);

    expect(
      isDaemonGitHubPullRequestDiscussion({
        ...makeValidDiscussion(),
        recentComments: [
          {
            ...makeValidDiscussion().recentComments[0]!,
            kind: 'unknown',
          },
        ],
      }),
    ).toBe(false);
  });

  it('accepts every member of all six exported runtime enum tuples', () => {
    const base = makeValidDiscussion();
    for (const status of DAEMON_GITHUB_PR_VERIFICATION_STATUSES) {
      expect(
        isDaemonGitHubPullRequestDiscussion({
          ...base,
          verificationReport: { ...base.verificationReport!, status },
        }),
      ).toBe(true);
    }
    for (const reason of DAEMON_GITHUB_PR_VERIFICATION_REASONS) {
      expect(
        isDaemonGitHubPullRequestDiscussion({
          ...base,
          verificationReport: { ...base.verificationReport!, reason },
        }),
      ).toBe(true);
    }
    for (const state of DAEMON_GITHUB_PR_DISCUSSION_STATES) {
      expect(isDaemonGitHubPullRequestDiscussion({ ...base, state })).toBe(
        true,
      );
    }
    for (const reviewDecision of DAEMON_GITHUB_PR_DISCUSSION_REVIEW_DECISIONS) {
      expect(
        isDaemonGitHubPullRequestDiscussion({ ...base, reviewDecision }),
      ).toBe(true);
    }
    for (const severity of DAEMON_GITHUB_PR_THREAD_SEVERITIES) {
      expect(
        isDaemonGitHubPullRequestDiscussion({
          ...base,
          unresolvedThreads: [{ ...base.unresolvedThreads[0]!, severity }],
        }),
      ).toBe(true);
    }
    for (const kind of DAEMON_GITHUB_PR_RECENT_COMMENT_KINDS) {
      expect(
        isDaemonGitHubPullRequestDiscussion({
          ...base,
          recentComments: [{ ...base.recentComments[0]!, kind }],
        }),
      ).toBe(true);
    }
  });

  it('WorkspaceDaemonClient.getGitHubPullRequestDiscussionSummary sends request with options and signal', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        v: 1,
        workspaceCwd: '/work/main',
        available: true,
        discussion: makeValidDiscussion(),
      }),
    }));

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as unknown as typeof fetch,
    });
    const controller = new AbortController();
    const res = await client
      .workspaceById('primary')
      .getGitHubPullRequestDiscussionSummary(42, {
        cwd: '/work/wt',
        sessionId: 's-1',
        repo: 'QwenLM/qwen-code',
        refresh: true,
        signal: controller.signal,
      });

    expect(res.available).toBe(true);
    expect(res.discussion?.number).toBe(42);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(calledUrl).toBe(
      'http://127.0.0.1:4170/workspaces/primary/github/prs/42/discussion-summary?cwd=%2Fwork%2Fwt&sessionId=s-1&repo=QwenLM%2Fqwen-code&refresh=1',
    );
    expect(calledInit.signal).toBeDefined();
  });

  it('revalidates the summary with If-None-Match and reuses the cached body on 304', async () => {
    const payload = {
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      discussion: makeValidDiscussion(),
    };
    const seen: Array<{ url: string; inm: string | null }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const inm = new Headers(init?.headers).get('if-none-match');
      seen.push({ url, inm });
      if (inm === 'W/"summary-1"') {
        return new Response(null, {
          status: 304,
          headers: { etag: 'W/"summary-1"' },
        });
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: 'W/"summary-1"' },
      });
    };
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetchImpl,
    });
    const ws = client.workspaceById('primary');
    const first = await ws.getGitHubPullRequestDiscussionSummary(42);
    const second = await ws.getGitHubPullRequestDiscussionSummary(42);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.inm).toBeNull();
    expect(seen[1]?.inm).toBe('W/"summary-1"');
    expect(first.available).toBe(true);
    expect(second).toEqual(first);

    // refresh=1 uses its own URL so it does not send the cached validator.
    await ws.getGitHubPullRequestDiscussionSummary(42, { refresh: true });
    expect(seen).toHaveLength(3);
    expect(seen[2]?.url).toContain('refresh=1');
    expect(seen[2]?.inm).toBeNull();
  });
});
