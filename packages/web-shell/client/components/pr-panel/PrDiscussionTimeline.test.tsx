// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonGitHubPrRecentComment } from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  PrDiscussionTimeline,
  type PrDiscussionTimelineProps,
} from './PrDiscussionTimeline';
import type { PrDiscussionData } from './pr-discussion-types.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW_SECONDS = 1_800_000_000;
const PR_URL = 'https://github.com/org/repo/pull/108';

let container: HTMLDivElement;
let root: Root;

function sampleDiscussion(
  overrides: Partial<PrDiscussionData> = {},
): PrDiscussionData {
  return {
    number: 108,
    url: PR_URL,
    title: 'feat(web-shell): PR right panel',
    author: 'octocat',
    createdAt: new Date((NOW_SECONDS - 3600) * 1000).toISOString(),
    updatedAt: new Date((NOW_SECONDS - 600) * 1000).toISOString(),
    headSha: 'abcdef1234567890',
    body: 'Initial **markdown** description of the PR.',
    comments: [
      {
        id: 'IC_1',
        kind: 'issue_comment',
        author: 'alice',
        createdAt: new Date((NOW_SECONDS - 1800) * 1000).toISOString(),
        body: 'Looks solid overall.',
        url: `${PR_URL}#issuecomment-1`,
      },
      {
        id: 'PRR_2',
        kind: 'review',
        author: 'bob',
        state: 'CHANGES_REQUESTED',
        commitOid: 'abcdef1234567890',
        createdAt: new Date((NOW_SECONDS - 900) * 1000).toISOString(),
        body: 'Please address the edge case below.',
        url: `${PR_URL}#pullrequestreview-2`,
      },
    ],
    commentsHasMore: false,
    reviewThreads: [
      {
        id: 'RT_1',
        isResolved: false,
        isOutdated: false,
        path: 'src/panel.ts',
        line: 42,
        comments: [
          {
            id: 'RTC_1',
            author: 'bob',
            createdAt: new Date((NOW_SECONDS - 800) * 1000).toISOString(),
            body: 'Guard against undefined cursor here.',
            diffHunk: '@@ -40,4 +40,6 @@\n+if (!cursor) return;',
            url: `${PR_URL}#discussion_r101`,
          },
        ],
      },
      {
        id: 'RT_2',
        isResolved: true,
        isOutdated: true,
        path: 'src/old.ts',
        originalLine: 12,
        comments: [
          {
            id: 'RTC_2',
            author: 'carol',
            createdAt: new Date((NOW_SECONDS - 1500) * 1000).toISOString(),
            body: 'Already fixed in latest commit.',
            url: `${PR_URL}#discussion_r202`,
          },
        ],
      },
    ],
    ...overrides,
  };
}

function mount(
  props: Partial<PrDiscussionTimelineProps> = {},
  language: WebShellLanguage = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <PrDiscussionTimeline
          prNumber={108}
          prUrl={PR_URL}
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
  });
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
});

