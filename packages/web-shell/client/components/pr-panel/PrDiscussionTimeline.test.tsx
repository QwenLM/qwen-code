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
import {
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDiscussion,
  setControlValue,
} from '../../test/pr-panel-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;
const ago = (sec: number) =>
  new Date((SAMPLE_NOW_SECONDS - sec) * 1000).toISOString();

function sampleTimeline(
  overrides: Partial<PrDiscussionData> = {},
): PrDiscussionData {
  return makeSampleDiscussion({
    comments: [
      {
        id: 'IC_1',
        kind: 'issue_comment',
        author: 'alice',
        createdAt: ago(1800),
        body: 'Looks solid overall.',
        url: `${SAMPLE_PR_URL}#issuecomment-1`,
      },
      {
        id: 'PRR_2',
        kind: 'review',
        author: 'bob',
        state: 'CHANGES_REQUESTED',
        commitOid: 'abcdef1234567890',
        createdAt: ago(900),
        body: 'Please address the edge case below.',
        url: `${SAMPLE_PR_URL}#pullrequestreview-2`,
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
            createdAt: ago(800),
            body: 'Guard against undefined cursor here.',
            diffHunk: '@@ -40,4 +40,6 @@\n+if (!cursor) return;',
            url: `${SAMPLE_PR_URL}#discussion_r101`,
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
            createdAt: ago(1500),
            body: 'Already fixed in latest commit.',
            url: `${SAMPLE_PR_URL}#discussion_r202`,
          },
        ],
      },
    ],
    ...overrides,
  });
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
          prUrl={SAMPLE_PR_URL}
          now={SAMPLE_NOW_SECONDS}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
});

