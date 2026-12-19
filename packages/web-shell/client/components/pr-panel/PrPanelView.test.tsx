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
  DaemonGitHubPullRequestFiles,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type {
  PrCreateCommentResult,
  PrDiscussionResponse,
} from './pr-discussion-types.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const NOW_SECONDS = 1_800_000_000;
const PR_URL = 'https://github.com/org/repo/pull/108';

const {
  workspaceGitHubPullRequestFiles,
  workspaceJsonRequest,
  workspaceMockState,
  workspaceClient,
} = vi.hoisted(() => {
  const workspaceGitHubPullRequestFiles = vi.fn();
  const workspaceJsonRequest = vi.fn();
  const workspaceMockState = {
    features: ['workspace_github_pr_decision', 'workspace_github_pr_actions'],
  };
  const workspaceClient = {
    workspaceByCwd: () => ({ workspaceGitHubPullRequestFiles }),
    workspaceJsonRequest,
  };
  return {
    workspaceGitHubPullRequestFiles,
    workspaceJsonRequest,
    workspaceMockState,
    workspaceClient,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: workspaceClient,
    capabilities: { features: workspaceMockState.features },
  }),
}));

const { PrPanelView } = await import('./PrPanelView');
import type { PrPanelViewProps } from './PrPanelView';

let container: HTMLDivElement;
let root: Root;

function sampleDecision(
  overrides: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecision {
  return {
    viewerPermission: 'maintain',
    viewerLogin: 'maintainer-a',
    viewerCanMergeAsAdmin: false,
    number: 108,
    url: PR_URL,
    title: 'feat(web-shell): right-panel PR view',
    state: 'open',
    isDraft: false,
    author: 'octocat',
    headSha: HEAD_SHA,
    headRefName: 'feat/pr-panel',
    baseRefName: 'main',
    isCrossRepository: false,
    additions: 162,
    deletions: 41,
    changedFiles: 4,
    updatedAt: new Date((NOW_SECONDS - 300) * 1000).toISOString(),
    labels: [{ name: 'enhancement', color: 'a2eeef' }],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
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
          detailsUrl: 'javascript:alert(1)',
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
        bodyExcerpt: 'Add a test',
      },
    ],
    unresolvedReviewThreads: 1,
    bodyExcerpt: 'Summary excerpt from decision.',
    recentComments: [
      {
        id: 'IC_FALLBACK',
        kind: 'issue_comment',
        author: 'bob',
        createdAt: new Date((NOW_SECONDS - 180) * 1000).toISOString(),
        bodyExcerpt: 'Fallback recent comment.',
      },
    ],
    ...overrides,
  };
}

function sampleDecisionResponse(
  overrides: Partial<DaemonGitHubPrDecisionResponse> = {},
  decisionOverrides: Partial<DaemonGitHubPrDecision> = {},
): DaemonGitHubPrDecisionResponse {
  return {
    v: 1,
    workspaceCwd: '/repo',
    fetchedAt: NOW_SECONDS * 1000,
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
        url: `${PR_URL}#issuecomment-5`,
        body: 'Verification **report** body.',
      },
    ],
    ...overrides,
  };
}

function sampleFilesPayload(
  overrides: Partial<DaemonGitHubPullRequestFiles> = {},
): DaemonGitHubPullRequestFiles {
  return {
    v: 1,
    workspaceCwd: '/repo',
    available: true,
    files: [
      { path: 'packages/web-shell/new-file.ts', additions: 120, deletions: 0 },
      { path: 'packages/web-shell/modified.ts', additions: 42, deletions: 6 },
      { path: 'packages/web-shell/deleted.ts', additions: 0, deletions: 35 },
    ],
    hiddenCount: 0,
    additions: 162,
    deletions: 41,
    headSha: HEAD_SHA,
    ...overrides,
  };
}

function sampleDiscussionResponse(
  overrides: Partial<PrDiscussionResponse['discussion']> = {},
): PrDiscussionResponse {
  return {
    v: 1,
    workspaceCwd: '/repo',
    fetchedAt: NOW_SECONDS * 1000,
    discussion: {
      number: 108,
      url: PR_URL,
      title: 'feat(web-shell): right-panel PR view',
      author: 'octocat',
      createdAt: new Date((NOW_SECONDS - 3600) * 1000).toISOString(),
      body: 'Full S2 markdown body.',
      comments: [
        {
          id: 'IC_NEW',
          kind: 'issue_comment',
          author: 'alice',
          createdAt: new Date((NOW_SECONDS - 600) * 1000).toISOString(),
          body: 'Newest S2 comment.',
          url: `${PR_URL}#issuecomment-200`,
        },
      ],
      commentsHasMore: true,
      commentsBeforeCursor: 'cursor-1',
      reviewThreads: [],
      ...overrides,
    },
  };
}

