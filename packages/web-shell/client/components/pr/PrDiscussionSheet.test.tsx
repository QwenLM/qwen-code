// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { DaemonGitHubPullRequestDiscussion } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { PrDiscussionSheet } from './PrDiscussionSheet';
import {
  parseInspectableGitHubPr,
  selectInitialPrDiscussionTab,
} from './pr-discussion-utils';

const mockState = vi.hoisted(() => ({
  isMobile: false,
  openExternalLink: vi.fn(() => false),
}));

vi.mock('../../hooks/useIsLargeScreen', () => ({
  useIsLargeScreen: () => mockState.isMobile,
}));

vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => mockState.openExternalLink,
}));

function makeDiscussion(
  overrides: Partial<DaemonGitHubPullRequestDiscussion> = {},
): DaemonGitHubPullRequestDiscussion {
  return {
    number: 42,
    title: 'Implement PR discussion sheet',
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    headSha: '16cf5e301053',
    reviewDecision: 'changes_requested',
    observedAt: '2026-12-13T05:00:00Z',
    verificationReport: {
      id: 'IC_verify_1',
      url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
      createdAt: '2026-12-13T04:50:00Z',
      author: 'github-actions',
      status: 'failed',
      reason: 'findings',
      headSha: '16cf5e301053',
      matchesHead: true,
      assertionsSummary: 'Scripted assertions: 5 passed · 1 failed · 6 total',
      targetedGatesSummary: 'Targeted gates: typecheck passed',
      flakinessGateSummary: 'Flakiness gate: 3/3 stable',
      summaryMarkdown: '中文摘要：发现 1 项安全回归。',
      findingsMarkdown: '## Findings\n- F1: Missing allowlist check.',
      truncated: false,
    },
    unresolvedThreads: [
      {
        id: 'PRRT_1',
        path: 'packages/cli/src/serve/routes/workspace-github-prs.ts',
        line: 512,
        isOutdated: false,
        severity: 'critical',
        url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
        commentCount: 2,
        firstComment: {
          id: 'PRRC_1',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r1',
          createdAt: '2026-12-13T04:10:00Z',
          author: 'reviewer',
          body: '<!-- qwen-review critical -->\nPlease assert generationGuard after await.',
          truncated: false,
        },
        latestComment: {
          id: 'PRRC_2',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#discussion_r2',
          createdAt: '2026-12-13T04:20:00Z',
          author: 'author',
          body: 'Will add right away.',
          truncated: false,
        },
      },
    ],
    totalUnresolvedThreads: 1,
    unresolvedThreadsTruncated: false,
    recentComments: [
      {
        id: 'IC_2',
        kind: 'review',
        reviewState: 'CHANGES_REQUESTED',
        author: 'reviewer',
        createdAt: '2026-12-13T04:30:00Z',
        url: 'https://github.com/QwenLM/qwen-code/pull/42#pullrequestreview-1',
        excerpt: 'One critical item remaining',
        body: 'One critical item remaining <script>window.__xss=1</script>',
        truncated: false,
      },
    ],
    recentCommentsTruncated: false,
    ...overrides,
  };
}

function renderSheet(
  props: Partial<Parameters<typeof PrDiscussionSheet>[0]> = {},
) {
  const portalRoot = document.createElement('div');
  document.body.appendChild(portalRoot);
  return render(
    <I18nProvider language="en">
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <PrDiscussionSheet
          open={true}
          onOpenChange={vi.fn()}
          prNumber={42}
          prUrl="https://github.com/QwenLM/qwen-code/pull/42"
          loading={false}
          discussion={makeDiscussion()}
          {...props}
        />
      </WebShellPortalRootContext.Provider>
    </I18nProvider>,
  );
}

