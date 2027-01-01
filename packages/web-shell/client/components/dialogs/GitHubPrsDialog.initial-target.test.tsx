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
  DaemonGitHubPullRequest,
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

function pr(overrides: Partial<DaemonGitHubPullRequest> = {}) {
  return {
    number: 42,
    title: 'Fix the flaky test',
    url: 'https://github.com/o/r/pull/42',
    author: 'octocat',
    headRefName: 'fix/flaky-test',
    baseRefName: 'main',
    state: 'open' as const,
    reviewDecision: 'approved' as const,
    checks: 'passing' as const,
    updatedAt: 1_800_000_000,
    ...overrides,
  };
}

function listPayload(pullRequests: DaemonGitHubPullRequest[]) {
  return {
    v: 1 as const,
    workspaceCwd: '/repo',
    available: true,
    pullRequests,
    fetchedAt: 1_800_000_000,
  };
}

function filesPayload(number: number) {
  return {
    v: 1 as const,
    workspaceCwd: '/repo',
    available: true,
    number,
    files: [],
    hiddenCount: 0,
    additions: 0,
    deletions: 0,
  };
}

function decisionResponse(number: number): DaemonGitHubPrDecisionResponse {
  const decision: DaemonGitHubPrDecision = {
    viewerPermission: 'maintain',
    viewerLogin: 'maintainer-a',
    viewerCanMergeAsAdmin: false,
    number,
    url: `https://github.com/o/r/pull/${number}`,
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

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(props: { initialPrNumber?: number; initialPrUrl?: string }) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  render(props);
}

function render(props: { initialPrNumber?: number; initialPrUrl?: string }) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <GitHubPrsContent
          workspaceCwd="/repo"
          initialPrNumber={props.initialPrNumber}
          initialPrUrl={props.initialPrUrl}
        />
      </I18nProvider>,
    );
  });
}

async function flushWithDecision(number: number) {
  workspaceJsonRequest.mockResolvedValue(decisionResponse(number));
  await flush();
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  workspaceGitHubPullRequests.mockReset();
  workspaceGitHubPullRequestFiles.mockReset();
  workspaceJsonRequest.mockReset();
});

describe('GitHubPrsContent initial target PR', () => {
  it('auto-selects the target from the first page and renders the decision console', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr(), pr({ number: 43, title: 'Other PR' })]),
    );
    workspaceGitHubPullRequestFiles.mockImplementation((number: number) =>
      Promise.resolve(filesPayload(number)),
    );
    workspaceJsonRequest.mockResolvedValue(decisionResponse(42));
    mount({ initialPrNumber: 42, initialPrUrl: pr().url });
    await flushWithDecision(42);

    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="pr-decision-console"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-detail-title"]')?.textContent,
    ).toContain('Decision title 42');

    // Back to the list stays on the list instead of re-selecting the target.
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-detail-back"]')
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="pr-detail-view"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="pr-row-42"]')).not.toBeNull();
  });

  it('opens the target PR immediately even when not on the first list page without running a URL search', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([pr({ number: 43, title: 'Other PR' })]),
    );
    workspaceGitHubPullRequestFiles.mockResolvedValue(filesPayload(77));
    workspaceJsonRequest.mockResolvedValue(decisionResponse(77));
    mount({
      initialPrNumber: 77,
      initialPrUrl: 'https://github.com/o/r/pull/77',
    });
    await flushWithDecision(77);

    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      77,
      undefined,
      undefined,
      'github.com/o/r',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      '/github/prs/77/decision?repo=github.com%2Fo%2Fr',
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
    expect(
      container.querySelector('[data-testid="pr-decision-console"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-detail-title"]')?.textContent,
    ).toContain('Decision title 77');
  });

  it('does not confuse a cross-repository PR with a same-numbered workspace PR', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr({
          number: 42,
          title: 'Wrong repo PR 42',
          url: 'https://github.com/o/r/pull/42',
        }),
      ]),
    );
    workspaceGitHubPullRequestFiles.mockResolvedValue(filesPayload(42));
    const crossDecision = decisionResponse(42);
    crossDecision.decision.url = 'https://github.com/other/repo/pull/42';
    crossDecision.decision.title = 'Other repo PR 42';
    workspaceJsonRequest.mockResolvedValue(crossDecision);
    mount({
      initialPrNumber: 42,
      initialPrUrl: 'https://github.com/other/repo/PULL/42',
    });
    await flush();

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      42,
      undefined,
      undefined,
      'github.com/other/repo',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      encodeURIComponent('/repo'),
      '/github/prs/42/decision?repo=github.com%2Fother%2Frepo',
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.any(Object),
    );
    expect(
      container.querySelector('[data-testid="pr-detail-title"]')?.textContent,
    ).toContain('Other repo PR 42');
  });

  it('still opens the target console from the number alone when the list misses it', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(listPayload([]));
    workspaceGitHubPullRequestFiles.mockResolvedValue(filesPayload(88));
    workspaceJsonRequest.mockResolvedValue(decisionResponse(88));
    mount({ initialPrNumber: 88 });
    await flushWithDecision(88);

    expect(workspaceGitHubPullRequests).toHaveBeenCalledTimes(1);
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      88,
      undefined,
      undefined,
    );
    expect(
      container.querySelector('[data-testid="pr-decision-console"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-detail-title"]')?.textContent,
    ).toContain('Decision title 88');
  });

  it('resets to a newly supplied target PR', async () => {
    workspaceGitHubPullRequests.mockResolvedValue(
      listPayload([
        pr(),
        pr({ number: 43, title: 'Second target' }),
        pr({ number: 44, title: 'Third PR' }),
      ]),
    );
    workspaceGitHubPullRequestFiles.mockImplementation((number: number) =>
      Promise.resolve(filesPayload(number)),
    );
    workspaceJsonRequest.mockImplementation((_ws: string, path: string) => {
      const match = /\/github\/prs\/(\d+)\/decision/.exec(path);
      return Promise.resolve(decisionResponse(Number(match?.[1] ?? 42)));
    });
    mount({ initialPrNumber: 42, initialPrUrl: pr().url });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await flush();
      if (
        container
          .querySelector('[data-testid="pr-detail-title"]')
          ?.textContent?.includes('Decision title 42')
      ) {
        break;
      }
    }
    expect(
      container.querySelector('[data-testid="pr-detail-title"]')?.textContent,
    ).toContain('Decision title 42');

    render({ initialPrNumber: 43, initialPrUrl: pr({ number: 43 }).url });
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await flush();
      if (
        container
          .querySelector('[data-testid="pr-detail-title"]')
          ?.textContent?.includes('Decision title 43')
      ) {
        break;
      }
    }
    expect(
      container.querySelector('[data-testid="pr-decision-console"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-detail-title"]')?.textContent,
    ).toContain('Decision title 43');
  });
});
