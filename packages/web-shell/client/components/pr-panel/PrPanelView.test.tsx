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
import type {
  PrCreateCommentResult,
  PrDiscussionResponse,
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
const discussionB = () =>
  makeSampleDiscussionResponse({ url: TARGET_B, body: 'Other PR body.' });
const decisionB = () =>
  makeSampleDecisionResponse({}, { url: TARGET_B, title: 'Other PR title' });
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
    const createComment = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      prNumber: 108,
      comment: {
        id: 'IC_POSTED',
        author: 'maintainer-a',
        createdAt: new Date(SAMPLE_NOW_SECONDS * 1000).toISOString(),
        body: 'Ship it!',
        url: `${SAMPLE_PR_URL}#issuecomment-999`,
      },
    } satisfies PrCreateCommentResult);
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
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'Ship it!',
      ),
    );
    await clickId('pr-discussion-composer-submit');
    expect(createComment).toHaveBeenCalledWith('Ship it!');
    expect(byId('pr-discussion-comment-IC_POSTED')?.textContent).toContain(
      'Ship it!',
    );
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
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'Ship it!',
      ),
    );
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    await act(async () => {
      byId('pr-panel-refresh')!.click();
      resolveComment({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        comment: {
          id: 'IC_POSTED',
          author: 'maintainer-a',
          createdAt: new Date(SAMPLE_NOW_SECONDS * 1000).toISOString(),
          body: 'Ship it!',
          url: `${SAMPLE_PR_URL}#issuecomment-999`,
        },
      });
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
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'Half-written review note',
      ),
    );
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
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();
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
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();
    await clickId('pr-panel-tab-changes');
    expect(workspaceGitHubPullRequestFiles).toHaveBeenCalledTimes(2);
    expect(byId('pr-panel-files-list')).toBeNull();
    expect(byId('pr-panel-files-error')).not.toBeNull();
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    await clickId('pr-panel-files-retry');
    expect(byId('pr-panel-files-list')?.textContent).toContain('mismatched.ts');
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();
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
    const createComment = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      prNumber: 108,
      comment: {
        id: 'IC_POSTED_LATE',
        author: 'maintainer-a',
        createdAt: new Date(SAMPLE_NOW_SECONDS * 1000).toISOString(),
        body: 'Late comment.',
        url: `${SAMPLE_PR_URL}#issuecomment-777`,
      },
    });
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    expect(fetchDiscussion).toHaveBeenCalledTimes(1);
    await clickId('pr-panel-refresh');
    expect(fetchDiscussion).toHaveBeenCalledTimes(2);
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'Late comment.',
      ),
    );
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    await flush();
    expect(createComment).toHaveBeenCalledWith('Late comment.');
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
    const createComment = vi.fn().mockResolvedValue({
      v: 1,
      workspaceCwd: '/repo',
      prNumber: 108,
      comment: {
        id: 'IC_DELETED_ON_GH',
        author: 'maintainer-a',
        createdAt: new Date(SAMPLE_NOW_SECONDS * 1000).toISOString(),
        body: 'Temporary comment deleted on GitHub.',
        url: `${SAMPLE_PR_URL}#issuecomment-888`,
      },
    });
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'Temporary comment deleted on GitHub.',
      ),
    );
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
  it('respects permissions, shows Mark ready on draft PRs, confirms Close PR, and handles triage/legacy/repo selectors', async () => {
    const remount = (props?: Partial<PrPanelViewProps>) => {
      act(() => root.unmount());
      container.remove();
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
    workspaceGitHubPullRequestFiles.mockResolvedValue(makeSampleFilesPayload());
    remount({ initialTitle: 'Legacy Daemon PR' });
    await flush();
    expect(byId('pr-panel-decision-unsupported')).not.toBeNull();
    await clickId('pr-panel-tab-changes');
    expect(
      container.querySelectorAll('[data-testid="pr-panel-file-row"]'),
    ).toHaveLength(3);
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
    let rejectComment!: (error: unknown) => void;
    const createComment = vi.fn(
      () =>
        new Promise((_, reject) => {
          rejectComment = reject;
        }),
    );
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockRejectedValueOnce(REPO_CHANGED_ERROR)
      .mockResolvedValueOnce(decisionB());
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    expect(byId('pr-panel-labels')?.querySelector('button')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();
    expect(byId('pr-discussion-composer-submit')).not.toBeNull();
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'Draft on A.',
      ),
    );
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    await flush();
    expect(createComment).toHaveBeenCalledWith('Draft on A.');
    await clickId('pr-panel-refresh');
    expect(byId('pr-panel-labels')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    expect(byId('pr-panel-overflow-trigger')).toBeNull();
    expect(byId('pr-discussion-composer-submit')).toBeNull();
    expect(container.textContent).not.toContain('Other PR body.');
    expect(createComment).toHaveBeenCalledTimes(1);
    expect(byId('pr-panel-decision-error')?.textContent).toContain(
      'repository changed',
    );
    expect(workspaceJsonRequest).toHaveBeenCalledTimes(2);
    await clickId('pr-panel-decision-retry');
    expect(byId('pr-panel-merge-btn')).not.toBeNull();
    expect(byId('pr-discussion-composer-submit')).not.toBeNull();
    expect(container.textContent).toContain('Other PR body.');
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
    await act(async () => {
      rejectComment({
        status: 502,
        body: { error: 'A submit failed' },
      });
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-discussion-composer-error')).toBeNull();
    expect(fetchDiscussion).toHaveBeenCalledTimes(3);
    let rejectRefresh!: (error: unknown) => void;
    workspaceJsonRequest.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectRefresh = reject;
      }),
    );
    await act(async () => byId('pr-panel-refresh')!.click());
    await flush();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    expect(byId('pr-panel-labels')?.querySelector('button')).toBeNull();
    expect(byId('pr-discussion-composer-submit')).toBeNull();
    await act(async () => {
      rejectRefresh({
        status: 502,
        body: { error: 'temporary decision failure' },
      });
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-panel-labels')).not.toBeNull();
    expect(byId('pr-panel-labels')?.querySelector('button')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    expect(byId('pr-discussion-composer-submit')).toBeNull();
  });
  it('resets the discussion draft and ignores stale decision/comments when a successful refresh changes target', async () => {
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(makeSampleDiscussionResponse())
      .mockResolvedValueOnce(discussionB());
    let resolveStaleDecision!: (value: unknown) => void;
    let resolveComment!: (value: unknown) => void;
    const createComment = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveComment = resolve;
        }),
    );
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveStaleDecision = resolve;
        }),
      )
      .mockResolvedValueOnce(decisionB());
    mount({ discussionSupported: true, fetchDiscussion, createComment });
    await flush();
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'Draft on A.',
      ),
    );
    await act(async () => byId('pr-discussion-composer-submit')!.click());
    await flush();
    expect(createComment).toHaveBeenCalledWith('Draft on A.');
    await clickId('pr-panel-refresh');
    await flush();
    expect(container.textContent).toContain('Other PR body.');
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.value,
    ).toBe('');
    expect(
      byId<HTMLTextAreaElement>('pr-discussion-composer-input')?.disabled,
    ).toBe(false);
    await act(async () => {
      resolveStaleDecision(makeSampleDecisionResponse());
      await Promise.resolve();
    });
    await flush();
    expect(container.textContent).toContain('Other PR title');
    await act(async () => {
      resolveComment({
        v: 1,
        workspaceCwd: '/repo',
        prNumber: 108,
        comment: {
          id: 'IC_LATE_A',
          author: 'dev',
          createdAt: new Date(SAMPLE_NOW_SECONDS * 1000).toISOString(),
          body: 'Late A comment',
          url: `${SAMPLE_PR_URL}#issuecomment-999`,
        },
      });
      await Promise.resolve();
    });
    await flush();
    expect(container.textContent).not.toContain('Late A comment');
  });
  it('invalidates a mismatched decision and reloads it when discussion retry switches target', async () => {
    const fetchDiscussion = vi
      .fn()
      .mockRejectedValueOnce({
        status: 502,
        body: { error: 'discussion failed' },
      })
      .mockResolvedValue(discussionB());
    let resolveDecision!: (value: unknown) => void;
    workspaceJsonRequest
      .mockResolvedValueOnce(makeSampleDecisionResponse())
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveDecision = resolve;
        }),
      );
    mount({ discussionSupported: true, fetchDiscussion });
    await flush();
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
    await act(async () => {
      resolveDecision(decisionB());
      await Promise.resolve();
    });
    await flush();
    expect(container.textContent).toContain('Other PR title');
    expect(byId('pr-panel-close-confirm-bar')).toBeNull();
  });
  it('clears a loaded decision when only the discussion reports a repository change', async () => {
    let rejectDiscussion!: (error: unknown) => void;
    const fetchDiscussion = vi
      .fn()
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          rejectDiscussion = reject;
        }),
      )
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
      rejectDiscussion(REPO_CHANGED_ERROR);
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
    const deferred = () => {
      let resolve!: (value: unknown) => void;
      const promise = new Promise<unknown>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const run = async (decisionFirst: boolean) => {
      const pendingDecision = deferred();
      const pendingDiscussion = deferred();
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
      act(() => root.unmount());
      container.remove();
    };
    await run(true);
    await run(false);
  });
  it('invalidates stale state when an older-comments page mismatches or reports a repository change', async () => {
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
    });
    await flush();
    act(() =>
      setControlValue(
        byId<HTMLTextAreaElement>('pr-discussion-composer-input')!,
        'draft on A',
      ),
    );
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
    await clickId('pr-discussion-load-older');
    expect(byId('pr-panel-decision-error')?.textContent).toContain(
      'repository changed',
    );
    expect(byId('pr-discussion-composer-submit')).toBeNull();
  });
});
