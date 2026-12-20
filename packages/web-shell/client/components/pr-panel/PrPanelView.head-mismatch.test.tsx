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
import { PrPanelView } from './PrPanelView';
import {
  SAMPLE_HEAD_SHA,
  SAMPLE_NOW_SECONDS,
  SAMPLE_PR_URL,
  makeSampleDecisionResponse,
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
) => ({
  state: 'open',
  isDraft: false,
  title: 'feat(web-shell): right-panel PR view',
  headSha,
  headRefName: 'feat/pr-panel',
  baseRefName: 'main',
  mergeable: 'mergeable',
  mergeStateStatus: 'clean',
  allowedMergeMethods: ['squash'],
  autoMergeAllowed: true,
  autoMergeRequest,
  viewerLogin: 'wenshao',
});

/** Decision head is controlled by the test; files always answer B. */
function stubRoutes(options: {
  decisionHead: () => string;
  reviewPost?: () => Promise<unknown>;
  autoMergeEnabled?: boolean;
}) {
  workspaceJsonRequest.mockImplementation(
    (_selector: string, path: string, _route: string, init?: unknown) => {
      const method = (init as { method?: string } | undefined)?.method;
      if (path.includes('/merge-info')) {
        return Promise.resolve(
          mergeInfo(
            options.decisionHead(),
            options.autoMergeEnabled
              ? {
                  enabledAt: '2026-12-20T05:00:00Z',
                  mergeMethod: 'squash',
                  enabledBy: 'wenshao',
                }
              : null,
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
        return Promise.resolve({
          merged: true,
          method: 'squash',
          sha: HEAD_B,
          message: 'Merged.',
        });
      }
      return Promise.resolve(
        makeSampleDecisionResponse({}, { headSha: options.decisionHead() }),
      );
    },
  );
}

function mount() {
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
});