describe('pr-discussion-utils', () => {
  it('parses github.com and Enterprise PR URLs and rejects invalid or port-qualified URLs', () => {
    expect(
      parseInspectableGitHubPr({
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
      }),
    ).toEqual({
      number: 42,
      repo: 'QwenLM/qwen-code',
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
    });
    expect(
      parseInspectableGitHubPr({
        number: 7,
        url: 'https://ghe.example.com/org/repo/pull/7',
      }),
    ).toEqual({
      number: 7,
      repo: 'ghe.example.com/org/repo',
      url: 'https://ghe.example.com/org/repo/pull/7',
    });
    expect(
      parseInspectableGitHubPr({
        number: 7,
        url: 'https://ghe.example.com:8443/org/repo/pull/7',
      }),
    ).toBeNull();
    expect(
      parseInspectableGitHubPr({
        number: 7,
        url: 'javascript:alert(1)',
      }),
    ).toBeNull();
  });

  it('selects initial tab by priority: failed current-HEAD verification > unresolved threads > non-passing verification > comments', () => {
    expect(selectInitialPrDiscussionTab(makeDiscussion())).toBe('verification');

    expect(
      selectInitialPrDiscussionTab(
        makeDiscussion({
          verificationReport: {
            ...makeDiscussion().verificationReport!,
            status: 'passed',
            reason: 'merge_ready',
          },
        }),
      ),
    ).toBe('threads');

    expect(
      selectInitialPrDiscussionTab(
        makeDiscussion({
          verificationReport: {
            ...makeDiscussion().verificationReport!,
            status: 'failed',
            matchesHead: false,
          },
        }),
      ),
    ).toBe('threads');

    expect(
      selectInitialPrDiscussionTab(
        makeDiscussion({
          unresolvedThreads: [],
          totalUnresolvedThreads: 0,
          verificationReport: {
            ...makeDiscussion().verificationReport!,
            status: 'passed_with_findings',
            matchesHead: true,
          },
        }),
      ),
    ).toBe('verification');

    expect(
      selectInitialPrDiscussionTab(
        makeDiscussion({
          unresolvedThreads: [],
          totalUnresolvedThreads: 0,
          verificationReport: {
            ...makeDiscussion().verificationReport!,
            status: 'passed',
            reason: 'merge_ready',
          },
        }),
      ),
    ).toBe('comments');
  });
});

