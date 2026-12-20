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

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

const { workspaceJsonRequest } = vi.hoisted(() => ({
  workspaceJsonRequest: vi.fn(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: { workspaceJsonRequest },
    capabilities: {
      features: ['workspace_github_pr_decision', 'workspace_github_pr_actions'],
    },
  }),
}));

const { PrDecisionConsole } = await import('./PrDecisionConsole');

const mountedRoots: Root[] = [];

const samplePr: DaemonGitHubPullRequest = {
  number: 108,
  title: 'Comment window truncation check',
  url: 'https://github.com/org/repo/pull/108',
  author: 'octocat',
  headRefName: 'feat/test',
  baseRefName: 'main',
  state: 'open',
  reviewDecision: 'approved',
  checks: 'passing',
  updatedAt: 1_800_000_000,
};

function makeDecisionResponse(
  decisionOverrides: Partial<DaemonGitHubPrDecision>,
): DaemonGitHubPrDecisionResponse {
  return {
    v: 1,
    workspaceCwd: '/repo',
    fetchedAt: 1_800_000_000_000,
    decision: {
      viewerPermission: 'maintain',
      viewerLogin: 'maintainer-a',
      viewerCanMergeAsAdmin: false,
      number: 108,
      url: samplePr.url,
      title: samplePr.title,
      state: 'open',
      isDraft: false,
      author: 'octocat',
      headSha: HEAD_SHA,
      headRefName: 'feat/test',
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
        passingCount: 1,
        failingCount: 0,
        pendingCount: 0,
        skippedCount: 0,
        totalCount: 1,
      },
      reviewDecision: 'approved',
      approvedBy: ['reviewer'],
      approvedByTotal: 1,
      blockingReviews: [],
      unresolvedReviewThreads: 0,
      recentComments: [],
      ...decisionOverrides,
    },
  };
}

async function mountConsole(response: DaemonGitHubPrDecisionResponse) {
  workspaceJsonRequest.mockReset();
  workspaceJsonRequest.mockResolvedValue(response);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <PrDecisionConsole
          pr={samplePr}
          workspaceCwd="/repo"
          now={1_800_000_100}
        />
      </I18nProvider>,
    );
  });
  return container;
}

afterEach(() => {
  act(() => {
    while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  });
  document.body.replaceChildren();
  workspaceJsonRequest.mockReset();
});

describe('PrDecisionConsole verification window truncation guard', () => {
  it('downgrades a same-head passed verdict to neutral and warns when the comment window is truncated', async () => {
    const container = await mountConsole(
      makeDecisionResponse({
        verificationWindowTruncated: true,
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: HEAD_SHA,
          updatedAt: '2026-12-17T01:00:00Z',
          commentId: 'IC_early_pass',
          isStale: false,
        },
      }),
    );

    const card = container.querySelector(
      '[data-testid="pr-decision-verification"]',
    );
    expect(card?.getAttribute('data-tone')).toBe('neutral');
    expect(card?.getAttribute('data-stale')).toBe('false');
    const reason = container.querySelector(
      '[data-testid="pr-decision-verification-reason"]',
    );
    expect(reason?.className).not.toContain('pillSuccess');
    const badge = container.querySelector(
      '[data-testid="pr-decision-verification-window-truncated"]',
    );
    expect(badge?.textContent).toContain('Possibly superseded');
  });

  it('also downgrades a running verdict to neutral when the comment window is truncated', async () => {
    const container = await mountConsole(
      makeDecisionResponse({
        verificationWindowTruncated: true,
        verification: {
          status: 'running',
          headSha: HEAD_SHA,
          updatedAt: '2026-12-17T01:00:00Z',
          commentId: 'IC_early_running',
          isStale: false,
        },
      }),
    );

    const card = container.querySelector(
      '[data-testid="pr-decision-verification"]',
    );
    expect(card?.getAttribute('data-tone')).toBe('neutral');
    expect(
      container.querySelector(
        '[data-testid="pr-decision-verification-window-truncated"]',
      ),
    ).not.toBeNull();
  });

  it('shows the truncation notice even when no verification verdict was found in the sampled window', async () => {
    const container = await mountConsole(
      makeDecisionResponse({
        verificationWindowTruncated: true,
      }),
    );

    expect(
      container.querySelector('[data-testid="pr-decision-verification"]'),
    ).toBeNull();
    const notice = container.querySelector(
      '[data-testid="pr-decision-verification-window-truncated"]',
    );
    expect(notice?.textContent).toContain('Comment history was truncated');
  });

  it('keeps the success tone and hides the truncation pill when the comment window is complete', async () => {
    const container = await mountConsole(
      makeDecisionResponse({
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: HEAD_SHA,
          updatedAt: '2026-12-17T01:00:00Z',
          commentId: 'IC_current_pass',
          isStale: false,
        },
      }),
    );

    const card = container.querySelector(
      '[data-testid="pr-decision-verification"]',
    );
    expect(card?.getAttribute('data-tone')).toBe('success');
    expect(
      container.querySelector(
        '[data-testid="pr-decision-verification-window-truncated"]',
      ),
    ).toBeNull();
  });
});
