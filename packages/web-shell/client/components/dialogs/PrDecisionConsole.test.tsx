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
import { I18nProvider, type WebShellLanguage } from '../../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

const { workspaceJsonRequest, workspaceMockState } = vi.hoisted(() => {
  const workspaceJsonRequest = vi.fn();
  const workspaceMockState = {
    features: ['workspace_github_pr_decision', 'workspace_github_pr_actions'],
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

let container: HTMLDivElement;
let root: Root;

function samplePr(
  overrides: Partial<DaemonGitHubPullRequest> = {},
): DaemonGitHubPullRequest {
  return {
    number: 108,
    title: 'feat(web-shell): maintainer PR decision console',
    url: 'https://github.com/org/repo/pull/108',
    author: 'octocat',
    headRefName: 'feat/pr-decision',
    baseRefName: 'main',
    state: 'open',
    reviewDecision: 'changes_requested',
    checks: 'failing',
    updatedAt: 1_800_000_000 - 300,
    ...overrides,
  };
}

function sampleDecision(
  overrides: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecision {
  return {
    viewerPermission: 'maintain',
    viewerLogin: 'maintainer-a',
    viewerCanMergeAsAdmin: false,
    number: 108,
    url: 'https://github.com/org/repo/pull/108',
    title: 'feat(web-shell): maintainer PR decision console',
    state: 'open',
    isDraft: false,
    author: 'octocat',
    headSha: HEAD_SHA,
    headRefName: 'feat/pr-decision',
    baseRefName: 'main',
    isCrossRepository: true,
    additions: 120,
    deletions: 14,
    changedFiles: 5,
    labels: [{ name: 'enhancement', color: 'a2eeef' }],
    mergeable: 'mergeable',
    mergeStateStatus: 'behind',
    allowedMergeMethods: ['squash', 'merge'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    checks: {
      items: [
        {
          name: 'unit-tests',
          status: 'failing',
          conclusion: 'FAILURE',
          workflowName: 'CI',
          detailsUrl: 'https://github.com/org/repo/actions/runs/901/job/11',
          runId: '901',
          jobId: '11',
          isRerunnableActionsRun: true,
        },
        {
          name: 'lint',
          status: 'passing',
          conclusion: 'SUCCESS',
          workflowName: 'CI',
          isRerunnableActionsRun: false,
        },
      ],
      overall: 'failing',
      passingCount: 1,
      failingCount: 1,
      pendingCount: 0,
      skippedCount: 0,
      totalCount: 2,
    },
    reviewDecision: 'changes_requested',
    approvedBy: ['alice'],
    approvedByTotal: 1,
    blockingReviews: [
      {
        id: '7001',
        author: 'bob',
        submittedAt: '2026-12-17T01:00:00Z',
        bodyExcerpt: 'Please add a test',
      },
    ],
    unresolvedReviewThreads: 2,
    bodyExcerpt: 'Summary of changes in this PR.',
    recentComments: [
      {
        id: 'IC_1',
        kind: 'issue_comment',
        author: 'bob',
        createdAt: '2026-12-17T02:00:00Z',
        bodyExcerpt: 'Looks close to ready.',
      },
    ],
    ...overrides,
  };
}

function sampleResponse(
  overrides: Partial<DaemonGitHubPrDecisionResponse> = {},
  decisionOverrides: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecisionResponse {
  return {
    v: 1,
    workspaceCwd: '/repo',
    fetchedAt: 1_800_000_000_000,
    decision: sampleDecision(decisionOverrides),
    automationReports: [
      {
        id: 'rule:verifier',
        name: 'Sandbox Verifier',
        source: 'bot_comment',
        status: 'stale',
        rawStatus: 'passed',
        verdict: 'merge-ready',
        summary: 'All behavioral checks passed on previous commit.',
        findings: { critical: 0, suggestion: 2 },
        headSha: '1111222233334444',
        currentHeadSha: HEAD_SHA,
        isStale: true,
        url: 'https://github.com/org/repo/pull/108#issuecomment-5',
        body: 'Full verification transcript line 1\nline 2',
      },
    ],
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mountVerificationHeads(
  verificationHeadSha: string,
  decisionHeadSha: string,
) {
  workspaceJsonRequest.mockResolvedValue(
    sampleResponse(
      { automationReports: [] },
      {
        headSha: decisionHeadSha,
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: verificationHeadSha,
          updatedAt: '2026-12-17T02:00:00Z',
          isStale: false,
        },
      },
    ),
  );
  mount();
  await flush();
  return container.querySelector('[data-testid="pr-decision-verification"]');
}

function mount(
  props: {
    pr?: DaemonGitHubPullRequest;
    language?: WebShellLanguage;
    onDecisionMutated?: () => void;
    onDecisionLoaded?: (decision: DaemonGitHubPrDecision) => void;
  } = {},
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={props.language ?? 'en'}>
        <PrDecisionConsole
          pr={props.pr ?? samplePr()}
          workspaceCwd="/repo"
          now={1_800_000_000}
          onDecisionMutated={props.onDecisionMutated}
          onDecisionLoaded={props.onDecisionLoaded}
        />
      </I18nProvider>,
    );
  });
}

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  workspaceJsonRequest.mockReset();
  workspaceMockState.features = [
    'workspace_github_pr_decision',
    'workspace_github_pr_actions',
  ];
});

describe('PrDecisionConsole', () => {
  it('renders decision signals, stale automation report with expandable body, checks, and maintainer actions', async () => {
    workspaceJsonRequest.mockResolvedValue(sampleResponse());
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-permission"]')
        ?.textContent,
    ).toContain('Maintainer');
    expect(
      container.querySelector('[data-testid="pr-decision-merge-gate"]')
        ?.textContent,
    ).toContain('Behind base branch');
    expect(
      container.querySelector('[data-testid="pr-decision-approved-by"]')
        ?.textContent,
    ).toContain('@alice');
    expect(
      container.querySelector('[data-testid="pr-decision-blocking-reviews"]')
        ?.textContent,
    ).toContain('1 blocking review(s)');

    const reportCard = container.querySelector(
      '[data-testid="pr-automation-report-rule:verifier"]',
    );
    expect(reportCard?.textContent).toContain('Sandbox Verifier');
    expect(reportCard?.textContent).toContain('merge-ready');
    expect(reportCard?.textContent).toContain('Stale · built on 1111222');
    expect(reportCard?.textContent).toContain('Suggestions: 2');

    // Expand automation report body inline
    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-automation-report-toggle-rule:verifier"]',
    );
    expect(toggleBtn).not.toBeNull();
    act(() => {
      toggleBtn!.click();
    });
    expect(
      container.querySelector(
        '[data-testid="pr-automation-report-body-rule:verifier"]',
      )?.textContent,
    ).toContain('Full verification transcript line 1');

    // Failing checks auto-expanded
    const checkRows = container.querySelectorAll(
      '[data-testid="pr-decision-check-row"]',
    );
    expect(checkRows.length).toBe(2);
    expect(checkRows[0]?.textContent).toContain('unit-tests');

    // Maintainer actions visible
    expect(
      container.querySelector('[data-testid="pr-decision-review-btn"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-merge-btn"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-dismiss-btn"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-rerun-ci-btn"]'),
    ).not.toBeNull();
  });

  it('renders structured merge-ready verification with assertions, updated time, and expandable full report body', async () => {
    const body =
      'Sandboxed verification: passed\n\nLine 2\nScripted assertions: 8 passed';
    const verification: NonNullable<DaemonGitHubPrDecision['verification']> = {
      status: 'passed',
      reason: 'merge_ready',
      headSha: HEAD_SHA,
      assertionsPassed: 8,
      assertionsFailed: 0,
      assertionsTotal: 8,
      updatedAt: '2026-12-17T02:00:00Z',
      commentId: 'IC_verify',
      isStale: false,
      url: 'https://github.com/org/repo/pull/108#issuecomment-9',
      body,
    };
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse({ automationReports: [] }, { verification }),
    );
    mount();
    await flush();

    const card = container.querySelector(
      '[data-testid="pr-decision-verification"]',
    );
    expect(card?.getAttribute('data-tone')).toBe('success');
    expect(card?.getAttribute('data-stale')).toBe('false');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-status"]')
        ?.textContent,
    ).toContain('Passed');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-reason"]')
        ?.textContent,
    ).toContain('Merge Ready');
    expect(
      container.querySelector(
        '[data-testid="pr-decision-verification-assertions"]',
      )?.textContent,
    ).toContain('8 passed · 0 failed · 8 total');
    expect(
      container.querySelector(
        '[data-testid="pr-decision-verification-updated"]',
      )?.textContent,
    ).toContain('Updated');
    expect(
      container
        .querySelector('[data-testid="pr-decision-verification-open"]')
        ?.getAttribute('href'),
    ).toBe(verification.url);
    expect(
      container.querySelector('[data-testid="pr-decision-verification-body"]'),
    ).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-verification-toggle"]',
    );
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      toggle!.click();
    });
    const bodyEl = container.querySelector(
      '[data-testid="pr-decision-verification-body"]',
    );
    expect(bodyEl?.tagName).toBe('PRE');
    expect(bodyEl?.textContent).toBe(body);
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      toggle!.click();
    });
    expect(
      container.querySelector('[data-testid="pr-decision-verification-body"]'),
    ).toBeNull();
  });

  it('marks stale verification against the current PR head with its old short SHA', async () => {
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse(
        { automationReports: [] },
        {
          verification: {
            status: 'passed',
            reason: 'merge_ready',
            headSha: '1111222233334444',
            assertionsPassed: 3,
            assertionsFailed: 0,
            assertionsTotal: 3,
            updatedAt: '2026-12-17T02:00:00Z',
            isStale: true,
          },
        },
      ),
    );
    mount();
    await flush();

    const card = container.querySelector(
      '[data-testid="pr-decision-verification"]',
    );
    expect(card?.getAttribute('data-stale')).toBe('true');
    expect(card?.getAttribute('data-tone')).toBe('neutral');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-stale"]')
        ?.textContent,
    ).toContain('Stale · built on 1111222');
  });

  it('renders failed verification, truncated body notice, and untrusted body as inert text', async () => {
    const body = 'line1\nline2\n<img src=x onerror="window.__prDecisionXss=4">';
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse(
        { automationReports: [] },
        {
          verification: {
            status: 'failed',
            reason: 'findings',
            headSha: HEAD_SHA,
            updatedAt: '2026-12-17T02:00:00Z',
            isStale: false,
            body,
            bodyTruncated: true,
          },
        },
      ),
    );
    mount();
    await flush();

    const card = container.querySelector(
      '[data-testid="pr-decision-verification"]',
    );
    expect(card?.getAttribute('data-tone')).toBe('danger');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-status"]')
        ?.textContent,
    ).toContain('Failed');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-reason"]')
        ?.textContent,
    ).toContain('Findings');
    expect(
      container.querySelector(
        '[data-testid="pr-decision-verification-assertions"]',
      ),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-decision-verification-toggle"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="pr-decision-verification-body"]')
        ?.textContent,
    ).toBe(body);
    expect(
      container.querySelector(
        '[data-testid="pr-decision-verification-truncated"]',
      )?.textContent,
    ).toContain('Report truncated.');
    expect(container.querySelector('img')).toBeNull();
  });

  it('deduplicates the verify automation report when structured verification has the same source URL', async () => {
    const response = sampleResponse(
      {},
      {
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: HEAD_SHA,
          updatedAt: '2026-12-17T02:00:00Z',
          isStale: false,
          url: 'https://github.com/org/repo/pull/108#issuecomment-5',
        },
      },
    );
    response.automationReports = [
      ...(response.automationReports ?? []),
      {
        id: 'rule:other',
        name: 'Other Check',
        source: 'check_run',
        status: 'passed',
        isStale: false,
      },
    ];
    workspaceJsonRequest.mockResolvedValue(response);
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-verification"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="pr-automation-report-rule:verifier"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-testid="pr-automation-report-rule:other"]',
      ),
    ).not.toBeNull();
  });

  it('demotes passed merge-ready verification to neutral when either head SHA is missing', async () => {
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse(
        { automationReports: [] },
        {
          verification: {
            status: 'passed',
            reason: 'merge_ready',
            updatedAt: '2026-12-17T02:00:00Z',
            isStale: false,
          },
        },
      ),
    );
    mount();
    await flush();

    const card = container.querySelector(
      '[data-testid="pr-decision-verification"]',
    );
    expect(card?.getAttribute('data-tone')).toBe('neutral');
    const reasonPill = container.querySelector(
      '[data-testid="pr-decision-verification-reason"]',
    );
    expect(reasonPill?.className).not.toContain('pillSuccess');
  });

  it('demotes passed merge-ready verification to neutral when the heads differ despite isStale:false', async () => {
    const card = await mountVerificationHeads('b'.repeat(40), HEAD_SHA);
    expect(card?.getAttribute('data-tone')).toBe('neutral');
    expect(card?.getAttribute('data-stale')).toBe('false');
    const reasonPill = container.querySelector(
      '[data-testid="pr-decision-verification-reason"]',
    );
    expect(reasonPill?.textContent).toContain('Merge Ready');
    expect(reasonPill?.className).not.toContain('pillSuccess');
  });

  it('keeps success tone when the verification head differs only by case', async () => {
    const card = await mountVerificationHeads(HEAD_SHA.toUpperCase(), HEAD_SHA);
    expect(card?.getAttribute('data-tone')).toBe('success');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-reason"]')
        ?.className,
    ).toContain('pillSuccess');
  });

  it('keeps success tone when the verification head is a short prefix of the PR head', async () => {
    const card = await mountVerificationHeads(HEAD_SHA.slice(0, 7), HEAD_SHA);
    expect(card?.getAttribute('data-tone')).toBe('success');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-reason"]')
        ?.className,
    ).toContain('pillSuccess');
  });

  it('keeps success tone when the PR head is a short prefix of the verification head', async () => {
    const card = await mountVerificationHeads(HEAD_SHA, HEAD_SHA.slice(0, 7));
    expect(card?.getAttribute('data-tone')).toBe('success');
    expect(
      container.querySelector('[data-testid="pr-decision-verification-reason"]')
        ?.className,
    ).toContain('pillSuccess');
  });

  it('deduplicates a rule-declared sandboxed verification report pointing at a different comment URL', async () => {
    const response = sampleResponse(
      {
        automationReports: [
          {
            id: 'rule:my-verify-bot',
            name: 'PR Verification',
            source: 'bot_comment',
            status: 'inconclusive',
            isStale: false,
            sandboxedVerification: true,
            url: 'https://github.com/org/repo/pull/108#issuecomment-999',
          },
        ],
      },
      {
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: HEAD_SHA,
          updatedAt: '2026-12-17T02:00:00Z',
          isStale: false,
          url: 'https://github.com/org/repo/pull/108#issuecomment-5',
        },
      },
    );
    workspaceJsonRequest.mockResolvedValue(response);
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-verification"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-testid="pr-automation-report-rule:my-verify-bot"]',
      ),
    ).toBeNull();
  });

  it('keeps an unrelated bot report that merely shares this repo’s verify rule id', async () => {
    const response = sampleResponse(
      {
        automationReports: [
          {
            id: 'rule:qwen-triage-verify',
            name: 'Unrelated automation report',
            source: 'bot_comment',
            status: 'blocked',
            isStale: false,
            url: 'https://github.com/org/repo/pull/108#issuecomment-999',
          },
        ],
      },
      {
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: HEAD_SHA,
          updatedAt: '2026-12-17T02:00:00Z',
          isStale: false,
          url: 'https://github.com/org/repo/pull/108#issuecomment-5',
        },
      },
    );
    workspaceJsonRequest.mockResolvedValue(response);
    mount();
    await flush();

    expect(
      container.querySelector(
        '[data-testid="pr-automation-report-rule:qwen-triage-verify"]',
      ),
    ).not.toBeNull();
  });

  it('hides write-only actions for read-only users and keeps label editing for triage users', async () => {
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse({}, { viewerPermission: 'read' }),
    );
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-merge-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-dismiss-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-update-branch-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-rerun-ci-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-close-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-labels-toggle"]'),
    ).toBeNull();
    // Read users can still submit review comments on public PRs
    expect(
      container.querySelector('[data-testid="pr-decision-review-btn"]'),
    ).not.toBeNull();

    // Triage permission gets label editing without merge/close
    act(() => {
      root.unmount();
    });
    container.remove();
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse({}, { viewerPermission: 'triage' }),
    );
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-labels-toggle"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-merge-btn"]'),
    ).toBeNull();
  });

  it('submits rerun-failed-checks with expectedHeadSha and runIds, and triggers refresh + mutation callback', async () => {
    const onDecisionMutated = vi.fn();
    workspaceJsonRequest
      .mockResolvedValueOnce(sampleResponse())
      .mockResolvedValueOnce({
        headSha: HEAD_SHA,
        rerunRunIds: ['901'],
        skippedRunIds: [],
        failedRuns: [],
      })
      .mockResolvedValueOnce(sampleResponse());

    mount({ onDecisionMutated });
    await flush();

    const rerunBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-rerun-ci-btn"]',
    );
    expect(rerunBtn).not.toBeNull();
    await act(async () => {
      rerunBtn!.click();
      await Promise.resolve();
    });
    await flush();

    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/rerun-failed-checks',
      'POST /workspaces/:workspace/github/prs/:number/rerun-failed-checks',
      expect.objectContaining({
        method: 'POST',
        body: { expectedHeadSha: HEAD_SHA, runIds: ['901'] },
      }),
    );
    expect(onDecisionMutated).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="pr-decision-feedback"]')
        ?.textContent,
    ).toContain('1 failed run(s)');
  });

  it('requires two-step confirmation for Close PR and submits state change', async () => {
    const onDecisionLoaded = vi.fn();
    workspaceJsonRequest
      .mockResolvedValueOnce(sampleResponse())
      .mockResolvedValueOnce({
        action: 'close',
        state: 'closed',
        isDraft: false,
      })
      .mockResolvedValueOnce(sampleResponse({}, { state: 'closed' }));

    mount({ onDecisionLoaded });
    await flush();

    const closeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-close-btn"]',
    );
    act(() => {
      closeBtn!.click();
    });
    // First click opens confirm button without firing POST yet
    expect(workspaceJsonRequest).toHaveBeenCalledTimes(1);

    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-close-confirm-btn"]',
    );
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
    await flush();

    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/state',
      'POST /workspaces/:workspace/github/prs/:number/state',
      expect.objectContaining({
        method: 'POST',
        body: { action: 'close' },
      }),
    );
    expect(
      container.querySelector('[data-testid="pr-decision-close-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-close-confirm-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-decision-reopen-btn"]'),
    ).not.toBeNull();
    expect(onDecisionLoaded).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'closed' }),
    );
  });

  it('renders untrusted report and comment text as inert text and localizes review states', async () => {
    const response = sampleResponse();
    response.decision.recentComments = [
      {
        id: 'IC_xss',
        kind: 'issue_comment',
        author: 'mallory',
        createdAt: '2026-12-17T02:00:00Z',
        state: 'CHANGES_REQUESTED',
        bodyExcerpt: '<img src=x onerror="window.__prDecisionXss=1">',
      },
      {
        id: 'IC_unknown',
        kind: 'issue_comment',
        author: 'bob',
        createdAt: '2026-12-17T02:01:00Z',
        state: 'SOME_FUTURE_STATE',
        bodyExcerpt: '<script>window.__prDecisionXss=2</script>',
      },
    ];
    response.automationReports = response.automationReports?.map((report) => ({
      ...report,
      body: '<img src=x onerror="window.__prDecisionXss=3">',
    }));
    workspaceJsonRequest.mockResolvedValue(response);

    mount({ language: 'zh-CN' });
    await flush();

    const reportToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-automation-report-toggle-rule:verifier"]',
    );
    act(() => {
      reportToggle!.click();
    });
    const discussionToggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-discussion-toggle"]',
    );
    act(() => {
      discussionToggle!.click();
    });

    const reportBody = container.querySelector(
      '[data-testid="pr-automation-report-body-rule:verifier"]',
    );
    expect(reportBody?.textContent).toContain(
      '<img src=x onerror="window.__prDecisionXss=3">',
    );
    const text = container.textContent ?? '';
    expect(text).toContain('<img src=x onerror="window.__prDecisionXss=1">');
    expect(text).toContain('<script>window.__prDecisionXss=2</script>');
    expect(text).toContain('已要求修改');
    expect(text).toContain('· SOME_FUTURE_STATE');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(
      (window as unknown as { __prDecisionXss?: unknown }).__prDecisionXss,
    ).toBeUndefined();
  });

  it('uses the blocking-review truncation flag only for the blocking count', async () => {
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse({}, { approvedByTruncated: true }),
    );
    mount();
    await flush();
    const pill = () =>
      container.querySelector('[data-testid="pr-decision-blocking-reviews"]')
        ?.textContent;
    expect(pill()).toContain('1 blocking review(s)');
    expect(pill()).not.toContain('1+');

    act(() => {
      root.unmount();
    });
    container.remove();
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse({}, { blockingReviewsTruncated: true }),
    );
    mount();
    await flush();
    expect(pill()).toContain('1+ blocking review(s)');
  });

  it('surfaces refresh failures while keeping the previous decision visible', async () => {
    workspaceJsonRequest
      .mockResolvedValueOnce(sampleResponse())
      .mockRejectedValueOnce(new Error('network down'));
    mount();
    await flush();

    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-refresh"]',
    );
    await act(async () => {
      refreshBtn!.click();
      await Promise.resolve();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-refresh-error"]')
        ?.textContent,
    ).toContain('network down');
    expect(
      container.querySelector('[data-testid="pr-decision-merge-gate"]'),
    ).not.toBeNull();
  });

  it('shows rerun failures as errors instead of success', async () => {
    const onDecisionMutated = vi.fn();
    workspaceJsonRequest
      .mockResolvedValueOnce(sampleResponse())
      .mockResolvedValueOnce({
        headSha: HEAD_SHA,
        rerunRunIds: [],
        skippedRunIds: [],
        failedRuns: [{ runId: '901', message: 'permission denied' }],
      })
      .mockResolvedValueOnce(sampleResponse());

    mount({ onDecisionMutated });
    await flush();

    const rerunBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-decision-rerun-ci-btn"]',
    );
    await act(async () => {
      rerunBtn!.click();
      await Promise.resolve();
    });
    await flush();

    const feedback = container.querySelector(
      '[data-testid="pr-decision-feedback"]',
    );
    expect(feedback?.getAttribute('role')).toBe('alert');
    expect(feedback?.textContent).toContain('Failed to rerun 1 run(s).');
    expect(feedback?.textContent).toContain('permission denied');
    expect(onDecisionMutated).toHaveBeenCalledTimes(1);
  });

  it('hides update-branch when the decision has no head SHA', async () => {
    workspaceJsonRequest.mockResolvedValue(
      sampleResponse({}, { headSha: undefined }),
    );
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-update-branch-btn"]'),
    ).toBeNull();
  });

  it('renders Chinese UI strings when language is zh-CN', async () => {
    workspaceJsonRequest.mockResolvedValue(sampleResponse());
    mount({ language: 'zh-CN' });
    await flush();

    expect(
      container.querySelector('[data-testid="pr-decision-permission"]')
        ?.textContent,
    ).toContain('维护者');
    expect(
      container.querySelector('[data-testid="pr-decision-merge-gate"]')
        ?.textContent,
    ).toContain('落后主分支');
    expect(
      container.querySelector('[data-testid="pr-decision-review-btn"]')
        ?.textContent,
    ).toContain('提交评审');
  });
});
