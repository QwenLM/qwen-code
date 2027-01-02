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
  fetchGitHubPullRequestRetargetInfo,
  isValidGitHubBaseBranchName,
  retargetGitHubPullRequestBase,
} from './github-pr-retarget.js';

type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function mockExecOnce(result: {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}) {
  vi.mocked(execFile).mockImplementationOnce(((
    _file: string,
    _args: readonly string[] | undefined,
    _options: Record<string, unknown> | undefined,
    cb?: ExecCallback,
  ) => {
    const callback =
      typeof _options === 'function' ? (_options as ExecCallback) : cb;
    callback?.(result.error ?? null, result.stdout ?? '', result.stderr ?? '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function pullInfo(
  pullRequest: Record<string, unknown> | null,
  options: {
    user?: string;
    defaultBranch?: string;
    branches?: string[];
    truncated?: boolean;
    errors?: unknown[];
  } = {},
): string {
  return JSON.stringify({
    data: {
      viewer: { login: options.user ?? 'wenshao' },
      repository: {
        defaultBranchRef: { name: options.defaultBranch ?? 'main' },
        refs: {
          pageInfo: { hasNextPage: options.truncated ?? false },
          nodes: (options.branches ?? ['main', 'feat/upstream']).map(
            (name) => ({ name }),
          ),
        },
        pullRequest,
      },
    },
    ...(options.errors ? { errors: options.errors } : {}),
  });
}

function precheck(pullRequest: Record<string, unknown>): string {
  return JSON.stringify({ data: { repository: { pullRequest } } });
}

const INFO_URL = 'https://github.com/QwenLM/qwen-code/pull/102';
const MISSING_URL = 'https://github.com/QwenLM/qwen-code/pull/999';

describe('github-pr-retarget', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-retarget-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('isValidGitHubBaseBranchName', () => {
    it('accepts ordinary and hierarchical branch names', () => {
      expect(isValidGitHubBaseBranchName('main')).toBe(true);
      expect(isValidGitHubBaseBranchName('release/2.0')).toBe(true);
      expect(isValidGitHubBaseBranchName('功能/中文')).toBe(true);
      expect(isValidGitHubBaseBranchName('feat/修复\u3000问题')).toBe(true);
      expect(isValidGitHubBaseBranchName('feat/stack-a_1+fix')).toBe(true);
      expect(isValidGitHubBaseBranchName('fix/\u2764\ufe0f')).toBe(true);
      expect(isValidGitHubBaseBranchName('fix/1\ufe0f\u20e3')).toBe(true);
      expect(isValidGitHubBaseBranchName('fix/\u{1F44D}\u{1F3FD}\ufe0f')).toBe(
        true,
      );
    });

    it('rejects empty, control chars, whitespace, refspec/flag injection, and HEAD', () => {
      for (const bad of [
        '',
        '   ',
        '-main',
        '--upload-pack=x',
        'main branch',
        'feat..other',
        'feat//other',
        'feat/@{1}',
        'feat~1',
        'feat^2',
        'src:dst',
        'feat/.hidden',
        'feat/branch.lock',
        '/leading',
        'trailing/',
        'HEAD',
        '@',
        'a'.repeat(256),
        'feat/\u00adsoft',
        'feat/\u061cmark',
        'feat/\u200eltr',
        'feat/\u200frtl',
        'feat/\u206ajoin',
        'feat/\u206fcontrol',
        'feat/\u{e0001}tag',
        'feat/\u202espoof',
        'feat/\u2066isolate',
        'feat/\u200bzero',
        'feat/\u0085c1',
        'feat/\u2028line',
        'feat/\u3164hangul',
        'feat/\u034fcgj',
        'feat/\ufe0fvs',
        '\ud800main',
        'feat/\udc00child',
        ' main',
        'main ',
        '\u00a0main',
        'main\u3000',
        'feat/a\u2028b',
        'feat/a\u2029b',
      ]) {
        expect({ bad, valid: isValidGitHubBaseBranchName(bad) }).toEqual({
          bad,
          valid: false,
        });
      }
    });
  });

  describe('fetchGitHubPullRequestRetargetInfo', () => {
    it('parses GraphQL retarget info, hoists defaultBranch, and excludes same-repo head branch', async () => {
      mockExecOnce({
        stdout: pullInfo(
          {
            state: 'OPEN',
            isCrossRepository: false,
            title: 'feat: stacked child PR',
            headRefName: 'feat/downstream',
            baseRefName: 'feat/upstream',
            viewerCanUpdate: true,
          },
          {
            truncated: true,
            branches: [
              'feat/downstream',
              'feat/upstream',
              'main',
              'feat/\u200emasked',
              '\ufeffhidden',
              'release/1.0',
            ],
          },
        ),
      });
      const res = await fetchGitHubPullRequestRetargetInfo(INFO_URL, tmpDir);
      expect(res).toEqual({
        kind: 'ok',
        state: 'open',
        isCrossRepository: false,
        title: 'feat: stacked child PR',
        headRefName: 'feat/downstream',
        baseRefName: 'feat/upstream',
        defaultBranch: 'main',
        branches: ['main', 'feat/upstream', 'release/1.0'],
        branchesTruncated: true,
        viewerLogin: 'wenshao',
        viewerCanUpdate: true,
      });
    });

    it('drops unsafe head, default and candidate refs without aliasing a different branch', async () => {
      mockExecOnce({
        stdout: pullInfo(
          {
            state: 'OPEN',
            headRefName: '\ufefffeat/child',
            baseRefName: 'feat/修复\u3000问题',
          },
          {
            defaultBranch: '\ufeffmain',
            branches: [
              '\u00a0release',
              'release\u3000',
              'feat/\u3164spoof',
              '功能/中文',
            ],
          },
        ),
      });
      const result = await fetchGitHubPullRequestRetargetInfo(INFO_URL, tmpDir);
      expect(result).toMatchObject({
        kind: 'ok',
        baseRefName: 'feat/修复\u3000问题',
        branches: ['功能/中文'],
      });
      expect(result).not.toHaveProperty('headRefName');
      expect(result).not.toHaveProperty('defaultBranch');
    });

    it.each([
      '\ufeffmain',
      'feat/copy\u00adpaste',
      '\u00a0main',
      'main\u3000',
      'main\u2028',
      'main\u3164',
      'main\ufe0f',
    ])(
      'reports an unsupported live base %j instead of claiming a race',
      async (baseRefName) => {
        const pr = { state: 'OPEN', baseRefName };
        mockExecOnce({ stdout: pullInfo(pr) });
        mockExecOnce({ stdout: precheck(pr) });
        for (const result of [
          await fetchGitHubPullRequestRetargetInfo(INFO_URL, tmpDir),
          await retargetGitHubPullRequestBase(INFO_URL, tmpDir, {
            baseBranch: 'stable',
            expectedBaseRefName: 'main',
          }),
        ]) {
          expect(result).toMatchObject({
            kind: 'error',
            reason: 'unprocessable',
            message: expect.stringContaining('base branch'),
          });
        }
        expect(execFile).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['MERGED', 'CLOSED'])(
      'drops an unsafe base for %s pull requests without unprocessable',
      async (state) => {
        mockExecOnce({
          stdout: pullInfo({ state, baseRefName: '\ufeffmain' }),
        });
        const res = await fetchGitHubPullRequestRetargetInfo(INFO_URL, tmpDir);
        expect(res).toMatchObject({ kind: 'ok', state: state.toLowerCase() });
        expect(res).not.toHaveProperty('baseRefName');
      },
    );

    it('keeps open retarget info usable when live base is absent', async () => {
      mockExecOnce({
        stdout: pullInfo({ state: 'OPEN', headRefName: 'feat/child' }),
      });
      const res = await fetchGitHubPullRequestRetargetInfo(INFO_URL, tmpDir);
      expect(res).toMatchObject({ kind: 'ok', state: 'open' });
      expect(res).not.toHaveProperty('baseRefName');
    });

    it('keeps a matching branch name when the pull request is cross-repository', async () => {
      mockExecOnce({
        stdout: pullInfo(
          {
            state: 'OPEN',
            isCrossRepository: true,
            title: 'fork PR',
            headRefName: 'main',
            baseRefName: 'feat/upstream',
            viewerCanUpdate: true,
          },
          { user: 'contrib' },
        ),
      });
      const res = await fetchGitHubPullRequestRetargetInfo(
        'https://github.com/QwenLM/qwen-code/pull/103',
        tmpDir,
      );
      expect(res.kind).toBe('ok');
      if (res.kind === 'ok') {
        expect(res.branches).toEqual(['main', 'feat/upstream']);
        expect(res.isCrossRepository).toBe(true);
      }
    });

    it('classifies GraphQL errors by type and ignores bare base wording', async () => {
      const cases = [
        {
          errors: [
            {
              type: 'FORBIDDEN',
              message:
                'You must grant your Personal Access token access to this organization.',
            },
          ],
          reason: 'forbidden',
        },
        {
          errors: [
            { type: 'INTERNAL', message: 'Failed to change the base branch' },
          ],
          reason: 'failed',
        },
        {
          errors: [{ type: 'FORBIDDEN', message: 'Not permitted' }],
          reason: 'forbidden',
        },
        {
          errors: [{ type: 'UNPROCESSABLE', message: 'Not permitted' }],
          reason: 'unprocessable',
        },
      ];
      for (const entry of cases) {
        for (const failedExit of [false, true]) {
          mockExecOnce({
            ...(failedExit
              ? { error: new Error('gh exited with status 1') }
              : {}),
            stdout: pullInfo(null, { errors: entry.errors }),
          });
          const res = await fetchGitHubPullRequestRetargetInfo(
            MISSING_URL,
            tmpDir,
          );
          expect(res).toMatchObject({ kind: 'error', reason: entry.reason });
        }
      }
      mockExecOnce({
        stdout: pullInfo(
          { state: 'OPEN' },
          {
            errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }],
          },
        ),
      });
      expect(
        await fetchGitHubPullRequestRetargetInfo(INFO_URL, tmpDir),
      ).toMatchObject({ kind: 'error', reason: 'forbidden' });
    });

    it('maps GraphQL not-found errors', async () => {
      mockExecOnce({
        stdout: pullInfo(null, {
          errors: [
            {
              message:
                'Could not resolve to a PullRequest with the number of 999.',
            },
          ],
        }),
      });
      const res = await fetchGitHubPullRequestRetargetInfo(MISSING_URL, tmpDir);
      expect(res).toMatchObject({ kind: 'error', reason: 'not_found' });
    });
  });

  describe('retargetGitHubPullRequestBase', () => {
    it('does not report an unsafe PATCH ref as a successful change to the trimmed name', async () => {
      mockExecOnce({
        stdout: precheck({ state: 'OPEN', baseRefName: 'feat/upstream' }),
      });
      mockExecOnce({ stdout: JSON.stringify({ base: { ref: '\ufeffmain' } }) });
      const result = await retargetGitHubPullRequestBase(INFO_URL, tmpDir, {
        baseBranch: 'main',
        expectedBaseRefName: 'feat/upstream',
      });
      expect(result).toMatchObject({ kind: 'error', reason: 'unprocessable' });
      expect(execFile).toHaveBeenCalledTimes(2);
    });

    it('verifies live base branch and patches base via gh api', async () => {
      mockExecOnce({
        stdout: precheck({
          state: 'OPEN',
          isCrossRepository: false,
          headRefName: 'feat/downstream',
          baseRefName: 'feat/upstream',
        }),
      });
      mockExecOnce({
        stdout: JSON.stringify({
          base: { ref: 'main' },
          head: { ref: 'feat/downstream', sha: 'd'.repeat(40) },
        }),
      });
      const res = await retargetGitHubPullRequestBase(INFO_URL, tmpDir, {
        baseBranch: 'main',
        expectedBaseRefName: 'feat/upstream',
      });
      expect(res).toEqual({
        kind: 'ok',
        retargeted: true,
        previousBaseRefName: 'feat/upstream',
        baseRefName: 'main',
        headRefName: 'feat/downstream',
      });
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
      const patchArgs = vi.mocked(execFile).mock
        .calls[1]?.[1] as readonly string[];
      expect(patchArgs).toContain('PATCH');
      expect(patchArgs).toContain('repos/QwenLM/qwen-code/pulls/102');
      expect(patchArgs).toContain('base=main');
    });

    it.each([
      ['main', 'OPEN', 'release/2.0', 'base_mismatch'],
      ['feat/upstream', 'OPEN', 'feat/downstream', 'invalid_input'],
      ['feat/upstream', 'MERGED', 'main', 'unprocessable'],
    ])(
      'rejects invalid live precheck (base %s, state %s) in favor of %s',
      async (liveBase, state, base, reason) => {
        mockExecOnce({
          stdout: precheck({
            state,
            isCrossRepository: false,
            headRefName: 'feat/downstream',
            baseRefName: liveBase,
          }),
        });
        const res = await retargetGitHubPullRequestBase(INFO_URL, tmpDir, {
          baseBranch: base,
          expectedBaseRefName: 'feat/upstream',
        });
        expect(res).toMatchObject({ kind: 'error', reason });
        expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
      },
    );

    it('rejects no-op and malformed branch names without calling gh', async () => {
      const same = await retargetGitHubPullRequestBase(INFO_URL, tmpDir, {
        baseBranch: 'main',
        expectedBaseRefName: 'main',
      });
      expect(same).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      const bad = await retargetGitHubPullRequestBase(INFO_URL, tmpDir, {
        baseBranch: '--flag',
        expectedBaseRefName: 'feat/upstream',
      });
      expect(bad).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      for (const options of [
        { baseBranch: '\ufeffmain', expectedBaseRefName: 'feat/upstream' },
        { baseBranch: 'main', expectedBaseRefName: 'feat/upstream\ufeff' },
        { baseBranch: '\u00a0main', expectedBaseRefName: 'feat/upstream' },
        { baseBranch: ' \u3000main', expectedBaseRefName: 'feat/upstream' },
        { baseBranch: 'main', expectedBaseRefName: 'feat/upstream\u3000' },
        { baseBranch: 'main', expectedBaseRefName: 'feat/upstream\u2028' },
        { baseBranch: 'main\u3164', expectedBaseRefName: 'feat/upstream' },
        { baseBranch: 'main', expectedBaseRefName: 'feat/upstream\ufe0f' },
      ]) {
        expect(
          await retargetGitHubPullRequestBase(INFO_URL, tmpDir, options),
        ).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      }
      expect(vi.mocked(execFile)).not.toHaveBeenCalled();
    });
  });
});
