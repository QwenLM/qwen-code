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
  GITHUB_PR_VIEWED_FILE_PATH_MAX,
  GITHUB_PR_VIEWED_FILES_MAX_PAGES,
  fetchGitHubPullRequestViewedFiles,
  fetchWorkspaceGitHubPullRequestViewedFiles,
  markGitHubPullRequestFileAsViewed,
  mergeGitHubPullRequestViewedFiles,
  parseGitHubFileViewedState,
  parseGitHubPullRequestViewedFilesPage,
  setGitHubPullRequestFileViewedState,
  unmarkGitHubPullRequestFileAsViewed,
  validateGitHubPullRequestViewedFilePath,
} from './github-pr-viewed-files.js';
import type { GitHubPullRequestFiles } from './github-prs.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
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

function lastExecCall() {
  const last = vi.mocked(execFile).mock.calls.at(-1)!;
  return {
    binary: last[0] as string,
    args: last[1] as string[],
    options: last[2] as {
      cwd?: string;
      env?: Record<string, string | undefined>;
    },
  };
}

function viewedPageJson(
  overrides: {
    id?: unknown;
    number?: unknown;
    url?: unknown;
    headRefOid?: unknown;
    hasNextPage?: boolean;
    endCursor?: unknown;
    nodes?: unknown[];
  } = {},
): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: overrides.id ?? 'PR_kwDO123',
          number: overrides.number ?? 42,
          url: overrides.url ?? PR_URL,
          headRefOid: overrides.headRefOid ?? HEAD_SHA,
          files: {
            pageInfo: {
              hasNextPage: overrides.hasNextPage ?? false,
              endCursor: overrides.endCursor ?? null,
            },
            nodes: overrides.nodes ?? [
              {
                path: 'src/a.ts',
                additions: 10,
                deletions: 2,
                viewerViewedState: 'VIEWED',
              },
              {
                path: 'src/b.ts',
                additions: 5,
                deletions: 1,
                viewerViewedState: 'DISMISSED',
              },
              {
                path: 'src/c.ts',
                additions: 3,
                deletions: 0,
                viewerViewedState: 'UNVIEWED',
              },
            ],
          },
        },
      },
    },
  });
}

