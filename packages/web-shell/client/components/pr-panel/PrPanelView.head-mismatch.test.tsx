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
import type { PrFileDiffFetcher } from './pr-file-diff-types';
import {
  SAMPLE_HEAD_SHA,
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
  makeSampleFileDiffResponse,
  makeSampleFilesPayload,
  setControlValue,
} from '../../test/pr-panel-fixtures';

const HEAD_B = 'b'.repeat(40);

const workspaceGitHubPullRequestFiles = vi.fn();
const workspaceJsonRequest = vi.fn();
const mockClient = {
  workspaceByCwd: () => ({ workspaceGitHubPullRequestFiles }),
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

const mergeInfo = (
  headSha: string,
  autoMergeRequest: {
    enabledAt: string;
    mergeMethod: string;
    enabledBy: string;
  } | null = null,
  allowedMergeMethods: string[] = ['squash'],
) => ({
  state: 'open',
  isDraft: false,
  title: 'feat(web-shell): right-panel PR view',
  headSha,
  headRefName: 'feat/pr-panel',
  baseRefName: 'main',
  mergeable: 'mergeable',
  mergeStateStatus: 'clean',
  allowedMergeMethods,
  autoMergeAllowed: true,
  autoMergeRequest,
  viewerLogin: 'wenshao',
});

/** Decision head is controlled by the test; files always answer B. */
function stubRoutes(options: {
  decisionHead: () => string;
  reviewPost?: () => Promise<unknown>;
  mergePost?: () => Promise<unknown>;
  autoMergeEnabled?: boolean;
  allowedMergeMethods?: string[];
  mergeInfoResponse?: () => Promise<unknown>;
  mergeInfoHead?: () => string;
  decisionResponse?: () => Promise<unknown>;
}) {
  workspaceJsonRequest.mockImplementation(
    (_selector: string, path: string, _route: string, init?: unknown) => {
      const method = (init as { method?: string } | undefined)?.method;
      if (path.includes('/merge-info')) {
        if (options.mergeInfoResponse) return options.mergeInfoResponse();
        return Promise.resolve(
          mergeInfo(
            options.mergeInfoHead?.() ?? options.decisionHead(),
            options.autoMergeEnabled
              ? {
                  enabledAt: '2026-12-20T05:00:00Z',
                  mergeMethod: 'squash',
                  enabledBy: 'wenshao',
                }
              : null,
            options.allowedMergeMethods ?? ['squash'],
          ),
        );
      }
      if (path.includes('/review') && method === 'POST') {
        return options.reviewPost
          ? options.reviewPost()
          : Promise.resolve({
              v: 1,
              workspaceCwd: '/repo',
              prNumber: 108,
              reviewId: 'PRR_1',
              event: 'COMMENT',
            });
      }
      if (path.includes('/merge') && method === 'POST') {
        if (options.mergePost) return options.mergePost();
        return Promise.resolve({
          merged: true,
          method: 'squash',
          sha: HEAD_B,
          message: 'Merged.',
        });
      }
      if (options.decisionResponse) return options.decisionResponse();
      return Promise.resolve(
        makeSampleDecisionResponse({}, { headSha: options.decisionHead() }),
      );
    },
  );
}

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

const byId = <T extends HTMLElement = HTMLElement>(id: string) =>
  container.querySelector<T>(`[data-testid="${id}"]`);
const portalById = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.body.querySelector<T>(`[data-testid="${id}"]`);
const portalByAttr = <T extends HTMLElement = HTMLElement>(attr: string) =>
  document.body.querySelector<T>(`[${attr}]`);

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

/**
 * Decision stays at A while both the held files read and its automatic retry
 * answer B, which is the mismatch the panel must not resolve by closing dialogs.
 */
function holdFilesAnsweringB() {
  let resolveFiles!: (value: ReturnType<typeof makeSampleFilesPayload>) => void;
  const heldFiles = new Promise<ReturnType<typeof makeSampleFilesPayload>>(
    (resolve) => {
      resolveFiles = resolve;
    },
  );
  workspaceGitHubPullRequestFiles.mockReturnValue(heldFiles);
  return async () => {
    await act(async () => {
      resolveFiles(makeSampleFilesPayload({ headSha: HEAD_B }));
      await Promise.resolve();
    });
    await flush();
  };
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  document.body.innerHTML = '';
  workspaceGitHubPullRequestFiles.mockReset();
  workspaceJsonRequest.mockReset();
  vi.restoreAllMocks();
});

