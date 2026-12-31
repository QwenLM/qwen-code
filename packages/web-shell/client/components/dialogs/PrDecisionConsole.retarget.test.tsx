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
  DaemonGitHubPrDecisionResponse,
  DaemonGitHubPullRequest,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

const { workspaceJsonRequest, workspaceMockState } = vi.hoisted(() => {
  const workspaceJsonRequest = vi.fn();
  const workspaceMockState = {
    features: [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
      'workspace_github_pr_retarget',
    ],
  };
  return { workspaceJsonRequest, workspaceMockState };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: { workspaceJsonRequest },
    capabilities: { features: workspaceMockState.features },
  }),
}));

const { PrDecisionConsole } = await import('./PrDecisionConsole');

function samplePr(): DaemonGitHubPullRequest {
  return {
    number: 108,
    title: 'feat(web-shell): stacked PR in console',
    url: 'https://github.com/org/repo/pull/108',
    author: 'octocat',
    headRefName: 'feat/child',
    baseRefName: 'feat/parent',
    state: 'open',
    reviewDecision: 'approved',
    checks: 'passing',
    updatedAt: 1_800_000_000 - 300,
  };
}

function sampleDecisionResponse(
  baseRefName = 'feat/parent',
): DaemonGitHubPrDecisionResponse {
  return {
    v: 1,
    workspaceCwd: '/repo',
    fetchedAt: 1_800_000_000_000,
    decision: {
      viewerPermission: 'write',
      viewerLogin: 'wenshao',
      viewerCanMergeAsAdmin: false,
      number: 108,
      title: 'feat(web-shell): stacked PR in console',
      url: 'https://github.com/org/repo/pull/108',
      author: 'octocat',
      headRefName: 'feat/child',
      baseRefName,
      headSha: HEAD_SHA,
      state: 'open',
      isDraft: false,
      isCrossRepository: false,
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      mergeable: 'mergeable',
      mergeStateStatus: 'clean',
      allowedMergeMethods: ['squash', 'merge'],
      autoMergeAllowed: true,
      autoMergeRequest: null,
      reviewDecision: 'approved',
      approvedBy: ['reviewer'],
      approvedByTotal: 1,
      blockingReviews: [],
      unresolvedReviewThreads: 0,
      bodyExcerpt: 'Summary',
      recentComments: [],
      checks: {
        overall: 'passing',
        totalCount: 1,
        passingCount: 1,
        failingCount: 0,
        pendingCount: 0,
        skippedCount: 0,
        items: [],
      },
      labels: [],
      updatedAt: '2026-12-31T00:00:00Z',
    },
    automationReports: [],
  };
}

