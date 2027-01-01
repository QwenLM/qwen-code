// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonGitHubPrDecision,
  DaemonGitHubPrDecisionResponse,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  workspaceGitHubPullRequests,
  workspaceGitHubPullRequestFiles,
  workspaceJsonRequest,
  workspaceClient,
  mockCapabilities,
} = vi.hoisted(() => {
  const workspaceGitHubPullRequests = vi.fn();
  const workspaceGitHubPullRequestFiles = vi.fn();
  const workspaceJsonRequest = vi.fn();
  const workspaceClient = {
    workspaceByCwd: () => ({
      workspaceGitHubPullRequests,
      workspaceGitHubPullRequestFiles,
    }),
    workspaceJsonRequest,
  };
  const mockCapabilities = {
    features: [
      'workspace_github_prs_refresh',
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ],
  };
  return {
    workspaceGitHubPullRequests,
    workspaceGitHubPullRequestFiles,
    workspaceJsonRequest,
    workspaceClient,
    mockCapabilities,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: workspaceClient,
    actions: {},
    capabilities: mockCapabilities,
  }),
}));

const { GitHubPrsContent } = await import('./GitHubPrsDialog');

let container: HTMLDivElement;
let root: Root;

function decisionResponse(
  number: number,
  url: string,
): DaemonGitHubPrDecisionResponse {
  const decision: DaemonGitHubPrDecision = {
    viewerPermission: 'maintain',
    viewerLogin: 'maintainer-a',
    viewerCanMergeAsAdmin: false,
    number,
    url,
    title: `Decision title ${number}`,
    state: 'open',
    isDraft: false,
    author: 'octocat',
    headSha: 'abcdef1234567890abcdef1234567890abcdef12',
    headRefName: 'feat/decision',
    baseRefName: 'main',
    isCrossRepository: false,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    labels: [],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    checks: {
      items: [],
      overall: 'passing',
      passingCount: 0,
      failingCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      totalCount: 0,
    },
    reviewDecision: 'approved',
    approvedBy: ['alice'],
    approvedByTotal: 1,
    blockingReviews: [],
    unresolvedReviewThreads: 0,
    bodyExcerpt: '',
    recentComments: [],
  };
  return {
    v: 1,
    workspaceCwd: '/repo',
    fetchedAt: 1_800_000_000_000,
    decision,
    automationReports: [],
  };
}

/** Opens a target PR that the workspace list does not carry, so the selector
 * comes from `initialPrUrl` alone — the cross-repository / Enterprise path. */
async function openTarget(number: number, url: string) {
  workspaceGitHubPullRequests.mockResolvedValue({
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    pullRequests: [],
    fetchedAt: 1_800_000_000,
  });
  workspaceGitHubPullRequestFiles.mockResolvedValue({
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    number,
    files: [],
    hiddenCount: 0,
    additions: 0,
    deletions: 0,
  });
  workspaceJsonRequest.mockResolvedValue(decisionResponse(number, url));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitHubPrsContent
          workspaceCwd="/repo"
          initialPrNumber={number}
          initialPrUrl={url}
        />
      </I18nProvider>,
    );
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function decisionPath(number: number, repoQuery: string): string {
  return `/github/prs/${number}/decision?repo=${repoQuery}`;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  workspaceGitHubPullRequests.mockReset();
  workspaceGitHubPullRequestFiles.mockReset();
  workspaceJsonRequest.mockReset();
});

describe('GitHubPrsContent repo selector endpoint spelling', () => {
  it('keeps a non-default Enterprise port so the backend host gate sees the same endpoint', async () => {
    await openTarget(51, 'https://ghe.corp.example:8443/other/repo/pull/51');

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      51,
      undefined,
      undefined,
      'ghe.corp.example:8443/other/repo',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      decisionPath(51, 'ghe.corp.example%3A8443%2Fother%2Frepo'),
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
  });

  it('pins github.com so an enterprise GH_HOST cannot redirect the request', async () => {
    await openTarget(42, 'https://github.com/o/r/pull/42');

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      42,
      undefined,
      undefined,
      'github.com/o/r',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      decisionPath(42, 'github.com%2Fo%2Fr'),
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
  });

  it('elides the default https port from an Enterprise selector', async () => {
    await openTarget(51, 'https://ghe.corp.example:443/other/repo/pull/51');

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      51,
      undefined,
      undefined,
      'ghe.corp.example/other/repo',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      decisionPath(51, 'ghe.corp.example%2Fother%2Frepo'),
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
  });

  it('elides the default https port but keeps the github.com host', async () => {
    await openTarget(42, 'https://github.com:443/o/r/pull/42');

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      42,
      undefined,
      undefined,
      'github.com/o/r',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      decisionPath(42, 'github.com%2Fo%2Fr'),
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
  });

  it('elides the default http port from an Enterprise selector', async () => {
    await openTarget(51, 'http://ghe.corp.example:80/other/repo/pull/51');

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      51,
      undefined,
      undefined,
      'ghe.corp.example/other/repo',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      decisionPath(51, 'ghe.corp.example%2Fother%2Frepo'),
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
  });

  it('folds www.github.com in the repo selector', async () => {
    await openTarget(42, 'https://www.github.com/o/r/pull/42');

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      42,
      undefined,
      undefined,
      'github.com/o/r',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      decisionPath(42, 'github.com%2Fo%2Fr'),
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
  });
});
