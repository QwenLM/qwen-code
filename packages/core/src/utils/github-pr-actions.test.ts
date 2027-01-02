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
  dismissGitHubPullRequestReview,
  fetchGitHubPullRequestBlockingReviews,
  GITHUB_PR_DISMISS_MESSAGE_MAX,
  isValidGitHubHeadSha,
  isValidGitHubReviewId,
  normalizeDismissReviewMessage,
  parseGitHubPullRequestTarget,
  trimGitHubRef,
  updateGitHubPullRequestBranch,
} from './github-pr-actions.js';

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

function getLastCall() {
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

describe('github-pr-actions', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-actions-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('parseGitHubPullRequestTarget and validators', () => {
    it('parses standard, suffixed, and enterprise port URLs while rejecting dot segments', () => {
      expect(
        parseGitHubPullRequestTarget(
          'https://github.com/QwenLM/qwen-code/pull/1234/files',
        ),
      ).toEqual({
        host: 'github.com',
        hostname: 'github.com',
        hasPort: false,
        owner: 'QwenLM',
        repo: 'qwen-code',
        number: 1234,
      });
      expect(
        parseGitHubPullRequestTarget(
          'https://ghe.example.com:8443/org/repo/pull/77',
        ),
      ).toEqual({
        host: 'ghe.example.com:8443',
        hostname: 'ghe.example.com',
        hasPort: true,
        owner: 'org',
        repo: 'repo',
        number: 77,
      });
      expect(
        parseGitHubPullRequestTarget('https://github.com/../repo/pull/1'),
      ).toBeUndefined();
      expect(
        parseGitHubPullRequestTarget('https://github.com/org/../pull/1'),
      ).toBeUndefined();
      expect(
        parseGitHubPullRequestTarget('https://github.com/org/repo/issues/1'),
      ).toBeUndefined();
    });

    it('validates SHAs, BigInt review ids, and dismissal messages', () => {
      expect(isValidGitHubHeadSha('abc1234')).toBe(true);
      expect(isValidGitHubHeadSha('a'.repeat(40))).toBe(true);
      expect(isValidGitHubHeadSha('123456')).toBe(false);
      expect(isValidGitHubHeadSha('not-a-sha')).toBe(false);

      expect(isValidGitHubReviewId('6311345541')).toBe(true);
      expect(isValidGitHubReviewId('0')).toBe(false);
      expect(isValidGitHubReviewId('PRR_kwDO123')).toBe(false);

      expect(normalizeDismissReviewMessage('  Fixed in latest commit  ')).toBe(
        'Fixed in latest commit',
      );
      expect(normalizeDismissReviewMessage('   ')).toBeUndefined();
      expect(normalizeDismissReviewMessage('bad\u0000msg')).toBeUndefined();
      expect(
        normalizeDismissReviewMessage(
          'x'.repeat(GITHUB_PR_DISMISS_MESSAGE_MAX + 1),
        ),
      ).toBeUndefined();
    });

    it('trims only ASCII edge padding and rejects invisible or malformed refs', () => {
      expect(trimGitHubRef(' main ')).toBe('main');
      expect(trimGitHubRef('feat/修复\u3000问题')).toBe('feat/修复\u3000问题');
      expect(trimGitHubRef('fix/\u2764\ufe0f')).toBe('fix/\u2764\ufe0f');
      for (const invalid of [
        'main\u3000 ',
        'main\u00a0 ',
        ' \u00a0main',
        'main\u2028x',
        'feat/a\u2029b',
        'feat/a\u2028b',
        'feat/a b',
        'feat/a~b',
        'feat/a..b',
        'main\u3164',
        'main\ufe0f',
        '\ud800main',
        'main\u00a0',
        'bad\u0000ref',
      ]) {
        expect(trimGitHubRef(invalid)).toBeUndefined();
      }
    });
  });

  describe('updateGitHubPullRequestBranch', () => {
    it('calls PUT update-branch with expected_head_sha and --hostname', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          message: 'Updating pull request branch.',
          url: 'https://api.github.com/repos/QwenLM/qwen-code/pulls/42',
        }),
      });
      const res = await updateGitHubPullRequestBranch(
        'https://github.com/QwenLM/qwen-code/pull/42',
        tmpDir,
        {
          expectedHeadSha: 'deadbeef1234',
          env: { PATH: process.env['PATH'] },
        },
      );
      expect(res).toEqual({
        kind: 'ok',
        message: 'Updating pull request branch.',
      });
      const call = getLastCall();
      expect(call.args).toEqual([
        'api',
        '--method',
        'PUT',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'X-GitHub-Api-Version: 2022-11-28',
        'repos/QwenLM/qwen-code/pulls/42/update-branch',
        '-f',
        'expected_head_sha=deadbeef1234',
      ]);
      expect(call.options.cwd).toBe(tmpDir);
      expect(call.options.timeout).toBe(30_000);
    });

    it('truncates oversized update-branch response messages to 300 characters', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          message: 'y'.repeat(400),
        }),
      });
      const res = await updateGitHubPullRequestBranch(
        'https://github.com/QwenLM/qwen-code/pull/42',
        tmpDir,
      );
      expect(res.kind).toBe('ok');
      if (res.kind === 'ok') {
        expect(res.message).toHaveLength(300);
      }
    });

    it('routes port-bearing enterprise hosts through GH_HOST instead of --hostname', async () => {
      mockExecOnce({ stdout: '{}' });
      const res = await updateGitHubPullRequestBranch(
        'https://ghe.internal:8443/org/repo/pull/9',
        tmpDir,
        { env: { PATH: process.env['PATH'] } },
      );
      expect(res.kind).toBe('ok');
      const call = getLastCall();
      expect(call.args).not.toContain('--hostname');
      expect(call.options.env?.['GH_HOST']).toBe('ghe.internal:8443');
    });

    it('rejects invalid URL or invalid expectedHeadSha without spawning gh', async () => {
      const badUrl = await updateGitHubPullRequestBranch(
        'https://gitlab.com/a/b/-/merge_requests/1',
        tmpDir,
      );
      expect(badUrl).toMatchObject({ kind: 'error', reason: 'invalid_url' });

      const badSha = await updateGitHubPullRequestBranch(
        'https://github.com/o/r/pull/1',
        tmpDir,
        { expectedHeadSha: 'bad!' },
      );
      expect(badSha).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(execFile).not.toHaveBeenCalled();
    });

    it.each([
      {
        stderr: 'gh: merge conflict between base and head (HTTP 422)',
        expected: 'merge_conflict',
      },
      {
        stderr:
          'gh: expected head sha "aaa" does not match current head "bbb" (HTTP 422)',
        expected: 'head_mismatch',
      },
      {
        stderr: 'gh: Resource not accessible by integration (HTTP 403)',
        expected: 'forbidden',
      },
      {
        stderr: 'gh: Not Found (HTTP 404)',
        expected: 'not_found',
      },
      {
        stderr: 'gh: API rate limit exceeded (HTTP 403)',
        expected: 'rate_limited',
      },
      {
        stderr: 'gh: Validation Failed (HTTP 422)',
        expected: 'unprocessable',
      },
    ])('classifies "$stderr" as $expected', async ({ stderr, expected }) => {
      mockExecOnce({
        error: Object.assign(new Error('failed'), { code: 1 }),
        stderr,
      });
      const res = await updateGitHubPullRequestBranch(
        'https://github.com/o/r/pull/5',
        tmpDir,
      );
      expect(res).toMatchObject({ kind: 'error', reason: expected });
    });

    it('classifies ENOENT and timeout distinctly', async () => {
      mockExecOnce({
        error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
      });
      expect(
        await updateGitHubPullRequestBranch(
          'https://github.com/o/r/pull/5',
          tmpDir,
        ),
      ).toMatchObject({ kind: 'error', reason: 'cli_unavailable' });

      mockExecOnce({
        error: Object.assign(new Error('killed'), { killed: true }),
      });
      expect(
        await updateGitHubPullRequestBranch(
          'https://github.com/o/r/pull/5',
          tmpDir,
        ),
      ).toMatchObject({ kind: 'error', reason: 'timed_out' });
    });
  });

  describe('fetchGitHubPullRequestBlockingReviews', () => {
    it('filters active CHANGES_REQUESTED reviews, sorts newest-first, and preserves BigInt ids', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            viewer: { login: 'wenshao' },
            repository: {
              pullRequest: {
                state: 'OPEN',
                headRefOid: 'b'.repeat(40),
                latestOpinionatedReviews: {
                  pageInfo: { hasPreviousPage: true },
                  nodes: [
                    {
                      fullDatabaseId: '6311345501',
                      state: 'APPROVED',
                      submittedAt: '2026-12-13T10:00:00Z',
                      body: 'LGTM',
                      author: { login: 'approver' },
                      commit: { oid: 'b'.repeat(40) },
                    },
                    {
                      fullDatabaseId: '6311345502',
                      state: 'CHANGES_REQUESTED',
                      submittedAt: '2026-12-13T08:00:00Z',
                      body: 'Please fix\nlint\u0007',
                      author: { login: 'bot-reviewer' },
                      commit: { oid: 'a'.repeat(40) },
                    },
                    {
                      fullDatabaseId: '6311345503',
                      state: 'CHANGES_REQUESTED',
                      submittedAt: '2026-12-13T09:30:00Z',
                      body: 'Missing test coverage',
                      author: null,
                      commit: { oid: 'b'.repeat(40) },
                    },
                    {
                      fullDatabaseId: 'invalid-id',
                      state: 'CHANGES_REQUESTED',
                      submittedAt: '2026-12-13T11:00:00Z',
                      body: 'Dropped because id is invalid',
                      author: { login: 'bad' },
                    },
                  ],
                },
              },
            },
          },
        }),
      });
      const res = await fetchGitHubPullRequestBlockingReviews(
        'https://github.com/QwenLM/qwen-code/pull/100',
        tmpDir,
      );
      const call = getLastCall();
      expect(call.args.slice(0, 4)).toEqual([
        'api',
        'graphql',
        '--hostname',
        'github.com',
      ]);
      expect(call.args).toContain('-f');
      expect(call.args).toContain('owner=QwenLM');
      expect(call.args).toContain('repo=qwen-code');
      expect(call.args).toContain('-F');
      expect(call.args).toContain('number=100');
      expect(call.options.timeout).toBe(15_000);
      expect(res).toEqual({
        kind: 'ok',
        state: 'open',
        headSha: 'b'.repeat(40),
        viewerLogin: 'wenshao',
        truncated: true,
        reviews: [
          {
            id: '6311345503',
            author: 'ghost',
            submittedAt: '2026-12-13T09:30:00Z',
            commitSha: 'b'.repeat(40),
            bodyExcerpt: 'Missing test coverage',
          },
          {
            id: '6311345502',
            author: 'bot-reviewer',
            submittedAt: '2026-12-13T08:00:00Z',
            commitSha: 'a'.repeat(40),
            bodyExcerpt: 'Please fix lint',
          },
        ],
      });
    });

    it('routes port-bearing hosts through GH_HOST, caps bodyExcerpt at 280 chars, and maps MERGED/CLOSED/unknown states', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                headRefOid: 'c'.repeat(40),
                latestOpinionatedReviews: {
                  pageInfo: { hasPreviousPage: false },
                  nodes: [
                    {
                      fullDatabaseId: '6311345510',
                      state: 'CHANGES_REQUESTED',
                      submittedAt: '2026-12-13T10:00:00Z',
                      body: 'x'.repeat(400),
                      author: { login: 'reviewer' },
                    },
                  ],
                },
              },
            },
          },
        }),
      });
      const openRes = await fetchGitHubPullRequestBlockingReviews(
        'https://ghe.example.com:8443/org/repo/pull/42',
        tmpDir,
        { env: { PATH: process.env['PATH'] } },
      );
      const call = getLastCall();
      expect(call.args).not.toContain('--hostname');
      expect(call.options.env?.['GH_HOST']).toBe('ghe.example.com:8443');
      expect(call.options.timeout).toBe(15_000);
      expect(openRes.kind).toBe('ok');
      if (openRes.kind === 'ok') {
        expect(openRes.reviews[0]?.bodyExcerpt).toHaveLength(280);
      }

      for (const [rawState, expectedState] of [
        ['MERGED', 'merged'],
        ['CLOSED', 'closed'],
      ] as const) {
        mockExecOnce({
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: rawState,
                  headRefOid: 'd'.repeat(40),
                  latestOpinionatedReviews: {
                    pageInfo: { hasPreviousPage: false },
                    nodes: [],
                  },
                },
              },
            },
          }),
        });
        const terminalRes = await fetchGitHubPullRequestBlockingReviews(
          'https://github.com/o/r/pull/10',
          tmpDir,
        );
        expect(terminalRes).toEqual({
          kind: 'ok',
          state: expectedState,
          headSha: 'd'.repeat(40),
          reviews: [],
        });
      }

      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                state: 'DRAFT',
                latestOpinionatedReviews: { nodes: [] },
              },
            },
          },
        }),
      });
      const unknownState = await fetchGitHubPullRequestBlockingReviews(
        'https://github.com/o/r/pull/10',
        tmpDir,
      );
      expect(unknownState).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'GitHub returned an unrecognized pull request state.',
      });
    });

    it('rejects invalid URL, missing cwd, or pre-aborted signal without spawning gh', async () => {
      const badUrl = await fetchGitHubPullRequestBlockingReviews(
        'https://gitlab.com/a/b/-/merge_requests/1',
        tmpDir,
      );
      expect(badUrl).toMatchObject({ kind: 'error', reason: 'invalid_url' });

      const missing = path.join(tmpDir, 'does-not-exist');
      const missingCwd = await fetchGitHubPullRequestBlockingReviews(
        'https://github.com/o/r/pull/1',
        missing,
      );
      expect(missingCwd).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'The session workspace directory does not exist.',
      });
      if (missingCwd.kind === 'error') {
        expect(missingCwd.message).not.toContain('gh pr view');
      }

      const controller = new AbortController();
      controller.abort();
      const abortedRead = await fetchGitHubPullRequestBlockingReviews(
        'https://github.com/o/r/pull/1',
        tmpDir,
        { signal: controller.signal },
      );
      expect(abortedRead).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'The GitHub request was aborted.',
      });
      const abortedUpdate = await updateGitHubPullRequestBranch(
        'https://github.com/o/r/pull/1',
        tmpDir,
        { signal: controller.signal },
      );
      expect(abortedUpdate).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'The GitHub request was aborted.',
      });
      const abortedDismiss = await dismissGitHubPullRequestReview(
        'https://github.com/o/r/pull/1',
        tmpDir,
        { reviewId: '12345', message: 'Resolved', signal: controller.signal },
      );
      expect(abortedDismiss).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'The GitHub request was aborted.',
      });
      expect(execFile).not.toHaveBeenCalled();
    });

    it('returns not_found when pullRequest is null and parses GraphQL errors on non-zero exit', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: { repository: { pullRequest: null } },
        }),
      });
      const res = await fetchGitHubPullRequestBlockingReviews(
        'https://github.com/o/r/pull/999',
        tmpDir,
      );
      expect(res).toMatchObject({ kind: 'error', reason: 'not_found' });

      // Real `gh api graphql` exits 1 while writing GraphQL `errors` to stdout.
      mockExecOnce({
        error: Object.assign(new Error('exit 1'), { code: 1 }),
        stdout: JSON.stringify({
          data: { repository: null },
          errors: [
            {
              message: "Could not resolve to a Repository with the name 'o/r'.",
            },
          ],
        }),
        stderr: "gh: Could not resolve to a Repository with the name 'o/r'.",
      });
      const notFoundOnExit1 = await fetchGitHubPullRequestBlockingReviews(
        'https://github.com/o/r/pull/999',
        tmpDir,
      );
      expect(notFoundOnExit1).toMatchObject({
        kind: 'error',
        reason: 'not_found',
      });

      mockExecOnce({
        error: Object.assign(new Error('exit 1'), { code: 1 }),
        stdout: JSON.stringify({
          data: { repository: null },
          errors: [{ message: 'Resource not accessible by integration' }],
        }),
        stderr: 'gh: Resource not accessible by integration',
      });
      const forbiddenRes = await fetchGitHubPullRequestBlockingReviews(
        'https://github.com/o/r/pull/999',
        tmpDir,
      );
      expect(forbiddenRes).toMatchObject({
        kind: 'error',
        reason: 'forbidden',
      });
    });

    it('folds www.github.com to github.com while keeping enterprise www hosts intact', async () => {
      mockExecOnce({ stdout: JSON.stringify({ message: 'Updating.' }) });
      const res = await updateGitHubPullRequestBranch(
        'https://www.github.com/QwenLM/qwen-code/pull/42',
        tmpDir,
      );
      expect(res.kind).toBe('ok');
      expect(getLastCall().args).toContain('github.com');
      expect(getLastCall().args).not.toContain('www.github.com');

      mockExecOnce({ stdout: '{"state":"DISMISSED"}' });
      const dismissRes = await dismissGitHubPullRequestReview(
        'https://www.github.com/QwenLM/qwen-code/pull/42',
        tmpDir,
        { reviewId: '6311345541', message: 'Resolved' },
      );
      expect(dismissRes.kind).toBe('ok');
      expect(getLastCall().args).toContain('github.com');
      expect(getLastCall().args).not.toContain('www.github.com');

      mockExecOnce({ stdout: JSON.stringify({ message: 'Updating.' }) });
      const enterpriseRes = await updateGitHubPullRequestBranch(
        'https://www.ghe.internal/org/repo/pull/7',
        tmpDir,
      );
      expect(enterpriseRes.kind).toBe('ok');
      expect(getLastCall().args).toContain('www.ghe.internal');
    });
  });

  describe('dismissGitHubPullRequestReview', () => {
    it('calls REST PUT dismissals scoped to owner/repo/number/reviewId', async () => {
      mockExecOnce({ stdout: '{"state":"DISMISSED"}' });
      const res = await dismissGitHubPullRequestReview(
        'https://github.com/QwenLM/qwen-code/pull/42',
        tmpDir,
        {
          reviewId: '6311345541',
          message: '  Addressed in latest commit  ',
        },
      );
      expect(res).toEqual({ kind: 'ok', reviewId: '6311345541' });
      const call = getLastCall();
      expect(call.args).toEqual([
        'api',
        '--method',
        'PUT',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'X-GitHub-Api-Version: 2022-11-28',
        'repos/QwenLM/qwen-code/pulls/42/reviews/6311345541/dismissals',
        '-f',
        'message=Addressed in latest commit',
        '-f',
        'event=DISMISS',
      ]);
      expect(call.options.timeout).toBe(30_000);
    });

    it('rejects non-numeric reviewId or empty message without calling gh', async () => {
      const badId = await dismissGitHubPullRequestReview(
        'https://github.com/o/r/pull/1',
        tmpDir,
        { reviewId: 'PRR_kwDO123', message: 'Stale' },
      );
      expect(badId).toMatchObject({ kind: 'error', reason: 'invalid_input' });

      const badMsg = await dismissGitHubPullRequestReview(
        'https://github.com/o/r/pull/1',
        tmpDir,
        { reviewId: '12345', message: '   ' },
      );
      expect(badMsg).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(execFile).not.toHaveBeenCalled();
    });

    it('reports neutral cwd_missing failure without invoking gh or naming gh pr view', async () => {
      const missing = path.join(tmpDir, 'does-not-exist');
      const updateRes = await updateGitHubPullRequestBranch(
        'https://github.com/o/r/pull/1',
        missing,
      );
      expect(updateRes).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'The session workspace directory does not exist.',
      });
      expect(updateRes.message).not.toContain('gh pr view');

      const dismissRes = await dismissGitHubPullRequestReview(
        'https://github.com/o/r/pull/1',
        missing,
        { reviewId: '12345', message: 'Resolved' },
      );
      expect(dismissRes).toMatchObject({
        kind: 'error',
        reason: 'failed',
        message: 'The session workspace directory does not exist.',
      });
      expect(execFile).not.toHaveBeenCalled();
    });
  });
});
