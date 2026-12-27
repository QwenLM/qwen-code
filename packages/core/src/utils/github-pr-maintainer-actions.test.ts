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
  GITHUB_PR_LABELS_MAX,
  changeGitHubPullRequestState,
  normalizeGitHubPullRequestLabelName,
  rerunGitHubPullRequestFailedChecks,
  resolveWorkspacePullRequestUrl,
  submitGitHubPullRequestReview,
  updateGitHubPullRequestLabels,
} from './github-pr-maintainer-actions.js';

type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

interface ExecResult {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}

const PR_URL = 'https://github.com/o/r/pull/42';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);

function mockExecSequence(results: ExecResult[]): void {
  let index = 0;
  vi.mocked(execFile).mockImplementation(((
    _file: string,
    _args: readonly string[] | undefined,
    _options: Record<string, unknown> | undefined,
    cb?: ExecCallback,
  ) => {
    const next = results[index++];
    if (!next) throw new Error('unexpected gh invocation');
    const callback =
      typeof _options === 'function' ? (_options as ExecCallback) : cb;
    callback?.(next.error ?? null, next.stdout ?? '', next.stderr ?? '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function getCall(index: number): {
  binary: string;
  args: string[];
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeout?: number;
  };
} {
  const call = vi.mocked(execFile).mock.calls[index];
  if (!call) throw new Error(`missing gh invocation ${index}`);
  return {
    binary: call[0] as string,
    args: call[1] as string[],
    options: call[2] as {
      cwd?: string;
      env?: Record<string, string | undefined>;
      timeout?: number;
    },
  };
}

function graphqlPr(
  overrides?: Partial<{
    id: string;
    state: string;
    isDraft: boolean;
    headRefOid: string;
  }>,
): ExecResult {
  return {
    stdout: JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            id: 'PR_1',
            state: 'OPEN',
            isDraft: false,
            headRefOid: HEAD,
            ...overrides,
          },
        },
      },
    }),
  };
}

function ghError(stderr: string): ExecResult {
  return {
    error: Object.assign(new Error('gh failed'), { code: 1 }),
    stderr,
  };
}