describe('PrDiscussionSheet', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });
  beforeEach(() => {
    mockState.isMobile = false;
    mockState.openExternalLink.mockClear();
  });

  it('renders verification report by default when current HEAD verification failed, switches across all three tabs, and never injects raw script tags', () => {
    renderSheet();

    expect(screen.getByTestId('pr-discussion-verification-panel')).toBeTruthy();
    expect(
      screen.getByTestId('pr-discussion-verification-status').textContent,
    ).toContain('Verification failed');
    expect(
      screen.getByTestId('pr-discussion-verification-findings').textContent,
    ).toContain('Missing allowlist check');

    // Switch to unresolved threads tab
    const threadsTab = screen.getByTestId('pr-discussion-tab-threads');
    fireEvent.mouseDown(threadsTab);
    fireEvent.click(threadsTab);
    expect(screen.getByTestId('pr-discussion-threads-panel')).toBeTruthy();
    expect(
      screen.getByTestId('pr-discussion-thread-PRRT_1').textContent,
    ).toContain('packages/cli/src/serve/routes/workspace-github-prs.ts:512');
    expect(
      screen.getByTestId('pr-discussion-thread-PRRT_1').textContent,
    ).toContain('Will add right away.');

    // Switch to comments tab and confirm raw <script> is not executed or inserted
    const commentsTab = screen.getByTestId('pr-discussion-tab-comments');
    fireEvent.mouseDown(commentsTab);
    fireEvent.click(commentsTab);
    const commentEl = screen.getByTestId('pr-discussion-comment-IC_2');
    expect(commentEl.querySelector('script')).toBeNull();
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
  });

  it('shows stale-HEAD warning banner when report.matchesHead is false', () => {
    renderSheet({
      discussion: makeDiscussion({
        unresolvedThreads: [],
        totalUnresolvedThreads: 0,
        verificationReport: {
          ...makeDiscussion().verificationReport!,
          headSha: 'deadbeef1234',
          matchesHead: false,
        },
      }),
    });

    const verifyTab = screen.getByTestId('pr-discussion-tab-verification');
    fireEvent.mouseDown(verifyTab);
    fireEvent.click(verifyTab);
    expect(
      screen.getByTestId('pr-discussion-verification-head-mismatch')
        .textContent,
    ).toContain('deadbee');
  });

  it('renders loading, error-with-retry, unavailable, and per-tab empty states', () => {
    const onRefresh = vi.fn();
    const { rerender } = renderSheet({
      loading: true,
      discussion: null,
      onRefresh,
    });
    expect(screen.getByTestId('pr-discussion-loading')).toBeTruthy();

    const portalRoot = document.createElement('div');
    document.body.appendChild(portalRoot);
    rerender(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionSheet
            open={true}
            onOpenChange={vi.fn()}
            prNumber={42}
            prUrl="https://github.com/QwenLM/qwen-code/pull/42"
            loading={false}
            error="gh CLI timed out"
            discussion={null}
            onRefresh={onRefresh}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    expect(screen.getByTestId('pr-discussion-error').textContent).toContain(
      'gh CLI timed out',
    );
    fireEvent.click(screen.getByTestId('pr-discussion-retry'));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    rerender(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionSheet
            open={true}
            onOpenChange={vi.fn()}
            prNumber={42}
            prUrl="https://github.com/QwenLM/qwen-code/pull/42"
            loading={false}
            available={false}
            discussion={null}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    expect(screen.getByTestId('pr-discussion-unavailable')).toBeTruthy();

    rerender(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <PrDiscussionSheet
            open={true}
            onOpenChange={vi.fn()}
            prNumber={42}
            prUrl="https://github.com/QwenLM/qwen-code/pull/42"
            loading={false}
            available={true}
            discussion={makeDiscussion({
              verificationReport: undefined,
              unresolvedThreads: [],
              totalUnresolvedThreads: 0,
              recentComments: [],
            })}
          />
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
    expect(screen.getByTestId('pr-discussion-comments-empty')).toBeTruthy();
  });

  it('shows Insert into session only when onPrefillPrompt is provided and formats verification & thread prompts', () => {
    const { unmount } = renderSheet({ onPrefillPrompt: undefined });
    expect(
      screen.queryByTestId('pr-discussion-prefill-verification'),
    ).toBeNull();
    unmount();

    const onPrefill = vi.fn();
    renderSheet({ onPrefillPrompt: onPrefill });

    fireEvent.click(screen.getByTestId('pr-discussion-prefill-verification'));
    expect(onPrefill).toHaveBeenCalledTimes(1);
    expect(onPrefill.mock.calls[0]?.[0]).toContain('#42');
    expect(onPrefill.mock.calls[0]?.[0]).toContain('Missing allowlist check');

    const threadsTab = screen.getByTestId('pr-discussion-tab-threads');
    fireEvent.mouseDown(threadsTab);
    fireEvent.click(threadsTab);
    fireEvent.click(screen.getByTestId('pr-discussion-prefill-thread-PRRT_1'));
    expect(onPrefill).toHaveBeenCalledTimes(2);
    expect(onPrefill.mock.calls[1]?.[0]).toContain(
      'packages/cli/src/serve/routes/workspace-github-prs.ts:512',
    );
    expect(onPrefill.mock.calls[1]?.[0]).toContain(
      'Please assert generationGuard after await.',
    );
    expect(onPrefill.mock.calls[1]?.[0]).not.toContain('<!-- qwen-review');
  });

  it('renders mobile drawer layout when mobile media query matches', () => {
    mockState.isMobile = true;
    renderSheet();
    expect(screen.getByTestId('pr-discussion-sheet')).toBeTruthy();
    expect(
      document.querySelector('[data-slot="drawer-content"]'),
    ).not.toBeNull();
  });
});