describe('PrDecisionConsole retarget support', () => {
  let host: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    host?.remove();
    portal?.remove();
    workspaceJsonRequest.mockReset();
    workspaceMockState.features = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
      'workspace_github_pr_retarget',
    ];
  });

  async function renderConsole(
    onDecisionMutated = vi.fn(),
    stackSessions?: readonly DaemonSessionSummary[],
  ) {
    host = document.createElement('div');
    portal = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(portal);
    root = createRoot(host);
    await act(async () => {
      root.render(
        <I18nProvider initialLanguage="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <PrDecisionConsole
              pr={samplePr()}
              workspaceCwd="/repo"
              stackSessions={stackSessions}
              onDecisionMutated={onDecisionMutated}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    return onDecisionMutated;
  }

  it('hides Change base button when workspace_github_pr_retarget is not advertised', async () => {
    workspaceMockState.features = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ];
    workspaceJsonRequest.mockResolvedValueOnce(sampleDecisionResponse());
    await renderConsole();
    expect(
      host.querySelector('[data-testid="pr-decision-retarget-btn"]'),
    ).toBeNull();
  });

  it('hides Change base button for read-only viewers', async () => {
    const response = sampleDecisionResponse();
    response.decision.viewerPermission = 'read';
    workspaceJsonRequest.mockResolvedValueOnce(response);
    await renderConsole();
    expect(
      host.querySelector('[data-testid="pr-decision-retarget-btn"]'),
    ).toBeNull();
  });

  it('shows the open-upstream merge guardrail and opens retarget from the decision console', async () => {
    const parentSession = {
      sessionId: 's-parent',
      workspaceCwd: '/repo',
      displayName: 'Parent session',
      prs: [
        {
          number: 101,
          url: 'https://github.com/org/repo/pull/101',
          state: 'open',
          headRefName: 'feat/parent',
          baseRefName: 'main',
        },
      ],
    } as DaemonSessionSummary;
    const childSession = {
      sessionId: 's-child',
      workspaceCwd: '/repo',
      displayName: 'Child session',
      prs: [
        {
          number: 108,
          url: 'https://github.com/org/repo/pull/108',
          state: 'open',
          headRefName: 'feat/child',
          baseRefName: 'feat/parent',
        },
      ],
    } as DaemonSessionSummary;
    workspaceJsonRequest.mockImplementation(
      async (_ws: string, path: string) => {
        if (path.includes('/decision')) {
          return sampleDecisionResponse('feat/parent');
        }
        if (path.includes('/merge-info')) {
          return {
            state: 'open',
            isDraft: false,
            title: 'feat(web-shell): stacked PR in console',
            headSha: HEAD_SHA,
            headRefName: 'feat/child',
            baseRefName: 'feat/parent',
            mergeable: 'mergeable',
            mergeStateStatus: 'clean',
            allowedMergeMethods: ['squash', 'merge'],
            autoMergeAllowed: false,
            autoMergeRequest: null,
            viewerLogin: 'wenshao',
          };
        }
        if (path.includes('/retarget-info')) {
          return {
            state: 'open',
            isDraft: false,
            isCrossRepository: false,
            title: 'feat(web-shell): stacked PR in console',
            headSha: HEAD_SHA,
            headRefName: 'feat/child',
            baseRefName: 'feat/parent',
            defaultBranch: 'main',
            branches: ['main', 'feat/parent'],
            viewerLogin: 'wenshao',
            viewerCanUpdate: true,
          };
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    );

    await renderConsole(vi.fn(), [parentSession, childSession]);
    const mergeBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-merge-btn"]',
    );
    expect(mergeBtn).not.toBeNull();
    await act(async () => {
      mergeBtn?.click();
    });
    const warning = portal.querySelector(
      '[data-web-shell-merge-pr-stack-warning="open-upstream"]',
    );
    expect(warning?.textContent).toContain('#101');
    expect(warning?.textContent).toContain('feat/parent');

    const shortcut = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-merge-pr-open-retarget]',
    );
    expect(shortcut).not.toBeNull();
    await act(async () => {
      shortcut?.click();
    });
    expect(
      portal.querySelector('[data-web-shell-retarget-pr-dialog="108"]'),
    ).not.toBeNull();
  });

  it('opens direct RetargetPrDialog, posts retarget, and reloads decision', async () => {
    let decisionLoads = 0;
    workspaceJsonRequest.mockImplementation(
      async (_ws: string, path: string) => {
        if (path.includes('/decision')) {
          decisionLoads += 1;
          return sampleDecisionResponse();
        }
        if (path.includes('/retarget-info')) {
          return {
            state: 'open',
            isDraft: false,
            isCrossRepository: false,
            title: 'feat(web-shell): stacked PR in console',
            headSha: HEAD_SHA,
            headRefName: 'feat/child',
            baseRefName: 'feat/parent',
            defaultBranch: 'main',
            branches: ['main', 'feat/parent'],
            viewerLogin: 'wenshao',
            viewerCanUpdate: true,
          };
        }
        if (path.includes('/retarget')) {
          return {
            retargeted: true,
            previousBaseRefName: 'feat/parent',
            baseRefName: 'main',
            headRefName: 'feat/child',
          };
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    );

    const onMutated = await renderConsole();
    const btn = host.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-retarget-btn"]',
    );
    expect(btn).not.toBeNull();

    await act(async () => {
      btn?.click();
    });
    const submitBtn = portal.querySelector<HTMLButtonElement>(
      '[data-web-shell-retarget-submit-direct]',
    );
    expect(submitBtn).not.toBeNull();
    expect(submitBtn?.disabled).toBe(false);

    await act(async () => {
      submitBtn?.click();
    });

    expect(onMutated).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(decisionLoads).toBeGreaterThanOrEqual(2);
    });
    const postCall = workspaceJsonRequest.mock.calls.find(
      (call) =>
        typeof call[1] === 'string' &&
        call[1].endsWith('/retarget') &&
        call[3]?.method === 'POST',
    );
    expect(postCall?.[3]?.body).toEqual({
      baseBranch: 'main',
      expectedBaseRefName: 'feat/parent',
    });
  });
});
