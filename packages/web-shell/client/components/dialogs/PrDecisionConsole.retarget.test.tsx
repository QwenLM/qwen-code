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
import {
  makePromotionPrSessions,
  makeStackedPrSessions,
} from '../../test/pr-panel-fixtures';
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
  defaultBranch?: string,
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
      ...(defaultBranch ? { defaultBranch } : {}),
    },
    automationReports: [],
  };
}
const mergeInfoResponse = (baseRefName: string) => ({
  state: 'open',
  isDraft: false,
  title: 'feat(web-shell): stacked PR in console',
  headSha: HEAD_SHA,
  headRefName: 'feat/child',
  baseRefName,
  mergeable: 'mergeable',
  mergeStateStatus: 'clean',
  allowedMergeMethods: ['squash', 'merge'],
  autoMergeAllowed: false,
  autoMergeRequest: null,
  viewerLogin: 'wenshao',
});
const retargetInfoResponse = () => ({
  state: 'open',
  isCrossRepository: false,
  title: 'feat(web-shell): stacked PR in console',
  headRefName: 'feat/child',
  baseRefName: 'feat/parent',
  defaultBranch: 'main',
  branches: ['main', 'feat/parent'],
  viewerLogin: 'wenshao',
  viewerCanUpdate: true,
});
describe('PrDecisionConsole retarget support', () => {
  let host: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root;
  const q = (sel: string) => portal.querySelector(sel);
  const qBtn = (sel: string) => portal.querySelector<HTMLButtonElement>(sel);
  const qh = (sel: string) => host.querySelector(sel);
  const qhBtn = (sel: string) => host.querySelector<HTMLButtonElement>(sel);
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
    return showPr(samplePr(), stackSessions, onDecisionMutated);
  }
  async function showPr(
    pr: DaemonGitHubPullRequest,
    stackSessions?: readonly DaemonSessionSummary[],
    onDecisionMutated = vi.fn(),
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <PrDecisionConsole
              pr={pr}
              workspaceCwd="/repo"
              now={1_800_000_000}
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
    expect(qh('[data-testid="pr-decision-retarget-btn"]')).toBeNull();
  });
  it('hides Change base button for read-only viewers', async () => {
    const response = sampleDecisionResponse();
    response.decision.viewerPermission = 'read';
    workspaceJsonRequest.mockResolvedValueOnce(response);
    await renderConsole();
    expect(qh('[data-testid="pr-decision-retarget-btn"]')).toBeNull();
  });
  async function openStackedMerge(base = 'feat/parent') {
    workspaceJsonRequest.mockImplementation(
      async (_ws: string, path: string) => {
        if (path.includes('/decision')) {
          return sampleDecisionResponse(base);
        }
        if (path.includes('/merge-info')) {
          return mergeInfoResponse(base);
        }
        if (path.includes('/merge')) {
          return { merged: true, method: 'squash', message: 'Merged.' };
        }
        if (path.includes('/retarget-info')) {
          return { ...retargetInfoResponse(), baseRefName: base };
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    );
    await renderConsole(vi.fn(), makeStackedPrSessions());
    const mergeBtn = qhBtn('[data-testid="pr-decision-merge-btn"]');
    expect(mergeBtn).not.toBeNull();
    await act(async () => mergeBtn?.click());
    const warning = q(
      '[data-web-shell-merge-pr-stack-warning="open-upstream"]',
    );
    if (base === 'main') {
      expect(warning).toBeNull();
      return;
    }
    expect(warning?.textContent).toContain('#101');
    expect(warning?.textContent).toContain('feat/parent');
  }
  it.each(['feat/parent', 'main'])(
    'reports the open downstream PR after merging into %s',
    async (base) => {
      await openStackedMerge(base);
      const submit = qBtn('[data-web-shell-merge-pr-submit]');
      expect(submit!.disabled).toBe(false);
      await act(async () => submit!.click());
      expect(host.textContent).toContain('PR merged.');
      expect(host.textContent).toContain('#109');
    },
  );
  it('opens retarget from the upstream warning', async () => {
    await openStackedMerge();
    const shortcut = qBtn('[data-web-shell-merge-pr-open-retarget]');
    expect(shortcut).not.toBeNull();
    await act(async () => shortcut?.click());
    expect(q('[data-web-shell-retarget-pr-dialog="108"]')).not.toBeNull();
  });
  it('uses decision defaultBranch to suppress a non-main default branch stack warning', async () => {
    const response = sampleDecisionResponse('stable');
    response.decision.defaultBranch = 'stable';
    const retargetInfo = vi.fn(async () => retargetInfoResponse());
    workspaceJsonRequest.mockImplementation(
      async (_ws: string, path: string) => {
        if (path.includes('/decision')) return response;
        if (path.includes('/retarget-info')) return retargetInfo();
        if (path.includes('/merge-info')) {
          return mergeInfoResponse('stable');
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    );
    await renderConsole(vi.fn(), makePromotionPrSessions());
    const mergeBtn = qhBtn('[data-testid="pr-decision-merge-btn"]');
    expect(mergeBtn).not.toBeNull();
    await act(async () => mergeBtn?.click());
    expect(q('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
    expect(retargetInfo).not.toHaveBeenCalled();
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
          return retargetInfoResponse();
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
    const btn = qhBtn('[data-testid="pr-decision-retarget-btn"]');
    expect(btn).not.toBeNull();
    await act(async () => btn?.click());
    const submitBtn = qBtn('[data-web-shell-retarget-submit-direct]');
    expect(submitBtn).not.toBeNull();
    expect(submitBtn?.disabled).toBe(false);
    await act(async () => submitBtn?.click());
    expect(onMutated).toHaveBeenCalledTimes(1);
    expect(onMutated).toHaveBeenCalledWith(true);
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
  it('renders a real stack warning from decision defaultBranch without retarget-info', async () => {
    const retargetInfo = vi.fn(async () => retargetInfoResponse());
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision')) {
        return sampleDecisionResponse('feat/parent', 'main');
      }
      if (path.includes('/retarget-info')) return retargetInfo();
      if (path.includes('/merge-info')) return mergeInfoResponse('feat/parent');
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), makeStackedPrSessions());
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')?.click(),
    );
    expect(
      q('[data-web-shell-merge-pr-stack-warning="open-upstream"]')?.textContent,
    ).toContain('#101');
    expect(retargetInfo).not.toHaveBeenCalled();
  });
  it('uses the resolved default without a second merge-time lookup', async () => {
    const lookup = vi.fn(async () => ({
      ...retargetInfoResponse(),
      defaultBranch: 'feat/parent',
    }));
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision')) return sampleDecisionResponse();
      if (path.includes('/retarget-info')) return lookup();
      if (path.includes('/merge-info')) return mergeInfoResponse('feat/parent');
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), makeStackedPrSessions());
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')!.click(),
    );
    expect(q('[data-web-shell-merge-pr-summary]')).not.toBeNull();
    expect(q('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
  });
  it('recovers the merged upstream and selects its destination on direct Change base', async () => {
    const sessions = makeStackedPrSessions();
    Object.assign(sessions[0]!.prs![0]!, {
      state: 'merged',
      baseRefName: 'release/2',
    });
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        ...retargetInfoResponse(),
        branches: ['main', 'release/2'],
      });
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision')) return sampleDecisionResponse();
      if (path.includes('/retarget-info')) return lookup();
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), sessions);
    expect(lookup).toHaveBeenCalledTimes(1);
    await act(async () =>
      qhBtn('[data-testid="pr-decision-retarget-btn"]')!.click(),
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(
      q('[data-web-shell-retarget-upstream-merged-banner]')?.textContent,
    ).toContain('#101');
    const select = portal.querySelector<HTMLSelectElement>(
      '[data-web-shell-retarget-branch-select]',
    )!;
    expect(select.value).toBe('release/2');
    expect(select.selectedOptions[0]?.textContent).toContain('Recommended');
  });
  it('keeps the merged warning when the live Change base read fails after prefetch', async () => {
    const sessions = makeStackedPrSessions();
    Object.assign(sessions[0]!.prs![0]!, {
      state: 'merged',
      baseRefName: 'release/2',
    });
    const lookup = vi
      .fn()
      .mockResolvedValueOnce({
        ...retargetInfoResponse(),
        branches: ['main', 'release/2'],
      })
      .mockRejectedValueOnce(new Error('offline'));
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision')) return sampleDecisionResponse();
      if (path.includes('/retarget-info')) return lookup();
      if (path.includes('/merge-info')) return mergeInfoResponse('feat/parent');
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), sessions);
    expect(lookup).toHaveBeenCalledTimes(1);
    await act(async () =>
      qhBtn('[data-testid="pr-decision-retarget-btn"]')!.click(),
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    const cancel = [...portal.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    await act(async () => cancel!.click());
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')!.click(),
    );
    await vi.waitFor(() =>
      expect(
        q('[data-web-shell-merge-pr-stack-warning="upstream-merged"]')
          ?.textContent,
      ).toContain('#101'),
    );
    expect(lookup).toHaveBeenCalledTimes(2);
  });
  it('ignores the previous PR lookup even when it resolves after the new one', async () => {
    const sessions = makeStackedPrSessions();
    const next = sessions[2]!.prs![0]!;
    const old =
      Promise.withResolvers<ReturnType<typeof retargetInfoResponse>>();
    const lookup = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue(retargetInfoResponse());
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision')) {
        const response = sampleDecisionResponse();
        if (path.includes('/109/')) Object.assign(response.decision, next);
        return response;
      }
      if (path.includes('/retarget-info')) return lookup();
      if (path.includes('/merge-info')) return mergeInfoResponse('feat/child');
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), sessions);
    expect(lookup).toHaveBeenCalledOnce();
    await showPr({ ...samplePr(), number: 109, url: next.url }, sessions);
    expect(lookup).toHaveBeenCalledTimes(2);
    await act(async () =>
      old.resolve({ ...retargetInfoResponse(), defaultBranch: 'feat/child' }),
    );
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')!.click(),
    );
    expect(
      q('[data-web-shell-merge-pr-stack-warning="open-upstream"]')?.textContent,
    ).toContain('#108');
    expect(lookup).toHaveBeenCalledTimes(2);
  });
  it('hides the open-upstream warning until fallback retarget-info resolves', async () => {
    let resolveInfo!: (value: unknown) => void;
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision'))
        return sampleDecisionResponse('feat/parent');
      if (path.includes('/retarget-info')) {
        return new Promise((resolve) => {
          resolveInfo = resolve;
        });
      }
      if (path.includes('/merge-info')) return mergeInfoResponse('feat/parent');
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), makeStackedPrSessions());
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')?.click(),
    );
    expect(q('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
    expect(
      workspaceJsonRequest.mock.calls.filter(([, path]) =>
        path.includes('/retarget-info'),
      ),
    ).toHaveLength(1);
    await act(async () => {
      resolveInfo(retargetInfoResponse());
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(
        q('[data-web-shell-merge-pr-stack-warning="open-upstream"]')
          ?.textContent,
      ).toContain('#101'),
    );
  });
  it('keeps the open upstream after a failed lookup and retries once on merge', async () => {
    const retargetInfo = vi.fn().mockRejectedValue(new Error('offline'));
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision')) return sampleDecisionResponse();
      if (path.includes('/retarget-info')) return retargetInfo();
      if (path.includes('/merge-info')) return mergeInfoResponse('feat/parent');
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), makeStackedPrSessions());
    expect(retargetInfo).toHaveBeenCalledTimes(1);
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')!.click(),
    );
    expect(
      q('[data-web-shell-merge-pr-stack-warning="open-upstream"]')?.textContent,
    ).toContain('#101');
    expect(qBtn('[data-web-shell-merge-pr-open-retarget]')).not.toBeNull();
    expect(retargetInfo).toHaveBeenCalledTimes(2);
  });
  it('does not collapse an invisible default ref into the upstream name', async () => {
    const hidden = '\ufefffeat/parent';
    const lookup = vi.fn(async () => ({
      ...retargetInfoResponse(),
      defaultBranch: hidden,
    }));
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision'))
        return sampleDecisionResponse('feat/parent', hidden);
      if (path.includes('/retarget-info')) return lookup();
      if (path.includes('/merge-info')) return mergeInfoResponse('feat/parent');
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), makeStackedPrSessions());
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')!.click(),
    );
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(
      q('[data-web-shell-merge-pr-stack-warning="open-upstream"]')?.textContent,
    ).toContain('#101');
  });
  it('masks unknown-default merged stack warnings on old daemons', async () => {
    workspaceMockState.features = [
      'workspace_github_pr_decision',
      'workspace_github_pr_actions',
    ];
    workspaceJsonRequest.mockImplementation(async (_ws, path) => {
      if (path.includes('/decision'))
        return sampleDecisionResponse('release/2.0');
      if (path.includes('/merge-info')) {
        return mergeInfoResponse('release/2.0');
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    await renderConsole(vi.fn(), makePromotionPrSessions('release/2.0'));
    await act(async () =>
      qhBtn('[data-testid="pr-decision-merge-btn"]')?.click(),
    );
    expect(q('[data-web-shell-merge-pr-stack-warning]')).toBeNull();
  });
});
