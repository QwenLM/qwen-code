// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { PrPanelView, type PrPanelViewProps } from './PrPanelView';
import { createPrPanelDraftStore } from './pr-panel-drafts';
import type {
  PrCreateCommentResult,
  PrDiscussionResponse,
  PrReactionMutationResult,
  PrReviewThreadReplyResult,
  PrReviewThreadResolutionResult,
} from './pr-discussion-types.js';
import {
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleDiscussionResponse,
  setControlValue,
} from '../../test/pr-panel-fixtures';

const workspaceJsonRequest = vi.fn();
const mockClient = {
  workspaceByCwd: () => ({ workspaceGitHubPullRequestFiles: vi.fn() }),
  workspaceJsonRequest,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: mockClient,
    capabilities: {
      features: ['workspace_github_pr_decision', 'workspace_github_pr_actions'],
    },
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

function mount(props: Partial<PrPanelViewProps> = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <PrPanelView
          workspaceCwd="/repo"
          prNumber={108}
          prUrl={SAMPLE_PR_URL}
          repo="org/repo"
          now={SAMPLE_NOW_SECONDS}
          {...props}
        />
      </I18nProvider>,
    );
  });
}

function unmount() {
  act(() => root.unmount());
  container.remove();
}

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);

const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const unresolvedThread = () => ({
  id: 'rt-1',
  isResolved: false,
  isOutdated: false,
  viewerCanReply: true,
  viewerCanResolve: true,
  viewerCanUnresolve: false,
  path: 'src/a.ts',
  line: 12,
  diffSide: 'RIGHT' as const,
  comments: [
    {
      id: 'rtc-1',
      author: 'reviewer',
      createdAt: '2026-12-24T00:00:00Z',
      body: 'Original review comment',
    },
  ],
});

afterEach(() => {
  workspaceJsonRequest.mockReset();
  vi.restoreAllMocks();
});