describe('PrDiscussionTimeline', () => {
  it('renders opening line, markdown body, comments, review states, and review threads with resolved collapsed by default', () => {
    mount({ discussion: sampleDiscussion() });

    expect(
      container.querySelector('[data-testid="pr-discussion-opened-event"]')
        ?.textContent,
    ).toContain('@octocat opened this pull request');
    expect(
      container.querySelector('[data-testid="pr-discussion-body"] strong')
        ?.textContent,
    ).toBe('markdown');

    const reviewCard = container.querySelector(
      '[data-testid="pr-discussion-comment-PRR_2"]',
    );
    expect(reviewCard?.textContent).toContain('@bob');
    expect(reviewCard?.textContent).toContain('Changes requested');
    expect(reviewCard?.textContent).toContain('abcdef1');

    // Unresolved thread is open by default with collapsible diff hunk
    const unresolvedThread = container.querySelector(
      '[data-testid="pr-review-thread-RT_1"]',
    );
    expect(unresolvedThread?.textContent).toContain('src/panel.ts:42');
    expect(unresolvedThread?.textContent).toContain('Unresolved');
    expect(unresolvedThread?.textContent).toContain(
      'Guard against undefined cursor here.',
    );
    expect(
      container.querySelector('[data-testid="pr-review-thread-diff-RT_1"]'),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-review-thread-diff-toggle-RT_1"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="pr-review-thread-diff-RT_1"]')
        ?.textContent,
    ).toContain('if (!cursor) return;');

    // Resolved thread is collapsed by default and can be toggled open
    const resolvedThread = container.querySelector(
      '[data-testid="pr-review-thread-RT_2"]',
    );
    expect(resolvedThread?.textContent).toContain('src/old.ts:12');
    expect(resolvedThread?.textContent).toContain('Resolved');
    expect(resolvedThread?.textContent).toContain('Outdated');
    expect(
      container.querySelector('[data-testid="pr-review-thread-comment-RTC_2"]'),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-review-thread-toggle-RT_2"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="pr-review-thread-comment-RTC_2"]')
        ?.textContent,
    ).toContain('Already fixed in latest commit.');
  });

  it('filters between All, Unresolved threads, and Comments & reviews', () => {
    mount({ discussion: sampleDiscussion() });

    expect(
      container.querySelector('[data-testid="pr-discussion-filter-unresolved"]')
        ?.textContent,
    ).toContain('Unresolved threads (1)');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-discussion-filter-unresolved"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="pr-discussion-comment-IC_1"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-review-thread-RT_1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-review-thread-RT_2"]'),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-discussion-filter-comments"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="pr-discussion-comment-IC_1"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-review-thread-RT_1"]'),
    ).toBeNull();
  });

  it('clamps long comments (>10 lines or >650 chars) and toggles expand/collapse', () => {
    const longBody = Array.from({ length: 14 }, (_, i) => `Line ${i + 1}`).join(
      '\n',
    );
    mount({
      discussion: sampleDiscussion({
        comments: [
          {
            id: 'IC_LONG',
            kind: 'issue_comment',
            author: 'alice',
            createdAt: new Date((NOW_SECONDS - 300) * 1000).toISOString(),
            body: longBody,
            url: `${PR_URL}#issuecomment-99`,
          },
        ],
        reviewThreads: [],
      }),
    });

    const card = container.querySelector(
      '[data-testid="pr-discussion-comment-IC_LONG"]',
    )!;
    expect(card.querySelector('[data-clamped="true"]')).not.toBeNull();

    const toggleBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-discussion-expand-IC_LONG"]',
    )!;
    expect(toggleBtn.textContent).toBe('Expand');

    act(() => {
      toggleBtn.click();
    });
    expect(card.querySelector('[data-clamped="true"]')).toBeNull();
    expect(toggleBtn.textContent).toBe('Collapse');
  });

  it('highlights and scrolls to initialFragment, bypasses collapse, and opens resolved target threads', () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    const longText = 'x'.repeat(700);
    mount({
      initialFragment: 'discussion_r202',
      discussion: sampleDiscussion({
        reviewThreads: [
          {
            id: 'RT_2',
            isResolved: true,
            isOutdated: false,
            path: 'src/target.ts',
            line: 77,
            comments: [
              {
                id: 'RTC_2',
                author: 'carol',
                createdAt: new Date((NOW_SECONDS - 1500) * 1000).toISOString(),
                body: longText,
                url: `${PR_URL}#discussion_r202`,
              },
            ],
          },
        ],
      }),
    });

    const target = container.querySelector(
      '[data-testid="pr-review-thread-comment-RTC_2"]',
    );
    expect(target).not.toBeNull();
    expect(target?.getAttribute('data-highlighted')).toBe('true');
    expect(target?.querySelector('[data-clamped="true"]')).toBeNull();
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
  });

  it('invokes onAddToChat with structured payload and filters unsafe URLs', () => {
    const onAddToChat = vi.fn();
    mount({
      onAddToChat,
      discussion: sampleDiscussion({
        comments: [
          {
            id: 'IC_UNSAFE',
            kind: 'issue_comment',
            author: 'mallory',
            createdAt: new Date((NOW_SECONDS - 100) * 1000).toISOString(),
            body: 'Check this link.',
            url: 'javascript:alert(1)',
          },
        ],
      }),
    });

    // Unsafe external link is never rendered
    expect(
      container.querySelector(
        '[data-testid="pr-discussion-external-IC_UNSAFE"]',
      ),
    ).toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-discussion-add-to-chat-IC_UNSAFE"]',
        )!
        .click();
    });
    expect(onAddToChat).toHaveBeenCalledWith({
      author: 'mallory',
      kind: 'issue_comment',
      state: undefined,
      commentUrl: undefined,
      body: 'Check this link.',
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-review-thread-add-to-chat-RTC_1"]',
        )!
        .click();
    });
    expect(onAddToChat).toHaveBeenCalledWith({
      author: 'bob',
      kind: 'review_thread',
      path: 'src/panel.ts',
      line: 42,
      commentUrl: `${PR_URL}#discussion_r101`,
      body: 'Guard against undefined cursor here.',
    });
  });

  it('supports Load older comments and inline comment composer with Cmd/Ctrl+Enter and error handling', async () => {
    const onLoadOlderComments = vi.fn();
    const onSubmitComment = vi
      .fn()
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce(undefined);

    mount({
      discussion: sampleDiscussion({ commentsHasMore: true }),
      onLoadOlderComments,
      canComment: true,
      onSubmitComment,
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="pr-discussion-load-older"]',
        )!
        .click();
    });
    expect(onLoadOlderComments).toHaveBeenCalledTimes(1);

    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="pr-discussion-composer-input"]',
    )!;
    const submitBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-discussion-composer-submit"]',
    )!;
    expect(submitBtn.disabled).toBe(true);

    const setTextareaValue = (val: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set;
      setter?.call(textarea, val);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    };

    act(() => {
      setTextareaValue('Looks good to merge!');
    });
    expect(submitBtn.disabled).toBe(false);

    // First attempt fails -> shows inline error and keeps draft
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    await flush();

    expect(onSubmitComment).toHaveBeenCalledWith('Looks good to merge!');
    expect(
      container.querySelector('[data-testid="pr-discussion-composer-error"]')
        ?.textContent,
    ).toContain('rate limited');
    expect(textarea.value).toBe('Looks good to merge!');

    // Second attempt succeeds -> clears draft
    await act(async () => {
      submitBtn.click();
    });
    await flush();

    expect(onSubmitComment).toHaveBeenCalledTimes(2);
    expect(textarea.value).toBe('');
    expect(
      container.querySelector('[data-testid="pr-discussion-composer-error"]'),
    ).toBeNull();
  });

  it('gracefully falls back to decision excerpt and recent comments for older daemons', () => {
    const fallbackComments: DaemonGitHubPrRecentComment[] = [
      {
        id: 'FB_1',
        kind: 'issue_comment',
        author: 'dave',
        createdAt: new Date((NOW_SECONDS - 120) * 1000).toISOString(),
        bodyExcerpt: 'Fallback recent comment.',
      },
    ];

    mount({
      discussion: null,
      fallbackAuthor: 'octocat',
      fallbackBody: 'Fallback PR summary excerpt.',
      fallbackComments,
    });

    expect(
      container.querySelector('[data-testid="pr-discussion-fallback-notice"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-discussion-body"]')
        ?.textContent,
    ).toContain('Fallback PR summary excerpt.');
    expect(
      container.querySelector('[data-testid="pr-discussion-comment-FB_1"]')
        ?.textContent,
    ).toContain('Fallback recent comment.');
  });
});
