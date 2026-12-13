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
  fetchGitHubPullRequestCommentActivitiesBatch,
  GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE,
  parseGhPrCommentActivity,
} from './github-prs.js';

const mockExecFile = vi.mocked(execFile);

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'github-prs-comment-batch-'));
}

function fakeGhOnPath(dir: string): Record<string, string> {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 0\n', {
    mode: 0o755,
  });
  return { PATH: bin };
}

function extractAliasedNumbers(query: string): Array<[string, number]> {
  const matches: Array<[string, number]> = [];
  for (const m of query.matchAll(
    /\b(pr\d+):\s*pullRequest\(number:\s*(\d+)\)/g,
  )) {
    matches.push([m[1]!, Number(m[2]!)]);
  }
  return matches;
}

function getFieldArg(args: string[], key: string): string | undefined {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (
      (args[i] === '-f' || args[i] === '-F') &&
      args[i + 1]!.startsWith(`${key}=`)
    ) {
      return args[i + 1]!.slice(key.length + 1);
    }
  }
  return undefined;
}

function emptyCommentNode() {
  return {
    comments: { nodes: [] },
    reviews: { nodes: [] },
    latestOpinionatedReviews: { nodes: [] },
    reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
  };
}

describe('fetchGitHubPullRequestCommentActivitiesBatch', () => {
  let tmpDir: string;
  let baseEnv: Record<string, string>;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    baseEnv = fakeGhOnPath(tmpDir);
    mockExecFile.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('returns empty map for empty input and refuses invalid URLs or missing cwd without spawning', async () => {
    expect(
      await fetchGitHubPullRequestCommentActivitiesBatch([], tmpDir, baseEnv),
    ).toEqual(new Map());
    const bad = await fetchGitHubPullRequestCommentActivitiesBatch(
      ['https://github.com/o/r/issues/1'],
      tmpDir,
      baseEnv,
    );
    expect(bad.get('https://github.com/o/r/issues/1')?.kind).toBe('failed');
    const missing = await fetchGitHubPullRequestCommentActivitiesBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
      path.join(tmpDir, 'missing'),
      baseEnv,
    );
    expect(missing.get('https://github.com/o/r/pull/1')?.kind).toBe('failed');
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('chunks 20 open PRs into 15 + 5 GraphQL batches with 100% parity with parseGhPrCommentActivity', async () => {
    const samplePrNode = {
      comments: {
        nodes: [
          {
            id: 'IC_1',
            createdAt: '2026-12-12T10:00:00Z',
            author: { login: 'alice' },
          },
        ],
      },
      reviews: {
        nodes: [
          {
            id: 'PRR_1',
            body: 'Looks good',
            state: 'COMMENTED',
            submittedAt: '2026-12-12T11:00:00Z',
            author: { login: 'bob' },
            comments: { nodes: [] },
          },
        ],
      },
      latestOpinionatedReviews: {
        nodes: [
          {
            state: 'APPROVED',
            submittedAt: '2026-12-12T11:30:00Z',
            author: { login: 'carol' },
          },
        ],
      },
      reviewThreads: {
        pageInfo: { hasPreviousPage: true },
        nodes: [
          {
            isResolved: false,
            comments: {
              nodes: [{ pullRequestReview: { state: 'COMMENTED' } }],
            },
          },
          {
            isResolved: true,
            comments: {
              nodes: [{ pullRequestReview: { state: 'COMMENTED' } }],
            },
          },
        ],
      },
    };
    const expected = parseGhPrCommentActivity(
      JSON.stringify({
        data: { repository: { pullRequest: samplePrNode } },
      }),
    );

    const urls = Array.from(
      { length: 20 },
      (_, i) => `https://github.com/o/r/pull/${i + 1}`,
    );

    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      const query = getFieldArg(args, 'query')!;
      const repoObj: Record<string, unknown> = {};
      for (const [alias] of extractAliasedNumbers(query)) {
        repoObj[alias] = samplePrNode;
      }
      (cb as ExecCallback)(
        null,
        JSON.stringify({ data: { repository: repoObj } }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestCommentActivitiesBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(mockExecFile).toHaveBeenCalledTimes(2);
    // Pin the request shape: answering every alias regardless of the query
    // would let a view-fragment regression pass while production falls back
    // to one call per PR.
    for (const call of mockExecFile.mock.calls) {
      const query = getFieldArg(call[1] as string[], 'query')!;
      expect(query).toContain('PrCommentActivityFields');
      expect(query).toContain('reviewThreads(last: 100)');
      expect(query).not.toContain('PrViewFields');
    }
    const chunkSizes = mockExecFile.mock.calls.map(
      (call) =>
        extractAliasedNumbers(getFieldArg(call[1] as string[], 'query')!)
          .length,
    );
    expect(chunkSizes).toEqual([
      GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE,
      20 - GITHUB_PR_COMMENT_ACTIVITY_BATCH_SIZE,
    ]);
    expect(results.get(urls[0]!)).toEqual({ kind: 'ok', ...expected });
    expect(results.get(urls[19]!)).toEqual({ kind: 'ok', ...expected });
  });

  it('delegates a 1-PR group to the single-PR comment query', async () => {
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      expect(getFieldArg(args, 'number')).toBe('42');
      (cb as ExecCallback)(
        null,
        JSON.stringify({
          data: { repository: { pullRequest: emptyCommentNode() } },
        }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const res = await fetchGitHubPullRequestCommentActivitiesBatch(
      ['https://github.com/o/r/pull/42'],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(res.get('https://github.com/o/r/pull/42')).toEqual({
      kind: 'ok',
      unresolvedReviewThreads: 0,
      approvedBy: [],
    });
  });

  it('isolates per-PR NOT_FOUND, short-circuits same-host rate limits, and falls back on schema drift', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      const exitErr = Object.assign(new Error('exit 1'), { code: 1 });
      (cb as ExecCallback)(
        exitErr,
        JSON.stringify({
          data: { repository: { pr0: emptyCommentNode(), pr1: null } },
          errors: [
            {
              type: 'NOT_FOUND',
              path: ['repository', 'pr1'],
              message:
                'Could not resolve to a PullRequest with the number of 99.',
            },
          ],
        }),
        'gh: Could not resolve to a PullRequest',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const partial = await fetchGitHubPullRequestCommentActivitiesBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/99'],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(partial.get('https://github.com/o/r/pull/1')).toEqual({
      kind: 'ok',
      unresolvedReviewThreads: 0,
      approvedBy: [],
    });
    expect(partial.get('https://github.com/o/r/pull/99')).toEqual({
      kind: 'failed',
      message: 'Could not resolve to a PullRequest with the number of 99.',
    });

    // Rate limit short-circuits same host without fallback while keeping other hosts alive.
    mockExecFile.mockReset();
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      const host = args[args.indexOf('--hostname') + 1];
      if (host === 'github.com') {
        (cb as ExecCallback)(
          Object.assign(new Error('exit 1'), { code: 1 }),
          '',
          'HTTP 429: secondary rate limit',
        );
        return {} as ReturnType<typeof execFile>;
      }
      (cb as ExecCallback)(
        null,
        JSON.stringify({
          data: {
            repository: { pr0: emptyCommentNode(), pr1: emptyCommentNode() },
          },
        }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const rateLimited = await fetchGitHubPullRequestCommentActivitiesBatch(
      [
        'https://github.com/o/a/pull/1',
        'https://github.com/o/a/pull/2',
        'https://github.com/o/b/pull/3',
        'https://github.com/o/b/pull/4',
        'https://ghe.example.com/o/c/pull/5',
        'https://ghe.example.com/o/c/pull/6',
      ],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(rateLimited.get('https://github.com/o/a/pull/1')?.kind).toBe(
      'failed',
    );
    expect(rateLimited.get('https://github.com/o/b/pull/3')?.kind).toBe(
      'failed',
    );
    expect(rateLimited.get('https://ghe.example.com/o/c/pull/5')?.kind).toBe(
      'ok',
    );

    // Schema drift falls back to single-PR comment query.
    mockExecFile.mockReset();
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      const query = getFieldArg(args, 'query')!;
      if (query.includes('pr0: pullRequest')) {
        (cb as ExecCallback)(
          Object.assign(new Error('exit 1'), { code: 1 }),
          JSON.stringify({
            errors: [
              { message: "Field 'latestOpinionatedReviews' doesn't exist" },
            ],
          }),
          '',
        );
      } else {
        (cb as ExecCallback)(
          null,
          JSON.stringify({
            data: { repository: { pullRequest: emptyCommentNode() } },
          }),
          '',
        );
      }
      return {} as ReturnType<typeof execFile>;
    });

    const fallback = await fetchGitHubPullRequestCommentActivitiesBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(3);
    expect(fallback.get('https://github.com/o/r/pull/1')?.kind).toBe('ok');
    expect(fallback.get('https://github.com/o/r/pull/2')?.kind).toBe('ok');
  });

  it('short-circuits cli_unavailable on ENOENT and stops on AbortSignal', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      (cb as ExecCallback)(
        Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
        '',
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });
    const unavailable = await fetchGitHubPullRequestCommentActivitiesBatch(
      [
        'https://github.com/o/a/pull/1',
        'https://github.com/o/a/pull/2',
        'https://ghe.example.com/o/b/pull/3',
        'https://ghe.example.com/o/b/pull/4',
      ],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(unavailable.size).toBe(4);
    for (const res of unavailable.values()) {
      expect(res.kind).toBe('cli_unavailable');
    }

    mockExecFile.mockReset();
    const controller = new AbortController();
    controller.abort();
    const aborted = await fetchGitHubPullRequestCommentActivitiesBatch(
      ['https://github.com/o/a/pull/1', 'https://github.com/o/a/pull/2'],
      tmpDir,
      baseEnv,
      { signal: controller.signal },
    );
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(aborted.size).toBe(0);
  });
});