describe('github-pr-maintainer-actions', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-maintainer-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('submitGitHubPullRequestReview', () => {
    it('rejects malformed inputs without spawning gh', async () => {
      const badUrl = await submitGitHubPullRequestReview(
        'https://gitlab.com/a/b/-/merge_requests/1',
        tmpDir,
        { event: 'APPROVE', expectedHeadSha: HEAD },
      );
      expect(badUrl).toMatchObject({ kind: 'error', reason: 'invalid_url' });

      const badEvent = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'APPROVE',
        expectedHeadSha: 'short',
      });
      expect(badEvent).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const missingBody = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'REQUEST_CHANGES',
        expectedHeadSha: HEAD,
      });
      expect(missingBody).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const blankComment = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'COMMENT',
        expectedHeadSha: HEAD,
        body: '   ',
      });
      expect(blankComment).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const controlBody = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'COMMENT',
        expectedHeadSha: HEAD,
        body: 'bad\u0000text',
      });
      expect(controlBody).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      expect(execFile).not.toHaveBeenCalled();
    });

    it('posts an approval bound to the expected head commit', async () => {
      mockExecSequence([
        graphqlPr(),
        {
          stdout: JSON.stringify({
            id: 987,
            state: 'APPROVED',
            commit_id: HEAD,
            html_url: 'https://github.com/o/r/pull/42#pullrequestreview-987',
          }),
        },
      ]);
      const result = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'APPROVE',
        expectedHeadSha: HEAD,
        env: { PATH: process.env['PATH'] },
      });
      expect(result).toEqual({
        kind: 'ok',
        reviewId: '987',
        state: 'APPROVED',
        commitSha: HEAD,
        htmlUrl: 'https://github.com/o/r/pull/42#pullrequestreview-987',
      });
      const post = getCall(1);
      expect(post.args).toEqual([
        'api',
        '--method',
        'POST',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'X-GitHub-Api-Version: 2022-11-28',
        'repos/o/r/pulls/42/reviews',
        '-f',
        `commit_id=${HEAD}`,
        '-f',
        'event=APPROVE',
      ]);
      expect(post.options.cwd).toBe(tmpDir);
    });

    it('sends a comment body and never posts on head mismatch', async () => {
      mockExecSequence([
        graphqlPr(),
        {
          stdout: JSON.stringify({
            id: 12,
            state: 'COMMENTED',
            commit_id: HEAD,
          }),
        },
      ]);
      const commented = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'COMMENT',
        expectedHeadSha: HEAD,
        body: '  Looks good  ',
      });
      expect(commented).toMatchObject({ kind: 'ok', state: 'COMMENTED' });
      expect(getCall(1).args).toContain('body=Looks good');

      vi.clearAllMocks();
      mockExecSequence([graphqlPr({ headRefOid: OTHER_HEAD })]);
      const mismatch = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'APPROVE',
        expectedHeadSha: HEAD,
      });
      expect(mismatch).toMatchObject({
        kind: 'error',
        reason: 'head_mismatch',
      });
      expect(execFile).toHaveBeenCalledTimes(1);
    });

    it('classifies GraphQL not-found errors', async () => {
      mockExecSequence([
        {
          ...ghError('gh: Could not resolve to a PullRequest'),
          stdout: JSON.stringify({
            errors: [
              {
                type: 'NOT_FOUND',
                message:
                  'Could not resolve to a PullRequest with the number 42.',
              },
            ],
          }),
        },
      ]);
      const result = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'APPROVE',
        expectedHeadSha: HEAD,
      });
      expect(result).toMatchObject({ kind: 'error', reason: 'not_found' });
    });
  });

  describe('changeGitHubPullRequestState', () => {
    it('closes and reopens with REST PATCH', async () => {
      mockExecSequence([
        {
          stdout: JSON.stringify({
            state: 'closed',
            merged: false,
            draft: false,
          }),
        },
        {
          stdout: JSON.stringify({ state: 'open', merged: false, draft: true }),
        },
      ]);
      const closed = await changeGitHubPullRequestState(PR_URL, tmpDir, {
        action: 'close',
      });
      expect(closed).toEqual({
        kind: 'ok',
        action: 'close',
        state: 'closed',
        isDraft: false,
      });
      expect(getCall(0).args).toEqual([
        'api',
        '--method',
        'PATCH',
        '--hostname',
        'github.com',
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'X-GitHub-Api-Version: 2022-11-28',
        'repos/o/r/pulls/42',
        '-f',
        'state=closed',
      ]);

      const reopened = await changeGitHubPullRequestState(PR_URL, tmpDir, {
        action: 'reopen',
      });
      expect(reopened).toEqual({
        kind: 'ok',
        action: 'reopen',
        state: 'draft',
        isDraft: true,
      });
      expect(getCall(1).args).toContain('state=open');
    });

    it('reports merged state when GitHub says merged', async () => {
      mockExecSequence([
        {
          stdout: JSON.stringify({
            state: 'closed',
            merged: true,
            draft: false,
          }),
        },
      ]);
      const result = await changeGitHubPullRequestState(PR_URL, tmpDir, {
        action: 'close',
      });
      expect(result).toMatchObject({ kind: 'ok', state: 'merged' });
    });

    it('marks ready and converts to draft through GraphQL mutations', async () => {
      mockExecSequence([
        graphqlPr({ isDraft: true }),
        {
          stdout: JSON.stringify({
            data: {
              markPullRequestReadyForReview: {
                pullRequest: { state: 'OPEN', isDraft: false },
              },
            },
          }),
        },
        graphqlPr({ isDraft: false }),
        {
          stdout: JSON.stringify({
            data: {
              convertPullRequestToDraft: {
                pullRequest: { state: 'OPEN', isDraft: true },
              },
            },
          }),
        },
      ]);
      const ready = await changeGitHubPullRequestState(PR_URL, tmpDir, {
        action: 'ready',
      });
      expect(ready).toEqual({
        kind: 'ok',
        action: 'ready',
        state: 'open',
        isDraft: false,
      });
      const readyMutation = getCall(1);
      expect(
        readyMutation.args.some((arg) =>
          arg.includes('markPullRequestReadyForReview'),
        ),
      ).toBe(true);
      expect(readyMutation.args).toContain('pullRequestId=PR_1');

      const draft = await changeGitHubPullRequestState(PR_URL, tmpDir, {
        action: 'draft',
      });
      expect(draft).toEqual({
        kind: 'ok',
        action: 'draft',
        state: 'draft',
        isDraft: true,
      });
      const draftMutation = getCall(3);
      expect(
        draftMutation.args.some((arg) =>
          arg.includes('convertPullRequestToDraft'),
        ),
      ).toBe(true);
    });

    it('refuses draft transitions on closed pull requests and invalid actions', async () => {
      const invalid = await changeGitHubPullRequestState(PR_URL, tmpDir, {
        action: 'archive' as never,
      });
      expect(invalid).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });
      expect(execFile).not.toHaveBeenCalled();

      mockExecSequence([graphqlPr({ state: 'CLOSED' })]);
      const closed = await changeGitHubPullRequestState(PR_URL, tmpDir, {
        action: 'ready',
      });
      expect(closed).toMatchObject({
        kind: 'error',
        reason: 'unprocessable',
      });
      expect(execFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('updateGitHubPullRequestLabels', () => {
    it('validates label names and request bounds before spawning gh', async () => {
      const empty = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {});
      expect(empty).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const overlap = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        add: ['bug'],
        remove: ['Bug'],
      });
      expect(overlap).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const badName = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        add: ['bad\nname'],
      });
      expect(badName).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const tooMany = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        add: Array.from(
          { length: GITHUB_PR_LABELS_MAX + 1 },
          (_, i) => `label-${i}`,
        ),
      });
      expect(tooMany).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      expect(normalizeGitHubPullRequestLabelName('  Bug  ')).toBe('Bug');
      expect(normalizeGitHubPullRequestLabelName('   ')).toBeUndefined();
      expect(execFile).not.toHaveBeenCalled();
    });

    it('rejects unknown labels instead of creating repository labels', async () => {
      mockExecSequence([
        {
          stdout: JSON.stringify([{ name: 'Bug' }, { name: 'docs' }]),
        },
      ]);
      const result = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        add: ['bug', 'typo'],
      });
      expect(result).toEqual({
        kind: 'error',
        reason: 'invalid_input',
        message: 'Labels do not exist in this repository: typo.',
      });
      expect(execFile).toHaveBeenCalledTimes(1);
      const listCall = getCall(0);
      expect(listCall.args[listCall.args.length - 1]).toBe(
        'repos/o/r/labels?per_page=100&page=1',
      );
    });

    it('uses canonical repo label casing and returns current labels', async () => {
      mockExecSequence([
        {
          stdout: JSON.stringify([{ name: 'Bug' }]),
        },
        {
          stdout: JSON.stringify([{ name: 'Bug' }, { name: 'help wanted' }]),
        },
      ]);
      const result = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        add: ['bug'],
      });
      expect(result).toEqual({
        kind: 'ok',
        added: ['Bug'],
        removed: [],
        currentLabels: ['Bug', 'help wanted'],
      });
      const addCall = getCall(1);
      expect(addCall.args).toContain('labels[]=Bug');
      expect(addCall.args).toContain('--method');
      expect(addCall.args[addCall.args.indexOf('--method') + 1]).toBe('POST');
      expect(addCall.args.at(-2)).toBe('-f');
      expect(addCall.args.at(-1)).toBe('labels[]=Bug');
      expect(addCall.args).toContain('repos/o/r/issues/42/labels');
    });

    it('paginates repository labels until the requested label is found', async () => {
      const firstPage = Array.from({ length: 100 }, (_, i) => ({
        name: `label-${i + 1}`,
      }));
      mockExecSequence([
        { stdout: JSON.stringify(firstPage) },
        { stdout: JSON.stringify([{ name: 'Target' }]) },
        { stdout: JSON.stringify([{ name: 'Target' }]) },
      ]);
      const result = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        add: ['target'],
      });
      expect(result).toEqual({
        kind: 'ok',
        added: ['Target'],
        removed: [],
        currentLabels: ['Target'],
      });
      expect(getCall(0).args.at(-1)).toBe(
        'repos/o/r/labels?per_page=100&page=1',
      );
      expect(getCall(1).args.at(-1)).toBe(
        'repos/o/r/labels?per_page=100&page=2',
      );
    });

    it('removes URL-encoded labels and treats 404 as idempotent success', async () => {
      mockExecSequence([
        {
          stdout: JSON.stringify([{ name: 'keep' }]),
        },
        ghError('gh: Not Found (HTTP 404)'),
      ]);
      const removed = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        remove: ['good first issue'],
      });
      expect(removed).toEqual({
        kind: 'ok',
        added: [],
        removed: ['good first issue'],
        currentLabels: ['keep'],
      });
      expect(getCall(0).args).toContain(
        'repos/o/r/issues/42/labels/good%20first%20issue',
      );

      const idempotent = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        remove: ['already-gone'],
      });
      expect(idempotent).toEqual({
        kind: 'ok',
        added: [],
        removed: ['already-gone'],
      });
    });

    it('reports partially applied removals when a later remove or add fails', async () => {
      mockExecSequence([
        { stdout: JSON.stringify([{ name: 'keep' }]) },
        ghError('gh: Server Error (HTTP 500)'),
      ]);
      const partialRemove = await updateGitHubPullRequestLabels(
        PR_URL,
        tmpDir,
        { remove: ['first', 'second'] },
      );
      expect(partialRemove).toMatchObject({
        kind: 'error',
        removed: ['first'],
        currentLabels: ['keep'],
      });

      vi.clearAllMocks();
      mockExecSequence([
        { stdout: JSON.stringify([{ name: 'Bug' }]) },
        { stdout: JSON.stringify([{ name: 'keep' }]) },
        ghError('gh: Server Error (HTTP 500)'),
      ]);
      const partialAdd = await updateGitHubPullRequestLabels(PR_URL, tmpDir, {
        add: ['bug'],
        remove: ['docs'],
      });
      expect(partialAdd).toMatchObject({
        kind: 'error',
        removed: ['docs'],
        currentLabels: ['keep'],
      });
    });
  });

  describe('rerunGitHubPullRequestFailedChecks', () => {
    const failedRunsResponse = {
      stdout: JSON.stringify({
        total_count: 6,
        workflow_runs: [
          {
            id: 111,
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'failure',
          },
          {
            id: 222,
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'success',
          },
          {
            id: 333,
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'timed_out',
          },
          {
            id: 444,
            head_sha: OTHER_HEAD,
            status: 'completed',
            conclusion: 'failure',
          },
          {
            id: 555,
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'startup_failure',
          },
          {
            id: 666,
            head_sha: HEAD,
            status: 'in_progress',
            conclusion: null,
          },
          {
            id: 777,
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'action_required',
          },
        ],
      }),
    };

    it('validates SHA and run ids without spawning gh', async () => {
      const badSha = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: 'abc',
      });
      expect(badSha).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const badRunIds = await rerunGitHubPullRequestFailedChecks(
        PR_URL,
        tmpDir,
        { expectedHeadSha: HEAD, runIds: ['0'] },
      );
      expect(badRunIds).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });

      const emptyRunIds = await rerunGitHubPullRequestFailedChecks(
        PR_URL,
        tmpDir,
        { expectedHeadSha: HEAD, runIds: [] },
      );
      expect(emptyRunIds).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });
      const tooManyRunIds = await rerunGitHubPullRequestFailedChecks(
        PR_URL,
        tmpDir,
        {
          expectedHeadSha: HEAD,
          runIds: Array.from({ length: 11 }, (_, i) => String(100 + i)),
        },
      );
      expect(tooManyRunIds).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });
      expect(execFile).not.toHaveBeenCalled();
    });

    it('rejects closed or merged pull requests for review and rerun', async () => {
      mockExecSequence([graphqlPr({ state: 'MERGED' })]);
      const review = await submitGitHubPullRequestReview(PR_URL, tmpDir, {
        event: 'APPROVE',
        expectedHeadSha: HEAD,
      });
      expect(review).toMatchObject({
        kind: 'error',
        reason: 'unprocessable',
      });
      expect(execFile).toHaveBeenCalledTimes(1);

      vi.clearAllMocks();
      mockExecSequence([graphqlPr({ state: 'CLOSED' })]);
      const rerun = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
      });
      expect(rerun).toMatchObject({
        kind: 'error',
        reason: 'unprocessable',
      });
      expect(execFile).toHaveBeenCalledTimes(1);
    });

    it('rejects stale head commits before listing workflow runs', async () => {
      mockExecSequence([graphqlPr({ headRefOid: OTHER_HEAD })]);
      const result = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
      });
      expect(result).toMatchObject({
        kind: 'error',
        reason: 'head_mismatch',
      });
      expect(execFile).toHaveBeenCalledTimes(1);
    });

    it('reruns completed failed workflow runs for the expected head', async () => {
      mockExecSequence([
        graphqlPr(),
        failedRunsResponse,
        { stdout: '' },
        { stdout: '' },
        { stdout: '' },
        { stdout: '' },
      ]);
      const result = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
      });
      expect(result).toEqual({
        kind: 'ok',
        headSha: HEAD,
        rerunRunIds: ['111', '333', '555', '777'],
        skippedRunIds: [],
        failedRuns: [],
      });
      expect(getCall(1).args.at(-1)).toBe(
        `repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100&page=1`,
      );
      expect(getCall(2).args).toContain(
        'repos/o/r/actions/runs/111/rerun-failed-jobs',
      );
      expect(getCall(5).args).toContain(
        'repos/o/r/actions/runs/777/rerun-failed-jobs',
      );
    });

    it('narrows by requested run ids and reports skipped runs', async () => {
      mockExecSequence([graphqlPr(), failedRunsResponse, { stdout: '' }]);
      const result = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
        runIds: ['333', '999'],
      });
      expect(result).toEqual({
        kind: 'ok',
        headSha: HEAD,
        rerunRunIds: ['333'],
        skippedRunIds: ['999', '111', '555', '777'],
        failedRuns: [],
      });
    });

    it('paginates workflow runs beyond the first page', async () => {
      const firstPage = Array.from({ length: 100 }, (_, i) => ({
        id: 1000 + i,
        head_sha: HEAD,
        status: 'completed',
        conclusion: 'success',
      }));
      mockExecSequence([
        graphqlPr(),
        {
          stdout: JSON.stringify({
            total_count: 101,
            workflow_runs: firstPage,
          }),
        },
        {
          stdout: JSON.stringify({
            total_count: 101,
            workflow_runs: [
              {
                id: 999,
                head_sha: HEAD,
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          }),
        },
        { stdout: '' },
      ]);
      const result = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
      });
      expect(result).toMatchObject({
        kind: 'ok',
        rerunRunIds: ['999'],
        skippedRunIds: [],
      });
      expect(getCall(1).args.at(-1)).toBe(
        `repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100&page=1`,
      );
      expect(getCall(2).args.at(-1)).toBe(
        `repos/o/r/actions/runs?head_sha=${HEAD}&per_page=100&page=2`,
      );
      expect(getCall(3).args).toContain(
        'repos/o/r/actions/runs/999/rerun-failed-jobs',
      );
    });

    it('verifies explicitly requested run ids when listing is pagination-capped', async () => {
      const fullPage = (page: number) => ({
        stdout: JSON.stringify({
          total_count: 600,
          workflow_runs: Array.from({ length: 100 }, (_, i) => ({
            id: 10000 + page * 100 + i,
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'success',
          })),
        }),
      });
      mockExecSequence([
        graphqlPr(),
        fullPage(0),
        fullPage(1),
        fullPage(2),
        fullPage(3),
        fullPage(4),
        {
          stdout: JSON.stringify({
            id: 777,
            head_sha: HEAD,
            status: 'completed',
            conclusion: 'failure',
          }),
        },
        { stdout: '' },
      ]);
      const result = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
        runIds: ['777'],
      });
      expect(result).toMatchObject({
        kind: 'ok',
        rerunRunIds: ['777'],
        skippedRunIds: [],
      });
      expect(getCall(6).args.at(-1)).toBe('repos/o/r/actions/runs/777');
      expect(getCall(7).args).toContain(
        'repos/o/r/actions/runs/777/rerun-failed-jobs',
      );
    });

    it('caps reruns at ten and records skipped runs', async () => {
      const workflowRuns = Array.from({ length: 12 }, (_, i) => ({
        id: 101 + i,
        head_sha: HEAD,
        status: 'completed',
        conclusion: 'failure',
      }));
      mockExecSequence([
        graphqlPr(),
        { stdout: JSON.stringify({ workflow_runs: workflowRuns }) },
        ...Array.from({ length: 10 }, () => ({ stdout: '' })),
      ]);
      const result = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
      });
      expect(result).toMatchObject({
        kind: 'ok',
        rerunRunIds: Array.from({ length: 10 }, (_, i) => String(101 + i)),
        skippedRunIds: ['111', '112'],
        failedRuns: [],
      });
      expect(execFile).toHaveBeenCalledTimes(12);
    });

    it('continues rerunning after a per-run failure', async () => {
      mockExecSequence([
        graphqlPr(),
        {
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 111,
                head_sha: HEAD,
                status: 'completed',
                conclusion: 'failure',
              },
              {
                id: 333,
                head_sha: HEAD,
                status: 'completed',
                conclusion: 'failure',
              },
            ],
          }),
        },
        ghError('gh: Resource not accessible by integration (HTTP 403)'),
        { stdout: '' },
      ]);
      const result = await rerunGitHubPullRequestFailedChecks(PR_URL, tmpDir, {
        expectedHeadSha: HEAD,
      });
      expect(result).toMatchObject({
        kind: 'ok',
        rerunRunIds: ['333'],
        skippedRunIds: [],
      });
      const ok = result as {
        kind: 'ok';
        failedRuns: Array<{ runId: string; message: string }>;
      };
      expect(ok.failedRuns).toHaveLength(1);
      expect(ok.failedRuns[0]?.runId).toBe('111');
      expect(ok.failedRuns[0]?.message).toContain(
        'Resource not accessible by integration',
      );
    });
  });

  describe('resolveWorkspacePullRequestUrl', () => {
    it('resolves the canonical URL and state for an explicit repo', async () => {
      mockExecSequence([
        {
          stdout: JSON.stringify({
            number: 42,
            url: 'https://github.com/o/r/pull/42/files',
            state: 'MERGED',
          }),
        },
      ]);
      const result = await resolveWorkspacePullRequestUrl(tmpDir, 42, {
        repo: 'github.com/o/r',
      });
      expect(result).toEqual({
        kind: 'ok',
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'merged',
        host: 'github.com',
      });
      expect(getCall(0).args).toEqual([
        'pr',
        'view',
        '42',
        '--json',
        'number,url,state',
        '--repo',
        'github.com/o/r',
      ]);
      expect(getCall(0).options.cwd).toBe(tmpDir);
    });

    it('rejects invalid numbers and repo slugs without spawning gh', async () => {
      const badNumber = await resolveWorkspacePullRequestUrl(tmpDir, 0);
      expect(badNumber).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });
      const badRepo = await resolveWorkspacePullRequestUrl(tmpDir, 42, {
        repo: 'bad repo',
      });
      expect(badRepo).toMatchObject({
        kind: 'error',
        reason: 'invalid_input',
      });
      expect(execFile).not.toHaveBeenCalled();
    });

    it('classifies gh failures and mismatched pull request numbers', async () => {
      mockExecSequence([ghError('gh: Not Found (HTTP 404)')]);
      const notFound = await resolveWorkspacePullRequestUrl(tmpDir, 42);
      expect(notFound).toMatchObject({
        kind: 'error',
        reason: 'not_found',
      });

      mockExecSequence([
        {
          stdout: JSON.stringify({
            number: 99,
            url: 'https://github.com/o/r/pull/99',
            state: 'OPEN',
          }),
        },
      ]);
      const mismatched = await resolveWorkspacePullRequestUrl(tmpDir, 42);
      expect(mismatched).toMatchObject({ kind: 'error', reason: 'failed' });
    });

    it('fails when the working directory does not exist', async () => {
      const missing = path.join(tmpDir, 'missing');
      const result = await resolveWorkspacePullRequestUrl(missing, 42);
      expect(result).toMatchObject({ kind: 'error', reason: 'failed' });
      expect(execFile).not.toHaveBeenCalled();
    });
  });
});
