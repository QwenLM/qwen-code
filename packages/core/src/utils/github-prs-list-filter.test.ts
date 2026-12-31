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
import { fetchGitHubPullRequests, parseGhPrList } from './github-prs.js';

const mockExecFile = vi.mocked(execFile);

type ExecCallback = (err: Error | null, stdout: string, stderr: string) => void;

function mockStdout(stdout: string) {
  mockExecFile.mockImplementation(
    (_cmd: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
      (cb as ExecCallback)(null, stdout, '');
      return {} as ReturnType<typeof execFile>;
    },
  );
}

function ghPrEntry(overrides: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: 'Fix auth retry',
    url: 'https://github.com/o/r/pull/42',
    author: { login: 'octocat' },
    headRefName: 'fix/auth',
    baseRefName: 'main',
    isDraft: false,
    reviewDecision: 'APPROVED',
    statusCheckRollup: [{ __typename: 'CheckRun', conclusion: 'SUCCESS' }],
    updatedAt: '2026-12-15T00:00:00Z',
    state: 'OPEN',
    ...overrides,
  };
}

describe('fetchGitHubPullRequests list filters and validation', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-prs-filter-'));
    fs.mkdirSync(path.join(tmpDir, '.git'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('maps MERGED and CLOSED states even when isDraft is true', () => {
    const parsed = parseGhPrList(
      JSON.stringify([
        ghPrEntry({ number: 1, state: 'MERGED', isDraft: true }),
        ghPrEntry({ number: 2, state: 'CLOSED', isDraft: true }),
        ghPrEntry({ number: 3, state: 'OPEN', isDraft: true }),
        ghPrEntry({ number: 4, state: 'OPEN', isDraft: false }),
      ]),
    );
    expect(parsed.map((p) => [p.number, p.state])).toEqual([
      [1, 'merged'],
      [2, 'closed'],
      [3, 'draft'],
      [4, 'open'],
    ]);
  });

  it('passes validated state, author, search, and limit flags to gh', async () => {
    mockStdout(JSON.stringify([ghPrEntry({ number: 99, state: 'MERGED' })]));
    const result = await fetchGitHubPullRequests(tmpDir, undefined, {
      state: 'merged',
      author: '@me',
      search: '  fix auth  ',
      limit: 60,
    });
    expect(result).toMatchObject({
      kind: 'ok',
      pullRequests: [expect.objectContaining({ number: 99, state: 'merged' })],
    });
    const args = mockExecFile.mock.calls[0]?.[1] as string[];
    expect(args).toEqual(
      expect.arrayContaining([
        'pr',
        'list',
        '--state',
        'merged',
        '--limit',
        '60',
        '--author',
        '@me',
        '--search=fix auth',
      ]),
    );
  });

  it('allows slim backfill callers to request limits above MAX_PR_LIST_LIMIT', async () => {
    mockStdout('[]');
    const result = await fetchGitHubPullRequests(tmpDir, undefined, {
      state: 'all',
      limit: 500,
      slim: true,
    });
    expect(result).toEqual({ kind: 'ok', pullRequests: [] });
    const args = mockExecFile.mock.calls[0]?.[1] as string[];
    expect(args).toEqual(expect.arrayContaining(['--limit', '500']));
  });

  it.each([
    ['invalid state', { state: 'draft' as never }],
    ['flag-shaped author', { author: '--evil' }],
    ['empty author', { author: '' }],
    ['overlong author', { author: 'a'.repeat(40) }],
    ['author with space', { author: 'octo cat' }],
    ['leading dash search', { search: '-flag' }],
    ['whitespace-padded dash search', { search: '  --state=all' }],
    ['empty search', { search: '   ' }],
    ['NUL byte search', { search: 'foo\u0000bar' }],
    ['newline search', { search: 'foo\nbar' }],
    ['overlong search', { search: 'a'.repeat(257) }],
    ['zero limit', { limit: 0 }],
    ['negative limit', { limit: -5 }],
    ['fractional limit', { limit: 12.5 }],
    ['limit over cap', { limit: 101 }],
  ])(
    'rejects %s with invalid_query without spawning gh',
    async (_label, options) => {
      const result = await fetchGitHubPullRequests(tmpDir, undefined, options);
      expect(result).toMatchObject({
        kind: 'failed',
        reason: 'invalid_query',
      });
      expect(mockExecFile).not.toHaveBeenCalled();
    },
  );
});
