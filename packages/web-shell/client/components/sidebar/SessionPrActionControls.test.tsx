// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { WorkspaceRuntimeContext } from '../../utils/workspace-context';
import type { DaemonWorkspaceContextValue } from '../../daemon/workspace/types';
import { SessionPrHeaderStatus } from '../SessionPrHeaderStatus';
import { SessionDetailsTooltip } from './SessionDetailsTooltip';
import {
  SESSION_PR_ACTIONS_FEATURE,
  type SessionPrActionHandlers,
} from './session-pr-actions';
import { SESSION_PR_REFRESH_FEATURE } from './session-pr-refresh';

vi.mock('../../hooks/useExternalLinkOpener', () => ({
  useExternalLinkOpener: () => () => false,
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const nowIso = '2026-12-13T11:30:00Z';

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()!;
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

function makePr(
  overrides: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    activity: {
      observedAt: nowIso,
      headSha: 'a'.repeat(40),
      mergeable: 'mergeable',
      mergeStateStatus: 'behind',
      reviewDecision: 'changes_requested',
    },
    ...overrides,
  };
}

function makeSession(pr: DaemonSessionPrInfo): DaemonSessionSummary {
  return {
    sessionId: 'sess-pr-actions',
    workspaceCwd: '/repo/demo',
    displayName: 'Fix PR follow-ups',
    updatedAt: nowIso,
    clientCount: 1,
    prs: [pr],
  };
}

function mountTooltip(options: {
  pr: DaemonSessionPrInfo;
  prActions?: SessionPrActionHandlers;
  openOnClick?: boolean;
  readOnly?: boolean;
}) {
  const container = document.createElement('div');
  const portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  const root = createRoot(container);
  roots.push(root);
  const session = makeSession(options.pr);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <SessionDetailsTooltip
            session={session}
            label={session.displayName!}
            time="just now"
            completedUnread={false}
            openOnClick={options.openOnClick ?? true}
            readOnly={options.readOnly ?? false}
            prActions={options.prActions}
          >
            <button type="button" data-test-trigger="">
              Open PR details
            </button>
          </SessionDetailsTooltip>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>,
    );
  });
  return { container, portalRoot };
}

function makePrActions(
  overrides: Partial<SessionPrActionHandlers> = {},
): SessionPrActionHandlers {
  return {
    updateBranch: vi.fn(async () => ({
      updated: true,
      message: 'Updating pull request branch.',
      pr: makePr({
        activity: {
          observedAt: '2026-12-13T11:35:00Z',
          headSha: 'b'.repeat(40),
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          reviewDecision: 'approved',
        },
      }),
    })),
    listBlockingReviews: vi.fn(async () => ({
      state: 'open' as const,
      headSha: 'b'.repeat(40),
      viewerLogin: 'wenshao',
      reviews: [
        {
          id: '6311345501',
          author: 'bot-reviewer',
          submittedAt: '2026-12-13T10:00:00Z',
          commitSha: 'a'.repeat(40),
          bodyExcerpt: 'Please fix lint',
        },
      ],
    })),
    dismissReview: vi.fn(async (_pr, reviewId) => ({
      dismissed: true,
      reviewId,
      pr: makePr({
        activity: {
          observedAt: '2026-12-13T11:40:00Z',
          headSha: 'b'.repeat(40),
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          reviewDecision: 'approved',
        },
      }),
    })),
    ...overrides,
  };
}

