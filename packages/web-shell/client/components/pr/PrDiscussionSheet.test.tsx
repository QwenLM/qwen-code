// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { DaemonGitHubPullRequestDiscussion } from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { PrDiscussionSheet } from './PrDiscussionSheet';
import { MODEL_SHEET_QUERY } from '../../hooks/useIsTouchComposer';
import {
  formatThreadPrefillPrompt,
  formatVerificationPrefillPrompt,
  parseInspectableGitHubPr,
  selectInitialPrDiscussionTab,
} from './pr-discussion-utils';

const mockState = vi.hoisted(() => ({
  isMobile: false,
  lastSheetQuery: '' as string,
  openExternalLink: vi.fn(() => false),
}));

vi.mock('../../hooks/useIsLargeScreen', () => ({
  useIsLargeScreen: (query: string) => {
    mockState.lastSheetQuery = query;
    return mockState.isMobile;
  },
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
    verificationReportWindowTruncated: false,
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
      targetedGatesSummary:
        'Targeted gates (existing tests, not counted individually above): 12 passed · 0 failed across 1 suite(s)',
      flakinessGateSummary: 'Flakiness gate: 3/3 stable',
      summaryMarkdown: '中文摘要：发现 1 项安全回归。',
      findingsMarkdown: '- F1: Missing allowlist check.',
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
          body: 'Please assert generationGuard after await.',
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
    unresolvedThreadsWindowTruncated: false,
    recentComments: [
      {
        id: 'IC_2',
        kind: 'review',
        reviewState: 'CHANGES_REQUESTED',
        author: 'reviewer',
        createdAt: '2026-12-13T04:30:00Z',
        url: 'https://github.com/QwenLM/qwen-code/pull/42#pullrequestreview-1',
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
  language: 'en' | 'zh-CN' = 'en',
) {
  const portalRoot = document.createElement('div');
  document.body.appendChild(portalRoot);
  return render(
    <I18nProvider language={language}>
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
  it('parses github.com (host kept), www, bare Enterprise, and port-qualified GHES PR URLs while rejecting unsafe URLs', () => {
    expect(
      parseInspectableGitHubPr({
        number: 42,
        url: 'https://github.com/QwenLM/qwen-code/pull/42',
      }),
    ).toEqual({
      number: 42,
      repo: 'github.com/QwenLM/qwen-code',
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
    });
    expect(
      parseInspectableGitHubPr({
        number: 42,
        url: 'https://www.github.com/QwenLM/qwen-code/pull/42',
      }),
    ).toEqual({
      number: 42,
      repo: 'www.github.com/QwenLM/qwen-code',
      url: 'https://www.github.com/QwenLM/qwen-code/pull/42',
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
    ).toEqual({
      number: 7,
      repo: 'ghe.example.com:8443/org/repo',
      url: 'https://ghe.example.com:8443/org/repo/pull/7',
    });
    expect(
      parseInspectableGitHubPr({
        number: 7,
        url: 'javascript:alert(1)',
      }),
    ).toBeNull();
    expect(
      parseInspectableGitHubPr({
        number: 7,
        url: 'https://evil@github.com/org/repo/pull/7',
      }),
    ).toBeNull();
    expect(
      parseInspectableGitHubPr({
        number: 7,
        url: 'https://github.com/org%2Fbad/repo/pull/7',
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

  it('localizes prefill labels in zh-CN, strips trailing markers, and appends stale/outdated/truncated notes', () => {
    const t = getTranslator('zh-CN');
    const discussion = makeDiscussion({
      verificationReport: {
        ...makeDiscussion().verificationReport!,
        headSha: 'deadbeef1234',
        matchesHead: false,
        truncated: true,
      },
      unresolvedThreads: [
        {
          ...makeDiscussion().unresolvedThreads[0]!,
          isOutdated: true,
          firstComment: {
            ...makeDiscussion().unresolvedThreads[0]!.firstComment,
            truncated: true,
          },
        },
      ],
    });

    const threadPrompt = formatThreadPrefillPrompt(
      discussion,
      discussion.unresolvedThreads[0]!,
      t,
    );
    expect(threadPrompt).toContain('严重级别：严重');
    expect(threadPrompt).toContain('链接：');
    expect(threadPrompt).toContain('最新回复（author）：');
    expect(threadPrompt).toContain('已标记为过期');
    expect(threadPrompt).toContain('内容已裁剪');
    expect(threadPrompt).not.toContain('Severity:');
    expect(threadPrompt).not.toContain('Link:');
    expect(threadPrompt).not.toContain('<!-- qwen-review');

    const verifyPrompt = formatVerificationPrefillPrompt(discussion, t);
    expect(verifyPrompt).toContain('deadbee');
    expect(verifyPrompt).toContain('16cf5e3');
    expect(verifyPrompt).toContain('内容已裁剪');

    // Keep 4-space/tab-indented leading comments verbatim (matching core), keep
    // comments preserved by core (such as inside unclosed fences), and avoid
    // splitting a UTF-16 surrogate pair at the 800-code-unit boundary.
    const indentedPrompt = formatThreadPrefillPrompt(
      discussion,
      {
        ...discussion.unresolvedThreads[0]!,
        firstComment: {
          ...discussion.unresolvedThreads[0]!.firstComment,
          body: '    <!-- reserved slot -->\n\nActual comment text.',
        },
        latestComment: {
          ...discussion.unresolvedThreads[0]!.latestComment!,
          body: '    <!-- trailing indented kept -->',
        },
      },
      t,
    );
    expect(indentedPrompt).toContain('    <!-- reserved slot -->');
    expect(indentedPrompt).toContain('Actual comment text.');
    expect(indentedPrompt).toContain('    <!-- trailing indented kept -->');

    const surrogateBody = `${'a'.repeat(799)}\u{1F680}tail`;
    const surrogatePrompt = formatThreadPrefillPrompt(
      discussion,
      {
        ...discussion.unresolvedThreads[0]!,
        firstComment: {
          ...discussion.unresolvedThreads[0]!.firstComment,
          body: surrogateBody,
        },
        latestComment: undefined,
      },
      t,
    );
    const ellipsisIdx = surrogatePrompt.lastIndexOf('…');
    expect(ellipsisIdx).toBeGreaterThan(0);
    const codeBeforeEllipsis = surrogatePrompt.charCodeAt(ellipsisIdx - 1);
    expect(codeBeforeEllipsis >= 0xd800 && codeBeforeEllipsis <= 0xdbff).toBe(
      false,
    );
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

  it('renders verification report by default, resets scrollTop on tab switch, localizes reviewState, and blocks raw script injection', () => {
    renderSheet({}, 'zh-CN');

    expect(screen.getByTestId('pr-discussion-verification-panel')).toBeTruthy();
    expect(
      screen.getByTestId('pr-discussion-verification-status').textContent,
    ).toContain('验证未通过');

    // Simulate scrolled region then switch tabs -> scrollTop resets to 0.
    const scrollRegion = screen.getByTestId('pr-discussion-scroll-region');
    scrollRegion.scrollTop = 320;

    const threadsTab = screen.getByTestId('pr-discussion-tab-threads');
    fireEvent.mouseDown(threadsTab);
    fireEvent.click(threadsTab);
    expect(scrollRegion.scrollTop).toBe(0);
    expect(screen.getByTestId('pr-discussion-threads-panel')).toBeTruthy();

    // Switch to comments tab: reviewState localized and <script> inert.
    const commentsTab = screen.getByTestId('pr-discussion-tab-comments');
    fireEvent.mouseDown(commentsTab);
    fireEvent.click(commentsTab);
    const commentEl = screen.getByTestId('pr-discussion-comment-IC_2');
    expect(commentEl.textContent).toContain('请求修改');
    expect(commentEl.textContent).not.toContain('CHANGES_REQUESTED');
    expect(commentEl.querySelector('script')).toBeNull();
    expect(commentEl.innerHTML).toContain('&lt;script&gt;');
  });

  it('distinguishes stale HEAD mismatch from unrecorded headSha without false warning', () => {
    const { unmount } = renderSheet({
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
    unmount();

    renderSheet({
      discussion: makeDiscussion({
        unresolvedThreads: [],
        totalUnresolvedThreads: 0,
        verificationReport: {
          ...makeDiscussion().verificationReport!,
          headSha: undefined,
          matchesHead: false,
        },
      }),
    });
    const verifyTab2 = screen.getByTestId('pr-discussion-tab-verification');
    fireEvent.mouseDown(verifyTab2);
    fireEvent.click(verifyTab2);
    expect(
      screen.queryByTestId('pr-discussion-verification-head-mismatch'),
    ).toBeNull();
    expect(
      screen.getByTestId('pr-discussion-verification-head-unrecorded')
        .textContent,
    ).toContain('did not record a commit SHA');
  });

  it('exercises loading, refreshing-without-discussion, error-with-retry, inline refresh alert, unavailable, empty, and truncation states', () => {
    const onRefresh = vi.fn();
    const { unmount } = renderSheet({
      loading: false,
      refreshing: true,
      discussion: null,
      onRefresh,
    });
    // Retry after initial error (refreshing && !discussion) shows loading skeleton, not blank body.
    expect(screen.getByTestId('pr-discussion-loading')).toBeTruthy();
    unmount();

    // Refresh failure while keeping loaded discussion renders inline role=alert + Retry.
    const onRetryRefresh = vi.fn();
    const r2 = renderSheet({
      error: 'rate limited',
      onRefresh: onRetryRefresh,
      discussion: makeDiscussion({
        verificationReport: {
          ...makeDiscussion().verificationReport!,
          truncated: true,
        },
        unresolvedThreads: makeDiscussion().unresolvedThreads,
        totalUnresolvedThreads: 1,
        unresolvedThreadsTruncated: true,
        unresolvedThreadsWindowTruncated: true,
        recentCommentsTruncated: true,
      }),
    });
    expect(
      screen.getByTestId('pr-discussion-refresh-error').textContent,
    ).toContain('rate limited');
    fireEvent.click(screen.getByTestId('pr-discussion-refresh-retry'));
    expect(onRetryRefresh).toHaveBeenCalledTimes(1);
    expect(
      screen.getByTestId('pr-discussion-verification-truncated'),
    ).toBeTruthy();

    // Window-truncated threads banner does NOT say "1 of 1+".
    const threadsTab = screen.getByTestId('pr-discussion-tab-threads');
    fireEvent.mouseDown(threadsTab);
    fireEvent.click(threadsTab);
    const threadBanner = screen.getByTestId(
      'pr-discussion-threads-truncated',
    ).textContent;
    expect(threadBanner).toContain('newest 50 threads');
    expect(threadBanner).not.toContain('1 of 1+');

    const commentsTab = screen.getByTestId('pr-discussion-tab-comments');
    fireEvent.mouseDown(commentsTab);
    fireEvent.click(commentsTab);
    expect(screen.getByTestId('pr-discussion-comments-truncated')).toBeTruthy();
    r2.unmount();

    // Empty states across all three tabs (including window-truncated verification & threads).
    const r3 = renderSheet({
      discussion: makeDiscussion({
        verificationReport: undefined,
        verificationReportWindowTruncated: true,
        unresolvedThreads: [],
        totalUnresolvedThreads: 0,
        unresolvedThreadsTruncated: true,
        unresolvedThreadsWindowTruncated: true,
        recentComments: [],
      }),
    });
    expect(screen.getByTestId('pr-discussion-comments-empty')).toBeTruthy();

    const vTab = screen.getByTestId('pr-discussion-tab-verification');
    fireEvent.mouseDown(vTab);
    fireEvent.click(vTab);
    expect(
      screen.getByTestId('pr-discussion-verification-empty').textContent,
    ).toContain('newest 20 PR comments');

    const tTab = screen.getByTestId('pr-discussion-tab-threads');
    fireEvent.mouseDown(tTab);
    fireEvent.click(tTab);
    expect(
      screen.getByTestId('pr-discussion-threads-empty').textContent,
    ).toContain('newest 50 threads');
    r3.unmount();

    // Unavailable state.
    renderSheet({ available: false, discussion: null });
    expect(screen.getByTestId('pr-discussion-unavailable')).toBeTruthy();
  });

  it('gives per-item accessible names to thread links/prefill buttons and strips trailing markers on prefill', () => {
    const onPrefill = vi.fn();
    renderSheet({ onPrefillPrompt: onPrefill });

    const threadsTab = screen.getByTestId('pr-discussion-tab-threads');
    fireEvent.mouseDown(threadsTab);
    fireEvent.click(threadsTab);

    const prefillBtn = screen.getByTestId(
      'pr-discussion-prefill-thread-PRRT_1',
    );
    expect(prefillBtn.getAttribute('aria-label')).toContain(
      'packages/cli/src/serve/routes/workspace-github-prs.ts:512',
    );
    expect(prefillBtn.getAttribute('aria-label')).toContain(
      'Insert into session',
    );

    fireEvent.click(prefillBtn);
    expect(onPrefill).toHaveBeenCalledTimes(1);
    expect(onPrefill.mock.calls[0]?.[0]).toContain(
      'Please assert generationGuard after await.',
    );
    expect(onPrefill.mock.calls[0]?.[0]).not.toContain('<!-- qwen-review');
  });

  it('renders mobile drawer with ! max-height override and coarse-pointer touch targets', () => {
    mockState.isMobile = true;
    mockState.lastSheetQuery = '';
    renderSheet({ onPrefillPrompt: vi.fn(), onRefresh: vi.fn() });
    const drawer = document.querySelector('[data-slot="drawer-content"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.className).toMatch(/max-h-\[[^\]]+\]!/);
    expect(drawer?.className).toMatch(/h-\[[^\]]+\]!/);
    expect(drawer?.className).toContain(
      'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+4)]',
    );
    expect(drawer?.className).toContain('pb-[env(safe-area-inset-bottom)]');
    const tabList = document.querySelector('[role="tablist"]');
    expect(tabList?.className).toContain('overflow-x-auto');
    expect(tabList?.className).toContain('justify-start');
    expect(
      screen.getByTestId('pr-discussion-tab-verification').className,
    ).toContain('shrink-0');
    expect(
      screen.getByTestId('pr-discussion-prefill-verification').className,
    ).toContain('min-h-11');
    expect(screen.getByTestId('pr-discussion-refresh').className).toContain(
      'min-h-11',
    );
    expect(
      document.querySelector(
        '[data-testid="pr-discussion-sheet"] [role="tablist"]',
      )?.className,
    ).toContain('h-[52px]!');
    expect(mockState.lastSheetQuery).toBe(MODEL_SHEET_QUERY);
  });
});

it('renders sheet timestamps in the selected UI language', () => {
  renderSheet({}, 'zh-CN');
  expect(document.body.textContent).toMatch(/\d+月\d+日/);
  expect(document.body.textContent).not.toMatch(/Dec \d+/);
});
