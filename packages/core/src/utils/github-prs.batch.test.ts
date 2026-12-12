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
  fetchGitHubPullRequestViewsBatch,
  GITHUB_PR_VIEW_BATCH_SIZE,
  isGitHubRateLimitMessage,
  parseGhPrView,
} from './github-prs.js';

const mockExecFile = vi.mocked(execFile);

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'github-prs-batch-test-'));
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
  extra: Record<string, unknown> = {},
) {
  return {
    __typename: 'CheckRun',
    name,
    checkSuite: workflow
      ? { workflowRun: { workflow: { name: workflow } } }
      : null,
    status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
    conclusion,
    ...extra,
  };
}

function graphqlPrNode(
  number: number,
  overrides: Partial<{
    url: string;
    title: string;
    headRefOid: string;
    state: string;
    isDraft: boolean;
    mergeable: string;
    mergeStateStatus: string;
    reviewDecision: string | null;
    commitOid: string;
    contexts: unknown[];
    hasNextPage: boolean;
    endCursor: string | null;
  }> = {},
) {
  const headRefOid = overrides.headRefOid ?? `sha-${number}`;
  return {
    url: overrides.url ?? `https://github.com/o/r/pull/${number}`,
    title: overrides.title ?? `PR #${number}`,
    headRefOid,
    state: overrides.state ?? 'OPEN',
    isDraft: overrides.isDraft ?? false,
    mergeable: overrides.mergeable ?? 'MERGEABLE',
    mergeStateStatus: overrides.mergeStateStatus ?? 'CLEAN',
    reviewDecision:
      overrides.reviewDecision !== undefined
        ? overrides.reviewDecision
        : 'APPROVED',
    ...rollupPageNode(
      overrides.commitOid ?? headRefOid,
      overrides.contexts ?? [checkRun('unit', 'CI', 'SUCCESS')],
      overrides.hasNextPage ?? false,
      overrides.endCursor ?? null,
    ),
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
  const field = args.find((arg) => arg.startsWith(`${key}=`));
  return field?.slice(key.length + 1);
}

function graphqlOk(repoObj: Record<string, unknown>): string {
  return JSON.stringify({ data: { repository: repoObj } });
}

function prUrls(
  count: number,
  base = 'https://github.com/o/r/pull/',
): string[] {
  return Array.from({ length: count }, (_, i) => `${base}${i + 1}`);
}

function buildRepoObj(
  query: string,
  urlPrefix = 'https://github.com/o/r/pull/',
): Record<string, unknown> {
  const repoObj: Record<string, unknown> = {};
  for (const [alias, num] of extractAliasedNumbers(query)) {
    repoObj[alias] = graphqlPrNode(num, { url: `${urlPrefix}${num}` });
  }
  return repoObj;
}

function mockGraphqlAllOk(urlPrefix = 'https://github.com/o/r/pull/'): void {
  mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
    const query = getFieldArg(rawArgs as string[], 'query')!;
    (cb as ExecCallback)(null, graphqlOk(buildRepoObj(query, urlPrefix)), '');
    return {} as ReturnType<typeof execFile>;
  });
}