describe('github-pr-viewed-files', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-viewed-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('strictly parses GitHub FileViewedState without fabricating UNVIEWED or DISMISSED', () => {
    expect(parseGitHubFileViewedState('VIEWED')).toBe('VIEWED');
    expect(parseGitHubFileViewedState('UNVIEWED')).toBe('UNVIEWED');
    expect(parseGitHubFileViewedState('DISMISSED')).toBe('DISMISSED');
    for (const unknownVal of [
      null,
      undefined,
      '',
      'viewed',
      'STALE',
      123,
      {},
    ]) {
      expect(parseGitHubFileViewedState(unknownVal)).toBeUndefined();
    }
  });

  it('validates viewed file paths without trimming legitimate spaces', () => {
    expect(validateGitHubPullRequestViewedFilePath('src/my file.ts')).toEqual({
      kind: 'ok',
      path: 'src/my file.ts',
    });
    expect(validateGitHubPullRequestViewedFilePath('@types/foo.d.ts')).toEqual({
      kind: 'ok',
      path: '@types/foo.d.ts',
    });
    expect(validateGitHubPullRequestViewedFilePath('')).toMatchObject({
      kind: 'error',
    });
    expect(validateGitHubPullRequestViewedFilePath('   ')).toMatchObject({
      kind: 'error',
    });
    expect(validateGitHubPullRequestViewedFilePath('src/a.ts\n')).toMatchObject(
      { kind: 'error' },
    );
    expect(
      validateGitHubPullRequestViewedFilePath('src/a.ts\u0000'),
    ).toMatchObject({ kind: 'error' });
    expect(
      validateGitHubPullRequestViewedFilePath(
        'a'.repeat(GITHUB_PR_VIEWED_FILE_PATH_MAX + 1),
      ),
    ).toMatchObject({ kind: 'error' });
  });

  it('parses a viewed-files page and keeps unrecognized states undefined', () => {
    const parsed = parseGitHubPullRequestViewedFilesPage(
      viewedPageJson({
        nodes: [
          { path: 'src/a.ts', viewerViewedState: 'VIEWED' },
          { path: 'src/b.ts', viewerViewedState: 'DISMISSED' },
          { path: 'src/unknown.ts', viewerViewedState: null },
          { path: 'src/future.ts', viewerViewedState: 'FUTURE_ENUM' },
        ],
      }),
      42,
    );
    expect(parsed.kind).toBe('ok');
    if (parsed.kind !== 'ok') return;
    expect(parsed.page.prNodeId).toBe('PR_kwDO123');
    expect(parsed.page.headSha).toBe(HEAD_SHA);
    expect(parsed.page.files).toEqual([
      { path: 'src/a.ts', viewedState: 'VIEWED' },
      { path: 'src/b.ts', viewedState: 'DISMISSED' },
      { path: 'src/unknown.ts' },
      { path: 'src/future.ts' },
    ]);
  });

  it('dispatches explicit --hostname and GH_HOST for cross-host PRs', async () => {
    mockExecOnce({
      stdout: viewedPageJson({
        url: 'https://ghe.corp.example/org/repo/pull/42',
      }),
    });
    const res1 = await fetchGitHubPullRequestViewedFiles(
      'https://ghe.corp.example/org/repo/pull/42',
      tmpDir,
    );
    expect(res1.kind).toBe('ok');
    const call1 = lastExecCall();
    expect(call1.args).toContain('--hostname');
    expect(call1.args).toContain('ghe.corp.example');

    mockExecOnce({
      stdout: viewedPageJson({
        url: 'https://ghe.corp.example:8443/org/repo/pull/42',
      }),
    });
    const res2 = await fetchGitHubPullRequestViewedFiles(
      'https://ghe.corp.example:8443/org/repo/pull/42',
      tmpDir,
    );
    expect(res2.kind).toBe('ok');
    const call2 = lastExecCall();
    expect(call2.args).not.toContain('--hostname');
    expect(call2.options.env?.['GH_HOST']).toBe('ghe.corp.example:8443');
  });

  it('paginates boundedly up to GITHUB_PR_VIEWED_FILES_MAX_PAGES and marks truncation', async () => {
    for (let p = 1; p <= GITHUB_PR_VIEWED_FILES_MAX_PAGES; p += 1) {
      mockExecOnce({
        stdout: viewedPageJson({
          hasNextPage: true,
          endCursor: `cursor-${p}`,
          nodes: [
            {
              path: `src/page-${p}.ts`,
              additions: p,
              deletions: 0,
              viewerViewedState: p === 1 ? 'VIEWED' : 'UNVIEWED',
            },
          ],
        }),
      });
    }

    const res = await fetchGitHubPullRequestViewedFiles(PR_URL, tmpDir);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(
      GITHUB_PR_VIEWED_FILES_MAX_PAGES,
    );
    expect(res.snapshot.truncated).toBe(true);
    expect(res.snapshot.files.map((f) => f.path)).toEqual([
      'src/page-1.ts',
      'src/page-2.ts',
      'src/page-3.ts',
    ]);
  });

  it('fails cleanly when headRefOid changes mid-pagination instead of stitching commits', async () => {
    mockExecOnce({
      stdout: viewedPageJson({
        headRefOid: HEAD_SHA,
        hasNextPage: true,
        endCursor: 'cursor-1',
        nodes: [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }],
      }),
    });
    mockExecOnce({
      stdout: viewedPageJson({
        headRefOid: OTHER_SHA,
        hasNextPage: false,
        nodes: [{ path: 'src/b.ts', viewerViewedState: 'DISMISSED' }],
      }),
    });

    const res = await fetchGitHubPullRequestViewedFiles(PR_URL, tmpDir);
    expect(res).toMatchObject({
      kind: 'error',
      reason: 'head_mismatch',
    });
  });

  it('fails cleanly when page 2 fails instead of returning half-fetched viewed states', async () => {
    mockExecOnce({
      stdout: viewedPageJson({
        hasNextPage: true,
        endCursor: 'cursor-1',
        nodes: [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }],
      }),
    });
    mockExecOnce({
      error: Object.assign(new Error('rate limit'), { code: 1 }),
      stderr: 'API rate limit exceeded',
    });

    const res = await fetchGitHubPullRequestViewedFiles(PR_URL, tmpDir);
    expect(res).toMatchObject({
      kind: 'error',
      reason: 'rate_limited',
    });
  });

  it('merges viewed states strictly, rejecting headSha mismatch and preserving unknown files', () => {
    const baseFiles: GitHubPullRequestFiles = {
      files: [
        { path: 'src/a.ts', additions: 10, deletions: 2 },
        { path: 'src/b.ts', additions: 5, deletions: 1 },
      ],
      hiddenCount: 0,
      additions: 15,
      deletions: 3,
      headSha: HEAD_SHA,
    };

    const mismatch = mergeGitHubPullRequestViewedFiles(baseFiles, {
      prNodeId: 'PR_kwDO123',
      url: PR_URL,
      headSha: OTHER_SHA,
      files: [
        { path: 'src/a.ts', viewedState: 'DISMISSED' },
        { path: 'src/b.ts', viewedState: 'VIEWED' },
      ],
      truncated: false,
    });
    expect(mismatch.viewedStateStatus).toBe('unavailable');
    expect(mismatch.files[0]?.viewedState).toBeUndefined();
    expect(mismatch.files[1]?.viewedState).toBeUndefined();

    const partial = mergeGitHubPullRequestViewedFiles(baseFiles, {
      prNodeId: 'PR_kwDO123',
      url: PR_URL,
      headSha: HEAD_SHA,
      files: [
        { path: 'src/a.ts', viewedState: 'VIEWED' },
        { path: 'src/b.ts' },
      ],
      truncated: false,
    });
    expect(partial.viewedStateStatus).toBe('partial');
    expect(partial.prNodeId).toBe('PR_kwDO123');
    expect(partial.files).toEqual([
      { path: 'src/a.ts', additions: 10, deletions: 2, viewedState: 'VIEWED' },
      { path: 'src/b.ts', additions: 5, deletions: 1 },
    ]);

    const expanded = mergeGitHubPullRequestViewedFiles(
      { ...baseFiles, hiddenCount: 1 },
      {
        prNodeId: 'PR_kwDO123',
        url: PR_URL,
        headSha: HEAD_SHA,
        files: [
          {
            path: 'src/a.ts',
            additions: 10,
            deletions: 2,
            viewedState: 'VIEWED',
          },
          {
            path: 'src/b.ts',
            additions: 5,
            deletions: 1,
            viewedState: 'DISMISSED',
          },
          {
            path: 'src/c.ts',
            additions: 7,
            deletions: 0,
            viewedState: 'UNVIEWED',
          },
        ],
        truncated: false,
      },
    );
    expect(expanded.viewedStateStatus).toBe('available');
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.files).toHaveLength(3);
    expect(expanded.files[2]).toEqual({
      path: 'src/c.ts',
      additions: 7,
      deletions: 0,
      viewedState: 'UNVIEWED',
    });

    const empty = mergeGitHubPullRequestViewedFiles(
      {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: HEAD_SHA,
      },
      {
        prNodeId: 'PR_kwDO123',
        url: PR_URL,
        headSha: HEAD_SHA,
        files: [],
        truncated: false,
      },
    );
    expect(empty.viewedStateStatus).toBe('available');
    expect(empty.files).toEqual([]);
  });

  it('enforces isResolvedHostAllowed before GraphQL in workspace wrapper', async () => {
    const res = await fetchWorkspaceGitHubPullRequestViewedFiles(tmpDir, 42, {
      repo: 'ghe.corp.example/org/repo',
      isResolvedHostAllowed: () => false,
    });
    expect(res).toMatchObject({
      kind: 'error',
      reason: 'invalid_input',
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('marks and unmarks files using raw -f fields and explicit host', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        data: { markFileAsViewed: { pullRequest: { id: 'PR_kwDO123' } } },
      }),
    });
    const marked = await markGitHubPullRequestFileAsViewed(
      'https://ghe.corp.example/org/repo/pull/42',
      tmpDir,
      { path: '@types/true.d.ts', prNodeId: 'PR_kwDO123' },
    );
    expect(marked).toEqual({
      kind: 'ok',
      path: '@types/true.d.ts',
      viewed: true,
      viewedState: 'VIEWED',
      prNodeId: 'PR_kwDO123',
    });
    const markCall = lastExecCall();
    expect(markCall.args).toContain('--hostname');
    expect(markCall.args).toContain('ghe.corp.example');
    expect(markCall.args).toContain('-f');
    expect(markCall.args).toContain('path=@types/true.d.ts');
    expect(markCall.args).not.toContain('-F');

    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: { pullRequest: { id: 'PR_kwDO999', number: 42 } },
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: { unmarkFileAsViewed: { pullRequest: { id: 'PR_kwDO999' } } },
      }),
    });
    const unmarked = await unmarkGitHubPullRequestFileAsViewed(PR_URL, tmpDir, {
      path: 'src/a.ts',
    });
    expect(unmarked).toEqual({
      kind: 'ok',
      path: 'src/a.ts',
      viewed: false,
      viewedState: 'UNVIEWED',
      prNodeId: 'PR_kwDO999',
    });
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(3);
  });

  it('classifies forbidden, unprocessable, network, and silent-missing-data mutation failures distinctly', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          {
            type: 'FORBIDDEN',
            message: 'Resource not accessible by integration',
          },
        ],
      }),
    });
    expect(
      await setGitHubPullRequestFileViewedState(PR_URL, tmpDir, {
        path: 'src/a.ts',
        viewed: true,
        prNodeId: 'PR_kwDO123',
      }),
    ).toMatchObject({ kind: 'error', reason: 'forbidden' });

    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          {
            type: 'UNPROCESSABLE',
            message: 'Path does not exist in pull request',
          },
        ],
      }),
    });
    expect(
      await setGitHubPullRequestFileViewedState(PR_URL, tmpDir, {
        path: 'src/missing.ts',
        viewed: true,
        prNodeId: 'PR_kwDO123',
      }),
    ).toMatchObject({ kind: 'error', reason: 'unprocessable' });

    mockExecOnce({
      stdout: JSON.stringify({
        data: { markFileAsViewed: { pullRequest: null } },
      }),
    });
    expect(
      await setGitHubPullRequestFileViewedState(PR_URL, tmpDir, {
        path: 'src/a.ts',
        viewed: true,
        prNodeId: 'PR_kwDO123',
      }),
    ).toMatchObject({ kind: 'error', reason: 'failed' });

    mockExecOnce({
      error: Object.assign(new Error('network error'), { code: 1 }),
      stderr: 'Post "https://api.github.com/graphql": dial tcp: i/o timeout',
    });
    expect(
      await setGitHubPullRequestFileViewedState(PR_URL, tmpDir, {
        path: 'src/a.ts',
        viewed: false,
        prNodeId: 'PR_kwDO123',
      }),
    ).toMatchObject({ kind: 'error', reason: 'failed' });
  });

  it('ignores a GraphQL response URL whose host or PR number diverges from the requested target', async () => {
    mockExecOnce({
      stdout: viewedPageJson({
        url: 'https://github.com/org/repo/pull/42',
      }),
    });
    const res = await fetchGitHubPullRequestViewedFiles(
      'https://ghe.corp.example/org/repo/pull/42',
      tmpDir,
    );
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') return;
    expect(res.snapshot.url).toBe('https://ghe.corp.example/org/repo/pull/42');
  });

  it('classifies the real non-zero-exit GraphQL UNPROCESSABLE path error and permission-denied messages', async () => {
    mockExecOnce({
      error: Object.assign(new Error('Command failed: gh api graphql'), {
        code: 1,
      }),
      stdout: JSON.stringify({
        data: { markFileAsViewed: null },
        errors: [
          {
            type: 'UNPROCESSABLE',
            path: ['markFileAsViewed'],
            message: 'Filepath must be part of pull request',
          },
        ],
      }),
      stderr: 'gh: Filepath must be part of pull request',
    });
    expect(
      await setGitHubPullRequestFileViewedState(PR_URL, tmpDir, {
        path: '__missing__.txt',
        viewed: true,
        prNodeId: 'PR_kwDO123',
      }),
    ).toMatchObject({ kind: 'error', reason: 'unprocessable' });

    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          {
            message: 'You do not have permission to mark a file as viewed',
          },
        ],
      }),
    });
    expect(
      await setGitHubPullRequestFileViewedState(PR_URL, tmpDir, {
        path: 'src/a.ts',
        viewed: true,
        prNodeId: 'PR_kwDO123',
      }),
    ).toMatchObject({ kind: 'error', reason: 'forbidden' });
  });

  it('aborts pagination before spawning gh when AbortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await fetchGitHubPullRequestViewedFiles(PR_URL, tmpDir, {
      signal: controller.signal,
    });
    expect(res).toMatchObject({ kind: 'error', reason: 'failed' });
    expect(execFile).not.toHaveBeenCalled();
  });
});
