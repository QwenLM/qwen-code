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
import { fetchGitHubPullRequestViewsBatch } from './github-prs.js';

const mockExecFile = vi.mocked(execFile);

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'github-prs-pages-test-'));
}

function fakeGhOnPath(dir: string): Record<string, string> {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 0\n', {
    mode: 0o755,
  });
  return { PATH: bin };
}

function checkRun(
  name: string,
  workflow: string | null,
  conclusion: string | null,
) {
  return {
    __typename: 'CheckRun',
    name,
    checkSuite: workflow
      ? { workflowRun: { workflow: { name: workflow } } }
      : null,
    status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
    conclusion,
  };
}

function rollupPageNode(
  oid: string,
  nodes: unknown[],
  hasNextPage: boolean,
  endCursor: string | null,
) {
  return {
    commits: {
      nodes: [
        {
          commit: {
            oid,
            statusCheckRollup: {
              contexts: { nodes, pageInfo: { hasNextPage, endCursor } },
            },
          },
        },
      ],
    },
  };
}

function graphqlPrNode(
  number: number,
  overrides: Partial<{
    headRefOid: string;
    contexts: unknown[];
    hasNextPage: boolean;
    endCursor: string | null;
  }> = {},
) {
  const headRefOid = overrides.headRefOid ?? `sha-${number}`;
  return {
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR #${number}`,
    headRefOid,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    ...rollupPageNode(
      overrides.headRefOid ?? headRefOid,
      overrides.contexts ?? [checkRun('unit', 'CI', 'SUCCESS')],
      overrides.hasNextPage ?? false,
      overrides.endCursor ?? null,
    ),
  };
}

function ghPrViewJson(number: number, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    url: `https://github.com/o/r/pull/${number}`,
    title: `PR #${number}`,
    headRefOid: `sha-${number}`,
    state: 'OPEN',
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'unit',
        workflowName: 'CI',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
      },
    ],
    ...overrides,
  });
}

function getFieldArg(args: string[], key: string): string | undefined {
  const field = args.find((arg) => arg.startsWith(`${key}=`));
  return field?.slice(key.length + 1);
}

function graphqlOk(repoObj: Record<string, unknown>): string {
  return JSON.stringify({ data: { repository: repoObj } });
}

function prUrls(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `https://github.com/o/r/pull/${i + 1}`,
  );
}

