/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchGitHubPullRequests, parseGhPrList } from './github-prs.js';

const mockExecFile = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: mockExecFile,
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeGitDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-prs-enrich-'));
  fs.mkdirSync(path.join(dir, '.git'));
  tempDirs.push(dir);
  return dir;
}

describe('github-prs list mergeable & headSha wire enrichment', () => {
  it('parses mergeable and headRefOid into mergeable and headSha while staying backward-compatible', () => {
    const parsed = parseGhPrList(
      JSON.stringify([
        {
          number: 101,
          title: 'Conflicting PR',
          url: 'https://github.com/o/r/pull/101',
          author: { login: 'alice' },
          headRefName: 'feat/conflict',
          baseRefName: 'main',
          headRefOid: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
          mergeable: 'CONFLICTING',
          isDraft: false,
          reviewDecision: 'APPROVED',
          statusCheckRollup: [
            { __typename: 'CheckRun', name: 'ci', conclusion: 'SUCCESS' },
          ],
          updatedAt: '2026-12-19T00:00:00Z',
          state: 'OPEN',
        },
        {
          number: 102,
          title: 'Clean PR',
          url: 'https://github.com/o/r/pull/102',
          author: { login: 'bob' },
          headRefName: 'feat/clean',
          headRefOid: '  b1b2c3d4e5f6b1b2c3d4e5f6b1b2c3d4e5f6b1b2  ',
          mergeable: 'MERGEABLE',
          isDraft: false,
          reviewDecision: 'APPROVED',
          statusCheckRollup: [],
          updatedAt: '2026-12-19T00:01:00Z',
          state: 'OPEN',
        },
        {
          number: 103,
          title: 'Unknown mergeable and legacy missing fields',
          url: 'https://github.com/o/r/pull/103',
          author: { login: 'carol' },
          headRefName: 'feat/unknown',
          mergeable: 'UNKNOWN',
          updatedAt: '2026-12-19T00:02:00Z',
          state: 'OPEN',
        },
        {
          number: 104,
          title: 'Legacy payload without headRefOid or mergeable',
          url: 'https://github.com/o/r/pull/104',
          author: { login: 'dave' },
          headRefName: 'feat/legacy',
          mergeable: 'INVALID_VALUE',
          headRefOid: '   ',
          updatedAt: '2026-12-19T00:03:00Z',
          state: 'OPEN',
        },
      ]),
    );

    const byNumber = new Map(parsed.map((pr) => [pr.number, pr]));
    expect(byNumber.get(101)).toMatchObject({
      headSha: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      mergeable: 'conflicting',
    });
    expect(byNumber.get(102)).toMatchObject({
      headSha: 'b1b2c3d4e5f6b1b2c3d4e5f6b1b2c3d4e5f6b1b2',
      mergeable: 'mergeable',
    });
    expect(byNumber.get(103)?.mergeable).toBe('unknown');
    expect(byNumber.get(103)).not.toHaveProperty('headSha');
    expect(byNumber.get(104)).not.toHaveProperty('mergeable');
    expect(byNumber.get(104)).not.toHaveProperty('headSha');
  });

  it('requests mergeable and headRefOid in non-slim gh pr list calls while keeping slim unchanged', async () => {
    const dir = makeGitDir();
    mockExecFile.mockImplementation(
      (
        _bin: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(
          null,
          JSON.stringify([
            {
              number: 55,
              title: 'Live list PR',
              url: 'https://github.com/o/r/pull/55',
              author: { login: 'alice' },
              headRefName: 'feat/55',
              headRefOid: 'abcdef1234567890abcdef1234567890abcdef12',
              mergeable: 'CONFLICTING',
              state: 'OPEN',
              updatedAt: '2026-12-19T00:00:00Z',
            },
          ]),
          '',
        );
        return { once: vi.fn(), kill: vi.fn() };
      },
    );

    const res = await fetchGitHubPullRequests(dir, {
      PATH: process.env['PATH'],
    });
    expect(res).toEqual({
      kind: 'ok',
      pullRequests: [
        expect.objectContaining({
          number: 55,
          headSha: 'abcdef1234567890abcdef1234567890abcdef12',
          mergeable: 'conflicting',
        }),
      ],
    });
    const args = mockExecFile.mock.calls[0]?.[1] as string[];
    const jsonFields = args[args.indexOf('--json') + 1] ?? '';
    expect(jsonFields.split(',')).toEqual(
      expect.arrayContaining(['mergeable', 'headRefOid']),
    );
  });
});