describe('PrDiscussionTimeline', () => {
  it('renders body, comments, review states, threads (resolved collapsed, diff hunk toggle), and filters', () => {
    mount({ discussion: sampleTimeline() });

    expect(byId('pr-discussion-opened-event')?.textContent).toContain(
      '@octocat opened this pull request',
    );
    expect(
      container.querySelector('[data-testid="pr-discussion-body"] strong')
        ?.textContent,
    ).toBe('markdown');
    expect(byId('pr-discussion-comment-PRR_2')?.textContent).toContain(
      'Changes requested',
    );
    expect(byId('pr-review-thread-RT_1')?.textContent).toContain(
      'src/panel.ts:42',
    );
    expect(byId('pr-review-thread-diff-RT_1')).toBeNull();
    act(() => byId('pr-review-thread-diff-toggle-RT_1')!.click());
    expect(byId('pr-review-thread-diff-RT_1')?.textContent).toContain(
      'if (!cursor) return;',
    );

    expect(byId('pr-review-thread-comment-RTC_2')).toBeNull();
    act(() => byId('pr-review-thread-toggle-RT_2')!.click());
    expect(byId('pr-review-thread-comment-RTC_2')?.textContent).toContain(
      'Already fixed in latest commit.',
    );

    expect(byId('pr-discussion-filter-unresolved')?.textContent).toContain(
      'Unresolved threads (1)',
    );
    act(() => byId('pr-discussion-filter-unresolved')!.click());
    expect(byId('pr-discussion-comment-IC_1')).toBeNull();
    expect(byId('pr-review-thread-RT_1')).not.toBeNull();
    expect(byId('pr-review-thread-RT_2')).toBeNull();

    act(() => byId('pr-discussion-filter-comments')!.click());
    expect(byId('pr-discussion-comment-IC_1')).not.toBeNull();
    expect(byId('pr-review-thread-RT_1')).toBeNull();
  });

  it('clamps long comments with Expand/Collapse and highlights/unclamps initialFragment targets', () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    mount({
      discussion: sampleTimeline({
        comments: [
          {
            id: 'IC_LONG',
            kind: 'issue_comment',
            author: 'alice',
            createdAt: ago(300),
            body: Array.from({ length: 14 }, (_, i) => `Line ${i + 1}`).join(
              '\n',
            ),
            url: `${SAMPLE_PR_URL}#issuecomment-99`,
          },
        ],
        reviewThreads: [],
      }),
    });
    const card = byId('pr-discussion-comment-IC_LONG')!;
    expect(card.querySelector('[data-clamped="true"]')).not.toBeNull();
    const toggle = byId<HTMLButtonElement>('pr-discussion-expand-IC_LONG')!;
    expect(toggle.textContent).toBe('Expand');
    act(() => toggle.click());
    expect(card.querySelector('[data-clamped="true"]')).toBeNull();
    expect(toggle.textContent).toBe('Collapse');

    act(() => root.unmount());
    container.remove();
    mount({
      initialFragment: 'discussion_r202',
      discussion: sampleTimeline({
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
                createdAt: ago(1500),
                body: 'x'.repeat(700),
                url: `${SAMPLE_PR_URL}#discussion_r202`,
              },
            ],
          },
        ],
      }),
    });
    const target = byId('pr-review-thread-comment-RTC_2');
    expect(target?.getAttribute('data-highlighted')).toBe('true');
    expect(target?.querySelector('[data-clamped="true"]')).toBeNull();
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
  });

  it('filters unsafe URLs, triggers Add to chat, loads older comments, posts inline comments, and supports legacy fallback', async () => {
    const onAddToChat = vi.fn();
    const onLoadOlderComments = vi.fn();
    const onSubmitComment = vi
      .fn()
      .mockRejectedValueOnce(new Error('rate limited'))
      .mockResolvedValueOnce(undefined);

    mount({
      onAddToChat,
      onLoadOlderComments,
      canComment: true,
      onSubmitComment,
      discussion: sampleTimeline({
        commentsHasMore: true,
        comments: [
          {
            id: 'IC_UNSAFE',
            kind: 'issue_comment',
            author: 'mallory',
            createdAt: ago(100),
            body: 'Check this link.',
            url: 'javascript:alert(1)',
          },
        ],
      }),
    });

    expect(byId('pr-discussion-external-IC_UNSAFE')).toBeNull();
    act(() => byId('pr-discussion-add-to-chat-IC_UNSAFE')!.click());
    expect(onAddToChat).toHaveBeenCalledWith({
      author: 'mallory',
      kind: 'issue_comment',
      state: undefined,
      commentUrl: undefined,
      body: 'Check this link.',
    });
    act(() => byId('pr-review-thread-add-to-chat-RTC_1')!.click());
    expect(onAddToChat).toHaveBeenCalledWith({
      author: 'bob',
      kind: 'review_thread',
      path: 'src/panel.ts',
      line: 42,
      commentUrl: `${SAMPLE_PR_URL}#discussion_r101`,
      body: 'Guard against undefined cursor here.',
    });

    act(() => byId('pr-discussion-load-older')!.click());
    expect(onLoadOlderComments).toHaveBeenCalledTimes(1);

    const textarea = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    const submitBtn = byId<HTMLButtonElement>('pr-discussion-composer-submit')!;
    expect(submitBtn.disabled).toBe(true);
    act(() => setControlValue(textarea, 'Looks good to merge!'));
    expect(submitBtn.disabled).toBe(false);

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
    expect(byId('pr-discussion-composer-error')?.textContent).toContain(
      'rate limited',
    );
    expect(textarea.value).toBe('Looks good to merge!');

    await act(async () => submitBtn.click());
    await flush();
    expect(onSubmitComment).toHaveBeenCalledTimes(2);
    expect(textarea.value).toBe('');
    expect(byId('pr-discussion-composer-error')).toBeNull();

    // Legacy daemon fallback.
    act(() => root.unmount());
    container.remove();
    const fallbackComments: DaemonGitHubPrRecentComment[] = [
      {
        id: 'FB_1',
        kind: 'issue_comment',
        author: 'dave',
        createdAt: ago(120),
        bodyExcerpt: 'Fallback recent comment.',
      },
    ];
    mount({
      discussion: null,
      fallbackAuthor: 'octocat',
      fallbackBody: 'Fallback PR summary excerpt.',
      fallbackComments,
    });
    expect(byId('pr-discussion-fallback-notice')).not.toBeNull();
    expect(byId('pr-discussion-body')?.textContent).toContain(
      'Fallback PR summary excerpt.',
    );
    expect(byId('pr-discussion-comment-FB_1')?.textContent).toContain(
      'Fallback recent comment.',
    );
  });

  it('clears active filters and scrolls to the target comment on first and repeated fragment navigations', () => {
    const scrollCalls: Array<{ testId: string | null; args: unknown[] }> = [];
    const scrollSpy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(function (this: Element, ...args: unknown[]) {
        scrollCalls.push({
          testId: this.getAttribute('data-testid'),
          args,
        });
      });

    const discussion = sampleTimeline();
    const renderProps = (props: Partial<PrDiscussionTimelineProps> = {}) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <PrDiscussionTimeline
              prNumber={108}
              prUrl={SAMPLE_PR_URL}
              now={SAMPLE_NOW_SECONDS}
              discussion={discussion}
              {...props}
            />
          </I18nProvider>,
        );
      });
    };

    mount({ discussion, navigationSeq: 1 });
    act(() => byId('pr-discussion-filter-unresolved')!.click());
    expect(byId('pr-discussion-comment-IC_1')).toBeNull();

    // First filtered navigation: clears Unresolved threads, mounts IC_1, and scrolls once.
    renderProps({ initialFragment: 'issuecomment-1', navigationSeq: 2 });
    expect(byId('pr-discussion-filter-all')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(
      byId('pr-discussion-comment-IC_1')?.getAttribute('data-highlighted'),
    ).toBe('true');
    expect(scrollCalls).toEqual([
      {
        testId: 'pr-discussion-comment-IC_1',
        args: [{ block: 'center', behavior: 'smooth' }],
      },
    ]);

    // Manual filter toggle without a new navigation does not re-scroll.
    act(() => byId('pr-discussion-filter-unresolved')!.click());
    act(() => byId('pr-discussion-filter-all')!.click());
    expect(scrollCalls).toHaveLength(1);

    // Re-selecting Unresolved threads and repeating the exact same fragment clears filter and scrolls again.
    act(() => byId('pr-discussion-filter-unresolved')!.click());
    expect(byId('pr-discussion-comment-IC_1')).toBeNull();
    renderProps({ initialFragment: 'issuecomment-1', navigationSeq: 3 });
    expect(byId('pr-discussion-filter-all')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(
      byId('pr-discussion-comment-IC_1')?.getAttribute('data-highlighted'),
    ).toBe('true');
    expect(scrollCalls).toHaveLength(2);
    expect(scrollCalls[1]?.testId).toBe('pr-discussion-comment-IC_1');

    // Navigating to a review thread comment under Comments filter clears filter and scrolls.
    act(() => byId('pr-discussion-filter-comments')!.click());
    expect(byId('pr-review-thread-comment-RTC_2')).toBeNull();
    renderProps({ initialFragment: 'discussion_r202', navigationSeq: 4 });
    expect(byId('pr-discussion-filter-all')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(
      byId('pr-review-thread-comment-RTC_2')?.getAttribute('data-highlighted'),
    ).toBe('true');
    expect(scrollCalls).toHaveLength(3);
    expect(scrollCalls[2]?.testId).toBe('pr-review-thread-comment-RTC_2');

    // Navigating to an unresolved thread while Unresolved threads is active waits until All is restored before scrolling.
    act(() => byId('pr-discussion-filter-unresolved')!.click());
    const scrollDuringAll = vi.fn();
    scrollSpy.mockImplementation(function (this: Element) {
      scrollDuringAll({
        testId: this.getAttribute('data-testid'),
        allPressed: byId('pr-discussion-filter-all')?.getAttribute(
          'aria-pressed',
        ),
        commentsVisible: byId('pr-discussion-comment-IC_1') !== null,
      });
    });
    renderProps({ initialFragment: 'discussion_r101', navigationSeq: 5 });
    expect(scrollDuringAll).toHaveBeenCalledTimes(1);
    expect(scrollDuringAll).toHaveBeenCalledWith({
      testId: 'pr-review-thread-comment-RTC_1',
      allPressed: 'true',
      commentsVisible: true,
    });

    // Plain PR navigation without a fragment preserves the active filter.
    act(() => byId('pr-discussion-filter-unresolved')!.click());
    renderProps({ initialFragment: undefined, navigationSeq: 6 });
    expect(
      byId('pr-discussion-filter-unresolved')?.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(byId('pr-discussion-comment-IC_1')).toBeNull();
  });
});