function mount(
  props: Partial<PrPanelViewProps> = {},
  language: WebShellLanguage = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <PrPanelView
          workspaceCwd="/repo"
          prNumber={108}
          prUrl={PR_URL}
          repo="org/repo"
          now={NOW_SECONDS}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  workspaceGitHubPullRequestFiles.mockReset();
  workspaceJsonRequest.mockReset();
  workspaceMockState.features = [
    'workspace_github_pr_decision',
    'workspace_github_pr_actions',
  ];
  vi.restoreAllMocks();
});

describe('PrPanelView', () => {
  it('loads decision metadata without fetching files on Summary, then lazy-loads files only on Changes tab', async () => {
    const onMetadataLoaded = vi.fn();
    const onAddToChatText = vi.fn();
    workspaceJsonRequest.mockResolvedValue(sampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      sampleFilesPayload({ hiddenCount: 5 }),
    );

    mount({ onMetadataLoaded, onAddToChatText });
    await flush();

    // Must NEVER fetch changed files while on Summary tab
    expect(workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();

    expect(onMetadataLoaded).toHaveBeenCalledWith({
      title: 'feat(web-shell): right-panel PR view',
      state: 'open',
      isDraft: false,
      checks: 'failing',
    });

    expect(
      container.querySelector('[data-testid="pr-panel-changes-diff-badge"]')
        ?.textContent,
    ).toContain('+162−41');
    expect(
      container.querySelector('[data-testid="pr-panel-merge-gate"]')
        ?.textContent,
    ).toContain('Ready to merge');

    // Refresh on Summary still does NOT fetch files
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-panel-refresh"]')!
        .click();
    });
    await flush();
    expect(workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();

    // Switch to Changes tab -> lazy-loads files once
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-tab-changes"]',
        )!
        .click();
    });
    await flush();

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      108,
      undefined,
      undefined,
      'org/repo',
    );
    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(3);
    expect(
      container.querySelector('[data-testid="pr-panel-files-truncated"]')
        ?.textContent,
    ).toContain('+5 more files');

    // Filter files and add one to chat
    const filterInput = container.querySelector<HTMLInputElement>(
      '[data-testid="pr-panel-file-filter"]',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(filterInput, 'modified.ts');
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(1);

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-file-add-to-chat"]',
        )!
        .click();
    });
    expect(onAddToChatText).toHaveBeenCalledWith(
      'PR #108 changed file: `packages/web-shell/modified.ts` (+42 / -6)',
    );

    // Refresh while on Changes tab re-fetches files
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-panel-refresh"]')!
        .click();
    });
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
  });

  it('expands checks list (filtering unsafe log URLs), renders automation report add-to-chat, and copies PR link', async () => {
    const onAddToChatText = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    workspaceJsonRequest.mockResolvedValue(sampleDecisionResponse());
    mount({ onAddToChatText });
    await flush();

    // Checks collapsed initially
    expect(
      container.querySelector('[data-testid="pr-panel-checks-list"]'),
    ).toBeNull();

    // Toggle checks open
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-checks-toggle"]',
        )!
        .click();
    });
    const rows = container.querySelectorAll(
      '[data-testid="pr-panel-check-row"]',
    );
    expect(rows).toHaveLength(2);
    // Failing check sorted first with valid Logs link; second check's javascript: URL suppressed
    expect(rows[0]?.textContent).toContain('unit-tests');
    expect(rows[0]?.querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/org/repo/actions/runs/901/job/11',
    );
    expect(rows[1]?.textContent).toContain('lint');
    expect(rows[1]?.querySelector('a')).toBeNull();

    // Expand automation report body and trigger Add to chat
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-report-toggle-rule:verifier"]',
        )!
        .click();
    });
    expect(
      container.querySelector(
        '[data-testid="pr-panel-report-body-rule:verifier"] strong',
      )?.textContent,
    ).toBe('report');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-report-add-to-chat-rule:verifier"]',
        )!
        .click();
    });
    expect(onAddToChatText).toHaveBeenCalledTimes(1);
    expect(onAddToChatText.mock.calls[0]?.[0]).toContain('Sandbox Verifier');

    // Copy PR link
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-panel-copy-link"]')!
        .click();
    });
    await flush();
    expect(writeText).toHaveBeenCalledWith(PR_URL);
  });

  it('wires S2 discussion fetch, load older comments deduplication, and inline comment append', async () => {
    workspaceJsonRequest.mockResolvedValue(sampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(sampleDiscussionResponse())
      .mockResolvedValueOnce(
        sampleDiscussionResponse({
          comments: [
            {
              id: 'IC_OLD',
              kind: 'issue_comment',
              author: 'carol',
              createdAt: new Date((NOW_SECONDS - 2400) * 1000).toISOString(),
              body: 'Older historical comment.',
            },
            {
              id: 'IC_NEW',
              kind: 'issue_comment',
              author: 'alice',
              createdAt: new Date((NOW_SECONDS - 600) * 1000).toISOString(),
              body: 'Newest S2 comment.',
            },
          ],
          commentsHasMore: false,
          commentsBeforeCursor: undefined,
        }),
      );
    const createComment = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      prNumber: 108,
      comment: {
        id: 'IC_POSTED',
        author: 'maintainer-a',
        createdAt: new Date(NOW_SECONDS * 1000).toISOString(),
        body: 'Ship it!',
        url: `${PR_URL}#issuecomment-999`,
      },
    } satisfies PrCreateCommentResult);
    const onDecisionMutated = vi.fn();

    mount({
      discussionSupported: true,
      fetchDiscussion,
      createComment,
      onDecisionMutated,
    });
    await flush();

    expect(fetchDiscussion).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="pr-discussion-body"]')
        ?.textContent,
    ).toContain('Full S2 markdown body.');
    expect(
      container.querySelector('[data-testid="pr-discussion-comment-IC_NEW"]'),
    ).not.toBeNull();

    // Load older comments merges and deduplicates IC_NEW
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-discussion-load-older"]',
        )!
        .click();
    });
    await flush();

    expect(fetchDiscussion).toHaveBeenCalledWith(
      expect.objectContaining({ before: 'cursor-1' }),
    );
    expect(
      container.querySelectorAll('[data-testid^="pr-discussion-comment-"]'),
    ).toHaveLength(2);
    expect(
      container.querySelector('[data-testid="pr-discussion-comment-IC_OLD"]'),
    ).not.toBeNull();

    // Post inline comment -> immediately appends to timeline
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-discussion-composer-input"]',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, 'Ship it!');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-discussion-composer-submit"]',
        )!
        .click();
    });
    await flush();

    expect(createComment).toHaveBeenCalledWith('Ship it!');
    expect(
      container.querySelector('[data-testid="pr-discussion-comment-IC_POSTED"]')
        ?.textContent,
    ).toContain('Ship it!');
    expect(onDecisionMutated).toHaveBeenCalledTimes(1);
  });

  it('respects viewer permissions, shows Mark ready on draft PRs, and handles overflow menu close confirmation', async () => {
    // 1. Draft PR shows Mark ready primary button instead of Merge
    workspaceJsonRequest.mockResolvedValue(
      sampleDecisionResponse({}, { state: 'draft', isDraft: true }),
    );
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-panel-merge-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-panel-mark-ready-btn"]'),
    ).not.toBeNull();

    // 2. Read-only user hides Merge and overflow menu while keeping Review
    act(() => root.unmount());
    container.remove();
    workspaceJsonRequest.mockResolvedValue(
      sampleDecisionResponse({}, { viewerPermission: 'read' }),
    );
    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-panel-review-btn"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-panel-merge-btn"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-panel-overflow-trigger"]'),
    ).toBeNull();

    // 3. Maintainer opens overflow menu -> Close PR triggers inline 2-step confirmation bar
    act(() => root.unmount());
    container.remove();
    workspaceJsonRequest
      .mockResolvedValueOnce(sampleDecisionResponse())
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        action: 'close',
        state: 'closed',
        isDraft: false,
      })
      .mockResolvedValueOnce(sampleDecisionResponse({}, { state: 'closed' }));
    mount();
    await flush();

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-overflow-trigger"]',
    )!;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
        }),
      );
    });
    await flush();

    const closeMenuItem = document.body.querySelector<HTMLElement>(
      '[data-testid="pr-panel-menu-close-pr"]',
    );
    expect(closeMenuItem).not.toBeNull();
    await act(async () => {
      closeMenuItem!.click();
    });
    await flush();

    const confirmBar = container.querySelector(
      '[data-testid="pr-panel-close-confirm-bar"]',
    );
    expect(confirmBar?.textContent).toContain('Close pull request #108?');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-close-confirm-btn"]',
        )!
        .click();
    });
    await flush();

    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/state?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/state',
      expect.objectContaining({
        method: 'POST',
        body: { action: 'close' },
      }),
    );
    expect(
      container.querySelector('[data-testid="pr-panel-feedback"]')?.textContent,
    ).toContain('PR state updated.');
  });

  it('opens reused Review dialog, supports triage label editing, reruns failed CI, and handles Changes error retry', async () => {
    workspaceJsonRequest
      .mockResolvedValueOnce(sampleDecisionResponse())
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        rerunRunIds: ['901'],
        skippedRunIds: [],
        failedRuns: [],
      })
      .mockResolvedValueOnce(sampleDecisionResponse());

    mount();
    await flush();

    // Fallback discussion from decision excerpt is shown when discussionSupported is false
    expect(
      container.querySelector('[data-testid="pr-discussion-body"]')
        ?.textContent,
    ).toContain('Summary excerpt from decision.');
    expect(
      container.querySelector(
        '[data-testid="pr-discussion-comment-IC_FALLBACK"]',
      )?.textContent,
    ).toContain('Fallback recent comment.');

    // Primary Review button opens existing SubmitPrReviewDialog
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-review-btn"]',
        )!
        .click();
    });
    await flush();
    expect(document.body.textContent).toContain('Review PR #108');

    // Close dialog via Escape and rerun failed CI from expanded checks panel
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flush();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-checks-toggle"]',
        )!
        .click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-checks-rerun-ci"]',
        )!
        .click();
    });
    await flush();

    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/rerun-failed-checks?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/rerun-failed-checks',
      expect.objectContaining({
        method: 'POST',
        body: {
          expectedHeadSha: HEAD_SHA,
          runIds: ['901'],
        },
      }),
    );

    // Changes tab error + retry
    workspaceGitHubPullRequestFiles
      .mockRejectedValueOnce({ body: { error: 'rate limit exceeded' } })
      .mockResolvedValueOnce(sampleFilesPayload());
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-tab-changes"]',
        )!
        .click();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="pr-panel-files-error"]')
        ?.textContent,
    ).toContain('rate limit exceeded');

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-files-retry"]',
        )!
        .click();
    });
    await flush();

    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(3);
  });

  it('allows triage users to open Edit labels from overflow menu without Merge/Close', async () => {
    workspaceJsonRequest
      .mockResolvedValueOnce(
        sampleDecisionResponse({}, { viewerPermission: 'triage' }),
      )
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        labels: [{ name: 'enhancement' }, { name: 'bug' }],
      })
      .mockResolvedValueOnce(
        sampleDecisionResponse(
          {},
          {
            viewerPermission: 'triage',
            labels: [{ name: 'enhancement' }, { name: 'bug' }],
          },
        ),
      );

    mount();
    await flush();

    expect(
      container.querySelector('[data-testid="pr-panel-merge-btn"]'),
    ).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-overflow-trigger"]',
    )!;
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();

    expect(
      document.body.querySelector('[data-testid="pr-panel-menu-close-pr"]'),
    ).toBeNull();
    const editLabelsItem = document.body.querySelector<HTMLElement>(
      '[data-testid="pr-panel-menu-edit-labels"]',
    );
    expect(editLabelsItem).not.toBeNull();
    await act(async () => {
      editLabelsItem!.click();
    });
    await flush();

    const labelInput = container.querySelector<HTMLInputElement>(
      '[data-testid="pr-panel-label-input"]',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(labelInput, 'bug');
      labelInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pr-panel-label-add"]')!
        .click();
    });
    await flush();

    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/labels?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/labels',
      expect.objectContaining({
        method: 'POST',
        body: { add: ['bug'] },
      }),
    );
  });

  it('shows unsupported notice when decision capability is absent while keeping Changes tab functional', async () => {
    workspaceMockState.features = [];
    workspaceGitHubPullRequestFiles.mockResolvedValue(sampleFilesPayload());

    mount({ initialTitle: 'Legacy Daemon PR' });
    await flush();

    expect(
      container.querySelector('[data-testid="pr-panel-decision-unsupported"]'),
    ).not.toBeNull();
    expect(workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-tab-changes"]',
        )!
        .click();
    });
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(3);
  });

  it('forwards explicit repo selector to both decision and lazy-loaded files requests', async () => {
    workspaceJsonRequest.mockResolvedValueOnce(sampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValueOnce(sampleFilesPayload());

    mount({
      repo: 'OtherOrg/other-repo',
      gitCwd: '/repo/wt',
      gitSessionId: 'sess-x',
    });
    await flush();

    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      expect.stringContaining('repo=OtherOrg%2Fother-repo'),
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.anything(),
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-panel-tab-changes"]',
        )!
        .click();
    });
    await flush();

    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      108,
      '/repo/wt',
      'sess-x',
      'OtherOrg/other-repo',
    );
  });
});
