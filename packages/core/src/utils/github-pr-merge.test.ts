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
  disableGitHubPullRequestAutoMerge,
  enableGitHubPullRequestAutoMerge,
  fetchGitHubPullRequestMergeInfo,
  GITHUB_PR_MERGE_MESSAGE_MAX,
  GITHUB_PR_MERGE_TITLE_MAX,
  isValidGitHubMergeMethod,
  mergeGitHubPullRequest,
  normalizeMergeCommitMessage,
  normalizeMergeCommitTitle,
} from './github-pr-merge.js';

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

function makeMergeInfoGraphqlPayload(overrides?: {
  state?: string;
  isDraft?: boolean;
  headRefOid?: string;
  autoMergeAllowed?: boolean;
  squashMergeAllowed?: boolean;
  mergeCommitAllowed?: boolean;
  rebaseMergeAllowed?: boolean;
  autoMergeRequest?: {
    enabledAt?: string;
    mergeMethod?: string;
    enabledBy?: { login?: string };
  } | null;
}) {
  return JSON.stringify({
    data: {
      viewer: { login: 'wenshao' },
      repository: {
        mergeCommitAllowed: overrides?.mergeCommitAllowed ?? true,
        squashMergeAllowed: overrides?.squashMergeAllowed ?? true,
        rebaseMergeAllowed: overrides?.rebaseMergeAllowed ?? false,
        autoMergeAllowed: overrides?.autoMergeAllowed ?? true,
        pullRequest: {
          id: 'PR_kwDO_test_42',
          state: overrides?.state ?? 'OPEN',
          isDraft: overrides?.isDraft ?? false,
          title: 'feat(web-shell): support PR merge actions',
          headRefOid: overrides?.headRefOid ?? 'a'.repeat(40),
          headRefName: 'feat/pr-merge',
          baseRefName: 'main',
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          viewerCanMergeAsAdmin: true,
          autoMergeRequest:
            overrides?.autoMergeRequest !== undefined
              ? overrides.autoMergeRequest
              : null,
        },
      },
    },
  });
}

