/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

import { execFile } from 'node:child_process';
import {
  fetchGitHubPullRequestCommentActivitiesBatch,
  fetchGitHubPullRequestViewsBatch,
} from './github-prs.js';
import {
  batchPrUrls,
  emptyCommentNode,
  fakeGhOnPath,
  getFieldArg,
  makeGhBatchTmpDir,
  type GhExecCallback,
} from '../test-utils/github-prs-batch-fixtures.js';

const mockExecFile = vi.mocked(execFile);

// A real FORBIDDEN diagnostic does not match the "could not resolve" wording,
// so these fixtures depend on the FORBIDDEN type alone.
const FORBIDDEN_MESSAGE = 'Resource not accessible by integration';

function viewNode(number: number) {
  return {
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR #${number}`,
    headRefOid: `sha-${number}`,
    state: 'OPEN',
    commits: {
      nodes: [{ commit: { oid: `sha-${number}`, statusCheckRollup: null } }],
    },
  };
}

/** Answer a batch with the given repository payload and errors, exiting 1. */
function replyPartial(
  repository: Record<string, unknown> | null,
  errors: unknown[],
): void {
  mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
    (cb as GhExecCallback)(
      Object.assign(new Error('exit 1'), { code: 1 }),
      JSON.stringify({ data: { repository }, errors }),
      `gh: ${FORBIDDEN_MESSAGE}\n`,
    );
    return {} as ReturnType<typeof execFile>;
  });
}

describe('batched PR observation FORBIDDEN classification', () => {
  let tmpDir: string;
  let baseEnv: Record<string, string>;

  beforeEach(() => {
    tmpDir = makeGhBatchTmpDir('github-prs-forbidden-test-');
    baseEnv = fakeGhOnPath(tmpDir);
    mockExecFile.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('fails the whole view chunk on a repository-level FORBIDDEN without per-PR retries', async () => {
    replyPartial(null, [
      {
        type: 'FORBIDDEN',
        path: ['repository'],
        message: FORBIDDEN_MESSAGE,
      },
    ]);

    const urls = batchPrUrls(3);
    const results = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    // Terminal for the whole repository: no single-PR fan-out behind it.
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(results.size).toBe(3);
    for (const url of urls) {
      expect(results.get(url)).toMatchObject({
        kind: 'failed',
        reason: 'gh_failed',
        message: 'Repository access forbidden',
      });
    }
  });

  it('isolates an alias-level FORBIDDEN view while a sibling stays batched', async () => {
    replyPartial({ pr0: viewNode(1), pr1: null, pr2: viewNode(3) }, [
      {
        type: 'FORBIDDEN',
        path: ['repository', 'pr1'],
        message: FORBIDDEN_MESSAGE,
      },
    ]);

    const urls = batchPrUrls(3);
    const results = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(results.get(urls[1]!)).toMatchObject({
      kind: 'failed',
      reason: 'gh_failed',
      message: FORBIDDEN_MESSAGE,
    });
    expect(results.get(urls[0]!)).toMatchObject({
      kind: 'ok',
      view: { url: urls[0], headSha: 'sha-1' },
    });
    expect(results.get(urls[2]!)).toMatchObject({
      kind: 'ok',
      view: { url: urls[2], headSha: 'sha-3' },
    });
  });

  it('fails the whole comment chunk on a repository-level FORBIDDEN without per-PR retries', async () => {
    replyPartial(null, [
      {
        type: 'FORBIDDEN',
        path: ['repository'],
        message: FORBIDDEN_MESSAGE,
      },
    ]);

    const urls = batchPrUrls(3);
    const results = await fetchGitHubPullRequestCommentActivitiesBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(results.size).toBe(3);
    for (const url of urls) {
      expect(results.get(url)).toMatchObject({
        kind: 'failed',
        message: 'Repository access forbidden',
      });
    }
  });

  it('isolates an alias-level FORBIDDEN comment read while a sibling stays batched', async () => {
    replyPartial(
      { pr0: emptyCommentNode(), pr1: null, pr2: emptyCommentNode() },
      [
        {
          type: 'FORBIDDEN',
          path: ['repository', 'pr1'],
          message: FORBIDDEN_MESSAGE,
        },
      ],
    );

    const urls = batchPrUrls(3);
    const results = await fetchGitHubPullRequestCommentActivitiesBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(results.get(urls[1]!)).toMatchObject({
      kind: 'failed',
      message: FORBIDDEN_MESSAGE,
    });
    expect(results.get(urls[0]!)).toMatchObject({
      kind: 'ok',
      unresolvedReviewThreads: 0,
    });
    expect(results.get(urls[2]!)).toMatchObject({
      kind: 'ok',
      unresolvedReviewThreads: 0,
    });
  });

  it('still routes an unrecognised alias error to a single-PR retry', async () => {
    // Negative control for the two isolation cases above: without a terminal
    // type the same shape must fall back, so the assertions are not vacuous.
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[0] === 'pr' && args[1] === 'view') {
        (cb as GhExecCallback)(
          null,
          JSON.stringify({
            url: args[2],
            title: 'Fallback',
            headRefOid: 'fallback-sha',
            state: 'OPEN',
            statusCheckRollup: [],
          }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      const query = getFieldArg(args, 'query')!;
      expect(query).toContain('PrViewFields');
      (cb as GhExecCallback)(
        Object.assign(new Error('exit 1'), { code: 1 }),
        JSON.stringify({
          data: { repository: { pr0: viewNode(1), pr1: null } },
          errors: [
            {
              type: 'INTERNAL',
              path: ['repository', 'pr1'],
              message: 'temporary upstream error',
            },
          ],
        }),
        'gh: temporary upstream error\n',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const urls = batchPrUrls(2);
    const results = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(results.get(urls[1]!)).toMatchObject({
      kind: 'ok',
      view: { title: 'Fallback', headSha: 'fallback-sha' },
    });
  });

  it('retries every PR when a repository-level error carries no terminal type', async () => {
    // Negative control for the repository-level predicate: its path check alone
    // must not make a transient upstream error terminal for the whole chunk.
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[0] === 'pr' && args[1] === 'view') {
        (cb as GhExecCallback)(
          null,
          JSON.stringify({
            url: args[2],
            title: 'Repo Fallback',
            headRefOid: 'repo-fallback-sha',
            state: 'OPEN',
            statusCheckRollup: [],
          }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      (cb as GhExecCallback)(
        Object.assign(new Error('exit 1'), { code: 1 }),
        JSON.stringify({
          data: { repository: null },
          errors: [
            {
              type: 'INTERNAL',
              path: ['repository'],
              message: 'temporary upstream error',
            },
          ],
        }),
        'gh: temporary upstream error\n',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const urls = batchPrUrls(3);
    const results = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    // One batch attempt plus one single-PR retry each — not a terminal verdict.
    expect(mockExecFile).toHaveBeenCalledTimes(4);
    for (const url of urls) {
      expect(results.get(url)).toMatchObject({
        kind: 'ok',
        view: { title: 'Repo Fallback', headSha: 'repo-fallback-sha' },
      });
    }
  });
});
