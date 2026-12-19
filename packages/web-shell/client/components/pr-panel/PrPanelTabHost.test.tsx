// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
  WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
  type DaemonGitHubPrDecisionResponse,
  type DaemonGitHubPrDiscussionResponse,
  type DaemonWorkspacePrCreateCommentResult,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { PrChatInsertContext, type PrChatInserter } from './pr-link';
import { PrPanelTabHost, PrPanelTabIcon } from './PrPanelTabHost';
import type { PrPanelTabData } from './pr-tab-persistence';
import {
  PrPanelTabMetaContext,
  type PrPanelTabMetaUpdater,
} from './use-pr-panel-integration';

const mockWorkspaceJsonRequest = vi.fn();
const mockWorkspaceGitHubPullRequestFiles = vi.fn();
const mockClient = {
  workspaceJsonRequest: mockWorkspaceJsonRequest,
  workspaceByCwd: () => ({
    workspaceGitHubPullRequestFiles: mockWorkspaceGitHubPullRequestFiles,
  }),
};
const mockFeaturesRef = {
  current: [
    WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
    WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
    WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
  ] as string[],
};

afterEach(cleanup);

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: mockClient,
    capabilities: {
      features: mockFeaturesRef.current,
    },
  }),
}));

const BASE_TAB: PrPanelTabData = {
  id: 'pr:qwenlm/qwen-code#21419',
  kind: 'pr',
  title: '#21419',
  workspaceCwd: '/repo/project',
  prNumber: 21419,
  prUrl: 'https://github.com/QwenLM/qwen-code/pull/21419',
  repo: 'QwenLM/qwen-code',
  gitCwd: '/repo/worktree',
  gitSessionId: 'sess-1',
};

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

const DECISION_RESPONSE: DaemonGitHubPrDecisionResponse = {
  v: 1,
  workspaceCwd: '/repo/project',
  fetchedAt: 1_760_000_000_000,
  decision: {
    viewerPermission: 'maintain',
    viewerLogin: 'wenshao',
    viewerCanMergeAsAdmin: false,
    number: 21419,
    url: 'https://github.com/QwenLM/qwen-code/pull/21419',
    title: 'test(core): tolerate fallback binary',
    state: 'open',
    isDraft: false,
    author: 'wenshao',
    headRefName: 'fix/fallback',
    baseRefName: 'main',
    headSha: HEAD_SHA,
    isCrossRepository: false,
    additions: 11,
    deletions: 7,
    changedFiles: 1,
    updatedAt: '2026-12-19T00:00:00Z',
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    reviewDecision: 'approved',
    checks: {
      overall: 'passing',
      totalCount: 1,
      passingCount: 1,
      failingCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      items: [],
      truncated: false,
    },
    approvedBy: ['reviewer'],
    approvedByTotal: 1,
    blockingReviews: [],
    blockingReviewsTruncated: false,
    unresolvedReviewThreads: 0,
    labels: [],
    recentComments: [
      {
        id: 'fallback-1',
        kind: 'issue_comment',
        author: 'bot',
        createdAt: '2026-12-19T00:00:00Z',
        bodyExcerpt: 'Fallback excerpt only',
      },
    ],
    bodyExcerpt: 'Fallback body excerpt',
  },
  automationReports: [
    {
      id: 'verify-1',
      name: 'Sandboxed Verify',
      source: 'bot_comment',
      status: 'passed',
      rawStatus: 'passed',
      verdict: 'merge-ready',
      summary: 'All 283 tests passed.',
      headSha: HEAD_SHA,
      currentHeadSha: HEAD_SHA,
      isStale: false,
      url: 'https://github.com/QwenLM/qwen-code/pull/21419#issuecomment-77',
    },
  ],
};

const DISCUSSION_RESPONSE: DaemonGitHubPrDiscussionResponse = {
  v: 1,
  workspaceCwd: '/repo/project',
  fetchedAt: 1_760_000_000_000,
  discussion: {
    number: 21419,
    url: 'https://github.com/QwenLM/qwen-code/pull/21419',
    title: 'test(core): tolerate fallback binary',
    author: 'wenshao',
    createdAt: '2026-12-19T00:00:00Z',
    headSha: 'abcdef1234567890',
    body: 'Full PR markdown description',
    comments: [
      {
        id: 'ic-100',
        kind: 'issue_comment',
        author: 'qwen-code-review-bot',
        createdAt: '2026-12-19T01:00:00Z',
        body: 'Looks solid and deterministic.',
        url: 'https://github.com/QwenLM/qwen-code/pull/21419#issuecomment-100',
      },
    ],
    commentsHasMore: false,
    reviewThreads: [],
  },
};

const CREATED_COMMENT: DaemonWorkspacePrCreateCommentResult = {
  v: 1,
  workspaceCwd: '/repo/project',
  prNumber: 21419,
  comment: {
    id: 'ic-200',
    author: 'wenshao',
    createdAt: '2026-12-19T02:00:00Z',
    body: 'Thanks for the review!',
    url: 'https://github.com/QwenLM/qwen-code/pull/21419#issuecomment-200',
  },
};

