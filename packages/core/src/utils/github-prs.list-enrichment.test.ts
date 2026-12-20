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
const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const HEAD_B = 'b1b2c3d4e5f6b1b2c3d4e5f6b1b2c3d4e5f6b1b2';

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
    const wirePr = (number: number, extra: Record<string, unknown> = {}) => ({
      number,
      title: `PR #${number}`,
      url: `https://github.com/o/r/pull/${number}`,
      author: { login: 'alice' },
      headRefName: `feat/${number}`,
      baseRefName: 'main',
      isDraft: false,
      reviewDecision: 'APPROVED',
      statusCheckRollup: [],
      updatedAt: '2026-12-19T00:00:00Z',
      state: 'OPEN',
      ...extra,
    });
    const parsed = parseGhPrList(
      JSON.stringify([
        wirePr(101, {
          headRefOid: HEAD_A,
          mergeable: 'CONFLICTING',
          statusCheckRollup: [
            { __typename: 'CheckRun', name: 'ci', conclusion: 'SUCCESS' },
          ],
        }),
        wirePr(102, {
          headRefOid: `  ${HEAD_B}  `,
          mergeable: 'MERGEABLE',
        }),
        wirePr(103, {
          mergeable: 'UNKNOWN',
          headRefOid: undefined,
          baseRefName: undefined,
          isDraft: undefined,
          reviewDecision: undefined,
          statusCheckRollup: undefined,
        }),
        wirePr(104, {
          title: 'Legacy payload without headRefOid or mergeable',
          mergeable: 'INVALID_VALUE',
          headRefOid: '   ',
        }),
      ]),
    );

    const byNumber = new Map(parsed.map((pr) => [pr.number, pr]));
    expect(byNumber.get(101)).toMatchObject({
      headSha: HEAD_A,
      mergeable: 'conflicting',
    });
    expect(byNumber.get(102)).toMatchObject({
      headSha: HEAD_B,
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
