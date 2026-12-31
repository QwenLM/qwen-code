/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY,
  SERVE_CAPABILITY_REGISTRY,
} from '../../src/daemon/capabilities.js';
import {
  isDaemonWorkspacePrFileViewedResult,
  setWorkspaceGitHubPrFileViewed,
} from '../../src/daemon/workspace-pr-viewed-files.js';
describe('workspace-pr-viewed-files SDK helper', () => {
  it('registers workspace_github_pr_viewed_files in SERVE_CAPABILITY_REGISTRY', () => {
    expect(WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY).toBe(
      'workspace_github_pr_viewed_files',
    );
    expect(SERVE_CAPABILITY_REGISTRY.workspace_github_pr_viewed_files).toEqual({
      since: 'v1',
    });
  });
  it('sends workspace-scoped viewed toggle and validates response strictly', async () => {
    const client = {
      workspaceJsonRequest: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/tmp/org/my repo',
        prNumber: 42,
        prNodeId: 'PR_kwDO123',
        path: 'src/index.ts',
        viewed: true,
        viewedState: 'VIEWED',
      }),
    };
    const ac = new AbortController();
    const res = await setWorkspaceGitHubPrFileViewed(
      client,
      '/tmp/org/my repo',
      42,
      {
        path: 'src/index.ts',
        viewed: true,
        expectedPrNodeId: ' PR_kwDO123 ',
      },
      { repo: 'ghe.corp.example/org/repo', signal: ac.signal },
    );
    expect(res).toEqual({
      v: 1,
      workspaceCwd: '/tmp/org/my repo',
      prNumber: 42,
      prNodeId: 'PR_kwDO123',
      path: 'src/index.ts',
      viewed: true,
      viewedState: 'VIEWED',
    });
    expect(client.workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Ftmp%2Forg%2Fmy%20repo',
      '/github/prs/42/files/viewed',
      'POST /workspaces/:workspace/github/prs/:number/files/viewed',
      {
        method: 'POST',
        body: {
          path: 'src/index.ts',
          viewed: true,
          repo: 'ghe.corp.example/org/repo',
          expectedPrNodeId: 'PR_kwDO123',
        },
        mode: 'rest',
        timeoutMs: 90_000,
        signal: ac.signal,
      },
    );
    await expect(
      setWorkspaceGitHubPrFileViewed(client, 'primary', 0, {
        path: 'src/index.ts',
        viewed: true,
      }),
    ).rejects.toThrow('positive integer');
    await expect(
      setWorkspaceGitHubPrFileViewed(client, 'primary', 42, {
        path: '   ',
        viewed: true,
      }),
    ).rejects.toThrow('non-empty string');
    await expect(
      setWorkspaceGitHubPrFileViewed(
        client,
        'primary',
        42,
        { path: 'src/index.ts', viewed: true, repo: 'a/b' },
        { repo: 'c/d' },
      ),
    ).rejects.toThrow('conflicts');
    await expect(
      setWorkspaceGitHubPrFileViewed(client, 'primary', 42, {
        path: 'src/index.ts',
        viewed: true,
        expectedPrNodeId: '   ',
      }),
    ).rejects.toThrow('expectedPrNodeId');
    await expect(
      setWorkspaceGitHubPrFileViewed(client, 'primary', 99, {
        path: 'src/index.ts',
        viewed: true,
      }),
    ).rejects.toThrow('invalid PR file viewed-state response');
    await expect(
      setWorkspaceGitHubPrFileViewed(client, 'primary', 42, {
        path: 'src/other.ts',
        viewed: true,
      }),
    ).rejects.toThrow('invalid PR file viewed-state response');
  });
  it('rejects inconsistent viewed/viewedState pairs in type guard', () => {
    expect(
      isDaemonWorkspacePrFileViewedResult({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        prNodeId: 'PR_1',
        path: 'a.ts',
        viewed: true,
        viewedState: 'VIEWED',
      }),
    ).toBe(true);
    expect(
      isDaemonWorkspacePrFileViewedResult({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        prNodeId: 'PR_1',
        path: 'a.ts',
        viewed: true,
        viewedState: 'UNVIEWED',
      }),
    ).toBe(false);
    expect(
      isDaemonWorkspacePrFileViewedResult({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 42,
        prNodeId: '',
        path: 'a.ts',
        viewed: false,
        viewedState: 'UNVIEWED',
      }),
    ).toBe(false);
  });
});
