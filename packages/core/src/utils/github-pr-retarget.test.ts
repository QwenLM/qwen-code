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
      expect(isValidGitHubBaseBranchName('feat/stack-a_1+fix')).toBe(true);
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
        'feat/\u202espoof',
        'feat/\u2066isolate',
        'feat/\u200bzero',
        'feat/\u0085c1',
        'feat/\u2028line',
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
        stdout: JSON.stringify({
          data: {
            viewer: { login: 'wenshao' },
            repository: {
              defaultBranchRef: { name: 'main' },
              refs: {
                pageInfo: { hasNextPage: true },
                nodes: [
                  { name: 'feat/downstream' },
                  { name: 'feat/upstream' },
                  { name: 'main' },
                  { name: 'release/1.0' },
                ],
              },
              pullRequest: {
                state: 'OPEN',
                isDraft: false,
                isCrossRepository: false,
                title: 'feat: stacked child PR',
                headRefOid: 'b'.repeat(40),
                headRefName: 'feat/downstream',
                baseRefName: 'feat/upstream',
                viewerCanUpdate: true,
              },
            },
          },
        }),
      });

      const res = await fetchGitHubPullRequestRetargetInfo(
        'https://github.com/QwenLM/qwen-code/pull/102',
        tmpDir,
      );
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

    it('keeps a matching branch name when the pull request is cross-repository', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            viewer: { login: 'contrib' },
            repository: {
              defaultBranchRef: { name: 'main' },
              refs: {
                pageInfo: { hasNextPage: false },
                nodes: [{ name: 'main' }, { name: 'feat/upstream' }],
              },
              pullRequest: {
                state: 'OPEN',
                isDraft: true,
                isCrossRepository: true,
                title: 'fork PR',
                headRefOid: 'c'.repeat(40),
                headRefName: 'main',
                baseRefName: 'feat/upstream',
                viewerCanUpdate: true,
              },
            },
          },
        }),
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
      mockExecOnce({
        stdout: JSON.stringify({
          data: { repository: { pullRequest: null } },
          errors: [
            {
              type: 'FORBIDDEN',
              message:
                'You must grant your Personal Access token access to this organization.',
            },
          ],
        }),
      });
      const forbidden = await fetchGitHubPullRequestRetargetInfo(
        'https://github.com/QwenLM/qwen-code/pull/999',
        tmpDir,
      );
      expect(forbidden).toMatchObject({ kind: 'error', reason: 'forbidden' });

      mockExecOnce({
        stdout: JSON.stringify({
          data: { repository: { pullRequest: null } },
          errors: [
            {
              type: 'INTERNAL',
              message: 'Failed to change the base branch',
            },
          ],
        }),
      });
      const internal = await fetchGitHubPullRequestRetargetInfo(
        'https://github.com/QwenLM/qwen-code/pull/999',
        tmpDir,
      );
      expect(internal).toMatchObject({ kind: 'error', reason: 'failed' });

      const typeOnlyCases = [
        { type: 'FORBIDDEN', reason: 'forbidden' },
        { type: 'UNPROCESSABLE', reason: 'unprocessable' },
      ] as const;
      for (const entry of typeOnlyCases) {
        mockExecOnce({
          stdout: JSON.stringify({
            data: { repository: { pullRequest: null } },
            errors: [{ type: entry.type, message: 'Not permitted' }],
          }),
        });
        const parsed = await fetchGitHubPullRequestRetargetInfo(
          'https://github.com/QwenLM/qwen-code/pull/999',
          tmpDir,
        );
        expect(parsed).toMatchObject({
          kind: 'error',
          reason: entry.reason,
        });

        mockExecOnce({
          error: new Error('gh exited with status 1'),
          stdout: JSON.stringify({
            data: { repository: { pullRequest: null } },
            errors: [{ type: entry.type, message: 'Not permitted' }],
          }),
        });
        const failedExit = await fetchGitHubPullRequestRetargetInfo(
          'https://github.com/QwenLM/qwen-code/pull/999',
          tmpDir,
        );
        expect(failedExit).toMatchObject({
          kind: 'error',
          reason: entry.reason,
        });
      }
    });

    it('maps GraphQL not-found errors', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: { repository: { pullRequest: null } },
          errors: [
            {
              message:
                'Could not resolve to a PullRequest with the number of 999.',
            },
          ],
        }),
      });
      const res = await fetchGitHubPullRequestRetargetInfo(
        'https://github.com/QwenLM/qwen-code/pull/999',
        tmpDir,
      );
      expect(res).toMatchObject({ kind: 'error', reason: 'not_found' });
    });
  });

  describe('retargetGitHubPullRequestBase', () => {
    it('verifies live base branch and patches base via gh api', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                isCrossRepository: false,
                headRefName: 'feat/downstream',
                baseRefName: 'feat/upstream',
              },
            },
          },
        }),
      });
      mockExecOnce({
        stdout: JSON.stringify({
          base: { ref: 'main' },
          head: { ref: 'feat/downstream', sha: 'd'.repeat(40) },
        }),
      });

      const res = await retargetGitHubPullRequestBase(
        'https://github.com/QwenLM/qwen-code/pull/102',
        tmpDir,
        {
          baseBranch: 'main',
          expectedBaseRefName: 'feat/upstream',
        },
      );

      expect(res).toEqual({
        kind: 'ok',
        retargeted: true,
        previousBaseRefName: 'feat/upstream',
        baseRefName: 'main',
        headRefName: 'feat/downstream',
      });
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
      const patchCall = vi.mocked(execFile).mock.calls[1];
      const patchArgs = patchCall?.[1] as readonly string[];
      expect(patchArgs).toContain('PATCH');
      expect(patchArgs).toContain('repos/QwenLM/qwen-code/pulls/102');
      expect(patchArgs).toContain('base=main');
    });

    it('returns base_mismatch when live base differs from expectedBaseRefName', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                isCrossRepository: false,
                headRefName: 'feat/downstream',
                baseRefName: 'main',
              },
            },
          },
        }),
      });

      const res = await retargetGitHubPullRequestBase(
        'https://github.com/QwenLM/qwen-code/pull/102',
        tmpDir,
        {
          baseBranch: 'release/2.0',
          expectedBaseRefName: 'feat/upstream',
        },
      );
      expect(res).toMatchObject({ kind: 'error', reason: 'base_mismatch' });
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    });

    it('rejects same-repo retarget onto own head branch', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                state: 'OPEN',
                isCrossRepository: false,
                headRefName: 'feat/downstream',
                baseRefName: 'feat/upstream',
              },
            },
          },
        }),
      });

      const res = await retargetGitHubPullRequestBase(
        'https://github.com/QwenLM/qwen-code/pull/102',
        tmpDir,
        {
          baseBranch: 'feat/downstream',
          expectedBaseRefName: 'feat/upstream',
        },
      );
      expect(res).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    });

    it('rejects non-open pull requests before patching', async () => {
      mockExecOnce({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                state: 'MERGED',
                isCrossRepository: false,
                headRefName: 'feat/downstream',
                baseRefName: 'feat/upstream',
              },
            },
          },
        }),
      });

      const res = await retargetGitHubPullRequestBase(
        'https://github.com/QwenLM/qwen-code/pull/102',
        tmpDir,
        {
          baseBranch: 'main',
          expectedBaseRefName: 'feat/upstream',
        },
      );
      expect(res).toMatchObject({ kind: 'error', reason: 'unprocessable' });
      expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
    });

    it('rejects no-op and malformed branch names without calling gh', async () => {
      const same = await retargetGitHubPullRequestBase(
        'https://github.com/QwenLM/qwen-code/pull/102',
        tmpDir,
        {
          baseBranch: 'main',
          expectedBaseRefName: 'main',
        },
      );
      expect(same).toMatchObject({ kind: 'error', reason: 'invalid_input' });

      const bad = await retargetGitHubPullRequestBase(
        'https://github.com/QwenLM/qwen-code/pull/102',
        tmpDir,
        {
          baseBranch: '--flag',
          expectedBaseRefName: 'feat/upstream',
        },
      );
      expect(bad).toMatchObject({ kind: 'error', reason: 'invalid_input' });
      expect(vi.mocked(execFile)).not.toHaveBeenCalled();
    });
  });
});
