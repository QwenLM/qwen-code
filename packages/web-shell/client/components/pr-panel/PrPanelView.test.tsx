// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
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
  SAMPLE_HEAD_SHA,
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleDiscussionResponse,
  makeSampleFilesPayload,
  setControlValue,
} from '../../test/pr-panel-fixtures';
const workspaceGitHubPullRequestFiles = vi.fn();
const workspaceJsonRequest = vi.fn();
const workspaceMockState = {
  features: ['workspace_github_pr_decision', 'workspace_github_pr_actions'],
};
const TARGET_B = 'https://github.com/org/other/pull/108';
const REPO_CHANGED_ERROR = {
  status: 409,
  body: {
    error: 'The repository changed during the request.',
    code: 'github_repository_changed',
    retryable: true,
  },
};
const discussionWithThread = () =>
  vi.fn().mockResolvedValue(
    makeSampleDiscussionResponse({
      reviewThreads: [
        {
          id: 'rt-1',
          isResolved: false,
          isOutdated: false,
          viewerCanReply: true,
          viewerCanResolve: true,
          viewerCanUnresolve: false,
          path: 'src/a.ts',
          line: 12,
          diffSide: 'RIGHT',
          comments: [
            {
              id: 'rtc-1',
              author: 'reviewer',
              createdAt: '2026-12-24T00:00:00Z',
              body: 'Original review comment',
            },
          ],
        },
      ],
    }),
  );
const discussionB = () =>
  makeSampleDiscussionResponse({ url: TARGET_B, body: 'Other PR body.' });
const decisionB = () =>
  makeSampleDecisionResponse({}, { url: TARGET_B, title: 'Other PR title' });
const filesPayload = (
  path: string,
  prNodeId: string,
  viewedState: 'VIEWED' | 'UNVIEWED',
) =>
  makeSampleFilesPayload({
    prNodeId,
    viewedStateStatus: 'available',
    files: [{ path, additions: 1, deletions: 0, viewedState }],
  });
const commentResult = (
  id: string,
  body: string,
  overrides: Partial<Record<'author' | 'createdAt' | 'url', string>> = {},
): PrCreateCommentResult => ({
  v: 1,
  workspaceCwd: '/repo',
  prNumber: 108,
  comment: {
    id,
    author: overrides.author ?? 'maintainer-a',
    createdAt:
      overrides.createdAt ?? new Date(SAMPLE_NOW_SECONDS * 1000).toISOString(),
    body,
    url: overrides.url ?? `${SAMPLE_PR_URL}#issuecomment-999`,
  },
});
const mockClient = {
  workspaceByCwd: () => ({ workspaceGitHubPullRequestFiles }),
  workspaceJsonRequest,
};
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client: mockClient,
    capabilities: { features: workspaceMockState.features },
  }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let container: HTMLDivElement;
let root: Root;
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
          prUrl={SAMPLE_PR_URL}
          repo="org/repo"
          now={SAMPLE_NOW_SECONDS}
          {...props}
        />
      </I18nProvider>,
    );
  });
}
const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);
const unmount = () => {
  act(() => root.unmount());
  container.remove();
};
const expectHidden = (...ids: string[]) => {
  for (const id of ids) expect(byId(id)).toBeNull();
};
const expectVisible = (...ids: string[]) => {
  for (const id of ids) expect(byId(id)).not.toBeNull();
};
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  });
const clickId = async (id: string) => {
  await act(async () => byId(id)!.click());
  await flush();
};
const setDraft = (value: string) =>
  act(() =>
    setControlValue(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
      value,
    ),
  );