describe('github-pr-merge', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-merge-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates merge methods and commit title/message overrides', () => {
    expect(isValidGitHubMergeMethod('squash')).toBe(true);
    expect(isValidGitHubMergeMethod('merge')).toBe(true);
    expect(isValidGitHubMergeMethod('rebase')).toBe(true);
    expect(isValidGitHubMergeMethod('fast-forward')).toBe(false);

    expect(normalizeMergeCommitTitle('  Ship feature  ')).toBe('Ship feature');
    expect(normalizeMergeCommitTitle('   ')).toBeUndefined();
    expect(normalizeMergeCommitTitle('line1\nline2')).toBeUndefined();
    expect(
      normalizeMergeCommitTitle('a'.repeat(GITHUB_PR_MERGE_TITLE_MAX + 1)),
    ).toBeUndefined();

    expect(normalizeMergeCommitMessage('Line 1\nLine 2')).toBe(
      'Line 1\nLine 2',
    );
    expect(normalizeMergeCommitMessage('bad\u0007bell')).toBeUndefined();
    expect(
      normalizeMergeCommitMessage('a'.repeat(GITHUB_PR_MERGE_MESSAGE_MAX + 1)),
    ).toBeUndefined();
  });

  it('fetches normalized merge info including allowed methods and auto-merge state', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        autoMergeRequest: {
          enabledAt: '2026-12-15T12:00:00Z',
          mergeMethod: 'SQUASH',
          enabledBy: { login: 'wenshao' },
        },
      }),
    });

    const result = await fetchGitHubPullRequestMergeInfo(
      'https://www.github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(result).toEqual({
      kind: 'ok',
      state: 'open',
      isDraft: false,
      title: 'feat(web-shell): support PR merge actions',
      headSha: 'a'.repeat(40),
      headRefName: 'feat/pr-merge',
      baseRefName: 'main',
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      allowedMergeMethods: ['squash', 'merge'],
      autoMergeAllowed: true,
      autoMergeRequest: {
        enabledAt: '2026-12-15T12:00:00Z',
        mergeMethod: 'squash',
        enabledBy: 'wenshao',
      },
      viewerCanMergeAsAdmin: true,
      viewerLogin: 'wenshao',
    });

    const args = vi.mocked(execFile).mock.calls[0]?.[1] as string[];
    expect(args).toContain('--hostname');
    expect(args).toContain('github.com');
    expect(args).toContain('owner=QwenLM');
    expect(args).toContain('repo=qwen-code');
    expect(args).toContain('number=42');
  });

  it('dispatches port hosts via GH_HOST instead of --hostname', async () => {
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });

    const result = await fetchGitHubPullRequestMergeInfo(
      'https://ghe.example.com:8443/org/repo/pull/9',
      tmpDir,
    );
    expect(result.kind).toBe('ok');
    const args = vi.mocked(execFile).mock.calls[0]?.[1] as string[];
    const options = vi.mocked(execFile).mock.calls[0]?.[2] as {
      env?: Record<string, string>;
    };
    expect(args).not.toContain('--hostname');
    expect(options.env?.['GH_HOST']).toBe('ghe.example.com:8443');
  });

  it('merges a PR via REST PUT with required sha, method, and optional commit overrides', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        merged: true,
        sha: 'b'.repeat(40),
        message: 'Pull Request successfully merged',
      }),
    });

    const result = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      {
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
        commitTitle: 'feat: merge via web shell',
        commitMessage: 'Merged from Daemon Web Shell',
      },
    );
    expect(result).toEqual({
      kind: 'ok',
      merged: true,
      method: 'squash',
      sha: 'b'.repeat(40),
      message: 'Pull Request successfully merged',
    });

    const args = vi.mocked(execFile).mock.calls[0]?.[1] as string[];
    expect(args).toContain('--method');
    expect(args).toContain('PUT');
    expect(args).toContain('repos/QwenLM/qwen-code/pulls/42/merge');
    expect(args).toContain('merge_method=squash');
    expect(args).toContain(`sha=${'a'.repeat(40)}`);
    expect(args).toContain('commit_title=feat: merge via web shell');
    expect(args).toContain('commit_message=Merged from Daemon Web Shell');
  });

  it('rejects bad expectedHeadSha or rebase commit overrides without spawning gh', async () => {
    const badSha = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'not-a-sha' },
    );
    expect(badSha).toMatchObject({ kind: 'error', reason: 'invalid_input' });

    const badRebase = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      {
        method: 'rebase',
        expectedHeadSha: 'a'.repeat(40),
        commitTitle: 'Custom title',
      },
    );
    expect(badRebase).toMatchObject({ kind: 'error', reason: 'invalid_input' });
    expect(execFile).not.toHaveBeenCalled();
  });

  it('classifies 409 head mismatch and 405 unprocessable merge errors', async () => {
    mockExecOnce({
      error: new Error('failed'),
      stderr:
        'gh: Head branch was modified. Review and try the merge again. (HTTP 409)',
    });
    const mismatch = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(mismatch).toMatchObject({ kind: 'error', reason: 'head_mismatch' });

    mockExecOnce({
      error: new Error('failed'),
      stderr: 'gh: Pull Request is not mergeable (HTTP 405)',
    });
    const unmergeable = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(unmergeable).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
  });

  it('enables auto-merge using server-resolved pullRequestId and expectedHeadOid', async () => {
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          enablePullRequestAutoMerge: {
            pullRequest: {
              autoMergeRequest: {
                enabledAt: '2026-12-15T12:34:56Z',
                mergeMethod: 'SQUASH',
              },
            },
          },
        },
      }),
    });

    const result = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      {
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
        commitTitle: 'Auto-merge headline',
      },
    );
    expect(result).toEqual({
      kind: 'ok',
      autoMergeEnabled: true,
      method: 'squash',
      enabledAt: '2026-12-15T12:34:56Z',
    });

    expect(execFile).toHaveBeenCalledTimes(2);
    const mutationArgs = vi.mocked(execFile).mock.calls[1]?.[1] as string[];
    expect(mutationArgs).toContain('pullRequestId=PR_kwDO_test_42');
    expect(mutationArgs).toContain('mergeMethod=SQUASH');
    expect(mutationArgs).toContain(`expectedHeadOid=${'a'.repeat(40)}`);
    expect(mutationArgs).toContain('commitHeadline=Auto-merge headline');
  });

  it('refuses enable auto-merge before mutation on draft, disabled repo, disallowed method, or head mismatch', async () => {
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload({ isDraft: true }) });
    const draft = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(draft).toMatchObject({ kind: 'error', reason: 'unprocessable' });

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ autoMergeAllowed: false }),
    });
    const repoDisabled = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(repoDisabled).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });

    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });
    const disallowedMethod = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'rebase', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(disallowedMethod).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ headRefOid: 'b'.repeat(40) }),
    });
    const headMismatch = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(headMismatch).toMatchObject({
      kind: 'error',
      reason: 'head_mismatch',
    });
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it('disables auto-merge via GraphQL only when currently enabled', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ autoMergeRequest: null }),
    });
    const notEnabled = await disableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(notEnabled).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(execFile).toHaveBeenCalledTimes(1);

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        autoMergeRequest: {
          enabledAt: '2026-12-15T12:00:00Z',
          mergeMethod: 'SQUASH',
        },
      }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          disablePullRequestAutoMerge: {
            pullRequest: { id: 'PR_kwDO_test_42' },
          },
        },
      }),
    });

    const disabled = await disableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(disabled).toEqual({ kind: 'ok', autoMergeDisabled: true });
    expect(execFile).toHaveBeenCalledTimes(3);
    const mutationArgs = vi.mocked(execFile).mock.calls[2]?.[1] as string[];
    expect(mutationArgs).toContain('pullRequestId=PR_kwDO_test_42');
  });

  it('surfaces GraphQL errors from non-zero gh exit stdout', async () => {
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [{ message: 'Pull request is in clean status' }],
      }),
      stderr: 'gh: Pull request is in clean status',
    });

    const res = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(res).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
      message: 'Pull request is in clean status',
    });
  });
});
