/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockExecFile } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: mockExecFile,
}));

import {
  fetchCurrentBranchPullRequest,
  fetchPullRequestsForHead,
  matchesPrHeadSpec,
  parsePrHeadSpec,
} from './github-prs.js';

type ExecFileCallback = (
  err: Error | null,
  stdout: string,
  stderr: string,
) => void;

function mockExec(
  handler: (cb: ExecFileCallback, args: string[], cmd: string) => void,
) {
  mockExecFile.mockImplementation(
    (cmd: string, args: string[], _opts: unknown, cb: ExecFileCallback) => {
      handler(cb, args, cmd);
      return {};
    },
  );
}

describe('parsePrHeadSpec and matchesPrHeadSpec', () => {
  it('splits owner:branch and bare branch forms', () => {
    expect(parsePrHeadSpec('wenshao:feat/x')).toEqual({
      owner: 'wenshao',
      branch: 'feat/x',
    });
    expect(parsePrHeadSpec('feat/x')).toEqual({ branch: 'feat/x' });
    expect(parsePrHeadSpec(':feat/x')).toEqual({ branch: 'feat/x' });
  });

  it('requires case-insensitive owner match when owner: prefix is specified', () => {
    const pr = {
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open' as const,
      headRefName: 'feat/x',
      headOwner: 'Wenshao',
    };
    expect(matchesPrHeadSpec(pr, 'wenshao:feat/x')).toBe(true);
    expect(matchesPrHeadSpec(pr, 'other:feat/x')).toBe(false);
    expect(matchesPrHeadSpec(pr, 'feat/x')).toBe(true);
    expect(
      matchesPrHeadSpec({ ...pr, headOwner: undefined }, 'wenshao:feat/x'),
    ).toBe(false);
  });

  it('rejects a PR whose head branch differs from the requested branch', () => {
    const pr = {
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open' as const,
      headRefName: 'feat/x',
      headOwner: 'wenshao',
    };
    expect(matchesPrHeadSpec(pr, 'feat/x')).toBe(true);
    expect(matchesPrHeadSpec(pr, 'wenshao:feat/x')).toBe(true);
    expect(matchesPrHeadSpec({ ...pr, headRefName: 'other' }, 'feat/x')).toBe(
      false,
    );
    expect(
      matchesPrHeadSpec({ ...pr, headRefName: 'other' }, 'wenshao:feat/x'),
    ).toBe(false);
    expect(matchesPrHeadSpec({ ...pr, headRefName: undefined }, 'feat/x')).toBe(
      false,
    );
  });
});

describe('fetchPullRequestsForHead and fork-branch fallback', () => {
  let tmpDir: string;
  let repoDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-prs-head-'));
    repoDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    mockExecFile.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('strips owner prefix when calling gh pr list --head and parses headRepositoryOwner', async () => {
    mockExec((cb, args) => {
      expect(args).toEqual([
        'pr',
        'list',
        '--head',
        'feat/x',
        '--state',
        'all',
        '--limit',
        '20',
        '--json',
        'number,url,state,headRefName,headRepositoryOwner',
      ]);
      cb(
        null,
        JSON.stringify([
          {
            number: 77,
            url: 'https://github.com/o/r/pull/77',
            state: 'OPEN',
            headRefName: 'feat/x',
            headRepositoryOwner: { login: 'wenshao' },
          },
        ]),
        '',
      );
    });

    expect(await fetchPullRequestsForHead(repoDir, 'wenshao:feat/x')).toEqual({
      status: 'ok',
      prs: [
        {
          number: 77,
          url: 'https://github.com/o/r/pull/77',
          state: 'open',
          headRefName: 'feat/x',
          headOwner: 'wenshao',
        },
      ],
    });
  });

  it('forwards --repo when explicitly supplied', async () => {
    mockExec((cb, args) => {
      expect(args).toContain('--repo');
      expect(args).toContain('o/r');
      cb(null, '[]', '');
    });

    expect(await fetchPullRequestsForHead(repoDir, 'feat/x', 'o/r')).toEqual({
      status: 'ok',
      prs: [],
    });
  });

  it('fails closed on malformed JSON, gh errors, or non-git directories', async () => {
    mockExec((cb) => cb(null, 'not-json', ''));
    expect(await fetchPullRequestsForHead(repoDir, 'feat/x')).toEqual({
      status: 'error',
    });

    mockExec((cb) => cb(new Error('rate limit exceeded'), '', 'rate limit'));
    expect(await fetchPullRequestsForHead(repoDir, 'feat/x')).toEqual({
      status: 'error',
    });

    mockExecFile.mockReset();
    expect(await fetchPullRequestsForHead(tmpDir, 'feat/x')).toEqual({
      status: 'error',
    });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('falls back to gh pr list --head <branch> when gh pr view finds no tracked PR', async () => {
    mockExec((cb, args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        cb(
          new Error('exit 1'),
          '',
          'no pull requests found for branch "fix/fork-branch"',
        );
        return;
      }
      if (args[0] === 'branch' && args[1] === '--show-current') {
        cb(null, 'fix/fork-branch\n', '');
        return;
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        expect(args).toContain('fix/fork-branch');
        cb(
          null,
          JSON.stringify([
            {
              number: 999,
              url: 'https://github.com/QwenLM/qwen-code/pull/999',
              state: 'OPEN',
              headRepositoryOwner: { login: 'someone-else' },
            },
            {
              number: 21192,
              url: 'https://github.com/QwenLM/qwen-code/pull/21192',
              state: 'OPEN',
              headRefName: 'fix/fork-branch',
              headRepositoryOwner: { login: 'wenshao' },
            },
          ]),
          '',
        );
        return;
      }
      cb(new Error(`unexpected ${args.join(' ')}`), '', '');
    });

    expect(await fetchCurrentBranchPullRequest(repoDir)).toEqual({
      status: 'pr',
      number: 21192,
      url: 'https://github.com/QwenLM/qwen-code/pull/21192',
      state: 'open',
      headRefName: 'fix/fork-branch',
    });
  });

  it('returns none when fallback list is empty and error when fallback fails', async () => {
    mockExec((cb, args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        cb(
          new Error('exit 1'),
          '',
          'no pull requests found for branch "fix/empty"',
        );
        return;
      }
      if (args[0] === 'branch' && args[1] === '--show-current') {
        cb(null, 'fix/empty\n', '');
        return;
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        cb(null, '[]', '');
        return;
      }
      cb(new Error(`unexpected ${args.join(' ')}`), '', '');
    });

    expect(await fetchCurrentBranchPullRequest(repoDir)).toEqual({
      status: 'none',
    });

    mockExec((cb, args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        cb(
          new Error('exit 1'),
          '',
          'no pull requests found for branch "fix/empty"',
        );
        return;
      }
      if (args[0] === 'branch' && args[1] === '--show-current') {
        cb(null, 'fix/empty\n', '');
        return;
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        cb(new Error('API timeout'), '', 'API timeout');
        return;
      }
      cb(new Error(`unexpected ${args.join(' ')}`), '', '');
    });

    expect(await fetchCurrentBranchPullRequest(repoDir)).toEqual({
      status: 'error',
    });
  });
});