const openOverflowMenu = async () => {
  const trigger = byId<HTMLButtonElement>('pr-panel-overflow-trigger')!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
  });
  await flush();
};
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
  it('loads decision without fetching files on Summary, lazy-loads on Changes, filters, adds to chat, and refreshes', async () => {
    const onMetadataLoaded = vi.fn();
    const onAddToChatText = vi.fn();
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      makeSampleFilesPayload({ hiddenCount: 5 }),
    );
    mount({ onMetadataLoaded, onAddToChatText });
    await flush();
    expect(workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();
    expect(onMetadataLoaded).toHaveBeenCalledWith({
      title: 'feat(web-shell): right-panel PR view',
      state: 'open',
      isDraft: false,
      checks: 'failing',
    });
    expect(byId('pr-panel-changes-diff-badge')?.textContent).toContain(
      '+162−41',
    );
    expect(byId('pr-panel-merge-gate')?.textContent).toContain(
      'Ready to merge',
    );
    await clickId('pr-panel-refresh');
    expect(workspaceGitHubPullRequestFiles).not.toHaveBeenCalled();
    await clickId('pr-panel-tab-changes');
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
    expect(byId('pr-panel-files-truncated')?.textContent).toContain(
      '+5 more files',
    );
    act(() =>
      setControlValue(
        byId<HTMLInputElement>('pr-panel-file-filter')!,
        'modified.ts',
      ),
    );
    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(1);
    act(() => byId('pr-panel-file-add-to-chat')!.click());
    expect(onAddToChatText).toHaveBeenCalledWith(
      'PR #108 changed file: `packages/web-shell/modified.ts` (+42 / -6)',
    );
    await clickId('pr-panel-refresh');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(workspaceGitHubPullRequestFiles).toHaveBeenNthCalledWith(
      2,
      108,
      undefined,
      undefined,
      'org/repo',
      true,
    );
  });
  it('expands checks (filtering unsafe URLs), renders automation report add-to-chat, and copies PR link', async () => {
    const onAddToChatText = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    mount({ onAddToChatText });
    await flush();
    expect(byId('pr-panel-checks-list')).toBeNull();
    act(() => byId('pr-panel-checks-toggle')!.click());
    const rows = container.querySelectorAll(
      '[data-testid="pr-panel-check-row"]',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('unit-tests');
    expect(rows[0]?.querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/org/repo/actions/runs/901/job/11',
    );
    expect(rows[1]?.textContent).toContain('lint');
    expect(rows[1]?.querySelector('a')).toBeNull();
    act(() => byId('pr-panel-report-toggle-rule:verifier')!.click());
    expect(
      container.querySelector(
        '[data-testid="pr-panel-report-body-rule:verifier"] strong',
      )?.textContent,
    ).toBe('report');
    act(() => byId('pr-panel-report-add-to-chat-rule:verifier')!.click());
    expect(onAddToChatText.mock.calls[0]?.[0]).toContain('Sandbox Verifier');
    await clickId('pr-panel-copy-link');
    expect(writeText).toHaveBeenCalledWith(SAMPLE_PR_URL);
  });
  it('wires S2 discussion fetch, load-older deduplication, and inline comment append', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          comments: [
            {
              id: 'IC_OLD',
              kind: 'issue_comment',
              author: 'carol',
              createdAt: new Date(
                (SAMPLE_NOW_SECONDS - 2400) * 1000,
              ).toISOString(),
              body: 'Older historical comment.',
            },
            {
              id: 'IC_NEW',
              kind: 'issue_comment',
              author: 'alice',
              createdAt: new Date(
                (SAMPLE_NOW_SECONDS - 600) * 1000,
              ).toISOString(),
              body: 'Newest S2 comment.',
            },
          ],
          commentsHasMore: false,
          commentsBeforeCursor: undefined,
        }),
      );
    const createComment = vi
      .fn()
      .mockResolvedValue(commentResult('IC_POSTED', 'Ship it!'));
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    expect(byId('pr-discussion-body')?.textContent).toContain('Full S2');
    expect(byId('pr-discussion-comment-IC_NEW')).not.toBeNull();
    await clickId('pr-discussion-load-older');
    expect(fetchDiscussion).toHaveBeenCalledWith(
      expect.objectContaining({ before: 'cursor-1' }),
    );
    expect(
      container.querySelectorAll('[data-testid^="pr-discussion-comment-"]'),
    ).toHaveLength(2);
    expect(byId('pr-discussion-comment-IC_OLD')).not.toBeNull();
    setDraft('Ship it!');
    await clickId('pr-discussion-composer-submit');
    expect(createComment).toHaveBeenCalledWith('Ship it!', 'org/repo');
    expect(byId('pr-discussion-comment-IC_POSTED')?.textContent).toContain(
      'Ship it!',
    );
  });
  it('keeps the discussion comment draft when decision canonicalises URL casing', async () => {
    const { promise, resolve: resolveDecision } =
      Promise.withResolvers<ReturnType<typeof makeSampleDecisionResponse>>();
    workspaceJsonRequest.mockReturnValueOnce(promise);
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValue(makeSampleDiscussionResponse());
    mount({
      prUrl: 'https://github.com/org/repo/pull/108',
      discussionSupported: true,
      fetchDiscussion,
      createComment: vi.fn(),
    });
    await flush();
    const input = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    act(() => setControlValue(input, 'draft survives canonical URL casing'));
    await act(async () => {
      resolveDecision(
        makeSampleDecisionResponse(
          {},
          { url: 'https://github.com/Org/Repo/pull/108' },
        ),
      );
      await Promise.resolve();
    });
    await flush();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('draft survives canonical URL casing');
  });
  it('keeps the draft and blocks submit until the decision target is confirmed', async () => {
    const { promise, resolve: resolveDecision } =
      Promise.withResolvers<unknown>();
    workspaceJsonRequest.mockReturnValueOnce(promise);
    const createComment = vi
      .fn()
      .mockResolvedValue(
        commentResult('IC_AFTER_DECISION', 'comment before decision'),
      );
    mount({
      discussionSupported: true,
      fetchDiscussion: vi
        .fn()
        .mockResolvedValue(makeSampleDiscussionResponse()),
      createComment,
    });
    await flush();
    setDraft('comment before decision');
    expect(
      byId<HTMLButtonElement>('pr-discussion-composer-submit')!.disabled,
    ).toBe(true);
    await act(async () => {
      byId('pr-discussion-composer-input')!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    await flush();
    expect(createComment).not.toHaveBeenCalled();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')!.value,
    ).toBe('comment before decision');
    await act(async () => {
      resolveDecision(makeSampleDecisionResponse());
      await Promise.resolve();
    });
    await flush();
    expect(
      byId<HTMLButtonElement>('pr-discussion-composer-submit')!.disabled,
    ).toBe(false);
    await clickId('pr-discussion-composer-submit');
    expect(createComment).toHaveBeenCalledWith(
      'comment before decision',
      'org/repo',
    );
  });
  it('forwards draftStore keyed by stable PR identity across remounts', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValue(makeSampleDiscussionResponse());
    const draftStore = createPrPanelDraftStore();
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      createComment: vi.fn(),
      draftStore,
    };
    mount(props);
    await flush();
    const input = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    act(() => setControlValue(input, 'persisted draft'));
    unmount();
    mount(props);
    await flush();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('persisted draft');
  });
  it('keeps drafts isolated between workspaces for the same PR number', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValue(makeSampleDiscussionResponse());
    const draftStore = createPrPanelDraftStore();
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      createComment: vi.fn(),
      draftStore,
    };
    mount({ ...props, workspaceCwd: '/repo-a' });
    await flush();
    const input = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    act(() => setControlValue(input, 'draft from workspace A'));
    unmount();
    mount({ ...props, workspaceCwd: '/repo-b' });
    await flush();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
  });
  it('keeps drafts isolated between repositories in the same workspace for the same PR number', async () => {
    const urlA = 'https://github.com/OrgA/RepoA/pull/108';
    const urlB = 'https://github.com/OrgB/RepoB/pull/108';
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse({}, { url: urlA }))
      .mockResolvedValueOnce(makeSampleDecisionResponse({}, { url: urlB }))
      .mockResolvedValueOnce(makeSampleDecisionResponse({}, { url: urlA }));
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse({ url: urlA }))
      .mockResolvedValueOnce(makeSampleDiscussionResponse({ url: urlB }))
      .mockResolvedValueOnce(makeSampleDiscussionResponse({ url: urlA }));
    const draftStore = createPrPanelDraftStore();
    const baseProps = {
      discussionSupported: true,
      fetchDiscussion,
      createComment: vi.fn(),
      draftStore,
    };
    mount({ ...baseProps, repo: 'OrgA/RepoA', prUrl: urlA });
    await flush();
    const input = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    act(() => setControlValue(input, 'Repo A draft'));
    unmount();
    mount({ ...baseProps, repo: 'OrgB/RepoB', prUrl: urlB });
    await flush();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
    unmount();
    mount({ ...baseProps, repo: 'OrgA/RepoA', prUrl: urlA });
    await flush();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('Repo A draft');
  });
  it('delivers a reply result to the remounted panel after a layout switch', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = discussionWithThread();
    const { promise, resolve: resolveReply } =
      Promise.withResolvers<PrReviewThreadReplyResult>();
    const replyToReviewThread = vi.fn(() => promise);
    const draftStore = createPrPanelDraftStore();
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      replyToReviewThread,
      draftStore,
    };
    mount(props);
    await flush();
    await clickId('pr-review-thread-reply-open-rt-1');
    const input = byId<HTMLTextAreaElement>(
      'pr-review-thread-reply-input-rt-1',
    )!;
    act(() => setControlValue(input, 'reply across layout'));
    await act(async () => byId('pr-review-thread-reply-submit-rt-1')!.click());
    expect(replyToReviewThread).toHaveBeenCalledTimes(1);
    expect(replyToReviewThread.mock.calls[0]?.[2]).toBe('org/repo');
    expect(
      byId<HTMLTextAreaElement>('pr-review-thread-reply-input-rt-1')?.disabled,
    ).toBe(true);
    unmount();
    mount(props);
    await flush();
    const inputAfter = byId<HTMLTextAreaElement>(
      'pr-review-thread-reply-input-rt-1',
    )!;
    expect(inputAfter.value).toBe('reply across layout');
    expect(inputAfter.disabled).toBe(true);
    await act(async () => {
      resolveReply({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        threadId: 'rt-1',
        comment: {
          id: 'rtc-new',
          author: 'wenshao',
          createdAt: '2026-12-24T00:01:00Z',
          body: 'reply across layout',
        },
      });
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-review-thread-reply-form-rt-1')).toBeNull();
    expect(container.textContent).toContain('reply across layout');
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
  });
  it('delivers a comment result to the remounted panel after a layout switch', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValue(makeSampleDiscussionResponse());
    const { promise, resolve: resolveComment } =
      Promise.withResolvers<PrCreateCommentResult>();
    const createComment = vi.fn(() => promise);
    const draftStore = createPrPanelDraftStore();
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      createComment,
      draftStore,
    };
    mount(props);
    await flush();
    const input = byId<HTMLTextAreaElement>('pr-discussion-composer-input')!;
    act(() => setControlValue(input, 'comment across layout'));
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    expect(createComment).toHaveBeenCalledTimes(1);
    unmount();
    mount(props);
    await flush();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('comment across layout');
    await act(async () => {
      resolveComment(
        commentResult('IC_CROSS', 'comment across layout', {
          author: 'wenshao',
          createdAt: '2026-12-24T00:02:00Z',
        }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
    expect(container.textContent).toContain('comment across layout');
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
  });
  it('delivers reply failure feedback to the remounted panel after a layout switch', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = discussionWithThread();
    const { promise, reject: rejectReply } =
      Promise.withResolvers<PrReviewThreadReplyResult>();
    const replyToReviewThread = vi.fn(() => promise);
    const draftStore = createPrPanelDraftStore();
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      replyToReviewThread,
      draftStore,
    };
    mount(props);
    await flush();
    await clickId('pr-review-thread-reply-open-rt-1');
    const input = byId<HTMLTextAreaElement>(
      'pr-review-thread-reply-input-rt-1',
    )!;
    act(() => setControlValue(input, 'reply kept after failure'));
    await act(async () => byId('pr-review-thread-reply-submit-rt-1')!.click());
    unmount();
    mount(props);
    await flush();
    await act(async () => {
      rejectReply(new Error('Reply failed after layout switch'));
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-review-thread-reply-error-rt-1')?.textContent).toContain(
      'Reply failed after layout switch',
    );
    const inputAfter = byId<HTMLTextAreaElement>(
      'pr-review-thread-reply-input-rt-1',
    );
    expect(inputAfter?.value).toBe('reply kept after failure');
    expect(inputAfter?.disabled).toBe(false);
  });
  it('delivers thread resolution pending state and result to the remounted panel', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = discussionWithThread();
    const { promise, resolve: resolveThread } =
      Promise.withResolvers<PrReviewThreadResolutionResult>();
    const setReviewThreadResolution = vi.fn(() => promise);
    const draftStore = createPrPanelDraftStore();
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      setReviewThreadResolution,
      draftStore,
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-review-thread-resolve-rt-1')!.click());
    expect(setReviewThreadResolution.mock.calls[0]?.[2]).toBe('org/repo');
    unmount();
    mount(props);
    await flush();
    const pendingResolve = byId<HTMLButtonElement>(
      'pr-review-thread-resolve-rt-1',
    )!;
    expect(pendingResolve.disabled).toBe(true);
    await act(async () => {
      resolveThread({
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
    await flush();
    expect(byId('pr-review-thread-resolve-rt-1')).toBeNull();
    expect(byId('pr-review-thread-unresolve-rt-1')).not.toBeNull();
  });
  it('delivers reaction pending state, results, and failure feedback to the remounted panel', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const discussionResponse = () =>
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
        commentsHasMore: false,
      });
    const fetchDiscussion = vi
      .fn()
      .mockImplementation(async () => discussionResponse());
    const first = Promise.withResolvers<PrReactionMutationResult>();
    const second = Promise.withResolvers<PrReactionMutationResult>();
    const toggleReaction = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const draftStore = createPrPanelDraftStore();
    const props = {
      discussionSupported: true,
      fetchDiscussion,
      discussionActionsSupported: true,
      toggleReaction,
      draftStore,
    };
    mount(props);
    await flush();
    await act(async () => byId('pr-reaction-pill-IC_NEW-THUMBS_UP')!.click());
    expect(toggleReaction.mock.calls[0]?.[3]).toBe('org/repo');
    unmount();
    mount(props);
    await flush();
    const pendingPill = byId<HTMLButtonElement>(
      'pr-reaction-pill-IC_NEW-THUMBS_UP',
    )!;
    expect(pendingPill.disabled).toBe(true);
    await act(async () => {
      first.resolve({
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
    await flush();
    const updatedPill = byId<HTMLButtonElement>(
      'pr-reaction-pill-IC_NEW-THUMBS_UP',
    )!;
    expect(updatedPill.textContent).toContain('2');
    expect(updatedPill.getAttribute('aria-pressed')).toBe('true');
    // A failed reaction after another layout switch surfaces its error.
    await act(async () => byId('pr-reaction-pill-IC_NEW-THUMBS_UP')!.click());
    unmount();
    mount(props);
    await flush();
    await act(async () => {
      second.reject(new Error('Reaction timeout'));
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-reaction-error-IC_NEW')?.textContent).toContain(
      'Reaction timeout',
    );
    expect(
      byId<HTMLButtonElement>('pr-reaction-pill-IC_NEW-THUMBS_UP')?.disabled,
    ).toBe(false);
  });
  it('keeps the discussion in time order after loading older comments', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          comments: [
            {
              id: 'PRR_REVIEW',
              kind: 'review',
              author: 'bob',
              state: 'COMMENTED',
              createdAt: new Date(
                (SAMPLE_NOW_SECONDS - 1200) * 1000,
              ).toISOString(),
              body: 'Review submitted before the older comment.',
            },
            {
              id: 'IC_NEW',
              kind: 'issue_comment',
              author: 'alice',
              createdAt: new Date(
                (SAMPLE_NOW_SECONDS - 600) * 1000,
              ).toISOString(),
              body: 'Newest S2 comment.',
            },
          ],
          commentsHasMore: true,
          commentsBeforeCursor: 'cursor-1',
        }),
      )
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          comments: [
            {
              id: 'IC_OLD',
              kind: 'issue_comment',
              author: 'carol',
              createdAt: new Date(
                (SAMPLE_NOW_SECONDS - 900) * 1000,
              ).toISOString(),
              body: 'Older comment, posted after the review.',
            },
          ],
          commentsHasMore: false,
          commentsBeforeCursor: undefined,
        }),
      );
    mount({ discussionSupported: true, fetchDiscussion });
    await flush();
    await clickId('pr-discussion-load-older');
    const renderedIds = Array.from(
      container.querySelectorAll('[data-testid^="pr-discussion-comment-"]'),
    ).map((el) => el.getAttribute('data-testid'));
    expect(renderedIds).toEqual([
      'pr-discussion-comment-PRR_REVIEW',
      'pr-discussion-comment-IC_OLD',
      'pr-discussion-comment-IC_NEW',
    ]);
  });
  it('resets the load-older latch when a refresh supersedes an in-flight older page', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    let resolveOlderPage!: (
      value: ReturnType<typeof makeSampleDiscussionResponse>,
    ) => void;
    const olderPage = new Promise<
      ReturnType<typeof makeSampleDiscussionResponse>
    >((resolve) => {
      resolveOlderPage = resolve;
    });
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockReturnValueOnce(olderPage)
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          comments: [
            {
              id: 'IC_FRESH',
              kind: 'issue_comment',
              author: 'alice',
              createdAt: new Date(
                (SAMPLE_NOW_SECONDS - 300) * 1000,
              ).toISOString(),
              body: 'Fresh first page comment.',
            },
          ],
          commentsHasMore: true,
          commentsBeforeCursor: 'cursor-2',
        }),
      )
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          comments: [
            {
              id: 'IC_OLDER_2',
              kind: 'issue_comment',
              author: 'carol',
              createdAt: new Date(
                (SAMPLE_NOW_SECONDS - 7200) * 1000,
              ).toISOString(),
              body: 'Older page after refresh.',
            },
          ],
          commentsHasMore: false,
          commentsBeforeCursor: undefined,
        }),
      );
    mount({ discussionSupported: true, fetchDiscussion });
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(1);
    await act(async () => byId('pr-discussion-load-older')!.click());
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    await clickId('pr-panel-refresh');
    expect(fetchDiscussion).toHaveBeenCalledTimes(3);
    expect(byId('pr-discussion-comment-IC_FRESH')?.textContent).toContain(
      'Fresh first page comment.',
    );
    await act(async () => {
      resolveOlderPage(
        makeSampleDiscussionResponse({
          commentsHasMore: false,
          commentsBeforeCursor: undefined,
        }),
      );
      await Promise.resolve();
    });
    await flush();
    const loadOlder = byId<HTMLButtonElement>('pr-discussion-load-older');
    expect(loadOlder).not.toBeNull();
    expect(loadOlder!.disabled).toBe(false);
    expect(loadOlder!.textContent).not.toContain('Loading older comments');
    await clickId('pr-discussion-load-older');
    expect(fetchDiscussion).toHaveBeenCalledTimes(4);
    expect(byId('pr-discussion-comment-IC_OLDER_2')?.textContent).toContain(
      'Older page after refresh.',
    );
  });
  it('tracks loaded discussion outside the state updater when posting a comment', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    let resolveComment!: (value: PrCreateCommentResult) => void;
    const commentPromise = new Promise<PrCreateCommentResult>((resolve) => {
      resolveComment = resolve;
    });
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValue(makeSampleDiscussionResponse());
    const createComment = vi.fn().mockReturnValue(commentPromise);
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(1);
    setDraft('Ship it!');
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    await act(async () => {
      byId('pr-panel-refresh')!.click();
      resolveComment(commentResult('IC_POSTED', 'Ship it!'));
      await Promise.resolve();
    });
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    expect(byId('pr-discussion-comment-IC_POSTED')?.textContent).toContain(
      'Ship it!',
    );
  });
  it('keeps an unsent comment draft while switching between Summary and Changes', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValue(makeSampleDiscussionResponse());
    const createComment = vi.fn();
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    setDraft('Half-written review note');
    await clickId('pr-panel-tab-changes');
    expect(byId('pr-discussion-timeline')?.hidden).toBe(true);
    await clickId('pr-panel-tab-summary');
    expect(byId('pr-discussion-timeline')?.hidden).toBe(false);
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('Half-written review note');
    expect(createComment).not.toHaveBeenCalled();
  });
  it('invalidates a mismatched files snapshot when Update branch changes the head', async () => {
    const headB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce({ updated: true, message: 'Branch updated.' })
      .mockResolvedValueOnce(
        makeSampleDecisionResponse({}, { headSha: headB }),
      );
    let resolveStaleFiles!: (
      value: ReturnType<typeof makeSampleFilesPayload>,
    ) => void;
    const staleFiles = new Promise<ReturnType<typeof makeSampleFilesPayload>>(
      (resolve) => {
        resolveStaleFiles = resolve;
      },
    );
    workspaceGitHubPullRequestFiles
      .mockReturnValueOnce(staleFiles)
      .mockResolvedValueOnce(
        makeSampleFilesPayload({
          headSha: headB,
          additions: 4,
          deletions: 1,
          files: [
            {
              path: 'packages/web-shell/new-B.ts',
              additions: 4,
              deletions: 1,
            },
          ],
        }),
      );
    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    await clickId('pr-panel-tab-summary');
    const trigger = byId<HTMLButtonElement>('pr-panel-overflow-trigger')!;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    await act(async () =>
      document.body
        .querySelector<HTMLElement>(
          '[data-testid="pr-panel-menu-update-branch"]',
        )!
        .click(),
    );
    await flush();
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/update-branch?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/update-branch',
      expect.objectContaining({
        method: 'POST',
        body: { expectedHeadSha: SAMPLE_HEAD_SHA },
      }),
    );
    expect(byId('pr-panel-meta')?.textContent).toContain(headB.slice(0, 7));
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-files-head-sha')?.textContent).toContain(
      headB.slice(0, 7),
    );
    expect(
      container.querySelector('[data-testid="pr-panel-files-list"]')
        ?.textContent,
    ).toContain('new-B.ts');
    await act(async () => {
      resolveStaleFiles(makeSampleFilesPayload());
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-panel-files-head-sha')?.textContent).toContain(
      headB.slice(0, 7),
    );
    const filesText = container.querySelector(
      '[data-testid="pr-panel-files-list"]',
    )?.textContent;
    expect(filesText).toContain('new-B.ts');
    expect(filesText).not.toContain('new-file.ts');
  });
  it('re-fetches files when overlapping reads both return the stale head after Update branch', async () => {
    const headB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce({ updated: true, message: 'Branch updated.' })
      .mockResolvedValueOnce(
        makeSampleDecisionResponse({}, { headSha: headB }),
      );
    let resolveSharedA!: (
      value: ReturnType<typeof makeSampleFilesPayload>,
    ) => void;
    const sharedReadA = new Promise<ReturnType<typeof makeSampleFilesPayload>>(
      (resolve) => {
        resolveSharedA = resolve;
      },
    );
    const payloadA = makeSampleFilesPayload({
      headSha: SAMPLE_HEAD_SHA,
      files: [
        { path: 'packages/web-shell/old-A.ts', additions: 1, deletions: 1 },
      ],
    });
    const payloadB = makeSampleFilesPayload({
      headSha: headB,
      additions: 4,
      deletions: 1,
      files: [
        { path: 'packages/web-shell/new-B.ts', additions: 4, deletions: 1 },
      ],
    });
    workspaceGitHubPullRequestFiles
      .mockReturnValueOnce(sharedReadA)
      .mockReturnValueOnce(sharedReadA)
      .mockResolvedValueOnce(payloadB);
    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
    await clickId('pr-panel-tab-summary');
    const trigger = byId<HTMLButtonElement>('pr-panel-overflow-trigger')!;
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    await flush();
    await act(async () =>
      document.body
        .querySelector<HTMLElement>(
          '[data-testid="pr-panel-menu-update-branch"]',
        )!
        .click(),
    );
    await flush();
    expect(byId('pr-panel-meta')?.textContent).toContain(headB.slice(0, 7));
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-files-list')).toBeNull();
    await act(async () => {
      resolveSharedA(payloadA);
      await Promise.resolve();
    });
    await flush();
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(3);
    expect(workspaceGitHubPullRequestFiles).toHaveBeenNthCalledWith(
      3,
      108,
      undefined,
      undefined,
      'org/repo',
      true,
    );
    expect(byId('pr-panel-files-head-sha')?.textContent).toContain(
      headB.slice(0, 7),
    );
    const filesText = byId('pr-panel-files-list')?.textContent;
    expect(filesText).toContain('new-B.ts');
    expect(filesText).not.toContain('old-A.ts');
    expectVisible('pr-panel-review-btn', 'pr-panel-merge-btn');
  });
  it('blocks Review and Merge and discards files while the files snapshot head keeps mismatching', async () => {
    const headB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce(
        makeSampleDecisionResponse({}, { headSha: headB }),
      );
    workspaceGitHubPullRequestFiles.mockResolvedValue(
      makeSampleFilesPayload({
        headSha: headB,
        files: [
          {
            path: 'packages/web-shell/mismatched.ts',
            additions: 3,
            deletions: 1,
          },
        ],
      }),
    );
    mount();
    await flush();
    expectVisible('pr-panel-review-btn', 'pr-panel-merge-btn');
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-files-list')).toBeNull();
    expect(byId('pr-panel-files-error')).not.toBeNull();
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    await clickId('pr-panel-files-retry');
    expect(byId('pr-panel-files-list')?.textContent).toContain('mismatched.ts');
    expectVisible('pr-panel-review-btn', 'pr-panel-merge-btn');
  });
  it('keeps a posted comment when an earlier refresh snapshot settles late', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    let resolveRefresh!: (value: PrDiscussionResponse) => void;
    const refreshPromise = new Promise<PrDiscussionResponse>((resolve) => {
      resolveRefresh = resolve;
    });
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockReturnValueOnce(refreshPromise);
    const createComment = vi.fn().mockResolvedValue(
      commentResult('IC_POSTED_LATE', 'Late comment.', {
        url: `${SAMPLE_PR_URL}#issuecomment-777`,
      }),
    );
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(1);
    await clickId('pr-panel-refresh');
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    setDraft('Late comment.');
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    await flush();
    expect(createComment).toHaveBeenCalledWith('Late comment.', 'org/repo');
    expect(byId('pr-discussion-comment-IC_POSTED_LATE')?.textContent).toContain(
      'Late comment.',
    );
    await act(async () => {
      resolveRefresh(makeSampleDiscussionResponse());
      await Promise.resolve();
    });
    await flush();
    expect(
      container.querySelectorAll(
        '[data-testid="pr-discussion-comment-IC_POSTED_LATE"]',
      ),
    ).toHaveLength(1);
    expect(byId('pr-discussion-comment-IC_POSTED_LATE')?.textContent).toContain(
      'Late comment.',
    );
  });
  it('removes a deleted comment on refreshes started after submission completed', async () => {
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          body: 'Updated PR description v2.',
          commentsHasMore: false,
          commentsBeforeCursor: undefined,
        }),
      )
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          body: 'Updated PR description v3.',
          commentsHasMore: false,
          commentsBeforeCursor: undefined,
        }),
      );
    const result = commentResult(
      'IC_DELETED_ON_GH',
      'Temporary comment deleted on GitHub.',
    );
    const createComment = vi.fn().mockResolvedValue(result);
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    setDraft('Temporary comment deleted on GitHub.');
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    await flush();
    expect(
      byId('pr-discussion-comment-IC_DELETED_ON_GH')?.textContent,
    ).toContain('Temporary comment deleted on GitHub.');
    await clickId('pr-panel-refresh');
    expect(container.textContent).toContain('Updated PR description v2.');
    expect(byId('pr-discussion-comment-IC_DELETED_ON_GH')).toBeNull();
    await clickId('pr-panel-refresh');
    expect(container.textContent).toContain('Updated PR description v3.');
    expect(byId('pr-discussion-comment-IC_DELETED_ON_GH')).toBeNull();
  });
  it('pins implicit actions to the displayed decision without pinning subsequent refreshes', async () => {
    const base = { v: 1, workspaceCwd: '/repo', prNumber: 108 };
    const draft = makeSampleDecisionResponse(
      {},
      { url: TARGET_B, state: 'draft', isDraft: true },
    );
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce({ added: [], removed: ['enhancement'] })
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({
        ...base,
        action: 'ready',
        state: 'open',
        isDraft: false,
      })
      .mockResolvedValueOnce(decisionB());
    mount({ repo: undefined });
    await flush();
    await act(async () =>
      byId('pr-panel-labels')!.querySelector('button')!.click(),
    );
    await flush();
    await clickId('pr-panel-mark-ready-btn');
    expect(workspaceJsonRequest.mock.calls.map(([, path]) => path)).toEqual([
      '/github/prs/108/decision',
      '/github/prs/108/labels?repo=github.com%2Forg%2Frepo',
      '/github/prs/108/decision?refresh=1',
      '/github/prs/108/state?repo=github.com%2Forg%2Fother',
      '/github/prs/108/decision?refresh=1',
    ]);
  });
  it('disables action and comment controls when the displayed URL cannot bind to this PR', async () => {
    const url = 'https://github.com/org/other/pull/999';
    workspaceJsonRequest.mockResolvedValue(
      makeSampleDecisionResponse({}, { url, state: 'draft', isDraft: true }),
    );
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValue(makeSampleDiscussionResponse({ url }));
    mount({
      repo: undefined,
      prUrl: url,
      discussionSupported: true,
      fetchDiscussion,
      createComment: vi.fn(),
    });
    await flush();
    expectHidden(
      'pr-panel-review-btn',
      'pr-panel-mark-ready-btn',
      'pr-panel-overflow-trigger',
    );
    setDraft('blocked draft');
    const submit = byId<HTMLButtonElement>('pr-discussion-composer-submit');
    expect(submit?.disabled).toBe(true);
  });
  it('respects permissions, shows Mark ready on draft PRs, confirms Close PR, and handles triage/legacy/repo selectors', async () => {
    const remount = (props?: Partial<PrPanelViewProps>) => {
      unmount();
      mount(props);
    };
    workspaceJsonRequest.mockResolvedValue(
      makeSampleDecisionResponse({}, { state: 'draft', isDraft: true }),
    );
    mount();
    await flush();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    expect(byId('pr-panel-mark-ready-btn')).not.toBeNull();
    workspaceJsonRequest.mockResolvedValue(
      makeSampleDecisionResponse({}, { viewerPermission: 'read' }),
    );
    remount();
    await flush();
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    expect(byId('pr-panel-overflow-trigger')).toBeNull();
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        action: 'close',
        state: 'closed',
        isDraft: false,
      })
      .mockResolvedValueOnce(
        makeSampleDecisionResponse({}, { state: 'closed' }),
      );
    remount();
    await flush();
    await openOverflowMenu();
    await act(async () =>
      document.body
        .querySelector<HTMLElement>('[data-testid="pr-panel-menu-close-pr"]')!
        .click(),
    );
    await flush();
    expect(byId('pr-panel-close-confirm-bar')?.textContent).toContain(
      'Close pull request #108?',
    );
    await clickId('pr-panel-close-confirm-btn');
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/state?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/state',
      expect.objectContaining({ method: 'POST', body: { action: 'close' } }),
    );
    expect(byId('pr-panel-feedback')?.textContent).toContain(
      'PR state updated.',
    );
    workspaceJsonRequest
      .mockResolvedValueOnce(
        makeSampleDecisionResponse({}, { viewerPermission: 'triage' }),
      )
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        labels: [{ name: 'enhancement' }, { name: 'bug' }],
      })
      .mockResolvedValueOnce(
        makeSampleDecisionResponse(
          {},
          {
            viewerPermission: 'triage',
            labels: [{ name: 'enhancement' }, { name: 'bug' }],
          },
        ),
      );
    remount();
    await flush();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    await openOverflowMenu();
    expect(
      document.body.querySelector('[data-testid="pr-panel-menu-close-pr"]'),
    ).toBeNull();
    await act(async () =>
      document.body
        .querySelector<HTMLElement>(
          '[data-testid="pr-panel-menu-edit-labels"]',
        )!
        .click(),
    );
    await flush();
    act(() =>
      setControlValue(byId<HTMLInputElement>('pr-panel-label-input')!, 'bug'),
    );
    await clickId('pr-panel-label-add');
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/labels?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/labels',
      expect.objectContaining({ method: 'POST', body: { add: ['bug'] } }),
    );
    workspaceJsonRequest.mockResolvedValueOnce(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockResolvedValueOnce(
      makeSampleFilesPayload(),
    );
    remount({
      repo: 'OtherOrg/other-repo',
    });
    await flush();
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/decision?repo=OtherOrg%2Fother-repo',
      'GET /workspaces/:workspace/github/prs/:number/decision',
      expect.anything(),
    );
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledWith(
      108,
      undefined,
      undefined,
      'OtherOrg/other-repo',
    );
    workspaceMockState.features = [];
    workspaceGitHubPullRequestFiles
      .mockRejectedValueOnce(REPO_CHANGED_ERROR)
      .mockResolvedValue(makeSampleFilesPayload());
    remount({ initialTitle: 'Legacy Daemon PR' });
    await flush();
    expect(byId('pr-panel-decision-unsupported')).not.toBeNull();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-files-retry');
    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(3);
  });
  it('pins discussion-only comments to the displayed URL on legacy daemons', async () => {
    workspaceMockState.features = [];
    const createComment = vi
      .fn()
      .mockResolvedValue(commentResult('IC_NEW_B', 'For B'));
    mount({
      repo: undefined,
      discussionSupported: true,
      fetchDiscussion: vi.fn().mockResolvedValue(discussionB()),
      createComment,
    });
    await flush();
    setDraft('For B');
    await clickId('pr-discussion-composer-submit');
    expect(createComment).toHaveBeenCalledWith('For B', 'github.com/org/other');
  });
  it('opens Review dialog, reruns failed CI, falls back to decision excerpts, and retries Changes errors', async () => {
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        rerunRunIds: ['901'],
        skippedRunIds: [],
        failedRuns: [],
      })
      .mockResolvedValueOnce(makeSampleDecisionResponse());
    mount();
    await flush();
    expect(byId('pr-discussion-body')?.textContent).toContain(
      'Summary excerpt from decision.',
    );
    expect(byId('pr-discussion-comment-IC_FALLBACK')?.textContent).toContain(
      'Fallback recent comment.',
    );
    await clickId('pr-panel-review-btn');
    expect(document.body.textContent).toContain('Review PR #108');
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await flush();
    act(() => byId('pr-panel-checks-toggle')!.click());
    await clickId('pr-panel-checks-rerun-ci');
    expect(workspaceJsonRequest).toHaveBeenCalledWith(
      '%2Frepo',
      '/github/prs/108/rerun-failed-checks?repo=org%2Frepo',
      'POST /workspaces/:workspace/github/prs/:number/rerun-failed-checks',
      expect.objectContaining({
        method: 'POST',
        body: { expectedHeadSha: SAMPLE_HEAD_SHA, runIds: ['901'] },
      }),
    );
    workspaceGitHubPullRequestFiles
      .mockRejectedValueOnce({ body: { error: 'rate limit exceeded' } })
      .mockResolvedValueOnce(makeSampleFilesPayload());
    await clickId('pr-panel-tab-changes');
    expect(byId('pr-panel-files-error')?.textContent).toContain(
      'rate limit exceeded',
    );
    await clickId('pr-panel-files-retry');
    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(3);
  });
  it('clears stale decision and discussion writes when a refresh reports a repository change', async () => {
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockRejectedValueOnce(REPO_CHANGED_ERROR)
      .mockResolvedValue(discussionB());
    const pendingComment = Promise.withResolvers<PrCreateCommentResult>();
    const createComment = vi.fn(() => pendingComment.promise);
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockRejectedValueOnce(REPO_CHANGED_ERROR)
      .mockResolvedValueOnce(decisionB());
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    expect(byId('pr-panel-labels')?.querySelector('button')).not.toBeNull();
    expectVisible('pr-panel-merge-btn', 'pr-discussion-composer-submit');
    setDraft('Draft on A.');
    await clickId('pr-discussion-composer-submit');
    expect(createComment).toHaveBeenCalledWith('Draft on A.', 'org/repo');
    await clickId('pr-panel-refresh');
    expectHidden(
      'pr-panel-labels',
      'pr-panel-merge-btn',
      'pr-panel-overflow-trigger',
      'pr-discussion-composer-submit',
    );
    expect(container.textContent).not.toContain('Other PR body.');
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(byId('pr-panel-decision-error')?.textContent).toContain(
      'repository changed',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledTimes(2);
    await clickId('pr-panel-decision-retry');
    expectVisible('pr-panel-merge-btn', 'pr-discussion-composer-submit');
    expect(container.textContent).toContain('Other PR body.');
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
    await act(async () => {
      pendingComment.reject({
        status: 502,
        body: { error: 'A submit failed' },
      });
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-discussion-composer-error')).toBeNull();
    expect(fetchDiscussion).toHaveBeenCalledTimes(3);
    const refresh = Promise.withResolvers();
    workspaceJsonRequest.mockReturnValueOnce(refresh.promise);
    await clickId('pr-panel-refresh');
    expectHidden('pr-panel-merge-btn', 'pr-discussion-composer-submit');
    expect(byId('pr-panel-labels')?.querySelector('button')).toBeNull();
    await act(async () => {
      refresh.reject({
        status: 502,
        body: { error: 'temporary decision failure' },
      });
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-panel-labels')).not.toBeNull();
    expect(byId('pr-panel-labels')?.querySelector('button')).toBeNull();
    expectHidden('pr-panel-merge-btn', 'pr-discussion-composer-submit');
  });
  it('resets the discussion draft and ignores stale decision/comments when a successful refresh changes target', async () => {
    workspaceGitHubPullRequestFiles
      .mockResolvedValueOnce(filesPayload('only-A.ts', 'PR_A', 'VIEWED'))
      .mockResolvedValueOnce(filesPayload('only-B.ts', 'PR_B', 'UNVIEWED'));
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockResolvedValueOnce(discussionB());
    const stale = Promise.withResolvers();
    const posted = Promise.withResolvers<PrCreateCommentResult>();
    const createComment = vi.fn(() => posted.promise);
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(decisionB());
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    await clickId('pr-panel-tab-changes');
    expect(byId('pr-panel-files-list')?.textContent).toContain('only-A.ts');
    await clickId('pr-panel-tab-summary');
    setDraft('Draft on A.');
    await clickId('pr-discussion-composer-submit');
    expect(createComment).toHaveBeenCalledWith('Draft on A.', 'org/repo');
    await clickId('pr-panel-refresh');
    await flush();
    expect(container.textContent).toContain('Other PR body.');
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.disabled,
    ).toBe(false);
    await act(async () => stale.resolve(makeSampleDecisionResponse()));
    expect(container.textContent).toContain('Other PR title');
    await act(async () => {
      posted.resolve(
        commentResult('IC_LATE_A', 'Late A comment', { author: 'dev' }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(container.textContent).not.toContain('Late A comment');
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-files-list')?.textContent).toContain('only-B.ts');
  });
  it('invalidates a mismatched decision and reloads it when discussion retry switches target', async () => {
    workspaceGitHubPullRequestFiles
      .mockResolvedValueOnce(filesPayload('only-A.ts', 'PR_A', 'VIEWED'))
      .mockResolvedValueOnce(filesPayload('only-B.ts', 'PR_B', 'UNVIEWED'));
    const fetchDiscussion = vi
      .fn()
      .mockRejectedValueOnce({
        status: 502,
        body: { error: 'discussion failed' },
      })
      .mockResolvedValue(discussionB());
    const decision = Promise.withResolvers();
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockReturnValueOnce(decision.promise);
    mount({ discussionSupported: true, fetchDiscussion });
    await flush();
    await clickId('pr-panel-tab-changes');
    expect(byId('pr-panel-files-list')?.textContent).toContain('only-A.ts');
    await clickId('pr-panel-tab-summary');
    await openOverflowMenu();
    await act(async () =>
      document.body
        .querySelector<HTMLElement>('[data-testid="pr-panel-menu-close-pr"]')!
        .click(),
    );
    await flush();
    expect(byId('pr-panel-close-confirm-bar')).not.toBeNull();
    expect(byId('pr-panel-labels')?.querySelector('button')).not.toBeNull();
    await clickId('pr-discussion-retry');
    await flush();
    expect(container.textContent).toContain('Other PR body.');
    expect(byId('pr-panel-labels')).toBeNull();
    await act(async () => decision.resolve(decisionB()));
    expect(container.textContent).toContain('Other PR title');
    expect(byId('pr-panel-close-confirm-bar')).toBeNull();
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-files-list')?.textContent).toContain('only-B.ts');
  });
  it('clears a loaded decision when only the discussion reports a repository change', async () => {
    const discussion = Promise.withResolvers();
    const fetchDiscussion = vi
      .fn()
      .mockReturnValueOnce(discussion.promise)
      .mockResolvedValueOnce(discussionB());
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce(decisionB());
    mount({
      discussionSupported: true,
      fetchDiscussion,
      createComment: vi.fn(),
    });
    await flush();
    expect(byId('pr-discussion-composer-submit')).not.toBeNull();
    await clickId('pr-panel-review-btn');
    expect(
      document.body.querySelector('[data-testid="pr-review-body-input"]'),
    ).not.toBeNull();
    await act(async () => {
      discussion.reject(REPO_CHANGED_ERROR);
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-panel-decision-error')?.textContent).toContain(
      'repository changed',
    );
    expect(byId('pr-panel-merge-btn')).toBeNull();
    expect(byId('pr-discussion-composer-submit')).toBeNull();
    await clickId('pr-panel-decision-retry');
    await flush();
    expect(container.textContent).toContain('Other PR title');
    expect(container.textContent).toContain('Other PR body.');
    expect(byId('pr-discussion-composer-submit')).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="pr-review-body-input"]'),
    ).toBeNull();
  });
  it('reconfirms the target when initial decision and discussion disagree in either order', async () => {
    const run = async (decisionFirst: boolean) => {
      const pendingDecision = Promise.withResolvers();
      const pendingDiscussion = Promise.withResolvers();
      workspaceJsonRequest
        .mockReturnValueOnce(
          decisionFirst
            ? Promise.resolve(makeSampleDecisionResponse())
            : pendingDecision.promise,
        )
        .mockResolvedValueOnce(decisionB());
      const fetchDiscussion = vi
        .fn()
        .mockReturnValue(
          decisionFirst
            ? pendingDiscussion.promise
            : Promise.resolve(discussionB()),
        );
      mount({
        discussionSupported: true,
        fetchDiscussion,
        createComment: vi.fn(),
      });
      await flush();
      if (decisionFirst) {
        expect(container.textContent).toContain(
          'feat(web-shell): right-panel PR view',
        );
        pendingDiscussion.resolve(discussionB());
      } else {
        expect(container.textContent).toContain('Other PR body.');
        pendingDecision.resolve(makeSampleDecisionResponse());
      }
      await flush();
      expect(byId('pr-panel-decision-error')?.textContent).toContain(
        'repository changed',
      );
      expect(byId('pr-discussion-composer-submit')).toBeNull();
      expect(container.textContent).not.toContain('Other PR body.');
      if (decisionFirst) {
        await clickId('pr-panel-decision-retry');
        await flush();
        expect(container.textContent).toContain('Other PR title');
        expect(container.textContent).toContain('Other PR body.');
        expect(byId('pr-discussion-composer-submit')).not.toBeNull();
      }
      unmount();
    };
    await run(true);
    await run(false);
  });
  it.each([
    REPO_CHANGED_ERROR,
    {
      status: 502,
      body: {
        code: 'github_repository_unconfirmed',
        error: 'Cannot verify repository.',
      },
    },
  ])(
    'pauses writes after files status $status until manual retry confirms the target',
    async (failure) => {
      const decision = Promise.withResolvers();
      const files = Promise.withResolvers();
      workspaceJsonRequest
        .mockResolvedValueOnce(makeSampleDecisionResponse())
        .mockReturnValueOnce(decision.promise);
      workspaceGitHubPullRequestFiles
        .mockReturnValueOnce(files.promise)
        .mockResolvedValueOnce(makeSampleFilesPayload());
      mount({
        discussionSupported: true,
        fetchDiscussion: vi
          .fn()
          .mockResolvedValue(makeSampleDiscussionResponse()),
        createComment: vi.fn(),
        draftStore: createPrPanelDraftStore(),
        repo: undefined,
      });
      await flush();
      setDraft('draft on A');
      await clickId('pr-panel-tab-changes');
      expect(byId('pr-panel-files-loading')).not.toBeNull();
      await act(async () => files.reject(failure));
      await flush();
      expect(byId('pr-panel-files-error')?.textContent).toContain(
        failure.body.error,
      );
      expect(byId('pr-panel-files-list')).toBeNull();
      await clickId('pr-panel-tab-summary');
      expect(byId('pr-panel-decision-error')?.textContent).toContain(
        failure.body.error,
      );
      expect(byId('pr-discussion-composer-submit')).toBeNull();
      expect(container.textContent).not.toContain('Full S2');
      await clickId('pr-panel-tab-changes');
      expect(workspaceJsonRequest).toHaveBeenCalledTimes(1);
      expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
      await clickId('pr-panel-files-retry');
      expect(workspaceJsonRequest).toHaveBeenCalledTimes(2);
      expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(1);
      await act(async () => decision.resolve(makeSampleDecisionResponse()));
      await flush();
      expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
      expect(byId('pr-panel-files-list')).not.toBeNull();
      await clickId('pr-panel-tab-summary');
      expect(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
      ).toBe('draft on A');
    },
  );
  it('acknowledges a successful comment even when the panel reset while posting', async () => {
    const pending = Promise.withResolvers<PrCreateCommentResult>();
    const createComment = vi.fn(() => pending.promise);
    workspaceJsonRequest.mockResolvedValue(makeSampleDecisionResponse());
    workspaceGitHubPullRequestFiles.mockRejectedValueOnce(REPO_CHANGED_ERROR);
    mount({
      repo: undefined,
      draftStore: createPrPanelDraftStore(),
      discussionSupported: true,
      fetchDiscussion: vi
        .fn()
        .mockResolvedValue(makeSampleDiscussionResponse()),
      createComment,
    });
    await flush();
    setDraft('Already posted');
    await clickId('pr-discussion-composer-submit');
    expect(createComment).toHaveBeenCalledWith(
      'Already posted',
      'github.com/org/repo',
    );
    await clickId('pr-panel-tab-changes');
    expect(byId('pr-panel-files-error')).not.toBeNull();
    await act(async () =>
      pending.resolve(commentResult('IC_SENT', 'Already posted')),
    );
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-decision-retry');
    expect(byId('pr-discussion-composer-error')).toBeNull();
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
    expect(
      byId<HTMLButtonElement>('pr-discussion-composer-submit')?.disabled,
    ).toBe(true);
  });
  it('invalidates stale state when an older-comments page mismatches or reports a repository change', async () => {
    workspaceGitHubPullRequestFiles
      .mockResolvedValueOnce(filesPayload('only-A.ts', 'PR_A', 'VIEWED'))
      .mockResolvedValueOnce(filesPayload('only-B.ts', 'PR_B', 'UNVIEWED'));
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockResolvedValueOnce(decisionB());
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockResolvedValueOnce(
        makeSampleDiscussionResponse({
          url: TARGET_B,
          comments: [
            {
              id: 'IC_B_OLD',
              kind: 'issue_comment',
              author: 'alice',
              createdAt: new Date(0).toISOString(),
              body: 'Older B comment.',
            },
          ],
          commentsHasMore: false,
        }),
      )
      .mockResolvedValueOnce(discussionB())
      .mockRejectedValueOnce(REPO_CHANGED_ERROR);
    mount({
      discussionSupported: true,
      fetchDiscussion,
      createComment: vi.fn(),
      repo: undefined,
    });
    await flush();
    await clickId('pr-panel-tab-changes');
    expect(byId('pr-panel-files-list')?.textContent).toContain('only-A.ts');
    expect(byId('pr-panel-files-viewed-count')?.textContent).toContain(
      '1/1 viewed',
    );
    await clickId('pr-panel-tab-summary');
    setDraft('draft on A');
    await clickId('pr-discussion-load-older');
    expect(byId('pr-panel-decision-error')?.textContent).toContain(
      'repository changed',
    );
    expect(byId('pr-discussion-composer-submit')).toBeNull();
    expect(container.textContent).not.toContain('Older B comment.');
    expect(container.textContent).not.toContain('Full S2');
    await clickId('pr-panel-decision-retry');
    await flush();
    expect(container.textContent).toContain('Other PR title');
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')!.value,
    ).toBe('');
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-files-list')?.textContent).toContain('only-B.ts');
    expect(container.textContent).not.toContain('only-A.ts');
    expect(byId('pr-panel-files-viewed-count')).toBeNull();
    await clickId('pr-panel-tab-summary');
    await clickId('pr-discussion-load-older');
    expect(byId('pr-panel-decision-error')?.textContent).toContain(
      'repository changed',
    );
    expect(byId('pr-discussion-composer-submit')).toBeNull();
  });
});