describe('PrPanelView remount arbitration', () => {
  it('keeps the reopened GET authoritative when a resolution completed while the panel was closed', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockImplementation(async () =>
        makeSampleDiscussionResponse({ reviewThreads: [unresolvedThread()] }),
      );
    const gate = deferred<PrReviewThreadResolutionResult>();
    const setReviewThreadResolution = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      setReviewThreadResolution,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-review-thread-resolve-rt-1')!.click());
    expect(
      byId<HTMLButtonElement>('pr-review-thread-resolve-rt-1')!.disabled,
    ).toBe(true);
    unmount();

    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        thread: {
          id: 'rt-1',
          isResolved: true,
          viewerCanResolve: false,
          viewerCanUnresolve: true,
        },
      });
      await Promise.resolve();
    });

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    expect(byId('pr-review-thread-rt-1')?.getAttribute('data-resolved')).toBe(
      'false',
    );
    expect(byId('pr-review-thread-resolve-rt-1')).not.toBeNull();
    expect(byId('pr-review-thread-unresolve-rt-1')).toBeNull();
  });

  it('keeps a reopened GET authoritative when a reply completed while the panel was closed', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockImplementation(async () =>
        makeSampleDiscussionResponse({ reviewThreads: [unresolvedThread()] }),
      );
    const gate = deferred<PrReviewThreadReplyResult>();
    const replyToReviewThread = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      replyToReviewThread,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-review-thread-reply-open-rt-1')!.click());
    const input = byId<HTMLTextAreaElement>(
      'pr-review-thread-reply-input-rt-1',
    )!;
    act(() => setControlValue(input, 'reply while closed'));
    await act(async () => byId('pr-review-thread-reply-submit-rt-1')!.click());
    expect(replyToReviewThread).toHaveBeenCalledTimes(1);
    unmount();

    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        threadId: 'rt-1',
        comment: {
          id: 'rtc-ghost',
          author: 'wenshao',
          createdAt: '2026-12-24T00:01:00Z',
          body: 'reply while closed',
        },
      });
      await Promise.resolve();
    });

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    expect(byId('pr-review-thread-comment-rtc-1')).not.toBeNull();
    expect(byId('pr-review-thread-comment-rtc-ghost')).toBeNull();
    expect(container.textContent).not.toContain('reply while closed');
  });

  it('keeps a reopened GET authoritative when a comment completed while the panel was closed', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockImplementation(async () => makeSampleDiscussionResponse());
    const gate = deferred<PrCreateCommentResult>();
    const createComment = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      createComment,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    const input = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    act(() => setControlValue(input, 'comment while closed'));
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    expect(createComment).toHaveBeenCalledTimes(1);
    unmount();

    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        comment: {
          id: 'IC_GHOST',
          author: 'wenshao',
          createdAt: '2026-12-24T00:02:00Z',
          body: 'comment while closed',
          url: `${SAMPLE_PR_URL}#issuecomment-999`,
        },
      });
      await Promise.resolve();
    });

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    expect(byId('pr-discussion-comment-IC_NEW')).not.toBeNull();
    expect(byId('pr-discussion-comment-IC_GHOST')).toBeNull();
    expect(container.textContent).not.toContain('comment while closed');
  });

  it('keeps a reopened GET authoritative when a reaction completed while the panel was closed', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const discussionWithOneReaction = () =>
      makeSampleDiscussionResponse({
        comments: [
          {
            id: 'IC_NEW',
            kind: 'issue_comment',
            author: 'alice',
            createdAt: '2026-12-24T00:00:00Z',
            body: 'Newest comment',
            url: `${SAMPLE_PR_URL}#issuecomment-200`,
            reactionGroups: [
              { content: 'THUMBS_UP', count: 1, viewerHasReacted: false },
            ],
          },
        ],
      });
    const fetchDiscussion = vi
      .fn()
      .mockImplementation(async () => discussionWithOneReaction());
    const gate = deferred<PrReactionMutationResult>();
    const toggleReaction = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      toggleReaction,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-reaction-pill-IC_NEW-THUMBS_UP')!.click());
    expect(
      byId<HTMLButtonElement>('pr-reaction-pill-IC_NEW-THUMBS_UP')!.disabled,
    ).toBe(true);
    unmount();

    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        subjectId: 'IC_NEW',
        content: 'THUMBS_UP',
        viewerHasReacted: true,
        reactionGroups: [
          { content: 'THUMBS_UP', count: 2, viewerHasReacted: true },
        ],
      });
      await Promise.resolve();
    });

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    const pill = byId<HTMLButtonElement>('pr-reaction-pill-IC_NEW-THUMBS_UP')!;
    expect(pill.textContent).toContain('1');
    expect(pill.textContent).not.toContain('2');
    expect(pill.getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps a comment whose POST completed after a reopened GET started', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const reopenedGet = deferred<PrDiscussionResponse>();
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockReturnValueOnce(reopenedGet.promise);
    const gate = deferred<PrCreateCommentResult>();
    const createComment = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      createComment,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    const input = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    act(() => setControlValue(input, 'comment after reopened GET'));
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    unmount();

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        comment: {
          id: 'IC_KEPT',
          author: 'wenshao',
          createdAt: '2026-12-24T00:04:00Z',
          body: 'comment after reopened GET',
          url: `${SAMPLE_PR_URL}#issuecomment-1000`,
        },
      });
      await Promise.resolve();
    });
    await act(async () => {
      reopenedGet.resolve(makeSampleDiscussionResponse());
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-discussion-comment-IC_KEPT')).not.toBeNull();
    expect(container.textContent).toContain('comment after reopened GET');
  });

  it('keeps a reaction whose POST completed after a reopened GET started', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const discussionWithOneReaction = () =>
      makeSampleDiscussionResponse({
        comments: [
          {
            id: 'IC_NEW',
            kind: 'issue_comment',
            author: 'alice',
            createdAt: '2026-12-24T00:00:00Z',
            body: 'Newest comment',
            url: `${SAMPLE_PR_URL}#issuecomment-200`,
            reactionGroups: [
              { content: 'THUMBS_UP', count: 1, viewerHasReacted: false },
            ],
          },
        ],
      });
    const reopenedGet = deferred<PrDiscussionResponse>();
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(discussionWithOneReaction())
      .mockReturnValueOnce(reopenedGet.promise);
    const gate = deferred<PrReactionMutationResult>();
    const toggleReaction = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      toggleReaction,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-reaction-pill-IC_NEW-THUMBS_UP')!.click());
    unmount();

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        subjectId: 'IC_NEW',
        content: 'THUMBS_UP',
        viewerHasReacted: true,
        reactionGroups: [
          { content: 'THUMBS_UP', count: 2, viewerHasReacted: true },
        ],
      });
      await Promise.resolve();
    });
    await act(async () => {
      reopenedGet.resolve(discussionWithOneReaction());
      await Promise.resolve();
    });
    await flush();
    const pill = byId<HTMLButtonElement>('pr-reaction-pill-IC_NEW-THUMBS_UP')!;
    expect(pill.textContent).toContain('2');
    expect(pill.getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps a resolution whose POST completed after a reopened GET started', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const reopenedGet = deferred<PrDiscussionResponse>();
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({ reviewThreads: [unresolvedThread()] }),
      )
      .mockReturnValueOnce(reopenedGet.promise);
    const gate = deferred<PrReviewThreadResolutionResult>();
    const setReviewThreadResolution = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      setReviewThreadResolution,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-review-thread-resolve-rt-1')!.click());
    unmount();

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        thread: {
          id: 'rt-1',
          isResolved: true,
          viewerCanResolve: false,
          viewerCanUnresolve: true,
        },
      });
      await Promise.resolve();
    });
    await act(async () => {
      reopenedGet.resolve(
        makeSampleDiscussionResponse({ reviewThreads: [unresolvedThread()] }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-review-thread-rt-1')?.getAttribute('data-resolved')).toBe(
      'true',
    );
    expect(byId('pr-review-thread-unresolve-rt-1')).not.toBeNull();
    expect(byId('pr-review-thread-resolve-rt-1')).toBeNull();
  });

  it('keeps a reply whose POST completed after a reopened GET started', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const reopenedGet = deferred<PrDiscussionResponse>();
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({ reviewThreads: [unresolvedThread()] }),
      )
      .mockReturnValueOnce(reopenedGet.promise);
    const gate = deferred<PrReviewThreadReplyResult>();
    const replyToReviewThread = vi.fn(() => gate.promise);
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      replyToReviewThread,
      draftStore: createPrPanelDraftStore(),
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-review-thread-reply-open-rt-1')!.click());
    const input = byId<HTMLTextAreaElement>(
      'pr-review-thread-reply-input-rt-1',
    )!;
    act(() => setControlValue(input, 'reply after reopened GET'));
    await act(async () => byId('pr-review-thread-reply-submit-rt-1')!.click());
    unmount();

    mount(props);
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    await act(async () => {
      gate.resolve({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        threadId: 'rt-1',
        comment: {
          id: 'rtc-kept',
          author: 'wenshao',
          createdAt: '2026-12-24T00:03:00Z',
          body: 'reply after reopened GET',
        },
      });
      await Promise.resolve();
    });
    await act(async () => {
      reopenedGet.resolve(
        makeSampleDiscussionResponse({ reviewThreads: [unresolvedThread()] }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-review-thread-comment-rtc-kept')).not.toBeNull();
    expect(container.textContent).toContain('reply after reopened GET');
  });
});
