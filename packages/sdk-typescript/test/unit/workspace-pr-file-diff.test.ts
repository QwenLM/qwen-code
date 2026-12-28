/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
  fetchWorkspaceGitHubPrFileDiff,
  isDaemonGitHubPrFileDiffResponse,
  type DaemonGitHubPrFileDiffResponse,
} from '../../src/daemon/index.js';

function sampleResponse(
  overrides: Partial<DaemonGitHubPrFileDiffResponse> = {},
): DaemonGitHubPrFileDiffResponse {
  return {
    v: 1,
    workspaceCwd: '/repo',
    prNumber: 108,
    headSha: 'a'.repeat(40),
    fetchedAt: 1_800_000_000_000,
    file: {
      path: 'src/index.ts',
      status: 'modified',
      additions: 2,
      deletions: 1,
      changes: 3,
      patch:
        '@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;',
      blobUrl: 'https://github.com/org/repo/blob/aaaa/src/index.ts',
    },
    ...overrides,
  };
}

describe('workspace PR file diff SDK contract', () => {
  it('validates response payloads strictly', () => {
    expect(WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY).toBe(
      'workspace_github_pr_file_diff',
    );
    expect(isDaemonGitHubPrFileDiffResponse(sampleResponse())).toBe(true);
    expect(
      isDaemonGitHubPrFileDiffResponse(
        sampleResponse({
          file: {
            path: 'assets/logo.png',
            status: 'added',
            additions: 0,
            deletions: 0,
            changes: 0,
            noPatchReason: 'binary_or_empty',
          },
        }),
      ),
    ).toBe(true);

    expect(isDaemonGitHubPrFileDiffResponse(null)).toBe(false);
    expect(
      isDaemonGitHubPrFileDiffResponse({ ...sampleResponse(), v: 2 }),
    ).toBe(false);
    expect(
      isDaemonGitHubPrFileDiffResponse({
        ...sampleResponse(),
        file: { ...sampleResponse().file, status: 'bogus' },
      }),
    ).toBe(false);
    expect(
      isDaemonGitHubPrFileDiffResponse({
        ...sampleResponse(),
        file: { ...sampleResponse().file, noPatchReason: 'unknown' },
      }),
    ).toBe(false);
  });

  it('forwards encoded path, headSha, refresh, and workspace selector options', async () => {
    const workspaceJsonRequest = vi.fn().mockResolvedValue(sampleResponse());
    const controller = new AbortController();

    const res = await fetchWorkspaceGitHubPrFileDiff(
      { workspaceJsonRequest },
      '/repo/sub',
      108,
      'src/index.ts',
      {
        headSha: 'a'.repeat(40),
        refresh: true,
        repo: 'github.com/org/repo',
        cwd: '/repo/wt',
        sessionId: 'sess-1',
        signal: controller.signal,
      },
    );

    expect(res.file.path).toBe('src/index.ts');
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo/sub'),
      `/github/prs/108/files/diff?path=src%2Findex.ts&headSha=${'a'.repeat(40)}&refresh=1&cwd=%2Frepo%2Fwt&sessionId=sess-1&repo=github.com%2Forg%2Frepo`,
      'GET /workspaces/:workspace/github/prs/:number/files/diff',
      {
        mode: 'rest',
        timeoutMs: 200_000,
        signal: controller.signal,
      },
    );
  });

  it('rejects invalid arguments and mismatched response prNumber or file path', async () => {
    const workspaceJsonRequest = vi.fn();
    await expect(
      fetchWorkspaceGitHubPrFileDiff(
        { workspaceJsonRequest },
        '/repo',
        0,
        'a.ts',
      ),
    ).rejects.toThrow(/positive integer/i);
    await expect(
      fetchWorkspaceGitHubPrFileDiff({ workspaceJsonRequest }, '/repo', 1, ''),
    ).rejects.toThrow(/non-empty string/i);
    expect(workspaceJsonRequest).not.toHaveBeenCalled();

    workspaceJsonRequest.mockResolvedValueOnce(
      sampleResponse({ prNumber: 999 }),
    );
    await expect(
      fetchWorkspaceGitHubPrFileDiff(
        { workspaceJsonRequest },
        '/repo',
        108,
        'src/index.ts',
      ),
    ).rejects.toThrow(/invalid PR file diff/i);

    workspaceJsonRequest.mockResolvedValueOnce(
      sampleResponse({
        file: { ...sampleResponse().file, path: 'src/other.ts' },
      }),
    );
    await expect(
      fetchWorkspaceGitHubPrFileDiff(
        { workspaceJsonRequest },
        '/repo',
        108,
        'src/index.ts',
      ),
    ).rejects.toThrow(/invalid PR file diff/i);
  });
});