describe('SessionPrActionControls & DismissPrReviewDialog', () => {
  it('updates branch directly when behind and not approved, refreshing the displayed PR', async () => {
    const pr = makePr();
    const prActions = makePrActions();
    const { container, portalRoot } = mountTooltip({ pr, prActions });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });

    const updateBtn = portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
    );
    expect(updateBtn).not.toBeNull();

    await act(async () => {
      updateBtn!.click();
    });

    expect(prActions.updateBranch).toHaveBeenCalledTimes(1);
    expect(
      portalRoot.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('Branch updated.');
    // Refreshed PR transitioned to clean: Update branch stays directly
    // accessible without behind emphasis, and no overflow menu trigger exists.
    const refreshedUpdateBtn = portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
    );
    expect(refreshedUpdateBtn).not.toBeNull();
    expect(refreshedUpdateBtn?.getAttribute('data-variant')).toBe('outline');
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
      ),
    ).toBeNull();
  });

  it('requires confirmation before updating branch when the PR is already approved', async () => {
    const pr = makePr({
      activity: {
        observedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
        reviewDecision: 'approved',
        approvedBy: ['alice'],
      },
    });
    const prActions = makePrActions();
    const { container, portalRoot } = mountTooltip({ pr, prActions });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });
    act(() => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
        )!
        .click();
    });

    expect(prActions.updateBranch).not.toHaveBeenCalled();
    expect(
      portalRoot.querySelector(
        '[data-web-shell-update-branch-confirm-dialog="42"]',
      ),
    ).not.toBeNull();

    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-update-branch-confirm-submit]',
        )!
        .click();
    });

    expect(prActions.updateBranch).toHaveBeenCalledTimes(1);
  });

  it('renders disabled inline update-branch with conflict hint on merge conflicts', () => {
    const pr = makePr({
      activity: {
        observedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting',
        mergeStateStatus: 'behind',
      },
    });
    const prActions = makePrActions();
    const { container, portalRoot } = mountTooltip({ pr, prActions });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });

    const updateBtn = portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
    );
    expect(updateBtn).not.toBeNull();
    expect(updateBtn!.disabled).toBe(true);
    const wrapper = portalRoot.querySelector<HTMLElement>(
      `[data-web-shell-session-pr-update-branch-wrapper="${pr.url}"]`,
    );
    expect(wrapper?.getAttribute('title')).toContain(
      'Resolve merge conflicts locally first',
    );
    const conflictHint = portalRoot.querySelector<HTMLElement>(
      `[data-web-shell-session-pr-update-branch-conflict-hint="${pr.url}"]`,
    );
    expect(conflictHint?.textContent).toContain(
      'Resolve merge conflicts locally first',
    );
    expect(updateBtn!.getAttribute('aria-describedby')).toBe(conflictHint?.id);
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
      ),
    ).toBeNull();
    act(() => {
      updateBtn!.click();
    });
    expect(prActions.updateBranch).not.toHaveBeenCalled();
  });

  it('auto-selects a single blocking review, fills preset reason, and dismisses it', async () => {
    const pr = makePr();
    const prActions = makePrActions();
    const { container, portalRoot } = mountTooltip({ pr, prActions });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });

    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-dismiss-review="${pr.url}"]`,
        )!
        .click();
    });

    expect(prActions.listBlockingReviews).toHaveBeenCalledTimes(1);
    expect(
      portalRoot.querySelector('[data-web-shell-blocking-review="6311345501"]')
        ?.textContent,
    ).toContain('@bot-reviewer');
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-actor]')
        ?.textContent,
    ).toContain('@wenshao');

    const submitBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-dismiss-review-submit]',
    )!;
    expect(submitBtn.disabled).toBe(true);

    act(() => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-dismiss-reason-preset="sidebar.sessionPrDismissReviewPresetAddressed"]',
        )!
        .click();
    });
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      submitBtn.click();
    });

    expect(prActions.dismissReview).toHaveBeenCalledWith(
      pr,
      '6311345501',
      'Addressed in latest commit',
    );
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-dialog="42"]'),
    ).toBeNull();
    expect(
      portalRoot.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('Dismissed 1 review.');
  });

  it('does not auto-select when multiple blocking reviews exist and retains only failed items on partial failure', async () => {
    const pr = makePr();
    const prActions = makePrActions({
      listBlockingReviews: vi.fn(async () => ({
        state: 'open' as const,
        headSha: 'b'.repeat(40),
        reviews: [
          {
            id: '101',
            author: 'bot-a',
            submittedAt: '2026-12-13T10:00:00Z',
          },
          {
            id: '102',
            author: 'human-b',
            submittedAt: '2026-12-13T11:00:00Z',
          },
        ],
      })),
      dismissReview: vi.fn(async (_pr, reviewId) => {
        if (reviewId === '102') {
          throw Object.assign(new Error('Forbidden'), {
            status: 403,
            body: { error: 'Not allowed to dismiss' },
          });
        }
        return { dismissed: true, reviewId };
      }),
    });
    const { container, portalRoot } = mountTooltip({ pr, prActions });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });
    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-dismiss-review="${pr.url}"]`,
        )!
        .click();
    });

    // Neither review is auto-selected when >1 exist.
    const checkboxes = portalRoot.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-blocking-review] [role="checkbox"]',
    );
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.getAttribute('aria-checked')).toBe('false');
    expect(checkboxes[1]!.getAttribute('aria-checked')).toBe('false');

    act(() => {
      checkboxes[0]!.click();
      checkboxes[1]!.click();
      portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-dismiss-reason-preset="sidebar.sessionPrDismissReviewPresetOutdated"]',
        )!
        .click();
    });

    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-dismiss-review-submit]',
        )!
        .click();
    });

    // Dialog stays open, succeeded review 101 removed, failed review 102 kept with error.
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-dialog="42"]'),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector('[data-web-shell-blocking-review="101"]'),
    ).toBeNull();
    expect(
      portalRoot.querySelector('[data-web-shell-blocking-review-error="102"]')
        ?.textContent,
    ).toContain('Not allowed to dismiss');
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-submit-error]')
        ?.textContent,
    ).toContain('Dismissed 1; 1 failed.');
  });

  it('keeps hover Popover alive while the Dismiss Review dialog is open', async () => {
    vi.useFakeTimers();
    const pr = makePr();
    const prActions = makePrActions();
    const { container, portalRoot } = mountTooltip({
      pr,
      prActions,
      openOnClick: false,
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-test-trigger]',
    )!;
    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
      );
      vi.advanceTimersByTime(350);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();

    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-dismiss-review="${pr.url}"]`,
        )!
        .click();
    });

    // Pointer leaves the popover into the portaled dialog; popover must stay open.
    act(() => {
      const content = portalRoot.querySelector<HTMLElement>(
        '[data-web-shell-session-details-content]',
      )!;
      content.dispatchEvent(
        new MouseEvent('pointerout', { bubbles: true, cancelable: true }),
      );
      vi.advanceTimersByTime(250);
    });

    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-dialog="42"]'),
    ).not.toBeNull();
  });

  it('wires onRefreshPr and prActions automatically inside SessionPrHeaderStatus via WorkspaceRuntimeContext', async () => {
    const pr = makePr();
    const session = makeSession(pr);
    const refreshSessionPr = vi.fn(async () => pr);
    const updateSessionPrBranch = vi.fn(async () => ({
      updated: true,
      message: 'Updating pull request branch.',
      pr: makePr({
        activity: {
          observedAt: '2026-12-13T12:00:00Z',
          headSha: 'c'.repeat(40),
          mergeStateStatus: 'clean',
        },
      }),
    }));
    const workspaceValue = {
      baseUrl: 'http://127.0.0.1:4170',
      workspaceCwd: '/repo/demo',
      capabilities: {
        workspaceCwd: '/repo/demo',
        features: [SESSION_PR_REFRESH_FEATURE, SESSION_PR_ACTIONS_FEATURE],
        workspaces: [{ cwd: '/repo/demo', primary: true, trusted: true }],
      },
      client: {
        workspaceByCwd: () => ({
          refreshSessionPr,
          updateSessionPrBranch,
          listSessionPrBlockingReviews: vi.fn(async () => ({
            state: 'open',
            reviews: [],
          })),
          dismissSessionPrReview: vi.fn(),
        }),
      } as unknown as DaemonClient,
    } as unknown as DaemonWorkspaceContextValue;

    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);
    const onOpen = vi.fn();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <WorkspaceRuntimeContext.Provider value={workspaceValue}>
              <SessionPrHeaderStatus
                session={session}
                label={session.displayName!}
                compact={false}
                onOpen={onOpen}
              />
            </WorkspaceRuntimeContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-session-pr-summary]',
        )!
        .click();
    });

    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-refresh="${pr.url}"]`,
      ),
    ).not.toBeNull();
    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
      ),
    ).not.toBeNull();

    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
        )!
        .click();
    });
    expect(updateSessionPrBranch).toHaveBeenCalledWith(session.sessionId, 42, {
      expectedHeadSha: 'a'.repeat(40),
    });
  });

  it('finishes multi-review dismissal even when the first dismissal refreshes parent pr and prActions props', async () => {
    const initialPr = makePr();
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    document.body.append(container, portalRoot);
    const root = createRoot(container);
    roots.push(root);

    const dismissedIds: string[] = [];
    const listBlockingReviews = vi.fn(async () => ({
      state: 'open' as const,
      headSha: 'b'.repeat(40),
      reviews: [
        { id: '201', author: 'bot-a', submittedAt: '2026-12-13T10:00:00Z' },
        { id: '202', author: 'human-b', submittedAt: '2026-12-13T11:00:00Z' },
      ],
    }));

    const renderWithProps = (
      currentPr: DaemonSessionPrInfo,
      handlers: SessionPrActionHandlers,
    ) => {
      root.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <SessionDetailsTooltip
              session={makeSession(currentPr)}
              label="Fix PR follow-ups"
              time="just now"
              completedUnread={false}
              openOnClick
              prActions={handlers}
            >
              <button type="button" data-test-trigger="">
                Open PR details
              </button>
            </SessionDetailsTooltip>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    };

    const makeFreshHandlers = (): SessionPrActionHandlers => ({
      updateBranch: vi.fn(async () => ({ updated: true, message: 'ok' })),
      listBlockingReviews,
      dismissReview: vi.fn(async (_pr, reviewId) => {
        dismissedIds.push(reviewId);
        // Simulate catalog refresh replacing both `pr` and `prActions` object identities mid-batch.
        const nextPr = makePr({
          activity: {
            observedAt: `2026-12-13T11:4${dismissedIds.length}:00Z`,
            headSha: 'b'.repeat(40),
            mergeStateStatus: 'clean',
            reviewDecision:
              dismissedIds.length >= 2 ? 'approved' : 'changes_requested',
          },
        });
        renderWithProps(nextPr, makeFreshHandlers());
        return { dismissed: true, reviewId, pr: nextPr };
      }),
    });

    act(() => renderWithProps(initialPr, makeFreshHandlers()));
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });
    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-dismiss-review="${initialPr.url}"]`,
        )!
        .click();
    });

    const checkboxes = portalRoot.querySelectorAll<HTMLButtonElement>(
      '[data-web-shell-blocking-review] [role="checkbox"]',
    );
    act(() => {
      checkboxes[0]!.click();
      checkboxes[1]!.click();
      portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-dismiss-reason-preset="sidebar.sessionPrDismissReviewPresetAddressed"]',
        )!
        .click();
    });

    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-dismiss-review-submit]',
        )!
        .click();
    });

    expect(dismissedIds).toEqual(['201', '202']);
    expect(listBlockingReviews).toHaveBeenCalledTimes(1);
    expect(
      portalRoot.querySelector('[data-web-shell-dismiss-review-dialog="42"]'),
    ).toBeNull();
    expect(
      portalRoot.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('Dismissed 2 reviews.');
  });

  it('guards against same-frame double-clicks on Update Branch and Dismiss submit', async () => {
    let resolveUpdate!: () => void;
    let resolveDismiss!: () => void;
    const pr = makePr();
    const prActions = makePrActions({
      updateBranch: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveUpdate = () =>
              resolve({ updated: true, message: 'Updating.' });
          }),
      ),
      dismissReview: vi.fn(
        (_pr, reviewId) =>
          new Promise((resolve) => {
            resolveDismiss = () => resolve({ dismissed: true, reviewId });
          }),
      ),
    });
    const { container, portalRoot } = mountTooltip({ pr, prActions });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });

    const updateBtn = portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
    )!;
    // Two synchronous clicks in the same act batch before disabled re-renders.
    act(() => {
      updateBtn.click();
      updateBtn.click();
    });
    expect(prActions.updateBranch).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveUpdate();
    });

    await act(async () => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-dismiss-review="${pr.url}"]`,
        )!
        .click();
    });
    act(() => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          '[data-web-shell-dismiss-reason-preset="sidebar.sessionPrDismissReviewPresetAddressed"]',
        )!
        .click();
    });
    const submitBtn = portalRoot.querySelector<HTMLButtonElement>(
      '[data-web-shell-dismiss-review-submit]',
    )!;
    act(() => {
      submitBtn.click();
      submitBtn.click();
    });
    expect(prActions.dismissReview).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveDismiss();
    });
  });

  it('paints both PR action dialogs above the hosting popover z-index layer without an overflow menu', async () => {
    const pr = makePr({
      activity: {
        observedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'behind',
        reviewDecision: 'approved',
        approvedBy: ['alice'],
      },
    });
    const prActions = makePrActions();
    const { container, portalRoot } = mountTooltip({ pr, prActions });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });

    expect(
      portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${pr.url}"]`,
      ),
    ).toBeNull();

    // Open Update branch confirm dialog directly and assert popover-layer z-index.
    act(() => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
        )!
        .click();
    });
    const confirmDialog = portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-update-branch-confirm-dialog="42"]',
    );
    expect(confirmDialog).not.toBeNull();
    expect(confirmDialog!.className).toContain(
      'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
    );

    // Mount a changes-requested PR and verify Dismiss dialog also uses popover-layer z-index.
    const crPr = makePr();
    const mountedCr = mountTooltip({ pr: crPr, prActions });
    act(() => {
      mountedCr.container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });
    await act(async () => {
      mountedCr.portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-dismiss-review="${crPr.url}"]`,
        )!
        .click();
    });
    const dismissDialog = mountedCr.portalRoot.querySelector<HTMLElement>(
      '[data-web-shell-dismiss-review-dialog="42"]',
    );
    expect(dismissDialog).not.toBeNull();
    expect(dismissDialog!.className).toContain(
      'z-[calc(var(--web-shell-popover-z-index,1000)+1)]',
    );
  });

  it('keeps hover Popover mounted while Update branch is in flight so feedback survives pointer leave', async () => {
    vi.useFakeTimers();
    let resolveUpdate!: () => void;
    const pr = makePr();
    const prActions = makePrActions({
      updateBranch: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveUpdate = () =>
              resolve({ updated: true, message: 'Updating.' });
          }),
      ),
    });
    const { container, portalRoot } = mountTooltip({
      pr,
      prActions,
      openOnClick: false,
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-test-trigger]',
    )!;
    act(() => {
      trigger.dispatchEvent(
        new MouseEvent('pointerover', { bubbles: true, cancelable: true }),
      );
      vi.advanceTimersByTime(350);
    });
    act(() => {
      portalRoot
        .querySelector<HTMLButtonElement>(
          `[data-web-shell-session-pr-update-branch="${pr.url}"]`,
        )!
        .click();
    });
    act(() => {
      portalRoot
        .querySelector<HTMLElement>('[data-web-shell-session-details-content]')!
        .dispatchEvent(
          new MouseEvent('pointerout', { bubbles: true, cancelable: true }),
        );
      vi.advanceTimersByTime(250);
    });
    expect(
      portalRoot.querySelector('[data-web-shell-session-details-content]'),
    ).not.toBeNull();

    await act(async () => {
      resolveUpdate();
    });
    expect(
      portalRoot.querySelector(
        '[data-web-shell-session-pr-action-feedback="success"]',
      )?.textContent,
    ).toContain('Branch updated.');
  });

  it('exposes inline Merge directly for blocked PRs (outline) and omits it for drafts or when merge handlers are absent', async () => {
    const blockedPr = makePr({
      activity: {
        observedAt: nowIso,
        commentsObservedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'blocked',
        checks: 'pending',
        reviewDecision: 'changes_requested',
      },
    });
    const mergeHandlers = {
      getMergeInfo: vi.fn(async () => ({
        state: 'open' as const,
        isDraft: false,
        title: 'Blocked PR',
        headSha: 'a'.repeat(40),
        allowedMergeMethods: ['squash' as const],
        autoMergeAllowed: true,
        autoMergeRequest: null,
      })),
      merge: vi.fn(async () => ({
        merged: true,
        method: 'squash' as const,
        message: 'Merged.',
      })),
      enableAutoMerge: vi.fn(async () => ({
        autoMergeEnabled: true,
        method: 'squash' as const,
      })),
      disableAutoMerge: vi.fn(async () => ({ autoMergeDisabled: true })),
    };

    const withMerge = mountTooltip({
      pr: blockedPr,
      prActions: { ...makePrActions(), merge: mergeHandlers },
    });
    act(() => {
      withMerge.container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });
    const inlineMerge = withMerge.portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-merge="${blockedPr.url}"]`,
    )!;
    expect(inlineMerge).not.toBeNull();
    expect(inlineMerge.getAttribute('data-variant')).toBe('outline');
    expect(inlineMerge.getAttribute('title')).toBe('Merge / Auto-merge…');
    expect(
      withMerge.portalRoot.querySelector(
        `[data-web-shell-session-pr-actions-trigger="${blockedPr.url}"]`,
      ),
    ).toBeNull();
    await act(async () => {
      inlineMerge.click();
      await Promise.resolve();
    });
    expect(
      withMerge.portalRoot.querySelector(
        '[data-web-shell-merge-pr-dialog="42"]',
      ),
    ).not.toBeNull();
    expect(mergeHandlers.getMergeInfo).toHaveBeenCalledTimes(1);

    const draftPr = makePr({
      activity: {
        observedAt: nowIso,
        headSha: 'a'.repeat(40),
        isDraft: true,
        mergeable: 'mergeable',
        mergeStateStatus: 'draft',
      },
    });
    const withDraft = mountTooltip({
      pr: draftPr,
      prActions: { ...makePrActions(), merge: mergeHandlers },
    });
    act(() => {
      withDraft.container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });
    expect(
      withDraft.portalRoot.querySelector(
        `[data-web-shell-session-pr-merge="${draftPr.url}"]`,
      ),
    ).toBeNull();
    const draftUpdate = withDraft.portalRoot.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-update-branch="${draftPr.url}"]`,
    );
    expect(draftUpdate).not.toBeNull();
    expect(draftUpdate!.disabled).toBe(false);

    const withoutMerge = mountTooltip({
      pr: blockedPr,
      prActions: makePrActions(),
    });
    act(() => {
      withoutMerge.container
        .querySelector<HTMLButtonElement>('[data-test-trigger]')!
        .click();
    });
    expect(
      withoutMerge.portalRoot.querySelector(
        '[data-web-shell-session-pr-merge]',
      ),
    ).toBeNull();
    expect(
      withoutMerge.portalRoot.querySelector(
        `[data-web-shell-session-pr-update-branch="${blockedPr.url}"]`,
      ),
    ).not.toBeNull();
    expect(
      withoutMerge.portalRoot.querySelector(
        `[data-web-shell-session-pr-dismiss-review="${blockedPr.url}"]`,
      ),
    ).not.toBeNull();
  });
});