describe('fetchGitHubPullRequestViewsBatch pagination and rollup shape', () => {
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

  it('paginates multi-page rollup contexts in batches and falls back on commit.oid drift, repeated cursor, or >10-page cap', async () => {
    let callNum = 0;
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      callNum += 1;
      const args = rawArgs as string[];
      if (args[0] === 'pr' && args[1] === 'view') {
        const num = Number(args[2]!.split('/').pop());
        (cb as ExecCallback)(
          null,
          ghPrViewJson(num, {
            headRefOid: `fallback-sha-${num}`,
            title: `Fallback #${num}`,
          }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      if (callNum === 1) {
        (cb as ExecCallback)(
          null,
          graphqlOk({
            pr0: graphqlPrNode(1, {
              headRefOid: 'sha-1',
              contexts: [checkRun('early', 'CI', 'FAILURE')],
              hasNextPage: true,
              endCursor: 'c1-p1',
            }),
            pr1: graphqlPrNode(2, {
              headRefOid: 'sha-2',
              hasNextPage: true,
              endCursor: 'c2-p1',
            }),
            pr2: graphqlPrNode(3, {
              headRefOid: 'sha-3',
              hasNextPage: true,
              endCursor: 'c3-loop',
            }),
          }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      if (callNum === 2) {
        expect(getFieldArg(args, 'c0')).toBe('c1-p1');
        expect(getFieldArg(args, 'c1')).toBe('c2-p1');
        expect(getFieldArg(args, 'c2')).toBe('c3-loop');
        (cb as ExecCallback)(
          null,
          graphqlOk({
            pr0: rollupPageNode(
              'sha-1',
              [checkRun('lint', 'CI', 'SUCCESS')],
              true,
              'c1-p2',
            ),
            pr1: rollupPageNode('new-sha-2', [], false, null),
            pr2: rollupPageNode('sha-3', [], true, 'c3-loop'),
          }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      expect(getFieldArg(args, 'c0')).toBe('c1-p2');
      (cb as ExecCallback)(
        null,
        graphqlOk({
          pr0: rollupPageNode(
            'sha-1',
            [checkRun('e2e-shard-3', 'CI', 'SUCCESS')],
            false,
            null,
          ),
        }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestViewsBatch(
      [
        'https://github.com/o/r/pull/1',
        'https://github.com/o/r/pull/2',
        'https://github.com/o/r/pull/3',
      ],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(5);
    // The only failure lives on page 1 and the last page is all green, so a
    // per-page reset of the accumulated contexts cannot pass this.
    expect(results.get('https://github.com/o/r/pull/1')).toMatchObject({
      kind: 'ok',
      view: { checks: 'failing', failingChecks: ['CI / early'] },
    });
    expect(results.get('https://github.com/o/r/pull/2')).toMatchObject({
      kind: 'ok',
      view: { headSha: 'fallback-sha-2' },
    });
    expect(results.get('https://github.com/o/r/pull/3')).toMatchObject({
      kind: 'ok',
      view: { headSha: 'fallback-sha-3' },
    });

    // Past 10-page cap: falls back to single-PR view rather than returning a truncated rollup.
    mockExecFile.mockReset();
    let pageCounter = 0;
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[0] === 'pr' && args[1] === 'view') {
        (cb as ExecCallback)(
          null,
          ghPrViewJson(1, { title: 'Past Cap Fallback' }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      pageCounter += 1;
      (cb as ExecCallback)(
        null,
        graphqlOk(
          pageCounter === 1
            ? {
                pr0: graphqlPrNode(1, {
                  hasNextPage: true,
                  endCursor: `cur-${pageCounter}`,
                }),
                pr1: graphqlPrNode(2),
              }
            : { pr0: rollupPageNode('sha-1', [], true, `cur-${pageCounter}`) },
        ),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const capped = await fetchGitHubPullRequestViewsBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(11);
    expect(capped.get('https://github.com/o/r/pull/1')).toMatchObject({
      kind: 'ok',
      view: { title: 'Past Cap Fallback' },
    });
    expect(capped.get('https://github.com/o/r/pull/2')?.kind).toBe('ok');
  });

  it('retries only the PR whose rollup page omits hasNextPage', async () => {
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[0] === 'pr' && args[1] === 'view') {
        const num = Number(args[2]!.split('/').pop());
        (cb as ExecCallback)(
          null,
          ghPrViewJson(num, { title: `Shape Fallback #${num}` }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      const drifted = graphqlPrNode(1);
      // Present pageInfo without the boolean: accepting this page as complete
      // would persist a truncated rollup and lose later-page failures.
      drifted.commits.nodes[0].commit.statusCheckRollup.contexts.pageInfo =
        {} as never;
      (cb as ExecCallback)(
        null,
        graphqlOk({ pr0: drifted, pr1: graphqlPrNode(2) }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const urls = prUrls(2);
    const results = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(results.get(urls[0]!)).toMatchObject({
      kind: 'ok',
      view: { title: 'Shape Fallback #1' },
    });
    expect(results.get(urls[1]!)).toMatchObject({
      kind: 'ok',
      view: { title: 'PR #2' },
    });
  });

  it('accepts a null statusCheckRollup as no configured CI without a retry', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      const bare = graphqlPrNode(1);
      bare.commits.nodes[0].commit.statusCheckRollup = null as never;
      (cb as ExecCallback)(
        null,
        graphqlOk({ pr0: bare, pr1: graphqlPrNode(2) }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const urls = prUrls(2);
    const results = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(results.get(urls[0]!)).toMatchObject({
      kind: 'ok',
      view: { checks: 'none', failingChecks: [], pendingChecks: [] },
    });
    expect(results.get(urls[1]!)).toMatchObject({
      kind: 'ok',
      view: { checks: 'passing' },
    });
  });
});