describe('PrPanelView head mismatch keeps drafts', () => {
  it('keeps an open review draft, blocks submission, and targets the confirmed head', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    stubRoutes({ decisionHead: () => decisionHead });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-review-btn');
    await act(async () => portalById('pr-review-event-comment')!.click());
    act(() =>
      setControlValue(
        portalById<HTMLTextAreaElement>('pr-review-body-input')!,
        'Draft review body that must survive.',
      ),
    );

    await releaseFilesB();

    expect(document.body.textContent).toContain('Review PR #108');
    expect(portalById<HTMLTextAreaElement>('pr-review-body-input')?.value).toBe(
      'Draft review body that must survive.',
    );
    expect(portalById('pr-review-head-mismatch')).not.toBeNull();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    // Reloading brings the decision to B; the draft still targets A, so the
    // user must explicitly confirm the new head before submitting.
    decisionHead = HEAD_B;
    await act(async () => portalById('pr-review-head-reload')!.click());
    await flush();
    expect(portalById<HTMLTextAreaElement>('pr-review-body-input')?.value).toBe(
      'Draft review body that must survive.',
    );
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    await act(async () => portalById('pr-review-head-confirm')!.click());
    await flush();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      false,
    );

    await act(async () => portalById('pr-review-submit')!.click());
    await flush();
    const reviewCall = workspaceJsonRequest.mock.calls.find(
      ([, path, , init]) =>
        String(path).includes('/review') &&
        (init as { method?: string } | undefined)?.method === 'POST',
    );
    expect(reviewCall?.[3]).toMatchObject({
      method: 'POST',
      body: {
        event: 'COMMENT',
        expectedHeadSha: HEAD_B,
        body: 'Draft review body that must survive.',
      },
    });
  });

  it('surfaces a failed in-flight review when a mismatch lands mid-submission', async () => {
    let rejectReview!: (error: unknown) => void;
    const reviewPost = new Promise<unknown>((_resolve, reject) => {
      rejectReview = reject;
    });
    stubRoutes({
      decisionHead: () => SAMPLE_HEAD_SHA,
      reviewPost: () => reviewPost,
    });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-review-btn');
    await act(async () => portalById('pr-review-event-comment')!.click());
    act(() =>
      setControlValue(
        portalById<HTMLTextAreaElement>('pr-review-body-input')!,
        'Body held across a failing submission.',
      ),
    );
    await act(async () => portalById('pr-review-submit')!.click());

    await releaseFilesB();

    // The dialog was not force-closed, so the submitting guard still holds and
    // the pending request can still report its own failure.
    expect(document.body.textContent).toContain('Review PR #108');
    expect(portalById('pr-review-head-mismatch')).not.toBeNull();

    await act(async () => {
      rejectReview({
        status: 409,
        body: { error: 'pr_head_mismatch: head branch was modified' },
      });
      await Promise.resolve();
    });
    await flush();

    expect(portalById('pr-review-error')?.textContent).toContain(
      'head branch was modified',
    );
    expect(portalById<HTMLTextAreaElement>('pr-review-body-input')?.value).toBe(
      'Body held across a failing submission.',
    );
  });

  it('still lets the user disable auto-merge while a mismatch blocks merging', async () => {
    stubRoutes({
      decisionHead: () => SAMPLE_HEAD_SHA,
      autoMergeEnabled: true,
    });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-merge-btn');
    await releaseFilesB();

    expect(
      portalByAttr('data-web-shell-merge-pr-head-mismatch'),
    ).not.toBeNull();
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(true);
    // Turning auto-merge off sends no head and only reduces risk.
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-disable-auto')
        ?.disabled,
    ).toBe(false);
  });

  it('requires confirming A again when the branch resets after a draft was edited for B', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    stubRoutes({ decisionHead: () => decisionHead });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-merge-btn');
    await releaseFilesB();

    // Reload to B and confirm B, then edit the message for B.
    decisionHead = HEAD_B;
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-reload')!.click(),
    );
    await flush();
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-confirm')!.click(),
    );
    await flush();
    act(() =>
      setControlValue(
        portalByAttr<HTMLTextAreaElement>(
          'data-web-shell-merge-commit-message',
        )!,
        'Message written for B',
      ),
    );

    // The branch resets to A: files disagree again, then everything reports A.
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      Promise.resolve(makeSampleFilesPayload({ headSha: SAMPLE_HEAD_SHA })),
    );
    decisionHead = SAMPLE_HEAD_SHA;
    await clickId('pr-panel-refresh');
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-reload')!.click(),
    );
    await flush();

    expect(portalByAttr('data-web-shell-merge-pr-head-changed')).not.toBeNull();
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(true);
    expect(
      workspaceJsonRequest.mock.calls.filter(
        ([, path, , init]) =>
          String(path).includes('/merge?') &&
          (init as { method?: string } | undefined)?.method === 'POST',
      ),
    ).toHaveLength(0);

    // Only an explicit Confirm A may retarget the B-edited draft.
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-confirm')!.click(),
    );
    await flush();
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(false);
    expect(
      portalByAttr<HTMLTextAreaElement>('data-web-shell-merge-commit-message')
        ?.value,
    ).toBe('Message written for B');
  });

  it('blocks merge while a successful merge-info read disagrees with the panel head', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    let mergeInfoHead = SAMPLE_HEAD_SHA;
    stubRoutes({
      decisionHead: () => decisionHead,
      mergeInfoHead: () => mergeInfoHead,
    });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-merge-btn');
    await releaseFilesB();

    // Panel reaches B, but merge-info keeps answering A with HTTP 200.
    decisionHead = HEAD_B;
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-reload')!.click(),
    );
    await flush();

    expect(
      portalByAttr('data-web-shell-merge-pr-head-mismatch'),
    ).not.toBeNull();
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(true);

    // Once merge-info agrees with the panel, the draft can be confirmed on B.
    mergeInfoHead = HEAD_B;
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-reload')!.click(),
    );
    await flush();
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-confirm')!.click(),
    );
    await flush();
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(false);
  });

  it('recovers on Summary when a reload keeps the same decision head and files match again', async () => {
    stubRoutes({ decisionHead: () => SAMPLE_HEAD_SHA });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-review-btn');
    await act(async () => portalById('pr-review-event-comment')!.click());
    act(() =>
      setControlValue(
        portalById<HTMLTextAreaElement>('pr-review-body-input')!,
        'Draft kept while the branch went back to A.',
      ),
    );
    await releaseFilesB();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    // Branch is back at A: the decision SHA never changes, so resolving the
    // mismatch must revalidate files even on Summary.
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      Promise.resolve(makeSampleFilesPayload({ headSha: SAMPLE_HEAD_SHA })),
    );
    await act(async () => portalById('pr-review-head-reload')!.click());
    await flush();

    expect(portalById('pr-review-head-mismatch')).toBeNull();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      false,
    );
    expect(portalById<HTMLTextAreaElement>('pr-review-body-input')?.value).toBe(
      'Draft kept while the branch went back to A.',
    );

    await act(async () => portalById('pr-review-submit')!.click());
    await flush();
    const reviewCall = workspaceJsonRequest.mock.calls.find(
      ([, path, , init]) =>
        String(path).includes('/review') &&
        (init as { method?: string } | undefined)?.method === 'POST',
    );
    expect(reviewCall?.[3]).toMatchObject({
      method: 'POST',
      body: {
        event: 'COMMENT',
        expectedHeadSha: SAMPLE_HEAD_SHA,
        body: 'Draft kept while the branch went back to A.',
      },
    });
  });

  it('preserves an explicitly selected merge method across reload and confirmation', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    stubRoutes({
      decisionHead: () => decisionHead,
      allowedMergeMethods: ['squash', 'merge'],
    });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-merge-btn');
    await act(async () =>
      portalByAttr('data-web-shell-merge-method="merge"')!.click(),
    );
    act(() =>
      setControlValue(
        portalByAttr<HTMLInputElement>('data-web-shell-merge-commit-title')!,
        'Explicit merge commit title',
      ),
    );
    await releaseFilesB();

    decisionHead = HEAD_B;
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-reload')!.click(),
    );
    await flush();
    expect(
      portalByAttr('data-web-shell-merge-method="merge"')?.getAttribute(
        'aria-checked',
      ),
    ).toBe('true');

    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-confirm')!.click(),
    );
    await flush();
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-submit')!.click(),
    );
    await flush();
    const mergeCall = workspaceJsonRequest.mock.calls.find(
      ([, path, , init]) =>
        String(path).includes('/merge?') &&
        (init as { method?: string } | undefined)?.method === 'POST',
    );
    expect(mergeCall?.[3]).toMatchObject({
      method: 'POST',
      body: {
        method: 'merge',
        expectedHeadSha: HEAD_B,
        commitTitle: 'Explicit merge commit title',
      },
    });
  });

  it('keeps submission blocked while a head reload is pending or has failed', async () => {
    const reload: { response?: () => Promise<unknown> } = {};
    stubRoutes({
      decisionHead: () => SAMPLE_HEAD_SHA,
      decisionResponse: () =>
        reload.response
          ? reload.response()
          : Promise.resolve(
              makeSampleDecisionResponse({}, { headSha: SAMPLE_HEAD_SHA }),
            ),
    });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-review-btn');
    await act(async () => portalById('pr-review-event-comment')!.click());
    act(() =>
      setControlValue(
        portalById<HTMLTextAreaElement>('pr-review-body-input')!,
        'Body that must not reach the old head.',
      ),
    );
    await releaseFilesB();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    // Hold the reload: the panel must not treat "loading" as resolved.
    let resolveDecision!: (value: unknown) => void;
    reload.response = () =>
      new Promise<unknown>((resolve) => {
        resolveDecision = resolve;
      });
    const filesFailure = { fail: false };
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      filesFailure.fail
        ? Promise.reject({ body: { error: 'rate limit exceeded' } })
        : Promise.resolve(makeSampleFilesPayload({ headSha: HEAD_B })),
    );
    await act(async () => portalById('pr-review-head-reload')!.click());
    await flush();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    // A failed reload must keep the block as well.
    filesFailure.fail = true;
    await act(async () => {
      resolveDecision(
        makeSampleDecisionResponse({}, { headSha: SAMPLE_HEAD_SHA }),
      );
      await Promise.resolve();
    });
    await flush();
    await act(async () => portalById('pr-review-head-reload')!.click());
    await flush();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );
    expect(portalById<HTMLTextAreaElement>('pr-review-body-input')?.value).toBe(
      'Body that must not reach the old head.',
    );
  });

  it('blocks merge actions on a failed merge-info reload and keeps the submit error visible', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    const reload: { response?: () => Promise<unknown> } = {};
    stubRoutes({
      decisionHead: () => decisionHead,
      mergePost: () =>
        Promise.reject({
          status: 409,
          body: { error: 'pr_head_mismatch: head branch was modified' },
        }),
      mergeInfoResponse: () =>
        reload.response
          ? reload.response()
          : Promise.resolve(mergeInfo(decisionHead)),
    });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-merge-btn');
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-submit')!.click(),
    );
    await flush();
    expect(
      portalByAttr('data-web-shell-merge-pr-submit-error')?.textContent,
    ).toContain('head branch was modified');

    await releaseFilesB();
    decisionHead = HEAD_B;
    reload.response = () =>
      Promise.reject({
        status: 500,
        body: { error: 'merge info unavailable' },
      });
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-reload')!.click(),
    );
    await flush();

    expect(portalByAttr('data-web-shell-merge-pr-load-error')).not.toBeNull();
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(true);
    expect(
      portalByAttr('data-web-shell-merge-pr-submit-error')?.textContent,
    ).toContain('head branch was modified');
  });

  it('keeps a custom merge title and message across a mismatch and confirmed reload', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    stubRoutes({ decisionHead: () => decisionHead });
    const releaseFilesB = holdFilesAnsweringB();

    mount();
    await flush();
    await clickId('pr-panel-tab-changes');
    await clickId('pr-panel-tab-summary');
    await clickId('pr-panel-merge-btn');
    act(() =>
      setControlValue(
        portalByAttr<HTMLInputElement>('data-web-shell-merge-commit-title')!,
        'Custom squash title',
      ),
    );
    act(() =>
      setControlValue(
        portalByAttr<HTMLTextAreaElement>(
          'data-web-shell-merge-commit-message',
        )!,
        'Custom squash message body',
      ),
    );

    await releaseFilesB();

    expect(
      portalByAttr<HTMLInputElement>('data-web-shell-merge-commit-title')
        ?.value,
    ).toBe('Custom squash title');
    expect(
      portalByAttr<HTMLTextAreaElement>('data-web-shell-merge-commit-message')
        ?.value,
    ).toBe('Custom squash message body');
    expect(
      portalByAttr('data-web-shell-merge-pr-head-mismatch'),
    ).not.toBeNull();
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(true);

    decisionHead = HEAD_B;
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-reload')!.click(),
    );
    await flush();
    expect(
      portalByAttr<HTMLInputElement>('data-web-shell-merge-commit-title')
        ?.value,
    ).toBe('Custom squash title');
    expect(
      portalByAttr<HTMLButtonElement>('data-web-shell-merge-pr-submit')
        ?.disabled,
    ).toBe(true);

    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-head-confirm')!.click(),
    );
    await flush();
    await act(async () =>
      portalByAttr('data-web-shell-merge-pr-submit')!.click(),
    );
    await flush();
    const mergeCall = workspaceJsonRequest.mock.calls.find(
      ([, path, , init]) =>
        String(path).includes('/merge?') &&
        (init as { method?: string } | undefined)?.method === 'POST',
    );
    expect(mergeCall?.[3]).toMatchObject({
      method: 'POST',
      body: {
        method: 'squash',
        expectedHeadSha: HEAD_B,
        commitTitle: 'Custom squash title',
        commitMessage: 'Custom squash message body',
      },
    });
  });

  it('blocks review and merge after a 409 pr_head_mismatch file diff across collapse and tab switch until refreshed', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    let filesHead = SAMPLE_HEAD_SHA;
    stubRoutes({ decisionHead: () => decisionHead });
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      Promise.resolve(makeSampleFilesPayload({ headSha: filesHead })),
    );
    const fetchFileDiff = vi.fn<PrFileDiffFetcher>().mockRejectedValueOnce(
      Object.assign(new Error('head moved'), {
        status: 409,
        body: { code: 'pr_head_mismatch', error: 'PR head changed' },
      }),
    );

    mount({ fileDiffSupported: true, fetchFileDiff });
    await flush();
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();

    await clickId('pr-panel-tab-changes');
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-file-toggle"]',
    )!;
    await act(async () => toggle.click());
    await flush();

    expect(byId('pr-panel-file-diff-refresh')).not.toBeNull();
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();

    // Collapsing the file hides the inline diff prompt, but must preserve the block.
    await act(async () => toggle.click());
    await flush();
    expect(byId('pr-panel-file-diff-error')).toBeNull();
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();

    // Switching back to Summary and returning to Changes without refreshing must preserve the block.
    await clickId('pr-panel-tab-summary');
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();
    await clickId('pr-panel-tab-changes');
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();

    // Refreshing once decision and files move to B re-enables head-dependent actions.
    decisionHead = HEAD_B;
    filesHead = HEAD_B;
    await clickId('pr-panel-refresh');
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();

    await clickId('pr-panel-review-btn');
    await act(async () => portalById('pr-review-event-approve')!.click());
    await act(async () => portalById('pr-review-submit')!.click());
    await flush();
    const reviewCall = workspaceJsonRequest.mock.calls.find(
      ([, path, , init]) =>
        String(path).includes('/review') &&
        (init as { method?: string } | undefined)?.method === 'POST',
    );
    expect(reviewCall?.[3]).toMatchObject({
      method: 'POST',
      body: {
        event: 'APPROVE',
        expectedHeadSha: HEAD_B,
      },
    });
  });

  it('blocks review and merge when a file diff response returns a different headSha and recovers when revalidated', async () => {
    stubRoutes({ decisionHead: () => SAMPLE_HEAD_SHA });
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      Promise.resolve(makeSampleFilesPayload({ headSha: SAMPLE_HEAD_SHA })),
    );
    const fetchFileDiff = vi
      .fn<PrFileDiffFetcher>()
      .mockResolvedValueOnce(
        makeSampleFileDiffResponse({}, { headSha: HEAD_B }),
      );

    mount({ fileDiffSupported: true, fetchFileDiff });
    await flush();
    await clickId('pr-panel-tab-changes');

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-file-toggle"]',
    )!;
    await act(async () => toggle.click());
    await flush();

    expect(byId('pr-panel-file-diff-refresh')).not.toBeNull();
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();

    await act(async () => toggle.click());
    await flush();
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();

    // Revalidating when both decision and files confirm A restores actions.
    await clickId('pr-panel-refresh');
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();
  });

  it('blocks an open review dialog on per-file diff mismatch and holds the block while decision refresh is pending or failed', async () => {
    let decisionHead = SAMPLE_HEAD_SHA;
    let filesHead = SAMPLE_HEAD_SHA;
    const reload: { response?: () => Promise<unknown> } = {};
    stubRoutes({
      decisionHead: () => decisionHead,
      decisionResponse: () =>
        reload.response
          ? reload.response()
          : Promise.resolve(
              makeSampleDecisionResponse({}, { headSha: decisionHead }),
            ),
    });
    workspaceGitHubPullRequestFiles.mockImplementation(() =>
      Promise.resolve(makeSampleFilesPayload({ headSha: filesHead })),
    );
    let rejectDiff!: (err: unknown) => void;
    const fetchFileDiff = vi.fn<PrFileDiffFetcher>(
      () =>
        new Promise((_resolve, reject) => {
          rejectDiff = reject;
        }),
    );

    mount({ fileDiffSupported: true, fetchFileDiff });
    await flush();
    await clickId('pr-panel-tab-changes');
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-file-toggle"]',
    )!;
    await act(async () => toggle.click());
    await flush();

    await clickId('pr-panel-review-btn');
    await act(async () => portalById('pr-review-event-comment')!.click());
    act(() =>
      setControlValue(
        portalById<HTMLTextAreaElement>('pr-review-body-input')!,
        'Draft blocked by diff mismatch.',
      ),
    );

    await act(async () => {
      rejectDiff(
        Object.assign(new Error('head moved'), {
          status: 409,
          body: { code: 'pr_head_mismatch', error: 'PR head changed' },
        }),
      );
      await Promise.resolve();
    });
    await flush();

    expect(portalById('pr-review-head-mismatch')).not.toBeNull();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    // Even if files immediately answer A, a pending decision refresh must hold the block.
    let rejectDecision!: (err: unknown) => void;
    reload.response = () =>
      new Promise((_resolve, reject) => {
        rejectDecision = reject;
      });
    await act(async () => portalById('pr-review-head-reload')!.click());
    await flush();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    // A failed decision refresh must also keep the block.
    await act(async () => {
      rejectDecision(new Error('network error'));
      await Promise.resolve();
    });
    await flush();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );

    // Once decision and files move to B, explicit head confirmation unlocks submission on B.
    reload.response = undefined;
    decisionHead = HEAD_B;
    filesHead = HEAD_B;
    await act(async () => portalById('pr-review-head-reload')!.click());
    await flush();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      true,
    );
    await act(async () => portalById('pr-review-head-confirm')!.click());
    await flush();
    expect(portalById<HTMLButtonElement>('pr-review-submit')?.disabled).toBe(
      false,
    );
    expect(portalById<HTMLTextAreaElement>('pr-review-body-input')?.value).toBe(
      'Draft blocked by diff mismatch.',
    );
  });

  it('keeps actions blocked when a diff mismatch lands before the initial decision loads', async () => {
    let decisionCalls = 0;
    let resolveInitialDecision!: (value: unknown) => void;
    stubRoutes({
      decisionHead: () => SAMPLE_HEAD_SHA,
      decisionResponse: () => {
        decisionCalls += 1;
        if (decisionCalls === 1) {
          return new Promise((resolve) => {
            resolveInitialDecision = resolve;
          });
        }
        return Promise.resolve(
          makeSampleDecisionResponse({}, { headSha: SAMPLE_HEAD_SHA }),
        );
      },
    });
    let filesCalls = 0;
    let resolveRefreshFiles!: (
      value: ReturnType<typeof makeSampleFilesPayload>,
    ) => void;
    workspaceGitHubPullRequestFiles.mockImplementation(() => {
      filesCalls += 1;
      if (filesCalls === 1) {
        return Promise.resolve(
          makeSampleFilesPayload({ headSha: SAMPLE_HEAD_SHA }),
        );
      }
      return new Promise((resolve) => {
        resolveRefreshFiles = resolve;
      });
    });
    const fetchFileDiff = vi.fn<PrFileDiffFetcher>().mockRejectedValueOnce(
      Object.assign(new Error('head moved'), {
        status: 409,
        body: { code: 'pr_head_mismatch', error: 'PR head changed' },
      }),
    );

    mount({
      initialSection: 'changes',
      fileDiffSupported: true,
      fetchFileDiff,
    });
    await flush();

    // Expand file and hit 409 pr_head_mismatch while initial decision is still pending.
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="pr-panel-file-toggle"]',
    )!;
    await act(async () => toggle.click());
    await flush();
    expect(byId('pr-panel-file-diff-refresh')).not.toBeNull();

    // Refresh before initial decision finishes: decision resolves with stale A while
    // files reload is still pending; actions must stay hidden until files confirm A.
    await clickId('pr-panel-file-diff-refresh');
    expect(byId('pr-panel-review-btn')).toBeNull();
    expect(byId('pr-panel-merge-btn')).toBeNull();

    await act(async () => {
      resolveRefreshFiles(makeSampleFilesPayload({ headSha: SAMPLE_HEAD_SHA }));
      resolveInitialDecision(
        makeSampleDecisionResponse({}, { headSha: SAMPLE_HEAD_SHA }),
      );
      await Promise.resolve();
    });
    await flush();
    expect(byId('pr-panel-review-btn')).not.toBeNull();
    expect(byId('pr-panel-merge-btn')).not.toBeNull();
  });
});