describe('fetchGitHubPullRequestViewsBatch', () => {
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

  it('retains a complete sibling despite rate limit stderr and stops before fallback', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      (cb as ExecCallback)(
        Object.assign(new Error('exit'), { code: 1 }),
        JSON.stringify({
          data: { repository: { pr0: null, pr1: graphqlPrNode(2) } },
          errors: [{ path: ['repository', 'pr0'], type: 'RATE_LIMITED' }],
        }),
        'gh: API rate limit exceeded',
      );
      return {} as ReturnType<typeof execFile>;
    });
    const urls = prUrls(2);
    const result = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );
    expect(result.get(urls[0])).toMatchObject({
      kind: 'failed',
      message: 'API rate limit exceeded',
    });
    expect(result.get(urls[1])?.kind).toBe('ok');
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('checks permission to start again before the next page', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      (cb as ExecCallback)(
        null,
        graphqlOk({
          pr0: graphqlPrNode(1, { hasNextPage: true, endCursor: 'more' }),
          pr1: graphqlPrNode(2),
        }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });
    const urls = prUrls(2);
    const result = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
      { canStart: () => mockExecFile.mock.calls.length === 0 },
    );
    expect(result.has(urls[0])).toBe(false);
    expect(result.get(urls[1])?.kind).toBe('ok');
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('returns empty map for empty input and refuses invalid URLs or bad cwd without spawning', async () => {
    expect(await fetchGitHubPullRequestViewsBatch([], tmpDir, baseEnv)).toEqual(
      new Map(),
    );
    const invalid = await fetchGitHubPullRequestViewsBatch(
      ['not-a-url', 'https://github.com/o/r/issues/7'],
      tmpDir,
      baseEnv,
    );
    expect(invalid.get('not-a-url')).toEqual({
      kind: 'failed',
      reason: 'not_a_pr_url',
      message: 'not a pull request URL',
    });
    expect(invalid.get('https://github.com/o/r/issues/7')?.kind).toBe('failed');
    const missingCwd = await fetchGitHubPullRequestViewsBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
      path.join(tmpDir, 'nonexistent'),
      baseEnv,
    );
    expect(missingCwd.get('https://github.com/o/r/pull/1')).toMatchObject({
      kind: 'failed',
      reason: 'cwd_missing',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('batches 20 same-repo PRs into 1 gh api graphql spawn, strips GH_REPO, and never queries rollup.state', async () => {
    const urls = prUrls(
      GITHUB_PR_VIEW_BATCH_SIZE,
      'https://github.com/QwenLM/qwen-code/pull/',
    );
    mockGraphqlAllOk('https://github.com/QwenLM/qwen-code/pull/');

    const results = await fetchGitHubPullRequestViewsBatch(urls, tmpDir, {
      ...baseEnv,
      GH_TOKEN: 'ws-token',
      GH_REPO: 'evil/other',
    });

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const callArgs = mockExecFile.mock.calls[0]![1] as string[];
    const callOpts = mockExecFile.mock.calls[0]![2] as {
      env: Record<string, string | undefined>;
    };
    expect(callArgs.slice(0, 4)).toEqual([
      'api',
      'graphql',
      '--hostname',
      'github.com',
    ]);
    expect(getFieldArg(callArgs, 'owner')).toBe('QwenLM');
    expect(getFieldArg(callArgs, 'repo')).toBe('qwen-code');
    expect(getFieldArg(callArgs, 'query')!).not.toMatch(
      /statusCheckRollup\s*\{\s*state\b/,
    );
    expect(callOpts.env['GH_TOKEN']).toBe('ws-token');
    expect(callOpts.env).not.toHaveProperty('GH_REPO');
    expect(results.size).toBe(GITHUB_PR_VIEW_BATCH_SIZE);
    expect(results.get(urls[0]!)).toMatchObject({
      kind: 'ok',
      view: { headSha: 'sha-1', state: 'open', checks: 'passing' },
    });
  });

  it('splits >20 PRs into bounded chunks and delegates single-PR tails/groups to gh pr view', async () => {
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[0] === 'api' && args[1] === 'graphql') {
        (cb as ExecCallback)(
          null,
          graphqlOk(buildRepoObj(getFieldArg(args, 'query')!)),
          '',
        );
      } else {
        (cb as ExecCallback)(
          null,
          ghPrViewJson(Number(args[2]!.split('/').pop())),
          '',
        );
      }
      return {} as ReturnType<typeof execFile>;
    });

    const urls21 = prUrls(21);
    const res21 = await fetchGitHubPullRequestViewsBatch(
      urls21,
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect((mockExecFile.mock.calls[0]![1] as string[]).slice(0, 2)).toEqual([
      'api',
      'graphql',
    ]);
    expect((mockExecFile.mock.calls[1]![1] as string[]).slice(0, 3)).toEqual([
      'pr',
      'view',
      'https://github.com/o/r/pull/21',
    ]);
    expect(res21.size).toBe(21);

    mockExecFile.mockClear();
    const urls45 = prUrls(45);
    const res45 = await fetchGitHubPullRequestViewsBatch(
      urls45,
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(3);
    expect(
      mockExecFile.mock.calls.map(
        (call) =>
          extractAliasedNumbers(getFieldArg(call[1] as string[], 'query')!)
            .length,
      ),
    ).toEqual([20, 20, 5]);
    expect(res45.size).toBe(45);
  });

  it('groups by canonical (host, owner, repo), folds www.github.com/case, uses GH_HOST for ports, and delegates http:', async () => {
    const urls = [
      'https://www.github.com/Owner/Repo/pull/1/files',
      'https://github.com/owner/repo/pull/1',
      'https://GITHUB.COM/OWNER/REPO/pull/2',
      'https://ghe.example.com:8443/team/app/pull/10',
      'https://ghe.example.com:8443/team/app/pull/11',
      'http://plain.example.com/team/app/pull/5',
      'https://github.com/other/repo/pull/9',
    ];

    const calls: Array<{
      args: string[];
      env: Record<string, string | undefined>;
    }> = [];
    mockExecFile.mockImplementation((_cmd, rawArgs, opts, cb) => {
      const args = rawArgs as string[];
      const env = (opts as { env: Record<string, string | undefined> }).env;
      calls.push({ args, env });
      if (args[0] === 'api' && args[1] === 'graphql') {
        const owner = getFieldArg(args, 'owner')!;
        const repo = getFieldArg(args, 'repo')!;
        const hostIdx = args.indexOf('--hostname');
        const host = hostIdx >= 0 ? args[hostIdx + 1]! : env['GH_HOST']!;
        (cb as ExecCallback)(
          null,
          graphqlOk(
            buildRepoObj(
              getFieldArg(args, 'query')!,
              `https://${host}/${owner}/${repo}/pull/`,
            ),
          ),
          '',
        );
      } else {
        const viewUrl = args[2]!;
        const num = Number(viewUrl.split('/').pop());
        (cb as ExecCallback)(null, ghPrViewJson(num, { url: viewUrl }), '');
      }
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestViewsBatch(
      urls,
      tmpDir,
      baseEnv,
    );

    expect(calls).toHaveLength(4);
    expect(calls[2]!.args.slice(0, 3)).toEqual([
      'pr',
      'view',
      'http://plain.example.com/team/app/pull/5',
    ]);
    expect(calls[0]!.args.slice(0, 4)).toEqual([
      'api',
      'graphql',
      '--hostname',
      'github.com',
    ]);
    expect(
      extractAliasedNumbers(getFieldArg(calls[0]!.args, 'query')!),
    ).toEqual([
      ['pr0', 1],
      ['pr1', 2],
    ]);
    expect(calls[1]!.args).not.toContain('--hostname');
    expect(calls[1]!.env['GH_HOST']).toBe('ghe.example.com:8443');
    expect(calls[3]!.args.slice(0, 3)).toEqual([
      'pr',
      'view',
      'https://github.com/other/repo/pull/9',
    ]);
    expect(results.get(urls[0]!)).toEqual(results.get(urls[1]!));
    for (const url of urls) expect(results.get(url)?.kind).toBe('ok');
  });

  it('matches parseGhPrView 100% across CheckRun, StatusContext, CANCELLED/STALE/SKIPPED, reruns, and caps', async () => {
    const graphqlContexts = [
      checkRun('route', 'Qwen Autofix', 'CANCELLED', {
        startedAt: '2026-12-12T08:00:00Z',
        completedAt: '2026-12-12T08:01:00Z',
      }),
      checkRun('old', 'CI', 'STALE'),
      checkRun('lint', 'CI', 'FAILURE', {
        startedAt: '2026-12-12T08:00:00Z',
        completedAt: '2026-12-12T08:02:00Z',
        detailsUrl: 'https://github.com/o/r/actions/runs/1/job/10',
      }),
      checkRun('lint', 'CI', 'SKIPPED', {
        startedAt: '2026-12-12T08:10:00Z',
        completedAt: '2026-12-12T08:10:01Z',
        detailsUrl: 'https://github.com/o/r/actions/runs/2/job/11',
      }),
      checkRun('unit', 'CI', 'FAILURE', {
        startedAt: '2026-12-12T08:00:00Z',
        completedAt: '2026-12-12T08:03:00Z',
      }),
      checkRun('unit', 'CI', 'SUCCESS', {
        startedAt: '2026-12-12T08:05:00Z',
        completedAt: '2026-12-12T08:08:00Z',
      }),
      checkRun('deploy-preview', null, null, {
        startedAt: '2026-12-12T08:09:00Z',
        detailsUrl: 'https://vercel.com/builds/1',
      }),
      {
        __typename: 'StatusContext',
        context: 'ci/legacy',
        state: 'FAILURE',
        createdAt: '2026-12-12T07:00:00Z',
      },
      {
        __typename: 'StatusContext',
        context: 'ci/legacy',
        state: 'SUCCESS',
        createdAt: '2026-12-12T08:00:00Z',
      },
      {
        __typename: 'StatusContext',
        context: 'ci/wait',
        state: 'PENDING',
        createdAt: '2026-12-12T08:05:00Z',
      },
      null,
      { __typename: 'Mystery', name: 'x' },
      { __typename: 'StatusContext', context: 'bad', state: false },
      { __typename: 'CheckRun', name: 'bad', conclusion: 42 },
      ...Array.from({ length: 21 }, (_, i) =>
        checkRun(`fail-${i}`, 'Matrix', 'TIMED_OUT', {
          startedAt: '2026-12-12T08:00:00Z',
        }),
      ),
    ];

    const ghJsonRollup = graphqlContexts.map((node) => {
      if (node && 'checkSuite' in node) {
        const { checkSuite, ...run } = node;
        return { ...run, workflowName: checkSuite?.workflowRun.workflow.name };
      }
      if (node && 'createdAt' in node) {
        const { createdAt, ...status } = node;
        return { ...status, startedAt: createdAt };
      }
      return node;
    });
    const expectedPr1 = parseGhPrView(
      JSON.stringify({
        url: 'https://github.com/o/r/pull/1',
        title: 'Parity PR 1',
        headRefOid: 'a'.repeat(40),
        state: 'OPEN',
        isDraft: true,
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        reviewDecision: 'CHANGES_REQUESTED',
        statusCheckRollup: ghJsonRollup,
      }),
    );
    const expectedPr2 = parseGhPrView(
      JSON.stringify({
        url: 'https://github.com/o/r/pull/2',
        title: 'Only Cancelled',
        headRefOid: 'b'.repeat(40),
        state: 'OPEN',
        isDraft: false,
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'BLOCKED',
        reviewDecision: null,
        statusCheckRollup: [
          {
            __typename: 'CheckRun',
            name: 'cancelled-job',
            workflowName: 'CI',
            conclusion: 'CANCELLED',
          },
        ],
      }),
    );

    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      (cb as ExecCallback)(
        null,
        graphqlOk({
          pr0: graphqlPrNode(1, {
            title: 'Parity PR 1',
            headRefOid: 'a'.repeat(40),
            isDraft: true,
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
            reviewDecision: 'CHANGES_REQUESTED',
            contexts: graphqlContexts,
          }),
          pr1: graphqlPrNode(2, {
            title: 'Only Cancelled',
            headRefOid: 'b'.repeat(40),
            isDraft: false,
            mergeable: 'UNKNOWN',
            mergeStateStatus: 'BLOCKED',
            reviewDecision: null,
            contexts: [checkRun('cancelled-job', 'CI', 'CANCELLED')],
          }),
        }),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestViewsBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
      tmpDir,
      baseEnv,
    );
    expect(results.get('https://github.com/o/r/pull/1')).toEqual({
      kind: 'ok',
      view: expectedPr1,
    });
    expect(results.get('https://github.com/o/r/pull/2')).toEqual({
      kind: 'ok',
      view: expectedPr2,
    });
    expect(expectedPr2.checks).toBe('none');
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
            [checkRun('e2e-shard-3', 'CI', 'FAILURE')],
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
    expect(results.get('https://github.com/o/r/pull/1')).toMatchObject({
      kind: 'ok',
      view: { checks: 'failing', failingChecks: ['CI / e2e-shard-3'] },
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

  it('isolates per-PR NOT_FOUND (exit 1 + partial stdout), falls back only subfield errors, and skips retries on repo NOT_FOUND', async () => {
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[0] === 'pr' && args[1] === 'view') {
        (cb as ExecCallback)(
          null,
          ghPrViewJson(4, { title: 'Subfield Fallback' }),
          '',
        );
        return {} as ReturnType<typeof execFile>;
      }
      const exitErr = Object.assign(new Error('exit 1'), { code: 1 });
      (cb as ExecCallback)(
        exitErr,
        JSON.stringify({
          data: {
            repository: {
              pr0: graphqlPrNode(1),
              pr1: null,
              pr2: graphqlPrNode(3),
              pr3: graphqlPrNode(4),
            },
          },
          errors: [
            {
              type: 'NOT_FOUND',
              path: ['repository', 'pr1'],
              message:
                'Could not resolve to a PullRequest with the number of 999999.',
            },
            {
              type: 'INTERNAL',
              path: ['repository', 'pr3', 'mergeStateStatus'],
              message: 'temporary field error',
            },
          ],
        }),
        'gh: Could not resolve to a PullRequest with the number of 999999.\n',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestViewsBatch(
      [
        'https://github.com/o/r/pull/1',
        'https://github.com/o/r/pull/999999',
        'https://github.com/o/r/pull/3',
        'https://github.com/o/r/pull/4',
      ],
      tmpDir,
      baseEnv,
    );

    // 1 batch call + 1 single-PR fallback only for subfield-errored PR #4 (NOT for #999999).
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(results.get('https://github.com/o/r/pull/1')?.kind).toBe('ok');
    expect(results.get('https://github.com/o/r/pull/3')?.kind).toBe('ok');
    expect(results.get('https://github.com/o/r/pull/4')).toMatchObject({
      kind: 'ok',
      view: { title: 'Subfield Fallback' },
    });
    expect(results.get('https://github.com/o/r/pull/999999')).toEqual({
      kind: 'failed',
      reason: 'gh_failed',
      message: 'Could not resolve to a PullRequest with the number of 999999.',
    });

    // Repository-level NOT_FOUND fails the whole chunk without per-PR retries.
    mockExecFile.mockReset();
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      (cb as ExecCallback)(
        Object.assign(new Error('exit 1'), { code: 1 }),
        JSON.stringify({
          data: { repository: null },
          errors: [
            {
              type: 'NOT_FOUND',
              path: ['repository'],
              message:
                "Could not resolve to a Repository with the name 'o/gone'.",
            },
          ],
        }),
        'gh: Could not resolve to a Repository',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const repoMissing = await fetchGitHubPullRequestViewsBatch(
      ['https://github.com/o/gone/pull/1', 'https://github.com/o/gone/pull/2'],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(repoMissing.get('https://github.com/o/gone/pull/1')).toEqual({
      kind: 'failed',
      reason: 'gh_failed',
      message: "Could not resolve to a Repository with the name 'o/gone'.",
    });
    expect(repoMissing.get('https://github.com/o/gone/pull/2')).toEqual(
      repoMissing.get('https://github.com/o/gone/pull/1'),
    );
  });

  it('short-circuits same-host chunks and sibling repos on rate limit without falling back, keeping other hosts alive', async () => {
    const githubUrls = [
      ...prUrls(25, 'https://github.com/o/repo-a/pull/'),
      ...prUrls(2, 'https://github.com/o/repo-b/pull/'),
    ];
    const gheUrls = prUrls(2, 'https://ghe.example.com/team/app/pull/');

    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[args.indexOf('--hostname') + 1] === 'github.com') {
        (cb as ExecCallback)(
          Object.assign(new Error('exit 1'), { code: 1 }),
          JSON.stringify({
            errors: [
              {
                type: 'RATE_LIMITED',
                message: 'API rate limit exceeded for user ID 42',
              },
            ],
          }),
          'gh: API rate limit exceeded for user ID 42',
        );
        return {} as ReturnType<typeof execFile>;
      }
      (cb as ExecCallback)(
        null,
        graphqlOk(
          buildRepoObj(
            getFieldArg(args, 'query')!,
            'https://ghe.example.com/team/app/pull/',
          ),
        ),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const results = await fetchGitHubPullRequestViewsBatch(
      [...githubUrls, ...gheUrls],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    for (const url of githubUrls) {
      const res = results.get(url);
      expect(res?.kind).toBe('failed');
      if (res?.kind === 'failed') {
        expect(isGitHubRateLimitMessage(res.message)).toBe(true);
      }
    }
    for (const url of gheUrls) expect(results.get(url)?.kind).toBe('ok');
  });

  it('falls back to single-PR view on schema drift, short-circuits repeated timeouts, and honors ENOENT/AbortSignal', async () => {
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      const args = rawArgs as string[];
      if (args[0] === 'api' && args[1] === 'graphql') {
        (cb as ExecCallback)(
          Object.assign(new Error('exit 1'), { code: 1 }),
          JSON.stringify({
            errors: [
              {
                message:
                  "Field 'mergeStateStatus' doesn't exist on type 'PullRequest'",
              },
            ],
          }),
          '',
        );
      } else {
        const num = Number(args[2]!.split('/').pop());
        (cb as ExecCallback)(null, ghPrViewJson(num), '');
      }
      return {} as ReturnType<typeof execFile>;
    });

    const recovered = await fetchGitHubPullRequestViewsBatch(
      ['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(3);
    expect(recovered.get('https://github.com/o/r/pull/1')?.kind).toBe('ok');
    expect(recovered.get('https://github.com/o/r/pull/2')?.kind).toBe('ok');

    // Batch timeout followed by 1st single-PR timeout -> short-circuits remaining PRs.
    mockExecFile.mockReset();
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      (cb as ExecCallback)(
        Object.assign(new Error('killed'), {
          killed: true,
          code: null,
          signal: 'SIGTERM',
        }),
        '',
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    const timedOut = await fetchGitHubPullRequestViewsBatch(
      prUrls(3),
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    for (let n = 1; n <= 3; n += 1) {
      expect(timedOut.get(`https://github.com/o/r/pull/${n}`)).toMatchObject({
        kind: 'failed',
        reason: 'timed_out',
      });
    }

    // ENOENT short-circuits all groups.
    mockExecFile.mockReset();
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      (cb as ExecCallback)(
        Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
        '',
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });
    const unavailable = await fetchGitHubPullRequestViewsBatch(
      [
        ...prUrls(2, 'https://github.com/o/a/pull/'),
        ...prUrls(2, 'https://ghe.example.com/o/b/pull/'),
      ],
      tmpDir,
      baseEnv,
    );
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    for (const res of unavailable.values()) {
      expect(res).toEqual({ kind: 'cli_unavailable' });
    }

    // Mid-batch AbortSignal prevents subsequent chunks from spawning.
    mockExecFile.mockReset();
    const controller = new AbortController();
    mockExecFile.mockImplementation((_cmd, rawArgs, _opts, cb) => {
      controller.abort();
      (cb as ExecCallback)(
        null,
        graphqlOk(buildRepoObj(getFieldArg(rawArgs as string[], 'query')!)),
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });
    await fetchGitHubPullRequestViewsBatch(prUrls(25), tmpDir, baseEnv, {
      signal: controller.signal,
    });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });
});