describe('PrPanelTabHost', () => {
  beforeEach(() => {
    mockWorkspaceJsonRequest.mockReset();
    mockWorkspaceGitHubPullRequestFiles.mockReset();
    mockFeaturesRef.current = [
      WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
      WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
      WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
    ];
  });

  it('wires SDK discussion fetch, comment creation, metadata sync, and Add to chat formatters', async () => {
    const insertChatText = vi.fn<PrChatInserter>();
    const updateTabMeta = vi.fn<PrPanelTabMetaUpdater>();
    const onDecisionMutated = vi.fn();

    mockWorkspaceJsonRequest.mockImplementation(
      async (_ws: string, path: string, route: string) => {
        if (route.includes('/decision')) return DECISION_RESPONSE;
        if (route.includes('/discussion')) return DISCUSSION_RESPONSE;
        if (route.includes('/comments')) return CREATED_COMMENT;
        throw new Error(`Unexpected request: ${route} ${path}`);
      },
    );
    mockWorkspaceGitHubPullRequestFiles.mockResolvedValue({
      available: true,
      number: 21419,
      headSha: 'abcdef1234567890',
      additions: 11,
      deletions: 7,
      files: [
        { path: 'packages/core/src/a.test.ts', additions: 11, deletions: 7 },
      ],
      hiddenCount: 0,
    });

    render(
      <I18nProvider initialLanguage="en">
        <PrChatInsertContext.Provider value={insertChatText}>
          <PrPanelTabMetaContext.Provider value={updateTabMeta}>
            <PrPanelTabHost
              tab={BASE_TAB}
              onDecisionMutated={onDecisionMutated}
            />
          </PrPanelTabMetaContext.Provider>
        </PrChatInsertContext.Provider>
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Looks solid and deterministic.')).toBeTruthy();
    });

    expect(updateTabMeta).toHaveBeenCalledWith('pr:qwenlm/qwen-code#21419', {
      title: 'test(core): tolerate fallback binary',
      state: 'open',
      isDraft: false,
      checks: 'passing',
    });

    const discussionCall = mockWorkspaceJsonRequest.mock.calls.find(
      (call) =>
        call[2] === 'GET /workspaces/:workspace/github/prs/:number/discussion',
    );
    expect(discussionCall?.[1]).toContain('repo=QwenLM%2Fqwen-code');
    expect(discussionCall?.[1]).toContain('cwd=%2Frepo%2Fworktree');
    expect(discussionCall?.[1]).toContain('sessionId=sess-1');

    fireEvent.click(screen.getByTestId('pr-panel-report-add-to-chat-verify-1'));
    expect(insertChatText).toHaveBeenCalledWith(
      expect.stringContaining(
        'PR #21419 — Sandboxed Verify (passed · merge-ready · abcdef1)',
      ),
    );

    const textarea = screen.getByTestId('pr-discussion-composer-input');
    fireEvent.change(textarea, { target: { value: 'Thanks for the review!' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('pr-discussion-composer-submit'));
    });

    await waitFor(() => {
      expect(screen.getByText('Thanks for the review!')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('pr-panel-tab-changes'));
    await waitFor(() => {
      expect(mockWorkspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
        21419,
        '/repo/worktree',
        'sess-1',
        'QwenLM/qwen-code',
      );
    });
    fireEvent.click(screen.getByTestId('pr-panel-file-add-to-chat'));
    expect(insertChatText).toHaveBeenLastCalledWith(
      'PR #21419 — `packages/core/src/a.test.ts` (+11 -7) — https://github.com/QwenLM/qwen-code/pull/21419\n\n',
    );
  });

  it('falls back to decision excerpts when daemon lacks workspace_github_pr_discussion', async () => {
    mockFeaturesRef.current = [WORKSPACE_GITHUB_PR_DECISION_CAPABILITY];
    mockWorkspaceJsonRequest.mockResolvedValue(DECISION_RESPONSE);

    render(
      <I18nProvider initialLanguage="en">
        <PrPanelTabHost tab={BASE_TAB} />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Fallback excerpt only')).toBeTruthy();
    });
    const discussionCalls = mockWorkspaceJsonRequest.mock.calls.filter(
      (call) =>
        call[2] === 'GET /workspaces/:workspace/github/prs/:number/discussion',
    );
    expect(discussionCalls).toHaveLength(0);
  });

  it('renders distinct state icons for open, draft, merged, and closed PR tabs', () => {
    for (const state of [
      'open',
      'draft',
      'merged',
      'closed',
      undefined,
    ] as const) {
      const { container, unmount } = render(
        <PrPanelTabIcon state={state} className="tab-icon" />,
      );
      expect(container.querySelector('svg.tab-icon')).toBeTruthy();
      unmount();
    }
  });
});
