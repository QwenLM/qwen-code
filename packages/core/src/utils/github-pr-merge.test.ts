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
  headRefName?: string;
  baseRefName?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  isMergeQueueEnabled?: boolean;
  autoMergeAllowed?: boolean;
  squashMergeAllowed?: boolean;
  mergeCommitAllowed?: boolean;
  rebaseMergeAllowed?: boolean;
  squashMergeHeadline?: string | null;
  squashMergeBody?: string | null;
  mergeCommitHeadline?: string | null;
  mergeCommitBody?: string | null;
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
          headRefName: overrides?.headRefName ?? 'feat/pr-merge',
          baseRefName: overrides?.baseRefName ?? 'main',
          mergeable: overrides?.mergeable ?? 'MERGEABLE',
          mergeStateStatus: overrides?.mergeStateStatus ?? 'CLEAN',
          ...(overrides?.isMergeQueueEnabled !== undefined
            ? { isMergeQueueEnabled: overrides.isMergeQueueEnabled }
            : {}),
          viewerCanMergeAsAdmin: true,
          ...(overrides?.squashMergeHeadline !== undefined
            ? { squashMergeHeadline: overrides.squashMergeHeadline }
            : {}),
          ...(overrides?.squashMergeBody !== undefined
            ? { squashMergeBody: overrides.squashMergeBody }
            : {}),
          ...(overrides?.mergeCommitHeadline !== undefined
            ? { mergeCommitHeadline: overrides.mergeCommitHeadline }
            : {}),
          ...(overrides?.mergeCommitBody !== undefined
            ? { mergeCommitBody: overrides.mergeCommitBody }
            : {}),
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

  it.each([
    '\ufefffeat/parent',
    'feat/parent\u00a0',
    'feat/\u3164parent',
    'feat/\ufe0fparent',
    'feat/a b',
    'feat/\ud800parent',
    'feat/a\u2028b',
    'feat/a\u2029b',
  ])('omits unsafe ref fields without trimming them', async (ref) => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        headRefName: ref,
        baseRefName: ref,
      }),
    });
    const result = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.headRefName).toBeUndefined();
      expect(result.baseRefName).toBeUndefined();
    }
  });

  it('omits an unsafe head while preserving a safe base', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        headRefName: '\ufefffeat/a',
        baseRefName: 'feat/upstream',
      }),
    });
    const result = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.headRefName).toBeUndefined();
      expect(result.baseRefName).toBe('feat/upstream');
    }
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

  it('rejects bad or abbreviated expectedHeadSha and rebase commit overrides without spawning gh', async () => {
    const badSha = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'not-a-sha' },
    );
    expect(badSha).toMatchObject({ kind: 'error', reason: 'invalid_input' });

    const shortShaMerge = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'abcdef1' },
    );
    expect(shortShaMerge).toMatchObject({
      kind: 'error',
      reason: 'invalid_input',
    });

    const shortShaAuto = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'abcdef1' },
    );
    expect(shortShaAuto).toMatchObject({
      kind: 'error',
      reason: 'invalid_input',
    });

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
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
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

  it('refuses enable auto-merge before mutation on draft, disabled repo, disallowed method, head mismatch, or already-mergeable states', async () => {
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
      stdout: makeMergeInfoGraphqlPayload({
        headRefOid: 'b'.repeat(40),
        mergeStateStatus: 'UNSTABLE',
      }),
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

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'UNSTABLE' }),
    });
    const unstable = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(unstable).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(unstable.kind === 'error' && unstable.message).toContain(
      'non-required checks',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'CLEAN' }),
    });
    const clean = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(clean).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(clean.kind === 'error' && clean.message).toContain(
      'Merge the pull request directly',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'HAS_HOOKS' }),
    });
    const hasHooks = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(hasHooks).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(execFile).toHaveBeenCalledTimes(7);
  });

  it('allows queue-bound CLEAN/UNSTABLE/HAS_HOOKS merge states to issue enablePullRequestAutoMerge for merge queue branches', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        mergeStateStatus: 'CLEAN',
        isMergeQueueEnabled: true,
      }),
    });
    const infoRes = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(infoRes.kind).toBe('ok');
    if (infoRes.kind === 'ok') {
      expect(infoRes.isMergeQueueEnabled).toBe(true);
    }
    vi.mocked(execFile).mockClear();

    for (const status of ['CLEAN', 'UNSTABLE', 'HAS_HOOKS'] as const) {
      mockExecOnce({
        stdout: makeMergeInfoGraphqlPayload({
          mergeStateStatus: status,
          isMergeQueueEnabled: true,
        }),
      });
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
      const enabled = await enableGitHubPullRequestAutoMerge(
        'https://github.com/QwenLM/qwen-code/pull/42',
        tmpDir,
        { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
      );
      expect(enabled).toEqual({
        kind: 'ok',
        autoMergeEnabled: true,
        method: 'squash',
        enabledAt: '2026-12-15T12:34:56Z',
      });
    }
    expect(execFile).toHaveBeenCalledTimes(6);
    const allArgs = vi
      .mocked(execFile)
      .mock.calls.map((call) => call[1] as string[]);
    const queuePrechecks = allArgs.filter((args) => {
      const q = args.find((a) => a.startsWith('query='));
      return q?.includes('pullRequest(number: $number)');
    });
    expect(queuePrechecks).toHaveLength(3);
    for (const args of queuePrechecks) {
      const queryArg = args.find((arg) => arg.startsWith('query='));
      expect(queryArg).toContain('isMergeQueueEnabled');
    }
    const mutationCalls = allArgs.filter((args) => {
      const q = args.find((a) => a.startsWith('query='));
      return q?.includes('enablePullRequestAutoMerge');
    });
    expect(mutationCalls).toHaveLength(3);
    for (const args of mutationCalls) {
      expect(args).toContain('pullRequestId=PR_kwDO_test_42');
      expect(args).toContain(`expectedHeadOid=${'a'.repeat(40)}`);
    }
  });

  it('refuses queue-bound enable auto-merge when the repository does not allow auto-merge', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        mergeStateStatus: 'CLEAN',
        isMergeQueueEnabled: true,
        autoMergeAllowed: false,
      }),
    });
    const res = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(res).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
      message: 'Auto-merge is not enabled for this repository.',
    });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('preserves a more specific error reason when GraphQL payload also includes a merge-state message', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [
          { message: 'Expected head SHA did not match' },
          { message: 'Pull request is in clean status' },
        ],
      }),
      stderr:
        'gh: Expected head SHA did not match; Pull request is in clean status',
    });

    const res = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(res).toMatchObject({
      kind: 'error',
      reason: 'head_mismatch',
    });
    expect(res.kind === 'error' && res.message).toContain(
      'Expected head SHA did not match',
    );
    expect(res.kind === 'error' && res.message).not.toContain(
      'Merge the pull request directly',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          { message: 'Expected head SHA did not match' },
          { message: 'Pull request is in clean status' },
        ],
      }),
    });

    const res200 = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(res200).toMatchObject({
      kind: 'error',
      reason: 'head_mismatch',
    });
  });

  it('falls back when GHES lacks the isMergeQueueEnabled GraphQL field', async () => {
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [
          {
            message:
              "Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
          },
        ],
      }),
      stderr:
        "gh: Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
    });
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });

    const res = await fetchGitHubPullRequestMergeInfo(
      'https://ghe.example.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(res.kind).toBe('ok');
    if (res.kind === 'ok') {
      expect(res.isMergeQueueEnabled).toBeUndefined();
    }
    expect(execFile).toHaveBeenCalledTimes(2);
    const firstQuery = (
      vi.mocked(execFile).mock.calls[0]?.[1] as string[]
    ).find((arg) => arg.startsWith('query='));
    const secondQuery = (
      vi.mocked(execFile).mock.calls[1]?.[1] as string[]
    ).find((arg) => arg.startsWith('query='));
    expect(firstQuery).toContain('isMergeQueueEnabled');
    expect(secondQuery).not.toContain('isMergeQueueEnabled');
    expect(secondQuery).toContain('viewerMergeHeadlineText');

    // Auto-merge pre-check (legacy/default-free query) also falls back cleanly.
    vi.mocked(execFile).mockClear();
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [
          {
            message:
              "Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
          },
        ],
      }),
      stderr:
        "gh: Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
    });
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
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
    const enabled = await enableGitHubPullRequestAutoMerge(
      'https://ghe.example.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(enabled.kind).toBe('ok');
    expect(execFile).toHaveBeenCalledTimes(3);
    const precheckRetryQuery = (
      vi.mocked(execFile).mock.calls[1]?.[1] as string[]
    ).find((arg) => arg.startsWith('query='));
    expect(precheckRetryQuery).not.toContain('isMergeQueueEnabled');
    expect(precheckRetryQuery).not.toContain('viewerMergeHeadlineText');
  });

  it('falls back through both missing schema fields in any order', async () => {
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [
          {
            message:
              "Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
          },
        ],
      }),
      stderr:
        "gh: Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
    });
    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          {
            message:
              "Field 'viewerMergeHeadlineText' doesn't exist on type 'PullRequest'",
          },
        ],
      }),
    });
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });

    const res = await fetchGitHubPullRequestMergeInfo(
      'https://ghe.example.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(res).toMatchObject({
      kind: 'ok',
      allowedMergeMethods: ['squash', 'merge'],
    });
    expect(execFile).toHaveBeenCalledTimes(3);
    const queries = vi
      .mocked(execFile)
      .mock.calls.map((call) =>
        (call[1] as string[]).find((arg) => arg.startsWith('query=')),
      );
    expect(queries[0]).toContain('isMergeQueueEnabled');
    expect(queries[0]).toContain('viewerMergeHeadlineText');
    expect(queries[1]).not.toContain('isMergeQueueEnabled');
    expect(queries[1]).toContain('viewerMergeHeadlineText');
    expect(queries[2]).not.toContain('isMergeQueueEnabled');
    expect(queries[2]).not.toContain('viewerMergeHeadlineText');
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

  it('surfaces and normalizes GraphQL errors from non-zero gh exit stdout and stderr', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [{ message: 'Pull request is in clean status' }],
      }),
      stderr: 'gh: Pull request is in clean status',
    });

    const cleanRes = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(cleanRes).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(cleanRes.kind === 'error' && cleanRes.message).toContain(
      'Merge the pull request directly',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BEHIND' }),
    });
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [
          { message: 'Pull request Pull request is in unstable status' },
        ],
      }),
      stderr: 'gh: Pull request Pull request is in unstable status',
    });

    const unstableRes = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(unstableRes).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(unstableRes.kind === 'error' && unstableRes.message).toContain(
      'non-required checks',
    );
    expect(unstableRes.kind === 'error' && unstableRes.message).not.toContain(
      'Pull request Pull request',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'UNKNOWN' }),
    });
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: '',
      stderr: 'gh: Pull request Pull request is in unstable status',
    });

    const stderrRes = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(stderrRes).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(stderrRes.kind === 'error' && stderrRes.message).toContain(
      'non-required checks',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          { message: 'Pull request Pull request is in unstable status' },
        ],
      }),
    });

    const http200Res = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(http200Res).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(http200Res.kind === 'error' && http200Res.message).toContain(
      'non-required checks',
    );
    expect(http200Res.kind === 'error' && http200Res.message).not.toContain(
      'Pull request Pull request',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [{ message: 'Pull request is in has_hooks status' }],
      }),
      stderr: 'gh: Pull request is in has_hooks status',
    });

    const hasHooksRes = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(hasHooksRes).toMatchObject({
      kind: 'error',
      reason: 'unprocessable',
    });
    expect(hasHooksRes.kind === 'error' && hasHooksRes.message).toContain(
      'Merge the pull request directly',
    );
  });

  it('uses -f (not -F) for all string GraphQL variables including numeric repo names like 2048', async () => {
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });
    const info = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/true/2048/pull/7',
      tmpDir,
    );
    expect(info.kind).toBe('ok');
    const infoArgs = vi.mocked(execFile).mock.calls[0]?.[1] as string[];
    const pairAt = (args: string[], value: string) =>
      args[args.indexOf(value) - 1];
    expect(pairAt(infoArgs, 'owner=true')).toBe('-f');
    expect(pairAt(infoArgs, 'repo=2048')).toBe('-f');
    expect(pairAt(infoArgs, 'number=7')).toBe('-F');

    const numericSha = '1'.repeat(40);
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        headRefOid: numericSha,
        mergeStateStatus: 'BLOCKED',
      }),
    });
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
    const enabled = await enableGitHubPullRequestAutoMerge(
      'https://github.com/true/2048/pull/7',
      tmpDir,
      { method: 'squash', expectedHeadSha: numericSha },
    );
    expect(enabled.kind).toBe('ok');
    const enableArgs = vi.mocked(execFile).mock.calls[2]?.[1] as string[];
    expect(pairAt(enableArgs, 'pullRequestId=PR_kwDO_test_42')).toBe('-f');
    expect(pairAt(enableArgs, 'mergeMethod=SQUASH')).toBe('-f');
    expect(pairAt(enableArgs, `expectedHeadOid=${numericSha}`)).toBe('-f');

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
      'https://github.com/true/2048/pull/7',
      tmpDir,
    );
    expect(disabled.kind).toBe('ok');
    const disableArgs = vi.mocked(execFile).mock.calls[4]?.[1] as string[];
    expect(pairAt(disableArgs, 'pullRequestId=PR_kwDO_test_42')).toBe('-f');
  });

  it('fails closed when merge-info omits or corrupts headRefOid during enable auto-merge', async () => {
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ headRefOid: 'not-a-sha' }),
    });
    const res = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(res).toMatchObject({ kind: 'error', reason: 'failed' });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('classifies GraphQL NOT_FOUND / Could not resolve errors as not_found', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          {
            type: 'NOT_FOUND',
            message:
              "Could not resolve to a Repository with the name 'QwenLM/missing'.",
          },
        ],
      }),
    });
    const missingRepo = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/missing/pull/42',
      tmpDir,
    );
    expect(missingRepo).toMatchObject({ kind: 'error', reason: 'not_found' });

    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [
          {
            message:
              'Could not resolve to a PullRequest with the number of 999.',
          },
        ],
      }),
      stderr: 'gh: Could not resolve to a PullRequest with the number of 999.',
    });
    const missingPr = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/qwen-code/pull/999',
      tmpDir,
    );
    expect(missingPr).toMatchObject({ kind: 'error', reason: 'not_found' });
  });

  it('classifies timeouts and honors pre-aborted and in-flight AbortSignal cancellation', async () => {
    mockExecOnce({
      error: Object.assign(new Error('Command timed out'), { killed: true }),
    });
    const timedOut = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { method: 'squash', expectedHeadSha: 'a'.repeat(40) },
    );
    expect(timedOut).toMatchObject({ kind: 'error', reason: 'timed_out' });
    expect(execFile).toHaveBeenCalledTimes(1);

    const preAborted = new AbortController();
    preAborted.abort();
    const skipped = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      { signal: preAborted.signal },
    );
    expect(skipped).toMatchObject({ kind: 'error', reason: 'failed' });
    expect(execFile).toHaveBeenCalledTimes(1);

    const inFlight = new AbortController();
    const exitListeners: Array<() => void> = [];
    const killSpy = vi.fn(() => {
      for (const listener of exitListeners.splice(0)) listener();
      return true;
    });
    let capturedCb: ExecCallback | undefined;
    vi.mocked(execFile).mockImplementationOnce(((
      _file: string,
      _args: readonly string[] | undefined,
      _options: Record<string, unknown> | undefined,
      cb?: ExecCallback,
    ) => {
      capturedCb =
        typeof _options === 'function' ? (_options as ExecCallback) : cb;
      return {
        exitCode: null,
        signalCode: null,
        once: (event: string, listener: () => void) => {
          if (event === 'exit' || event === 'close') {
            exitListeners.push(listener);
          }
        },
        kill: killSpy,
      } as unknown as ReturnType<typeof execFile>;
    }) as unknown as typeof execFile);

    const pending = mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      {
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
        signal: inFlight.signal,
      },
    );
    inFlight.abort();
    expect(killSpy).toHaveBeenCalledWith('SIGTERM');
    capturedCb?.(
      Object.assign(new Error('Aborted'), {
        name: 'AbortError',
        code: 'ABORT_ERR',
      }),
      '',
      '',
    );
    const aborted = await pending;
    expect(aborted).toMatchObject({ kind: 'error', reason: 'failed' });
  });

  it('parses and sanitizes GitHub default commit titles/messages per allowed method and truncates long bodies safely', async () => {
    const oversizedBody = `${'a'.repeat(GITHUB_PR_MERGE_MESSAGE_MAX - 1)}😀tail`;
    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        squashMergeHeadline: 'feat: default squash\nheadline (#42)',
        squashMergeBody: `\u0007${oversizedBody}`,
        mergeCommitHeadline: 'Should be omitted when merge commit disallowed',
        mergeCommitBody: 'Should be omitted',
      }),
    });

    const squashOnly = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(squashOnly.kind).toBe('ok');
    if (squashOnly.kind === 'ok') {
      expect(squashOnly.defaultCommitMessages?.merge).toBeUndefined();
      expect(squashOnly.defaultCommitMessages?.squash).toEqual({
        title: 'feat: default squash headline (#42)',
        message: 'a'.repeat(GITHUB_PR_MERGE_MESSAGE_MAX - 1),
        messageTruncated: true,
      });
    }
    const queryArg = (vi.mocked(execFile).mock.calls[0]?.[1] as string[]).find(
      (arg) => arg.startsWith('query='),
    );
    expect(queryArg).toContain(
      'squashMergeHeadline: viewerMergeHeadlineText(mergeType: SQUASH)',
    );
    expect(queryArg).toContain(
      'squashMergeBody: viewerMergeBodyText(mergeType: SQUASH)',
    );
    expect(queryArg).toContain(
      'mergeCommitHeadline: viewerMergeHeadlineText(mergeType: MERGE)',
    );
    expect(queryArg).toContain(
      'mergeCommitBody: viewerMergeBodyText(mergeType: MERGE)',
    );

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({
        squashMergeAllowed: true,
        mergeCommitAllowed: true,
        squashMergeHeadline: 'feat: clean (#42)',
        squashMergeBody: '* c1\r\n\r\n\t* c2\r\n',
        mergeCommitHeadline: 'Merge pull request #42 from wenshao/feat',
        mergeCommitBody: '',
      }),
    });

    const both = await fetchGitHubPullRequestMergeInfo(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(both.kind).toBe('ok');
    if (both.kind === 'ok') {
      expect(both.defaultCommitMessages).toEqual({
        squash: {
          title: 'feat: clean (#42)',
          message: '* c1\n\n\t* c2',
        },
        merge: {
          title: 'Merge pull request #42 from wenshao/feat',
          message: '',
        },
      });
    }
  });

  it('falls back to legacy merge-info query when GHES lacks viewerMerge*Text fields', async () => {
    mockExecOnce({
      error: new Error('exit 1'),
      stdout: JSON.stringify({
        errors: [
          {
            message:
              "Field 'viewerMergeHeadlineText' doesn't exist on type 'PullRequest'",
          },
        ],
      }),
      stderr:
        "gh: Field 'viewerMergeHeadlineText' doesn't exist on type 'PullRequest'",
    });
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });

    const res = await fetchGitHubPullRequestMergeInfo(
      'https://ghe.example.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(res.kind).toBe('ok');
    if (res.kind === 'ok') {
      expect(res.defaultCommitMessages).toBeUndefined();
      expect(res.allowedMergeMethods).toEqual(['squash', 'merge']);
    }
    expect(execFile).toHaveBeenCalledTimes(2);
    const secondQuery = (
      vi.mocked(execFile).mock.calls[1]?.[1] as string[]
    ).find((arg) => arg.startsWith('query='));
    expect(secondQuery).not.toContain('viewerMergeHeadlineText');

    // HTTP 200 GraphQL errors payload also triggers legacy fallback cleanly.
    mockExecOnce({
      stdout: JSON.stringify({
        errors: [
          {
            message:
              "Field 'viewerMergeBodyText' doesn't exist on type 'PullRequest'",
          },
        ],
      }),
    });
    mockExecOnce({ stdout: makeMergeInfoGraphqlPayload() });

    const res200 = await fetchGitHubPullRequestMergeInfo(
      'https://ghe.example.com/QwenLM/qwen-code/pull/42',
      tmpDir,
    );
    expect(res200.kind).toBe('ok');
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it('passes explicit empty commitMessage for squash/merge on REST merge and GraphQL auto-merge', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        merged: true,
        sha: 'c'.repeat(40),
        message: 'Pull Request successfully merged',
      }),
    });
    const merged = await mergeGitHubPullRequest(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      {
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
        commitMessage: '',
      },
    );
    expect(merged.kind).toBe('ok');
    const mergeArgs = vi.mocked(execFile).mock.calls[0]?.[1] as string[];
    expect(mergeArgs).toContain('commit_message=');

    mockExecOnce({
      stdout: makeMergeInfoGraphqlPayload({ mergeStateStatus: 'BLOCKED' }),
    });
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          enablePullRequestAutoMerge: {
            pullRequest: {
              autoMergeRequest: {
                enabledAt: '2026-12-20T00:00:00Z',
                mergeMethod: 'SQUASH',
              },
            },
          },
        },
      }),
    });
    const autoMerged = await enableGitHubPullRequestAutoMerge(
      'https://github.com/QwenLM/qwen-code/pull/42',
      tmpDir,
      {
        method: 'squash',
        expectedHeadSha: 'a'.repeat(40),
        commitMessage: '   ',
      },
    );
    expect(autoMerged.kind).toBe('ok');
    const precheckQuery = (
      vi.mocked(execFile).mock.calls[1]?.[1] as string[]
    ).find((arg) => arg.startsWith('query='));
    expect(precheckQuery).not.toContain('viewerMergeHeadlineText');
    const mutationArgs = vi.mocked(execFile).mock.calls[2]?.[1] as string[];
    expect(mutationArgs).toContain('commitBody=');
  });
});
